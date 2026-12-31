/**
 * @atlasforge/mobile — AtlasForge 移动 SDK 核心（纯逻辑层）。
 * 暂定线 React Native（D3 真机三项未验证、门禁未闭环，见 docs/MOBILE-D3.md）；
 * 本入口零 RN 依赖，可在 Node 单测；RN 组件层见 "@atlasforge/mobile/react-native"。
 * 事件/Scene/客户端类型全部复用 @atlasforge/core，与 web 同名同义。
 */
export * from "./types.js";
export * from "./pmtiles.js";
export * from "./offline-pack.js";
export * from "./style.js";
export * from "./annotations.js";
export * from "./query.js";
export * from "./track.js";
export * from "./events.js";
export * from "./controller.js";

// 与 packages/web 同口径透传 core 常用入口，业务方单 import 即可
export {
  AtlasClient, EventBus, NotImplementedError, SceneValidationError,
  validateScene, assertScene,
} from "@atlasforge/core";
export type {
  AtlasEventMap, AtlasEventType, BBox, Camera, LngLat, Scene, SceneObject,
  SelectedFeature, TrackGap, TrackPosition,
} from "@atlasforge/core";
