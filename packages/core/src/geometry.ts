/**
 * 框选几何工具（引擎无关，纯函数）。
 * 坐标一律 WGS84 经纬度 [lng, lat]，与 Scene 协议一致。
 * 注意：这里只做交互预览级判定；业务拓扑判定以后端 PostGIS 为唯一口径
 * （设计文档第 6/10 章），不得用本模块结果冒充拓扑结论。
 */

/** [west, south, east, north]，west > east 表示跨反经线。 */
export type BBox = [number, number, number, number];

/** [lng, lat]，可选第三位为高程（米）。 */
export type LngLat = [number, number] | [number, number, number];

export function isLngLat(value: unknown): value is LngLat {
  return (
    Array.isArray(value) &&
    (value.length === 2 || value.length === 3) &&
    value.every((n) => typeof n === "number" && Number.isFinite(n)) &&
    value[0] >= -180 &&
    value[0] <= 180 &&
    value[1] >= -90 &&
    value[1] <= 90
  );
}

/** 归一化 bbox：南北顺序纠正、纬度钳制；经度保留跨反经线语义（west>east 不交换）。 */
export function normalizeBBox(bbox: BBox): BBox {
  const [w, s, e, n] = bbox;
  return [
    Math.max(-180, Math.min(180, w)),
    Math.max(-90, Math.min(90, Math.min(s, n))),
    Math.max(-180, Math.min(180, e)),
    Math.max(-90, Math.min(90, Math.max(s, n))),
  ];
}

export function bboxFromPoints(points: readonly LngLat[]): BBox | null {
  if (points.length === 0) return null;
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const [lng, lat] of points) {
    w = Math.min(w, lng); e = Math.max(e, lng);
    s = Math.min(s, lat); n = Math.max(n, lat);
  }
  return [w, s, e, n];
}

function lngInRange(lng: number, west: number, east: number): boolean {
  // west > east: 跨反经线
  return west <= east ? lng >= west && lng <= east : lng >= west || lng <= east;
}

/** 点是否在 bbox 内（含边界）。 */
export function pointInBBox(point: LngLat, bbox: BBox): boolean {
  const [w, s, e, n] = normalizeBBox(bbox);
  return point[1] >= s && point[1] <= n && lngInRange(point[0], w, e);
}

/** inner 是否完全被 outer 包含（两者均不跨反经线时精确；跨线时按经度区间集合判定）。 */
export function bboxContainsBBox(outer: BBox, inner: BBox): boolean {
  const [ow, os, oe, on] = normalizeBBox(outer);
  const [iw, is, ie, inn] = normalizeBBox(inner);
  if (is < os || inn > on) return false;
  return lngInRange(iw, ow, oe) && lngInRange(ie, ow, oe) && (iw <= ie || ow > oe);
}

/** 两 bbox 是否相交（含边界接触）。 */
export function bboxIntersects(a: BBox, b: BBox): boolean {
  const [aw, as, ae, an] = normalizeBBox(a);
  const [bw, bs, be, bn] = normalizeBBox(b);
  if (an < bs || bn < as) return false;
  // 经度区间（可能跨线）相交：任一端点落入对方区间，或一方整段覆盖对方
  return (
    lngInRange(aw, bw, be) || lngInRange(ae, bw, be) ||
    lngInRange(bw, aw, ae) || lngInRange(be, aw, ae)
  );
}

/** 递归提取任意嵌套坐标数组中的全部点（GeoJSON coordinates 形态）。 */
export function collectPoints(coords: unknown, out: LngLat[] = []): LngLat[] {
  if (isLngLat(coords)) {
    out.push(coords);
  } else if (Array.isArray(coords)) {
    for (const c of coords) collectPoints(c, out);
  }
  return out;
}

export function coordinatesBBox(coords: unknown): BBox | null {
  return bboxFromPoints(collectPoints(coords));
}

function segmentsIntersect(
  p1: LngLat, p2: LngLat, p3: LngLat, p4: LngLat,
): boolean {
  const d = (a: LngLat, b: LngLat, c: LngLat) =>
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const d1 = d(p3, p4, p1), d2 = d(p3, p4, p2);
  const d3 = d(p1, p2, p3), d4 = d(p1, p2, p4);
  return (
    ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) &&
    ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
  );
}

/** 线段是否与 bbox 相交（端点在内，或与任一边相交；不处理跨反经线 bbox 的线段相交）。 */
export function segmentIntersectsBBox(a: LngLat, b: LngLat, bbox: BBox): boolean {
  if (pointInBBox(a, bbox) || pointInBBox(b, bbox)) return true;
  const [w, s, e, n] = normalizeBBox(bbox);
  if (w > e) return false; // 跨线时只靠端点判定，已在上面处理
  const corners: LngLat[] = [[w, s], [e, s], [e, n], [w, n]];
  for (let i = 0; i < 4; i++) {
    if (segmentsIntersect(a, b, corners[i], corners[(i + 1) % 4])) return true;
  }
  return false;
}

/** 折线是否与 bbox 相交。 */
export function lineIntersectsBBox(line: readonly LngLat[], bbox: BBox): boolean {
  if (line.length === 1) return pointInBBox(line[0], bbox);
  for (let i = 0; i + 1 < line.length; i++) {
    if (segmentIntersectsBBox(line[i], line[i + 1], bbox)) return true;
  }
  return false;
}

/** 点是否在多边形环内（射线法，环可不闭合）。 */
export function pointInRing(point: LngLat, ring: readonly LngLat[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (
      yi > point[1] !== yj > point[1] &&
      point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi) + xi
    ) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * 多边形（rings[0] 外环，其余为洞）是否与 bbox 相交：
 * 任一顶点在框内、任一边与框相交、或框的任一角在多边形内（框被面完全覆盖）。
 */
export function polygonIntersectsBBox(
  rings: readonly (readonly LngLat[])[],
  bbox: BBox,
): boolean {
  if (rings.length === 0) return false;
  for (const ring of rings) {
    if (lineIntersectsBBox(ring, bbox)) return true;
  }
  const [w, s, e, n] = normalizeBBox(bbox);
  if (w <= e) {
    const corners: LngLat[] = [[w, s], [e, s], [e, n], [w, n]];
    for (const corner of corners) {
      if (pointInRing(corner, rings[0]) &&
          !rings.slice(1).some((hole) => pointInRing(corner, hole))) {
        return true;
      }
    }
  }
  return false;
}

/** 两点间大圆距离（米），haversine。 */
export function haversineMeters(a: LngLat, b: LngLat): number {
  const R = 6371008.8;
  const rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad;
  const dLng = (b[0] - a[0]) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
