export * from "./atlas-map.js";
export * from "./geojson.js";
export * from "./style-url.js";
// 业务只依赖 core 的类型与事件（设计第 10 章），此处转发便于单包接入
export type {
  AggregateResult, AtlasEventMap, AtlasEventType, AtlasFeature,
  BoxSelectPayload, FeatureClickPayload, Geofence, IsochroneResult,
  Layer, LayerStyle, MapErrorPayload, Resource, ResourceCategory,
  ResourceCategoryTemplate, RoadNetwork, RouteResult, Scene, SceneObject,
  SelectedFeature, ServerEvent, SnapshotMeta, TopologyGeometryResult,
  TopologyNearestResult, TopologyPredicateResult, Track, TrackGap,
  TrackPosition,
} from "@atlasforge/core";
export { AtlasClient, EventBus, NotImplementedError } from "@atlasforge/core";
export * from "./layer.js";
export * from "./phase2.js";
