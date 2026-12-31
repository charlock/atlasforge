/**
 * 第 2 期渲染纯函数（无 MapLibre 依赖，可单测）：
 * 拓扑结果 / 围栏 / 轨迹 / 富资源 -> GeoJSON。
 * 口径：轨迹只连真实采样点，gap 分段断开不插值；
 * 资源/围栏/拓扑要素打来源戳，点选可回溯 id 与类别。
 */
import {
  resourcePositionLngLat, splitTrackSegments,
  type AtlasFeature, type AtlasFeatureCollection, type Geofence,
  type GeoJSONGeometry, type Resource, type ResourceCategory,
  type TrackGap, type TrackPosition,
} from "@atlasforge/core";

export const TOPOLOGY_SOURCE_ID = "atlas-p2-topology";
export const GEOFENCE_SOURCE_ID = "atlas-p2-geofence";
export const TRACK_SOURCE_ID = "atlas-p2-track";
export const RESOURCE_SOURCE_ID = "atlas-p2-resource";

export function overlayLayerIds(sourceId: string): {
  fill: string; line: string; circle: string;
} {
  return {
    fill: `${sourceId}-fill`,
    line: `${sourceId}-line`,
    circle: `${sourceId}-circle`,
  };
}

/** 类别配色：已知类别固定色，未知类别按 id 哈希取色（稳定不随机）。 */
const CATEGORY_COLORS: Record<string, string> = {
  hotel: "#2563eb",
  scenic: "#059669",
  restaurant: "#d97706",
  parking: "#7c3aed",
};
const FALLBACK_PALETTE = [
  "#dc2626", "#0891b2", "#65a30d", "#db2777",
  "#4f46e5", "#b45309", "#0f766e", "#9333ea",
];

export function categoryColor(categoryId: string): string {
  const known = CATEGORY_COLORS[categoryId];
  if (known) return known;
  let hash = 0;
  for (let i = 0; i < categoryId.length; i++) {
    hash = (hash * 31 + categoryId.charCodeAt(i)) >>> 0;
  }
  return FALLBACK_PALETTE[hash % FALLBACK_PALETTE.length];
}

/** 类别图标文本：短 icon（emoji/单字）直接用，否则取类别名首字。 */
export function categoryIconText(
  category: Pick<ResourceCategory, "name" | "icon"> | undefined,
  categoryId: string,
): string {
  const icon = category?.icon?.trim();
  if (icon && [...icon].length <= 2) return icon;
  const name = category?.name?.trim();
  if (name) return [...name][0];
  return [...categoryId][0]?.toUpperCase() ?? "?";
}

function emptyCollection(): AtlasFeatureCollection {
  return { type: "FeatureCollection", features: [] };
}

/**
 * 拓扑结果（几何/要素/要素集）-> 可渲染 FC。
 * boolean 结果不渲染（返回空集，结论由业务明示文字）。
 */
export function topologyResultToGeoJSON(
  operation: string,
  result: unknown,
  extraProps: Record<string, unknown> = {},
): AtlasFeatureCollection {
  if (!result || typeof result !== "object") return emptyCollection();
  const rec = result as Record<string, unknown>;
  if (rec.type === "FeatureCollection" && Array.isArray(rec.features)) {
    return {
      type: "FeatureCollection",
      features: (rec.features as AtlasFeature[])
        .filter((f) => f && f.geometry)
        .map((f, i) => stampTopology(f, operation, i, extraProps)),
    };
  }
  if (rec.type === "Feature") {
    const feature = result as AtlasFeature;
    if (!feature.geometry) return emptyCollection();
    return {
      type: "FeatureCollection",
      features: [stampTopology(feature, operation, 0, extraProps)],
    };
  }
  if (typeof rec.type === "string" &&
      ("coordinates" in rec || "geometries" in rec)) {
    return {
      type: "FeatureCollection",
      features: [stampTopology({
        type: "Feature",
        geometry: result as GeoJSONGeometry,
        properties: {},
      }, operation, 0, extraProps)],
    };
  }
  return emptyCollection();
}

function stampTopology(
  feature: AtlasFeature, operation: string, index: number,
  extraProps: Record<string, unknown>,
): AtlasFeature {
  const color = operation === "route" ? "#dc2626"
    : operation === "isochrone" ? "#0891b2"
    : operation === "buffer" ? "#2563eb"
    : operation === "nearest" ? "#d97706"
    : "#7c3aed";
  return {
    type: "Feature",
    id: feature.id ?? `${operation}-${index}`,
    geometry: feature.geometry,
    properties: {
      ...(feature.properties ?? {}),
      ...extraProps,
      __atlasKind: "topology",
      __atlasOperation: operation,
      __atlasColor: color,
      __atlasLabel: typeof feature.properties?.name === "string"
        ? feature.properties.name : operation,
    },
  };
}

export function geofencesToGeoJSON(
  geofences: readonly Geofence[],
): AtlasFeatureCollection {
  return {
    type: "FeatureCollection",
    features: geofences
      .filter((g) => g && g.geometry)
      .map((g) => ({
        type: "Feature" as const,
        id: g.id,
        geometry: g.geometry,
        properties: {
          name: g.name,
          hysteresisMeters: g.hysteresisMeters,
          minDwellSeconds: g.minDwellSeconds,
          enabled: g.enabled !== false,
          __atlasKind: "geofence",
          __atlasGeofenceId: g.id,
          __atlasColor: g.enabled === false ? "#9ca3af" : "#059669",
          __atlasLabel: g.name,
        },
      })),
  };
}

export interface TrackGeoJSONResult {
  collection: AtlasFeatureCollection;
  segmentCount: number;
  pointCount: number;
}

/**
 * 轨迹 -> 采样点 + 分段线。段内连真实采样，gap 处断开；
 * 单点段只出点不出线（不造线）。
 */
export function trackToGeoJSON(
  trackId: string,
  points: readonly TrackPosition[],
  options: { gaps?: readonly TrackGap[]; gapSeconds?: number } = {},
): TrackGeoJSONResult {
  const segments = splitTrackSegments(points, options);
  const features: AtlasFeature[] = [];
  let pointCount = 0;
  segments.forEach((segment, segIndex) => {
    if (segment.length >= 2) {
      features.push({
        type: "Feature",
        id: `${trackId}-seg-${segIndex}`,
        geometry: {
          type: "LineString",
          coordinates: segment.map((p) => [p.lngLat[0], p.lngLat[1]]),
        },
        properties: {
          __atlasKind: "track",
          __atlasTrackId: trackId,
          __atlasColor: "#dc2626",
          __atlasLabel: `轨迹段 ${segIndex + 1}`,
        },
      });
    }
    segment.forEach((point, i) => {
      pointCount++;
      features.push({
        type: "Feature",
        id: `${trackId}-pt-${segIndex}-${i}`,
        geometry: {
          type: "Point",
          coordinates: [point.lngLat[0], point.lngLat[1]],
        },
        properties: {
          at: point.at,
          accuracyMeters: point.accuracyMeters,
          source: point.source,
          __atlasKind: "track-point",
          __atlasTrackId: trackId,
          __atlasColor: "#dc2626",
          __atlasLabel: point.at,
        },
      });
    });
  });
  return {
    collection: { type: "FeatureCollection", features },
    segmentCount: segments.length,
    pointCount,
  };
}

export interface ResourcesGeoJSONResult {
  collection: AtlasFeatureCollection;
  /** 位置无法解析而明示跳过的资源 id，不造点。 */
  skippedIds: string[];
}

export function resourcesToGeoJSON(
  resources: readonly Resource[],
  categories: ReadonlyMap<string, ResourceCategory> = new Map(),
): ResourcesGeoJSONResult {
  const features: AtlasFeature[] = [];
  const skippedIds: string[] = [];
  for (const resource of resources) {
    const lngLat = resourcePositionLngLat(resource.position);
    if (!lngLat) {
      skippedIds.push(resource.id);
      continue;
    }
    const category = categories.get(resource.categoryId);
    features.push({
      type: "Feature",
      id: resource.id,
      geometry: { type: "Point", coordinates: [lngLat[0], lngLat[1]] },
      properties: {
        ...(resource.properties ?? {}),
        name: resource.name,
        categoryId: resource.categoryId,
        __atlasKind: "resource",
        __atlasResourceId: resource.id,
        __atlasCategoryId: resource.categoryId,
        __atlasColor: categoryColor(resource.categoryId),
        __atlasIcon: categoryIconText(category, resource.categoryId),
        __atlasLabel: resource.name,
      },
    });
  }
  return {
    collection: { type: "FeatureCollection", features },
    skippedIds,
  };
}

/** 本地筛选（类别/关键词/属性），与后端 listResources 口径一致。 */
export function filterResourcesLocal(
  resources: readonly Resource[],
  filter: {
    categoryId?: string;
    q?: string;
    props?: Record<string, string | number | boolean>;
  } = {},
): Resource[] {
  const q = filter.q?.trim().toLowerCase();
  return resources.filter((resource) => {
    if (filter.categoryId && resource.categoryId !== filter.categoryId) {
      return false;
    }
    if (q) {
      const haystack = [
        resource.name,
        ...Object.values(resource.properties ?? {})
          .filter((v) => typeof v === "string"),
      ].join(" ").toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    for (const [field, value] of Object.entries(filter.props ?? {})) {
      if (String(resource.properties?.[field] ?? "") !== String(value)) {
        return false;
      }
    }
    return true;
  });
}
