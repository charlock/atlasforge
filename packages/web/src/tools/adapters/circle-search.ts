/**
 * 4 画圈附近搜索：点「开始画圈」后在地图拖拽画圆（Terra Draw
 * 圆形模式同思路的轻量实现，避免与绘制工具抢模式），圈内 POI
 * 真实距离计算、聚合计数 + 列表联动，点列表飞到地点。
 */
import { uxIcon } from "../../ux.js";
import { DRAW_STYLE } from "../../draw-style.js";
import type { ToolContext, ToolHandle } from "../registry.js";
import {
  categoryIcon, categoryLabel, escapeHtml, formatDistance,
  glassTitle, haversineMeters, mountGlassCard, poisFromOptions,
} from "./glass-poi.js";

const SRC = "atlas-circle-search";
function circlePolygon(center: [number, number], radiusM: number) {
  const coords: [number, number][] = [];
  for (let i = 0; i <= 64; i++) {
    const t = (i / 64) * Math.PI * 2;
    const dLat = (radiusM * Math.cos(t)) / 111320;
    const dLng = (radiusM * Math.sin(t)) /
      (111320 * Math.cos((center[1] * Math.PI) / 180));
    coords.push([center[0] + dLng, center[1] + dLat]);
  }
  return {
    type: "FeatureCollection" as const,
    features: [{
      type: "Feature" as const, properties: {},
      geometry: { type: "Polygon" as const, coordinates: [coords] },
    }],
  };
}

export default function createCircleSearchTool(ctx: ToolContext): ToolHandle {
  const pois = poisFromOptions(ctx);
  const card = mountGlassCard(ctx, "circle-search", "top-left", "circle-card");
  card.el.style.width = "300px";
  card.el.innerHTML =
    glassTitle("circle-dashed", "画圈找附近") +
    `<p class="ux-glass-note">点开始后，在地图上按住拖拽画一个圈，圈里的地点会列出来。</p>` +
    `<button type="button" data-testid="circle-start" aria-pressed="false">${uxIcon("circle-dashed")}开始画圈</button> ` +
    `<button type="button" data-testid="circle-clear">${uxIcon("eraser")}清除</button>` +
    `<div data-testid="circle-result"></div>`;
  const startBtn = card.el.querySelector<HTMLButtonElement>(
    "[data-testid='circle-start']")!;
  const resultEl = card.el.querySelector<HTMLElement>(
    "[data-testid='circle-result']")!;
  let drawing = false;
  let center: [number, number] | null = null;
  const drawCircle = (radiusM: number) => {
    if (!center) return;
    const data = circlePolygon(center, radiusM);
    const src = ctx.map.getSource(SRC) as
      { setData: (d: unknown) => void } | undefined;
    if (src) { src.setData(data); return; }
    if (!ctx.map.isStyleLoaded()) return;
    ctx.map.addSource(SRC, { type: "geojson", data: data as never });
    ctx.map.addLayer({
      id: `${SRC}-fill`, type: "fill", source: SRC,
      paint: { "fill-color": "#2563eb", "fill-opacity": DRAW_STYLE.fillOpacity },
    });
    ctx.map.addLayer({
      id: `${SRC}-line`, type: "line", source: SRC,
      paint: { "line-color": "#2563eb", "line-width": DRAW_STYLE.lineWidth, "line-dasharray": [2, 1] },
    });
  };
  const finish = (radiusM: number) => {
    if (!center) return;
    const inside = pois
      .map((poi) => ({ poi, dist: haversineMeters(center!, poi.position) }))
      .filter((x) => x.dist <= radiusM)
      .sort((a, b) => a.dist - b.dist);
    const byCat = new Map<string, number>();
    for (const x of inside) {
      byCat.set(x.poi.category, (byCat.get(x.poi.category) ?? 0) + 1);
    }
    const summary = [...byCat.entries()]
      .map(([c, n]) => `${categoryLabel(c)} ${n}`).join(" · ");
    resultEl.innerHTML =
      `<p class="ux-glass-note" data-testid="circle-summary">半径 ${formatDistance(radiusM)} 的圈内共 ${inside.length} 个地点${summary ? `（${summary}）` : ""}</p>` +
      `<div class="ux-poi-list">` +
      (inside.length
        ? inside.map(({ poi, dist }) =>
          `<button type="button" class="ux-poi-item" data-poi="${poi.id}">` +
          `${uxIcon(categoryIcon(poi.category))}<span>${escapeHtml(poi.name)}</span>` +
          `<span class="ux-poi-meta">${formatDistance(dist)}</span></button>`).join("")
        : `<p class="ux-glass-note">圈内没有演示地点，把圈画大一点试试。</p>`) +
      `</div>`;
    resultEl.querySelectorAll<HTMLButtonElement>("[data-poi]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const poi = pois.find((p) => p.id === btn.dataset.poi)!;
        ctx.map.flyTo({ center: poi.position, zoom: 16, duration: 900 });
      });
    });
    ctx.emit("circle:search", {
      center, radiusMeters: radiusM, count: inside.length,
      ids: inside.map((x) => x.poi.id),
    });
  };
  const setDrawing = (on: boolean) => {
    drawing = on;
    startBtn.classList.toggle("active", on);
    startBtn.setAttribute("aria-pressed", String(on));
    startBtn.innerHTML = uxIcon("circle-dashed") +
      (on ? "画圈中（拖拽地图）" : "开始画圈");
    if (on) ctx.map.dragPan.disable(); else ctx.map.dragPan.enable();
  };
  startBtn.addEventListener("click", () => setDrawing(!drawing));
  card.el.querySelector("[data-testid='circle-clear']")!
    .addEventListener("click", () => {
      center = null; resultEl.innerHTML = "";
      const src = ctx.map.getSource(SRC) as
        { setData: (d: unknown) => void } | undefined;
      src?.setData({ type: "FeatureCollection", features: [] });
    });
  const onMouseDown = (e: { lngLat: { lng: number; lat: number } }) => {
    if (!drawing) return;
    center = [e.lngLat.lng, e.lngLat.lat];
    drawCircle(10);
  };
  const onMouseMove = (e: { lngLat: { lng: number; lat: number } }) => {
    if (!drawing || !center) return;
    drawCircle(haversineMeters(center, [e.lngLat.lng, e.lngLat.lat]));
  };
  const onMouseUp = (e: { lngLat: { lng: number; lat: number } }) => {
    if (!drawing || !center) return;
    const radius = Math.max(30,
      haversineMeters(center, [e.lngLat.lng, e.lngLat.lat]));
    drawCircle(radius);
    finish(radius);
    setDrawing(false);
  };
  ctx.map.on("mousedown", onMouseDown as never);
  ctx.map.on("mousemove", onMouseMove as never);
  ctx.map.on("mouseup", onMouseUp as never);
  // 程序化入口（验证/接入方）：以指定圆心半径直接查
  const searchAt = (c: [number, number], radiusM: number) => {
    center = c; drawCircle(radiusM); finish(radiusM);
  };
  return {
    dispose: () => {
      card.remove();
      ctx.map.dragPan.enable();
      ctx.map.off("mousedown", onMouseDown as never);
      ctx.map.off("mousemove", onMouseMove as never);
      ctx.map.off("mouseup", onMouseUp as never);
      for (const id of [`${SRC}-fill`, `${SRC}-line`]) {
        if (ctx.map.getLayer(id)) ctx.map.removeLayer(id);
      }
      if (ctx.map.getSource(SRC)) ctx.map.removeSource(SRC);
    },
    api: { searchAt } as ToolHandle["api"],
  };
}
