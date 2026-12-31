/**
 * 第 1 期图层渲染纯函数（无 MapLibre 依赖，可单测）：
 * 要素/聚合结果 -> GeoJSON、样式归一、源/图层 id 约定。
 * 聚合口径：MapLibre 原生 cluster 仅作展示聚合（不引入 supercluster
 * 新依赖）；后端 /aggregate 结果单独成源展示，note 口径由业务明示。
 */
import type {
  AggregateResult, AtlasFeature, AtlasFeatureCollection, LayerStyle, LngLat,
} from "@atlasforge/core";

export interface NormalizedLayerStyle {
  color: string;
  fillColor: string;
  fillOpacity: number;
  opacity: number;
  width: number;
  radius: number;
}

export const DEFAULT_LAYER_STYLE: NormalizedLayerStyle = {
  color: "#2563eb",
  fillColor: "#2563eb",
  fillOpacity: 0.25,
  opacity: 1,
  width: 3,
  radius: 6,
};

function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function normalizeLayerStyle(
  style?: LayerStyle | null,
): NormalizedLayerStyle {
  const color = typeof style?.color === "string" && style.color
    ? style.color : DEFAULT_LAYER_STYLE.color;
  return {
    color,
    fillColor: typeof style?.fillColor === "string" && style.fillColor
      ? style.fillColor : color,
    fillOpacity: num(style?.fillOpacity, DEFAULT_LAYER_STYLE.fillOpacity),
    opacity: num(style?.opacity, DEFAULT_LAYER_STYLE.opacity),
    width: num(style?.width, DEFAULT_LAYER_STYLE.width),
    radius: num(style?.radius, DEFAULT_LAYER_STYLE.radius),
  };
}

/** 图层 id -> MapLibre 源 id（特殊字符转义，避免与业务图层撞名）。 */
export function layerSourceId(layerId: string): string {
  return `atlas-layer-${layerId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

export interface LayerRenderLayerIds {
  fill: string;
  line: string;
  circle: string;
  cluster: string;
}

export function layerRenderLayerIds(layerId: string): LayerRenderLayerIds {
  const base = layerSourceId(layerId);
  return {
    fill: `${base}-fill`,
    line: `${base}-line`,
    circle: `${base}-circle`,
    cluster: `${base}-cluster`,
  };
}

export function aggregateSourceId(layerId: string): string {
  return `${layerSourceId(layerId)}-aggregate`;
}

export function aggregateRenderLayerIds(layerId: string): { circle: string } {
  return { circle: `${aggregateSourceId(layerId)}-circle` };
}

export interface StampOptions {
  layerId: string;
  snapshotId?: string;
  snapshotVersion?: number | string;
}

/**
 * 要素转渲染 GeoJSON：properties 打上 __atlas* 来源标记
 * （点选回查 layerId/snapshotVersion 用），原始 properties 保留。
 * 无 geometry 的要素明示跳过并计数，不静默丢弃。
 */
export function featuresToGeoJSON(
  features: readonly AtlasFeature[],
  stamp: StampOptions,
): { collection: AtlasFeatureCollection; skippedNoGeometry: number } {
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
        ? String(props.id) : `${stamp.layerId}#${index}`);
    out.push({
      type: "Feature",
      id: featureId,
      geometry: feature.geometry,
      properties: {
        ...props,
        __atlasLayerId: stamp.layerId,
        __atlasFeatureId: featureId,
        ...(stamp.snapshotId ? { __atlasSnapshotId: stamp.snapshotId } : {}),
        ...(stamp.snapshotVersion !== undefined
          ? { __atlasSnapshotVersion: stamp.snapshotVersion } : {}),
        __atlasLabel: typeof props.name === "string" ? props.name
          : typeof props.label === "string" ? props.label : "",
      },
    });
  });
  return {
    collection: { type: "FeatureCollection", features: out },
    skippedNoGeometry,
  };
}

function clusterCenterLngLat(center: unknown): LngLat | null {
  if (Array.isArray(center) && center.length >= 2 &&
      typeof center[0] === "number" && typeof center[1] === "number") {
    return [center[0], center[1]];
  }
  if (center && typeof center === "object") {
    const c = center as Record<string, unknown>;
    const lng = typeof c.lng === "number" ? c.lng
      : typeof c.lon === "number" ? c.lon
      : typeof c.longitude === "number" ? c.longitude : undefined;
    const lat = typeof c.lat === "number" ? c.lat
      : typeof c.latitude === "number" ? c.latitude : undefined;
    if (lng !== undefined && lat !== undefined) return [lng, lat];
  }
  return null;
}

/**
 * 后端聚合结果 -> GeoJSON 点集（圆半径按 count 表达式缩放）。
 * center 无法解析的聚类明示跳过计数，不造坐标。
 */
export function aggregateToGeoJSON(
  result: AggregateResult,
  layerId: string,
): { collection: AtlasFeatureCollection; skipped: number } {
  const features: AtlasFeature[] = [];
  let skipped = 0;
  (result.clusters ?? []).forEach((cluster, index) => {
    const center = clusterCenterLngLat(cluster.center);
    if (!center) {
      skipped += 1;
      return;
    }
    const clusterId = cluster.id ?? index + 1;
    features.push({
      type: "Feature",
      id: `aggregate-${String(clusterId)}`,
      geometry: { type: "Point", coordinates: [center[0], center[1]] },
      properties: {
        __atlasAggregate: true,
        __atlasLayerId: layerId,
        __atlasFeatureId: `aggregate-${String(clusterId)}`,
        __atlasLabel: `聚合 ${cluster.count} 个要素`,
        clusterId,
        count: cluster.count,
        ...(cluster.bbox ? { bbox: cluster.bbox } : {}),
      },
    });
  });
  return {
    collection: { type: "FeatureCollection", features },
    skipped,
  };
}
