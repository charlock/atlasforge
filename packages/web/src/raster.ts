/**
 * 纹理贴图图层（工具2）：影像栅格 / DEM 地形 / hillshade 的
 * MapLibre 与 Cesium 接入。纯逻辑 + 结构化地图接口（不 import
 * maplibre-gl / cesium 本体），可单测；AtlasMap 整合时把真实
 * map / viewer 传入即可。
 *
 * 口径明示：
 * - 瓦片源为离线包经同源供给的 XYZ 模板（{z}/{x}/{y}），坐标系
 *   WGS84 / Web Mercator 切片（D1），不接境外瓦片源默认直连。
 * - DEM 编码 terrarium（默认）或 terrain-rgb，须与包 manifest 的
 *   encoding 一致，传错编码地形高度全错——build 函数校验枚举，
 *   但无法替调用方核对包内实际编码，manifest 是事实源。
 * - Cesium 地形：Cesium 不原生消费 terrarium/terrain-rgb 瓦片，
 *   真地形须 quantized-mesh（layer.json）经 CesiumTerrainProvider；
 *   只有 DEM 瓦片时 applyCesiumTerrain 明示降级为椭球地形，
 *   不假装有高程。Cesium 影像可直接 UrlTemplateImageryProvider。
 */

export type TextureKind = "imagery" | "dem" | "hillshade";
export type DemEncoding = "terrarium" | "terrain-rgb";

/** 与 API /api/v1/textures 清单及 manifest 对齐的包描述。 */
export interface TexturePackageInfo {
  id: string;
  name?: string;
  kind: TextureKind;
  bbox?: [number, number, number, number] | null;
  minzoom?: number | null;
  maxzoom?: number | null;
  encoding?: DemEncoding | null;
  attribution?: string | null;
  synthetic?: boolean;
  enabled?: boolean;
}

export interface RasterLayerOptions {
  /** 包 id（源/图层 id 由此派生）或自定义 id。 */
  id: string;
  /** XYZ 瓦片 URL 模板，须含 {z}/{x}/{y}。 */
  tileUrlTemplate: string;
  kind?: TextureKind;
  bbox?: [number, number, number, number];
  minzoom?: number;
  maxzoom?: number;
  attribution?: string;
  opacity?: number;
  visible?: boolean;
  /** 插入到该图层之下（MapLibre beforeId）。 */
  beforeId?: string;
}

export interface TerrainLayerOptions extends RasterLayerOptions {
  kind?: "dem";
  /** 须与包 manifest.encoding 一致；默认 terrarium。 */
  encoding?: DemEncoding;
  /** 垂直夸张，默认 1。 */
  exaggeration?: number;
  /** 同时加 hillshade 图层（MapLibre hillshade type，复用 DEM 源）。 */
  hillshade?: boolean;
  hillshadeExaggeration?: number;
}

export interface RasterSourceSpec {
  type: "raster" | "raster-dem";
  tiles: string[];
  tileSize: 256;
  bounds?: [number, number, number, number];
  minzoom?: number;
  maxzoom?: number;
  attribution?: string;
  encoding?: DemEncoding;
}

export interface RasterLayerSpec {
  id: string;
  type: "raster" | "hillshade";
  source: string;
  paint: Record<string, unknown>;
  layout: { visibility: "visible" | "none" };
}

export function rasterSourceId(id: string): string {
  return `atlas-texture-${id.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

export function rasterLayerId(id: string): string {
  return `${rasterSourceId(id)}-layer`;
}

function validateTileTemplate(template: string): void {
  if (typeof template !== "string" ||
      !template.includes("{z}") || !template.includes("{x}") ||
      !template.includes("{y}")) {
    throw new Error(
      `tileUrlTemplate 须含 {z}/{x}/{y} 占位：${String(template)}`);
  }
}

function validateEncoding(encoding: string | undefined): DemEncoding {
  const value = encoding ?? "terrarium";
  if (value !== "terrarium" && value !== "terrain-rgb") {
    throw new Error(
      `DEM encoding 只支持 terrarium / terrain-rgb，收到 ${value}；` +
      "须与纹理包 manifest.encoding 一致");
  }
  return value;
}

export function buildRasterSource(options: RasterLayerOptions): RasterSourceSpec {
  validateTileTemplate(options.tileUrlTemplate);
  const spec: RasterSourceSpec = {
    type: "raster",
    tiles: [options.tileUrlTemplate],
    tileSize: 256,
  };
  if (options.bbox) spec.bounds = options.bbox;
  if (options.minzoom !== undefined) spec.minzoom = options.minzoom;
  if (options.maxzoom !== undefined) spec.maxzoom = options.maxzoom;
  if (options.attribution) spec.attribution = options.attribution;
  return spec;
}

export function buildTerrainSource(options: TerrainLayerOptions): RasterSourceSpec {
  const spec = buildRasterSource(options);
  spec.type = "raster-dem";
  spec.encoding = validateEncoding(options.encoding);
  return spec;
}

export function buildRasterLayer(options: RasterLayerOptions): RasterLayerSpec {
  return {
    id: rasterLayerId(options.id),
    type: "raster",
    source: rasterSourceId(options.id),
    paint: { "raster-opacity": options.opacity ?? 1 },
    layout: { visibility: options.visible === false ? "none" : "visible" },
  };
}

export function buildHillshadeLayer(
  options: TerrainLayerOptions,
): RasterLayerSpec {
  return {
    id: `${rasterSourceId(options.id)}-hillshade`,
    type: "hillshade",
    source: rasterSourceId(options.id),
    paint: {
      "hillshade-exaggeration": options.hillshadeExaggeration ?? 0.5,
    },
    layout: { visibility: options.visible === false ? "none" : "visible" },
  };
}

/** MapLibre Map 的结构化子集（真实 maplibregl.Map 满足此接口）。 */
export interface RasterMapLike {
  getSource(id: string): unknown;
  addSource(id: string, source: RasterSourceSpec): void;
  removeSource(id: string): void;
  getLayer(id: string): unknown;
  addLayer(layer: RasterLayerSpec, beforeId?: string): void;
  removeLayer(id: string): void;
  setLayoutProperty(layerId: string, name: string, value: unknown): void;
  setTerrain?(terrain: { source: string; exaggeration: number } | null): void;
}

export interface LoadRasterResult {
  id: string;
  sourceId: string;
  layerId: string;
  kind: TextureKind;
  note: string;
}

export interface LoadTerrainResult extends LoadRasterResult {
  encoding: DemEncoding;
  exaggeration: number;
  hillshadeLayerId: string | null;
}

/**
 * 加载影像/hillshade 栅格图层。重复加载同 id 先移除旧源/层再加
 * （不叠加重复图层）。kind=dem 请用 loadTerrainLayer。
 */
export function loadRasterLayer(
  map: RasterMapLike,
  options: RasterLayerOptions,
): LoadRasterResult {
  const kind = options.kind ?? "imagery";
  if (kind === "dem") {
    throw new Error("kind=dem 请用 loadTerrainLayer（raster-dem + setTerrain）");
  }
  removeRasterLayer(map, options.id);
  const sourceId = rasterSourceId(options.id);
  map.addSource(sourceId, buildRasterSource(options));
  const layer = buildRasterLayer(options);
  map.addLayer(layer, options.beforeId);
  return {
    id: options.id,
    sourceId,
    layerId: layer.id,
    kind,
    note: kind === "hillshade"
      ? "hillshade 为 DEM 派生灰度栅格，仅作地形阴影叠加"
      : "影像栅格图层已加载（WGS84 离线瓦片包同源供给）",
  };
}

/**
 * 加载 DEM 地形：raster-dem 源 + map.setTerrain，可选 hillshade
 * 图层复用同一 DEM 源。map 无 setTerrain（旧引擎）时抛错明示，
 * 不静默降级成平面。
 */
export function loadTerrainLayer(
  map: RasterMapLike,
  options: TerrainLayerOptions,
): LoadTerrainResult {
  if (typeof map.setTerrain !== "function") {
    throw new Error(
      "当前地图引擎无 setTerrain，无法启用 DEM 地形（明示降级：保持平面）");
  }
  removeRasterLayer(map, options.id);
  const sourceId = rasterSourceId(options.id);
  const encoding = validateEncoding(options.encoding);
  map.addSource(sourceId, buildTerrainSource(options));
  const exaggeration = options.exaggeration ?? 1;
  map.setTerrain({ source: sourceId, exaggeration });
  let hillshadeLayerId: string | null = null;
  if (options.hillshade) {
    const layer = buildHillshadeLayer(options);
    map.addLayer(layer, options.beforeId);
    hillshadeLayerId = layer.id;
  }
  return {
    id: options.id,
    sourceId,
    layerId: hillshadeLayerId ?? sourceId,
    kind: "dem",
    encoding,
    exaggeration,
    hillshadeLayerId,
    note: `DEM 地形已启用（encoding=${encoding}，夸张 ${exaggeration}×）；` +
      "编码须与包 manifest 一致",
  };
}

export function setRasterLayerVisible(
  map: RasterMapLike,
  id: string,
  visible: boolean,
): boolean {
  const layerId = rasterLayerId(id);
  const hillshadeId = `${rasterSourceId(id)}-hillshade`;
  let touched = false;
  for (const candidate of [layerId, hillshadeId]) {
    if (map.getLayer(candidate)) {
      map.setLayoutProperty(candidate, "visibility",
        visible ? "visible" : "none");
      touched = true;
    }
  }
  return touched;
}

/** 移除栅格/地形图层与源；地形源被移除前先 setTerrain(null)。 */
export function removeRasterLayer(map: RasterMapLike, id: string): boolean {
  const sourceId = rasterSourceId(id);
  let removed = false;
  for (const layerId of [rasterLayerId(id), `${sourceId}-hillshade`]) {
    if (map.getLayer(layerId)) {
      map.removeLayer(layerId);
      removed = true;
    }
  }
  if (map.getSource(sourceId)) {
    map.setTerrain?.(null);
    map.removeSource(sourceId);
    removed = true;
  }
  return removed;
}

// ---------------------------------------------------------------- Cesium

export interface CesiumImagerySpec {
  provider: "UrlTemplateImageryProvider";
  url: string;
  credit?: string;
  minimumLevel?: number;
  maximumLevel?: number;
  rectangle?: [number, number, number, number];
}

export function buildCesiumImagerySpec(
  options: RasterLayerOptions,
): CesiumImagerySpec {
  validateTileTemplate(options.tileUrlTemplate);
  const spec: CesiumImagerySpec = {
    provider: "UrlTemplateImageryProvider",
    url: options.tileUrlTemplate,
  };
  if (options.attribution) spec.credit = options.attribution;
  if (options.minzoom !== undefined) spec.minimumLevel = options.minzoom;
  if (options.maxzoom !== undefined) spec.maximumLevel = options.maxzoom;
  if (options.bbox) spec.rectangle = options.bbox;
  return spec;
}

/** Cesium 命名空间与 Viewer 的结构化子集（懒加载的 Cesium 本体满足）。 */
export interface CesiumLike {
  UrlTemplateImageryProvider: new (options: Record<string, unknown>) => unknown;
  ImageryLayer: new (provider: unknown, options?: Record<string, unknown>) => unknown;
  Rectangle: {
    fromDegrees(west: number, south: number, east: number, north: number): unknown;
  };
  CesiumTerrainProvider?: {
    fromUrl(url: string): Promise<unknown>;
  };
  EllipsoidTerrainProvider?: new () => unknown;
}

export interface CesiumViewerLike {
  imageryLayers: {
    add(layer: unknown): unknown;
    remove(layer: unknown, destroy?: boolean): boolean;
  };
  terrainProvider?: unknown;
  scene?: { verticalExaggeration?: number };
}

export interface ApplyCesiumImageryResult {
  layer: unknown;
  spec: CesiumImagerySpec;
  note: string;
}

/** Cesium 影像：UrlTemplateImageryProvider 真加载 XYZ 瓦片。 */
export function applyCesiumImagery(
  Cesium: CesiumLike,
  viewer: CesiumViewerLike,
  options: RasterLayerOptions,
): ApplyCesiumImageryResult {
  const spec = buildCesiumImagerySpec(options);
  const providerOptions: Record<string, unknown> = { url: spec.url };
  if (spec.credit) providerOptions.credit = spec.credit;
  if (spec.minimumLevel !== undefined) {
    providerOptions.minimumLevel = spec.minimumLevel;
  }
  if (spec.maximumLevel !== undefined) {
    providerOptions.maximumLevel = spec.maximumLevel;
  }
  if (spec.rectangle) {
    providerOptions.rectangle = Cesium.Rectangle.fromDegrees(
      ...spec.rectangle);
  }
  const provider = new Cesium.UrlTemplateImageryProvider(providerOptions);
  const layer = new Cesium.ImageryLayer(provider, {
    alpha: options.opacity ?? 1,
    show: options.visible !== false,
  });
  viewer.imageryLayers.add(layer);
  return {
    layer,
    spec,
    note: "Cesium 影像图层已添加（UrlTemplateImageryProvider，XYZ 瓦片）",
  };
}

export interface CesiumTerrainOptions {
  /** quantized-mesh 地形服务地址（含 layer.json）；无此地址无法真地形。 */
  terrainUrl?: string;
  exaggeration?: number;
}

export interface ApplyCesiumTerrainResult {
  terrain: "quantized-mesh" | "ellipsoid";
  exaggeration: number;
  note: string;
}

/**
 * Cesium 地形：有 quantized-mesh terrainUrl 才真加载；
 * 只有 terrarium/terrain-rgb DEM 瓦片时 Cesium 不原生消费，
 * 明示降级椭球地形（2D MapLibre 侧仍可用 DEM 瓦片真地形）。
 */
export async function applyCesiumTerrain(
  Cesium: CesiumLike,
  viewer: CesiumViewerLike,
  options: CesiumTerrainOptions = {},
): Promise<ApplyCesiumTerrainResult> {
  const exaggeration = options.exaggeration ?? 1;
  if (viewer.scene) viewer.scene.verticalExaggeration = exaggeration;
  if (options.terrainUrl && Cesium.CesiumTerrainProvider) {
    viewer.terrainProvider =
      await Cesium.CesiumTerrainProvider.fromUrl(options.terrainUrl);
    return {
      terrain: "quantized-mesh",
      exaggeration,
      note: `Cesium 真地形已加载（quantized-mesh：${options.terrainUrl}）`,
    };
  }
  if (Cesium.EllipsoidTerrainProvider) {
    viewer.terrainProvider = new Cesium.EllipsoidTerrainProvider();
  }
  return {
    terrain: "ellipsoid",
    exaggeration,
    note: "Cesium 降级椭球地形：无 quantized-mesh terrainUrl，" +
      "terrarium/terrain-rgb DEM 瓦片 Cesium 不原生消费（明示不冒充真地形）",
  };
}

/** 由纹理包信息 + 瓦片模板基址拼加载选项（manifest 为事实源）。 */
export function texturePackageToOptions(
  pkg: TexturePackageInfo,
  tileUrlTemplate: string,
): RasterLayerOptions & { encoding?: DemEncoding } {
  return {
    id: pkg.id,
    tileUrlTemplate,
    kind: pkg.kind === "dem" ? "dem" : pkg.kind,
    bbox: pkg.bbox ?? undefined,
    minzoom: pkg.minzoom ?? undefined,
    maxzoom: pkg.maxzoom ?? undefined,
    attribution: pkg.attribution ?? undefined,
    encoding: pkg.encoding ?? undefined,
  };
}
