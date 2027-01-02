/**
 * AtlasMap：MapLibre GL JS 封装（设计文档第 10/13 章）。
 * 已实现：基础地图、Scene 对象渲染（标注/路径/区域）、点选查询、
 * 拖拽框选（追加/反选）、类型化事件 + 中间件、降级明示；
 * 第 1 期：图层/快照真实拉取渲染（loadLayer/loadSnapshot/
 * switchSnapshot）、显隐与样式更新、MapLibre 原生 cluster 展示聚合、
 * 后端聚合结果展示（showAggregate/loadAggregate，口径明示仅展示）。
 * 第 2 期：拓扑判定/缓冲/最近/路径/等时圈（真实调后端并绘制结果）、
 * 围栏渲染与 SSE 事件订阅、轨迹真实采样渲染（gap 断开不插值）与
 * 回放（按采样时刻推进）、富资源类别注册/分类图层/筛选/点选详情。
 * 第 3 期：CesiumJS 真三维懒加载（loadCesiumPlugin，独立 chunk、
 * 同源静态资源、无影像明示降级）、2D/3D 切换与相机同步、
 * Scene 四类对象双引擎共用、3D Tiles 加载（load3DTiles）。
 * 真地形：cesium.terrainUrl 配置同源 quantized-mesh 后真加载
 * （setCesiumTerrain 可运行时切换）；未配置/加载失败降级椭球并
 * 明示，DEM 范围外为椭球高程，不假装全球真实高程。
 * setTerrain 只控制垂直夸张。
 *
 * 降级契约（设计第 10 章错误恢复）：
 * - 底图样式加载失败：自动切空样式继续渲染对象层，onError + map:error
 *   明示 degraded=true，getDegradationState() 可查，不白屏不假报正常。
 * - Worker 被沙箱拦截/失败：捕获并明示（kind:"worker"）；MapLibre v6
 *   无主线程 Worker 降级开关，此时瓦片解析受影响须如实告知业务方。
 * - 瓦片/源单片失败：上报 kind:"tile"，不触发整图降级。
 */
import * as maplibregl from "maplibre-gl";
import type { Map as MapLibreMap, Marker, StyleSpecification } from "maplibre-gl";
import {
  AtlasClient,
  EventBus,
  assertScene,
  selectObjectsByBBox,
  validateScene,
  type AtlasEventMap,
  type AtlasEventType,
  type BBox,
  type Camera,
  type EventHandler,
  type EventMiddleware,
  type LngLat,
  type MapErrorPayload,
  isInTrackGap,
  resourcePositionLngLat,
  splitTrackSegments,
  type AggregateRequest,
  type AggregateResult,
  type AtlasFeature,
  type AtlasFeatureCollection,
  type CreateResourceCategoryInput,
  type Geofence,
  type GeoJSONGeometry,
  type IsochroneInput,
  type IsochroneResult,
  type LayerStyle,
  type ListResourcesQuery,
  type Resource,
  type ResourceCategory,
  type RouteInput,
  type RouteResult,
  type Scene,
  type SceneObject,
  type SelectedFeature,
  type ServerEvent,
  type TopologyBufferInput,
  type TopologyGeometryResult,
  type TopologyNearestInput,
  type TopologyNearestResult,
  type TopologyOperand,
  type TopologyOperation,
  type TopologyPredicateInput,
  type TopologyPredicateResult,
  type TrackGap,
  type TrackPosition,
} from "@atlasforge/core";
import {
  SCENE_LAYER_IDS,
  SCENE_SOURCE_ID,
  sceneObjectsToGeoJSON,
} from "./geojson.js";
import { absolutizeStyleUrls } from "./style-url.js";
import {
  GEOFENCE_SOURCE_ID,
  RESOURCE_SOURCE_ID,
  TOPOLOGY_SOURCE_ID,
  TRACK_SOURCE_ID,
  categoryColor,
  categoryIconText,
  filterResourcesLocal,
  geofencesToGeoJSON,
  overlayLayerIds,
  resourcesToGeoJSON,
  topologyResultToGeoJSON,
  trackToGeoJSON,
} from "./phase2.js";
import type {
  AtlasCesiumView, CesiumPluginOptions, LoadedTilesetInfo,
} from "./cesium-view.js";
import {
  normalizeTerrainUrl,
  type CesiumTerrainKind,
  type CesiumTerrainLoadOptions,
  type CesiumTerrainState,
  type TerrainBounds,
} from "./cesium-terrain.js";
import type { CesiumBasemapState } from "./cesium-basemap.js";
import { BUILTIN_TOOLS, ToolRegistry } from "./tools/index.js";
import { observeMapControls } from "./ux.js";
import type { ToolContext } from "./tools/registry.js";
import {
  aggregateRenderLayerIds,
  aggregateSourceId,
  aggregateToGeoJSON,
  featuresToGeoJSON,
  layerRenderLayerIds,
  layerSourceId,
  normalizeLayerStyle,
  type LayerRenderLayerIds,
  type NormalizedLayerStyle,
} from "./layer.js";

export interface AtlasMapOptions {
  container: string | HTMLElement;
  /** 底图样式 URL（同源供给，如 /basemap/style.json）或样式对象。 */
  style: string | StyleSpecification;
  /** 客户端只读 access_key；只发往同源 / apiBase 请求，不外泄第三方。 */
  accessKey?: string;
  accessKeyHeader?: string;
  /** API 基址，用于判定 access_key 注入范围；默认同源。 */
  apiBase?: string;
  center?: LngLat;
  zoom?: number;
  /**
   * MapLibre Worker 脚本 URL。打包场景（esbuild/webpack）下必须显式给出
   * 同源 worker 文件地址，否则引擎按 import.meta.url 相对推导可能 404。
   */
  workerUrl?: string;
  /** 数据客户端（图层/快照/聚合拉取）；缺省按 accessKey/apiBase 自建。 */
  client?: AtlasClient;
  /** 错误/降级回调（横幅明示由业务方呈现）；同时发 map:error 事件。 */
  onError?: (error: MapErrorPayload) => void;
  attribution?: string;
  /** Cesium 插件默认选项（baseUrl 等）；loadCesiumPlugin 入参优先。 */
  cesium?: CesiumPluginOptions;
  /** 2D/3D 视图切换回调（core 事件表无此类型，业务经此感知）。 */
  onViewModeChange?: (mode: AtlasViewMode) => void;
  /**
   * 交互工具插件按插件独立开关（独立插拔，见 docs/PLUGINS.md）：
   * { compare: true, measures: {…options}, export: false }；
   * true/对象=构造后自动启用，false/缺省=只注册不启用（零加载）。
   */
  tools?: Record<string, boolean | Record<string, unknown>>;
}

/** 视图模式：2d=MapLibre，3d=Cesium 真三维。 */
export type AtlasViewMode = "2d" | "3d";

export interface TerrainState {
  enabled: boolean;
  exaggeration: number;
  /**
   * 当前三维地形口径：quantized-mesh = 同源真地形已加载（真实高程
   * 仅在 bounds 内，范围外椭球）；ellipsoid = 未配置/加载失败降级，
   * 无真实高程，明示不冒充。
   */
  terrain: CesiumTerrainKind;
  /** 真地形服务目录 URL；椭球降级为 null。 */
  url: string | null;
  /** DEM 真实高程范围；未知/椭球为 null。 */
  bounds: TerrainBounds | null;
  credit: string | null;
  note: string;
}

export interface DegradationState {
  basemap: "loading" | "ok" | "degraded-empty-style";
  worker: "unknown" | "ok" | "error";
  lastError?: MapErrorPayload;
}

export interface AddObjectsResult {
  addedIds: string[];
  /** 明示跳过的对象（如 model 第 0 期不渲染），不静默丢弃。 */
  skipped: { id: string; reason: string }[];
}

export interface BoxSelectOptions {
  mode?: "replace" | "append" | "invert";
}

export interface LoadLayerOptions {
  /** 点要素展示聚合（MapLibre 原生 cluster，仅展示口径）；默认关。 */
  cluster?: boolean;
  /** 覆盖图层自带样式（不落库）。 */
  style?: LayerStyle;
  visible?: boolean;
  /** 要素分页拉取上限（默认 10000），超出明示 truncated。 */
  maxFeatures?: number;
  pageSize?: number;
}

export interface LoadLayerResult {
  layerId: string;
  source: "layer" | "snapshot";
  snapshotId?: string;
  snapshotVersion?: number | string;
  featureCount: number;
  truncated: boolean;
  skippedNoGeometry: number;
}

export interface LoadedLayerInfo {
  layerId: string;
  source: "layer" | "snapshot";
  snapshotId?: string;
  snapshotVersion?: number | string;
  featureCount: number;
  visible: boolean;
  cluster: boolean;
}

interface LoadedLayerState extends LoadedLayerInfo {
  style: NormalizedLayerStyle;
  data: AtlasFeatureCollection;
  featureIds: Set<string>;
}

interface AggregateState {
  layerId: string;
  data: AtlasFeatureCollection;
  result: AggregateResult;
}

// ---------- 第 2 期公开类型 ----------
export interface ShowTrackResult {
  trackId: string;
  pointCount: number;
  segmentCount: number;
  gapCount: number;
}

export interface TrackPlaybackState {
  trackId: string | null;
  playing: boolean;
  speed: number;
  follow: boolean;
  /** 当前回放时刻（ISO）；无轨迹时为 null。 */
  at: string | null;
  /** 当前采样点位置（真实采样，不插值）；gap 内为上一采样点。 */
  lngLat: LngLat | null;
  inGap: boolean;
  /** 0..1 进度（按采样时间跨度）。 */
  fraction: number;
}

export interface TrackingHandle {
  trackId: string;
  stop: () => void;
}

export interface GeofenceSubscription {
  close: () => void;
}

export interface LoadResourcesResult {
  count: number;
  /** 位置无法解析明示跳过的资源 id。 */
  skippedIds: string[];
  markerCount: number;
  /** 图标标记上限截断时为 true（圆点图层仍全量）。 */
  markersTruncated: boolean;
}

export interface ResourceDetail {
  resource: Resource;
  category?: ResourceCategory;
  /** 按类别 fields/detailCard 顺序的详情行（缺值明示为空）。 */
  rows: { name: string; label: string; value: unknown }[];
}

interface OverlayState {
  data: AtlasFeatureCollection;
  fillOpacity: number;
  lineWidth: number;
  circleRadius: number;
}

interface TrackState {
  trackId: string;
  points: TrackPosition[];
  gaps: TrackGap[];
  gapSeconds?: number;
  marker: Marker | null;
  playback: {
    playing: boolean;
    speed: number;
    follow: boolean;
    /** 回放虚拟时刻 epoch ms。 */
    atMs: number;
    timer: ReturnType<typeof setInterval> | null;
    lastTickMs: number;
    lastSampleAt: string | null;
  };
}

const RESOURCE_MARKER_LIMIT = 500;

const EMPTY_STYLE: StyleSpecification = {
  version: 8,
  sources: {},
  layers: [
    { id: "atlas-background", type: "background",
      paint: { "background-color": "#e8edf2" } },
  ],
} as StyleSpecification;

export class AtlasMap {
  /** 底层 MapLibre 实例（逃生舱；业务优先用本类 API 与事件）。 */
  readonly map: MapLibreMap;
  /**
   * 交互工具插件注册表（独立插拔）：register/unregister/enable/
   * disable/toggle/list，单插件故障隔离，见 docs/PLUGINS.md。
   */
  readonly tools: ToolRegistry;
  private readonly bus: EventBus;
  private readonly options: AtlasMapOptions;
  private readonly containerEl: HTMLElement;
  private objects = new Map<string, SceneObject>();
  private markers = new Map<string, Marker>();
  private selectedIds = new Set<string>();
  private scene: Scene | null = null;
  private styleReady = false;
  private degradation: DegradationState = { basemap: "loading", worker: "unknown" };
  private fallbackApplied = false;
  private boxSelectMode: BoxSelectOptions["mode"] | null = null;
  private boxEl: HTMLDivElement | null = null;
  private boxStart: { x: number; y: number } | null = null;
  private client: AtlasClient;
  private loadedLayers = new Map<string, LoadedLayerState>();
  private aggregates = new Map<string, AggregateState>();
  // 第 2 期状态
  private overlays = new Map<string, OverlayState>();
  private topologyResults = new Map<string, AtlasFeatureCollection>();
  private geofences: Geofence[] = [];
  private trackState: TrackState | null = null;
  private resourceCategories = new Map<string, ResourceCategory>();
  private resources: Resource[] = [];
  private resourceFilter: {
    categoryId?: string; q?: string;
    props?: Record<string, string | number | boolean>;
  } = {};
  private resourceMarkers = new Map<string, Marker>();
  private hiddenResourceCategories = new Set<string>();
  private streamControllers = new Set<AbortController>();
  private boundHoverLayers = new Set<string>();
  private cesiumView: AtlasCesiumView | null = null;
  private cesiumContainer: HTMLDivElement | null = null;
  private cesiumLoading: Promise<AtlasCesiumView> | null = null;
  private viewMode: AtlasViewMode = "2d";
  private terrainState: TerrainState = {
    enabled: false, exaggeration: 1, terrain: "ellipsoid",
    url: null, bounds: null, credit: null,
    note: "未启用地形夸张；三维地形未加载（配置 cesium.terrainUrl 后真加载 quantized-mesh）",
  };
  private readyPromise: Promise<DegradationState>;
  private resolveReady!: (state: DegradationState) => void;
  private destroyed = false;
  private stopCtrlIcons: (() => void) | null = null;

  constructor(options: AtlasMapOptions) {
    this.options = options;
    this.client = options.client ?? new AtlasClient({
      baseUrl: options.apiBase ?? "",
      accessKey: options.accessKey,
      accessKeyHeader: options.accessKeyHeader,
    });
    this.bus = new EventBus({
      onHandlerError: (type, error) => {
        this.reportError({
          kind: "other",
          message: `事件处理器异常（${type}）：${error instanceof Error ? error.message : String(error)}`,
          degraded: this.degradation.basemap !== "ok",
        });
      },
    });
    const el = typeof options.container === "string"
      ? document.getElementById(options.container)
      : options.container;
    if (!el) throw new Error(`AtlasMap: 容器不存在：${String(options.container)}`);
    this.containerEl = el;
    if (getComputedStyle(el).position === "static") el.style.position = "relative";

    if (options.workerUrl) {
      try {
        maplibregl.setWorkerUrl(options.workerUrl);
      } catch (error) {
        this.degradation.worker = "error";
        this.reportError({
          kind: "worker",
          message: `Worker URL 设置失败：${error instanceof Error ? error.message : String(error)}`,
          degraded: true,
        });
      }
    }

    this.readyPromise = new Promise((resolve) => { this.resolveReady = resolve; });

    // MapLibre v6 要求 sprite/glyphs 为绝对 URL；底图包 style.json
    // 只写相对路径以便换域名/内网部署，这里按样式文件地址统一
    // 绝对化（sprite/glyphs/tiles/url/data），不写死主机名。
    const styleBase = typeof options.style === "string"
      ? new URL(options.style, window.location.href).href
      : window.location.href;
    this.map = new maplibregl.Map({
      container: el,
      style: options.style,
      transformStyle: (_previous, next) => absolutizeStyleUrls(next, styleBase),
      center: (options.center
        ? [options.center[0], options.center[1]]
        : [121.4998, 31.2397]) as [number, number],
      zoom: options.zoom ?? 13,
      attributionControl: {
        compact: true,
        customAttribution: options.attribution ?? "© OpenStreetMap contributors",
      },
      transformRequest: (url: string) => this.transformRequest(url),
    });
    this.map.addControl(new maplibregl.NavigationControl(), "top-right");
    this.map.addControl(new maplibregl.ScaleControl(), "bottom-left");
    // 浮动控件图标统一 Tabler：观察 body 以覆盖插件异步控件与
    // 导出弹窗（挂 body）；装饰幂等，销毁时断开
    this.stopCtrlIcons = observeMapControls(document.body);

    // 交互工具插件：只注册定义（零加载），按配置自动启用者才拉 chunk
    this.tools = new ToolRegistry(
      (id, toolOptions): ToolContext => ({
        map: this.map,
        container: this.containerEl,
        style: this.options.style,
        options: toolOptions,
        emit: (event, payload) => {
          void this.bus.emit("tool:event", { id, event, payload });
        },
        createMap: (container, opts) => this.createSecondMap(container, opts),
      }),
      (status) => {
        void this.bus.emit("tool:state", {
          id: status.manifest.id,
          state: status.state,
          ...(status.error ? { error: status.error } : {}),
        });
        if (status.state === "error") {
          this.reportError({
            kind: "other",
            message: `工具插件 ${status.manifest.name} 加载失败已隔离降级：${status.error ?? ""}`,
            degraded: true,
          });
        }
      },
    );
    for (const definition of BUILTIN_TOOLS) this.tools.register(definition);
    for (const [id, config] of Object.entries(options.tools ?? {})) {
      if (config === false) continue;
      void this.tools.enable(id, config === true ? {} : config);
    }

    this.map.on("load", () => {
      if (this.degradation.basemap === "loading") this.degradation.basemap = "ok";
      if (this.degradation.worker === "unknown") this.degradation.worker = "ok";
      this.styleReady = true;
      this.renderObjects();
      this.renderAllLayers();
      this.renderAllOverlays();
      void this.bus.emit("map:load", {
        degraded: this.degradation.basemap !== "ok",
      });
      this.resolveReady(this.getDegradationState());
    });
    // 样式重载（降级切空样式）后重挂对象层
    this.map.on("styledata", () => {
      if (!this.styleReady) return;
      if (!this.map.getSource(SCENE_SOURCE_ID)) this.renderObjects();
      // 降级切空样式后图层源丢失：按已加载状态重挂
      for (const state of this.loadedLayers.values()) {
        if (!this.map.getSource(layerSourceId(state.layerId))) {
          this.renderLoadedLayer(state);
        }
      }
      for (const agg of this.aggregates.values()) {
        if (!this.map.getSource(aggregateSourceId(agg.layerId))) {
          this.renderAggregate(agg);
        }
      }
      // 第 2 期叠加层（拓扑/围栏/轨迹/资源）样式重载后重挂
      for (const sourceId of this.overlays.keys()) {
        if (!this.map.getSource(sourceId)) this.renderOverlay(sourceId);
      }
    });
    this.map.on("error", (event) => this.handleMapError(event));
    this.map.on("click", (event) => {
      if (this.boxSelectMode) return; // 框选模式下点击不触发点选
      // 命中展示聚合簇：放大展开，不冒充要素点选
      if (this.tryExpandCluster([event.point.x, event.point.y])) return;
      const features = this.queryAtPoint(
        [event.lngLat.lng, event.lngLat.lat],
        [event.point.x, event.point.y],
      );
      void this.emitWithSelection("feature:click", {
        lngLat: [event.lngLat.lng, event.lngLat.lat],
        features,
      });
      // 富资源点选详情事件（与 feature:click 并行，业务取详情卡数据）
      const resourceHit = features.find((f) => f.type === "resource");
      if (resourceHit) {
        const resource = this.resources.find((r) => r.id === resourceHit.id);
        if (resource) {
          void this.bus.emit("resource:click", {
            resource,
            categoryId: resource.categoryId,
            lngLat: resourcePositionLngLat(resource.position) ??
              [event.lngLat.lng, event.lngLat.lat],
          });
        }
      }
    });
    for (const layerId of SCENE_LAYER_IDS) {
      this.map.on("mouseenter", layerId, () => {
        this.map.getCanvas().style.cursor = "pointer";
      });
      this.map.on("mouseleave", layerId, () => {
        this.map.getCanvas().style.cursor = this.boxSelectMode ? "crosshair" : "";
      });
    }
    this.bindBoxSelectPointer();
  }

  // ---------- 事件（设计第 13 章） ----------
  on<K extends AtlasEventType>(
    type: K, handler: EventHandler<AtlasEventMap[K]>,
  ): () => void {
    return this.bus.on(type, handler);
  }
  off<K extends AtlasEventType>(
    type: K, handler: EventHandler<AtlasEventMap[K]>,
  ): void {
    this.bus.off(type, handler);
  }
  /** 中间件：拦截/改写选中集、审计、埋点。 */
  use(middleware: EventMiddleware): () => void {
    return this.bus.use(middleware);
  }

  /** 地图就绪（含降级就绪）后 resolve，携带降级状态供业务明示。 */
  ready(): Promise<DegradationState> {
    return this.readyPromise;
  }

  getDegradationState(): DegradationState {
    return { ...this.degradation };
  }

  // ---------- Scene 与对象 ----------
  /**
   * 加载 Scene：协议校验（版本/crs/对象）失败抛 SceneValidationError；
   * 未知对象类型明示跳过；相机按 scene.camera 定位。
   */
  addScene(sceneInput: Scene): AddObjectsResult {
    const scene = assertScene(sceneInput);
    const validation = validateScene(scene);
    this.scene = scene;
    if (scene.camera) this.setCamera(scene.camera, false);
    const result = this.addSceneObjects(scene.objects);
    void this.bus.emit("scene:load", {
      scene, skippedObjectIds: validation.skippedObjectIds,
    });
    return result;
  }

  addSceneObjects(objects: readonly SceneObject[]): AddObjectsResult {
    const addedIds: string[] = [];
    const skipped: { id: string; reason: string }[] = [];
    for (const obj of objects) {
      // model 与其它三类同等存储：2D 以标注针呈现位置，
      // 3D（Cesium）按 asset/heading/scale 渲染 glTF 真模型。
      this.objects.set(obj.id, obj);
      addedIds.push(obj.id);
    }
    if (this.styleReady) this.renderObjects();
    this.syncCesiumObjects();
    return { addedIds, skipped };
  }

  removeSceneObjects(ids: readonly string[]): void {
    for (const id of ids) {
      this.objects.delete(id);
      this.selectedIds.delete(id);
      this.markers.get(id)?.remove();
      this.markers.delete(id);
    }
    if (this.styleReady) this.renderObjects();
    this.syncCesiumObjects();
  }

  clearSceneObjects(): void {
    this.removeSceneObjects([...this.objects.keys()]);
  }

  getSceneObjects(): SceneObject[] {
    return [...this.objects.values()];
  }

  setCamera(camera: Camera, animate = true): void {
    const opts = {
      center: camera.center as [number, number],
      zoom: camera.zoom,
      pitch: camera.pitch ?? 0,
      bearing: camera.bearing ?? 0,
    };
    if (animate) this.map.flyTo(opts);
    else this.map.jumpTo(opts);
  }

  flyToBookmark(name: string): boolean {
    const bookmark = this.scene?.bookmarks?.find((b) => b.name === name);
    if (!bookmark) return false;
    this.setCamera(bookmark, true);
    return true;
  }

  // ---------- 查询（设计第 10 章；仅已渲染要素，口径明示） ----------
  /**
   * 点选查询：queryRenderedFeatures 命中路径/区域 + HTML 标注近邻命中。
   * 注意口径：只查当前已渲染要素，不等于后端空间查询（第 1/2 期）。
   */
  queryAtPoint(lngLat: LngLat, point?: [number, number]): SelectedFeature[] {
    const features: SelectedFeature[] = [];
    const layers = this.queryableLayerIds();
    if (layers.length > 0 && this.styleReady) {
      const px = point ?? (() => {
        const p = this.map.project(lngLat as [number, number]);
        return [p.x, p.y] as [number, number];
      })();
      // 6px 容差框，提升细线点选命中率
      const rendered = this.map.queryRenderedFeatures(
        [[px[0] - 6, px[1] - 6], [px[0] + 6, px[1] + 6]],
        { layers: [...layers] },
      );
      for (const f of rendered) features.push(this.toSelectedFeature(f, lngLat));
    }
    return dedupeFeatures(features);
  }

  /**
   * 范围查询：渲染要素（框内）+ 标注/路径/区域几何判定合并去重。
   * 几何判定走 core 框选工具，保证底图降级时对象层仍可查。
   */
  queryInBBox(bbox: BBox): SelectedFeature[] {
    const features: SelectedFeature[] = [];
    const layers = this.queryableLayerIds();
    if (layers.length > 0 && this.styleReady) {
      const sw = this.map.project([bbox[0], bbox[1]]);
      const ne = this.map.project([bbox[2], bbox[3]]);
      const rendered = this.map.queryRenderedFeatures(
        [[Math.min(sw.x, ne.x), Math.min(sw.y, ne.y)],
         [Math.max(sw.x, ne.x), Math.max(sw.y, ne.y)]],
        { layers: [...layers] },
      );
      for (const f of rendered) features.push(this.toSelectedFeature(f));
    }
    for (const obj of selectObjectsByBBox(this.getSceneObjects(), bbox)) {
      features.push(this.objectToFeature(obj));
    }
    return dedupeFeatures(features);
  }

  // ---------- 框选 ----------
  /** 开启拖拽框选模式（禁用拖拽平移）；mode 支持追加/反选。 */
  enableBoxSelect(options: BoxSelectOptions = {}): void {
    this.boxSelectMode = options.mode ?? "replace";
    this.map.dragPan.disable();
    this.map.boxZoom.disable();
    this.map.getCanvas().style.cursor = "crosshair";
  }

  disableBoxSelect(): void {
    this.boxSelectMode = null;
    this.map.dragPan.enable();
    this.map.boxZoom.enable();
    this.map.getCanvas().style.cursor = "";
    this.clearBoxEl();
  }

  isBoxSelectEnabled(): boolean {
    return this.boxSelectMode !== null;
  }

  getSelection(): string[] {
    return [...this.selectedIds];
  }

  clearSelection(): void {
    this.selectedIds.clear();
    this.refreshSelectionStyles();
    void this.bus.emit("selection:change", { selectedIds: [] });
  }

  select(ids: readonly string[]): void {
    this.selectedIds = new Set(ids.filter((id) =>
      this.objects.has(id) ||
      [...this.loadedLayers.values()].some((l) => l.featureIds.has(id))));
    this.refreshSelectionStyles();
    void this.bus.emit("selection:change", { selectedIds: this.getSelection() });
  }

  /** 同源第二地图（对比/鹰眼工具用）：复用样式绝对化与鉴权注入。 */
  private createSecondMap(
    container: HTMLElement,
    opts: { style?: string | object; interactive?: boolean; zoomOffset?: number } = {},
  ): MapLibreMap {
    const style = opts.style ?? this.options.style;
    const styleBase = typeof style === "string"
      ? new URL(style, window.location.href).href
      : window.location.href;
    const center = this.map.getCenter();
    return new maplibregl.Map({
      container,
      style: style as string | StyleSpecification,
      transformStyle: (_previous, next) => absolutizeStyleUrls(next, styleBase),
      center: [center.lng, center.lat],
      zoom: Math.max(0, this.map.getZoom() - (opts.zoomOffset ?? 0)),
      bearing: this.map.getBearing(),
      pitch: this.map.getPitch(),
      interactive: opts.interactive ?? true,
      attributionControl: false,
      transformRequest: (url: string) => this.transformRequest(url),
    });
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.stopCtrlIcons?.();
    this.stopCtrlIcons = null;
    this.tools.disableAll();
    this.clearBoxEl();
    this.stopAllStreams();
    this.pauseTrack();
    this.trackState?.marker?.remove();
    this.trackState = null;
    for (const marker of this.resourceMarkers.values()) marker.remove();
    this.resourceMarkers.clear();
    this.loadedLayers.clear();
    this.aggregates.clear();
    this.overlays.clear();
    for (const marker of this.markers.values()) marker.remove();
    this.markers.clear();
    this.cesiumView?.destroy();
    this.cesiumView = null;
    this.cesiumContainer?.remove();
    this.cesiumContainer = null;
    this.bus.clear();
    this.map.remove();
  }

  // ---------- 第 1 期：图层 / 快照 / 聚合 ----------
  /** 数据客户端（业务也可直接用它调图层/要素/资产接口）。 */
  getClient(): AtlasClient {
    return this.client;
  }

  /** 更新 access_key：重建数据客户端并同步瓦片请求头注入。 */
  setAccessKey(accessKey?: string): void {
    this.options.accessKey = accessKey;
    this.client = new AtlasClient({
      baseUrl: this.options.apiBase ?? "",
      accessKey,
      accessKeyHeader: this.options.accessKeyHeader,
    });
    // 旧 key 的 SSE 订阅关闭明示，业务需以新 key 重新订阅
    if (this.streamControllers.size > 0) {
      this.stopAllStreams();
      this.reportError({
        kind: "other",
        message: "access_key 已变更，围栏/轨迹事件订阅已关闭，请重新订阅",
        degraded: this.degradation.basemap !== "ok",
      });
    }
  }

  /**
   * 加载图层草稿态：拉图层元数据（样式）+ 要素分页，真实渲染点/线/面。
   * 无 key 401 / scope 不足 403 以 AtlasApiError 抛出，不假装空图层。
   */
  async loadLayer(
    layerId: string, options: LoadLayerOptions = {},
  ): Promise<LoadLayerResult> {
    const layer = await this.client.getLayer(layerId);
    const pageSize = options.pageSize ?? 1000;
    const maxFeatures = options.maxFeatures ?? 10000;
    const features = [];
    let truncated = false;
    for (let offset = 0; offset < maxFeatures; offset += pageSize) {
      const page = await this.client.listFeatures(layerId, {
        limit: Math.min(pageSize, maxFeatures - offset), offset,
      });
      features.push(...page.features);
      const total = page.meta?.total;
      if (page.features.length < Math.min(pageSize, maxFeatures - offset)) break;
      if (total !== undefined && features.length >= total) break;
      if (offset + pageSize >= maxFeatures) truncated = true;
    }
    const { collection, skippedNoGeometry } = featuresToGeoJSON(features, {
      layerId,
    });
    const state: LoadedLayerState = {
      layerId, source: "layer",
      featureCount: collection.features.length,
      visible: options.visible ?? true,
      cluster: options.cluster ?? false,
      style: normalizeLayerStyle(options.style ?? layer.style),
      data: collection,
      featureIds: new Set(collection.features.map((f) => String(f.id))),
    };
    this.loadedLayers.set(layerId, state);
    if (this.styleReady) this.renderLoadedLayer(state);
    const result: LoadLayerResult = {
      layerId, source: "layer", featureCount: state.featureCount,
      truncated, skippedNoGeometry,
    };
    void this.bus.emit("layer:load", { ...result });
    return result;
  }

  /**
   * 加载不可变快照内容渲染（消费端口径：只读快照，不引用草稿态）。
   * 图层键为快照所属 layerId，同图层草稿态渲染会被替换。
   */
  async loadSnapshot(
    snapshotId: string, options: LoadLayerOptions = {},
  ): Promise<LoadLayerResult> {
    const detail = await this.client.getSnapshot(snapshotId);
    const layerId = detail.meta.layerId;
    const { collection, skippedNoGeometry } = featuresToGeoJSON(
      detail.content?.features ?? [], {
        layerId, snapshotId, snapshotVersion: detail.meta.version,
      });
    const state: LoadedLayerState = {
      layerId, source: "snapshot", snapshotId,
      snapshotVersion: detail.meta.version,
      featureCount: collection.features.length,
      visible: options.visible ?? true,
      cluster: options.cluster ?? false,
      style: normalizeLayerStyle(options.style ?? detail.style),
      data: collection,
      featureIds: new Set(collection.features.map((f) => String(f.id))),
    };
    this.loadedLayers.set(layerId, state);
    if (this.styleReady) this.renderLoadedLayer(state);
    const result: LoadLayerResult = {
      layerId, source: "snapshot", snapshotId,
      snapshotVersion: detail.meta.version,
      featureCount: state.featureCount, truncated: false, skippedNoGeometry,
    };
    void this.bus.emit("snapshot:change", {
      layerId, snapshotId, version: detail.meta.version,
    });
    void this.bus.emit("layer:load", { ...result });
    return result;
  }

  /** 第 0 期桩名保留：等价 loadSnapshot（真实实现，非桩）。 */
  addLayerSnapshot(
    snapshotId: string, options: LoadLayerOptions = {},
  ): Promise<LoadLayerResult> {
    return this.loadSnapshot(snapshotId, options);
  }

  /** 切换某图层当前渲染的快照版本（按 snapshotId 拉取替换）。 */
  async switchSnapshot(
    layerId: string, snapshotId: string, options: LoadLayerOptions = {},
  ): Promise<LoadLayerResult> {
    const previous = this.loadedLayers.get(layerId);
    const result = await this.loadSnapshot(snapshotId, {
      cluster: previous?.cluster, visible: previous?.visible, ...options,
    });
    if (result.layerId !== layerId) {
      throw new Error(
        `快照 ${snapshotId} 属于图层 ${result.layerId}，与目标图层 ${layerId} 不一致，已按快照所属图层渲染`);
    }
    return result;
  }

  removeLayer(layerId: string): void {
    this.loadedLayers.delete(layerId);
    this.clearAggregate(layerId);
    if (this.styleReady) {
      const ids = layerRenderLayerIds(layerId);
      for (const id of Object.values(ids)) {
        if (this.map.getLayer(id)) this.map.removeLayer(id);
      }
      const sourceId = layerSourceId(layerId);
      if (this.map.getSource(sourceId)) this.map.removeSource(sourceId);
    }
    void this.bus.emit("layer:remove", { layerId });
  }

  setLayerVisibility(layerId: string, visible: boolean): void {
    const state = this.loadedLayers.get(layerId);
    if (state) state.visible = visible;
    if (this.styleReady) {
      for (const id of Object.values(layerRenderLayerIds(layerId))) {
        if (this.map.getLayer(id)) {
          this.map.setLayoutProperty(id, "visibility",
            visible ? "visible" : "none");
        }
      }
    }
    void this.bus.emit("layer:visibility", { layerId, visible });
  }

  /** 更新已加载图层样式（本地渲染，不落库；落库走 client.updateLayer）。 */
  updateLayerStyle(layerId: string, style: LayerStyle): void {
    const state = this.loadedLayers.get(layerId);
    if (!state) throw new Error(`图层未加载，无法更新样式：${layerId}`);
    state.style = normalizeLayerStyle({ ...state.style, ...style });
    if (this.styleReady) this.applyLayerPaint(state);
  }

  /** 开关点要素展示聚合（重建源；仅展示，不改变要素数据口径）。 */
  setLayerCluster(layerId: string, cluster: boolean): void {
    const state = this.loadedLayers.get(layerId);
    if (!state) throw new Error(`图层未加载，无法切换聚合：${layerId}`);
    if (state.cluster === cluster) return;
    state.cluster = cluster;
    if (this.styleReady) {
      const ids = layerRenderLayerIds(layerId);
      for (const id of Object.values(ids)) {
        if (this.map.getLayer(id)) this.map.removeLayer(id);
      }
      const sourceId = layerSourceId(layerId);
      if (this.map.getSource(sourceId)) this.map.removeSource(sourceId);
      this.renderLoadedLayer(state);
    }
  }

  getLoadedLayers(): LoadedLayerInfo[] {
    return [...this.loadedLayers.values()].map(({
      layerId, source, snapshotId, snapshotVersion, featureCount, visible, cluster,
    }) => ({ layerId, source, snapshotId, snapshotVersion, featureCount, visible, cluster }));
  }

  /**
   * 展示后端聚合结果（grid/dbscan）：圆半径随 count 缩放。
   * 口径明示：仅展示后端返回的聚类，不做前端拓扑判定。
   */
  showAggregate(layerId: string, result: AggregateResult): { clusterCount: number; skipped: number } {
    const { collection, skipped } = aggregateToGeoJSON(result, layerId);
    const state: AggregateState = { layerId, data: collection, result };
    this.aggregates.set(layerId, state);
    if (this.styleReady) this.renderAggregate(state);
    void this.bus.emit("aggregate:load", {
      layerId, method: String(result.method),
      totalFeatures: result.totalFeatures,
      clusterCount: collection.features.length, note: result.note,
    });
    return { clusterCount: collection.features.length, skipped };
  }

  /** 调后端 /aggregate 并展示结果。 */
  async loadAggregate(
    request: AggregateRequest,
  ): Promise<AggregateResult> {
    const result = await this.client.aggregate(request);
    this.showAggregate(request.layerId, result);
    return result;
  }

  clearAggregate(layerId?: string): void {
    const targets = layerId ? [layerId] : [...this.aggregates.keys()];
    for (const id of targets) {
      this.aggregates.delete(id);
      if (this.styleReady) {
        const { circle } = aggregateRenderLayerIds(id);
        if (this.map.getLayer(circle)) this.map.removeLayer(circle);
        const sourceId = aggregateSourceId(id);
        if (this.map.getSource(sourceId)) this.map.removeSource(sourceId);
      }
    }
  }

  // ---------- 第 2 期：拓扑 ----------
  /**
   * 拓扑包含判定（后端唯一口径）。
   * - 第二参为几何/要素：单次 contains {a: 几何, b: 点}。
   * - 第二参为图层 id（第 0 期桩签名兼容）：拉图层要素逐个判定，
   *   命中即返回并带 featureId；上限 maxFeatures（默认 200），
   *   超出明示 truncated，不假装查完全部。
   */
  async queryTopologyContains(
    lngLat: LngLat,
    layerIdOrGeometry: string | TopologyOperand,
    options: { maxFeatures?: number } = {},
  ): Promise<TopologyPredicateResult & {
    featureId?: string; checked: number; truncated?: boolean;
  }> {
    if (typeof layerIdOrGeometry !== "string") {
      const result = await this.client.topologyContains({
        a: layerIdOrGeometry, b: { type: "Point", coordinates: lngLat },
      });
      void this.bus.emit("topology:result", {
        operation: "contains", engine: result.engine, note: result.note,
      });
      return { ...result, checked: 1 };
    }
    const maxFeatures = options.maxFeatures ?? 200;
    const { features, meta } = await this.client.listFeatures(
      layerIdOrGeometry, { limit: maxFeatures, offset: 0 });
    let checked = 0;
    let last: TopologyPredicateResult | null = null;
    for (const feature of features) {
      if (!feature.geometry) continue;
      checked++;
      last = await this.client.topologyContains({
        a: feature.geometry, b: { type: "Point", coordinates: lngLat },
      });
      if (last.result) {
        void this.bus.emit("topology:result", {
          operation: "contains", engine: last.engine, note: last.note,
        });
        return {
          ...last,
          featureId: feature.id !== undefined ? String(feature.id) : undefined,
          checked,
        };
      }
    }
    const truncated = (meta?.total ?? features.length) > features.length;
    const result: TopologyPredicateResult = last ?? {
      operation: "contains", result: false,
      note: "图层无可判定几何要素",
    };
    void this.bus.emit("topology:result", {
      operation: "contains", engine: result.engine, note: result.note,
    });
    return { ...result, checked, truncated };
  }

  /** 通用拓扑判定（contains/intersects/within/dwithin），不绘制。 */
  async topologyPredicate(
    operation: "contains" | "intersects" | "within" | "dwithin",
    input: TopologyPredicateInput,
  ): Promise<TopologyPredicateResult> {
    const result = await this.client.topology<TopologyPredicateResult>(
      operation, { ...input });
    void this.bus.emit("topology:result", {
      operation, engine: result.engine, note: result.note,
    });
    return result;
  }

  /** 缓冲区：调后端并绘制结果面（拓扑结果图层，可与 route 等共存）。 */
  async topologyBuffer(
    input: TopologyBufferInput,
    options: { render?: boolean; id?: string } = {},
  ): Promise<TopologyGeometryResult> {
    const result = await this.client.topologyBuffer(input);
    if (options.render !== false) {
      this.showTopologyResult("buffer", result.result, options.id);
    }
    void this.bus.emit("topology:result", {
      operation: "buffer", engine: result.engine, note: result.note,
    });
    return result;
  }

  /** 并/交/差：调后端并绘制结果几何。 */
  async topologyCombine(
    operation: "union" | "intersection" | "difference",
    input: TopologyPredicateInput,
    options: { render?: boolean; id?: string } = {},
  ): Promise<TopologyGeometryResult> {
    const result = await this.client.topology<TopologyGeometryResult>(
      operation, { ...input });
    if (options.render !== false) {
      this.showTopologyResult(operation, result.result, options.id);
    }
    void this.bus.emit("topology:result", {
      operation, engine: result.engine, note: result.note,
    });
    return result;
  }

  /** 最近要素：调后端并绘制命中点（properties._distanceMeters 为距离）。 */
  async topologyNearest(
    input: TopologyNearestInput,
    options: { render?: boolean; id?: string } = {},
  ): Promise<TopologyNearestResult> {
    const result = await this.client.topologyNearest(input);
    if (options.render !== false) {
      this.showTopologyResult("nearest", result.result, options.id);
    }
    void this.bus.emit("topology:result", {
      operation: "nearest", engine: result.engine, note: result.note,
    });
    return result;
  }

  /**
   * 路径规划：planRoute({networkId, from, to}) 并绘制路线。
   * 路网口径（演示路网非导航数据等）以返回 note 为准，业务须明示。
   */
  async planRoute(
    input: RouteInput,
    options: { render?: boolean; id?: string } = {},
  ): Promise<RouteResult> {
    const result = await this.client.planRoute(input);
    if (options.render !== false) {
      this.showTopologyResult("route", result.result, options.id);
    }
    void this.bus.emit("topology:result", {
      operation: "route", engine: result.engine, note: result.note,
    });
    return result;
  }

  /** 第 0 期桩名兼容：queryRoute(from, to, networkId)。 */
  queryRoute(
    from: LngLat, to: LngLat, networkId?: string,
  ): Promise<RouteResult> {
    if (!networkId) {
      throw new Error(
        "路径规划需要 networkId：先经 client.createRoadNetwork 导入路网，" +
        "再以 planRoute({networkId, from, to}) 调用");
    }
    return this.planRoute({ networkId, from, to });
  }

  /** 等时圈：isochrone({networkId, from, maxMinutes}) 并绘制结果面。 */
  async isochrone(
    input: IsochroneInput,
    options: { render?: boolean; id?: string } = {},
  ): Promise<IsochroneResult> {
    const result = await this.client.isochrone(input);
    if (options.render !== false) {
      this.showTopologyResult("isochrone", result.result, options.id);
    }
    void this.bus.emit("topology:result", {
      operation: "isochrone", engine: result.engine, note: result.note,
    });
    return result;
  }

  /** 第 0 期桩名兼容：queryIsochrone(center, minutes, networkId)。 */
  queryIsochrone(
    center: LngLat, minutes: number, networkId?: string,
  ): Promise<IsochroneResult> {
    if (!networkId) {
      throw new Error(
        "等时圈需要 networkId：先经 client.createRoadNetwork 导入路网，" +
        "再以 isochrone({networkId, from, maxMinutes}) 调用");
    }
    return this.isochrone({ networkId, from: center, maxMinutes: minutes });
  }

  /**
   * 绘制拓扑结果到拓扑结果图层。id 缺省为 operation，
   * 不同 id 的结果共存（如 buffer+route+isochrone 同屏）。
   */
  showTopologyResult(
    operation: TopologyOperation | string,
    result: unknown,
    id?: string,
  ): { featureCount: number } {
    const collection = topologyResultToGeoJSON(operation, result);
    this.topologyResults.set(id ?? operation, collection);
    this.refreshTopologyOverlay();
    return { featureCount: collection.features.length };
  }

  /** 清除拓扑结果：给 id 清单个，不给清全部。 */
  clearTopology(id?: string): void {
    if (id) this.topologyResults.delete(id);
    else this.topologyResults.clear();
    this.refreshTopologyOverlay();
  }

  private refreshTopologyOverlay(): void {
    const features: AtlasFeature[] = [];
    for (const collection of this.topologyResults.values()) {
      features.push(...collection.features);
    }
    this.setOverlay(TOPOLOGY_SOURCE_ID,
      { type: "FeatureCollection", features },
      { fillOpacity: 0.22, lineWidth: 4, circleRadius: 7 });
  }

  // ---------- 第 2 期：围栏 ----------
  /** 拉取围栏清单并渲染围栏图层（停用围栏灰显）。 */
  async loadGeofences(): Promise<Geofence[]> {
    const geofences = await this.client.listGeofences();
    this.showGeofences(geofences);
    return geofences;
  }

  showGeofences(geofences: readonly Geofence[]): void {
    this.geofences = [...geofences];
    this.setOverlay(GEOFENCE_SOURCE_ID, geofencesToGeoJSON(geofences),
      { fillOpacity: 0.15, lineWidth: 2.5, circleRadius: 6 });
  }

  getGeofences(): Geofence[] {
    return [...this.geofences];
  }

  clearGeofences(): void {
    this.geofences = [];
    this.setOverlay(GEOFENCE_SOURCE_ID,
      { type: "FeatureCollection", features: [] },
      { fillOpacity: 0.15, lineWidth: 2.5, circleRadius: 6 });
  }

  /**
   * 订阅围栏事件（SSE /events/stream，Bearer 头 fetch 流式读）：
   * 事件经类型化总线发出 geofence:enter/exit/dwell/uncertain 与
   * track:update；handler 可选同步回调原始归一化事件。
   * geofenceId 给定时只转发该围栏事件（track:update 仍转发）。
   * 流异常经 onError/map:error 明示，不静默断开假装正常。
   */
  subscribeGeofenceEvents(
    geofenceId?: string,
    handler?: (event: ServerEvent) => void,
    options: { since?: string } = {},
  ): GeofenceSubscription {
    const controller = new AbortController();
    this.streamControllers.add(controller);
    void this.client.streamEvents({
      since: options.since,
      signal: controller.signal,
      onEvent: (event) => {
        if (geofenceId && event.geofenceId &&
            event.geofenceId !== geofenceId) return;
        handler?.(event);
        this.dispatchServerEvent(event);
      },
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return; // 主动关闭不报错
      this.reportError({
        kind: "other",
        message: `围栏事件订阅中断：${error instanceof Error ? error.message : String(error)}`,
        degraded: this.degradation.basemap !== "ok",
      });
    }).finally(() => {
      this.streamControllers.delete(controller);
    });
    return { close: () => controller.abort() };
  }

  /** 第 0 期桩名兼容：subscribeGeofence(geofenceId)。 */
  subscribeGeofence(geofenceId: string): GeofenceSubscription {
    return this.subscribeGeofenceEvents(geofenceId);
  }

  private dispatchServerEvent(event: ServerEvent): void {
    const at = event.at ?? new Date().toISOString();
    if ((event.kind === "enter" || event.kind === "exit" ||
         event.kind === "dwell") &&
        event.geofenceId && event.trackId && event.lngLat) {
      const payload = {
        geofenceId: event.geofenceId,
        trackId: event.trackId,
        lngLat: event.lngLat,
        at,
        eventId: event.id,
        dwellSeconds: event.dwellSeconds,
        event,
      };
      if (event.kind === "enter") void this.bus.emit("geofence:enter", payload);
      else if (event.kind === "exit") void this.bus.emit("geofence:exit", payload);
      else void this.bus.emit("geofence:dwell", payload);
      return;
    }
    if (event.kind === "uncertain" && event.trackId) {
      void this.bus.emit("geofence:uncertain", {
        geofenceId: event.geofenceId,
        trackId: event.trackId,
        lngLat: event.lngLat,
        at,
        reason: event.note,
        event,
      });
      return;
    }
    if (event.trackId && event.lngLat) {
      void this.bus.emit("track:update", {
        trackId: event.trackId, lngLat: event.lngLat, at,
      });
      // 正在跟踪该轨迹时把真实采样追加渲染（不插值）
      if (this.trackState?.trackId === event.trackId) {
        this.appendTrackPoint({
          lngLat: event.lngLat, at, source: "stream",
        });
      }
    }
  }

  private stopAllStreams(): void {
    for (const controller of this.streamControllers) controller.abort();
    this.streamControllers.clear();
  }

  // ---------- 第 2 期：轨迹 ----------
  /**
   * 拉取轨迹采样并渲染：真实采样连线，gap 分段断开不插值，
   * 当前位置标记落在最后采样点。gapSeconds 透传后端分段口径。
   */
  async showTrack(
    trackId: string,
    options: { gapSeconds?: number; follow?: boolean } = {},
  ): Promise<ShowTrackResult> {
    const { points, gaps } = await this.client.getTrackPositions(
      trackId, { gapSeconds: options.gapSeconds });
    return this.renderTrack(trackId, points, gaps, options);
  }

  /** 以已有采样数据渲染轨迹（不上报、不拉取）。 */
  renderTrack(
    trackId: string,
    points: readonly TrackPosition[],
    gaps: readonly TrackGap[] = [],
    options: { gapSeconds?: number; follow?: boolean } = {},
  ): ShowTrackResult {
    this.pauseTrack();
    const sorted = [...points].sort(
      (a, b) => Date.parse(a.at) - Date.parse(b.at));
    const { collection, segmentCount, pointCount } = trackToGeoJSON(
      trackId, sorted, { gaps, gapSeconds: options.gapSeconds });
    this.setOverlay(TRACK_SOURCE_ID, collection,
      { fillOpacity: 0.15, lineWidth: 3.5, circleRadius: 4 });
    const last = sorted[sorted.length - 1];
    this.trackState = {
      trackId,
      points: sorted,
      gaps: [...gaps],
      gapSeconds: options.gapSeconds,
      marker: this.trackState?.marker ?? null,
      playback: {
        playing: false,
        speed: this.trackState?.playback.speed ?? 1,
        follow: options.follow ?? this.trackState?.playback.follow ?? false,
        atMs: last ? Date.parse(last.at) : Date.now(),
        timer: null,
        lastTickMs: 0,
        lastSampleAt: last?.at ?? null,
      },
    };
    this.updateTrackMarker();
    return { trackId, pointCount, segmentCount, gapCount: gaps.length };
  }

  private appendTrackPoint(point: TrackPosition): void {
    const state = this.trackState;
    if (!state) return;
    if (state.points.some((p) => p.at === point.at)) return;
    const previous = state.points[state.points.length - 1];
    state.points.push(point);
    state.points.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    if (previous && state.gapSeconds !== undefined &&
        Date.parse(point.at) - Date.parse(previous.at) >
          state.gapSeconds * 1000) {
      void this.bus.emit("track:gap", {
        trackId: state.trackId,
        fromAt: previous.at,
        toAt: point.at,
        gapSeconds:
          (Date.parse(point.at) - Date.parse(previous.at)) / 1000,
      });
    }
    const { collection } = trackToGeoJSON(state.trackId, state.points, {
      gaps: state.gaps, gapSeconds: state.gapSeconds,
    });
    this.setOverlay(TRACK_SOURCE_ID, collection,
      { fillOpacity: 0.15, lineWidth: 3.5, circleRadius: 4 });
    if (!state.playback.playing) {
      state.playback.atMs = Date.parse(point.at);
      this.updateTrackMarker();
    }
  }

  /**
   * 实时跟踪：先拉历史采样渲染，再订阅 SSE 追加真实采样。
   * 返回句柄 stop() 关闭订阅。围栏事件同时经总线发出。
   */
  async startTracking(
    trackId: string,
    options: { gapSeconds?: number; follow?: boolean; since?: string } = {},
  ): Promise<TrackingHandle> {
    await this.showTrack(trackId, options);
    const subscription = this.subscribeGeofenceEvents(
      undefined, undefined, { since: options.since });
    return { trackId, stop: () => subscription.close() };
  }

  clearTrack(): void {
    this.pauseTrack();
    this.trackState?.marker?.remove();
    this.trackState = null;
    this.setOverlay(TRACK_SOURCE_ID,
      { type: "FeatureCollection", features: [] },
      { fillOpacity: 0.15, lineWidth: 3.5, circleRadius: 4 });
  }

  // 轨迹回放：按采样时刻推进，标记只落在真实采样点，gap 内不移动
  playTrack(options: { speed?: number; follow?: boolean } = {}): void {
    const state = this.trackState;
    if (!state || state.points.length === 0) {
      throw new Error("无已加载轨迹，先 showTrack/startTracking 再回放");
    }
    if (options.speed !== undefined) state.playback.speed = options.speed;
    if (options.follow !== undefined) state.playback.follow = options.follow;
    const endMs = Date.parse(state.points[state.points.length - 1].at);
    if (state.playback.atMs >= endMs) {
      // 已到结尾再播放：从头开始（明示行为，不假装续播）
      state.playback.atMs = Date.parse(state.points[0].at);
      state.playback.lastSampleAt = null;
    }
    if (state.playback.playing) return;
    state.playback.playing = true;
    state.playback.lastTickMs = performance.now();
    state.playback.timer = setInterval(() => this.tickPlayback(), 100);
    this.emitPlayback();
  }

  pauseTrack(): void {
    const state = this.trackState;
    if (!state) return;
    if (state.playback.timer) clearInterval(state.playback.timer);
    state.playback.timer = null;
    if (state.playback.playing) {
      state.playback.playing = false;
      this.emitPlayback();
    }
  }

  /** 跳转到指定采样时刻（ISO 或 epoch ms）。 */
  seekTrack(at: string | number): void {
    const state = this.trackState;
    if (!state || state.points.length === 0) {
      throw new Error("无已加载轨迹，先 showTrack/startTracking 再 seek");
    }
    const ms = typeof at === "number" ? at : Date.parse(at);
    if (!Number.isFinite(ms)) throw new Error(`seek 时刻无效：${String(at)}`);
    const startMs = Date.parse(state.points[0].at);
    const endMs = Date.parse(state.points[state.points.length - 1].at);
    state.playback.atMs = Math.min(endMs, Math.max(startMs, ms));
    state.playback.lastSampleAt = null;
    this.updateTrackMarker();
    this.emitPlayback();
  }

  /** 按 0..1 进度跳转（按采样时间跨度）。 */
  seekTrackFraction(fraction: number): void {
    const state = this.trackState;
    if (!state || state.points.length === 0) {
      throw new Error("无已加载轨迹，先 showTrack/startTracking 再 seek");
    }
    const startMs = Date.parse(state.points[0].at);
    const endMs = Date.parse(state.points[state.points.length - 1].at);
    const clamped = Math.min(1, Math.max(0, fraction));
    this.seekTrack(startMs + (endMs - startMs) * clamped);
  }

  setTrackSpeed(speed: number): void {
    if (!Number.isFinite(speed) || speed <= 0) {
      throw new Error(`回放倍速须为正数：${speed}`);
    }
    if (this.trackState) this.trackState.playback.speed = speed;
  }

  setTrackFollow(follow: boolean): void {
    if (this.trackState) {
      this.trackState.playback.follow = follow;
      if (follow) this.updateTrackMarker();
    }
  }

  getTrackPlaybackState(): TrackPlaybackState {
    const state = this.trackState;
    if (!state || state.points.length === 0) {
      return {
        trackId: state?.trackId ?? null, playing: false,
        speed: state?.playback.speed ?? 1,
        follow: state?.playback.follow ?? false,
        at: null, lngLat: null, inGap: false, fraction: 0,
      };
    }
    const startMs = Date.parse(state.points[0].at);
    const endMs = Date.parse(state.points[state.points.length - 1].at);
    const sample = this.sampleAt(state.playback.atMs);
    return {
      trackId: state.trackId,
      playing: state.playback.playing,
      speed: state.playback.speed,
      follow: state.playback.follow,
      at: new Date(state.playback.atMs).toISOString(),
      lngLat: sample?.lngLat ?? null,
      inGap: isInTrackGap(state.playback.atMs, state.gaps) ||
        this.inThresholdGap(state.playback.atMs),
      fraction: endMs > startMs
        ? (state.playback.atMs - startMs) / (endMs - startMs) : 1,
    };
  }

  /** 当前回放时刻的真实采样点（<= atMs 的最后采样，不插值）。 */
  private sampleAt(atMs: number): TrackPosition | null {
    const state = this.trackState;
    if (!state) return null;
    let current: TrackPosition | null = null;
    for (const point of state.points) {
      if (Date.parse(point.at) <= atMs) current = point;
      else break;
    }
    return current ?? state.points[0] ?? null;
  }

  private inThresholdGap(atMs: number): boolean {
    const state = this.trackState;
    if (!state || state.gapSeconds === undefined) return false;
    const segments = splitTrackSegments(state.points, {
      gaps: state.gaps, gapSeconds: state.gapSeconds,
    });
    for (let i = 0; i + 1 < segments.length; i++) {
      const from = Date.parse(segments[i][segments[i].length - 1].at);
      const to = Date.parse(segments[i + 1][0].at);
      if (atMs > from && atMs < to) return true;
    }
    return false;
  }

  private tickPlayback(): void {
    const state = this.trackState;
    if (!state || !state.playback.playing) return;
    const now = performance.now();
    const elapsed = now - state.playback.lastTickMs;
    state.playback.lastTickMs = now;
    const endMs = Date.parse(state.points[state.points.length - 1].at);
    state.playback.atMs = Math.min(
      endMs, state.playback.atMs + elapsed * state.playback.speed);
    this.updateTrackMarker();
    const sample = this.sampleAt(state.playback.atMs);
    if (sample && sample.at !== state.playback.lastSampleAt) {
      state.playback.lastSampleAt = sample.at;
      this.emitPlayback();
    }
    if (state.playback.atMs >= endMs) {
      this.pauseTrack();
      this.emitPlayback();
    }
  }

  private emitPlayback(): void {
    const playback = this.getTrackPlaybackState();
    if (!playback.trackId || !playback.at) return;
    void this.bus.emit("track:playback", {
      trackId: playback.trackId,
      at: playback.at,
      lngLat: playback.lngLat ?? undefined,
      playing: playback.playing,
      speed: playback.speed,
      inGap: playback.inGap,
    });
  }

  private updateTrackMarker(): void {
    const state = this.trackState;
    if (!state) return;
    const sample = this.sampleAt(state.playback.atMs);
    if (!sample) return;
    if (!state.marker) {
      const el = document.createElement("div");
      el.className = "atlas-track-marker";
      el.setAttribute("aria-label", "轨迹当前位置（真实采样点）");
      state.marker = new maplibregl.Marker({ element: el })
        .setLngLat(sample.lngLat as [number, number])
        .addTo(this.map);
    } else {
      state.marker.setLngLat(sample.lngLat as [number, number]);
    }
    const inGap = isInTrackGap(state.playback.atMs, state.gaps) ||
      this.inThresholdGap(state.playback.atMs);
    state.marker.getElement().classList.toggle("atlas-track-gap", inGap);
    state.marker.getElement().title = inGap
      ? `采样中断（gap）：标记停留在上一真实采样 ${sample.at}，不插值`
      : `真实采样 ${sample.at}`;
    if (state.playback.follow) {
      this.map.easeTo({
        center: sample.lngLat as [number, number], duration: 300,
      });
    }
  }

  // ---------- 第 2 期：富资源 ----------
  /**
   * 注册富资源类别（真实调后端）：传类别对象，或第 0 期桩签名
   * registerCategory(categoryId, schema) 的兼容形态。
   */
  async registerResourceCategory(
    input: CreateResourceCategoryInput | string,
    schema?: unknown,
  ): Promise<ResourceCategory> {
    const body: CreateResourceCategoryInput = typeof input === "string"
      ? categoryInputFromSchema(input, schema)
      : input;
    const category = await this.client.registerResourceCategory(body);
    this.resourceCategories.set(category.id, category);
    return category;
  }

  /** 第 0 期桩名兼容：registerCategory(category, schema)。 */
  registerCategory(
    category: string, schema: unknown,
  ): Promise<ResourceCategory> {
    return this.registerResourceCategory(category, schema);
  }

  /** 拉取已注册类别清单（详情卡/筛选/图标口径来源）。 */
  async loadResourceCategories(): Promise<ResourceCategory[]> {
    const categories = await this.client.listResourceCategories();
    this.resourceCategories = new Map(categories.map((c) => [c.id, c]));
    this.refreshResourceOverlay();
    return categories;
  }

  getResourceCategories(): ResourceCategory[] {
    return [...this.resourceCategories.values()];
  }

  /**
   * 按条件拉取资源并渲染分类图层（颜色/图标按类别）。
   * 类别未加载时先拉类别清单，保证图标/详情口径完整。
   */
  async loadResources(
    query: ListResourcesQuery = {},
  ): Promise<LoadResourcesResult> {
    if (this.resourceCategories.size === 0) {
      await this.loadResourceCategories();
    }
    const resources = await this.client.listResources(query);
    return this.showResources(resources);
  }

  /** 以已有资源数据渲染（本地筛选状态保留）。 */
  showResources(resources: readonly Resource[]): LoadResourcesResult {
    this.resources = [...resources];
    const result = this.refreshResourceOverlay();
    void this.bus.emit("resource:load", {
      categoryId: this.resourceFilter.categoryId, count: result.count,
    });
    return result;
  }

  /**
   * 本地筛选已加载资源（类别/关键词/属性），不重新请求后端；
   * 后端筛选走 loadResources({category,q,props})。
   */
  filterResources(filter: {
    categoryId?: string; q?: string;
    props?: Record<string, string | number | boolean>;
  } = {}): LoadResourcesResult {
    this.resourceFilter = { ...filter };
    return this.refreshResourceOverlay();
  }

  /** 类别显隐（本地，不影响筛选条件）。 */
  setResourceCategoryVisibility(categoryId: string, visible: boolean): void {
    if (visible) this.hiddenResourceCategories.delete(categoryId);
    else this.hiddenResourceCategories.add(categoryId);
    this.refreshResourceOverlay();
  }

  getResources(): Resource[] {
    return [...this.resources];
  }

  /** 详情卡数据：按类别 fields/detailCard 顺序组装，缺值明示为空。 */
  getResourceDetail(resourceId: string): ResourceDetail | null {
    const resource = this.resources.find((r) => r.id === resourceId);
    if (!resource) return null;
    const category = this.resourceCategories.get(resource.categoryId);
    const fieldNames = category?.detailCard?.fields ??
      category?.fields?.map((f) => f.name) ??
      Object.keys(resource.properties ?? {});
    const labels = new Map(
      (category?.fields ?? []).map((f) => [f.name, f.label ?? f.name]));
    return {
      resource,
      category,
      rows: fieldNames.map((name) => ({
        name,
        label: labels.get(name) ?? name,
        value: resource.properties?.[name] ?? null,
      })),
    };
  }

  clearResources(): void {
    this.resources = [];
    this.resourceFilter = {};
    this.refreshResourceOverlay();
  }

  private refreshResourceOverlay(): LoadResourcesResult {
    const visible = filterResourcesLocal(this.resources, this.resourceFilter)
      .filter((r) => !this.hiddenResourceCategories.has(r.categoryId));
    const { collection, skippedIds } = resourcesToGeoJSON(
      visible, this.resourceCategories);
    this.setOverlay(RESOURCE_SOURCE_ID, collection,
      { fillOpacity: 0.2, lineWidth: 2, circleRadius: 9 });
    // 图标标记（HTML，不依赖 glyphs/sprite）：类别色底 + 图标文本
    const wanted = new Set<string>();
    let markersTruncated = false;
    for (const resource of visible) {
      if (wanted.size >= RESOURCE_MARKER_LIMIT) {
        markersTruncated = true;
        break;
      }
      const lngLat = resourcePositionLngLat(resource.position);
      if (!lngLat) continue;
      wanted.add(resource.id);
      const category = this.resourceCategories.get(resource.categoryId);
      const existing = this.resourceMarkers.get(resource.id);
      if (existing) {
        existing.setLngLat(lngLat as [number, number]);
        continue;
      }
      const el = document.createElement("div");
      el.className = "atlas-resource-marker";
      el.dataset.resourceId = resource.id;
      el.dataset.categoryId = resource.categoryId;
      el.setAttribute("role", "button");
      el.setAttribute("aria-label", resource.name);
      el.title = resource.name;
      el.style.background = categoryColor(resource.categoryId);
      el.textContent = categoryIconText(category, resource.categoryId);
      el.addEventListener("click", (domEvent) => {
        domEvent.stopPropagation();
        const current = this.resources.find((r) => r.id === resource.id);
        if (!current) return;
        const pos = resourcePositionLngLat(current.position) ?? lngLat;
        void this.bus.emit("resource:click", {
          resource: current, categoryId: current.categoryId, lngLat: pos,
        });
        void this.emitWithSelection("feature:click", {
          lngLat: pos,
          features: [{
            id: current.id, type: "resource", label: current.name,
            layerId: RESOURCE_SOURCE_ID, geometryType: "Point",
            lngLat: pos,
            properties: {
              ...(current.properties ?? {}),
              name: current.name, categoryId: current.categoryId,
            },
          }],
        });
      });
      const marker = new maplibregl.Marker({ element: el })
        .setLngLat(lngLat as [number, number])
        .addTo(this.map);
      this.resourceMarkers.set(resource.id, marker);
    }
    for (const [id, marker] of this.resourceMarkers) {
      if (!wanted.has(id)) {
        marker.remove();
        this.resourceMarkers.delete(id);
      }
    }
    return {
      count: collection.features.length,
      skippedIds,
      markerCount: wanted.size,
      markersTruncated,
    };
  }

  // ---------- 第 2 期叠加层渲染 ----------
  private setOverlay(
    sourceId: string,
    data: AtlasFeatureCollection,
    style: Omit<OverlayState, "data">,
  ): void {
    this.overlays.set(sourceId, { data, ...style });
    if (this.styleReady) this.renderOverlay(sourceId);
  }

  private renderAllOverlays(): void {
    for (const sourceId of this.overlays.keys()) this.renderOverlay(sourceId);
  }

  private renderOverlay(sourceId: string): void {
    if (this.destroyed) return;
    const state = this.overlays.get(sourceId);
    if (!state) return;
    const ids = overlayLayerIds(sourceId);
    const existing = this.map.getSource(sourceId) as
      | maplibregl.GeoJSONSource | undefined;
    if (existing) {
      existing.setData(state.data as never);
      return;
    }
    this.map.addSource(sourceId, {
      type: "geojson", data: state.data as never,
    });
    const color = ["coalesce", ["get", "__atlasColor"], "#2563eb"];
    this.map.addLayer({
      id: ids.fill, type: "fill", source: sourceId,
      filter: ["in", ["geometry-type"],
        ["literal", ["Polygon", "MultiPolygon"]]],
      paint: {
        "fill-color": color,
        "fill-opacity": state.fillOpacity,
      },
    } as never);
    this.map.addLayer({
      id: ids.line, type: "line", source: sourceId,
      layout: { "line-cap": "round", "line-join": "round" },
      filter: ["in", ["geometry-type"], ["literal",
        ["LineString", "MultiLineString", "Polygon", "MultiPolygon"]]],
      paint: {
        "line-color": color,
        "line-width": state.lineWidth,
        "line-opacity": 0.95,
      },
    } as never);
    this.map.addLayer({
      id: ids.circle, type: "circle", source: sourceId,
      filter: ["in", ["geometry-type"],
        ["literal", ["Point", "MultiPoint"]]],
      paint: {
        "circle-color": color,
        "circle-radius": state.circleRadius,
        "circle-opacity": 0.9,
        "circle-stroke-color": "#ffffff",
        "circle-stroke-width": 1.5,
      },
    } as never);
    for (const id of Object.values(ids)) this.bindHoverCursor(id);
  }

  /**
   * 地形夸张开关：enabled 只控制垂直夸张（作用于真地形/3D Tiles/
   * 模型高度呈现）；地形本身经 cesium.terrainUrl 或 setCesiumTerrain
   * 真加载。返回状态明示当前口径，不假装有真实高程。
   */
  setTerrain(enabled: boolean, exaggeration = 1): TerrainState {
    const kindNote = this.terrainState.terrain === "quantized-mesh"
      ? "真地形（quantized-mesh，DEM 范围外椭球）"
      : "椭球地形（无真实高程，明示）";
    this.terrainState = {
      ...this.terrainState,
      enabled,
      exaggeration: enabled ? exaggeration : 1,
      note: enabled
        ? `垂直夸张 ${exaggeration}× 已应用；三维为${kindNote}`
        : `地形夸张关闭；三维为${kindNote}`,
    };
    this.cesiumView?.setVerticalExaggeration(this.terrainState.exaggeration);
    return { ...this.terrainState };
  }

  getTerrainState(): TerrainState {
    return { ...this.terrainState };
  }

  /**
   * 真加载/切换 Cesium quantized-mesh 地形（同源 layer.json）。
   * 插件未加载时先懒加载（需 cesium.baseUrl 已配置）；terrainUrl
   * 为 null 切回椭球。加载失败降级椭球并在 note/onError 明示，
   * 不抛错。真实高程仅在 terrainBounds 内，范围外椭球。
   */
  async setCesiumTerrain(
    options: CesiumTerrainLoadOptions,
  ): Promise<TerrainState> {
    const view = await this.loadCesiumPlugin({ ...options });
    const wanted = normalizeTerrainUrl(options.terrainUrl);
    const current = view.getTerrainState();
    const state = current.kind === "quantized-mesh" && current.url === wanted
      ? current
      : await view.setTerrainUrl(options.terrainUrl, {
          terrainBounds: options.terrainBounds,
          terrainCredit: options.terrainCredit,
        });
    this.syncTerrainState(state);
    return { ...this.terrainState };
  }

  private syncTerrainState(state: CesiumTerrainState): void {
    this.terrainState = {
      ...this.terrainState,
      terrain: state.kind,
      url: state.url,
      bounds: state.bounds,
      credit: state.credit,
      note: state.note,
    };
  }

  /**
   * 懒加载 CesiumJS 真三维插件（独立 chunk，不进默认包；与
   * MapLibre 共用同一份 Scene 对象集）。baseUrl 为 Cesium 静态
   * 资源同源目录（Workers/Assets/Widgets），可经构造选项 cesium
   * 预置。重复调用返回同一视图。加载失败抛错并经 onError 明示，
   * 2D 不受影响。
   */
  async loadCesiumPlugin(
    options: Partial<CesiumPluginOptions> = {},
  ): Promise<AtlasCesiumView> {
    if (this.cesiumView) return this.cesiumView;
    if (this.cesiumLoading) return this.cesiumLoading;
    const merged: CesiumPluginOptions = {
      ...this.options.cesium,
      ...options,
    } as CesiumPluginOptions;
    if (!merged.baseUrl) {
      throw new Error(
        "loadCesiumPlugin 需要 baseUrl（Cesium 静态资源同源目录，" +
        "如 \"./cesium/\"），经构造选项 cesium.baseUrl 或本方法入参传入");
    }
    this.cesiumLoading = (async () => {
      const container = merged.container ?? this.ensureCesiumContainer();
      const { AtlasCesiumView } = await import("./cesium-view.js");
      const view = await AtlasCesiumView.create({
        ...merged,
        container,
        verticalExaggeration:
          merged.verticalExaggeration ?? this.terrainState.exaggeration,
        onPick: (objectId, lngLat) => {
          merged.onPick?.(objectId, lngLat);
          const obj = this.objects.get(objectId);
          if (obj && obj.selectable !== false) {
            void this.emitWithSelection("feature:click", {
              lngLat, features: [this.objectToFeature(obj)],
            });
          }
        },
        onError: (message) => {
          merged.onError?.(message);
          this.reportError({
            kind: "other", message,
            degraded: this.degradation.basemap !== "ok",
          });
        },
      });
      this.cesiumView = view;
      this.syncTerrainState(view.getTerrainState());
      const result = view.setSceneObjects(this.getSceneObjects());
      for (const skipped of result.skipped) {
        this.reportError({
          kind: "other",
          message: `三维视图跳过对象 ${skipped.id}：${skipped.reason}`,
          degraded: true,
        });
      }
      if (this.viewMode !== "3d") this.setCesiumVisible(false);
      return view;
    })();
    try {
      return await this.cesiumLoading;
    } catch (error) {
      this.cesiumLoading = null;
      const message = `Cesium 三维插件加载失败，已保持 2D：${
        error instanceof Error ? error.message : String(error)}`;
      this.reportError({
        kind: "other", message,
        degraded: this.degradation.basemap !== "ok",
      });
      throw new Error(message);
    }
  }

  /**
   * 三维底图口径：插件未加载时返回 null；加载后为默认同源底图
   * （覆盖范围外纯色明示）或已关闭状态。
   */
  getCesiumBasemapState(): CesiumBasemapState | null {
    return this.cesiumView?.getBasemapState() ?? null;
  }

  getCesiumView(): AtlasCesiumView | null {
    return this.cesiumView;
  }

  getViewMode(): AtlasViewMode {
    return this.viewMode;
  }

  /**
   * 2D/3D 切换：切 3D 时按当前 MapLibre 相机（中心/朝向/俯仰/
   * 尺度近似换算，口径见 cesium-camera.ts）定位 Cesium；切回 2D
   * 时按 Cesium 相机回写 MapLibre。Scene 对象双引擎共用不丢失。
   * 切 3D 前未加载插件时自动懒加载（需已配置 cesium.baseUrl）。
   */
  async setViewMode(mode: AtlasViewMode): Promise<AtlasViewMode> {
    if (mode === this.viewMode && (mode === "2d" || this.cesiumView)) {
      return this.viewMode;
    }
    if (mode === "3d") {
      const view = await this.loadCesiumPlugin();
      view.setSceneObjects(this.getSceneObjects());
      this.setCesiumVisible(true);
      view.resize();
      const center = this.map.getCenter();
      view.applyMapLibreCamera({
        center: [center.lng, center.lat],
        zoom: this.map.getZoom(),
        pitch: this.map.getPitch(),
        bearing: this.map.getBearing(),
      }, { viewportHeightPx: this.containerEl.clientHeight || 800 });
    } else if (this.cesiumView) {
      const camera = this.cesiumView.readMapLibreCamera({
        viewportHeightPx: this.containerEl.clientHeight || 800,
      });
      this.setCesiumVisible(false);
      this.map.jumpTo({
        center: camera.center as [number, number],
        zoom: camera.zoom,
        pitch: camera.pitch ?? 0,
        bearing: camera.bearing ?? 0,
      });
    }
    this.viewMode = mode;
    this.options.onViewModeChange?.(mode);
    return mode;
  }

  /**
   * 加载 3D Tiles（同源 tileset.json URL）。插件未加载时先懒加载
   * （需 cesium.baseUrl 已配置）；失败抛错明示。
   */
  async load3DTiles(url: string): Promise<LoadedTilesetInfo> {
    const view = await this.loadCesiumPlugin();
    return view.load3DTiles(url);
  }

  remove3DTiles(url: string): boolean {
    return this.cesiumView?.remove3DTiles(url) ?? false;
  }

  private ensureCesiumContainer(): HTMLDivElement {
    if (!this.cesiumContainer) {
      const el = document.createElement("div");
      el.className = "atlas-cesium-container";
      el.style.cssText =
        "position:absolute;inset:0;z-index:3;display:none";
      this.containerEl.appendChild(el);
      this.cesiumContainer = el;
    }
    return this.cesiumContainer;
  }

  private setCesiumVisible(visible: boolean): void {
    if (this.cesiumContainer) {
      this.cesiumContainer.style.display = visible ? "block" : "none";
    }
  }

  private syncCesiumObjects(): void {
    if (!this.cesiumView) return;
    const result = this.cesiumView.setSceneObjects(this.getSceneObjects());
    for (const skipped of result.skipped) {
      this.reportError({
        kind: "other",
        message: `三维视图跳过对象 ${skipped.id}：${skipped.reason}`,
        degraded: true,
      });
    }
  }

  // ---------- 内部实现：图层渲染 ----------
  private queryableLayerIds(): string[] {
    const ids: string[] = [...SCENE_LAYER_IDS];
    for (const state of this.loadedLayers.values()) {
      if (!state.visible) continue;
      const renderIds = layerRenderLayerIds(state.layerId);
      ids.push(renderIds.fill, renderIds.line, renderIds.circle);
    }
    for (const agg of this.aggregates.values()) {
      ids.push(aggregateRenderLayerIds(agg.layerId).circle);
    }
    // 第 2 期叠加层可点选（资源/围栏/拓扑/轨迹）
    for (const sourceId of [
      RESOURCE_SOURCE_ID, GEOFENCE_SOURCE_ID,
      TOPOLOGY_SOURCE_ID, TRACK_SOURCE_ID,
    ]) {
      const overlayIds = overlayLayerIds(sourceId);
      ids.push(overlayIds.fill, overlayIds.line, overlayIds.circle);
    }
    return ids.filter((id) => this.map.getLayer(id));
  }

  private renderAllLayers(): void {
    for (const state of this.loadedLayers.values()) this.renderLoadedLayer(state);
    for (const agg of this.aggregates.values()) this.renderAggregate(agg);
  }

  private renderLoadedLayer(state: LoadedLayerState): void {
    if (this.destroyed) return;
    const sourceId = layerSourceId(state.layerId);
    const ids: LayerRenderLayerIds = layerRenderLayerIds(state.layerId);
    const existing = this.map.getSource(sourceId) as
      | maplibregl.GeoJSONSource | undefined;
    if (existing) {
      existing.setData(state.data as never);
      this.applyLayerPaint(state);
      this.setLayerVisibility(state.layerId, state.visible);
      return;
    }
    this.map.addSource(sourceId, {
      type: "geojson",
      data: state.data as never,
      promoteId: "__atlasFeatureId",
      ...(state.cluster
        ? { cluster: true, clusterRadius: 50, clusterMaxZoom: 16 }
        : {}),
    } as never);
    const visibility = state.visible ? "visible" : "none";
    this.map.addLayer({
      id: ids.fill, type: "fill", source: sourceId,
      layout: { visibility },
      filter: ["in", ["geometry-type"], ["literal", ["Polygon", "MultiPolygon"]]],
      paint: {},
    } as never);
    this.map.addLayer({
      id: ids.line, type: "line", source: sourceId,
      layout: { visibility, "line-cap": "round", "line-join": "round" },
      filter: ["in", ["geometry-type"],
        ["literal", ["LineString", "MultiLineString", "Polygon", "MultiPolygon"]]],
      paint: {},
    } as never);
    if (state.cluster) {
      // 展示聚合簇：圆半径随 point_count 分档；计数文字需 glyphs，
      // 样例底图无字体时不加文字层，避免指向不存在的字体。
      this.map.addLayer({
        id: ids.cluster, type: "circle", source: sourceId,
        layout: { visibility },
        filter: ["has", "point_count"],
        paint: {
          "circle-color": state.style.color,
          "circle-opacity": 0.75,
          "circle-stroke-color": "#ffffff",
          "circle-stroke-width": 2,
          "circle-radius": ["step", ["get", "point_count"],
            14, 10, 18, 50, 24, 200, 30],
        },
      } as never);
    }
    this.map.addLayer({
      id: ids.circle, type: "circle", source: sourceId,
      layout: { visibility },
      filter: state.cluster
        ? ["all",
            ["in", ["geometry-type"], ["literal", ["Point", "MultiPoint"]]],
            ["!", ["has", "point_count"]]]
        : ["in", ["geometry-type"], ["literal", ["Point", "MultiPoint"]]],
      paint: {},
    } as never);
    this.applyLayerPaint(state);
    for (const id of [ids.fill, ids.line, ids.circle, ids.cluster]) {
      this.bindHoverCursor(id);
    }
    this.refreshSelectionStyles();
  }

  private applyLayerPaint(state: LoadedLayerState): void {
    const ids = layerRenderLayerIds(state.layerId);
    const st = state.style;
    const selected = ["boolean", ["feature-state", "selected"], false];
    if (this.map.getLayer(ids.fill)) {
      this.map.setPaintProperty(ids.fill, "fill-color", st.fillColor);
      this.map.setPaintProperty(ids.fill, "fill-opacity",
        ["case", selected, Math.min(1, st.fillOpacity + 0.3), st.fillOpacity] as never);
    }
    if (this.map.getLayer(ids.line)) {
      this.map.setPaintProperty(ids.line, "line-color",
        ["case", selected, "#dc2626", st.color] as never);
      this.map.setPaintProperty(ids.line, "line-width",
        ["case", selected, st.width + 2, st.width] as never);
      this.map.setPaintProperty(ids.line, "line-opacity", st.opacity);
    }
    if (this.map.getLayer(ids.circle)) {
      this.map.setPaintProperty(ids.circle, "circle-color",
        ["case", selected, "#dc2626", st.color] as never);
      this.map.setPaintProperty(ids.circle, "circle-radius",
        ["case", selected, st.radius + 3, st.radius] as never);
      this.map.setPaintProperty(ids.circle, "circle-opacity", st.opacity);
      this.map.setPaintProperty(ids.circle, "circle-stroke-color", "#ffffff");
      this.map.setPaintProperty(ids.circle, "circle-stroke-width", 1.5);
    }
    if (this.map.getLayer(ids.cluster)) {
      this.map.setPaintProperty(ids.cluster, "circle-color", st.color);
    }
  }

  private renderAggregate(state: AggregateState): void {
    if (this.destroyed) return;
    const sourceId = aggregateSourceId(state.layerId);
    const { circle } = aggregateRenderLayerIds(state.layerId);
    const existing = this.map.getSource(sourceId) as
      | maplibregl.GeoJSONSource | undefined;
    if (existing) {
      existing.setData(state.data as never);
      return;
    }
    this.map.addSource(sourceId, {
      type: "geojson", data: state.data as never,
      promoteId: "__atlasFeatureId",
    });
    this.map.addLayer({
      id: circle, type: "circle", source: sourceId,
      paint: {
        "circle-color": "#7c3aed",
        "circle-opacity": 0.55,
        "circle-stroke-color": "#4c1d95",
        "circle-stroke-width": 1.5,
        // 半径随聚类 count 缩放（展示口径）
        "circle-radius": ["interpolate", ["linear"], ["get", "count"],
          1, 10, 10, 16, 50, 24, 200, 34],
      },
    } as never);
    this.bindHoverCursor(circle);
  }

  private bindHoverCursor(layerId: string): void {
    if (this.boundHoverLayers.has(layerId)) return;
    this.boundHoverLayers.add(layerId);
    this.map.on("mouseenter", layerId, () => {
      this.map.getCanvas().style.cursor = "pointer";
    });
    this.map.on("mouseleave", layerId, () => {
      this.map.getCanvas().style.cursor = this.boxSelectMode ? "crosshair" : "";
    });
  }

  /** 点击展示聚合簇时放大展开；命中返回 true（不再发要素点选）。 */
  private tryExpandCluster(point: [number, number]): boolean {
    if (!this.styleReady) return false;
    for (const state of this.loadedLayers.values()) {
      if (!state.cluster || !state.visible) continue;
      const { cluster } = layerRenderLayerIds(state.layerId);
      if (!this.map.getLayer(cluster)) continue;
      const hits = this.map.queryRenderedFeatures(point as never, {
        layers: [cluster],
      });
      const clusterId = hits[0]?.properties?.cluster_id;
      if (clusterId === undefined) continue;
      const source = this.map.getSource(layerSourceId(state.layerId)) as
        | maplibregl.GeoJSONSource | undefined;
      const geometry = hits[0].geometry;
      const center = geometry.type === "Point"
        ? geometry.coordinates as [number, number] : undefined;
      source?.getClusterExpansionZoom(Number(clusterId))
        .then((zoom) => {
          this.map.easeTo({ center, zoom: Math.min(zoom, 18) });
        })
        .catch(() => { /* 展开失败保持原视图，不假报 */ });
      return true;
    }
    return false;
  }

  private transformRequest(url: string): { url: string; headers?: Record<string, string> } {
    const { accessKey, apiBase } = this.options;
    if (!accessKey) return { url };
    let sameOrigin = false;
    try {
      sameOrigin = new URL(url, window.location.href).origin === window.location.origin;
    } catch { /* 非法 URL 不注入 */ }
    const inApiBase = apiBase ? url.startsWith(apiBase) : false;
    if (!sameOrigin && !inApiBase) return { url };
    return {
      url,
      headers: { [this.options.accessKeyHeader ?? "Authorization"]: (this.options.accessKeyHeader ?? "Authorization") === "Authorization" ? `Bearer ${accessKey}` : accessKey },
    };
  }

  private reportError(error: MapErrorPayload): void {
    this.degradation.lastError = error;
    try { this.options.onError?.(error); } catch { /* 业务回调异常不掩盖原错误 */ }
    void this.bus.emit("map:error", error);
  }

  private handleMapError(event: { error?: { message?: string }; sourceId?: string }): void {
    const message = event.error?.message ?? "未知地图错误";
    if (/worker/i.test(message)) {
      this.degradation.worker = "error";
      this.reportError({
        kind: "worker",
        message: `MapLibre Worker 加载失败：${message}。` +
          "请检查 worker 文件同源供给、JavaScript MIME 与 CSP；" +
          "瓦片解析受影响，明示降级运行",
        degraded: true,
        sourceId: event.sourceId,
      });
      return;
    }
    if (event.sourceId) {
      // 瓦片/源单片失败：上报不整图降级（单片退避重试由引擎/供给层负责）
      this.reportError({
        kind: "tile", message, degraded: this.degradation.basemap !== "ok",
        sourceId: event.sourceId,
      });
      return;
    }
    if (!this.styleReady && !this.fallbackApplied) {
      // 底图样式加载失败：切空样式保对象层，横幅明示
      this.fallbackApplied = true;
      this.degradation.basemap = "degraded-empty-style";
      this.reportError({
        kind: "style",
        message: `底图样式加载失败，已降级为空底图继续渲染对象层：${message}`,
        degraded: true,
      });
      this.map.setStyle(EMPTY_STYLE);
      return;
    }
    this.reportError({
      kind: "other", message,
      degraded: this.degradation.basemap !== "ok",
    });
  }

  private renderObjects(): void {
    if (this.destroyed) return;
    const objects = this.getSceneObjects();
    const data = sceneObjectsToGeoJSON(objects);
    const source = this.map.getSource(SCENE_SOURCE_ID) as
      | maplibregl.GeoJSONSource | undefined;
    if (source) {
      source.setData(data as never);
    } else {
      this.map.addSource(SCENE_SOURCE_ID, {
        type: "geojson",
        data: data as never,
        promoteId: "__atlasId",
      });
      this.map.addLayer({
        id: "atlas-area-fill", type: "fill", source: SCENE_SOURCE_ID,
        filter: ["==", ["get", "__atlasType"], "area"],
        paint: {
          "fill-color": ["get", "__atlasFillColor"],
          "fill-opacity": ["case",
            ["boolean", ["feature-state", "selected"], false],
            0.55, ["get", "__atlasFillOpacity"]],
        },
      } as never);
      this.map.addLayer({
        id: "atlas-area-line", type: "line", source: SCENE_SOURCE_ID,
        filter: ["==", ["get", "__atlasType"], "area"],
        paint: {
          "line-color": ["get", "__atlasColor"],
          "line-width": ["case",
            ["boolean", ["feature-state", "selected"], false],
            4, ["get", "__atlasWidth"]],
          "line-opacity": ["get", "__atlasOpacity"],
        },
      } as never);
      this.map.addLayer({
        id: "atlas-path-line", type: "line", source: SCENE_SOURCE_ID,
        filter: ["==", ["get", "__atlasType"], "path"],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": ["case",
            ["boolean", ["feature-state", "selected"], false],
            "#dc2626", ["get", "__atlasColor"]],
          "line-width": ["case",
            ["boolean", ["feature-state", "selected"], false],
            6, ["get", "__atlasWidth"]],
          "line-opacity": ["get", "__atlasOpacity"],
        },
      } as never);
    }
    this.renderMarkers(objects);
    this.refreshSelectionStyles();
  }

  /** 标注用 HTML marker：图标+标签不依赖底图 glyphs/sprite，降级时仍可见。 */
  private renderMarkers(objects: SceneObject[]): void {
    const wanted = new Set<string>();
    for (const obj of objects) {
      // marker 与 model 在 2D 均以标注针呈现（model 真模型在 3D 渲染）
      if (obj.type !== "marker" && obj.type !== "model") continue;
      wanted.add(obj.id);
      const existing = this.markers.get(obj.id);
      if (existing) {
        existing.setLngLat(obj.position as [number, number]);
        continue;
      }
      const el = document.createElement("div");
      el.className = obj.type === "model"
        ? "atlas-marker atlas-marker-model" : "atlas-marker";
      el.dataset.atlasId = obj.id;
      el.setAttribute("role", "button");
      el.setAttribute("aria-label", obj.label ?? obj.id);
      const pin = document.createElement("span");
      pin.className = "atlas-marker-pin";
      pin.style.background = obj.style?.color ?? "#dc2626";
      const label = document.createElement("span");
      label.className = "atlas-marker-label";
      label.textContent = obj.label ?? obj.id;
      el.append(pin, label);
      el.addEventListener("click", (domEvent) => {
        domEvent.stopPropagation();
        if (this.boxSelectMode) return;
        void this.emitWithSelection("feature:click", {
          lngLat: obj.position,
          features: [this.objectToFeature(obj)],
        });
      });
      const marker = new maplibregl.Marker({ element: el, anchor: "bottom" })
        .setLngLat(obj.position as [number, number])
        .addTo(this.map);
      this.markers.set(obj.id, marker);
    }
    for (const [id, marker] of this.markers) {
      if (!wanted.has(id)) {
        marker.remove();
        this.markers.delete(id);
      }
    }
  }

  private refreshSelectionStyles(): void {
    if (!this.styleReady || !this.map.getSource(SCENE_SOURCE_ID)) {
      // 标注高亮不依赖样式就绪
    } else {
      for (const obj of this.objects.values()) {
        if (obj.type === "path" || obj.type === "area") {
          try {
            this.map.setFeatureState(
              { source: SCENE_SOURCE_ID, id: obj.id },
              { selected: this.selectedIds.has(obj.id) },
            );
          } catch { /* 源重建瞬间忽略，下次 render 刷新 */ }
        }
      }
    }
    for (const [id, marker] of this.markers) {
      marker.getElement().classList.toggle(
        "atlas-marker-selected", this.selectedIds.has(id));
    }
    if (this.styleReady) {
      for (const state of this.loadedLayers.values()) {
        const sourceId = layerSourceId(state.layerId);
        if (!this.map.getSource(sourceId)) continue;
        for (const featureId of state.featureIds) {
          try {
            this.map.setFeatureState(
              { source: sourceId, id: featureId },
              { selected: this.selectedIds.has(featureId) },
            );
          } catch { /* 源重建瞬间忽略，下次 render 刷新 */ }
        }
      }
    }
  }

  private objectToFeature(obj: SceneObject): SelectedFeature {
    return {
      id: obj.id,
      type: obj.type,
      label: obj.label,
      layerId: SCENE_SOURCE_ID,
      geometryType: obj.type === "path" ? "LineString"
        : obj.type === "area" ? "Polygon" : "Point",
      lngLat: obj.type === "marker" || obj.type === "model"
        ? obj.position : undefined,
      properties: { ...(obj.properties ?? {}) },
    };
  }

  private toSelectedFeature(
    feature: maplibregl.MapGeoJSONFeature, lngLat?: LngLat,
  ): SelectedFeature {
    const props = (feature.properties ?? {}) as Record<string, unknown>;
    const id = String(props.__atlasId ?? feature.id ?? "");
    const obj = this.objects.get(id);
    if (obj) return { ...this.objectToFeature(obj), lngLat: lngLat ?? this.objectToFeature(obj).lngLat };
    const {
      __atlasId, __atlasType, __atlasLabel, __atlasLayerId,
      __atlasFeatureId, __atlasSnapshotId, __atlasSnapshotVersion,
      __atlasAggregate, __atlasKind, __atlasColor, __atlasIcon,
      __atlasResourceId, __atlasCategoryId, __atlasGeofenceId,
      __atlasTrackId, __atlasOperation, ...rest
    } = props;
    void __atlasId; void __atlasColor; void __atlasIcon;
    const isLayerFeature = typeof __atlasLayerId === "string";
    const kind = typeof __atlasKind === "string" ? __atlasKind : undefined;
    const kindId = kind === "resource" ? __atlasResourceId
      : kind === "geofence" ? __atlasGeofenceId
      : kind === "track" || kind === "track-point" ? __atlasTrackId
      : undefined;
    return {
      id: isLayerFeature ? String(__atlasFeatureId ?? id)
        : kindId !== undefined ? String(kindId) : id,
      type: __atlasAggregate
        ? "aggregate"
        : kind ?? String(__atlasType ?? feature.geometry?.type ?? "feature"),
      label: typeof __atlasLabel === "string" && __atlasLabel ? __atlasLabel : undefined,
      layerId: isLayerFeature ? String(__atlasLayerId)
        : kind === "resource" ? RESOURCE_SOURCE_ID
        : kind === "geofence" ? GEOFENCE_SOURCE_ID
        : kind === "topology" ? TOPOLOGY_SOURCE_ID
        : kind === "track" || kind === "track-point" ? TRACK_SOURCE_ID
        : feature.layer?.id,
      snapshotId: typeof __atlasSnapshotId === "string" ? __atlasSnapshotId : undefined,
      snapshotVersion: (typeof __atlasSnapshotVersion === "number" ||
        typeof __atlasSnapshotVersion === "string")
        ? __atlasSnapshotVersion : undefined,
      geometryType: feature.geometry?.type,
      lngLat,
      properties: rest,
    };
  }

  /** 点选/框选事件经中间件后，以最终载荷更新选中集（改写生效）。 */
  private async emitWithSelection<K extends "feature:click" | "boxselect">(
    type: K, payload: AtlasEventMap[K],
  ): Promise<void> {
    const result = await this.bus.emit(type, payload);
    if (result.cancelled) return; // 中间件拦截：选中集不变
    const finalPayload = result.payload;
    const ids = finalPayload.features.map((f) => f.id);
    if (type === "boxselect") {
      const mode = (finalPayload as AtlasEventMap["boxselect"]).mode;
      if (mode === "append") ids.forEach((id) => this.selectedIds.add(id));
      else if (mode === "invert") {
        ids.forEach((id) =>
          this.selectedIds.has(id)
            ? this.selectedIds.delete(id)
            : this.selectedIds.add(id));
      } else {
        this.selectedIds = new Set(ids);
      }
    } else {
      this.selectedIds = new Set(ids.slice(0, 1));
    }
    this.refreshSelectionStyles();
    void this.bus.emit("selection:change", { selectedIds: this.getSelection() });
  }

  private bindBoxSelectPointer(): void {
    // 绑容器而非 canvas：从 HTML 标注上起拖也能框选；地图控件区除外
    const canvas = this.containerEl;
    canvas.addEventListener("pointerdown", (event) => {
      if (!this.boxSelectMode || event.button !== 0) return;
      if ((event.target as HTMLElement).closest(".maplibregl-ctrl")) return;
      const rect = this.containerEl.getBoundingClientRect();
      this.boxStart = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      canvas.setPointerCapture(event.pointerId);
    });
    canvas.addEventListener("pointermove", (event) => {
      if (!this.boxSelectMode || !this.boxStart) return;
      const rect = this.containerEl.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      if (!this.boxEl) {
        this.boxEl = document.createElement("div");
        this.boxEl.className = "atlas-boxselect";
        this.containerEl.appendChild(this.boxEl);
      }
      const left = Math.min(this.boxStart.x, x);
      const top = Math.min(this.boxStart.y, y);
      Object.assign(this.boxEl.style, {
        left: `${left}px`, top: `${top}px`,
        width: `${Math.abs(x - this.boxStart.x)}px`,
        height: `${Math.abs(y - this.boxStart.y)}px`,
      });
    });
    canvas.addEventListener("pointerup", (event) => {
      if (!this.boxSelectMode || !this.boxStart) return;
      const rect = this.containerEl.getBoundingClientRect();
      const end = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      const start = this.boxStart;
      this.boxStart = null;
      this.clearBoxEl();
      if (Math.abs(end.x - start.x) < 4 && Math.abs(end.y - start.y) < 4) {
        return; // 近似点击，不发框选
      }
      const a = this.map.unproject([start.x, start.y]);
      const b = this.map.unproject([end.x, end.y]);
      const bbox: BBox = [
        Math.min(a.lng, b.lng), Math.min(a.lat, b.lat),
        Math.max(a.lng, b.lng), Math.max(a.lat, b.lat),
      ];
      const mode = this.boxSelectMode;
      const features = this.queryInBBox(bbox)
        .filter((f) => this.objects.get(f.id)?.selectable !== false);
      void this.emitWithSelection("boxselect", { bbox, features, mode });
    });
    canvas.addEventListener("pointercancel", () => {
      this.boxStart = null;
      this.clearBoxEl();
    });
  }

  private clearBoxEl(): void {
    this.boxEl?.remove();
    this.boxEl = null;
  }
}

/** registerCategory(id, schema) 兼容形态 -> 类别注册入参。 */
function categoryInputFromSchema(
  categoryId: string, schema: unknown,
): CreateResourceCategoryInput {
  const rec = (schema && typeof schema === "object")
    ? schema as Record<string, unknown> : {};
  return {
    id: categoryId,
    name: typeof rec.name === "string" && rec.name ? rec.name : categoryId,
    fields: Array.isArray(rec.fields)
      ? rec.fields as CreateResourceCategoryInput["fields"] : [],
    icon: typeof rec.icon === "string" ? rec.icon : undefined,
    detailCard: (rec.detailCard && typeof rec.detailCard === "object")
      ? rec.detailCard as CreateResourceCategoryInput["detailCard"]
      : undefined,
    filters: (rec.filters && typeof rec.filters === "object")
      ? rec.filters as CreateResourceCategoryInput["filters"] : undefined,
  };
}

function dedupeFeatures(features: SelectedFeature[]): SelectedFeature[] {
  const seen = new Set<string>();
  return features.filter((f) => {
    const key = `${f.layerId ?? ""}:${f.id}`;
    if (!f.id || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** 标注/框选框的默认样式（业务可覆盖同名类）；demo 引入此 CSS 文本。 */
export const ATLAS_MAP_CSS = `
.atlas-marker{display:flex;flex-direction:column;align-items:center;cursor:pointer;transform:translateY(2px)}
.atlas-marker-pin{width:16px;height:16px;border-radius:50% 50% 50% 0;transform:rotate(-45deg);border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.45)}
.atlas-marker-label{margin-top:3px;padding:1px 6px;border-radius:8px;background:rgba(255,255,255,.92);color:#1f2937;font-size:12px;line-height:1.5;white-space:nowrap;box-shadow:0 1px 3px rgba(0,0,0,.25)}
.atlas-marker-model .atlas-marker-pin{border-radius:4px;transform:rotate(45deg)}
.atlas-marker-selected .atlas-marker-pin{background:#f59e0b!important;outline:2px solid #b45309}
.atlas-marker-selected .atlas-marker-label{background:#fef3c7;font-weight:600}
.atlas-boxselect{position:absolute;border:1.5px dashed #2563eb;background:rgba(37,99,235,.14);pointer-events:none;z-index:5}
.atlas-track-marker{width:18px;height:18px;border-radius:50%;background:#dc2626;border:3px solid #fff;box-shadow:0 1px 5px rgba(0,0,0,.5)}
.atlas-track-marker.atlas-track-gap{background:#fff;border-color:#dc2626;opacity:.75}
.atlas-resource-marker{display:flex;align-items:center;justify-content:center;min-width:24px;height:24px;padding:0 4px;border-radius:12px;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.45);color:#fff;font-size:12px;font-weight:600;cursor:pointer;line-height:1}
`;
