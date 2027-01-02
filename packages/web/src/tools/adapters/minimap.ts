/**
 * 6 鹰眼小地图：自研等价实现。
 * 第三方 maplibregl-minimap 剔除：默认境外 OSM 瓦片、内嵌
 * maplibre-gl@^2.4 旧渲染器、仓库缺 LICENSE、停更（见 PLUGINS.md）。
 * 本实现第二地图复用宿主同源 style/Worker，零境外请求。
 */
import type { ToolContext, ToolHandle } from "../registry.js";
import { hydrateIconButtons } from "../../ux.js";

const RECT_SOURCE = "atlas-minimap-viewport";
const RECT_LAYER = "atlas-minimap-viewport-line";

export default function createMinimapTool(ctx: ToolContext): ToolHandle {
  const zoomOffset = Number(ctx.options.zoomOffset ?? 5);
  const wrap = document.createElement("div");
  wrap.dataset.atlasTool = "minimap";
  wrap.style.cssText =
    "position:absolute;right:10px;bottom:28px;z-index:5;width:170px;" +
    "height:130px;border:2px solid #fff;border-radius:8px;overflow:hidden;" +
    "box-shadow:0 2px 10px rgba(0,0,0,.35);background:#e8edf2";
  const el = document.createElement("div");
  el.style.cssText = "position:absolute;inset:0";
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.dataset.uxTip = "折叠/展开鹰眼小地图";
  toggle.title = "折叠/展开鹰眼小地图";
  toggle.setAttribute("aria-label", "折叠/展开鹰眼小地图");
  toggle.style.cssText =
    "position:absolute;right:4px;top:4px;z-index:2;" +
    "border:1px solid #d1d5db;border-radius:8px;" +
    "background:rgba(255,255,255,.92);cursor:pointer";
  wrap.append(el, toggle);
  hydrateIconButtons(wrap);
  ctx.container.appendChild(wrap);
  const mini = ctx.createMap(el, { interactive: false, zoomOffset });
  let collapsed = false;
  toggle.addEventListener("click", () => {
    collapsed = !collapsed;
    el.style.display = collapsed ? "none" : "";
    wrap.style.height = collapsed ? "30px" : "130px";
    if (!collapsed) mini.resize();
    ctx.emit("minimap:toggle", { collapsed });
  });
  const sync = () => {
    const center = ctx.map.getCenter();
    mini.jumpTo({
      center,
      zoom: Math.max(0, ctx.map.getZoom() - zoomOffset),
      bearing: ctx.map.getBearing(),
    });
    const bounds = ctx.map.getBounds();
    const rect = {
      type: "Feature" as const,
      properties: {},
      geometry: {
        type: "Polygon" as const,
        coordinates: [[
          [bounds.getWest(), bounds.getSouth()],
          [bounds.getEast(), bounds.getSouth()],
          [bounds.getEast(), bounds.getNorth()],
          [bounds.getWest(), bounds.getNorth()],
          [bounds.getWest(), bounds.getSouth()],
        ]],
      },
    };
    const source = mini.getSource(RECT_SOURCE) as
      { setData: (d: unknown) => void } | undefined;
    if (source) source.setData(rect);
    else if (mini.isStyleLoaded()) {
      mini.addSource(RECT_SOURCE, { type: "geojson", data: rect });
      mini.addLayer({
        id: RECT_LAYER, type: "line", source: RECT_SOURCE,
        paint: { "line-color": "#dc2626", "line-width": 2 },
      });
    }
  };
  mini.on("load", sync);
  ctx.map.on("move", sync);
  return {
    dispose: () => {
      ctx.map.off("move", sync);
      mini.remove();
      wrap.remove();
    },
    api: {
      isCollapsed: () => collapsed,
    } as ToolHandle["api"],
  };
}
