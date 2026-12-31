/**
 * 事件 hook 桥接：事件名与载荷全部复用 @atlasforge/core 的 AtlasEventMap /
 * EventBus（web 与移动同名同义，设计第 10/13 章），本模块只做 RN 绑定
 * 原生事件载荷 -> core 载荷的防御式归一，不新造事件名。
 */
import {
  EventBus, isLngLat,
  type FeatureClickPayload, type LngLat, type MapErrorPayload,
  type SelectedFeature,
} from "@atlasforge/core";
import { isRecord } from "./types.js";

export { EventBus };
export type {
  AtlasEventMap, AtlasEventType, EventHandler, EventMiddleware,
  FeatureClickPayload, MapErrorPayload, SelectedFeature,
} from "@atlasforge/core";

/** 从 RN 原生事件的多种形态里提取 lngLat；提取不到返回 null（不造坐标）。 */
export function extractLngLat(nativeEvent: unknown): LngLat | null {
  if (!isRecord(nativeEvent)) return null;
  const candidates: unknown[] = [
    nativeEvent.lngLat,
    nativeEvent.coordinate,
    nativeEvent.coordinates,
    isRecord(nativeEvent.geometry) ? nativeEvent.geometry.coordinates : undefined,
  ];
  for (const c of candidates) {
    if (isLngLat(c)) return [c[0], c[1]];
    if (isRecord(c)) {
      const lng = typeof c.longitude === "number" ? c.longitude
        : typeof c.lng === "number" ? c.lng
        : typeof c.lon === "number" ? c.lon : undefined;
      const lat = typeof c.latitude === "number" ? c.latitude
        : typeof c.lat === "number" ? c.lat : undefined;
      if (lng !== undefined && lat !== undefined &&
          isLngLat([lng, lat])) {
        return [lng, lat];
      }
    }
  }
  return null;
}

/** 原生命中要素 -> SelectedFeature（读 __atlas* 来源标记，与 web 同约定）。 */
export function nativeFeatureToSelected(raw: unknown): SelectedFeature | null {
  if (!isRecord(raw)) return null;
  const props = isRecord(raw.properties) ? raw.properties : {};
  const id = typeof props.__atlasFeatureId === "string" ? props.__atlasFeatureId
    : typeof props.__atlasId === "string" ? props.__atlasId
    : raw.id !== undefined && raw.id !== null ? String(raw.id)
    : typeof props.id === "string" || typeof props.id === "number"
      ? String(props.id) : null;
  if (id === null) return null;
  const geom = isRecord(raw.geometry) ? raw.geometry : undefined;
  const lngLat = geom && isLngLat(geom.coordinates)
    ? [geom.coordinates[0], geom.coordinates[1]] as LngLat : undefined;
  return {
    id,
    type: typeof props.__atlasType === "string" ? props.__atlasType
      : typeof geom?.type === "string" ? geom.type : "feature",
    label: typeof props.__atlasLabel === "string" && props.__atlasLabel
      ? props.__atlasLabel
      : typeof props.name === "string" ? props.name : undefined,
    layerId: typeof props.__atlasLayerId === "string" ? props.__atlasLayerId : undefined,
    ...(typeof props.__atlasSnapshotVersion === "number" ||
        typeof props.__atlasSnapshotVersion === "string"
      ? { snapshotVersion: props.__atlasSnapshotVersion } : {}),
    ...(typeof props.__atlasSnapshotId === "string"
      ? { snapshotId: props.__atlasSnapshotId } : {}),
    geometryType: typeof geom?.type === "string" ? geom.type : undefined,
    ...(lngLat ? { lngLat } : {}),
    properties: { ...props },
  };
}

/**
 * RN Map/GeoJSONSource onPress 事件 -> core feature:click 载荷。
 * 兼容 {nativeEvent:{lngLat,features}} 与直接载荷两种形态；
 * 坐标提取失败返回 null，调用方应发 map:error 明示，不假装命中。
 */
export function pressEventToFeatureClick(event: unknown): FeatureClickPayload | null {
  const native = isRecord(event) && isRecord(event.nativeEvent)
    ? event.nativeEvent : event;
  const lngLat = extractLngLat(native);
  if (!lngLat) return null;
  const rawFeatures = isRecord(native) && Array.isArray(native.features)
    ? native.features : [];
  const features = rawFeatures
    .map(nativeFeatureToSelected)
    .filter((f): f is SelectedFeature => f !== null);
  return { lngLat, features };
}

/** 样式/瓦片加载失败 -> core map:error 载荷（降级必须明示）。 */
export function mapErrorPayload(
  kind: MapErrorPayload["kind"],
  message: string,
  options: { degraded?: boolean; sourceId?: string } = {},
): MapErrorPayload {
  return {
    kind, message,
    degraded: options.degraded ?? false,
    ...(options.sourceId ? { sourceId: options.sourceId } : {}),
  };
}

/** 移动端事件总线工厂（与 web 同一 EventBus 实现，中间件/拦截语义一致）。 */
export function createMobileEventBus(
  options: ConstructorParameters<typeof EventBus>[0] = {},
): EventBus {
  return new EventBus(options);
}
