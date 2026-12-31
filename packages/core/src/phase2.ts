/**
 * 第 2 期类型与纯函数（拓扑 / 路网 / 围栏 / 轨迹 / 富资源）。
 * 坐标一律 WGS84 [lng, lat]；拓扑与围栏判定以后端为唯一口径，
 * 本模块只做类型、归一化与展示级分段，不冒充判定结论。
 * 轨迹口径：真实采样点连线，gap 处断开不插值（与第 1 期一致）。
 */
import type {
  AtlasFeature, AtlasFeatureCollection, GeoJSONGeometry,
} from "./data.js";
import { isLngLat, type BBox, type LngLat } from "./geometry.js";

// ---------- 拓扑 ----------
export type TopologyOperation =
  | "contains" | "intersects" | "within" | "dwithin"
  | "buffer" | "union" | "intersection" | "difference"
  | "nearest" | "route" | "isochrone";

/** 拓扑操作数：GeoJSON 几何 / 要素 / [lng,lat] 点，后端统一解析。 */
export type TopologyOperand =
  | GeoJSONGeometry | AtlasFeature | LngLat;

export interface TopologyPredicateInput {
  a: TopologyOperand;
  b: TopologyOperand;
  /** dwithin 必填：距离阈值（米）。 */
  distanceMeters?: number;
}

export interface TopologyBufferInput {
  a: TopologyOperand;
  distanceMeters: number;
}

export interface TopologyNearestInput {
  point: LngLat;
  /** 在图层要素中找最近（与 features 二选一）。 */
  layerId?: string;
  /** 在给定要素集中找最近。 */
  features?: AtlasFeature[] | AtlasFeatureCollection;
  limit?: number;
}

export interface TopologyResultBase {
  operation: TopologyOperation | string;
  /** 后端引擎口径（如 postgis / pgrouting / 自研），前端须明示。 */
  engine?: string;
  /** 后端口径说明（如演示路网非导航数据），前端须原样明示。 */
  note?: string;
  [key: string]: unknown;
}

export interface TopologyPredicateResult extends TopologyResultBase {
  result: boolean;
}

export interface TopologyGeometryResult extends TopologyResultBase {
  result: GeoJSONGeometry | AtlasFeature | null;
}

export interface TopologyNearestResult extends TopologyResultBase {
  /** 要素 properties._distanceMeters 为到查询点的距离（米）。 */
  result: AtlasFeatureCollection;
}

export interface RouteInput {
  networkId: string;
  from: LngLat;
  to: LngLat;
}

export interface RouteResult extends TopologyResultBase {
  result: AtlasFeature;
  distanceMeters?: number;
  durationSeconds?: number;
}

export interface IsochroneInput {
  networkId: string;
  from: LngLat;
  maxMinutes: number;
}

export interface IsochroneResult extends TopologyResultBase {
  result: AtlasFeature;
  reachableEdgeCount?: number;
}

// ---------- 路网 ----------
export interface RoadNetwork {
  id: string;
  name: string;
  source?: string;
  edgeCount?: number;
  nodeCount?: number;
  componentCount?: number;
  isolatedEdgeCount?: number;
  createdAt?: string;
  [key: string]: unknown;
}

export interface CreateRoadNetworkInput {
  name: string;
  source?: string;
  geojson: AtlasFeatureCollection;
  [key: string]: unknown;
}

// ---------- 围栏与事件 ----------
export interface Geofence {
  id: string;
  name: string;
  geometry: GeoJSONGeometry;
  /** 滞回距离（米）：进出判定缓冲带，防边界抖动误报。 */
  hysteresisMeters?: number;
  /** 最小停留（秒）：停留事件（dwell）阈值。 */
  minDwellSeconds?: number;
  enabled?: boolean;
  version?: number;
  createdAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
}

export interface CreateGeofenceInput {
  id?: string;
  name: string;
  geometry: GeoJSONGeometry;
  hysteresisMeters?: number;
  minDwellSeconds?: number;
  enabled?: boolean;
  [key: string]: unknown;
}

export interface UpdateGeofenceInput {
  name?: string;
  geometry?: GeoJSONGeometry;
  hysteresisMeters?: number;
  minDwellSeconds?: number;
  enabled?: boolean;
  expectedVersion?: number;
  [key: string]: unknown;
}

export type GeofenceEventKind = "enter" | "exit" | "dwell" | "uncertain";

/**
 * 后端事件（围栏进出/停留/不确定、轨迹更新等）。
 * type 形态兼容 "geofence:enter" / "enter" / "geofence_enter" 等后端写法，
 * 归一化见 normalizeServerEvent；raw 保留原文不丢字段。
 */
export interface ServerEvent {
  id?: string | number;
  type?: string;
  kind?: GeofenceEventKind | string;
  geofenceId?: string;
  trackId?: string;
  lngLat?: LngLat;
  at?: string;
  dwellSeconds?: number;
  /** gap 期间无法判定进出时为 true（uncertain），不得冒充确定结论。 */
  uncertain?: boolean;
  note?: string;
  raw?: unknown;
  [key: string]: unknown;
}

export interface ListEventsQuery {
  trackId?: string;
  geofenceId?: string;
  since?: string;
  limit?: number;
}

// ---------- 轨迹 ----------
export interface Track {
  id: string;
  name?: string;
  subjectId?: string;
  createdAt?: string;
  updatedAt?: string;
  lastPosition?: TrackPosition;
  [key: string]: unknown;
}

export interface CreateTrackInput {
  id?: string;
  name?: string;
  subjectId?: string;
  [key: string]: unknown;
}

/** 真实采样点：lngLat + 采样时刻 at（ISO 8601）。 */
export interface TrackPosition {
  lngLat: LngLat;
  at: string;
  accuracyMeters?: number;
  source?: string;
  [key: string]: unknown;
}

/** 采样中断区间：区间内无真实采样，渲染断开、回放不插值。 */
export interface TrackGap {
  fromAt?: string;
  toAt?: string;
  gapSeconds?: number;
  durationSeconds?: number;
  [key: string]: unknown;
}

export interface ReportPositionsInput {
  trackId: string;
  positions: TrackPosition[];
}

export interface ReportPositionsResult {
  accepted: number;
  events: ServerEvent[];
  gaps: TrackGap[];
  [key: string]: unknown;
}

export interface TrackPositionsResult {
  points: TrackPosition[];
  gaps: TrackGap[];
  [key: string]: unknown;
}

// ---------- 富资源 ----------
export interface ResourceCategoryField {
  name: string;
  type?: "string" | "number" | "integer" | "boolean" | string;
  label?: string;
  required?: boolean;
  options?: unknown[];
  [key: string]: unknown;
}

/** 详情卡配置：字段顺序/标题等，schema 驱动渲染（形态以后端为准）。 */
export interface ResourceDetailCard {
  titleField?: string;
  fields?: string[];
  [key: string]: unknown;
}

/** 筛选器配置：可筛选字段清单等（形态以后端为准）。 */
export interface ResourceFiltersConfig {
  fields?: string[];
  [key: string]: unknown;
}

export interface ResourceCategory {
  id: string;
  name: string;
  fields: ResourceCategoryField[];
  /** 图标标识：短文本/emoji 或资产引用；渲染端按长度区分。 */
  icon?: string;
  detailCard?: ResourceDetailCard;
  filters?: ResourceFiltersConfig;
  version?: number;
  createdAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
}

/** 类别模板（hotel/scenic/restaurant/parking 等），注册时以此为骨架。 */
export interface ResourceCategoryTemplate {
  id: string;
  name: string;
  fields?: ResourceCategoryField[];
  icon?: string;
  detailCard?: ResourceDetailCard;
  filters?: ResourceFiltersConfig;
  [key: string]: unknown;
}

export interface CreateResourceCategoryInput {
  id?: string;
  name: string;
  fields?: ResourceCategoryField[];
  icon?: string;
  detailCard?: ResourceDetailCard;
  filters?: ResourceFiltersConfig;
  [key: string]: unknown;
}

export interface UpdateResourceCategoryInput {
  name?: string;
  fields?: ResourceCategoryField[];
  icon?: string;
  detailCard?: ResourceDetailCard;
  filters?: ResourceFiltersConfig;
  expectedVersion?: number;
  [key: string]: unknown;
}

/** 资源位置：[lng,lat] 或 GeoJSON Point，读取端两种都认。 */
export type ResourcePosition = LngLat | GeoJSONGeometry | { lng: number; lat: number };

export interface Resource {
  id: string;
  categoryId: string;
  name: string;
  position: ResourcePosition;
  properties: Record<string, unknown>;
  version?: number;
  createdAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
}

export interface CreateResourceInput {
  id?: string;
  categoryId: string;
  name: string;
  position: ResourcePosition;
  properties?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface UpdateResourceInput {
  name?: string;
  position?: ResourcePosition;
  properties?: Record<string, unknown>;
  expectedVersion?: number;
  [key: string]: unknown;
}

export interface ListResourcesQuery {
  /** 类别 id（后端查询参数 category）。 */
  category?: string;
  bbox?: BBox;
  q?: string;
  /** 属性筛选，序列化为 prop.<field>=<value>。 */
  props?: Record<string, string | number | boolean>;
  limit?: number;
  offset?: number;
}

// ---------- 纯函数：归一化与分段 ----------

/** 资源位置归一化为 [lng,lat]；无法解析返回 null（明示跳过，不造点）。 */
export function resourcePositionLngLat(
  position: ResourcePosition | null | undefined,
): LngLat | null {
  if (!position) return null;
  if (isLngLat(position)) return [position[0], position[1]];
  if (typeof position === "object") {
    const rec = position as Record<string, unknown>;
    if (rec.type === "Point" && isLngLat(rec.coordinates)) {
      const c = rec.coordinates as LngLat;
      return [c[0], c[1]];
    }
    const lng = typeof rec.lng === "number" ? rec.lng
      : typeof rec.lon === "number" ? rec.lon : undefined;
    const lat = typeof rec.lat === "number" ? rec.lat : undefined;
    if (lng !== undefined && lat !== undefined &&
        Number.isFinite(lng) && Number.isFinite(lat)) {
      return [lng, lat];
    }
  }
  return null;
}

function timeMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

/** gap 区间起止（兼容 fromAt/toAt、startAt/endAt、from/to、start/end）。 */
export function gapIntervalMs(gap: TrackGap): [number, number] | null {
  const rec = gap as Record<string, unknown>;
  const from = timeMs(rec.fromAt ?? rec.startAt ?? rec.from ?? rec.start);
  const to = timeMs(rec.toAt ?? rec.endAt ?? rec.to ?? rec.end);
  if (from === null || to === null) return null;
  return from <= to ? [from, to] : [to, from];
}

/**
 * 按采样时刻排序并分段：gap 区间覆盖的相邻采样之间断开，
 * 或相邻采样间隔超过 gapSeconds（给了才用）时断开。
 * 段内只连真实采样点，不插值补点。
 */
export function splitTrackSegments(
  points: readonly TrackPosition[],
  options: { gaps?: readonly TrackGap[]; gapSeconds?: number } = {},
): TrackPosition[][] {
  const sorted = [...points]
    .filter((p) => p && isLngLat(p.lngLat) && timeMs(p.at) !== null)
    .sort((a, b) => (timeMs(a.at)! - timeMs(b.at)!));
  if (sorted.length === 0) return [];
  const intervals = (options.gaps ?? [])
    .map(gapIntervalMs)
    .filter((v): v is [number, number] => v !== null);
  const segments: TrackPosition[][] = [[sorted[0]]];
  for (let i = 1; i < sorted.length; i++) {
    const prevMs = timeMs(sorted[i - 1].at)!;
    const curMs = timeMs(sorted[i].at)!;
    const inGap = intervals.some(([from, to]) => from < curMs && to > prevMs);
    const overThreshold = options.gapSeconds !== undefined &&
      curMs - prevMs > options.gapSeconds * 1000;
    if (inGap || overThreshold) segments.push([sorted[i]]);
    else segments[segments.length - 1].push(sorted[i]);
  }
  return segments;
}

/** 当前时刻是否落在 gap 区间内（回放/跟踪的 uncertain 口径）。 */
export function isInTrackGap(
  atMs: number, gaps: readonly TrackGap[],
): boolean {
  return gaps.some((gap) => {
    const interval = gapIntervalMs(gap);
    return interval !== null && atMs > interval[0] && atMs < interval[1];
  });
}

/**
 * 后端事件归一化：type/kind 各种写法统一到 kind，
 * lngLat 兼容 position/coordinates 形态；原文存 raw。
 */
export function normalizeServerEvent(raw: unknown): ServerEvent {
  if (!raw || typeof raw !== "object") return { raw };
  const rec = raw as Record<string, unknown>;
  const typeText = String(rec.type ?? rec.kind ?? rec.event ?? "").toLowerCase();
  let kind: string | undefined;
  if (typeText.includes("uncertain")) kind = "uncertain";
  else if (typeText.includes("enter")) kind = "enter";
  else if (typeText.includes("exit")) kind = "exit";
  else if (typeText.includes("dwell")) kind = "dwell";
  else if (typeText.includes("track")) kind = "track";
  const lngLat = isLngLat(rec.lngLat) ? rec.lngLat
    : resourcePositionLngLat(rec.position as ResourcePosition) ??
      (isLngLat(rec.coordinates) ? rec.coordinates : undefined);
  return {
    ...rec,
    id: (rec.id ?? rec.eventId) as string | number | undefined,
    type: typeof rec.type === "string" ? rec.type : undefined,
    kind,
    geofenceId: typeof rec.geofenceId === "string" ? rec.geofenceId : undefined,
    trackId: typeof rec.trackId === "string" ? rec.trackId : undefined,
    lngLat: lngLat ?? undefined,
    at: typeof rec.at === "string" ? rec.at
      : typeof rec.timestamp === "string" ? rec.timestamp
      : typeof rec.createdAt === "string" ? rec.createdAt : undefined,
    uncertain: rec.uncertain === true || kind === "uncertain",
    raw,
  };
}

// ---------- SSE 解析（fetch 流式读，Bearer 头） ----------

export interface SseFrame {
  id?: string;
  event?: string;
  data: string;
}

/**
 * 增量 SSE 解析器：feed 任意分片，返回完整帧。
 * 处理 \n / \r\n、注释行（:）、多行 data、id/event 字段。
 */
export class SseParser {
  private buffer = "";

  feed(chunk: string): SseFrame[] {
    this.buffer += chunk;
    const frames: SseFrame[] = [];
    let boundary: RegExpExecArray | null;
    const re = /\r\n\r\n|\n\n|\r\r/;
    while ((boundary = re.exec(this.buffer)) !== null) {
      const block = this.buffer.slice(0, boundary.index);
      this.buffer = this.buffer.slice(boundary.index + boundary[0].length);
      const frame = parseSseBlock(block);
      if (frame) frames.push(frame);
    }
    return frames;
  }

  /** 流结束时冲刷残余（无空行结尾的最后一帧）。 */
  flush(): SseFrame[] {
    const rest = this.buffer;
    this.buffer = "";
    if (!rest.trim()) return [];
    const frame = parseSseBlock(rest);
    return frame ? [frame] : [];
  }
}

function parseSseBlock(block: string): SseFrame | null {
  let id: string | undefined;
  let event: string | undefined;
  const dataLines: string[] = [];
  for (const line of block.split(/\r\n|\n|\r/)) {
    if (!line || line.startsWith(":")) continue; // 注释/心跳
    const colon = line.indexOf(":");
    const field = colon >= 0 ? line.slice(0, colon) : line;
    let value = colon >= 0 ? line.slice(colon + 1) : "";
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") dataLines.push(value);
    else if (field === "id") id = value;
    else if (field === "event") event = value;
  }
  if (dataLines.length === 0 && event === undefined) return null;
  return { id, event, data: dataLines.join("\n") };
}

/** SSE 帧 -> ServerEvent；data 非 JSON 时保留原文，不吞。 */
export function sseFrameToEvent(frame: SseFrame): ServerEvent {
  let parsed: unknown;
  try {
    parsed = frame.data ? JSON.parse(frame.data) : {};
  } catch {
    parsed = { type: frame.event, data: frame.data };
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>;
    // 信封 {data:{...}} 与帧级 event/id 补齐
    const inner = rec.data && typeof rec.data === "object" &&
        !Array.isArray(rec.data) && ("type" in rec.data || "kind" in rec.data ||
        "geofenceId" in rec.data || "trackId" in rec.data)
      ? rec.data as Record<string, unknown>
      : rec;
    return normalizeServerEvent({
      ...inner,
      id: inner.id ?? frame.id,
      type: inner.type ?? frame.event,
    });
  }
  return normalizeServerEvent({ id: frame.id, type: frame.event, data: parsed });
}

/**
 * 按类别字段生成演示属性值（demo 造样例用，须在界面明示为演示数据）。
 * 按字段名语义与类型取值，必填字段不缺省；未知字段给可读占位。
 */
export function samplePropertiesForFields(
  fields: readonly ResourceCategoryField[] | undefined,
  seedName: string,
): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  for (const field of fields ?? []) {
    if (!field || typeof field.name !== "string" || !field.name) continue;
    const name = field.name;
    const lower = name.toLowerCase();
    if (Array.isArray(field.options) && field.options.length > 0) {
      props[name] = field.options[0];
    } else if (field.type === "boolean") {
      props[name] = true;
    } else if (field.type === "integer" || field.type === "number" ||
        /star|rating|score|price|level|count|capacity|fee/.test(lower)) {
      props[name] = /star|level/.test(lower) ? 5
        : /rating|score/.test(lower) ? 4.8
        : /price|fee/.test(lower) ? 888
        : 100;
    } else if (/phone|tel|mobile/.test(lower)) {
      props[name] = "021-00000000（演示）";
    } else if (/address|addr|location/.test(lower)) {
      props[name] = "上海市浦东新区陆家嘴（演示地址）";
    } else if (/hour|open|time/.test(lower)) {
      props[name] = "09:00-21:00（演示）";
    } else if (/url|website|link|image|photo/.test(lower)) {
      props[name] = "";
    } else if (/desc|intro|summary|note/.test(lower)) {
      props[name] = `${seedName}（AtlasForge 第 2 期演示数据）`;
    } else {
      props[name] = `${seedName}·${field.label ?? name}（演示）`;
    }
  }
  return props;
}
