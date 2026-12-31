/**
 * 移动 SDK 共享类型：MapLibre Style Spec 的最小结构类型（不引入
 * @maplibre/style-spec 依赖；与 RN 绑定 `mapStyle` 接受的 StyleSpecification
 * 结构兼容，真机集成时以绑定自身类型为准复核）。
 * 坐标一律 WGS84 [lng, lat]（D1 单包），与 @atlasforge/core 一致。
 */
import type { AtlasFeature, AtlasFeatureCollection, BBox, LngLat } from "@atlasforge/core";

export type { AtlasFeature, AtlasFeatureCollection, BBox, LngLat };

/** Style Spec source（vector/raster/geojson 等），未知字段保留。 */
export interface StyleSource {
  type: string;
  url?: string;
  tiles?: string[];
  data?: unknown;
  attribution?: string;
  minzoom?: number;
  maxzoom?: number;
  bounds?: BBox;
  cluster?: boolean;
  clusterRadius?: number;
  clusterMaxZoom?: number;
  [key: string]: unknown;
}

/** Style Spec layer（background/fill/line/circle/symbol/fill-extrusion…）。 */
export interface StyleLayer {
  id: string;
  type: string;
  source?: string;
  "source-layer"?: string;
  minzoom?: number;
  maxzoom?: number;
  filter?: unknown;
  layout?: Record<string, unknown>;
  paint?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Style Spec 文档（version 8）。terrain 在移动端默认剔除（D3：默认 2D、无 3D 地形）。 */
export interface StyleDocument {
  version: 8;
  name?: string;
  glyphs?: string;
  sprite?: string;
  sources: Record<string, StyleSource>;
  layers: StyleLayer[];
  terrain?: unknown;
  [key: string]: unknown;
}

/** 渲染图层规格：与 RN 绑定 `<Layer>` 的 props 同形（id/type/paint/layout/filter）。 */
export interface RenderLayerSpec {
  id: string;
  type: "circle" | "fill" | "line" | "symbol" | "fill-extrusion" | "background";
  source: string;
  paint?: Record<string, unknown>;
  layout?: Record<string, unknown>;
  filter?: unknown;
  minzoom?: number;
  maxzoom?: number;
}

/** 一个可渲染数据源：GeoJSON + 图层规格 + 聚合开关，组件层原样喂给 GeoJSONSource/Layer。 */
export interface RenderSource {
  id: string;
  data: AtlasFeatureCollection;
  layers: RenderLayerSpec[];
  cluster?: boolean;
  clusterRadius?: number;
  clusterMaxZoom?: number;
}

/** 相机初始状态（与 Scene.camera / RN Camera initialViewState 同义）。 */
export interface MobileCamera {
  center: LngLat;
  zoom: number;
  /** 移动默认 2D：pitch 缺省 0；显式给出才透传（不承诺地形起伏，D3）。 */
  pitch?: number;
  bearing?: number;
}

export interface ValidationIssue {
  path: string;
  message: string;
  severity: "error" | "warning";
}

export interface ValidationResult {
  ok: boolean;
  issues: ValidationIssue[];
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function issueList() {
  const issues: ValidationIssue[] = [];
  return {
    issues,
    err(path: string, message: string) {
      issues.push({ path, message, severity: "error" });
    },
    warn(path: string, message: string) {
      issues.push({ path, message, severity: "warning" });
    },
    result(): ValidationResult {
      return { ok: !issues.some((i) => i.severity === "error"), issues };
    },
  };
}
