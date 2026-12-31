/**
 * 轨迹渲染数据与回放（纯逻辑）：真实采样点连线，gap 处断开不插值
 * （与 core splitTrackSegments / 第 2 期口径一致）；回放按采样时刻推进，
 * gap 内 inGap=true 且位置停在 gap 前最后真实采样，不插值移动冒充轨迹。
 * 事件载荷与 core AtlasEventMap 的 track:playback / track:gap 同名同义。
 */
import {
  isInTrackGap, splitTrackSegments,
  type AtlasFeature, type AtlasEventMap, type LngLat,
  type TrackGap, type TrackPosition,
} from "@atlasforge/core";
import type { RenderLayerSpec, RenderSource } from "./types.js";

export const MOBILE_TRACK_SOURCE_ID = "atlas-track";

export interface TrackRenderData {
  source: RenderSource;
  segmentCount: number;
  pointCount: number;
  /** 被剔除的非法采样数（坐标/时刻不合法，明示不静默）。 */
  droppedPoints: number;
}

function validPoints(points: readonly TrackPosition[]): TrackPosition[] {
  return points.filter((p) =>
    p && Array.isArray(p.lngLat) && Number.isFinite(p.lngLat[0]) &&
    Number.isFinite(p.lngLat[1]) && !Number.isNaN(Date.parse(p.at)));
}

/** 轨迹 -> 渲染源：每段一条 LineString（单点段退化为 Point），另加起终点层。 */
export function buildTrackRenderData(
  trackId: string,
  points: readonly TrackPosition[],
  options: { gaps?: readonly TrackGap[]; gapSeconds?: number; color?: string } = {},
): TrackRenderData {
  const valid = validPoints(points);
  const segments = splitTrackSegments(valid, {
    gaps: options.gaps, gapSeconds: options.gapSeconds,
  });
  const color = options.color ?? "#d97706";
  const features: AtlasFeature[] = [];
  segments.forEach((segment, i) => {
    if (segment.length === 1) {
      features.push({
        type: "Feature", id: `${trackId}-seg-${i}`,
        geometry: { type: "Point", coordinates: [segment[0].lngLat[0], segment[0].lngLat[1]] },
        properties: { __atlasTrackId: trackId, __atlasSegment: i, __atlasSinglePoint: true },
      });
    } else {
      features.push({
        type: "Feature", id: `${trackId}-seg-${i}`,
        geometry: {
          type: "LineString",
          coordinates: segment.map((p) => [p.lngLat[0], p.lngLat[1]]),
        },
        properties: {
          __atlasTrackId: trackId, __atlasSegment: i,
          fromAt: segment[0].at, toAt: segment[segment.length - 1].at,
          pointCount: segment.length,
        },
      });
    }
  });
  const sorted = [...valid].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  if (sorted.length > 0) {
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    features.push(
      {
        type: "Feature", id: `${trackId}-start`,
        geometry: { type: "Point", coordinates: [first.lngLat[0], first.lngLat[1]] },
        properties: { __atlasTrackId: trackId, __atlasEndpoint: "start", at: first.at },
      },
      {
        type: "Feature", id: `${trackId}-end`,
        geometry: { type: "Point", coordinates: [last.lngLat[0], last.lngLat[1]] },
        properties: { __atlasTrackId: trackId, __atlasEndpoint: "end", at: last.at },
      },
    );
  }
  const layers: RenderLayerSpec[] = [
    {
      id: `${MOBILE_TRACK_SOURCE_ID}-line`, type: "line", source: MOBILE_TRACK_SOURCE_ID,
      filter: ["==", ["geometry-type"], "LineString"],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: { "line-color": color, "line-width": 3.5, "line-opacity": 0.9 },
    },
    {
      id: `${MOBILE_TRACK_SOURCE_ID}-point`, type: "circle", source: MOBILE_TRACK_SOURCE_ID,
      filter: ["==", ["geometry-type"], "Point"],
      paint: {
        "circle-color": ["match", ["get", "__atlasEndpoint"],
          "start", "#16a34a", "end", "#dc2626", color],
        "circle-radius": 6,
        "circle-stroke-color": "#ffffff", "circle-stroke-width": 1.5,
      },
    },
  ];
  return {
    source: {
      id: MOBILE_TRACK_SOURCE_ID,
      data: { type: "FeatureCollection", features },
      layers,
    },
    segmentCount: segments.length,
    pointCount: valid.length,
    droppedPoints: points.length - valid.length,
  };
}

export interface PlaybackState {
  trackId: string;
  /** 当前回放时刻（ISO）。 */
  at: string;
  atMs: number;
  /** 最近真实采样位置；首采样之前为 undefined（不造位置）。 */
  lngLat?: LngLat;
  /** 当前采样序号（-1 表示尚未到达首采样）。 */
  sampleIndex: number;
  inGap: boolean;
  playing: boolean;
  speed: number;
  /** 已到末采样之后。 */
  ended: boolean;
}

/**
 * 轨迹回放器：注入时钟推进（tick(nowMs)），便于单测与真机 rAF/定时器驱动。
 * 位置口径：取 atOrBefore 的最后真实采样，不在采样间插值；
 * 进入 gap 时产出 track:gap 事件载荷（每次跨入只产一次）。
 */
export class TrackPlayer {
  private readonly samples: TrackPosition[];
  private readonly sampleMs: number[];
  private readonly gaps: readonly TrackGap[];
  private cursorMs: number;
  private lastTickMs: number | null = null;
  private wasInGap = false;
  playing = false;
  speed = 1;

  constructor(
    readonly trackId: string,
    points: readonly TrackPosition[],
    options: { gaps?: readonly TrackGap[]; speed?: number } = {},
  ) {
    this.samples = validPoints(points)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    this.sampleMs = this.samples.map((p) => Date.parse(p.at));
    this.gaps = options.gaps ?? [];
    this.speed = options.speed ?? 1;
    this.cursorMs = this.sampleMs[0] ?? 0;
  }

  get startMs(): number | null {
    return this.sampleMs[0] ?? null;
  }

  get endMs(): number | null {
    return this.sampleMs[this.sampleMs.length - 1] ?? null;
  }

  get durationMs(): number {
    if (this.sampleMs.length < 2) return 0;
    return this.sampleMs[this.sampleMs.length - 1] - this.sampleMs[0];
  }

  play(): PlaybackState {
    this.playing = true;
    this.lastTickMs = null;
    return this.state();
  }

  pause(): PlaybackState {
    this.playing = false;
    this.lastTickMs = null;
    return this.state();
  }

  seek(atMs: number): PlaybackState {
    const start = this.startMs ?? atMs;
    const end = this.endMs ?? atMs;
    this.cursorMs = Math.min(Math.max(atMs, start), end);
    this.wasInGap = isInTrackGap(this.cursorMs, this.gaps);
    return this.state();
  }

  setSpeed(speed: number): void {
    if (!(speed > 0) || !Number.isFinite(speed)) {
      throw new Error(`回放倍速必须是正数，收到 ${speed}`);
    }
    this.speed = speed;
  }

  state(): PlaybackState {
    const atMs = this.cursorMs;
    let sampleIndex = -1;
    // 二分找 atOrBefore 最后采样
    let lo = 0;
    let hi = this.sampleMs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.sampleMs[mid] <= atMs) {
        sampleIndex = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const end = this.endMs;
    return {
      trackId: this.trackId,
      at: new Date(atMs).toISOString(),
      atMs,
      ...(sampleIndex >= 0 ? { lngLat: this.samples[sampleIndex].lngLat } : {}),
      sampleIndex,
      inGap: isInTrackGap(atMs, this.gaps),
      playing: this.playing,
      speed: this.speed,
      ended: end !== null && atMs >= end,
    };
  }

  /**
   * 时钟推进：playing 时按 (now-last)*speed 前进；到末采样自动停。
   * 返回当前状态与本帧应发的 core 事件（track:playback 恒发，
   * 跨入 gap 时另发 track:gap）。
   */
  tick(nowMs: number): {
    state: PlaybackState;
    events: Array<
      | { type: "track:playback"; payload: AtlasEventMap["track:playback"] }
      | { type: "track:gap"; payload: AtlasEventMap["track:gap"] }
    >;
  } {
    const events: Array<
      | { type: "track:playback"; payload: AtlasEventMap["track:playback"] }
      | { type: "track:gap"; payload: AtlasEventMap["track:gap"] }
    > = [];
    if (this.playing) {
      if (this.lastTickMs !== null) {
        this.cursorMs += (nowMs - this.lastTickMs) * this.speed;
      }
      this.lastTickMs = nowMs;
      const end = this.endMs;
      if (end !== null && this.cursorMs >= end) {
        this.cursorMs = end;
        this.playing = false;
        this.lastTickMs = null;
      }
    }
    const state = this.state();
    if (state.inGap && !this.wasInGap) {
      // 找当前 gap 区间端点（取包围 cursor 的最近采样时刻作 from/to 明示）
      const prev = this.samples[state.sampleIndex];
      const next = this.samples[state.sampleIndex + 1];
      events.push({
        type: "track:gap",
        payload: {
          trackId: this.trackId,
          fromAt: prev?.at ?? state.at,
          toAt: next?.at ?? state.at,
          ...(prev && next
            ? { gapSeconds: (Date.parse(next.at) - Date.parse(prev.at)) / 1000 }
            : {}),
        },
      });
    }
    this.wasInGap = state.inGap;
    events.push({
      type: "track:playback",
      payload: {
        trackId: this.trackId,
        at: state.at,
        ...(state.lngLat ? { lngLat: state.lngLat } : {}),
        playing: state.playing,
        speed: state.speed,
        inGap: state.inGap,
      },
    });
    return { state, events };
  }
}
