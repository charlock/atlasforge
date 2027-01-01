/**
 * Cesium 真地形（quantized-mesh）纯逻辑：URL 规范化、DEM 范围判断与
 * 状态文案。不依赖 Cesium 本体，可单测；AtlasCesiumView 据此真加载
 * CesiumTerrainProvider（同源 layer.json），失败降级椭球并明示。
 *
 * 口径：地形只在 DEM bbox 内是真实高程；bbox 外（羽化过渡带之外）
 * 高程为 0（椭球），文案必须明示，不冒充全球真地形。
 */
import type { LngLat } from "@atlasforge/core";

export type CesiumTerrainKind = "quantized-mesh" | "ellipsoid";

/** [minLng, minLat, maxLng, maxLat]，WGS84。 */
export type TerrainBounds = [number, number, number, number];

export interface CesiumTerrainState {
  kind: CesiumTerrainKind;
  /** 规范化后的地形服务目录 URL（以 / 结尾）；椭球降级为 null。 */
  url: string | null;
  /** DEM 真实高程范围；未知/椭球为 null。 */
  bounds: TerrainBounds | null;
  credit: string | null;
  /** 面向业务/用户的状态说明（降级原因、范围外口径）。 */
  note: string;
}

export interface CesiumTerrainLoadOptions {
  /**
   * quantized-mesh 地形服务同源地址：目录（…/terrain/huangshan/）
   * 或 layer.json 直链。null/缺省 = 椭球地形（明示降级）。
   */
  terrainUrl?: string | null;
  /** DEM 真实高程范围（与 terrain manifest demBbox 一致）。 */
  terrainBounds?: TerrainBounds | null;
  /** 地形署名（如 "Terrain: AWS Terrain Tiles / SRTM"）。 */
  terrainCredit?: string;
}

/**
 * 规范化地形 URL：目录补尾部 /（Cesium 以此为基址取 layer.json 与
 * {z}/{x}/{y}.terrain）；layer.json 直链转目录。空/空白返回 null。
 */
export function normalizeTerrainUrl(
  url: string | null | undefined,
): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (/\/layer\.json$/i.test(trimmed)) {
    return trimmed.slice(0, -"layer.json".length);
  }
  return trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
}

export function isWithinTerrainBounds(
  lngLat: LngLat, bounds: TerrainBounds | null | undefined,
): boolean {
  if (!bounds) return false;
  const [minLng, minLat, maxLng, maxLat] = bounds;
  return lngLat[0] >= minLng && lngLat[0] <= maxLng
    && lngLat[1] >= minLat && lngLat[1] <= maxLat;
}

export function ellipsoidTerrainState(reason?: string): CesiumTerrainState {
  return {
    kind: "ellipsoid",
    url: null,
    bounds: null,
    credit: null,
    note: reason
      ? `Cesium 降级椭球地形：${reason}（无真实高程，明示不冒充真地形）`
      : "Cesium 椭球地形：未配置 quantized-mesh terrainUrl，无真实高程",
  };
}

export function quantizedMeshTerrainState(
  options: CesiumTerrainLoadOptions,
): CesiumTerrainState {
  const url = normalizeTerrainUrl(options.terrainUrl);
  if (!url) return ellipsoidTerrainState();
  const bounds = options.terrainBounds ?? null;
  const boundsNote = bounds
    ? `真实高程范围 lng ${bounds[0]}..${bounds[2]}、lat ${bounds[1]}..${bounds[3]}，`
      + "范围外羽化过渡至椭球（高程 0，非真实地形）"
    : "DEM 范围未声明，范围外为椭球高程（非真实地形）";
  return {
    kind: "quantized-mesh",
    url,
    bounds,
    credit: options.terrainCredit ?? null,
    note: `Cesium 真地形已加载（quantized-mesh 同源供给：${url}）；${boundsNote}`,
  };
}

export interface FixedLightOptions {
  /** 光照参考中心 [lng, lat]（方位/高度角以此地 ENU 为准）。 */
  center: LngLat;
  /** 太阳方位角（度，北=0 顺时针）；缺省 315（西北，与 hillshade 一致）。 */
  azimuthDeg?: number;
  /** 太阳高度角（度）；缺省 45。 */
  altitudeDeg?: number;
}

/**
 * 固定方向光的 ECEF 方向（光线传播方向，Cesium DirectionalLight
 * .direction 口径：指向场景、与「指向太阳」相反）。默认 Cesium 用
 * SunLight 按真实时钟，夜间打开真地形会全黑、起伏不可见；演示/
 * 截图场景传 fixedLight 得到与 hillshade 同方位的确定性明暗。
 * 返回单位向量 [x, y, z]（ECEF）。
 */
export function fixedLightDirectionEcef(
  options: FixedLightOptions,
): [number, number, number] {
  const azimuth = ((options.azimuthDeg ?? 315) * Math.PI) / 180;
  const altitude = ((options.altitudeDeg ?? 45) * Math.PI) / 180;
  // 指向太阳的 ENU 向量
  const east = Math.sin(azimuth) * Math.cos(altitude);
  const north = Math.cos(azimuth) * Math.cos(altitude);
  const up = Math.sin(altitude);
  const lng = (options.center[0] * Math.PI) / 180;
  const lat = (options.center[1] * Math.PI) / 180;
  const slat = Math.sin(lat), clat = Math.cos(lat);
  const slng = Math.sin(lng), clng = Math.cos(lng);
  const toSun: [number, number, number] = [
    east * -slng + north * -slat * clng + up * clat * clng,
    east * clng + north * -slat * slng + up * clat * slng,
    north * clat + up * slat,
  ];
  // DirectionalLight.direction 是光线传播方向 = -指向太阳
  return [-toSun[0], -toSun[1], -toSun[2]];
}

/** 相机中心是否落在真实高程范围内；椭球/未知范围一律 false。 */
export function terrainCoversPoint(
  state: CesiumTerrainState, lngLat: LngLat,
): boolean {
  return state.kind === "quantized-mesh"
    && isWithinTerrainBounds(lngLat, state.bounds);
}
