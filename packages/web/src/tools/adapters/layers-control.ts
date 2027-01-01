/**
 * 4 图层显隐/透明度控制：自研等价实现。
 * 第三方 @mvt-proj/maplibre-gl-layers-control（BSD-3）peer 仅
 * MapLibre ^5.7，与现网 v6 安装冲突且官方未声明 v6 支持，故剔除
 * 第三方包、按同一插拔契约自研（见 docs/PLUGINS.md）。
 */
import type { ToolContext, ToolHandle } from "../registry.js";

export interface LayerControlEntry {
  id: string;
  label: string;
}

const OPACITY_PROPS: Record<string, string[]> = {
  fill: ["fill-opacity"],
  line: ["line-opacity"],
  circle: ["circle-opacity"],
  raster: ["raster-opacity"],
  symbol: ["icon-opacity", "text-opacity"],
  "fill-extrusion": ["fill-extrusion-opacity"],
  heatmap: ["heatmap-opacity"],
  background: ["background-opacity"],
};

export default function createLayersControlTool(ctx: ToolContext): ToolHandle {
  const entries = (ctx.options.layers as LayerControlEntry[] | undefined) ??
    ctx.map.getStyle().layers
      .filter((l) => l.type !== "background")
      .map((l) => ({ id: l.id, label: l.id }));
  const originals = new Map<string, {
    visibility: unknown; opacity: Map<string, unknown>;
  }>();
  const root = document.createElement("div");
  root.dataset.atlasTool = "layers-control";
  root.className = "maplibregl-ctrl maplibregl-ctrl-group";
  root.style.cssText =
    "padding:8px 10px;background:#fff;border-radius:6px;max-height:46vh;" +
    "overflow:auto;font-size:12px;min-width:190px";
  const title = document.createElement("div");
  title.textContent = String(ctx.options.title ?? "图层控制");
  title.style.cssText = "font-weight:600;margin-bottom:6px";
  root.appendChild(title);
  if (entries.length === 0) {
    const empty = document.createElement("div");
    empty.textContent = "暂无可控制图层";
    root.appendChild(empty);
  }
  for (const entry of entries) {
    const layer = ctx.map.getLayer(entry.id);
    const row = document.createElement("div");
    row.style.cssText = "display:flex;align-items:center;gap:6px;margin:4px 0";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.dataset.layerId = entry.id;
    checkbox.checked = layer
      ? ctx.map.getLayoutProperty(entry.id, "visibility") !== "none"
      : false;
    checkbox.disabled = !layer;
    checkbox.title = layer ? `显/隐 ${entry.label}` : "图层不存在";
    const label = document.createElement("label");
    label.textContent = entry.label;
    label.style.cssText = "flex:1;white-space:nowrap;overflow:hidden";
    const range = document.createElement("input");
    range.type = "range";
    range.min = "0"; range.max = "100"; range.value = "100";
    range.style.width = "70px";
    range.disabled = !layer;
    range.title = `${entry.label} 透明度`;
    range.dataset.layerOpacity = entry.id;
    if (layer) {
      const props = OPACITY_PROPS[layer.type] ?? [];
      const opacity = new Map<string, unknown>();
      for (const prop of props) {
        opacity.set(prop, ctx.map.getPaintProperty(entry.id, prop as never));
      }
      originals.set(entry.id, {
        visibility: ctx.map.getLayoutProperty(entry.id, "visibility"),
        opacity,
      });
      checkbox.addEventListener("change", () => {
        ctx.map.setLayoutProperty(
          entry.id, "visibility", checkbox.checked ? "visible" : "none");
        ctx.emit("layer:visibility", {
          layerId: entry.id, visible: checkbox.checked,
        });
      });
      range.addEventListener("input", () => {
        const value = Number(range.value) / 100;
        for (const prop of props) {
          (ctx.map.setPaintProperty as (l: string, p: string, v: unknown) => void)(entry.id, prop, value);
        }
        ctx.emit("layer:opacity", { layerId: entry.id, opacity: value });
      });
    }
    row.append(checkbox, label, range);
    root.appendChild(row);
  }
  const control = {
    onAdd: () => root,
    onRemove: () => root.remove(),
    getDefaultPosition: () => "top-left" as const,
  };
  ctx.map.addControl(control, "top-left");
  return {
    dispose: () => {
      // 恢复启用前的显隐/透明度，停用无残留
      for (const [id, orig] of originals) {
        if (!ctx.map.getLayer(id)) continue;
        ctx.map.setLayoutProperty(id, "visibility", (orig.visibility as "visible" | "none" | undefined) ?? "visible");
        for (const [prop, value] of orig.opacity) {
          (ctx.map.setPaintProperty as (l: string, p: string, v: unknown) => void)(id, prop, value ?? 1);
        }
      }
      try { ctx.map.removeControl(control); } catch { /* 已移除 */ }
      root.remove();
    },
  };
}
