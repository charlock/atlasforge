/** 2 距离/面积测量：maplibre-gl-measures（MIT）适配层。 */
import MeasuresControl from "maplibre-gl-measures";
import type { ToolContext, ToolHandle } from "../registry.js";

export default function createMeasuresTool(ctx: ToolContext): ToolHandle {
  const control = new MeasuresControl({
    units: "metric",
    lang: {
      areaMeasurementButtonTitle: "面积测量",
      lengthMeasurementButtonTitle: "距离测量",
      clearMeasurementsButtonTitle: "清除测量",
    },
    // 标注字体必须用同源 glyphs 已有字体栈，默认 Klokantech 会 404
    style: { text: { font: "Noto Sans Bold" } },
    onCreate: (features: unknown) => ctx.emit("measure:create", features),
    onRender: (features: unknown) => ctx.emit("measure:render", features),
  } as ConstructorParameters<typeof MeasuresControl>[0]);
  ctx.map.addControl(control, "top-left");
  return {
    dispose: () => {
      try { ctx.map.removeControl(control); } catch { /* 已移除 */ }
    },
  };
}
