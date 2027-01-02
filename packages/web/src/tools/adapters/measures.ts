/**
 * 2 距离/面积测量：maplibre-gl-measures（MIT）适配层。
 *
 * 2027-01-02 主人实测修复：画线/画面后看不到测量结果。根因是
 * 第三方标签图层（layer-draw-labels）未设 text-allow-overlap /
 * text-ignore-placement，陆家嘴等注记密集区标签与底图注记碰撞
 * 被 MapLibre 丢弃，且结果只在地图标签一处、无卡片兜底。
 * 适配层修复：① 标签层强制显示并置顶（样式切换后重打补丁）；
 * ② 玻璃结果卡与地图标签双处显示，绘制中实时更新、结束后保留；
 * ③ 清除键（控件或卡片）同步清卡片结果。
 */
import * as MeasuresModule from "maplibre-gl-measures";

// UMD 包经 esbuild 打包后默认导出可能嵌套一层，适配层内吸收
const unwrap = (m: unknown): unknown =>
  typeof m === "function" ? m
  : unwrap((m as { default?: unknown }).default ?? m);
const MeasuresControl = unwrap(MeasuresModule) as typeof import("maplibre-gl-measures").default;
import { uxIcon } from "../../ux.js";
import type { ToolContext, ToolHandle } from "../registry.js";
import { escapeHtml, glassTitle, mountGlassCard } from "./glass-poi.js";

const LABEL_LAYER = "layer-draw-labels";

/** 第三方 measurement 字符串 → 日常单位（m/km、㎡/km²）。 */
export function formatMeasurement(raw: string): string {
  return raw.replace(/(?<!k)m²/g, "㎡").trim();
}

/** 从 onRender/onCreate 的标签要素里取测量结果文本列表。 */
export function measurementsFromFeatures(features: unknown): string[] {
  const list = (features as { features?: unknown[] })?.features;
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const f of list) {
    const m = (f as { properties?: { measurement?: unknown } })
      ?.properties?.measurement;
    if (typeof m === "string" && m.trim()) out.push(formatMeasurement(m));
  }
  return out;
}

export default function createMeasuresTool(ctx: ToolContext): ToolHandle {
  const card = mountGlassCard(ctx, "measures", "top-left", "measure-card");
  card.el.style.width = "280px";
  card.el.innerHTML =
    glassTitle("ruler-measure", "测量") +
    `<p class="ux-glass-note">点左上角「距离测量」或「面积测量」，在地图上逐点点击，双击结束。结果会显示在地图上和这里。</p>` +
    `<div data-testid="measure-result"><p class="ux-glass-note">还没有测量结果。</p></div>` +
    `<button type="button" data-testid="measure-clear">${uxIcon("eraser")}清除测量</button>`;
  const resultEl = card.el.querySelector<HTMLElement>(
    "[data-testid='measure-result']")!;
  let lastText = "";
  const showResults = (features: unknown) => {
    const items = measurementsFromFeatures(features);
    const text = items.join("|");
    if (text === lastText) return;
    lastText = text;
    resultEl.innerHTML = items.length
      ? items.map((m, i) =>
        `<p class="ux-glass-note" data-testid="measure-value">` +
        `${items.length > 1 ? `第 ${i + 1} 个：` : ""}<strong>${escapeHtml(m)}</strong></p>`).join("")
      : `<p class="ux-glass-note">还没有测量结果。</p>`;
  };

  const control = new MeasuresControl({
    units: "metric",
    // 只显示总长标签（分段标签在密集注记下更易碰撞丢失）
    showOnlyTotalLineLength: true,
    lang: {
      areaMeasurementButtonTitle: "面积测量",
      lengthMeasurementButtonTitle: "距离测量",
      clearMeasurementsButtonTitle: "清除测量",
    },
    // 标注字体必须用同源 glyphs 已有字体栈，默认 Klokantech 会 404；
    // haloWidth 默认 10 过大糊字，收至 2
    style: { text: { font: "Noto Sans Bold", haloWidth: 2, color: "#b91c1c" } },
    onCreate: (features: unknown) => {
      showResults(features);
      ctx.emit("measure:create", features);
    },
    onRender: (features: unknown) => {
      showResults(features);
      ctx.emit("measure:render", features);
    },
  } as ConstructorParameters<typeof MeasuresControl>[0]);
  ctx.map.addControl(control, "top-left");

  /** 标签层强制显示：防注记碰撞丢弃 + 置顶。幂等，样式切换后重打。 */
  const patchLabelLayer = () => {
    try {
      if (!ctx.map.getLayer(LABEL_LAYER)) return;
      const layout: Record<string, unknown> = {
        "text-allow-overlap": true,
        "text-ignore-placement": true,
        "icon-allow-overlap": true,
        "icon-ignore-placement": true,
        "text-anchor": "center",
        "text-variable-anchor": undefined,
        "text-radial-offset": 0,
      };
      for (const [k, v] of Object.entries(layout)) {
        if (ctx.map.getLayoutProperty(LABEL_LAYER, k as never) !== v) {
          ctx.map.setLayoutProperty(LABEL_LAYER, k as never, v as never);
        }
      }
      const layers = ctx.map.getStyle().layers;
      if (layers[layers.length - 1]?.id !== LABEL_LAYER) {
        ctx.map.moveLayer(LABEL_LAYER);
      }
    } catch { /* 样式未就绪时下个事件再打 */ }
  };
  patchLabelLayer();
  ctx.map.on("styledata", patchLabelLayer);
  ctx.map.on("idle", patchLabelLayer);
  const timer = setInterval(patchLabelLayer, 800);
  setTimeout(() => clearInterval(timer), 15000);

  const clearAll = () => {
    const btn = ctx.container.querySelector<HTMLButtonElement>(
      '.maplibregl-measures button[title="清除测量"]');
    btn?.click();
    lastText = "";
    showResults({ features: [] });
  };
  card.el.querySelector("[data-testid='measure-clear']")!
    .addEventListener("click", clearAll);
  // 控件清除键同样同步清卡片（onRender 空结果也会触发，双保险）
  const onContainerClick = (e: Event) => {
    const t = (e.target as HTMLElement).closest?.(
      '.maplibregl-measures button[title="清除测量"]');
    if (t) { lastText = ""; showResults({ features: [] }); }
  };
  ctx.container.addEventListener("click", onContainerClick);

  return {
    dispose: () => {
      clearInterval(timer);
      ctx.map.off("styledata", patchLabelLayer);
      ctx.map.off("idle", patchLabelLayer);
      ctx.container.removeEventListener("click", onContainerClick);
      card.remove();
      try { ctx.map.removeControl(control); } catch { /* 已移除 */ }
    },
    api: {
      results: () => (lastText ? lastText.split("|") : []),
      clear: clearAll,
    } as ToolHandle["api"],
  };
}
