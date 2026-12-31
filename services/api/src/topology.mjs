/**
 * Phase-2 backend computation core: topology predicates/overlay (JS
 * approximation for dev-memory mode), road-network graph building +
 * Dijkstra routing/isochrone, and the geofence state machine.
 *
 * Topology lives ONLY in the backend (design rule): the frontend never
 * computes contains/buffer/route itself. In production PgStore runs the
 * same operations in PostGIS (ST_Contains / ST_Buffer / ST_Union / ...,
 * geography metres) and this module's JS versions are the dev-memory
 * equivalent. Every JS result is labelled engine "js-approx" with a note
 * by the handler — approximations are never passed off as exact:
 *   - predicates use a local equirectangular projection (metres around
 *     the geometry centre); DE-9IM boundary nuances are approximated.
 *   - buffer/union/intersection/difference/isochrone use marching
 *     squares over a signed-distance field; boundary accuracy is about
 *     one grid cell (domain span / ~220). Line/point-only overlay
 *     results come back null in JS mode (PostGIS returns them exactly).
 *
 * Road routing: the deployed PostGIS image has no pgRouting/H3
 * (verified: postgis 3.4.3 only), so routing is a backend Dijkstra over
 * the stored graph in BOTH modes — one implementation, one口径. Speeds
 * are static estimates from edge properties (durationSeconds / cost /
 * speedKmh, default 30 km/h); this is not real-time navigation and the
 * API note says so on every route/isochrone response.
 *
 * Geofence evaluation is sampling-driven: only real reported positions
 * are evaluated, never interpolated. A sampling gap that spans a fence
 * crossing produces an explicit "uncertain" event instead of a
 * fabricated enter/exit time.
 */

import { geometryBbox, geometryPositions, isPlainObject } from './geo.mjs';

const EARTH_R = 6371008.8;
const DEG = Math.PI / 180;
const round = (n, dp = 3) => Math.round(n * 10 ** dp) / 10 ** dp;
const round7 = (n) => Math.round(n * 1e7) / 1e7;

export function haversineMeters([lng1, lat1], [lng2, lat2]) {
  const dLat = (lat2 - lat1) * DEG;
  const dLng = (lng2 - lng1) * DEG;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function lineLengthMeters(coords) {
  let total = 0;
  for (let i = 1; i < coords.length; i += 1) total += haversineMeters(coords[i - 1], coords[i]);
  return total;
}

/** Accept a Geometry or a Feature; return the Geometry (or null). */
export function extractGeometry(input) {
  if (!isPlainObject(input)) return null;
  if (input.type === 'Feature') return isPlainObject(input.geometry) ? input.geometry : null;
  return input;
}

/** Accept [lng,lat], {lng,lat}, Point geometry, or Point Feature. */
export function extractPoint(input) {
  if (Array.isArray(input) && input.length >= 2 &&
      Number.isFinite(input[0]) && Number.isFinite(input[1])) {
    return [input[0], input[1]];
  }
  if (isPlainObject(input)) {
    if (Number.isFinite(input.lng) && Number.isFinite(input.lat)) return [input.lng, input.lat];
    if (Number.isFinite(input.longitude) && Number.isFinite(input.latitude)) {
      return [input.longitude, input.latitude];
    }
    const geom = extractGeometry(input);
    if (geom?.type === 'Point' && Array.isArray(geom.coordinates)) {
      return extractPoint(geom.coordinates);
    }
  }
  return null;
}

// ---- Local projection (metres) ----

function projector(originLng, originLat) {
  const kx = EARTH_R * DEG * Math.cos(originLat * DEG);
  const ky = EARTH_R * DEG;
  return {
    toXY: ([lng, lat]) => [(lng - originLng) * kx, (lat - originLat) * ky],
    toLngLat: ([x, y]) => [round7(originLng + x / kx), round7(originLat + y / ky)],
    kx, ky,
  };
}

function geometryOrigin(geometries) {
  const boxes = geometries.map(geometryBbox).filter(Boolean);
  if (!boxes.length) return [0, 0];
  const minLng = Math.min(...boxes.map((b) => b[0]));
  const minLat = Math.min(...boxes.map((b) => b[1]));
  const maxLng = Math.max(...boxes.map((b) => b[2]));
  const maxLat = Math.max(...boxes.map((b) => b[3]));
  return [(minLng + maxLng) / 2, (minLat + maxLat) / 2];
}

/** Decompose into points / lines / polygons (rings), lng-lat coords. */
function parts(geometry) {
  const out = { points: [], lines: [], polygons: [] };
  if (!geometry) return out;
  switch (geometry.type) {
    case 'Point': out.points.push(geometry.coordinates); break;
    case 'MultiPoint': out.points.push(...geometry.coordinates); break;
    case 'LineString': out.lines.push(geometry.coordinates); break;
    case 'MultiLineString': out.lines.push(...geometry.coordinates); break;
    case 'Polygon': out.polygons.push(geometry.coordinates); break;
    case 'MultiPolygon': out.polygons.push(...geometry.coordinates); break;
    default: break;
  }
  return out;
}

function segmentsOf(geometry) {
  const { lines, polygons } = parts(geometry);
  const segs = [];
  for (const line of lines) {
    for (let i = 1; i < line.length; i += 1) segs.push([line[i - 1], line[i]]);
  }
  for (const poly of polygons) {
    for (const ring of poly) {
      for (let i = 1; i < ring.length; i += 1) segs.push([ring[i - 1], ring[i]]);
    }
  }
  return segs;
}

function pointSegDistXY(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const cx = a[0] + t * dx;
  const cy = a[1] + t * dy;
  return Math.hypot(p[0] - cx, p[1] - cy);
}

function segSegDistXY(p1, p2, p3, p4) {
  if (segmentsCrossXY(p1, p2, p3, p4)) return 0;
  return Math.min(
    pointSegDistXY(p1, p3, p4), pointSegDistXY(p2, p3, p4),
    pointSegDistXY(p3, p1, p2), pointSegDistXY(p4, p1, p2),
  );
}

function orientXY(a, b, c) {
  const v = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  return v === 0 ? 0 : Math.sign(v);
}

function onSegmentXY(a, b, c) { // b on a-c (collinear assumed)
  return Math.min(a[0], c[0]) <= b[0] && b[0] <= Math.max(a[0], c[0]) &&
    Math.min(a[1], c[1]) <= b[1] && b[1] <= Math.max(a[1], c[1]);
}

function segmentsCrossXY(a, b, c, d) {
  const o1 = orientXY(a, b, c);
  const o2 = orientXY(a, b, d);
  const o3 = orientXY(c, d, a);
  const o4 = orientXY(c, d, b);
  if (o1 !== o2 && o3 !== o4) return true;
  return (o1 === 0 && onSegmentXY(a, c, b)) || (o2 === 0 && onSegmentXY(a, d, b)) ||
    (o3 === 0 && onSegmentXY(c, a, d)) || (o4 === 0 && onSegmentXY(c, b, d));
}

/** Ray casting in lng/lat (fine for local fences); boundary counts inside. */
export function pointInRing(point, ring) {
  const [x, y] = point;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function pointInPolygonRings(point, rings) {
  if (!pointInRing(point, rings[0])) return false;
  for (let i = 1; i < rings.length; i += 1) {
    if (pointInRing(point, rings[i])) return false;
  }
  return true;
}

/**
 * Classify a point against a Polygon/MultiPolygon fence.
 * signedDistanceMeters > 0: inside, value = depth to nearest boundary.
 * < 0: outside, value = -distance to boundary. 0: on the boundary
 * (counts as inside, matching ST_Covers).
 */
export function classifyPointInPolygon(point, geometry) {
  const { polygons } = parts(geometry);
  const proj = projector(point[0], point[1]);
  const p = proj.toXY(point);
  let bestInsideDepth = null;
  let bestOutsideDist = Infinity;
  for (const rings of polygons) {
    let boundaryDist = Infinity;
    for (const ring of rings) {
      for (let i = 1; i < ring.length; i += 1) {
        boundaryDist = Math.min(boundaryDist,
          pointSegDistXY(p, proj.toXY(ring[i - 1]), proj.toXY(ring[i])));
      }
    }
    if (boundaryDist < 1e-9) return { inside: true, signedDistanceMeters: 0 };
    if (pointInPolygonRings(point, rings)) {
      bestInsideDepth = Math.max(bestInsideDepth ?? 0, boundaryDist);
    } else {
      bestOutsideDist = Math.min(bestOutsideDist, boundaryDist);
    }
  }
  if (bestInsideDepth !== null) {
    return { inside: true, signedDistanceMeters: round(bestInsideDepth) };
  }
  return { inside: false, signedDistanceMeters: round(-bestOutsideDist) };
}

// Projected (metre) view of a geometry, cached per object: overlay
// fields evaluate signed distance per grid node.
const projectedCache = new WeakMap();
function projectedGeometry(geometry) {
  let cached = projectedCache.get(geometry);
  if (cached) return cached;
  const proj = projector(...geometryOrigin([geometry]));
  const { points, lines, polygons } = parts(geometry);
  cached = {
    proj,
    pointsXY: points.map((pt) => proj.toXY(pt)),
    polygonsXY: polygons.map((rings) =>
      rings.map((ring) => ring.map((pt) => proj.toXY(pt)))),
    segmentsXY: segmentsOf(geometry).map(([a, b]) => [proj.toXY(a), proj.toXY(b)]),
    hasPolygons: polygons.length > 0,
    purePolygon: polygons.length > 0 && lines.length === 0 && points.length === 0,
  };
  projectedCache.set(geometry, cached);
  return cached;
}

export function distancePointToGeometryMeters(point, geometry) {
  const view = projectedGeometry(geometry);
  const p = view.proj.toXY(point);
  for (const rings of view.polygonsXY) {
    if (pointInPolygonRings(p, rings)) return 0;
  }
  let best = Infinity;
  for (const pt of view.pointsXY) {
    best = Math.min(best, Math.hypot(p[0] - pt[0], p[1] - pt[1]));
  }
  for (const [a, b] of view.segmentsXY) {
    best = Math.min(best, pointSegDistXY(p, a, b));
  }
  return best === Infinity ? Infinity : round(best);
}

/** Signed distance to any geometry: +depth inside a polygon, else -distance. */
function signedDistanceMeters(point, geometry) {
  const view = projectedGeometry(geometry);
  if (!view.purePolygon) return -distancePointToGeometryMeters(point, geometry);
  const p = view.proj.toXY(point);
  let bestInsideDepth = null;
  let bestOutsideDist = Infinity;
  for (const rings of view.polygonsXY) {
    let boundaryDist = Infinity;
    for (const ring of rings) {
      for (let i = 1; i < ring.length; i += 1) {
        boundaryDist = Math.min(boundaryDist, pointSegDistXY(p, ring[i - 1], ring[i]));
      }
    }
    if (boundaryDist < 1e-9) return 0;
    if (pointInPolygonRings(p, rings)) {
      bestInsideDepth = Math.max(bestInsideDepth ?? 0, boundaryDist);
    } else {
      bestOutsideDist = Math.min(bestOutsideDist, boundaryDist);
    }
  }
  return bestInsideDepth !== null ? bestInsideDepth : -bestOutsideDist;
}

function pointOnGeometry(point, geometry, proj) {
  const { points, polygons } = parts(geometry);
  if (points.some((pt) => pt[0] === point[0] && pt[1] === point[1])) return true;
  for (const rings of polygons) {
    if (pointInPolygonRings(point, rings)) return true;
  }
  const p = proj.toXY(point);
  return segmentsOf(geometry).some(([a, b]) =>
    pointSegDistXY(p, proj.toXY(a), proj.toXY(b)) < 1e-7);
}

export function jsIntersects(a, b) {
  const proj = projector(...geometryOrigin([a, b]));
  for (const pt of geometryPositions(a)) if (pointOnGeometry(pt, b, proj)) return true;
  for (const pt of geometryPositions(b)) if (pointOnGeometry(pt, a, proj)) return true;
  const segsB = segmentsOf(b).map(([p, q]) => [proj.toXY(p), proj.toXY(q)]);
  for (const [p, q] of segmentsOf(a)) {
    const pXY = proj.toXY(p);
    const qXY = proj.toXY(q);
    for (const [c, d] of segsB) {
      if (segmentsCrossXY(pXY, qXY, c, d)) return true;
    }
  }
  return false;
}

/**
 * Approximate contains: every vertex and edge midpoint of b must lie in
 * a (boundary counts), and b must not poke out between samples for the
 * common convex-ish cases. PostGIS ST_Contains is exact in production.
 */
export function jsContains(a, b) {
  const proj = projector(...geometryOrigin([a, b]));
  const probes = [...geometryPositions(b)];
  for (const [p, q] of segmentsOf(b)) {
    probes.push([(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]);
  }
  if (!probes.length) return false;
  return probes.every((pt) => pointOnGeometry(pt, a, proj));
}

export function jsDistanceMeters(a, b) {
  if (jsIntersects(a, b)) return 0;
  const proj = projector(...geometryOrigin([a, b]));
  let best = Infinity;
  const ptsA = geometryPositions(a);
  const ptsB = geometryPositions(b);
  const segsA = segmentsOf(a).map(([p, q]) => [proj.toXY(p), proj.toXY(q)]);
  const segsB = segmentsOf(b).map(([p, q]) => [proj.toXY(p), proj.toXY(q)]);
  for (const pt of ptsA) best = Math.min(best, distancePointToGeometryMeters(pt, b));
  for (const pt of ptsB) best = Math.min(best, distancePointToGeometryMeters(pt, a));
  for (const [p, q] of segsA) {
    for (const [c, d] of segsB) best = Math.min(best, segSegDistXY(p, q, c, d));
  }
  return best === Infinity ? Infinity : round(best);
}

// ---- Marching squares over a signed-distance field (overlay approx) ----

function marchingSquares(field, bboxLngLat, proj, maxCells) {
  const [minX, minY] = proj.toXY([bboxLngLat[0], bboxLngLat[1]]);
  const [maxX, maxY] = proj.toXY([bboxLngLat[2], bboxLngLat[3]]);
  const spanX = Math.max(maxX - minX, 1);
  const spanY = Math.max(maxY - minY, 1);
  const cell = Math.max(spanX, spanY) / maxCells;
  const nx = Math.max(8, Math.ceil(spanX / cell));
  const ny = Math.max(8, Math.ceil(spanY / cell));
  const dx = spanX / nx;
  const dy = spanY / ny;
  const values = new Float64Array((nx + 1) * (ny + 1));
  for (let j = 0; j <= ny; j += 1) {
    for (let i = 0; i <= nx; i += 1) {
      values[j * (nx + 1) + i] = field(minX + i * dx, minY + j * dy);
    }
  }
  const at = (i, j) => values[j * (nx + 1) + i];
  const interp = (x1, y1, v1, x2, y2, v2) => {
    const t = v1 === v2 ? 0.5 : v1 / (v1 - v2);
    return [x1 + (x2 - x1) * t, y1 + (y2 - y1) * t];
  };
  const segments = [];
  for (let j = 0; j < ny; j += 1) {
    for (let i = 0; i < nx; i += 1) {
      const x0 = minX + i * dx;
      const y0 = minY + j * dy;
      const x1 = x0 + dx;
      const y1 = y0 + dy;
      // Corners: BL, BR, TR, TL. Edges: bottom, right, top, left.
      const v = [at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)];
      let code = 0;
      v.forEach((value, idx) => { if (value >= 0) code |= (1 << idx); });
      if (code === 0 || code === 15) continue;
      const edgePoint = [
        () => interp(x0, y0, v[0], x1, y0, v[1]),
        () => interp(x1, y0, v[1], x1, y1, v[2]),
        () => interp(x0, y1, v[3], x1, y1, v[2]),
        () => interp(x0, y0, v[0], x0, y1, v[3]),
      ];
      // Segment edge pairs per case (complement cases share the pairs).
      const table = {
        1: [[3, 0]], 2: [[0, 1]], 3: [[3, 1]], 4: [[1, 2]],
        6: [[0, 2]], 7: [[3, 2]], 8: [[2, 3]], 9: [[0, 2]],
        11: [[1, 2]], 12: [[3, 1]], 13: [[0, 1]], 14: [[3, 0]],
      };
      let pairs = table[code];
      if (code === 5 || code === 10) {
        const centreInside = (v[0] + v[1] + v[2] + v[3]) / 4 >= 0;
        // Saddle: connect so the inside region follows the centre sign.
        pairs = (code === 5) === centreInside
          ? [[3, 2], [0, 1]]
          : [[3, 0], [1, 2]];
      }
      for (const [e1, e2] of pairs ?? []) {
        segments.push([edgePoint[e1](), edgePoint[e2]()]);
      }
    }
  }
  return stitchRings(segments, proj);
}

function stitchRings(segments, proj) {
  const keyOf = ([x, y]) => `${Math.round(x * 1000)},${Math.round(y * 1000)}`;
  const byEndpoint = new Map();
  segments.forEach((seg, idx) => {
    for (const end of seg) {
      const k = keyOf(end);
      if (!byEndpoint.has(k)) byEndpoint.set(k, []);
      byEndpoint.get(k).push(idx);
    }
  });
  const used = new Array(segments.length).fill(false);
  const rings = [];
  for (let s = 0; s < segments.length; s += 1) {
    if (used[s]) continue;
    used[s] = true;
    const ring = [segments[s][0], segments[s][1]];
    for (let guard = 0; guard <= segments.length; guard += 1) {
      const tail = ring[ring.length - 1];
      if (ring.length > 2 && keyOf(tail) === keyOf(ring[0])) break;
      const next = (byEndpoint.get(keyOf(tail)) ?? []).find((idx) => !used[idx]);
      if (next === undefined) break;
      used[next] = true;
      const [p, q] = segments[next];
      ring.push(keyOf(p) === keyOf(tail) ? q : p);
    }
    if (ring.length >= 4 && keyOf(ring[ring.length - 1]) === keyOf(ring[0])) {
      rings.push(ring.map((pt) => proj.toLngLat(pt)));
    }
  }
  // Classify outer rings vs holes by signed area; attach holes.
  const signedArea = (ring) => {
    let sum = 0;
    for (let i = 0; i < ring.length - 1; i += 1) {
      sum += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
    }
    return sum / 2;
  };
  const outers = [];
  const holes = [];
  for (const ring of rings) {
    if (Math.abs(signedArea(ring)) < 1e-12) continue;
    (signedArea(ring) > 0 ? outers : holes).push(ring);
  }
  // Marching-squares segment direction is not guaranteed; if every ring
  // came out one way, treat the largest as outer(s) by containment.
  const polygons = [];
  if (outers.length === 0 && holes.length) {
    // All rings wound the same way: nesting depth decides.
    const sorted = [...holes].sort((r1, r2) =>
      Math.abs(signedArea(r2)) - Math.abs(signedArea(r1)));
    for (const ring of sorted) {
      const depth = sorted.filter((other) =>
        other !== ring && pointInRing(ring[0], other)).length;
      if (depth % 2 === 0) polygons.push([ring]);
      else {
        const host = polygons.find((poly) => pointInRing(ring[0], poly[0]));
        if (host) host.push(ring);
      }
    }
    return polygons;
  }
  for (const outer of outers) polygons.push([outer]);
  for (const hole of holes) {
    const host = polygons.find((poly) => pointInRing(hole[0], poly[0]));
    if (host) host.push(hole);
    else polygons.push([hole]); // orphan hole ring: keep as its own polygon
  }
  return polygons;
}

function polygonsToGeometry(polygons) {
  const valid = polygons.filter((poly) => poly[0]?.length >= 4);
  if (!valid.length) return null;
  if (valid.length === 1) return { type: 'Polygon', coordinates: valid[0] };
  return { type: 'MultiPolygon', coordinates: valid };
}

function expandBbox(bbox, meters, proj) {
  const dLng = meters / proj.kx;
  const dLat = meters / proj.ky;
  return [
    Math.max(-180, bbox[0] - dLng), Math.max(-90, bbox[1] - dLat),
    Math.min(180, bbox[2] + dLng), Math.min(90, bbox[3] + dLat),
  ];
}

function gridCellsFor(geometries) {
  const segCount = geometries.reduce((n, g) => n + segmentsOf(g).length, 0);
  if (segCount <= 60) return 220;
  return Math.max(48, Math.min(220, Math.floor(Math.sqrt(3_000_000 / segCount))));
}

/**
 * JS overlay: op in buffer/union/intersection/difference.
 * Returns a Polygon/MultiPolygon geometry or null (empty result).
 */
export function jsOverlay(op, a, b, distanceMeters = 0) {
  const geometries = b ? [a, b] : [a];
  const proj = projector(...geometryOrigin(geometries));
  const fieldOf = (geom) => (x, y) =>
    signedDistanceMeters(proj.toLngLat([x, y]), geom);
  let field;
  let bbox;
  const bboxA = geometryBbox(a);
  if (op === 'buffer') {
    if (distanceMeters === 0) return a;
    const fa = fieldOf(a);
    field = (x, y) => fa(x, y) + distanceMeters;
    bbox = expandBbox(bboxA, Math.abs(distanceMeters) * 1.05 + 10, proj);
  } else {
    const fa = fieldOf(a);
    const fb = fieldOf(b);
    const bboxB = geometryBbox(b);
    if (op === 'union') {
      field = (x, y) => Math.max(fa(x, y), fb(x, y));
      bbox = [Math.min(bboxA[0], bboxB[0]), Math.min(bboxA[1], bboxB[1]),
        Math.max(bboxA[2], bboxB[2]), Math.max(bboxA[3], bboxB[3])];
    } else if (op === 'intersection') {
      field = (x, y) => Math.min(fa(x, y), fb(x, y));
      bbox = [Math.max(bboxA[0], bboxB[0]), Math.max(bboxA[1], bboxB[1]),
        Math.min(bboxA[2], bboxB[2]), Math.min(bboxA[3], bboxB[3])];
      if (bbox[0] > bbox[2] || bbox[1] > bbox[3]) return null;
    } else { // difference
      field = (x, y) => Math.min(fa(x, y), -fb(x, y));
      bbox = bboxA;
    }
    bbox = expandBbox(bbox, 5, proj);
  }
  const polygons = marchingSquares(field, bbox, proj, gridCellsFor(geometries));
  return polygonsToGeometry(polygons);
}

/**
 * Buffer-union of many line geometries (isochrone reachable edges) via a
 * capped distance field with a segment grid index. Approximation is
 * explicit in the API note; production uses ST_Union(ST_Buffer(...)).
 */
export function jsBufferUnionOfLines(lineCoordsList, bufferMeters) {
  const allPoints = lineCoordsList.flat();
  if (!allPoints.length) return null;
  const bbox = geometryBbox({ type: 'MultiLineString', coordinates: lineCoordsList });
  const proj = projector((bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2);
  const segments = [];
  for (const line of lineCoordsList) {
    for (let i = 1; i < line.length; i += 1) {
      segments.push([proj.toXY(line[i - 1]), proj.toXY(line[i])]);
    }
  }
  const cellSize = Math.max(bufferMeters, 25);
  const index = new Map();
  segments.forEach((seg, idx) => {
    const minCx = Math.floor((Math.min(seg[0][0], seg[1][0]) - bufferMeters) / cellSize);
    const maxCx = Math.floor((Math.max(seg[0][0], seg[1][0]) + bufferMeters) / cellSize);
    const minCy = Math.floor((Math.min(seg[0][1], seg[1][1]) - bufferMeters) / cellSize);
    const maxCy = Math.floor((Math.max(seg[0][1], seg[1][1]) + bufferMeters) / cellSize);
    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cy = minCy; cy <= maxCy; cy += 1) {
        const k = `${cx},${cy}`;
        if (!index.has(k)) index.set(k, []);
        index.get(k).push(idx);
      }
    }
  });
  const field = (x, y) => {
    const bucket = index.get(`${Math.floor(x / cellSize)},${Math.floor(y / cellSize)}`) ?? [];
    let best = Infinity;
    for (const idx of bucket) {
      best = Math.min(best, pointSegDistXY([x, y], segments[idx][0], segments[idx][1]));
      if (best === 0) break;
    }
    return bufferMeters - best; // -Infinity far away: sign still correct
  };
  const domain = expandBbox(bbox, bufferMeters * 1.05 + 10, proj);
  return polygonsToGeometry(marchingSquares(field, domain, proj, 200));
}

/** Circle polygon around a point (isochrone fallback / tiny buffers). */
export function circlePolygon(point, radiusMeters, steps = 48) {
  const proj = projector(point[0], point[1]);
  const [cx, cy] = proj.toXY(point);
  const ring = [];
  for (let i = 0; i <= steps; i += 1) {
    const angle = (i / steps) * Math.PI * 2;
    ring.push(proj.toLngLat([
      cx + radiusMeters * Math.cos(angle),
      cy + radiusMeters * Math.sin(angle),
    ]));
  }
  return { type: 'Polygon', coordinates: [ring] };
}

// ---- Road network graph ----

export const ROAD_SNAP_METERS = 10;
export const DEFAULT_SPEED_KMH = 30;

class UnionFind {
  constructor(n) { this.parent = Array.from({ length: n }, (_, i) => i); }
  find(x) {
    let root = x;
    while (this.parent[root] !== root) root = this.parent[root];
    while (this.parent[x] !== root) { const next = this.parent[x]; this.parent[x] = root; x = next; }
    return root;
  }
  union(a, b) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
  }
}

/**
 * Build a routable graph from validated LineString features
 * [{coordinates, properties}]. Endpoints within snapMeters merge into
 * one node; lines are also split where an intermediate vertex coincides
 * with another line's endpoint node. Crossings without a shared vertex
 * are NOT connected (no planarization) — stated in the API note.
 * Edge weight: durationSeconds, else cost (seconds-equivalent), else
 * length / speedKmh (default 30). oneway true/1/"yes" keeps the drawn
 * direction only; oneway -1 reverses it.
 */
export function buildRoadGraph(lines, { snapMeters = ROAD_SNAP_METERS } = {}) {
  const endpoints = [];
  lines.forEach((line, lineIdx) => {
    endpoints.push({ pos: line.coordinates[0], lineIdx, end: 0 });
    endpoints.push({ pos: line.coordinates[line.coordinates.length - 1], lineIdx, end: 1 });
  });
  const uf = new UnionFind(endpoints.length);
  // Grid hash in a fixed local projection around the first endpoint.
  const origin = endpoints[0]?.pos ?? [0, 0];
  const proj = projector(origin[0], origin[1]);
  const grid = new Map();
  endpoints.forEach((ep, idx) => {
    const [x, y] = proj.toXY(ep.pos);
    ep.xy = [x, y];
    const cx = Math.floor(x / snapMeters);
    const cy = Math.floor(y / snapMeters);
    for (let gx = cx - 1; gx <= cx + 1; gx += 1) {
      for (let gy = cy - 1; gy <= cy + 1; gy += 1) {
        for (const other of grid.get(`${gx},${gy}`) ?? []) {
          const [ox, oy] = endpoints[other].xy;
          if (Math.hypot(x - ox, y - oy) <= snapMeters) uf.union(idx, other);
        }
      }
    }
    const k = `${cx},${cy}`;
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(idx);
  });

  const clusters = new Map(); // root -> [endpointIdx]
  endpoints.forEach((ep, idx) => {
    const root = uf.find(idx);
    if (!clusters.has(root)) clusters.set(root, []);
    clusters.get(root).push(idx);
  });
  const nodes = [];
  const nodeIdByRoot = new Map();
  for (const [root, members] of clusters) {
    const id = `n${nodes.length}`;
    nodeIdByRoot.set(root, id);
    const lng = members.reduce((s, i) => s + endpoints[i].pos[0], 0) / members.length;
    const lat = members.reduce((s, i) => s + endpoints[i].pos[1], 0) / members.length;
    nodes.push({ id, position: [round7(lng), round7(lat)] });
  }
  const endpointNode = endpoints.map((ep, idx) => nodeIdByRoot.get(uf.find(idx)));

  // Node lookup for splitting lines at intermediate vertices.
  const nodeGrid = new Map();
  for (const node of nodes) {
    const [x, y] = proj.toXY(node.position);
    node.xy = [x, y];
    const k = `${Math.floor(x / snapMeters)},${Math.floor(y / snapMeters)}`;
    if (!nodeGrid.has(k)) nodeGrid.set(k, []);
    nodeGrid.get(k).push(node);
  }
  const nodeAtVertex = (pos) => {
    const [x, y] = proj.toXY(pos);
    const cx = Math.floor(x / snapMeters);
    const cy = Math.floor(y / snapMeters);
    let best = null;
    let bestDist = snapMeters;
    for (let gx = cx - 1; gx <= cx + 1; gx += 1) {
      for (let gy = cy - 1; gy <= cy + 1; gy += 1) {
        for (const node of nodeGrid.get(`${gx},${gy}`) ?? []) {
          const d = Math.hypot(x - node.xy[0], y - node.xy[1]);
          if (d <= bestDist) { best = node; bestDist = d; }
        }
      }
    }
    return best;
  };

  const edges = [];
  lines.forEach((line, lineIdx) => {
    const coords = line.coordinates;
    const startNode = endpointNode[lineIdx * 2];
    const endNode = endpointNode[lineIdx * 2 + 1];
    const splitAt = [0];
    for (let i = 1; i < coords.length - 1; i += 1) {
      if (nodeAtVertex(coords[i])) splitAt.push(i);
    }
    splitAt.push(coords.length - 1);
    const totalLength = lineLengthMeters(coords);
    const props = line.properties ?? {};
    for (let s = 0; s < splitAt.length - 1; s += 1) {
      const slice = coords.slice(splitAt[s], splitAt[s + 1] + 1);
      if (slice.length < 2) continue;
      const lengthMeters = lineLengthMeters(slice);
      if (lengthMeters <= 0) continue;
      const fromNode = s === 0 ? startNode : nodeAtVertex(slice[0]).id;
      const toNode = s === splitAt.length - 2 ? endNode : nodeAtVertex(slice[slice.length - 1]).id;
      const fraction = totalLength > 0 ? lengthMeters / totalLength : 1;
      const speedKmh = Number(props.speedKmh) > 0 ? Number(props.speedKmh) : DEFAULT_SPEED_KMH;
      let durationSeconds;
      if (Number(props.durationSeconds) > 0) durationSeconds = Number(props.durationSeconds) * fraction;
      else if (Number(props.cost) > 0) durationSeconds = Number(props.cost) * fraction;
      else durationSeconds = (lengthMeters * 3.6) / speedKmh;
      const onewayRaw = props.oneway;
      let oneway = false;
      let source = fromNode;
      let target = toNode;
      let geometry = { type: 'LineString', coordinates: slice };
      if (onewayRaw === true || onewayRaw === 1 || onewayRaw === 'yes' || onewayRaw === 'true') {
        oneway = true;
      } else if (onewayRaw === -1 || onewayRaw === '-1') {
        oneway = true;
        source = toNode;
        target = fromNode;
        geometry = { type: 'LineString', coordinates: [...slice].reverse() };
      }
      edges.push({
        id: `e${edges.length}`,
        source, target, oneway,
        name: typeof props.name === 'string' ? props.name : null,
        lengthMeters: round(lengthMeters, 2),
        durationSeconds: round(durationSeconds, 3),
        cost: round(durationSeconds, 3),
        geometry,
        properties: props,
      });
    }
  });

  // Connected components (undirected) + isolated edges.
  const nodeIndex = new Map(nodes.map((n, i) => [n.id, i]));
  const componentUf = new UnionFind(nodes.length);
  for (const edge of edges) {
    componentUf.union(nodeIndex.get(edge.source), nodeIndex.get(edge.target));
  }
  const componentEdgeCount = new Map();
  for (const edge of edges) {
    const root = componentUf.find(nodeIndex.get(edge.source));
    componentEdgeCount.set(root, (componentEdgeCount.get(root) ?? 0) + 1);
  }
  const componentCount = new Set(nodes.map((n, i) => componentUf.find(i))).size;
  const isolatedEdgeCount = edges.filter((edge) =>
    componentEdgeCount.get(componentUf.find(nodeIndex.get(edge.source))) === 1).length;

  return {
    nodes: nodes.map(({ id, position }) => ({ id, position })),
    edges,
    stats: {
      edgeCount: edges.length,
      nodeCount: nodes.length,
      componentCount,
      isolatedEdgeCount,
    },
  };
}

export function nearestNode(nodes, point) {
  let best = null;
  let bestDist = Infinity;
  for (const node of nodes) {
    const d = haversineMeters(point, node.position);
    if (d < bestDist) { best = node; bestDist = d; }
  }
  return best ? { node: best, distanceMeters: round(bestDist, 1) } : null;
}

/** Dijkstra over durationSeconds. Returns {dist, prev} Maps keyed by node id. */
export function dijkstra(nodes, edges, startId) {
  const adjacency = new Map(nodes.map((n) => [n.id, []]));
  for (const edge of edges) {
    adjacency.get(edge.source)?.push({ to: edge.target, edge });
    if (!edge.oneway) adjacency.get(edge.target)?.push({ to: edge.source, edge });
  }
  const dist = new Map([[startId, 0]]);
  const prev = new Map(); // nodeId -> {from, edge}
  const heap = [[0, startId]];
  const push = (item) => {
    heap.push(item);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = Math.floor((i - 1) / 2);
      if (heap[parent][0] <= heap[i][0]) break;
      [heap[parent], heap[i]] = [heap[i], heap[parent]];
      i = parent;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const left = i * 2 + 1;
        const right = left + 1;
        let smallest = i;
        if (left < heap.length && heap[left][0] < heap[smallest][0]) smallest = left;
        if (right < heap.length && heap[right][0] < heap[smallest][0]) smallest = right;
        if (smallest === i) break;
        [heap[smallest], heap[i]] = [heap[i], heap[smallest]];
        i = smallest;
      }
    }
    return top;
  };
  while (heap.length) {
    const [d, nodeId] = pop();
    if (d > (dist.get(nodeId) ?? Infinity)) continue;
    for (const { to, edge } of adjacency.get(nodeId) ?? []) {
      const next = d + edge.durationSeconds;
      if (next < (dist.get(to) ?? Infinity)) {
        dist.set(to, next);
        prev.set(to, { from: nodeId, edge });
        push([next, to]);
      }
    }
  }
  return { dist, prev };
}

/** Reconstruct a route; returns null when unreachable. */
export function reconstructRoute(prev, startId, endId) {
  if (startId === endId) return { nodeIds: [startId], edges: [] };
  if (!prev.has(endId)) return null;
  const nodeIds = [endId];
  const edges = [];
  let current = endId;
  while (current !== startId) {
    const step = prev.get(current);
    if (!step) return null;
    edges.unshift({ edge: step.edge, from: step.from, to: current });
    current = step.from;
    nodeIds.unshift(current);
  }
  return { nodeIds, edges };
}

export function routeGeometry(routeEdges) {
  const coords = [];
  for (const { edge, from } of routeEdges) {
    const line = edge.geometry.coordinates;
    const oriented = edge.source === from ? line : [...line].reverse();
    for (const pos of oriented) {
      const last = coords[coords.length - 1];
      if (!last || last[0] !== pos[0] || last[1] !== pos[1]) coords.push(pos);
    }
  }
  return { type: 'LineString', coordinates: coords };
}

/** Edges fully traversable within maxSeconds from the Dijkstra tree. */
export function reachableEdges(edges, dist, maxSeconds) {
  return edges.filter((edge) => {
    const fromSource = dist.get(edge.source);
    if (fromSource !== undefined && fromSource + edge.durationSeconds <= maxSeconds) return true;
    if (!edge.oneway) {
      const fromTarget = dist.get(edge.target);
      if (fromTarget !== undefined && fromTarget + edge.durationSeconds <= maxSeconds) return true;
    }
    return false;
  });
}

// ---- Geofence state machine ----

/**
 * One sample through the fence state machine. Pure function; the store
 * persists the returned state and event (state table = restart safety:
 * a confirmed inside/outside is never re-emitted after a restart).
 *
 * state: {status: unknown|inside|outside, pendingStatus, pendingSince,
 *         lastSampleAt, lastPosition}
 * fence: {hysteresisMeters, minDwellSeconds}
 * sample: {lngLat, at (ISO)}
 * classification: {inside, signedDistanceMeters}
 * gapThresholdSeconds: sampling gap beyond this spanning a crossing
 *   yields an "uncertain" event (crossing time unknown, not fabricated).
 *
 * Hysteresis: entering requires depth >= hysteresisMeters inside the
 * fence; leaving requires distance >= hysteresisMeters outside it
 * (0 disables). Dwell: a transition must be observed continuously for
 * minDwellSeconds of sample time before the enter/exit event fires at
 * the confirming sample; returning early cancels the pending move.
 * Initial establishment: first known outside is silent; first inside
 * (after dwell) fires enter.
 */
export function evaluateGeofenceSample(state, fence, sample, classification, gapThresholdSeconds) {
  const hysteresis = fence.hysteresisMeters ?? 10;
  const minDwell = fence.minDwellSeconds ?? 0;
  const { inside, signedDistanceMeters: signed } = classification;
  const next = { ...state };
  let event = null;

  let target;
  if (state.status === 'inside') {
    target = !inside && (hysteresis === 0 || -signed >= hysteresis) ? 'outside' : 'inside';
  } else if (state.status === 'outside') {
    target = inside && (hysteresis === 0 || signed >= hysteresis) ? 'inside' : 'outside';
  } else { // unknown
    if (!inside) target = 'outside';
    else if (hysteresis === 0 || signed >= hysteresis) target = 'inside';
    else target = 'unknown'; // shallow inside: not yet established
  }

  const prevAtMs = state.lastSampleAt ? Date.parse(state.lastSampleAt) : null;
  const atMs = Date.parse(sample.at);
  const gapSeconds = prevAtMs === null ? null : (atMs - prevAtMs) / 1000;
  const crossedDuringGap = gapSeconds !== null && gapSeconds > gapThresholdSeconds &&
    state.status !== 'unknown' && target !== state.status && target !== 'unknown';

  if (crossedDuringGap) {
    event = {
      type: 'uncertain',
      at: sample.at,
      position: sample.lngLat,
      fromStatus: state.status,
      toStatus: target,
      gapSeconds: round(gapSeconds, 1),
      reason: 'sampling_gap_crossing',
      note: 'The track crossed the fence during a sampling gap longer than ' +
        'the threshold; the crossing time is unknown and was not interpolated.',
    };
    next.status = target;
    next.pendingStatus = null;
    next.pendingSince = null;
  } else if (target === state.status) {
    next.pendingStatus = null;
    next.pendingSince = null;
  } else if (target === 'unknown') {
    // Shallow inside while unestablished: stay unknown, no pending.
    next.pendingStatus = null;
    next.pendingSince = null;
  } else if (state.status === 'unknown' && target === 'outside') {
    next.status = 'outside';
    next.pendingStatus = null;
    next.pendingSince = null;
  } else {
    // Candidate transition (enter or exit), subject to dwell.
    if (next.pendingStatus !== target) {
      next.pendingStatus = target;
      next.pendingSince = sample.at;
    }
    const dwellSeconds = (atMs - Date.parse(next.pendingSince)) / 1000;
    if (dwellSeconds >= minDwell) {
      event = {
        type: target === 'inside' ? 'enter' : 'exit',
        at: sample.at,
        position: sample.lngLat,
        fromStatus: state.status,
        toStatus: target,
        since: next.pendingSince,
        ...(gapSeconds !== null && gapSeconds > gapThresholdSeconds
          ? { gapSeconds: round(gapSeconds, 1) }
          : {}),
      };
      next.status = target;
      next.pendingStatus = null;
      next.pendingSince = null;
    }
  }

  next.lastSampleAt = sample.at;
  next.lastPosition = sample.lngLat;
  return { state: next, event };
}

export const INITIAL_GEOFENCE_STATE = Object.freeze({
  status: 'unknown', pendingStatus: null, pendingSince: null,
  lastSampleAt: null, lastPosition: null,
});
