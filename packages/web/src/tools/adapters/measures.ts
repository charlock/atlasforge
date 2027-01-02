/**
 * 2 距离/面积测量：maplibre-gl-measures（MIT）适配层。
 *
 * 2027-01-02 主人实测修复：画线/画面后看不到测量结果。实测根因：
 * 第三方标签图层（layer-draw-labels）未设 text-allow-overlap /
 * text-ignore-placement，注记密集区标签被碰撞丢弃（glyph 已加载
 * 仍不渲染），且结果只在地图标签一处、无卡片兜底；清除后迟到
 * 的 onRender 还会把旧结果回填。适配层修复：
 * ① 自有标签图层强制显示（allow-overlap+置顶），第三方标签层隐藏防重复；
 * ② 玻璃结果卡与地图标签双处显示，绘制中实时更新、结束后保留；
 * ③ 清除键（控件或卡片）同步清卡片+标签，并抑制迟到回填；
 * ④ 单位日常化 m/km、㎡/km²（ha/a 换算）。
 */
import * as MeasuresModule from "maplibre-gl-measures";

// UMD 包经 esbuild 打包后默认导出可能嵌套一层，适配层内吸收
const unwrap = (m: unknown): unknown =>
  typeof m === "function" ? m
  : unwrap((m as { default?: unknown }).default ?? m);
const MeasuresControl = unwrap(MeasuresModule) as typeof import("maplibre-gl-measures").default;
import { uxIcon } from "../../ux.js";
import { DRAW_STYLE } from "../../draw-style.js";
import type { ToolContext, ToolHandle } from "../registry.js";
import { escapeHtml, glassTitle, mountGlassCard } from "./glass-poi.js";

const THIRD_PARTY_LABEL_LAYER = "layer-draw-labels";
const SRC = "atlas-measure-labels";

/** 第三方 measurement 字符串 → 日常单位（m/km、㎡/km²）。 */
export function formatMeasurement(raw: string): string {
  const m = raw.trim().match(/^([\d,]+(?:\.\d+)?)\s*(\S+)$/);
  if (!m) return raw.trim();
  const value = parseFloat(m[1].replace(/,/g, ""));
  const unit = m[2];
  const fmt = (v: number, u: string) =>
    `${v.toLocaleString("zh-CN", { maximumFractionDigits: 2 })} ${u}`;
  switch (unit) {
    case "ha": return fmt(value / 100, "km²");
    case "a": return fmt(value * 100, "㎡");
    case "m²": return fmt(value, "㎡");
    case "cm²": return fmt(value / 10000, "㎡");
    case "mm²": return fmt(value / 1000000, "㎡");
    case "cm": return fmt(value / 100, "m");
    case "mm": return fmt(value / 1000, "m");
    default: return `${m[1]} ${unit}`;
  }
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

type LabelFeature = {
  type: "Feature";
  geometry: { type: "Point"; coordinates: [number, number] };
  properties: { measurement: string };
};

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
  let clearedAt = 0;
  let lastFeatures: { type: "FeatureCollection"; features: LabelFeature[] } =
    { type: "FeatureCollection", features: [] };

  /** 自有标签源/层：强制显示，不被底图注记碰撞丢弃。 */
  const ensureLabelLayer = () => {
    try {
      if (!ctx.map.isStyleLoaded()) return;
      // 第三方标签层隐藏，避免与自有标签重复（其碰撞丢弃是本次根因）
      if (ctx.map.getLayer(THIRD_PARTY_LABEL_LAYER) &&
        ctx.map.getLayoutProperty(THIRD_PARTY_LABEL_LAYER, "visibility") !== "none") {
        ctx.map.setLayoutProperty(THIRD_PARTY_LABEL_LAYER, "visibility", "none");
      }
      if (!ctx.map.getSource(SRC)) {
        ctx.map.addSource(SRC, { type: "geojson", data: lastFeatures as never });
      }
      if (!ctx.map.getLayer(SRC)) {
        ctx.map.addLayer({
          id: SRC, type: "symbol", source: SRC,
          layout: {
            "text-field": ["get", "measurement"],
            "text-font": ["Noto Sans Bold"],
            "text-size": 15,
            "text-anchor": "center",
            "text-allow-overlap": true,
            "text-ignore-placement": true,
          },
          paint: {
            "text-color": "#b91c1c",
            "text-halo-color": "#ffffff",
            "text-halo-width": 2,
          },
        });
      }
      const layers = ctx.map.getStyle().layers;
      if (layers[layers.length - 1]?.id !== SRC) ctx.map.moveLayer(SRC);
    } catch { /* 样式未就绪时下个事件再建 */ }
  };

  const showResults = (features: unknown) => {
    const items = measurementsFromFeatures(features);
    // 清除后迟到的 onRender 旧结果不回填（新绘制由模式键重置 clearedAt）
    if (items.length && Date.now() - clearedAt < 800) return;
    const list = (features as { features?: LabelFeature[] })?.features ?? [];
    lastFeatures = {
      type: "FeatureCollection",
      features: list
        .filter((f) => f?.geometry?.type === "Point" &&
          typeof f.properties?.measurement === "string")
        .map((f) => ({
          ...f,
          properties: { measurement: formatMeasurement(f.properties.measurement) },
        })),
    };
    ensureLabelLayer();
    const src = ctx.map.getSource(SRC) as
      { setData: (d: unknown) => void } | undefined;
    src?.setData(lastFeatures);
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
    style: {
      text: { font: "Noto Sans Bold", haloWidth: 2, color: "#b91c1c" },
      // 与绘制编辑共用令牌（基准即本插件现值，显式写死防库升级漂移）
      common: { midPointRadius: DRAW_STYLE.midPointRadius },
      lengthMeasurement: { lineWidth: DRAW_STYLE.completedLineWidth },
      areaMeasurement: {
        lineWidth: DRAW_STYLE.lineWidth, fillOpacity: DRAW_STYLE.fillOpacity,
      },
    },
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
  ensureLabelLayer();
  ctx.map.on("styledata", ensureLabelLayer);
  ctx.map.on("idle", ensureLabelLayer);
  const timer = setInterval(ensureLabelLayer, 800);
  setTimeout(() => clearInterval(timer), 15000);

  const resetCard = () => {
    clearedAt = Date.now();
    lastText = "";
    lastFeatures = { type: "FeatureCollection", features: [] };
    const src = ctx.map.getSource(SRC) as
      { setData: (d: unknown) => void } | undefined;
    src?.setData(lastFeatures);
    resultEl.innerHTML = `<p class="ux-glass-note">还没有测量结果。</p>`;
  };
  const clearAll = () => {
    const btn = ctx.container.querySelector<HTMLButtonElement>(
      '.maplibregl-measures button[title="清除测量"]');
    btn?.click();
    resetCard();
  };
  card.el.querySelector("[data-testid='measure-clear']")!
    .addEventListener("click", clearAll);
  const onContainerClick = (e: Event) => {
    const btn = (e.target as HTMLElement).closest?.(
      ".maplibregl-measures button") as HTMLButtonElement | null;
    if (!btn) return;
    if (btn.title === "清除测量") resetCard();
    else clearedAt = 0; // 开始新测量，解除回填抑制
  };
  ctx.container.addEventListener("click", onContainerClick);

  return {
    dispose: () => {
      clearInterval(timer);
      ctx.map.off("styledata", ensureLabelLayer);
      ctx.map.off("idle", ensureLabelLayer);
      ctx.container.removeEventListener("click", onContainerClick);
      card.remove();
      try { ctx.map.removeControl(control); } catch { /* 已移除 */ }
      try {
        if (ctx.map.getLayer(SRC)) ctx.map.removeLayer(SRC);
        if (ctx.map.getSource(SRC)) ctx.map.removeSource(SRC);
      } catch { /* 样式已卸载 */ }
    },
    api: {
      results: () => (lastText ? lastText.split("|") : []),
      clear: clearAll,
    } as ToolHandle["api"],
  };
}
