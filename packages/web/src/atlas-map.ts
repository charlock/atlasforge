/**
 * AtlasMap：MapLibre GL JS 封装（设计文档第 10/13 章，第 0 期）。
 * 已实现：基础地图、Scene 对象渲染（标注/路径/区域）、点选查询、
 * 拖拽框选（追加/反选）、类型化事件 + 中间件、降级明示。
 * 第 1/2/3 期能力（图层快照、拓扑、轨迹/围栏、富资源、Cesium）
 * 只留方法桩，调用即抛 NotImplementedError 明示，不假装可用。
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
  EventBus,
  NotImplementedError,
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
  type Scene,
  type SceneObject,
  type SelectedFeature,
} from "@atlasforge/core";
import {
  SCENE_LAYER_IDS,
  SCENE_SOURCE_ID,
  sceneObjectsToGeoJSON,
} from "./geojson.js";
import { absolutizeStyleUrls } from "./style-url.js";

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
  /** 错误/降级回调（横幅明示由业务方呈现）；同时发 map:error 事件。 */
  onError?: (error: MapErrorPayload) => void;
  attribution?: string;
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
  private readyPromise: Promise<DegradationState>;
  private resolveReady!: (state: DegradationState) => void;
  private destroyed = false;

  constructor(options: AtlasMapOptions) {
    this.options = options;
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

    this.map.on("load", () => {
      if (this.degradation.basemap === "loading") this.degradation.basemap = "ok";
      if (this.degradation.worker === "unknown") this.degradation.worker = "ok";
      this.styleReady = true;
      this.renderObjects();
      void this.bus.emit("map:load", {
        degraded: this.degradation.basemap !== "ok",
      });
      this.resolveReady(this.getDegradationState());
    });
    // 样式重载（降级切空样式）后重挂对象层
    this.map.on("styledata", () => {
      if (this.styleReady && !this.map.getSource(SCENE_SOURCE_ID)) {
        this.renderObjects();
      }
    });
    this.map.on("error", (event) => this.handleMapError(event));
    this.map.on("click", (event) => {
      if (this.boxSelectMode) return; // 框选模式下点击不触发点选
      const features = this.queryAtPoint(
        [event.lngLat.lng, event.lngLat.lat],
        [event.point.x, event.point.y],
      );
      void this.emitWithSelection("feature:click", {
        lngLat: [event.lngLat.lng, event.lngLat.lat],
        features,
      });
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
      if (obj.type === "model") {
        skipped.push({
          id: obj.id,
          reason: "glTF 模型渲染为第 1/3 期能力，第 0 期明示不渲染",
        });
        continue;
      }
      this.objects.set(obj.id, obj);
      addedIds.push(obj.id);
    }
    if (this.styleReady) this.renderObjects();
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
    const layers = SCENE_LAYER_IDS.filter((id) => this.map.getLayer(id));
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
    const layers = SCENE_LAYER_IDS.filter((id) => this.map.getLayer(id));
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
    this.selectedIds = new Set(ids.filter((id) => this.objects.has(id)));
    this.refreshSelectionStyles();
    void this.bus.emit("selection:change", { selectedIds: this.getSelection() });
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearBoxEl();
    for (const marker of this.markers.values()) marker.remove();
    this.markers.clear();
    this.bus.clear();
    this.map.remove();
  }

  // ---------- 后续分期方法桩（明示未实现） ----------
  /** 第 1 期：图层快照加载（数据服务发布后消费不可变快照）。 */
  addLayerSnapshot(_snapshot: string): never {
    throw new NotImplementedError("图层快照加载", "第 1 期");
  }
  /** 第 2 期：拓扑判定（后端 PostGIS 唯一口径）。 */
  queryTopologyContains(_lngLat: LngLat, _layerId: string): never {
    throw new NotImplementedError("拓扑包含判定", "第 2 期");
  }
  /** 第 2 期：路径规划（pgRouting）。 */
  queryRoute(_from: LngLat, _to: LngLat): never {
    throw new NotImplementedError("路径规划", "第 2 期");
  }
  /** 第 2 期：等时圈（异步任务）。 */
  queryIsochrone(_center: LngLat, _minutes: number): never {
    throw new NotImplementedError("等时圈", "第 2 期");
  }
  /** 第 2 期：轨迹跟踪实时通道（真实采样不插值）。 */
  startTracking(_trackId: string): never {
    throw new NotImplementedError("轨迹跟踪", "第 2 期");
  }
  /** 第 2 期：围栏事件订阅（后端判定 WS/SSE 推送）。 */
  subscribeGeofence(_geofenceId: string): never {
    throw new NotImplementedError("围栏事件订阅", "第 2 期");
  }
  /** 第 2 期：富资源类别注册（schema 驱动详情卡/筛选器）。 */
  registerCategory(_category: string, _schema: unknown): never {
    throw new NotImplementedError("富资源类别注册", "第 2 期");
  }
  /** 第 1/3 期：DEM 地形开关（场景配置驱动）。 */
  setTerrain(_enabled: boolean, _exaggeration?: number): never {
    throw new NotImplementedError("DEM 地形", "第 1/3 期");
  }
  /** 第 3 期：CesiumJS 真三维插件懒加载（与 MapLibre 共用 Scene）。 */
  loadCesiumPlugin(): never {
    throw new NotImplementedError("Cesium 真三维插件", "第 3 期");
  }

  // ---------- 内部实现 ----------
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
      if (obj.type !== "marker") continue;
      wanted.add(obj.id);
      const existing = this.markers.get(obj.id);
      if (existing) {
        existing.setLngLat(obj.position as [number, number]);
        continue;
      }
      const el = document.createElement("div");
      el.className = "atlas-marker";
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
    const { __atlasId, __atlasType, __atlasLabel, ...rest } = props;
    void __atlasId;
    return {
      id,
      type: String(__atlasType ?? "feature"),
      label: typeof __atlasLabel === "string" && __atlasLabel ? __atlasLabel : undefined,
      layerId: feature.layer?.id,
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

function dedupeFeatures(features: SelectedFeature[]): SelectedFeature[] {
  const seen = new Set<string>();
  return features.filter((f) => {
    if (!f.id || seen.has(f.id)) return false;
    seen.add(f.id);
    return true;
  });
}

/** 标注/框选框的默认样式（业务可覆盖同名类）；demo 引入此 CSS 文本。 */
export const ATLAS_MAP_CSS = `
.atlas-marker{display:flex;flex-direction:column;align-items:center;cursor:pointer;transform:translateY(2px)}
.atlas-marker-pin{width:16px;height:16px;border-radius:50% 50% 50% 0;transform:rotate(-45deg);border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.45)}
.atlas-marker-label{margin-top:3px;padding:1px 6px;border-radius:8px;background:rgba(255,255,255,.92);color:#1f2937;font-size:12px;line-height:1.5;white-space:nowrap;box-shadow:0 1px 3px rgba(0,0,0,.25)}
.atlas-marker-selected .atlas-marker-pin{background:#f59e0b!important;outline:2px solid #b45309}
.atlas-marker-selected .atlas-marker-label{background:#fef3c7;font-weight:600}
.atlas-boxselect{position:absolute;border:1.5px dashed #2563eb;background:rgba(37,99,235,.14);pointer-events:none;z-index:5}
`;
