/**
 * B3 沿路吸附绘制：自研等价实现。
 * 第三方 route-snapper（Apache-2.0）为 Rust/WASM + 预构建二进制
 * 图文件（须 Rust 工具链从 OSM/GeoJSON 生成 snap.bin），与自有
 * 路网（后端 Dijkstra 已上线）重复且引入 WASM 供给面，故剔除；
 * 本实现直接吃自有路网 GeoJSON：点击吸附到最近路段、相邻途经点
 * 沿路网 Dijkstra 求径，零境外、无路网配置明示报错。
 */
import type { ToolContext, ToolHandle } from "../registry.js";
import { hydrateIconButtons } from "../../ux.js";
import { DRAW_STYLE } from "../../draw-style.js";

type LngLat = [number, number];

interface Edge { a: number; b: number; coords: LngLat[]; length: number }

function dist(a: LngLat, b: LngLat): number {
  const dx = (a[0] - b[0]) * Math.cos((a[1] * Math.PI) / 180);
  const dy = a[1] - b[1];
  return Math.hypot(dx, dy);
}

function nearestOnSegment(
  p: LngLat, a: LngLat, b: LngLat,
): { point: LngLat; t: number; d: number } {
  const cosLat = Math.cos((p[1] * Math.PI) / 180);
  const ax = a[0] * cosLat, ay = a[1];
  const bx = b[0] * cosLat, by = b[1];
  const px = p[0] * cosLat, py = p[1];
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 :
    Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  const point: LngLat = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  return { point, t, d: dist(p, point) };
}

export class RoadGraph {
  nodes: LngLat[] = [];
  edges: Edge[] = [];
  private nodeIndex = new Map<string, number>();
  private adjacency = new Map<number, { to: number; edge: number }[]>();

  constructor(network: {
    features?: { geometry?: { type: string; coordinates: unknown } }[];
  }) {
    const lines: LngLat[][] = [];
    for (const feature of network.features ?? []) {
      const geom = feature.geometry;
      if (!geom) continue;
      if (geom.type === "LineString") {
        lines.push(geom.coordinates as LngLat[]);
      } else if (geom.type === "MultiLineString") {
        lines.push(...(geom.coordinates as LngLat[][]));
      }
    }
    for (const line of lines) {
      for (let i = 0; i + 1 < line.length; i++) {
        const a = this.nodeId(line[i]);
        const b = this.nodeId(line[i + 1]);
        if (a === b) continue;
        const edge: Edge = {
          a, b, coords: [line[i], line[i + 1]],
          length: dist(line[i], line[i + 1]),
        };
        const id = this.edges.length;
        this.edges.push(edge);
        this.link(a, b, id);
        this.link(b, a, id);
      }
    }
  }

  private nodeId(coord: LngLat): number {
    const key = `${coord[0].toFixed(7)},${coord[1].toFixed(7)}`;
    let id = this.nodeIndex.get(key);
    if (id === undefined) {
      id = this.nodes.length;
      this.nodes.push(coord);
      this.nodeIndex.set(key, id);
    }
    return id;
  }

  private link(from: number, to: number, edge: number): void {
    const list = this.adjacency.get(from) ?? [];
    list.push({ to, edge });
    this.adjacency.set(from, list);
  }

  snap(p: LngLat): { point: LngLat; edge: number; t: number } | null {
    let best: { point: LngLat; edge: number; t: number; d: number } | null = null;
    this.edges.forEach((edge, id) => {
      const hit = nearestOnSegment(p, edge.coords[0], edge.coords[1]);
      if (!best || hit.d < best.d) best = { ...hit, edge: id };
    });
    return best;
  }

  /** 两吸附点间沿路网路径坐标；不连通返回 null（明示不直连造线）。 */
  route(
    from: { point: LngLat; edge: number; t: number },
    to: { point: LngLat; edge: number; t: number },
  ): LngLat[] | null {
    if (from.edge === to.edge) return [from.point, to.point];
    // Dijkstra over nodes; start/end attach to their edge endpoints
    const startEdge = this.edges[from.edge];
    const endEdge = this.edges[to.edge];
    const distMap = new Map<number, number>();
    const prev = new Map<number, { node: number; edge: number }>();
    const queue: [number, number][] = [];
    const seed = (node: number, cost: number) => {
      if (cost < (distMap.get(node) ?? Infinity)) {
        distMap.set(node, cost);
        queue.push([cost, node]);
      }
    };
    seed(startEdge.a, from.t * startEdge.length);
    seed(startEdge.b, (1 - from.t) * startEdge.length);
    while (queue.length) {
      queue.sort((x, y) => x[0] - y[0]);
      const [cost, node] = queue.shift()!;
      if (cost > (distMap.get(node) ?? Infinity)) continue;
      for (const { to: next, edge } of this.adjacency.get(node) ?? []) {
        const nextCost = cost + this.edges[edge].length;
        if (nextCost < (distMap.get(next) ?? Infinity)) {
          distMap.set(next, nextCost);
          prev.set(next, { node, edge });
          queue.push([nextCost, next]);
        }
      }
    }
    const endA = (distMap.get(endEdge.a) ?? Infinity) +
      to.t * endEdge.length;
    const endB = (distMap.get(endEdge.b) ?? Infinity) +
      (1 - to.t) * endEdge.length;
    if (!Number.isFinite(Math.min(endA, endB))) return null;
    let node = endA <= endB ? endEdge.a : endEdge.b;
    const nodePath = [node];
    while (prev.has(node)) {
      node = prev.get(node)!.node;
      nodePath.unshift(node);
    }
    return [from.point, ...nodePath.map((n) => this.nodes[n]), to.point];
  }
}

const SOURCE = "atlas-route-snapper";
const LINE_LAYER = "atlas-route-snapper-line";
const POINT_LAYER = "atlas-route-snapper-points";

export default function createRouteSnapperTool(ctx: ToolContext): ToolHandle {
  const network = ctx.options.network as
    { features?: never[] } | undefined;
  if (!network?.features?.length) {
    throw new Error("沿路吸附需要 network 路网 GeoJSON 配置（自有路网）");
  }
  const graph = new RoadGraph(network);
  if (graph.edges.length === 0) throw new Error("路网无可用路段");
  const waypoints: { point: LngLat; edge: number; t: number }[] = [];
  const panel = document.createElement("div");
  panel.dataset.atlasTool = "route-snapper";
  panel.className = "maplibregl-ctrl maplibregl-ctrl-group";
  panel.style.cssText =
    "padding:8px 10px;background:#fff;border-radius:6px;font-size:12px";
  const label = document.createElement("span");
  label.textContent = "沿路吸附：点击地图添加途经点";
  const clear = document.createElement("button");
  clear.type = "button";
  clear.dataset.uxTip = "清除途经点";
  clear.title = "清除途经点";
  clear.setAttribute("aria-label", "清除途经点");
  clear.style.cssText = "margin-left:8px;cursor:pointer;vertical-align:middle";
  panel.append(label, clear);
  hydrateIconButtons(panel);
  const control = {
    onAdd: () => panel,
    onRemove: () => panel.remove(),
    getDefaultPosition: () => "top-left" as const,
  };
  ctx.map.addControl(control, "top-left");

  const render = () => {
    const coords: LngLat[] = [];
    let connected = true;
    for (let i = 0; i + 1 < waypoints.length; i++) {
      const segment = graph.route(waypoints[i], waypoints[i + 1]);
      if (!segment) { connected = false; continue; }
      coords.push(...(coords.length ? segment.slice(1) : segment));
    }
    const data = {
      type: "FeatureCollection" as const,
      features: [
        ...(coords.length > 1 ? [{
          type: "Feature" as const, properties: {},
          geometry: { type: "LineString" as const, coordinates: coords },
        }] : []),
        ...waypoints.map((w) => ({
          type: "Feature" as const, properties: {},
          geometry: { type: "Point" as const, coordinates: w.point },
        })),
      ],
    };
    const source = ctx.map.getSource(SOURCE) as
      { setData: (d: unknown) => void } | undefined;
    if (source) source.setData(data);
    else {
      ctx.map.addSource(SOURCE, { type: "geojson", data });
      ctx.map.addLayer({
        id: LINE_LAYER, type: "line", source: SOURCE,
        filter: ["==", ["geometry-type"], "LineString"],
        paint: { "line-color": "#dc2626", "line-width": DRAW_STYLE.completedLineWidth },
      });
      ctx.map.addLayer({
        id: POINT_LAYER, type: "circle", source: SOURCE,
        filter: ["==", ["geometry-type"], "Point"],
        paint: {
          "circle-radius": DRAW_STYLE.vertexActiveRadius, "circle-color": "#fff",
          "circle-stroke-color": "#dc2626", "circle-stroke-width": DRAW_STYLE.vertexStrokeWidth,
        },
      });
    }
    label.textContent = waypoints.length < 2
      ? `沿路吸附：已吸附 ${waypoints.length} 点，再点添加`
      : connected
        ? `沿路吸附：${waypoints.length} 途经点，路径 ${coords.length} 坐标`
        : "沿路吸附：途经点间路网不连通，未直连造线";
    ctx.emit("route-snapper:change", {
      waypoints: waypoints.map((w) => w.point), coords, connected,
    });
  };
  const onClick = (event: { lngLat: { lng: number; lat: number } }) => {
    const snapped = graph.snap([event.lngLat.lng, event.lngLat.lat]);
    if (!snapped) return;
    waypoints.push(snapped);
    render();
  };
  clear.addEventListener("click", () => {
    waypoints.length = 0;
    render();
  });
  ctx.map.on("click", onClick);
  render();
  return {
    dispose: () => {
      ctx.map.off("click", onClick);
      for (const layer of [LINE_LAYER, POINT_LAYER]) {
        if (ctx.map.getLayer(layer)) ctx.map.removeLayer(layer);
      }
      if (ctx.map.getSource(SOURCE)) ctx.map.removeSource(SOURCE);
      try { ctx.map.removeControl(control); } catch { /* 已移除 */ }
      panel.remove();
    },
    api: {
      getWaypoints: () => waypoints.map((w) => w.point),
      clear: () => { waypoints.length = 0; render(); },
    } as ToolHandle["api"],
  };
}
