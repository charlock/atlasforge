/**
 * B2 点击查高程：自研等价实现。
 * 第三方 @watergis/maplibre-gl-elevation（MIT）npm 版停在 2022、
 * 按 Mapbox terrain-rgb 解码，与同源 DEM 的 terrarium 编码不匹配
 * 会给出错误高程，故剔除；本实现直读同源 terrarium DEM 瓦片
 * 像素解码，无瓦片/越界明示无数据，绝不造数。
 */
import type { ToolContext, ToolHandle } from "../registry.js";

export function terrariumElevation(r: number, g: number, b: number): number {
  return r * 256 + g + b / 256 - 32768;
}

export function lngLatToTilePixel(
  lng: number, lat: number, zoom: number, tileSize = 256,
): { x: number; y: number; px: number; py: number } {
  const n = 2 ** zoom;
  const xFloat = ((lng + 180) / 360) * n;
  const latRad = (lat * Math.PI) / 180;
  const yFloat = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) /
    Math.PI) / 2) * n;
  const x = Math.floor(xFloat);
  const y = Math.floor(yFloat);
  return {
    x, y,
    px: Math.min(tileSize - 1, Math.floor((xFloat - x) * tileSize)),
    py: Math.min(tileSize - 1, Math.floor((yFloat - y) * tileSize)),
  };
}

export default function createElevationTool(ctx: ToolContext): ToolHandle {
  const tileUrl = String(ctx.options.tileUrl ??
    "/textures/huangshan-dem/{z}/{x}/{y}.png");
  const zoom = Number(ctx.options.zoom ?? 13);
  const bbox = ctx.options.bbox as
    [number, number, number, number] | undefined;
  const panel = document.createElement("div");
  panel.dataset.atlasTool = "elevation";
  panel.className = "maplibregl-ctrl maplibregl-ctrl-group";
  panel.style.cssText =
    "padding:8px 10px;background:#fff;border-radius:6px;font-size:12px;" +
    "min-width:190px";
  panel.textContent = "高程查询：点击地图任意位置";
  const control = {
    onAdd: () => panel,
    onRemove: () => panel.remove(),
    getDefaultPosition: () => "top-left" as const,
  };
  ctx.map.addControl(control, "top-left");
  const onClick = (event: { lngLat: { lng: number; lat: number } }) => {
    void (async () => {
      const { lng, lat } = event.lngLat;
      if (bbox && (lng < bbox[0] || lat < bbox[1] ||
          lng > bbox[2] || lat > bbox[3])) {
        panel.textContent =
          `该位置无 DEM 数据（${lng.toFixed(5)}, ${lat.toFixed(5)}），不估算`;
        ctx.emit("elevation:nodata", { lng, lat, reason: "outside-bbox" });
        return;
      }
      const { x, y, px, py } = lngLatToTilePixel(lng, lat, zoom);
      const url = tileUrl.replace("{z}", String(zoom))
        .replace("{x}", String(x)).replace("{y}", String(y));
      try {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const bitmap = await createImageBitmap(await response.blob());
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width; canvas.height = bitmap.height;
        const context = canvas.getContext("2d")!;
        context.drawImage(bitmap, 0, 0);
        const scaleX = bitmap.width / 256;
        const [r, g, b, a] = context.getImageData(
          Math.floor(px * scaleX), Math.floor(py * scaleX), 1, 1).data;
        if (a === 0) throw new Error("透明像素");
        const elevation = terrariumElevation(r, g, b);
        panel.textContent =
          `高程 ${elevation.toFixed(1)} m（${lng.toFixed(5)}, ${lat.toFixed(5)}）`;
        ctx.emit("elevation:result", { lng, lat, elevation, zoom });
      } catch (error) {
        panel.textContent =
          `该位置无 DEM 数据（${lng.toFixed(5)}, ${lat.toFixed(5)}），不估算`;
        ctx.emit("elevation:nodata", {
          lng, lat, reason: error instanceof Error ? error.message : String(error),
        });
      }
    })();
  };
  ctx.map.on("click", onClick);
  return {
    dispose: () => {
      ctx.map.off("click", onClick);
      try { ctx.map.removeControl(control); } catch { /* 已移除 */ }
      panel.remove();
    },
  };
}
