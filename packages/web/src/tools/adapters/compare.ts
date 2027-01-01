/** 1 双图滑动对比：@maplibre/maplibre-gl-compare（ISC）适配层。 */
import Compare from "@maplibre/maplibre-gl-compare";
import "@maplibre/maplibre-gl-compare/dist/maplibre-gl-compare.css";
import type { ToolContext, ToolHandle } from "../registry.js";

export default function createCompareTool(ctx: ToolContext): ToolHandle {
  const overlay = document.createElement("div");
  overlay.dataset.atlasTool = "compare";
  overlay.style.cssText =
    "position:absolute;inset:0;z-index:5;pointer-events:none";
  const secondEl = document.createElement("div");
  secondEl.style.cssText = "position:absolute;inset:0;pointer-events:auto";
  overlay.appendChild(secondEl);
  ctx.container.appendChild(overlay);
  const style = (ctx.options.compareStyle as string | object | undefined) ??
    ctx.style;
  const second = ctx.createMap(secondEl, { style });
  // 对比标签（中文，明示左右口径）
  const label = (text: string, side: "left" | "right") => {
    const el = document.createElement("div");
    el.textContent = text;
    el.style.cssText =
      `position:absolute;top:8px;${side}:8px;z-index:6;padding:2px 8px;` +
      "border-radius:6px;background:rgba(17,24,39,.75);color:#fff;" +
      "font-size:12px;pointer-events:none";
    overlay.appendChild(el);
    return el;
  };
  label(String(ctx.options.leftLabel ?? "当前底图"), "left");
  label(String(ctx.options.rightLabel ?? "对比底图"), "right");
  const compare = new Compare(ctx.map, second, overlay, {
    orientation: "vertical",
    mousemove: ctx.options.mousemove === true,
  });
  compare.on("slideend", (e) =>
    ctx.emit("slideend", { position: e.currentPosition }));
  return {
    dispose: () => {
      try { compare.remove(); } catch { /* 已移除 */ }
      ctx.map.getContainer().style.clip = "";
      second.remove();
      overlay.remove();
    },
    api: {
      setSlider: (x: number) => compare.setSlider(x),
      getPosition: () => compare.currentPosition ?? null,
    } as ToolHandle["api"],
  };
}
