/**
 * 5 H3 六边形聚合：前端 h3-js（Apache-2.0）把演示点按 H3
 * 单元聚合，六边形热力渲染；后端聚合接口同步新增 method=h3
 * （见 services/api，口径 note 明示）。分辨率可调，计数真实
 * 计算，演示点来源明示。
 */
import { cellToBoundary, latLngToCell } from "h3-js";
import { uxIcon } from "../../ux.js";
import type { ToolContext, ToolHandle } from "../registry.js";
import { DEMO_POIS, glassTitle, mountGlassCard } from "./glass-poi.js";

const SRC = "atlas-h3-hex";
type Pt = { position: [number, number] };

function seededPoints(count: number): Pt[] {
  let seed = 987654321;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const centers = DEMO_POIS.slice(0, 8).map((p) => p.position);
  return Array.from({ length: count }, () => {
    const c = centers[Math.floor(rand() * centers.length)];
    return {
      position: [
        c[0] + (rand() + rand() - 1) * 0.005,
        c[1] + (rand() + rand() - 1) * 0.004,
      ] as [number, number],
    };
  });
}

export function aggregateH3(points: Pt[], resolution: number) {
  const counts = new Map<string, number>();
  for (const p of points) {
    const cell = latLngToCell(p.position[1], p.position[0], resolution);
    counts.set(cell, (counts.get(cell) ?? 0) + 1);
  }
  return counts;
}

export default function createH3HexTool(ctx: ToolContext): ToolHandle {
  const points = (ctx.options.points as Pt[] | undefined) ??
    seededPoints(Number(ctx.options.pointCount ?? 6000));
  let resolution = Number(ctx.options.resolution ?? 9);
  const card = mountGlassCard(ctx, "h3-hex", "top-right", "h3-card");
  card.el.innerHTML =
    glassTitle("hexagon", "六边形密集图") +
    `<p class="ux-glass-note" data-testid="h3-summary"></p>` +
    `<label class="ux-glass-note">格子大小（分辨率 <span data-testid="h3-res">${resolution}</span>，越大格子越小）</label>` +
    `<input type="range" min="7" max="11" step="1" value="${resolution}" data-testid="h3-slider" aria-label="H3 分辨率">` +
    `<p class="ux-glass-note">${points.length.toLocaleString()} 个点（${String(ctx.options.dataNote ?? "示意分布")}）按 H3 六边形真实计数；颜色越深越密集。服务器聚合接口也支持同样的 h3 口径。</p>`;
  const summary = card.el.querySelector<HTMLElement>(
    "[data-testid='h3-summary']")!;
  const render = () => {
    const counts = aggregateH3(points, resolution);
    const max = Math.max(1, ...counts.values());
    const features = [...counts.entries()].map(([cell, count]) => ({
      type: "Feature" as const,
      properties: { cell, count },
      geometry: {
        type: "Polygon" as const,
        coordinates: [cellToBoundary(cell, true)],
      },
    }));
    const data = { type: "FeatureCollection" as const, features };
    const src = ctx.map.getSource(SRC) as
      { setData: (d: unknown) => void } | undefined;
    if (src) src.setData(data);
    else if (ctx.map.isStyleLoaded()) {
      ctx.map.addSource(SRC, { type: "geojson", data: data as never });
      ctx.map.addLayer({
        id: `${SRC}-fill`, type: "fill", source: SRC,
        paint: {
          "fill-color": [
            "interpolate", ["linear"], ["get", "count"],
            0, "#dbeafe", max * 0.5, "#60a5fa", max, "#1e40af",
          ] as never,
          "fill-opacity": 0.72,
        },
      });
      ctx.map.addLayer({
        id: `${SRC}-line`, type: "line", source: SRC,
        paint: { "line-color": "#ffffff", "line-width": 1 },
      });
    }
    summary.textContent =
      `共 ${counts.size} 个六边形格子，最密一格 ${max} 个点`;
    ctx.emit("h3:aggregate", {
      resolution, cells: counts.size, maxCount: max,
      totalPoints: points.length,
    });
    return { cells: counts.size, maxCount: max };
  };
  const slider = card.el.querySelector<HTMLInputElement>(
    "[data-testid='h3-slider']")!;
  slider.addEventListener("input", () => {
    resolution = Number(slider.value);
    card.el.querySelector("[data-testid='h3-res']")!.textContent =
      String(resolution);
    render();
  });
  const onStyle = () => render();
  ctx.map.on("styledata", onStyle);
  render();
  void uxIcon;
  return {
    dispose: () => {
      card.remove();
      ctx.map.off("styledata", onStyle);
      for (const id of [`${SRC}-fill`, `${SRC}-line`]) {
        if (ctx.map.getLayer(id)) ctx.map.removeLayer(id);
      }
      if (ctx.map.getSource(SRC)) ctx.map.removeSource(SRC);
    },
    api: {
      setResolution: (r: number) => { resolution = r; return render(); },
    } as ToolHandle["api"],
  };
}
