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
    // download:true 会走系统文件选择器；改 false 后由适配层统一
    // 触发浏览器下载（各浏览器行为一致、可验证），并透传事件
    download: false,
    onExport: (result: { blob: Blob; fileName: string; format: string }) => {
      const url = URL.createObjectURL(result.blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = result.fileName;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      ctx.emit("export:done", {
        fileName: result.fileName, format: result.format,
        size: result.blob.size,
      });
    },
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
