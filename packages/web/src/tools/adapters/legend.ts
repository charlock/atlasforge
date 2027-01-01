/** 5 style 图例：@watergis/maplibre-gl-legend（MIT，MapLibre v6）适配层。 */
import { MaplibreLegendControl } from "@watergis/maplibre-gl-legend";
import "@watergis/maplibre-gl-legend/dist/maplibre-gl-legend.css";
import type { ToolContext, ToolHandle } from "../registry.js";

export default function createLegendTool(ctx: ToolContext): ToolHandle {
  const targets = (ctx.options.targets as Record<string, string> | undefined) ?? {};
  const control = new MaplibreLegendControl(targets, {
    showDefault: true,
    showCheckbox: true,
    reverseOrder: true,
    onlyRendered: false,
    title: String(ctx.options.title ?? "图例"),
    onlyRenderedLabel: "仅已渲染",
  });
  const visibility = new Map<string, unknown>();
  for (const layer of ctx.map.getStyle().layers) {
    visibility.set(layer.id, ctx.map.getLayoutProperty(layer.id, "visibility"));
  }
  ctx.map.addControl(control, "bottom-right");
  return {
    dispose: () => {
      try { ctx.map.removeControl(control); } catch { /* 已移除 */ }
      for (const [id, value] of visibility) {
        if (ctx.map.getLayer(id)) {
          ctx.map.setLayoutProperty(id, "visibility",
            (value as "visible" | "none" | undefined) ?? "visible");
        }
      }
    },
    api: { redraw: () => control.redraw() } as ToolHandle["api"],
  };
}
