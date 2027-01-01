/** 3 地图导出：@watergis/maplibre-gl-export（MIT）适配层，懒加载重依赖。 */
import { Format, MaplibreExportControl, Size } from "@watergis/maplibre-gl-export";
import "@watergis/maplibre-gl-export/dist/maplibre-gl-export.css";
import type { ToolContext, ToolHandle } from "../registry.js";

export default function createExportTool(ctx: ToolContext): ToolHandle {
  const control = new MaplibreExportControl({
    PageSize: Size.A4,
    PageOrientation: "Landscape",
    Format: Format.PNG,
    DPI: 96,
    Local: "zhHans",
    Filename: String(ctx.options.filename ?? "atlasforge-map"),
    download: true,
    useSaveFilePicker: false,
    onExport: (result: unknown) => ctx.emit("export:done", result),
    AllowedSizes: ["A4", "A3", "B4", "B3"] as never,
  } as unknown as ConstructorParameters<typeof MaplibreExportControl>[0]);
  ctx.map.addControl(control, "top-left");
  return {
    dispose: () => {
      try { ctx.map.removeControl(control); } catch { /* 已移除 */ }
    },
    api: {
      openDialog: () => control.openDialog(),
    } as ToolHandle["api"],
  };
}
