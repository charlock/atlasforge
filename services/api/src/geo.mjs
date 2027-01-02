/**
 * Pure-JS geometry validation + statistical aggregation.
 *
 * Used by the MemoryStore (dev mode) and by request validation in both
 * modes. In production the PgStore additionally enforces ST_IsValid and
 * runs aggregation in PostGIS (ST_ClusterDBSCAN / ST_SnapToGrid); the JS
 * implementations here follow the same statistical definition (feature
 * centroids, Web-Mercator metres) so dev results are comparable, not a
 * different口径. Coordinates are WGS84 [lng, lat] everywhere (D1).
 */

import { cellToBoundary, cellToLatLng, latLngToCell } from 'h3-js';

export const GEOMETRY_TYPES = ['Point', 'LineString', 'Polygon',
  'MultiPoint', 'MultiLineString', 'MultiPolygon'];

const LAYER_GEOMETRY_KINDS = {
  point: ['Point', 'MultiPoint'],
  line: ['LineString', 'MultiLineString'],
  polygon: ['Polygon', 'MultiPolygon'],
  mixed: GEOMETRY_TYPES,
};

export function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function checkPosition(pos) {
  if (!Array.isArray(pos) || pos.length < 2) return 'position must be [lng, lat]';
  const [lng, lat] = pos;
  if (typeof lng !== 'number' || typeof lat !== 'number' ||
      !Number.isFinite(lng) || !Number.isFinite(lat)) {
    return 'coordinates must be finite numbers';
  }
  if (lng < -180 || lng > 180) return `longitude ${lng} out of range [-180, 180]`;
  if (lat < -90 || lat > 90) return `latitude ${lat} out of range [-90, 90]`;
  return null;
}

function checkLine(coords, minPoints, label) {
  if (!Array.isArray(coords) || coords.length < minPoints) {
    return `${label} must contain at least ${minPoints} positions`;
  }
  for (const pos of coords) {
    const err = checkPosition(pos);
    if (err) return err;
  }
  return null;
}

function segmentsIntersect(a, b, c, d) {
  const orient = (p, q, r) =>
    Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  const onSegment = (p, q, r) =>
    Math.min(p[0], r[0]) <= q[0] && q[0] <= Math.max(p[0], r[0]) &&
    Math.min(p[1], r[1]) <= q[1] && q[1] <= Math.max(p[1], r[1]);
  const o1 = orient(a, b, c); const o2 = orient(a, b, d);
  const o3 = orient(c, d, a); const o4 = orient(c, d, b);
  if (o1 !== o2 && o3 !== o4) return true;
  return (o1 === 0 && onSegment(a, c, b)) || (o2 === 0 && onSegment(a, d, b)) ||
    (o3 === 0 && onSegment(c, a, d)) || (o4 === 0 && onSegment(c, b, d));
}

/** Simple-polygon check for one ring. O(n^2); rings above the cap are left
 *  to PostGIS ST_IsValid in production (dev mode notes this limitation). */
function ringSelfIntersects(ring) {
  const pts = ring.slice(0, -1); // drop closing duplicate
  if (pts.length > 600) return false;
  for (let i = 0; i < pts.length; i += 1) {
    const a = pts[i]; const b = pts[(i + 1) % pts.length];
    for (let j = i + 1; j < pts.length; j += 1) {
      if (j === i + 1 || (i === 0 && j === pts.length - 1)) continue; // adjacent
      const c = pts[j]; const d = pts[(j + 1) % pts.length];
      if (segmentsIntersect(a, b, c, d)) return true;
    }
  }
  return false;
}

function checkPolygon(coords) {
  if (!Array.isArray(coords) || coords.length === 0) {
    return 'Polygon coordinates must be a non-empty array of rings';
  }
  for (let r = 0; r < coords.length; r += 1) {
    const ring = coords[r];
    const err = checkLine(ring, 4, `Polygon ring ${r}`);
    if (err) return err;
    const first = ring[0]; const last = ring[ring.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) {
      return `Polygon ring ${r} is not closed (first and last positions must match)`;
    }
    if (ringSelfIntersects(ring)) {
      return `Polygon ring ${r} self-intersects`;
    }
  }
  return null;
}

/**
 * Validate a GeoJSON geometry against the layer's geometryType.
 * Returns an error message string, or null when valid.
 */
export function validateGeometry(geometry, layerGeometryType = 'mixed') {
  if (!isPlainObject(geometry)) return 'geometry must be a GeoJSON geometry object';
  if (geometry.type === 'GeometryCollection') {
    return 'GeometryCollection is not supported; submit concrete geometry types';
  }
  if (!GEOMETRY_TYPES.includes(geometry.type)) {
    return `unsupported geometry type "${geometry.type}" (allowed: ${GEOMETRY_TYPES.join(', ')})`;
  }
  const allowed = LAYER_GEOMETRY_KINDS[layerGeometryType] ?? GEOMETRY_TYPES;
  if (!allowed.includes(geometry.type)) {
    return `geometry type ${geometry.type} does not match layer geometryType "${layerGeometryType}" (allowed: ${allowed.join(', ')})`;
  }
  const c = geometry.coordinates;
  switch (geometry.type) {
    case 'Point': return checkPosition(c);
    case 'MultiPoint': return checkLine(c, 1, 'MultiPoint');
    case 'LineString': return checkLine(c, 2, 'LineString');
    case 'MultiLineString': {
      if (!Array.isArray(c) || c.length === 0) return 'MultiLineString must contain at least one line';
      for (const line of c) { const e = checkLine(line, 2, 'MultiLineString part'); if (e) return e; }
      return null;
    }
    case 'Polygon': return checkPolygon(c);
    case 'MultiPolygon': {
      if (!Array.isArray(c) || c.length === 0) return 'MultiPolygon must contain at least one polygon';
      for (const poly of c) { const e = checkPolygon(poly); if (e) return e; }
      return null;
    }
    default: return 'unsupported geometry';
  }
}

/**
 * Layer schema validation. Two schema shapes are accepted (documented in
 * docs/API.md): {fields: [{name, type?, required?}]} and the JSON-Schema
 * subset {required: [...], properties: {name: {type}}}. Returns
 * {missing: [...], typeErrors: [{field, expected}]} — empty means valid.
 */
export function validatePropertiesAgainstSchema(schema, properties) {
  const missing = [];
  const typeErrors = [];
  if (!isPlainObject(schema)) return { missing, typeErrors };
  const props = isPlainObject(properties) ? properties : {};
  const fields = [];
  if (Array.isArray(schema.fields)) {
    for (const f of schema.fields) {
      if (isPlainObject(f) && typeof f.name === 'string') {
        fields.push({ name: f.name, type: f.type, required: f.required === true });
      }
    }
  }
  if (isPlainObject(schema.properties)) {
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    for (const [name, def] of Object.entries(schema.properties)) {
      if (!fields.some((f) => f.name === name)) {
        fields.push({ name, type: isPlainObject(def) ? def.type : undefined, required: required.has(name) });
      }
    }
  }
  if (Array.isArray(schema.required)) {
    for (const name of schema.required) {
      if (typeof name === 'string' && !fields.some((f) => f.name === name)) {
        fields.push({ name, required: true });
      }
    }
  }
  for (const field of fields) {
    const value = props[field.name];
    const absent = value === undefined || value === null || value === '';
    if (field.required && absent) { missing.push(field.name); continue; }
    if (absent || !field.type) continue;
    const ok = checkValueType(value, field.type);
    if (!ok) typeErrors.push({ field: field.name, expected: field.type });
  }
  return { missing, typeErrors };
}

function checkValueType(value, type) {
  switch (type) {
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'object': return isPlainObject(value);
    case 'array': return Array.isArray(value);
    default: return true; // unknown declared type: do not invent a rejection
  }
}

/** All positions of a geometry as [lng, lat] pairs. */
export function geometryPositions(geometry) {
  const out = [];
  const walk = (coords) => {
    if (!Array.isArray(coords)) return;
    if (typeof coords[0] === 'number' && typeof coords[1] === 'number') {
      out.push([coords[0], coords[1]]);
      return;
    }
    for (const part of coords) walk(part);
  };
  walk(geometry?.coordinates);
  return out;
}

export function geometryBbox(geometry) {
  const pts = geometryPositions(geometry);
  if (!pts.length) return null;
  let [minLng, minLat] = pts[0];
  let [maxLng, maxLat] = pts[0];
  for (const [lng, lat] of pts) {
    minLng = Math.min(minLng, lng); maxLng = Math.max(maxLng, lng);
    minLat = Math.min(minLat, lat); maxLat = Math.max(maxLat, lat);
  }
  return [minLng, minLat, maxLng, maxLat];
}

/** Vertex-average centroid (dev-mode approximation of ST_Centroid). */
export function geometryCentroid(geometry) {
  const pts = geometryPositions(geometry);
  if (!pts.length) return null;
  // For polygons the closing duplicate would bias the average; drop exact
  // consecutive duplicates, which also removes ring closures.
  const unique = pts.filter((p, i) => i === 0 || p[0] !== pts[i - 1][0] || p[1] !== pts[i - 1][1]);
  const sum = unique.reduce((acc, p) => [acc[0] + p[0], acc[1] + p[1]], [0, 0]);
  return [sum[0] / unique.length, sum[1] / unique.length];
}

const EARTH_R = 6378137;
export function toMercator([lng, lat]) {
  const x = EARTH_R * (lng * Math.PI / 180);
  const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const y = EARTH_R * Math.log(Math.tan(Math.PI / 4 + (clamped * Math.PI / 180) / 2));
  return [x, y];
}

const round6 = (n) => Math.round(n * 1e6) / 1e6;

function summarizeCluster(members) {
  // members: [{center:[lng,lat], bbox:[...]}]
  const center = [
    round6(members.reduce((s, m) => s + m.center[0], 0) / members.length),
    round6(members.reduce((s, m) => s + m.center[1], 0) / members.length),
  ];
  const bbox = [
    round6(Math.min(...members.map((m) => m.bbox[0]))),
    round6(Math.min(...members.map((m) => m.bbox[1]))),
    round6(Math.max(...members.map((m) => m.bbox[2]))),
    round6(Math.max(...members.map((m) => m.bbox[3]))),
  ];
  return { count: members.length, center, bbox };
}

/** Sort cluster summaries (count desc, then centre) and assign stable
 *  1-based ids. Shared by the JS aggregation and the PgStore SQL path so
 *  both stores return identically shaped, identically ordered clusters. */
export function finalizeClusterSummaries(summaries) {
  return summaries
    .map((s) => ({
      count: s.count,
      center: [round6(s.center[0]), round6(s.center[1])],
      bbox: s.bbox.map(round6),
    }))
    .sort((a, b) => b.count - a.count || a.center[0] - b.center[0] || a.center[1] - b.center[1])
    .map((cluster, i) => ({ id: i + 1, ...cluster }));
}

function finalizeClusters(groups) {
  return finalizeClusterSummaries(groups.map(summarizeCluster));
}

/**
 * Grid aggregation over feature centroids, cell size in Web-Mercator
 * metres — the JS equivalent of ST_SnapToGrid(ST_Transform(centroid,3857)).
 * features: [{geometry, ...}]. Returns {clusters, noiseCount: 0}.
 */
export function gridAggregate(features, cellSizeMeters) {
  const cells = new Map();
  for (const feature of features) {
    const center = geometryCentroid(feature.geometry);
    if (!center) continue;
    const [x, y] = toMercator(center);
    const key = `${Math.floor(x / cellSizeMeters)}:${Math.floor(y / cellSizeMeters)}`;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push({ center, bbox: geometryBbox(feature.geometry) });
  }
  return { clusters: finalizeClusters([...cells.values()]), noiseCount: 0 };
}

/**
 * DBSCAN over feature centroids, eps in Web-Mercator metres — the JS
 * equivalent of ST_ClusterDBSCAN(ST_Transform(centroid,3857), eps, min).
 * Noise points are counted in noiseCount and excluded from clusters,
 * matching PostGIS returning NULL cluster ids for noise.
 */
export function dbscanAggregate(features, epsMeters, minPoints) {
  const points = [];
  for (const feature of features) {
    const center = geometryCentroid(feature.geometry);
    if (!center) continue;
    points.push({ center, bbox: geometryBbox(feature.geometry), xy: toMercator(center) });
  }
  const n = points.length;
  const neighbors = points.map((p, i) => {
    const list = [];
    for (let j = 0; j < n; j += 1) {
      const dx = p.xy[0] - points[j].xy[0];
      const dy = p.xy[1] - points[j].xy[1];
      if (dx * dx + dy * dy <= epsMeters * epsMeters) list.push(j);
    }
    return list;
  });
  const label = new Array(n).fill(undefined); // undefined=unvisited, -1=noise
  let clusterId = 0;
  for (let i = 0; i < n; i += 1) {
    if (label[i] !== undefined) continue;
    if (neighbors[i].length < minPoints) { label[i] = -1; continue; }
    clusterId += 1;
    label[i] = clusterId;
    const queue = [...neighbors[i]];
    while (queue.length) {
      const j = queue.shift();
      if (label[j] === -1) label[j] = clusterId;
      if (label[j] !== undefined) continue;
      label[j] = clusterId;
      if (neighbors[j].length >= minPoints) queue.push(...neighbors[j]);
    }
  }
  const groups = new Map();
  let noiseCount = 0;
  points.forEach((p, i) => {
    if (label[i] === -1 || label[i] === undefined) { noiseCount += 1; return; }
    if (!groups.has(label[i])) groups.set(label[i], []);
    groups.get(label[i]).push(p);
  });
  return { clusters: finalizeClusters([...groups.values()]), noiseCount };
}

/**
 * H3 hexagon aggregation over feature centroids (h3-js, Apache-2.0).
 * Same centroid口径 as grid/dbscan; cell id + boundary polygon are
 * returned per cluster so the frontend can render true hexagons.
 * Note: this is application-layer h3-js over centroids fetched from
 * PostGIS, not the h3-pg database extension (not in the pinned image).
 */
export function h3Aggregate(features, resolution = 9) {
  const cells = new Map();
  for (const feature of features) {
    const center = geometryCentroid(feature.geometry);
    if (!center) continue;
    const cell = latLngToCell(center[1], center[0], resolution);
    if (!cells.has(cell)) cells.set(cell, []);
    cells.get(cell).push({ center, bbox: geometryBbox(feature.geometry) });
  }
  const clusters = [...cells.entries()].map(([cell, group]) => {
    const summary = summarizeCluster(group);
    const [lat, lng] = cellToLatLng(cell);
    return {
      ...summary,
      center: [round6(lng), round6(lat)],
      cell,
      boundary: cellToBoundary(cell, true).map(([x, y]) => [round6(x), round6(y)]),
    };
  }).sort((a, b) => b.count - a.count || a.cell.localeCompare(b.cell))
    .map((cluster, i) => ({ id: i + 1, ...cluster }));
  return { clusters, noiseCount: 0 };
}

export function aggregateFeatures(features, { method, cellSizeMeters = 1000, epsMeters = 500, minPoints = 3, resolution = 9 }) {
  if (method === 'dbscan') return dbscanAggregate(features, epsMeters, minPoints);
  if (method === 'h3') return h3Aggregate(features, resolution);
  return gridAggregate(features, cellSizeMeters);
}
