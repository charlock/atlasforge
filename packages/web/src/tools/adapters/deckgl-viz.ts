/**
 * 1 deck.gl 大数据可视化（MIT，懒加载独立 chunk）：热力柱
 * （HexagonLayer 立体柱）+ 弧线（ArcLayer）+ 散点
 * （ScatterplotLayer），万级点。演示点为陆家嘴周边按地标中心
 * 高斯分布生成的示意数据（界面明示），接入方 options.points
 * 可换真实数据。停用移除 overlay 并恢复俯仰角。
 */
import { MapboxOverlay } from "@deck.gl/mapbox";
import { ArcLayer, ScatterplotLayer } from "@deck.gl/layers";
import { HexagonLayer } from "@deck.gl/aggregation-layers";
import { uxIcon } from "../../ux.js";
import type { ToolContext, ToolHandle } from "../registry.js";
import { DEMO_POIS, glassTitle, mountGlassCard } from "./glass-poi.js";

type Pt = { position: [number, number]; weight: number };

function seededPoints(count: number): Pt[] {
  let seed = 20270102;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const centers = DEMO_POIS.slice(0, 8).map((p) => p.position);
  const pts: Pt[] = [];
  for (let i = 0; i < count; i++) {
    const c = centers[Math.floor(rand() * centers.length)];
    const spread = 0.0045;
    const lng = c[0] + (rand() + rand() - 1) * spread;
    const lat = c[1] + (rand() + rand() - 1) * spread * 0.8;
    pts.push({ position: [lng, lat], weight: 0.4 + rand() });
  }
  return pts;
}

export default function createDeckglVizTool(ctx: ToolContext): ToolHandle {
  const points = (ctx.options.points as Pt[] | undefined) ??
    seededPoints(Number(ctx.options.pointCount ?? 12000));
  const state = { columns: true, arcs: true, scatter: false,
    ...(ctx.options.initialLayers as object | undefined) };
  const arcs = DEMO_POIS.slice(0, 7).map((p, i) => ({
    source: p.position,
    target: DEMO_POIS[(i + 3) % 8].position,
  }));
  const overlay = new MapboxOverlay({ interleaved: false, layers: [] });
  const prevPitch = ctx.map.getPitch();
  const render = () => {
    const layers = [];
    if (state.columns) {
      layers.push(new HexagonLayer<Pt>({
        id: "atlas-deck-columns",
        data: points,
        getPosition: (d) => d.position,
        getElevationWeight: (d) => d.weight,
        getColorWeight: (d) => d.weight,
        radius: points.length > 5000 ? 70 : 32,
        elevationScale: points.length > 5000 ? 0.35 : 9,
        extruded: true,
        coverage: 0.85,
        colorRange: [
          [191, 219, 254], [147, 197, 253], [96, 165, 250],
          [59, 130, 246], [37, 99, 235], [30, 64, 175],
        ],
        material: { ambient: 0.64, diffuse: 0.6, shininess: 32 },
      }));
    }
    if (state.arcs) {
      layers.push(new ArcLayer({
        id: "atlas-deck-arcs",
        data: arcs,
        getSourcePosition: (d: typeof arcs[number]) => d.source,
        getTargetPosition: (d: typeof arcs[number]) => d.target,
        getSourceColor: [37, 99, 235, 220],
        getTargetColor: [220, 38, 38, 220],
        getWidth: 3,
        greatCircle: false,
      }));
    }
    if (state.scatter) {
      layers.push(new ScatterplotLayer<Pt>({
        id: "atlas-deck-scatter",
        data: points,
        getPosition: (d) => d.position,
        getRadius: 14,
        radiusUnits: "meters",
        getFillColor: [37, 99, 235, 140],
        stroked: false,
      }));
    }
    overlay.setProps({ layers });
    ctx.emit("deckgl:render", {
      pointCount: points.length, ...state,
    });
  };
  ctx.map.addControl(overlay as never);
  if (prevPitch < 35) ctx.map.easeTo({ pitch: 48, duration: 800 });
  render();

  const card = mountGlassCard(ctx, "deckgl-viz", "top-right", "deckgl-card");
  card.el.innerHTML =
    glassTitle("chart-bar", "大数据可视化") +
    `<p class="ux-glass-note">${points.length.toLocaleString()} 个点（${String(ctx.options.dataNote ?? "地标周边示意分布，非真实人流")}）；柱高=密集程度，弧线=地点之间联系。</p>` +
    (["columns", "arcs", "scatter"] as const).map((key) => {
      const label = { columns: "热力柱", arcs: "联系弧线", scatter: "散点" }[key];
      return `<label class="ux-switch-row"><input type="checkbox" data-deck="${key}" ${state[key] ? "checked" : ""}>${label}</label>`;
    }).join("");
  card.el.querySelectorAll<HTMLInputElement>("[data-deck]").forEach((input) => {
    input.addEventListener("change", () => {
      state[input.dataset.deck as keyof typeof state] = input.checked;
      render();
    });
  });
  void uxIcon;
  return {
    dispose: () => {
      card.remove();
      try { ctx.map.removeControl(overlay as never); } catch { /* 已移除 */ }
      ctx.map.easeTo({ pitch: prevPitch, duration: 400 });
    },
    api: {
      setLayers: (patch: Partial<typeof state>) => {
        Object.assign(state, patch); render();
      },
      pointCount: () => points.length,
    } as ToolHandle["api"],
  };
}
