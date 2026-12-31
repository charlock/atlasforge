/** Scene 对象 -> GeoJSON 转换（纯函数，可单测；marker/model 走 HTML 标记不进 GeoJSON）。 */
import type { SceneObject } from "@atlasforge/core";

export const SCENE_SOURCE_ID = "atlas-scene-objects";
export const SCENE_LAYER_IDS = [
  "atlas-area-fill",
  "atlas-area-line",
  "atlas-path-line",
] as const;

export interface SceneFeature {
  type: "Feature";
  geometry:
    | { type: "LineString"; coordinates: number[][] }
    | { type: "Polygon"; coordinates: number[][][] };
  properties: Record<string, unknown>;
}

export interface SceneFeatureCollection {
  type: "FeatureCollection";
  features: SceneFeature[];
}

function closeRing(ring: readonly (readonly number[])[]): number[][] {
  const pts = ring.map((p) => [p[0], p[1]]);
  if (pts.length > 0) {
    const first = pts[0], last = pts[pts.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) pts.push([...first]);
  }
  return pts;
}

/** path/area 转 GeoJSON 要素；样式经 properties 透传给图层表达式。 */
export function sceneObjectsToGeoJSON(
  objects: readonly SceneObject[],
): SceneFeatureCollection {
  const features: SceneFeature[] = [];
  for (const obj of objects) {
    if (obj.type !== "path" && obj.type !== "area") continue;
    const properties: Record<string, unknown> = {
      ...(obj.properties ?? {}),
      __atlasId: obj.id,
      __atlasType: obj.type,
      __atlasLabel: obj.label ?? "",
      __atlasColor: obj.style?.color ?? (obj.type === "path" ? "#d97706" : "#2563eb"),
      __atlasFillColor: obj.style?.fillColor ?? obj.style?.color ?? "#2563eb",
      __atlasFillOpacity: obj.style?.fillOpacity ?? 0.25,
      __atlasOpacity: obj.style?.opacity ?? 1,
      __atlasWidth: obj.style?.width ?? (obj.type === "path" ? 3 : 2),
    };
    if (obj.type === "path") {
      features.push({
        type: "Feature",
        geometry: {
          type: "LineString",
          coordinates: obj.coordinates.map((p) => [p[0], p[1]]),
        },
        properties,
      });
    } else {
      features.push({
        type: "Feature",
        geometry: {
          type: "Polygon",
          coordinates: obj.coordinates.map(closeRing),
        },
        properties,
      });
    }
  }
  return { type: "FeatureCollection", features };
}
