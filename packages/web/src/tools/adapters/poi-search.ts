/**
 * 3 POI 搜索与分类胶囊：搜索框 + 分类筛选 + 地点卡片列表，
 * 点选飞到地点并在地图标出；距离按地图中心真实计算，无评分
 * 等字段明示暂无。数据为演示 POI（来源明示），options.pois
 * 可换富资源数据。
 */
import { uxIcon } from "../../ux.js";
import type { ToolContext, ToolHandle } from "../registry.js";
import {
  POI_CATEGORIES, categoryIcon, categoryLabel, escapeHtml,
  formatDistance, glassTitle, haversineMeters, mountGlassCard,
  poisFromOptions, type DemoPoi,
} from "./glass-poi.js";

const SRC = "atlas-poi-search";
export default function createPoiSearchTool(ctx: ToolContext): ToolHandle {
  const pois = poisFromOptions(ctx);
  let category = "";
  let query = "";
  const card = mountGlassCard(ctx, "poi-search", "top-left", "poi-card");
  card.el.style.width = "300px";
  card.el.innerHTML =
    glassTitle("map-pin-search", "找地点") +
    `<input type="search" data-testid="poi-search-input" placeholder="搜索地点名称" aria-label="搜索地点">` +
    `<div class="ux-chip-row" data-testid="poi-chips">` +
    `<button type="button" class="ux-chip active" data-cat="" aria-pressed="true">全部</button>` +
    POI_CATEGORIES.map((c) =>
      `<button type="button" class="ux-chip" data-cat="${c.id}" aria-pressed="false">${uxIcon(c.icon)}${c.label}</button>`).join("") +
    `</div><div class="ux-poi-list" data-testid="poi-list"></div>` +
    `<div data-testid="poi-detail"></div>` +
    `<p class="ux-glass-note">${String(ctx.options.dataNote ?? "演示地点（陆家嘴真实场所名、近似位置）")}；距离为到地图中心的直线距离，评分等信息暂无数据。</p>`;
  const listEl = card.el.querySelector<HTMLElement>("[data-testid='poi-list']")!;
  const detailEl = card.el.querySelector<HTMLElement>("[data-testid='poi-detail']")!;
  const renderMarkers = (shown: DemoPoi[]) => {
    const data = {
      type: "FeatureCollection" as const,
      features: shown.map((p) => ({
        type: "Feature" as const,
        properties: { id: p.id, name: p.name },
        geometry: { type: "Point" as const, coordinates: p.position },
      })),
    };
    const src = ctx.map.getSource(SRC) as
      { setData: (d: unknown) => void } | undefined;
    if (src) { src.setData(data); return; }
    if (!ctx.map.isStyleLoaded()) return;
    ctx.map.addSource(SRC, { type: "geojson", data: data as never });
    ctx.map.addLayer({
      id: `${SRC}-points`, type: "circle", source: SRC,
      paint: {
        "circle-radius": 7, "circle-color": "#2563eb",
        "circle-stroke-color": "#ffffff", "circle-stroke-width": 2,
      },
    });
  };
  const render = () => {
    const center = ctx.map.getCenter();
    const shown = pois
      .filter((p) => !category || p.category === category)
      .filter((p) => !query || p.name.includes(query))
      .map((p) => ({
        poi: p,
        dist: haversineMeters([center.lng, center.lat], p.position),
      }))
      .sort((a, b) => a.dist - b.dist);
    listEl.innerHTML = shown.length
      ? shown.map(({ poi, dist }) =>
        `<button type="button" class="ux-poi-item" data-poi="${poi.id}">` +
        `${uxIcon(categoryIcon(poi.category))}<span>${escapeHtml(poi.name)}</span>` +
        `<span class="ux-poi-meta">${categoryLabel(poi.category)} · ${formatDistance(dist)}</span></button>`).join("")
      : `<p class="ux-glass-note">没有符合的地点，换个关键词或分类试试。</p>`;
    listEl.querySelectorAll<HTMLButtonElement>("[data-poi]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const poi = pois.find((p) => p.id === btn.dataset.poi)!;
        const dist = haversineMeters(
          [ctx.map.getCenter().lng, ctx.map.getCenter().lat], poi.position);
        ctx.map.flyTo({ center: poi.position, zoom: 16, duration: 900 });
        detailEl.innerHTML =
          `<div class="ux-glass-note" data-testid="poi-detail-card" style="margin-top:8px">` +
          `<strong>${escapeHtml(poi.name)}</strong> · ${categoryLabel(poi.category)}` +
          ` · 直线距离 ${formatDistance(dist)}` +
          `${poi.note ? ` · ${escapeHtml(poi.note)}` : ""}` +
          `<br>评分/营业时间：暂无数据</div>`;
        ctx.emit("poi:select", { id: poi.id, name: poi.name, distanceMeters: dist });
      });
    });
    renderMarkers(shown.map((s) => s.poi));
    ctx.emit("poi:filter", { category, query, count: shown.length });
  };
  card.el.querySelector<HTMLInputElement>("[data-testid='poi-search-input']")!
    .addEventListener("input", (e) => {
      query = (e.target as HTMLInputElement).value.trim(); render();
    });
  card.el.querySelectorAll<HTMLButtonElement>("[data-cat]").forEach((btn) => {
    btn.addEventListener("click", () => {
      category = btn.dataset.cat ?? "";
      card.el.querySelectorAll("[data-cat]").forEach((b) => {
        const on = b === btn;
        b.classList.toggle("active", on);
        b.setAttribute("aria-pressed", String(on));
      });
      render();
    });
  });
  const onStyle = () => render();
  ctx.map.on("styledata", onStyle);
  render();
  return {
    dispose: () => {
      card.remove();
      ctx.map.off("styledata", onStyle);
      if (ctx.map.getLayer(`${SRC}-points`)) ctx.map.removeLayer(`${SRC}-points`);
      if (ctx.map.getSource(SRC)) ctx.map.removeSource(SRC);
    },
    api: { refresh: () => render(), count: () => pois.length } as ToolHandle["api"],
  };
}
