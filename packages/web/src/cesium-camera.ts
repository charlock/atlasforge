/**
 * 2D（MapLibre）↔ 3D（Cesium）相机近似换算（纯函数，可单测）。
 *
 * 口径明示：两引擎投影/视锥不同，不存在像素级等价换算；这里保证
 * 「中心点、朝向、俯仰、地面分辨率量级」一致，切换时画面主体不跳走：
 * - 中心：MapLibre center ↔ Cesium 相机 lookAt 的地面中心点（同经纬度）。
 * - 朝向：MapLibre bearing（度，顺时针为正，0=北）↔ Cesium heading（同义）。
 * - 俯仰：MapLibre pitch（0=正俯视，越大越斜）↔ Cesium pitch = pitch - 90
 *   （Cesium -90=正俯视，0=水平）。MapLibre pitch 上限约 85，Cesium 侧
 *   更斜的视角回切 2D 时钳制到 85，明示不假装等价。
 * - 尺度：以地面分辨率（米/像素）为桥梁。MapLibre zoom z、纬度 φ 处
 *   mpp = 78271.517 * cos(φ) / 2^z（512px 瓦片口径）；
 *   Cesium 正俯视、垂直视场角 fovY、视口高 H px、相机高 h 时
 *   mpp = 2 * h * tan(fovY/2) / H。斜视时以等效正俯视高换算
 *   （range = h / cos(pitch)），地面分辨率仅在中心点附近近似成立。
 */
import type { Camera, LngLat } from "@atlasforge/core";

/** Cesium 侧相机参数（与 Cesium HeadingPitchRange 语义对齐，角度为度）。 */
export interface CesiumCameraParams {
  /** 相机注视的地面中心点 [lng, lat]。 */
  center: LngLat;
  /** 朝向角（度，0=北，顺时针为正）。 */
  headingDeg: number;
  /** 俯仰角（度，-90=正俯视，0=水平）。 */
  pitchDeg: number;
  /** 相机到中心点的距离（米）。 */
  rangeMeters: number;
  /** 等效正俯视高度（米），由 range 与俯仰推导，用于尺度换算。 */
  equivalentHeightMeters: number;
}

export interface CameraSyncOptions {
  /** 视口高度（CSS px）；缺省 800。 */
  viewportHeightPx?: number;
  /** Cesium 垂直视场角（度）；缺省 60（Cesium PerspectiveFrustum 默认量级）。 */
  fovYDeg?: number;
}

const DEFAULT_VIEWPORT_HEIGHT = 800;
const DEFAULT_FOV_Y_DEG = 60;
/** MapLibre pitch 实际上限（度）。 */
export const MAPLIBRE_MAX_PITCH_DEG = 85;
/**
 * 三维相机俯仰上限（MapLibre 口径）：再斜 Cesium 相机接近地平线，
 * 地面被极端拉伸成纯色斜面、底图不可读（主人 2027-01-02 截图
 * 实测）。切三维与三维内倾斜拖拽都钳制到此值（Cesium pitch -25°），
 * 回切 2D 同样钳制，明示不假装等价。
 */
export const CESIUM_MAX_TILT_PITCH_DEG = 65;
/** 三维相机到注视点距离下限（米）：再近底图瓦片放大糊成一片。 */
export const CESIUM_MIN_RANGE_METERS = 1200;
/** 三维相机到注视点距离上限（米）：再远地面缩成一点不可读。 */
export const CESIUM_MAX_RANGE_METERS = 80000;
/** 三维相机离地高度下限（米）：防倾斜/平移把相机压到地面。 */
export const CESIUM_MIN_CAMERA_HEIGHT_METERS = 350;

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/** 归一化角度到 (-180, 180]。 */
export function normalizeBearingDeg(deg: number): number {
  let d = ((deg % 360) + 360) % 360;
  if (d > 180) d -= 360;
  return d;
}

/** MapLibre zoom + 纬度 -> 地面分辨率（米/像素，512px 瓦片口径）。 */
export function zoomToMetersPerPixel(zoom: number, latDeg: number): number {
  const cosLat = Math.max(0.01, Math.cos((latDeg * Math.PI) / 180));
  return (78271.517 * cosLat) / Math.pow(2, zoom);
}

/** 地面分辨率 + 纬度 -> MapLibre zoom（zoomToMetersPerPixel 的逆）。 */
export function metersPerPixelToZoom(mpp: number, latDeg: number): number {
  const cosLat = Math.max(0.01, Math.cos((latDeg * Math.PI) / 180));
  return Math.log2((78271.517 * cosLat) / Math.max(mpp, 1e-9));
}

/** 地面分辨率 -> Cesium 等效正俯视相机高（米）。 */
export function metersPerPixelToHeight(
  mpp: number, options: CameraSyncOptions = {},
): number {
  const h = options.viewportHeightPx ?? DEFAULT_VIEWPORT_HEIGHT;
  const fovY = ((options.fovYDeg ?? DEFAULT_FOV_Y_DEG) * Math.PI) / 180;
  return (mpp * h) / (2 * Math.tan(fovY / 2));
}

/** Cesium 等效正俯视相机高 -> 地面分辨率（米/像素）。 */
export function heightToMetersPerPixel(
  heightMeters: number, options: CameraSyncOptions = {},
): number {
  const h = options.viewportHeightPx ?? DEFAULT_VIEWPORT_HEIGHT;
  const fovY = ((options.fovYDeg ?? DEFAULT_FOV_Y_DEG) * Math.PI) / 180;
  return (2 * heightMeters * Math.tan(fovY / 2)) / h;
}

/** MapLibre 相机（core Camera）-> Cesium 相机参数。 */
export function mapLibreCameraToCesium(
  camera: Camera, options: CameraSyncOptions = {},
): CesiumCameraParams {
  const pitchDeg = clamp(camera.pitch ?? 0, 0, CESIUM_MAX_TILT_PITCH_DEG);
  const mpp = zoomToMetersPerPixel(camera.zoom, camera.center[1]);
  const equivalentHeightMeters = clamp(
    metersPerPixelToHeight(mpp, options),
    CESIUM_MIN_RANGE_METERS * Math.cos(
      (CESIUM_MAX_TILT_PITCH_DEG * Math.PI) / 180),
    CESIUM_MAX_RANGE_METERS);
  const rangeMeters = clamp(
    equivalentHeightMeters / Math.cos((pitchDeg * Math.PI) / 180),
    CESIUM_MIN_RANGE_METERS, CESIUM_MAX_RANGE_METERS);
  return {
    center: [camera.center[0], camera.center[1]],
    headingDeg: normalizeBearingDeg(camera.bearing ?? 0),
    pitchDeg: pitchDeg - 90,
    rangeMeters,
    equivalentHeightMeters,
  };
}

/** Cesium 相机参数 -> MapLibre 相机（core Camera）。 */
export function cesiumCameraToMapLibre(
  params: CesiumCameraParams, options: CameraSyncOptions = {},
): Camera {
  const pitchDeg = clamp(params.pitchDeg + 90, 0, CESIUM_MAX_TILT_PITCH_DEG);
  const mpp = heightToMetersPerPixel(
    Math.max(params.equivalentHeightMeters, 1), options);
  return {
    center: [params.center[0], params.center[1]],
    zoom: clamp(metersPerPixelToZoom(mpp, params.center[1]), 0, 22),
    pitch: pitchDeg,
    bearing: normalizeBearingDeg(params.headingDeg),
  };
}
