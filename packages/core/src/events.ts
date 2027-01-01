/**
 * 类型化事件总线与中间件链（设计文档第 10/13 章）。
 * 事件名与载荷在 core 中类型化定义，web 与移动同名同义；
 * 中间件可拦截（返回 false）、改写载荷（返回新载荷）或放行（返回 undefined）。
 * 后端事件（围栏、轨迹，第 2 期）经 WS/SSE 进入同一总线。
 */
import type { BBox, LngLat } from "./geometry.js";
import type { Resource, ServerEvent } from "./phase2.js";
import type { Scene } from "./scene.js";

/** 点选/框选命中的统一要素结构，含来源（设计第 10 章查询结果统一结构）。 */
export interface SelectedFeature {
  /** Scene 对象 id 或图层要素 id */
  id: string;
  type: string;
  label?: string;
  /** 来源图层 id（Scene 对象层为 "atlas-scene-objects"） */
  layerId?: string;
  /** 来源快照版本（图层要素才有；第 1 期） */
  snapshotVersion?: number | string;
  /** 来源快照 id（经快照加载时） */
  snapshotId?: string;
  geometryType?: string;
  lngLat?: LngLat;
  properties: Record<string, unknown>;
}

export interface FeatureClickPayload {
  lngLat: LngLat;
  /** 全部命中要素，按渲染顺序；未命中为空数组（事件照发，不假装命中）。 */
  features: SelectedFeature[];
}

export interface BoxSelectPayload {
  bbox: BBox;
  features: SelectedFeature[];
  mode: "replace" | "append" | "invert";
}

export interface MapErrorPayload {
  /** style: 底图样式加载失败；worker: Worker 被拦截/失败；tile: 瓦片/源错误；other */
  kind: "style" | "worker" | "tile" | "other";
  message: string;
  /** 是否已降级运行（如空样式继续渲染对象层）；降级必须明示，不假报正常。 */
  degraded: boolean;
  sourceId?: string;
}

export interface LayerLoadPayload {
  layerId: string;
  /** layer: 草稿态直读；snapshot: 不可变快照内容 */
  source: "layer" | "snapshot";
  snapshotId?: string;
  snapshotVersion?: number | string;
  featureCount: number;
  /** 要素分页被上限截断时为 true（明示，不假装全量） */
  truncated?: boolean;
}

export interface SnapshotChangePayload {
  layerId?: string;
  snapshotId: string;
  version?: number | string;
}

export interface AggregateLoadPayload {
  layerId: string;
  method: string;
  totalFeatures: number;
  clusterCount: number;
  /** 后端口径说明原样透传，业务方须明示 */
  note?: string;
}

export interface AtlasEventMap {
  "map:load": { degraded: boolean };
  "map:error": MapErrorPayload;
  "scene:load": { scene: Scene; skippedObjectIds: string[] };
  "feature:click": FeatureClickPayload;
  "boxselect": BoxSelectPayload;
  "selection:change": { selectedIds: string[] };
  // 第 1 期图层/快照/聚合事件
  "layer:load": LayerLoadPayload;
  "layer:visibility": { layerId: string; visible: boolean };
  "layer:remove": { layerId: string };
  "snapshot:change": SnapshotChangePayload;
  "aggregate:load": AggregateLoadPayload;
  // 第 2 期后端推送事件（SSE /events/stream 喂入同一总线）
  "geofence:enter": GeofenceEventPayload;
  "geofence:exit": GeofenceEventPayload;
  /** 停留达到 minDwellSeconds。 */
  "geofence:dwell": GeofenceEventPayload & { dwellSeconds?: number };
  /**
   * gap 期间进出无法判定（采样中断跨越围栏边界）：
   * 明示不确定，不冒充 enter/exit 结论。
   */
  "geofence:uncertain": {
    geofenceId?: string; trackId: string;
    lngLat?: LngLat; at: string; reason?: string; event?: ServerEvent;
  };
  "track:update": {
    trackId: string; lngLat: LngLat; at: string;
    accuracyMeters?: number; source?: string;
  };
  /** 相邻真实采样间隔过大（gap），渲染断开不插值。 */
  "track:gap": {
    trackId: string; fromAt: string; toAt: string; gapSeconds?: number;
  };
  /** 回放状态变化（按采样时刻推进，gap 内 inGap=true 不插值移动）。 */
  "track:playback": {
    trackId: string; at: string; lngLat?: LngLat;
    playing: boolean; speed: number; inGap: boolean;
  };
  "resource:click": {
    resource: Resource; categoryId: string; lngLat: LngLat;
  };
  "resource:load": { categoryId?: string; count: number };
  "topology:result": {
    operation: string; engine?: string; note?: string;
  };
  // 交互工具插件（独立插拔，见 docs/PLUGINS.md）
  "tool:state": {
    id: string;
    state: "registered" | "loading" | "enabled" | "disabled" | "error";
    error?: string;
  };
  /** 工具内部事件（测量结果/绘制变更/对比滑动等，payload 由工具定义）。 */
  "tool:event": { id: string; event: string; payload?: unknown };
}

export interface GeofenceEventPayload {
  geofenceId: string;
  trackId: string;
  lngLat: LngLat;
  at: string;
  eventId?: string | number;
  dwellSeconds?: number;
  /** 后端原始事件（保留全部字段，业务可自取）。 */
  event?: ServerEvent;
}

export type AtlasEventType = keyof AtlasEventMap;
export type EventHandler<T> = (payload: T) => void | Promise<void>;

/**
 * 中间件：返回 false 拦截（后续中间件与处理器都不执行）；
 * 返回新载荷对象则改写后继续；返回 undefined 放行原载荷。
 */
export type EventMiddleware = <K extends AtlasEventType>(
  event: { type: K; payload: AtlasEventMap[K] },
) => boolean | AtlasEventMap[K] | void | Promise<boolean | AtlasEventMap[K] | void>;

export interface EmitResult<K extends AtlasEventType> {
  cancelled: boolean;
  /** 中间件改写后的最终载荷（被拦截时为拦截点载荷）。 */
  payload: AtlasEventMap[K];
  /** 处理器抛出的错误（收集不吞；调用方须处理或经 onHandlerError 上报）。 */
  handlerErrors: unknown[];
}

export interface EventBusOptions {
  onHandlerError?: (type: AtlasEventType, error: unknown) => void;
}

export class EventBus {
  private handlers = new Map<AtlasEventType, Set<EventHandler<never>>>();
  private middlewares: EventMiddleware[] = [];
  private readonly onHandlerError?: EventBusOptions["onHandlerError"];

  constructor(options: EventBusOptions = {}) {
    this.onHandlerError = options.onHandlerError;
  }

  /** 订阅事件，返回退订函数。 */
  on<K extends AtlasEventType>(
    type: K, handler: EventHandler<AtlasEventMap[K]>,
  ): () => void {
    let set = this.handlers.get(type);
    if (!set) {
      set = new Set();
      this.handlers.set(type, set);
    }
    set.add(handler as EventHandler<never>);
    return () => this.off(type, handler);
  }

  once<K extends AtlasEventType>(
    type: K, handler: EventHandler<AtlasEventMap[K]>,
  ): () => void {
    const wrapper: EventHandler<AtlasEventMap[K]> = async (payload) => {
      this.off(type, wrapper);
      await handler(payload);
    };
    return this.on(type, wrapper);
  }

  off<K extends AtlasEventType>(
    type: K, handler: EventHandler<AtlasEventMap[K]>,
  ): void {
    this.handlers.get(type)?.delete(handler as EventHandler<never>);
  }

  /** 注册中间件（按注册顺序执行），返回注销函数。 */
  use(middleware: EventMiddleware): () => void {
    this.middlewares.push(middleware);
    return () => {
      const i = this.middlewares.indexOf(middleware);
      if (i >= 0) this.middlewares.splice(i, 1);
    };
  }

  /**
   * 发事件：先过中间件链（可拦截/改写），再依次调用处理器。
   * 中间件抛错视为拦截并把错误计入 handlerErrors 明示，不静默放行。
   */
  async emit<K extends AtlasEventType>(
    type: K, payload: AtlasEventMap[K],
  ): Promise<EmitResult<K>> {
    let current = payload;
    const handlerErrors: unknown[] = [];
    for (const middleware of [...this.middlewares]) {
      try {
        const result = await middleware({ type, payload: current });
        if (result === false) {
          return { cancelled: true, payload: current, handlerErrors };
        }
        if (result !== undefined && result !== true) {
          current = result as AtlasEventMap[K];
        }
      } catch (error) {
        handlerErrors.push(error);
        this.onHandlerError?.(type, error);
        return { cancelled: true, payload: current, handlerErrors };
      }
    }
    const set = this.handlers.get(type);
    if (set) {
      for (const handler of [...set]) {
        try {
          await (handler as EventHandler<AtlasEventMap[K]>)(current);
        } catch (error) {
          handlerErrors.push(error);
          this.onHandlerError?.(type, error);
        }
      }
    }
    return { cancelled: false, payload: current, handlerErrors };
  }

  clear(): void {
    this.handlers.clear();
    this.middlewares = [];
  }
}
