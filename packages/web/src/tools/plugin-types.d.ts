/** 无类型第三方插件的最小声明（适配层内部使用，不外泄调用方）。 */
declare module "*.css";

declare module "@maplibre/maplibre-gl-compare" {
  import type { Map as MapLibreMap } from "maplibre-gl";
  class Compare {
    constructor(
      a: MapLibreMap, b: MapLibreMap,
      container: string | HTMLElement,
      options?: { orientation?: "vertical" | "horizontal"; mousemove?: boolean },
    );
    setSlider(x: number): void;
    on(type: "slideend", fn: (e: { currentPosition: number }) => void): this;
    remove(): void;
    currentPosition?: number;
  }
  export default Compare;
}
