/**
 * @atlasforge/mobile/react-native — RN 组件层入口。
 * 纯逻辑 API 从 "@atlasforge/mobile" 导入；本入口只含组件，
 * 避免 Node/桌面环境误拉 react-native 原生依赖。
 */
export { AtlasMapView, default } from "./AtlasMapView.js";
export type { AtlasMapViewProps, AtlasMarker } from "./AtlasMapView.js";
