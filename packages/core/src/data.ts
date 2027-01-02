/**
 * 第 1 期数据服务类型（设计第 10/12 章；后端契约由协调者锁定）：
 * 图层 / 要素 / 快照 / 聚合 / 资产。坐标一律 WGS84 [lng, lat]。
 * 未知字段保留（索引签名），往返不丢；不臆造后端未返回的字段。
 */
import type { BBox, LngLat } from "./geometry.js";

/** 图层几何类别；mixed 表示点/线/面混合图层。 */
export type LayerGeometryType = "point" | "line" | "polygon" | "mixed";

export interface LayerFieldSchema {
  name: string;
  type?: "string" | "number" | "integer" | "boolean" | string;
  required?: boolean;
  label?: string;
  [key: string]: unknown;
}

/** 图层属性 schema：fields 数组形态（编辑器据此生成属性表单）。 */
export interface LayerSchema {
  fields?: LayerFieldSchema[];
  /** 兼容 JSON Schema 形态（properties 对象），读取端两种都认。 */
  properties?: Record<string, { type?: string; title?: string; [key: string]: unknown }>;
  required?: string[];
  [key: string]: unknown;
}

/** 图层样式（点/线/面共用字段，渲染端按几何类型取用）。 */
export interface LayerStyle {
  color?: string;
  fillColor?: string;
  fillOpacity?: number;
  opacity?: number;
  width?: number;
  radius?: number;
  [key: string]: unknown;
}

export interface Layer {
  id: string;
  name: string;
  description?: string;
  geometryType: LayerGeometryType | string;
  schema?: LayerSchema;
  style?: LayerStyle;
  status?: string;
  /** 图层自身乐观锁版本（PATCH expectedVersion）。 */
  version: number;
  featureCount?: number;
  currentSnapshotVersion?: number | null;
  createdAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
}

export interface CreateLayerInput {
  name: string;
  description?: string;
  geometryType: LayerGeometryType;
  schema?: LayerSchema;
  style?: LayerStyle;
  [key: string]: unknown;
}

export interface UpdateLayerInput {
  name?: string;
  description?: string;
  schema?: LayerSchema;
  style?: LayerStyle;
  status?: string;
  /** 乐观锁：与服务端 version 不一致返回 409。 */
  expectedVersion: number;
  [key: string]: unknown;
}

export type GeoJSONGeometryType =
  | "Point" | "MultiPoint" | "LineString" | "MultiLineString"
  | "Polygon" | "MultiPolygon" | "GeometryCollection";

export interface GeoJSONGeometry {
  type: GeoJSONGeometryType | string;
  coordinates?: unknown;
  geometries?: GeoJSONGeometry[];
  [key: string]: unknown;
}

/**
 * 图层要素（GeoJSON Feature）。properties._version 为要素乐观锁版本；
 * id 为服务端要素 id（新建未落库时可缺省）。
 */
export interface AtlasFeature {
  type: "Feature";
  id?: string | number;
  geometry: GeoJSONGeometry | null;
  properties: Record<string, unknown> & { _version?: number };
  [key: string]: unknown;
}

export interface AtlasFeatureCollection {
  type: "FeatureCollection";
  features: AtlasFeature[];
  [key: string]: unknown;
}

export interface ListFeaturesQuery {
  bbox?: BBox;
  limit?: number;
  offset?: number;
}

export interface LayerFeaturesResult {
  collection: AtlasFeatureCollection;
  features: AtlasFeature[];
  meta?: Record<string, unknown> & { total?: number; limit?: number; offset?: number };
}

export interface UpdateFeatureInput {
  geometry?: GeoJSONGeometry | null;
  properties?: Record<string, unknown>;
  expectedVersion: number;
}

export interface SnapshotMeta {
  id: string;
  layerId: string;
  version: number;
  hash?: string;
  featureCount?: number;
  note?: string;
  createdAt?: string;
  [key: string]: unknown;
}

/** GET /api/v1/snapshots/:id 的 data 内容。 */
export interface SnapshotDetail {
  meta: SnapshotMeta;
  style?: LayerStyle;
  schema?: LayerSchema;
  content: AtlasFeatureCollection;
  aggregate?: AggregateResult | null;
  [key: string]: unknown;
}

export type AggregateMethod = "grid" | "dbscan" | "h3";

export interface AggregateRequest {
  layerId: string;
  method: AggregateMethod;
  cellSizeMeters?: number;
  epsMeters?: number;
  minPoints?: number;
  /** H3 分辨率 0–15（method=h3，缺省 9）。 */
  resolution?: number;
}

export interface AggregateCluster {
  id: string | number;
  count: number;
  /** 聚类中心：[lng, lat] 或 {lng, lat}，读取端两种都认。 */
  center: LngLat | { lng: number; lat: number } | { lon: number; lat: number };
  bbox?: BBox;
  /** method=h3 时的 H3 单元 id 与六边形边界（[lng,lat][]）。 */
  cell?: string;
  boundary?: LngLat[];
  [key: string]: unknown;
}

export interface AggregateResult {
  method: AggregateMethod | string;
  totalFeatures: number;
  clusters: AggregateCluster[];
  /** 后端口径说明（如仅展示/采样），前端须明示不冒充拓扑结论。 */
  note?: string;
  [key: string]: unknown;
}

export interface AssetRecord {
  id: string;
  assetType?: string;
  type?: string;
  name?: string;
  objectKey?: string;
  key?: string;
  url?: string;
  contentType?: string;
  sizeBytes?: number;
  status?: string;
  /** metadata.group 为图标组/资产分组。 */
  metadata?: { group?: string; [key: string]: unknown };
  createdAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
}

export interface CreateAssetInput {
  assetType: "icon" | "gltf" | string;
  name?: string;
  objectKey: string;
  contentType?: string;
  sizeBytes?: number;
  metadata?: { group?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface PresignUploadInput {
  assetType: string;
  filename?: string;
  contentType?: string;
  sizeBytes?: number;
  key?: string;
  expiresSeconds?: number;
}

export interface PresignUploadResult {
  url: string;
  method: string;
  key: string;
  bucket?: string;
  expiresAt?: string;
  expiresIn?: number;
  headers?: Record<string, string>;
  assetId?: string | null;
  status?: string;
  note?: string;
  [key: string]: unknown;
}

/** 从 schema（fields 或 JSON Schema properties 两种形态）提取字段清单。 */
export function layerSchemaFields(schema?: LayerSchema | null): LayerFieldSchema[] {
  if (!schema) return [];
  if (Array.isArray(schema.fields)) {
    return schema.fields.filter((f) => f && typeof f.name === "string");
  }
  if (schema.properties && typeof schema.properties === "object") {
    const required = new Set(schema.required ?? []);
    return Object.entries(schema.properties).map(([name, def]) => ({
      name,
      type: def?.type,
      label: def?.title,
      required: required.has(name),
    }));
  }
  return [];
}
