/**
 * 图层/标注数据源构建（纯逻辑）：Scene 对象、图层要素、资源点 ->
 * GeoJSON + 渲染图层规格。千级标注走 GeoJSONSource + circle/symbol 图层
 * （原生渲染），不用逐个 RN View Marker（Marker 只适合少量交互点，
 * 与 RN 绑定文档口径一致）；聚合走源 cluster（仅展示聚合）。
 * properties 打 __atlas* 来源标记，与 packages/web 同约定，点选可回查。
 */
import {
  renderableObjects, resourcePositionLngLat,
  type AtlasFeature, type AtlasFeatureCollection, type BBox, type LayerStyle,
  type LngLat, type Resource, type Scene, type SceneObject,
} from "@atlasforge/core";
import type { RenderLayerSpec, RenderSource } from "./types.js";

export const MOBILE_SCENE_SOURCE_ID = "atlas-scene-objects";
export const MOBILE_ANNOTATION_SOURCE_ID = "atlas-annotations";

export interface NormalizedStyle {
  color: string;
  fillColor: string;
  fillOpacity: number;
  opacity: number;
  width: number;
  radius: number;
}

export const DEFAULT_MOBILE_STYLE: NormalizedStyle = {
  color: "#2563eb", fillColor: "#2563eb", fillOpacity: 0.25,
  opacity: 1, width: 3, radius: 6,
};

function num(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

/** 图层样式归一（与 packages/web normalizeLayerStyle 同口径）。 */
export function normalizeMobileStyle(style?: LayerStyle | null): NormalizedStyle {
  const color = typeof style?.color === "string" && style.color
    ? style.color : DEFAULT_MOBILE_STYLE.color;
  return {
    color,
    fillColor: typeof style?.fillColor === "string" && style.fillColor
      ? style.fillColor : color,
    fillOpacity: num(style?.fillOpacity, DEFAULT_MOBILE_STYLE.fillOpacity),
    opacity: num(style?.opacity, DEFAULT_MOBILE_STYLE.opacity),
    width: num(style?.width, DEFAULT_MOBILE_STYLE.width),
    radius: num(style?.radius, DEFAULT_MOBILE_STYLE.radius),
  };
}

function closeRing(ring: readonly LngLat[]): number[][] {
  const pts = ring.map((p) => [p[0], p[1]]);
  if (pts.length > 0) {
    const first = pts[0];
    const last = pts[pts.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) pts.push([...first]);
  }
  return pts;
}

export interface SceneRenderData {
  source: RenderSource;
  /** marker/model 的点位（组件层可用少量 View Marker 或已含在 GeoJSON 点层）。 */
  markers: Array<{ id: string; lngLat: LngLat; label?: string; type: "marker" | "model" }>;
  /** model 对象在移动 2D 下只作点标记渲染的明示说明（不冒充真三维）。 */
  modelNote?: string;
  skippedObjectIds: string[];
}

/**
 * Scene -> 移动渲染数据：marker/path/area 转 GeoJSON 三层（面/线/点），
 * model 转点标记并明示不渲染 glTF 真三维（移动默认 2D，D3）。
 */
export function sceneToRenderData(scene: Scene): SceneRenderData {
  const objects = renderableObjects(scene);
  const skippedObjectIds = scene.objects
    .filter((o) => !objects.includes(o)).map((o) => o.id);
  const features: AtlasFeature[] = [];
  const markers: SceneRenderData["markers"] = [];
  let hasModel = false;
  for (const obj of objects) {
    const base: Record<string, unknown> = {
      ...(obj.properties ?? {}),
      __atlasId: obj.id,
      __atlasType: obj.type,
      __atlasLabel: obj.label ?? "",
      __atlasColor: obj.style?.color ??
        (obj.type === "path" ? "#d97706" : obj.type === "area" ? "#2563eb" : "#dc2626"),
      __atlasFillColor: obj.style?.fillColor ?? obj.style?.color ?? "#2563eb",
      __atlasFillOpacity: obj.style?.fillOpacity ?? 0.25,
      __atlasOpacity: obj.style?.opacity ?? 1,
      __atlasWidth: obj.style?.width ?? (obj.type === "path" ? 3 : 2),
      __atlasRadius: obj.style?.radius ?? 7,
    };
    if (obj.type === "marker" || obj.type === "model") {
      if (obj.type === "model") hasModel = true;
      markers.push({ id: obj.id, lngLat: obj.position, label: obj.label, type: obj.type });
      features.push({
        type: "Feature", id: obj.id,
        geometry: { type: "Point", coordinates: [obj.position[0], obj.position[1]] },
        properties: base,
      });
    } else if (obj.type === "path") {
      features.push({
        type: "Feature", id: obj.id,
        geometry: {
          type: "LineString",
          coordinates: obj.coordinates.map((p) => [p[0], p[1]]),
        },
        properties: base,
      });
    } else {
      features.push({
        type: "Feature", id: obj.id,
        geometry: { type: "Polygon", coordinates: obj.coordinates.map(closeRing) },
        properties: base,
      });
    }
  }
  const source: RenderSource = {
    id: MOBILE_SCENE_SOURCE_ID,
    data: { type: "FeatureCollection", features },
    layers: [
      {
        id: "atlas-area-fill", type: "fill", source: MOBILE_SCENE_SOURCE_ID,
        filter: ["==", ["geometry-type"], "Polygon"],
        paint: {
          "fill-color": ["get", "__atlasFillColor"],
          "fill-opacity": ["get", "__atlasFillOpacity"],
        },
      },
      {
        id: "atlas-area-line", type: "line", source: MOBILE_SCENE_SOURCE_ID,
        filter: ["==", ["geometry-type"], "Polygon"],
        paint: { "line-color": ["get", "__atlasColor"], "line-width": ["get", "__atlasWidth"] },
      },
      {
        id: "atlas-path-line", type: "line", source: MOBILE_SCENE_SOURCE_ID,
        filter: ["==", ["geometry-type"], "LineString"],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": ["get", "__atlasColor"], "line-width": ["get", "__atlasWidth"] },
      },
      {
        id: "atlas-marker-circle", type: "circle", source: MOBILE_SCENE_SOURCE_ID,
        filter: ["==", ["geometry-type"], "Point"],
        paint: {
          "circle-color": ["get", "__atlasColor"],
          "circle-radius": ["get", "__atlasRadius"],
          "circle-stroke-color": "#ffffff", "circle-stroke-width": 1.5,
        },
      },
    ],
  };
  return {
    source, markers, skippedObjectIds,
    ...(hasModel
      ? { modelNote: "model 对象在移动端默认 2D 下只作点标记渲染，不渲染 glTF 真三维（D3 口径）" }
      : {}),
  };
}

export interface AnnotationPoint {
  id: string;
  lngLat: LngLat;
  label?: string;
  category?: string;
  properties?: Record<string, unknown>;
}

export interface AnnotationSourceOptions {
  sourceId?: string;
  style?: LayerStyle | null;
  /** 展示聚合（源 cluster）；千级标注低 zoom 建议开，高 zoom 自动展开。 */
  cluster?: boolean;
  clusterRadius?: number;
  clusterMaxZoom?: number;
  /** 文字标签层（需 style glyphs）；缺省开，调用方无 glyphs 时应关。 */
  labels?: boolean;
}

/** 千级标注数据源：点集 -> GeoJSON + circle/聚合/标签图层规格。 */
export function buildAnnotationSource(
  points: readonly AnnotationPoint[],
  options: AnnotationSourceOptions = {},
): RenderSource {
  const sourceId = options.sourceId ?? MOBILE_ANNOTATION_SOURCE_ID;
  const style = normalizeMobileStyle(options.style);
  const features: AtlasFeature[] = points.map((p) => ({
    type: "Feature",
    id: p.id,
    geometry: { type: "Point", coordinates: [p.lngLat[0], p.lngLat[1]] },
    properties: {
      ...(p.properties ?? {}),
      __atlasId: p.id,
      __atlasType: "annotation",
      __atlasLabel: p.label ?? "",
      ...(p.category ? { __atlasCategory: p.category } : {}),
    },
  }));
  const cluster = options.cluster ?? points.length >= 500;
  const layers: RenderLayerSpec[] = [];
  if (cluster) {
    layers.push(
      {
        id: `${sourceId}-cluster`, type: "circle", source: sourceId,
        filter: ["has", "point_count"],
        paint: {
          "circle-color": style.color, "circle-opacity": 0.75,
          "circle-radius": ["step", ["get", "point_count"], 14, 100, 20, 1000, 28],
          "circle-stroke-color": "#ffffff", "circle-stroke-width": 1.5,
        },
      },
      {
        id: `${sourceId}-cluster-count`, type: "symbol", source: sourceId,
        filter: ["has", "point_count"],
        layout: {
          "text-field": ["get", "point_count_abbreviated"],
          "text-font": ["Noto Sans Regular"], "text-size": 12,
        },
        paint: { "text-color": "#ffffff" },
      },
    );
  }
  layers.push({
    id: `${sourceId}-circle`, type: "circle", source: sourceId,
    ...(cluster ? { filter: ["!", ["has", "point_count"]] } : {}),
    paint: {
      "circle-color": style.color,
      "circle-radius": style.radius,
      "circle-opacity": style.opacity,
      "circle-stroke-color": "#ffffff", "circle-stroke-width": 1.5,
    },
  });
  if (options.labels ?? true) {
    layers.push({
      id: `${sourceId}-label`, type: "symbol", source: sourceId,
      ...(cluster ? { filter: ["!", ["has", "point_count"]] } : {}),
      layout: {
        "text-field": ["get", "__atlasLabel"],
        "text-font": ["Noto Sans Regular"], "text-size": 11,
        "text-offset": [0, 1.1], "text-anchor": "top",
      },
      paint: {
        "text-color": "#1f2937",
        "text-halo-color": "#ffffff", "text-halo-width": 1.2,
      },
    });
  }
  return {
    id: sourceId,
    data: { type: "FeatureCollection", features },
    layers,
    cluster,
    clusterRadius: options.clusterRadius ?? 50,
    clusterMaxZoom: options.clusterMaxZoom ?? 14,
  };
}

/** 图层要素 -> 渲染源（点/线/面三层，样式归一；无 geometry 明示跳过计数）。 */
export function layerFeaturesToRenderSource(
  layerId: string,
  features: readonly AtlasFeature[],
  options: {
    style?: LayerStyle | null;
    snapshotId?: string;
    snapshotVersion?: number | string;
    visible?: boolean;
  } = {},
): { source: RenderSource; skippedNoGeometry: number } {
  const sourceId = `atlas-layer-${layerId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
  const style = normalizeMobileStyle(options.style);
  const out: AtlasFeature[] = [];
  let skippedNoGeometry = 0;
  features.forEach((feature, index) => {
    if (!feature.geometry) {
      skippedNoGeometry += 1;
      return;
    }
    const props = feature.properties ?? {};
    const featureId = feature.id !== undefined && feature.id !== null
      ? String(feature.id)
      : (typeof props.id === "string" || typeof props.id === "number"
        ? String(props.id) : `${layerId}#${index}`);
    out.push({
      type: "Feature", id: featureId, geometry: feature.geometry,
      properties: {
        ...props,
        __atlasLayerId: layerId,
        __atlasFeatureId: featureId,
        ...(options.snapshotId ? { __atlasSnapshotId: options.snapshotId } : {}),
        ...(options.snapshotVersion !== undefined
          ? { __atlasSnapshotVersion: options.snapshotVersion } : {}),
        __atlasLabel: typeof props.name === "string" ? props.name
          : typeof props.label === "string" ? props.label : "",
      },
    });
  });
  const visibility = options.visible === false ? "none" : "visible";
  const source: RenderSource = {
    id: sourceId,
    data: { type: "FeatureCollection", features: out },
    layers: [
      {
        id: `${sourceId}-fill`, type: "fill", source: sourceId,
        filter: ["in", ["geometry-type"], ["literal", ["Polygon", "MultiPolygon"]]],
        layout: { visibility },
        paint: { "fill-color": style.fillColor, "fill-opacity": style.fillOpacity },
      },
      {
        id: `${sourceId}-line`, type: "line", source: sourceId,
        filter: ["in", ["geometry-type"],
          ["literal", ["LineString", "MultiLineString", "Polygon", "MultiPolygon"]]],
        layout: { visibility, "line-cap": "round", "line-join": "round" },
        paint: { "line-color": style.color, "line-width": style.width, "line-opacity": style.opacity },
      },
      {
        id: `${sourceId}-circle`, type: "circle", source: sourceId,
        filter: ["in", ["geometry-type"], ["literal", ["Point", "MultiPoint"]]],
        layout: { visibility },
        paint: {
          "circle-color": style.color, "circle-radius": style.radius,
          "circle-opacity": style.opacity,
          "circle-stroke-color": "#ffffff", "circle-stroke-width": 1.5,
        },
      },
    ],
  };
  return { source, skippedNoGeometry };
}

/** 富资源 -> 标注点（位置无法解析明示跳过计数，不造点）。 */
export function resourcesToAnnotationPoints(
  resources: readonly Resource[],
): { points: AnnotationPoint[]; skipped: number } {
  const points: AnnotationPoint[] = [];
  let skipped = 0;
  for (const r of resources) {
    const lngLat = resourcePositionLngLat(r.position);
    if (!lngLat) {
      skipped += 1;
      continue;
    }
    points.push({
      id: r.id, lngLat, label: r.name, category: r.categoryId,
      properties: { ...(r.properties ?? {}) },
    });
  }
  return { points, skipped };
}

/** 确定性伪随机（mulberry32）：真机探针与桌面基准共用同一种子数据，可复现。 */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 千级标注探针数据生成：bbox 内均匀散布 count 个点（种子确定）。
 * 用于 D3 真机帧率实测与桌面数据源构建/查询耗时基准；是探针数据，
 * 界面须明示为测试标注，不冒充业务数据。
 */
export function generateProbeAnnotations(
  count: number,
  bounds: BBox,
  seed = 42,
): AnnotationPoint[] {
  const rand = seededRandom(seed);
  const [w, s, e, n] = bounds;
  const points: AnnotationPoint[] = [];
  for (let i = 0; i < count; i++) {
    points.push({
      id: `probe-${i}`,
      lngLat: [w + rand() * (e - w), s + rand() * (n - s)],
      label: `探针 ${i}`,
      category: "probe",
    });
  }
  return points;
}

export type { AtlasFeatureCollection, SceneObject };
