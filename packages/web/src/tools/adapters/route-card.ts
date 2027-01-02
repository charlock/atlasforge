/**
 * 6 路线时长卡：选起点/终点（演示地点）+ 出行方式，调用
 * options.planRoute（宿主接后端路网 route 接口）算路线，
 * 玻璃卡显示距离/预计时长并在地图画线。时长为静态速度估算，
 * 界面明示非实时导航；无 planRoute 时明示需要宿主接入。
 */
import { uxIcon } from "../../ux.js";
import { DRAW_STYLE } from "../../draw-style.js";
import type { ToolContext, ToolHandle } from "../registry.js";
import {
  escapeHtml, formatDistance, glassTitle, mountGlassCard,
  poisFromOptions,
} from "./glass-poi.js";

export interface RouteCardResult {
  distanceMeters: number;
  durationSeconds: number;
  geometry?: { type: string; coordinates: [number, number][] };
  note?: string;
}
export type RoutePlanner = (
  from: [number, number], to: [number, number], mode: string,
) => Promise<RouteCardResult>;

const SRC = "atlas-route-card";
const MODES = [
  { id: "drive", label: "驾车", icon: "car", speedKmh: 30 },
  { id: "bike", label: "骑行", icon: "bike", speedKmh: 15 },
  { id: "walk", label: "步行", icon: "walk", speedKmh: 5 },
];

export default function createRouteCardTool(ctx: ToolContext): ToolHandle {
  const pois = poisFromOptions(ctx);
  const planner = ctx.options.planRoute as RoutePlanner | undefined;
  let mode = "drive";
  const card = mountGlassCard(ctx, "route-card", "top-right", "route-card");
  card.el.style.width = "300px";
  const options = (selected: string, fallbackIndex: number) => {
    const fallback = pois[Math.min(fallbackIndex, pois.length - 1)];
    const chosen = pois.some((p) => p.id === selected)
      ? selected : fallback?.id;
    return pois.map((p) =>
      `<option value="${p.id}" ${p.id === chosen ? "selected" : ""}>${escapeHtml(p.name)}</option>`).join("");
  };
  card.el.innerHTML =
    glassTitle("route", "路线与时长") +
    `<label class="ux-glass-note">起点</label>` +
    `<select data-testid="route-from" style="width:100%;min-height:40px;border-radius:10px">${options("pearl", 0)}</select>` +
    `<label class="ux-glass-note">终点</label>` +
    `<select data-testid="route-to" style="width:100%;min-height:40px;border-radius:10px">${options("tower", 10)}</select>` +
    `<div class="ux-chip-row" data-testid="route-modes">` +
    MODES.map((m) =>
      `<button type="button" class="ux-chip ${m.id === mode ? "active" : ""}" data-mode="${m.id}" aria-pressed="${m.id === mode}">${uxIcon(m.icon)}${m.label}</button>`).join("") +
    `</div>` +
    `<button type="button" data-testid="route-go" style="width:100%;justify-content:center">${uxIcon("route")}规划路线</button>` +
    `<div data-testid="route-result"></div>` +
    `<p class="ux-glass-note">路线由服务器按演示路网（陆家嘴环路等少量路段）计算，时长按固定速度估算，不是实时导航。</p>`;
  const resultEl = card.el.querySelector<HTMLElement>(
    "[data-testid='route-result']")!;
  const drawLine = (coords: [number, number][]) => {
    const data = {
      type: "FeatureCollection" as const,
      features: [{
        type: "Feature" as const, properties: {},
        geometry: { type: "LineString" as const, coordinates: coords },
      }],
    };
    const src = ctx.map.getSource(SRC) as
      { setData: (d: unknown) => void } | undefined;
    if (src) { src.setData(data); return; }
    if (!ctx.map.isStyleLoaded()) return;
    ctx.map.addSource(SRC, { type: "geojson", data: data as never });
    ctx.map.addLayer({
      id: `${SRC}-line`, type: "line", source: SRC,
      paint: { "line-color": "#2563eb", "line-width": DRAW_STYLE.completedLineWidth, "line-opacity": 0.9 },
      layout: { "line-cap": "round", "line-join": "round" },
    });
  };
  const go = async () => {
    const fromId = card.el.querySelector<HTMLSelectElement>(
      "[data-testid='route-from']")!.value;
    const toId = card.el.querySelector<HTMLSelectElement>(
      "[data-testid='route-to']")!.value;
    const from = pois.find((p) => p.id === fromId)!;
    const to = pois.find((p) => p.id === toId)!;
    if (from.id === to.id) {
      resultEl.innerHTML =
        `<p class="ux-glass-note">起点和终点相同，换一个终点试试。</p>`;
      return;
    }
    if (!planner) {
      resultEl.innerHTML =
        `<p class="ux-glass-note">路线计算需要宿主接入服务器路网（planRoute），当前页面未接入，不造假路线。</p>`;
      return;
    }
    resultEl.innerHTML = `<p class="ux-glass-note">正在计算路线…</p>`;
    try {
      const route = await planner(from.position, to.position, mode);
      const modeInfo = MODES.find((m) => m.id === mode)!;
      // 后端时长为驾车静态速度口径；骑行/步行按速度比换算并明示
      const seconds = mode === "drive"
        ? route.durationSeconds
        : route.distanceMeters / (modeInfo.speedKmh * 1000 / 3600);
      const minutes = Math.max(1, Math.round(seconds / 60));
      if (route.geometry?.coordinates?.length) {
        drawLine(route.geometry.coordinates);
      }
      resultEl.innerHTML =
        `<div data-testid="route-summary" style="margin-top:8px">` +
        `<strong style="font-size:20px">${minutes} 分钟</strong> ` +
        `<span class="ux-glass-note">${modeInfo.label} · ${formatDistance(route.distanceMeters)}</span>` +
        `<p class="ux-glass-note">${escapeHtml(from.name)} → ${escapeHtml(to.name)}；预计时长为固定速度估算（${modeInfo.speedKmh} 公里/小时），非实时路况。</p></div>`;
      ctx.emit("route:planned", {
        from: from.id, to: to.id, mode,
        distanceMeters: route.distanceMeters, durationSeconds: seconds,
      });
    } catch (error) {
      resultEl.innerHTML =
        `<p class="ux-glass-note">路线计算失败：${escapeHtml(error instanceof Error ? error.message : String(error))}（需要有效访问密钥时请先在页面填写）</p>`;
    }
  };
  card.el.querySelector("[data-testid='route-go']")!
    .addEventListener("click", () => void go());
  card.el.querySelectorAll<HTMLButtonElement>("[data-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      mode = btn.dataset.mode ?? "drive";
      card.el.querySelectorAll("[data-mode]").forEach((b) => {
        const on = b === btn;
        b.classList.toggle("active", on);
        b.setAttribute("aria-pressed", String(on));
      });
    });
  });
  return {
    dispose: () => {
      card.remove();
      if (ctx.map.getLayer(`${SRC}-line`)) ctx.map.removeLayer(`${SRC}-line`);
      if (ctx.map.getSource(SRC)) ctx.map.removeSource(SRC);
    },
    api: { plan: () => go() } as ToolHandle["api"],
  };
}
