/**
 * Phase-2 store methods, installed onto MemoryStore and PgStore
 * prototypes (see bottom of store.mjs). Same interface, same semantics:
 * tenant-scoped everywhere, cross-tenant rows indistinguishable from
 * missing rows (null -> handler answers 404).
 *
 * Production topology runs in PostGIS (ST_Contains/ST_Buffer/ST_Union/
 * ST_DWithin on geography metres). Dev-memory runs the JS equivalents
 * from topology.mjs and the handler labels them js-approx. Road routing
 * is backend Dijkstra in both modes (no pgRouting in the deployed
 * PostGIS image); the graph is stored whole per network version.
 *
 * Track ingestion is one unit: points are stored as reported (never
 * interpolated), gaps are measured between real samples, and the
 * geofence state machine (topology.mjs) reads/writes geofence_states
 * so a restart never re-emits a confirmed enter/exit. PgStore does it
 * in a single transaction with row locks; MemoryStore's critical
 * section contains no awaits, so it is atomic in-process.
 */

import { HttpError } from './errors.mjs';
import { geometryBbox } from './geo.mjs';
import {
  INITIAL_GEOFENCE_STATE,
  classifyPointInPolygon,
  distancePointToGeometryMeters,
  evaluateGeofenceSample,
  jsContains,
  jsDistanceMeters,
  jsIntersects,
  jsOverlay,
} from './topology.mjs';

const nowIso = () => new Date().toISOString();
const clone = (v) => (v === undefined ? undefined : structuredClone(v));
const isUuid = (v) => typeof v === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

function graphBbox(edges) {
  let bbox = null;
  for (const edge of edges) {
    const b = geometryBbox(edge.geometry);
    if (!b) continue;
    bbox = bbox
      ? [Math.min(bbox[0], b[0]), Math.min(bbox[1], b[1]),
        Math.max(bbox[2], b[2]), Math.max(bbox[3], b[3])]
      : b;
  }
  return bbox;
}

function networkSummary(row) {
  return {
    id: row.id,
    name: row.name,
    source: row.source ?? null,
    edgeCount: Number(row.edgeCount),
    nodeCount: Number(row.nodeCount),
    componentCount: Number(row.componentCount),
    isolatedEdgeCount: Number(row.isolatedEdgeCount),
    bbox: clone(row.bbox ?? null),
    note: row.note ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function publicGeofence(row) {
  return {
    id: row.id, name: row.name, geometry: clone(row.geometry),
    hysteresisMeters: Number(row.hysteresisMeters),
    minDwellSeconds: Number(row.minDwellSeconds),
    enabled: row.enabled, version: row.version,
    createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

function publicTrack(row) {
  return {
    id: row.id, name: row.name ?? null, subjectId: row.subjectId ?? null,
    pointCount: Number(row.pointCount ?? 0),
    lastPosition: clone(row.lastPosition ?? null),
    lastAt: row.lastAt ?? null,
    createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

function publicEvent(row) {
  return {
    id: String(row.id),
    type: row.type,
    trackId: row.trackId,
    geofenceId: row.geofenceId ?? null,
    geofenceName: row.geofenceName ?? null,
    at: row.at,
    position: clone(row.position),
    ...(clone(row.payload ?? {})),
    createdAt: row.createdAt,
  };
}

function publicCategory(row, resourceCount) {
  return {
    id: row.id, name: row.name, fields: clone(row.fields ?? []),
    icon: row.icon ?? null,
    detailCard: clone(row.detailCard ?? null),
    filters: clone(row.filters ?? null),
    version: row.version,
    resourceCount: Number(resourceCount ?? row.resourceCount ?? 0),
    createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

function publicResource(row) {
  return {
    id: row.id, categoryId: row.categoryId, name: row.name,
    position: clone(row.position),
    geometry: clone(row.geometry ?? null),
    properties: clone(row.properties ?? {}),
    version: row.version,
    createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

/** Gaps between consecutive real samples (never interpolated). */
function computeGaps(previousAt, positions, gapThresholdSeconds) {
  const gaps = [];
  let prev = previousAt;
  for (const pos of positions) {
    if (prev) {
      const delta = (Date.parse(pos.at) - Date.parse(prev)) / 1000;
      if (delta > gapThresholdSeconds) {
        gaps.push({
          fromAt: prev, toAt: pos.at,
          durationSeconds: Math.round(delta * 10) / 10,
        });
      }
    }
    if (!prev || pos.at > prev) prev = pos.at;
  }
  return gaps;
}

function eventPayload(event) {
  const { type, at, position, ...rest } = event;
  return rest;
}

// ============================ MemoryStore ============================

export function installPhase2Memory(MemoryStore) {
  const proto = MemoryStore.prototype;
  const key2 = (tenantId, id) => `${tenantId}:${id}`;

  proto.topologyOperation = async function topologyOperation(tenantId, op, { a, b, distanceMeters }) {
    switch (op) {
      case 'contains': return { result: jsContains(a, b) };
      case 'within': return { result: jsContains(b, a) };
      case 'intersects': return { result: jsIntersects(a, b) };
      case 'dwithin': return { result: jsDistanceMeters(a, b) <= distanceMeters };
      case 'buffer': return { result: jsOverlay('buffer', a, null, distanceMeters) };
      case 'union': return { result: jsOverlay('union', a, b) };
      case 'intersection': return { result: jsOverlay('intersection', a, b) };
      case 'difference': return { result: jsOverlay('difference', a, b) };
      default: throw new Error(`unknown topology op ${op}`);
    }
  };

  proto.nearestFeatures = async function nearestFeatures(tenantId, point, { layerId, features, limit }) {
    let candidates;
    if (layerId) {
      const layer = this.layers.get(layerId);
      if (!layer || layer.tenantId !== tenantId) return null;
      candidates = [...this.features.values()]
        .filter((f) => f.layerId === layerId && f.tenantId === tenantId)
        .map((f) => ({ id: f.id, geometry: clone(f.geometry), properties: clone(f.properties) }));
    } else {
      candidates = features;
    }
    return candidates
      .map((feature) => ({
        feature,
        distanceMeters: distancePointToGeometryMeters(point, feature.geometry),
      }))
      .sort((x, y) => x.distanceMeters - y.distanceMeters)
      .slice(0, limit);
  };

  // ---- Road networks ----

  proto.createRoadNetwork = async function createRoadNetwork(tenantId, { id, name, source, note, graph }) {
    const k = key2(tenantId, id);
    if (this.roadNetworks.has(k)) return { conflict: true };
    const row = {
      id, tenantId, name, source: source ?? null, note,
      ...graph.stats, bbox: graphBbox(graph.edges),
      nodes: clone(graph.nodes), edges: clone(graph.edges),
      createdAt: nowIso(), updatedAt: nowIso(),
    };
    this.roadNetworks.set(k, row);
    return { network: networkSummary(row) };
  };

  proto.listRoadNetworks = async function listRoadNetworks(tenantId) {
    return [...this.roadNetworks.values()]
      .filter((n) => n.tenantId === tenantId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(networkSummary);
  };

  proto.getRoadNetwork = async function getRoadNetwork(tenantId, id) {
    const row = this.roadNetworks.get(key2(tenantId, id));
    if (!row) return null;
    return {
      ...networkSummary(row),
      geojson: {
        type: 'FeatureCollection',
        features: row.edges.map((e) => ({
          type: 'Feature', id: e.id, geometry: clone(e.geometry),
          properties: {
            ...clone(e.properties ?? {}),
            name: e.name, oneway: e.oneway,
            lengthMeters: e.lengthMeters, durationSeconds: e.durationSeconds,
          },
        })),
      },
    };
  };

  proto.deleteRoadNetwork = async function deleteRoadNetwork(tenantId, id) {
    return this.roadNetworks.delete(key2(tenantId, id));
  };

  proto.getRoadGraph = async function getRoadGraph(tenantId, id) {
    const row = this.roadNetworks.get(key2(tenantId, id));
    if (!row) return null;
    return {
      network: networkSummary(row),
      nodes: clone(row.nodes),
      edges: clone(row.edges),
    };
  };

  // undefined = "compute in JS" (dev-memory has no PostGIS).
  proto.bufferUnionEdges = async function bufferUnionEdges() { return undefined; };

  // ---- Geofences ----

  proto.createGeofence = async function createGeofence(tenantId, input) {
    const k = key2(tenantId, input.id);
    if (this.geofences.has(k)) return { conflict: true };
    const row = {
      ...clone(input), tenantId, version: 1, createdAt: nowIso(), updatedAt: nowIso(),
    };
    this.geofences.set(k, row);
    return { geofence: publicGeofence(row) };
  };

  proto.listGeofences = async function listGeofences(tenantId) {
    return [...this.geofences.values()]
      .filter((g) => g.tenantId === tenantId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(publicGeofence);
  };

  proto.getGeofence = async function getGeofence(tenantId, id) {
    const row = this.geofences.get(key2(tenantId, id));
    return row ? publicGeofence(row) : null;
  };

  proto.updateGeofence = async function updateGeofence(tenantId, id, patch, expectedVersion) {
    const row = this.geofences.get(key2(tenantId, id));
    if (!row) return null;
    if (expectedVersion !== undefined && expectedVersion !== row.version) {
      return { conflict: true, currentVersion: row.version };
    }
    for (const field of ['name', 'geometry', 'hysteresisMeters', 'minDwellSeconds', 'enabled']) {
      if (patch[field] !== undefined) row[field] = clone(patch[field]);
    }
    row.version += 1;
    row.updatedAt = nowIso();
    return { geofence: publicGeofence(row) };
  };

  proto.deleteGeofence = async function deleteGeofence(tenantId, id) {
    if (!this.geofences.delete(key2(tenantId, id))) return false;
    for (const [k, state] of this.geofenceStates) {
      if (state.tenantId === tenantId && state.geofenceId === id) this.geofenceStates.delete(k);
    }
    // Events are kept as history; the fence reference is nulled, the
    // name snapshot stays so the event remains readable.
    for (const event of this.events) {
      if (event.tenantId === tenantId && event.geofenceId === id) event.geofenceId = null;
    }
    return true;
  };

  // ---- Tracks ----

  proto.createTrack = async function createTrack(tenantId, { id, name, subjectId }) {
    const k = key2(tenantId, id);
    if (this.tracks.has(k)) return { conflict: true };
    const row = {
      id, tenantId, name: name ?? null, subjectId: subjectId ?? null,
      pointCount: 0, lastPosition: null, lastAt: null,
      createdAt: nowIso(), updatedAt: nowIso(),
    };
    this.tracks.set(k, row);
    return { track: publicTrack(row) };
  };

  proto.listTracks = async function listTracks(tenantId) {
    return [...this.tracks.values()]
      .filter((t) => t.tenantId === tenantId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(publicTrack);
  };

  proto.getTrack = async function getTrack(tenantId, id) {
    const row = this.tracks.get(key2(tenantId, id));
    return row ? publicTrack(row) : null;
  };

  proto.ingestPositions = async function ingestPositions(tenantId, trackId, positions, gapSeconds) {
    // No awaits in this body: atomic within the process.
    const k = key2(tenantId, trackId);
    let track = this.tracks.get(k);
    const trackCreated = !track;
    if (!track) {
      track = {
        id: trackId, tenantId, name: trackId, subjectId: null,
        pointCount: 0, lastPosition: null, lastAt: null,
        createdAt: nowIso(), updatedAt: nowIso(),
      };
      this.tracks.set(k, track);
    }
    const previousLastAt = track.lastAt;
    const gaps = computeGaps(previousLastAt, positions, gapSeconds);
    let ignoredOutOfOrder = 0;
    for (const pos of positions) {
      if (previousLastAt && pos.at <= previousLastAt) ignoredOutOfOrder += 1;
      this.trackPoints.push({
        tenantId, trackId, lngLat: clone(pos.lngLat), at: pos.at,
        accuracyMeters: pos.accuracyMeters ?? null, source: pos.source ?? null,
      });
    }
    track.pointCount += positions.length;
    const newest = positions[positions.length - 1];
    if (newest && (!track.lastAt || newest.at > track.lastAt)) {
      track.lastAt = newest.at;
      track.lastPosition = clone(newest.lngLat);
    }
    track.updatedAt = nowIso();

    const fences = [...this.geofences.values()]
      .filter((g) => g.tenantId === tenantId && g.enabled);
    const events = [];
    for (const pos of positions) {
      for (const fence of fences) {
        const stateKey = `${tenantId}:${trackId}:${fence.id}`;
        const state = this.geofenceStates.get(stateKey) ?? { ...INITIAL_GEOFENCE_STATE };
        if (state.lastSampleAt && pos.at <= state.lastSampleAt) continue;
        const classification = classifyPointInPolygon(pos.lngLat, fence.geometry);
        const { state: nextState, event } = evaluateGeofenceSample(
          state, fence, pos, classification, gapSeconds,
        );
        this.geofenceStates.set(stateKey, {
          ...nextState, tenantId, trackId, geofenceId: fence.id,
        });
        if (event) {
          const row = {
            id: ++this.eventSeq, tenantId, trackId,
            geofenceId: fence.id, geofenceName: fence.name,
            type: event.type, at: event.at, position: clone(event.position),
            payload: eventPayload(event), createdAt: nowIso(),
          };
          this.events.push(row);
          events.push(publicEvent(row));
        }
      }
    }
    return {
      trackCreated, accepted: positions.length, events, gaps,
      ignoredOutOfOrder,
      lastPosition: clone(track.lastPosition), lastAt: track.lastAt,
    };
  };

  proto.listTrackPoints = async function listTrackPoints(tenantId, trackId, { from, to, limit }) {
    if (!this.tracks.has(key2(tenantId, trackId))) return null;
    let points = this.trackPoints
      .filter((p) => p.tenantId === tenantId && p.trackId === trackId)
      .filter((p) => (!from || p.at >= from) && (!to || p.at <= to))
      .sort((a, b) => a.at.localeCompare(b.at));
    const total = points.length;
    // With an explicit from: earliest `limit` in range. Without: latest
    // `limit` (live view), still returned chronologically.
    points = from ? points.slice(0, limit) : points.slice(-limit);
    return {
      points: points.map((p) => ({
        lngLat: clone(p.lngLat), at: p.at,
        accuracyMeters: p.accuracyMeters, source: p.source,
      })),
      total,
      truncated: total > points.length,
    };
  };

  proto.listEvents = async function listEvents(tenantId, {
    trackId, geofenceId, limit, sinceId, sinceAt, mode,
  }) {
    let rows = this.events.filter((e) => e.tenantId === tenantId);
    if (trackId) rows = rows.filter((e) => e.trackId === trackId);
    if (geofenceId) rows = rows.filter((e) => e.geofenceId === geofenceId);
    if (mode === 'since') {
      if (sinceId !== undefined) rows = rows.filter((e) => e.id > sinceId);
      if (sinceAt) rows = rows.filter((e) => e.at > sinceAt);
      rows = rows.sort((a, b) => a.id - b.id).slice(0, limit);
    } else {
      rows = rows.sort((a, b) => b.id - a.id).slice(0, limit).reverse();
    }
    return rows.map(publicEvent);
  };

  // ---- Resource categories / resources ----

  proto.createResourceCategory = async function createResourceCategory(tenantId, input) {
    const k = key2(tenantId, input.id);
    if (this.resourceCategories.has(k)) return { conflict: true };
    const row = {
      ...clone(input), tenantId, version: 1, createdAt: nowIso(), updatedAt: nowIso(),
    };
    this.resourceCategories.set(k, row);
    return { category: publicCategory(row, 0) };
  };

  proto.listResourceCategories = async function listResourceCategories(tenantId) {
    return [...this.resourceCategories.values()]
      .filter((c) => c.tenantId === tenantId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((c) => publicCategory(c, [...this.resources.values()]
        .filter((r) => r.tenantId === tenantId && r.categoryId === c.id).length));
  };

  proto.getResourceCategory = async function getResourceCategory(tenantId, id) {
    const row = this.resourceCategories.get(key2(tenantId, id));
    if (!row) return null;
    const count = [...this.resources.values()]
      .filter((r) => r.tenantId === tenantId && r.categoryId === id).length;
    return publicCategory(row, count);
  };

  proto.updateResourceCategory = async function updateResourceCategory(tenantId, id, patch, expectedVersion) {
    const row = this.resourceCategories.get(key2(tenantId, id));
    if (!row) return null;
    if (expectedVersion !== undefined && expectedVersion !== row.version) {
      return { conflict: true, currentVersion: row.version };
    }
    for (const field of ['name', 'fields', 'icon', 'detailCard', 'filters']) {
      if (patch[field] !== undefined) row[field] = clone(patch[field]);
    }
    row.version += 1;
    row.updatedAt = nowIso();
    return { category: await this.getResourceCategory(tenantId, id) };
  };

  proto.deleteResourceCategory = async function deleteResourceCategory(tenantId, id) {
    const k = key2(tenantId, id);
    if (!this.resourceCategories.has(k)) return null;
    const inUse = [...this.resources.values()]
      .filter((r) => r.tenantId === tenantId && r.categoryId === id).length;
    if (inUse > 0) return { inUse };
    this.resourceCategories.delete(k);
    return { deleted: true };
  };

  proto.createResource = async function createResource(tenantId, input) {
    if (!this.resourceCategories.has(key2(tenantId, input.categoryId))) {
      return { categoryNotFound: true };
    }
    const k = key2(tenantId, input.id);
    if (this.resources.has(k)) return { conflict: true };
    const row = {
      ...clone(input), tenantId, version: 1, createdAt: nowIso(), updatedAt: nowIso(),
    };
    this.resources.set(k, row);
    return { resource: publicResource(row) };
  };

  proto.getResource = async function getResource(tenantId, id) {
    const row = this.resources.get(key2(tenantId, id));
    return row ? publicResource(row) : null;
  };

  proto.listResources = async function listResources(tenantId, {
    categoryId, bbox, q, propFilters, limit, offset,
  }) {
    let rows = [...this.resources.values()].filter((r) => r.tenantId === tenantId);
    if (categoryId) rows = rows.filter((r) => r.categoryId === categoryId);
    if (bbox) {
      rows = rows.filter((r) => r.position[0] >= bbox[0] && r.position[0] <= bbox[2] &&
        r.position[1] >= bbox[1] && r.position[1] <= bbox[3]);
    }
    if (q) {
      const needle = q.toLowerCase();
      rows = rows.filter((r) => r.name.toLowerCase().includes(needle) ||
        JSON.stringify(r.properties ?? {}).toLowerCase().includes(needle));
    }
    for (const [field, value] of Object.entries(propFilters ?? {})) {
      rows = rows.filter((r) => {
        const actual = r.properties?.[field];
        if (Array.isArray(actual)) return actual.map(String).includes(value);
        return actual !== undefined && String(actual) === value;
      });
    }
    rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const total = rows.length;
    return { resources: rows.slice(offset, offset + limit).map(publicResource), total };
  };

  proto.updateResource = async function updateResource(tenantId, id, patch, expectedVersion) {
    const row = this.resources.get(key2(tenantId, id));
    if (!row) return null;
    if (patch.categoryId !== undefined &&
        !this.resourceCategories.has(key2(tenantId, patch.categoryId))) {
      return { categoryNotFound: true };
    }
    if (expectedVersion !== undefined && expectedVersion !== row.version) {
      return { conflict: true, currentVersion: row.version };
    }
    for (const field of ['categoryId', 'name', 'position', 'geometry', 'properties']) {
      if (patch[field] !== undefined) row[field] = clone(patch[field]);
    }
    row.version += 1;
    row.updatedAt = nowIso();
    return { resource: publicResource(row) };
  };

  proto.deleteResource = async function deleteResource(tenantId, id) {
    return this.resources.delete(key2(tenantId, id));
  };
}

// ============================ PgStore ============================

const GEOFENCE_COLUMNS = `id, name, ST_AsGeoJSON(geometry)::jsonb AS geometry,
  hysteresis_meters AS "hysteresisMeters", min_dwell_seconds AS "minDwellSeconds",
  enabled, version, created_at AS "createdAt", updated_at AS "updatedAt"`;

const TRACK_COLUMNS = `id, name, subject_id AS "subjectId", point_count AS "pointCount",
  CASE WHEN last_position IS NULL THEN NULL
       ELSE jsonb_build_array(ST_X(last_position), ST_Y(last_position)) END AS "lastPosition",
  last_at AS "lastAt", created_at AS "createdAt", updated_at AS "updatedAt"`;

const CATEGORY_COLUMNS = `id, name, fields, icon, detail_card AS "detailCard",
  filters, version, created_at AS "createdAt", updated_at AS "updatedAt"`;

const RESOURCE_COLUMNS = `id, category_id AS "categoryId", name,
  jsonb_build_array(ST_X(position), ST_Y(position)) AS position,
  CASE WHEN geometry IS NULL THEN NULL ELSE ST_AsGeoJSON(geometry)::jsonb END AS geometry,
  properties, version, created_at AS "createdAt", updated_at AS "updatedAt"`;

const NETWORK_COLUMNS = `id, name, source, edge_count AS "edgeCount",
  node_count AS "nodeCount", component_count AS "componentCount",
  isolated_edge_count AS "isolatedEdgeCount", bbox, note,
  created_at AS "createdAt", updated_at AS "updatedAt"`;

function mapEventRow(row) {
  return publicEvent({
    id: row.id, type: row.type, trackId: row.trackId,
    geofenceId: row.geofenceId, geofenceName: row.geofenceName,
    at: new Date(row.at).toISOString(),
    position: row.position, payload: row.payload,
    createdAt: row.createdAt,
  });
}

const EVENT_COLUMNS = `id, type, track_id AS "trackId", geofence_id AS "geofenceId",
  geofence_name AS "geofenceName", at,
  jsonb_build_array(ST_X(position), ST_Y(position)) AS position,
  payload, created_at AS "createdAt"`;

export function installPhase2Pg(PgStore) {
  const proto = PgStore.prototype;

  proto.topologyOperation = async function topologyOperation(tenantId, op, { a, b, distanceMeters }) {
    return this.withTenantTx(tenantId, async (client) => {
      const geomA = JSON.stringify(a);
      const geomB = b ? JSON.stringify(b) : null;
      const predicate = {
        contains: 'ST_Contains(ST_GeomFromGeoJSON($1), ST_GeomFromGeoJSON($2))',
        within: 'ST_Within(ST_GeomFromGeoJSON($1), ST_GeomFromGeoJSON($2))',
        intersects: 'ST_Intersects(ST_GeomFromGeoJSON($1), ST_GeomFromGeoJSON($2))',
        dwithin: 'ST_DWithin(ST_GeomFromGeoJSON($1)::geography, ST_GeomFromGeoJSON($2)::geography, $3)',
      }[op];
      try {
        if (predicate) {
          const params = op === 'dwithin' ? [geomA, geomB, distanceMeters] : [geomA, geomB];
          const { rows } = await client.query(`SELECT ${predicate} AS result`, params);
          return { result: rows[0].result === true };
        }
        const overlay = {
          // Positive buffer on geography (exact metres); negative
          // (shrink) via Web-Mercator metres, since geography buffer
          // does not accept negative distances on all PostGIS versions.
          buffer: distanceMeters >= 0
            ? 'ST_Buffer(ST_GeomFromGeoJSON($1)::geography, $2)::geometry'
            : 'ST_Transform(ST_Buffer(ST_Transform(ST_GeomFromGeoJSON($1), 3857), $2), 4326)',
          union: 'ST_Union(ST_GeomFromGeoJSON($1), ST_GeomFromGeoJSON($2))',
          intersection: 'ST_Intersection(ST_GeomFromGeoJSON($1), ST_GeomFromGeoJSON($2))',
          difference: 'ST_Difference(ST_GeomFromGeoJSON($1), ST_GeomFromGeoJSON($2))',
        }[op];
        if (!overlay) throw new Error(`unknown topology op ${op}`);
        const params = op === 'buffer' ? [geomA, distanceMeters] : [geomA, geomB];
        const { rows } = await client.query(
          `SELECT CASE WHEN g IS NULL OR ST_IsEmpty(g) THEN NULL
                       ELSE ST_AsGeoJSON(g)::jsonb END AS result
             FROM (SELECT ${overlay} AS g) t`,
          params,
        );
        return { result: rows[0].result ?? null };
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(422, 'INVALID_GEOMETRY',
          `PostGIS could not compute ${op} for the supplied geometry: ${err.message}`);
      }
    });
  };

  proto.nearestFeatures = async function nearestFeatures(tenantId, point, { layerId, features, limit }) {
    return this.withTenantTx(tenantId, async (client) => {
      const pointSql = 'ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography';
      if (layerId) {
        if (!isUuid(layerId)) return null;
        const layer = await client.query(
          'SELECT id FROM layers WHERE tenant_id = $1 AND id = $2', [tenantId, layerId],
        );
        if (!layer.rows.length) return null;
        const { rows } = await client.query(
          `SELECT id, ST_AsGeoJSON(geometry)::jsonb AS geometry, properties,
                  ST_Distance(geometry::geography, ${pointSql}) AS d
             FROM features WHERE tenant_id = $1 AND layer_id = $4
            ORDER BY d ASC LIMIT $5`,
          [tenantId, point[0], point[1], layerId, limit],
        );
        return rows.map((r) => ({
          feature: { id: r.id, geometry: r.geometry, properties: r.properties },
          distanceMeters: Math.round(Number(r.d) * 10) / 10,
        }));
      }
      if (!features.length) return [];
      const { rows } = await client.query(
        `SELECT ord, ST_Distance(ST_GeomFromGeoJSON(g)::geography, ST_GeomFromGeoJSON($2)::geography) AS d
           FROM unnest($1::text[]) WITH ORDINALITY AS t(g, ord)
          ORDER BY d ASC LIMIT $3`,
        [
          features.map((f) => JSON.stringify(f.geometry)),
          JSON.stringify({ type: 'Point', coordinates: point }),
          limit,
        ],
      ).catch((err) => {
        throw new HttpError(422, 'INVALID_GEOMETRY',
          `PostGIS could not measure distance to a supplied feature: ${err.message}`);
      });
      return rows.map((r) => ({
        feature: features[Number(r.ord) - 1],
        distanceMeters: Math.round(Number(r.d) * 10) / 10,
      }));
    });
  };

  // ---- Road networks ----

  proto.createRoadNetwork = async function createRoadNetwork(tenantId, { id, name, source, note, graph }) {
    return this.withTenantTx(tenantId, async (client) => {
      const existing = await client.query(
        'SELECT id FROM road_networks WHERE tenant_id = $1 AND id = $2', [tenantId, id],
      );
      if (existing.rows.length) return { conflict: true };
      const { rows } = await client.query(
        `INSERT INTO road_networks(tenant_id, id, name, source, edge_count, node_count,
                                   component_count, isolated_edge_count, bbox, note)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         RETURNING ${NETWORK_COLUMNS}`,
        [tenantId, id, name, source ?? null, graph.stats.edgeCount, graph.stats.nodeCount,
          graph.stats.componentCount, graph.stats.isolatedEdgeCount,
          JSON.stringify(graphBbox(graph.edges)), note],
      );
      await client.query(
        `INSERT INTO road_nodes(tenant_id, network_id, id, position)
         SELECT $1, $2, t.id, ST_SetSRID(ST_MakePoint(t.lng, t.lat), 4326)
           FROM unnest($3::text[], $4::float8[], $5::float8[]) AS t(id, lng, lat)`,
        [tenantId, id,
          graph.nodes.map((n) => n.id),
          graph.nodes.map((n) => n.position[0]),
          graph.nodes.map((n) => n.position[1])],
      );
      await client.query(
        `INSERT INTO road_edges(tenant_id, network_id, id, source_node, target_node,
                                geometry, name, length_meters, duration_seconds, cost,
                                oneway, properties)
         SELECT $1, $2, t.id, t.source, t.target, ST_GeomFromGeoJSON(t.g),
                t.name, t.length, t.duration, t.cost, t.oneway, t.props::jsonb
           FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[],
                       $8::float8[], $9::float8[], $10::float8[], $11::bool[], $12::text[])
                AS t(id, source, target, g, name, length, duration, cost, oneway, props)`,
        [tenantId, id,
          graph.edges.map((e) => e.id),
          graph.edges.map((e) => e.source),
          graph.edges.map((e) => e.target),
          graph.edges.map((e) => JSON.stringify(e.geometry)),
          graph.edges.map((e) => e.name),
          graph.edges.map((e) => e.lengthMeters),
          graph.edges.map((e) => e.durationSeconds),
          graph.edges.map((e) => e.cost),
          graph.edges.map((e) => e.oneway),
          graph.edges.map((e) => JSON.stringify(e.properties ?? {}))],
      );
      return { network: networkSummary(rows[0]) };
    });
  };

  proto.listRoadNetworks = async function listRoadNetworks(tenantId) {
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT ${NETWORK_COLUMNS} FROM road_networks
          WHERE tenant_id = $1 ORDER BY created_at, id`,
        [tenantId],
      );
      return rows.map(networkSummary);
    });
  };

  proto.getRoadNetwork = async function getRoadNetwork(tenantId, id) {
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT ${NETWORK_COLUMNS} FROM road_networks WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
      if (!rows.length) return null;
      const { rows: edgeRows } = await client.query(
        `SELECT id, ST_AsGeoJSON(geometry)::jsonb AS geometry, name, oneway,
                length_meters AS "lengthMeters", duration_seconds AS "durationSeconds",
                properties
           FROM road_edges WHERE tenant_id = $1 AND network_id = $2 ORDER BY id`,
        [tenantId, id],
      );
      return {
        ...networkSummary(rows[0]),
        geojson: {
          type: 'FeatureCollection',
          features: edgeRows.map((e) => ({
            type: 'Feature', id: e.id, geometry: e.geometry,
            properties: {
              ...(e.properties ?? {}), name: e.name, oneway: e.oneway,
              lengthMeters: Number(e.lengthMeters),
              durationSeconds: Number(e.durationSeconds),
            },
          })),
        },
      };
    });
  };

  proto.deleteRoadNetwork = async function deleteRoadNetwork(tenantId, id) {
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        'DELETE FROM road_networks WHERE tenant_id = $1 AND id = $2 RETURNING id',
        [tenantId, id],
      );
      return rows.length > 0;
    });
  };

  proto.getRoadGraph = async function getRoadGraph(tenantId, id) {
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT ${NETWORK_COLUMNS} FROM road_networks WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
      if (!rows.length) return null;
      const { rows: nodeRows } = await client.query(
        `SELECT id, jsonb_build_array(ST_X(position), ST_Y(position)) AS position
           FROM road_nodes WHERE tenant_id = $1 AND network_id = $2`,
        [tenantId, id],
      );
      const { rows: edgeRows } = await client.query(
        `SELECT id, source_node AS source, target_node AS target, oneway, name,
                length_meters AS "lengthMeters", duration_seconds AS "durationSeconds",
                cost, ST_AsGeoJSON(geometry)::jsonb AS geometry, properties
           FROM road_edges WHERE tenant_id = $1 AND network_id = $2`,
        [tenantId, id],
      );
      return {
        network: networkSummary(rows[0]),
        nodes: nodeRows,
        edges: edgeRows.map((e) => ({
          ...e,
          lengthMeters: Number(e.lengthMeters),
          durationSeconds: Number(e.durationSeconds),
          cost: Number(e.cost),
        })),
      };
    });
  };

  proto.bufferUnionEdges = async function bufferUnionEdges(tenantId, networkId, edgeIds, meters) {
    if (!edgeIds.length) return null;
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT CASE WHEN g IS NULL OR ST_IsEmpty(g) THEN NULL
                     ELSE ST_AsGeoJSON(g)::jsonb END AS result
           FROM (SELECT ST_Union(ST_Buffer(geometry::geography, $3)::geometry) AS g
                   FROM road_edges
                  WHERE tenant_id = $1 AND network_id = $2 AND id = ANY($4::text[])) t`,
        [tenantId, networkId, meters, edgeIds],
      );
      return rows[0].result ?? null;
    });
  };

  // ---- Geofences ----

  proto.createGeofence = async function createGeofence(tenantId, input) {
    return this.withTenantTx(tenantId, async (client) => {
      const existing = await client.query(
        'SELECT id FROM geofences WHERE tenant_id = $1 AND id = $2', [tenantId, input.id],
      );
      if (existing.rows.length) return { conflict: true };
      const { rows } = await client.query(
        `INSERT INTO geofences(tenant_id, id, name, geometry, hysteresis_meters,
                               min_dwell_seconds, enabled)
         VALUES ($1,$2,$3,ST_GeomFromGeoJSON($4),$5,$6,$7)
         RETURNING ${GEOFENCE_COLUMNS}`,
        [tenantId, input.id, input.name, JSON.stringify(input.geometry),
          input.hysteresisMeters, input.minDwellSeconds, input.enabled],
      );
      return { geofence: publicGeofence(rows[0]) };
    });
  };

  proto.listGeofences = async function listGeofences(tenantId) {
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT ${GEOFENCE_COLUMNS} FROM geofences
          WHERE tenant_id = $1 ORDER BY created_at, id`,
        [tenantId],
      );
      return rows.map(publicGeofence);
    });
  };

  proto.getGeofence = async function getGeofence(tenantId, id) {
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT ${GEOFENCE_COLUMNS} FROM geofences WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
      return rows.length ? publicGeofence(rows[0]) : null;
    });
  };

  proto.updateGeofence = async function updateGeofence(tenantId, id, patch, expectedVersion) {
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        'SELECT version FROM geofences WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [tenantId, id],
      );
      if (!rows.length) return null;
      if (expectedVersion !== undefined && expectedVersion !== rows[0].version) {
        return { conflict: true, currentVersion: rows[0].version };
      }
      const { rows: updated } = await client.query(
        `UPDATE geofences SET
           name = COALESCE($3, name),
           geometry = CASE WHEN $4::text IS NULL THEN geometry
                           ELSE ST_GeomFromGeoJSON($4) END,
           hysteresis_meters = COALESCE($5, hysteresis_meters),
           min_dwell_seconds = COALESCE($6, min_dwell_seconds),
           enabled = COALESCE($7, enabled),
           version = version + 1, updated_at = now()
         WHERE tenant_id = $1 AND id = $2
         RETURNING ${GEOFENCE_COLUMNS}`,
        [tenantId, id, patch.name ?? null,
          patch.geometry !== undefined ? JSON.stringify(patch.geometry) : null,
          patch.hysteresisMeters ?? null, patch.minDwellSeconds ?? null,
          patch.enabled ?? null],
      );
      return { geofence: publicGeofence(updated[0]) };
    });
  };

  proto.deleteGeofence = async function deleteGeofence(tenantId, id) {
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        'DELETE FROM geofences WHERE tenant_id = $1 AND id = $2 RETURNING id',
        [tenantId, id],
      );
      if (!rows.length) return false;
      await client.query(
        'UPDATE events SET geofence_id = NULL WHERE tenant_id = $1 AND geofence_id = $2',
        [tenantId, id],
      );
      return true;
    });
  };

  // ---- Tracks ----

  proto.createTrack = async function createTrack(tenantId, { id, name, subjectId }) {
    return this.withTenantTx(tenantId, async (client) => {
      const existing = await client.query(
        'SELECT id FROM tracks WHERE tenant_id = $1 AND id = $2', [tenantId, id],
      );
      if (existing.rows.length) return { conflict: true };
      const { rows } = await client.query(
        `INSERT INTO tracks(tenant_id, id, name, subject_id) VALUES ($1,$2,$3,$4)
         RETURNING ${TRACK_COLUMNS}`,
        [tenantId, id, name ?? null, subjectId ?? null],
      );
      return { track: publicTrack(rows[0]) };
    });
  };

  proto.listTracks = async function listTracks(tenantId) {
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT ${TRACK_COLUMNS} FROM tracks WHERE tenant_id = $1 ORDER BY created_at, id`,
        [tenantId],
      );
      return rows.map(publicTrack);
    });
  };

  proto.getTrack = async function getTrack(tenantId, id) {
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT ${TRACK_COLUMNS} FROM tracks WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
      return rows.length ? publicTrack(rows[0]) : null;
    });
  };

  proto.ingestPositions = async function ingestPositions(tenantId, trackId, positions, gapSeconds) {
    return this.withTenantTx(tenantId, async (client) => {
      const inserted = await client.query(
        `INSERT INTO tracks(tenant_id, id, name) VALUES ($1,$2,$2)
         ON CONFLICT (tenant_id, id) DO NOTHING RETURNING id`,
        [tenantId, trackId],
      );
      const trackCreated = inserted.rows.length > 0;
      const { rows: trackRows } = await client.query(
        `SELECT ${TRACK_COLUMNS} FROM tracks
          WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [tenantId, trackId],
      );
      const track = trackRows[0];
      const previousLastAt = track.lastAt ? new Date(track.lastAt).toISOString() : null;
      const gaps = computeGaps(previousLastAt, positions, gapSeconds);
      const ignoredOutOfOrder = previousLastAt
        ? positions.filter((p) => p.at <= previousLastAt).length
        : 0;

      await client.query(
        `INSERT INTO track_points(tenant_id, track_id, position, at, accuracy_meters, source)
         SELECT $1, $2, ST_SetSRID(ST_MakePoint(t.lng, t.lat), 4326),
                t.at, t.accuracy, t.source
           FROM unnest($3::float8[], $4::float8[], $5::timestamptz[],
                       $6::float8[], $7::text[])
                AS t(lng, lat, at, accuracy, source)`,
        [tenantId, trackId,
          positions.map((p) => p.lngLat[0]),
          positions.map((p) => p.lngLat[1]),
          positions.map((p) => p.at),
          positions.map((p) => p.accuracyMeters ?? null),
          positions.map((p) => p.source ?? null)],
      );

      const newest = positions[positions.length - 1];
      const advanceLast = newest && (!previousLastAt || newest.at > previousLastAt);
      await client.query(
        `UPDATE tracks SET point_count = point_count + $3,
           last_position = CASE WHEN $4 THEN ST_SetSRID(ST_MakePoint($5, $6), 4326)
                                ELSE last_position END,
           last_at = CASE WHEN $4 THEN $7::timestamptz ELSE last_at END,
           updated_at = now()
         WHERE tenant_id = $1 AND id = $2`,
        [tenantId, trackId, positions.length, Boolean(advanceLast),
          newest?.lngLat[0] ?? null, newest?.lngLat[1] ?? null, newest?.at ?? null],
      );

      const { rows: fences } = await client.query(
        `SELECT ${GEOFENCE_COLUMNS} FROM geofences
          WHERE tenant_id = $1 AND enabled = true ORDER BY created_at, id`,
        [tenantId],
      );
      const events = [];
      if (fences.length && positions.length) {
        const { rows: stateRows } = await client.query(
          `SELECT geofence_id AS "geofenceId", status,
                  pending_status AS "pendingStatus", pending_since AS "pendingSince",
                  last_sample_at AS "lastSampleAt"
             FROM geofence_states
            WHERE tenant_id = $1 AND track_id = $2 FOR UPDATE`,
          [tenantId, trackId],
        );
        const states = new Map(stateRows.map((r) => [r.geofenceId, {
          status: r.status,
          pendingStatus: r.pendingStatus,
          pendingSince: r.pendingSince ? new Date(r.pendingSince).toISOString() : null,
          lastSampleAt: r.lastSampleAt ? new Date(r.lastSampleAt).toISOString() : null,
          lastPosition: null,
        }]));
        // PostGIS classification for every (sample, fence) pair in one
        // query: ST_Covers + boundary distance on geography metres.
        const values = positions.map((_, i) =>
          `(${i}, $${i * 2 + 2}::float8, $${i * 2 + 3}::float8)`).join(', ');
        const { rows: classified } = await client.query(
          `SELECT p.idx, g.id AS "geofenceId",
                  ST_Covers(g.geometry, ST_SetSRID(ST_MakePoint(p.lng, p.lat), 4326)) AS inside,
                  ST_Distance(ST_Boundary(g.geometry)::geography,
                              ST_SetSRID(ST_MakePoint(p.lng, p.lat), 4326)::geography) AS dist
             FROM (VALUES ${values}) AS p(idx, lng, lat)
             CROSS JOIN geofences g
            WHERE g.tenant_id = $1 AND g.enabled = true`,
          [tenantId, ...positions.flatMap((p) => [p.lngLat[0], p.lngLat[1]])],
        );
        const classification = new Map(classified.map((r) => [
          `${r.idx}:${r.geofenceId}`,
          {
            inside: r.inside === true,
            signedDistanceMeters: (r.inside ? 1 : -1) * Number(r.dist),
          },
        ]));

        for (let i = 0; i < positions.length; i += 1) {
          const pos = positions[i];
          for (const fence of fences) {
            const state = states.get(fence.id) ?? { ...INITIAL_GEOFENCE_STATE };
            if (state.lastSampleAt && pos.at <= state.lastSampleAt) continue;
            const { state: nextState, event } = evaluateGeofenceSample(
              state, fence, pos, classification.get(`${i}:${fence.id}`), gapSeconds,
            );
            states.set(fence.id, nextState);
            await client.query(
              `INSERT INTO geofence_states(tenant_id, track_id, geofence_id, status,
                                           pending_status, pending_since,
                                           last_sample_at, last_position, updated_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,ST_SetSRID(ST_MakePoint($8,$9),4326),now())
               ON CONFLICT (tenant_id, track_id, geofence_id) DO UPDATE SET
                 status = EXCLUDED.status,
                 pending_status = EXCLUDED.pending_status,
                 pending_since = EXCLUDED.pending_since,
                 last_sample_at = EXCLUDED.last_sample_at,
                 last_position = EXCLUDED.last_position,
                 updated_at = now()`,
              [tenantId, trackId, fence.id, nextState.status,
                nextState.pendingStatus, nextState.pendingSince,
                nextState.lastSampleAt, pos.lngLat[0], pos.lngLat[1]],
            );
            if (event) {
              const { rows: eventRows } = await client.query(
                `INSERT INTO events(tenant_id, track_id, geofence_id, geofence_name,
                                    type, at, position, payload)
                 VALUES ($1,$2,$3,$4,$5,$6,ST_SetSRID(ST_MakePoint($7,$8),4326),$9)
                 RETURNING ${EVENT_COLUMNS}`,
                [tenantId, trackId, fence.id, fence.name, event.type, event.at,
                  event.position[0], event.position[1],
                  JSON.stringify(eventPayload(event))],
              );
              events.push(mapEventRow(eventRows[0]));
            }
          }
        }
      }

      return {
        trackCreated, accepted: positions.length, events, gaps, ignoredOutOfOrder,
        lastPosition: advanceLast ? newest.lngLat : track.lastPosition,
        lastAt: advanceLast ? newest.at : previousLastAt,
      };
    });
  };

  proto.listTrackPoints = async function listTrackPoints(tenantId, trackId, { from, to, limit }) {
    return this.withTenantTx(tenantId, async (client) => {
      const track = await client.query(
        'SELECT id FROM tracks WHERE tenant_id = $1 AND id = $2', [tenantId, trackId],
      );
      if (!track.rows.length) return null;
      const { rows: counted } = await client.query(
        `SELECT count(*) AS n FROM track_points
          WHERE tenant_id = $1 AND track_id = $2
            AND ($3::timestamptz IS NULL OR at >= $3)
            AND ($4::timestamptz IS NULL OR at <= $4)`,
        [tenantId, trackId, from ?? null, to ?? null],
      );
      const total = Number(counted[0].n);
      const order = from ? 'at ASC, id ASC' : 'at DESC, id DESC';
      const { rows } = await client.query(
        `SELECT jsonb_build_array(ST_X(position), ST_Y(position)) AS "lngLat",
                at, accuracy_meters AS "accuracyMeters", source
           FROM track_points
          WHERE tenant_id = $1 AND track_id = $2
            AND ($3::timestamptz IS NULL OR at >= $3)
            AND ($4::timestamptz IS NULL OR at <= $4)
          ORDER BY ${order} LIMIT $5`,
        [tenantId, trackId, from ?? null, to ?? null, limit],
      );
      const points = (from ? rows : [...rows].reverse()).map((r) => ({
        lngLat: r.lngLat,
        at: new Date(r.at).toISOString(),
        accuracyMeters: r.accuracyMeters === null ? null : Number(r.accuracyMeters),
        source: r.source,
      }));
      return { points, total, truncated: total > points.length };
    });
  };

  proto.listEvents = async function listEvents(tenantId, {
    trackId, geofenceId, limit, sinceId, sinceAt, mode,
  }) {
    return this.withTenantTx(tenantId, async (client) => {
      const params = [tenantId];
      const conditions = ['tenant_id = $1'];
      if (trackId) { params.push(trackId); conditions.push(`track_id = $${params.length}`); }
      if (geofenceId) { params.push(geofenceId); conditions.push(`geofence_id = $${params.length}`); }
      if (mode === 'since' && sinceId !== undefined) {
        params.push(sinceId);
        conditions.push(`id > $${params.length}`);
      }
      if (mode === 'since' && sinceAt) {
        params.push(sinceAt);
        conditions.push(`at > $${params.length}::timestamptz`);
      }
      params.push(limit);
      const order = mode === 'since' ? 'id ASC' : 'id DESC';
      const { rows } = await client.query(
        `SELECT ${EVENT_COLUMNS} FROM events
          WHERE ${conditions.join(' AND ')}
          ORDER BY ${order} LIMIT $${params.length}`,
        params,
      );
      const mapped = rows.map(mapEventRow);
      return mode === 'since' ? mapped : mapped.reverse();
    });
  };

  // ---- Resource categories / resources ----

  proto.createResourceCategory = async function createResourceCategory(tenantId, input) {
    return this.withTenantTx(tenantId, async (client) => {
      const existing = await client.query(
        'SELECT id FROM resource_categories WHERE tenant_id = $1 AND id = $2',
        [tenantId, input.id],
      );
      if (existing.rows.length) return { conflict: true };
      const { rows } = await client.query(
        `INSERT INTO resource_categories(tenant_id, id, name, fields, icon, detail_card, filters)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         RETURNING ${CATEGORY_COLUMNS}`,
        [tenantId, input.id, input.name, JSON.stringify(input.fields),
          input.icon ?? null,
          input.detailCard ? JSON.stringify(input.detailCard) : null,
          input.filters ? JSON.stringify(input.filters) : null],
      );
      return { category: publicCategory(rows[0], 0) };
    });
  };

  proto.listResourceCategories = async function listResourceCategories(tenantId) {
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT ${CATEGORY_COLUMNS},
                (SELECT count(*) FROM resources r
                  WHERE r.tenant_id = c.tenant_id AND r.category_id = c.id) AS "resourceCount"
           FROM resource_categories c
          WHERE c.tenant_id = $1 ORDER BY c.created_at, c.id`,
        [tenantId],
      );
      return rows.map((r) => publicCategory(r));
    });
  };

  proto.getResourceCategory = async function getResourceCategory(tenantId, id) {
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT ${CATEGORY_COLUMNS},
                (SELECT count(*) FROM resources r
                  WHERE r.tenant_id = c.tenant_id AND r.category_id = c.id) AS "resourceCount"
           FROM resource_categories c
          WHERE c.tenant_id = $1 AND c.id = $2`,
        [tenantId, id],
      );
      return rows.length ? publicCategory(rows[0]) : null;
    });
  };

  proto.updateResourceCategory = async function updateResourceCategory(tenantId, id, patch, expectedVersion) {
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        'SELECT version FROM resource_categories WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [tenantId, id],
      );
      if (!rows.length) return null;
      if (expectedVersion !== undefined && expectedVersion !== rows[0].version) {
        return { conflict: true, currentVersion: rows[0].version };
      }
      await client.query(
        `UPDATE resource_categories SET
           name = COALESCE($3, name),
           fields = COALESCE($4::jsonb, fields),
           icon = CASE WHEN $5 THEN $6 ELSE icon END,
           detail_card = CASE WHEN $7 THEN $8::jsonb ELSE detail_card END,
           filters = CASE WHEN $9 THEN $10::jsonb ELSE filters END,
           version = version + 1, updated_at = now()
         WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id, patch.name ?? null,
          patch.fields !== undefined ? JSON.stringify(patch.fields) : null,
          patch.icon !== undefined, patch.icon ?? null,
          patch.detailCard !== undefined,
          patch.detailCard ? JSON.stringify(patch.detailCard) : null,
          patch.filters !== undefined,
          patch.filters ? JSON.stringify(patch.filters) : null],
      );
      const { rows: updated } = await client.query(
        `SELECT ${CATEGORY_COLUMNS},
                (SELECT count(*) FROM resources r
                  WHERE r.tenant_id = c.tenant_id AND r.category_id = c.id) AS "resourceCount"
           FROM resource_categories c
          WHERE c.tenant_id = $1 AND c.id = $2`,
        [tenantId, id],
      );
      return { category: publicCategory(updated[0]) };
    });
  };

  proto.deleteResourceCategory = async function deleteResourceCategory(tenantId, id) {
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT (SELECT count(*) FROM resources
                  WHERE tenant_id = $1 AND category_id = $2) AS n
           FROM resource_categories WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [tenantId, id],
      );
      if (!rows.length) return null;
      const inUse = Number(rows[0].n);
      if (inUse > 0) return { inUse };
      await client.query(
        'DELETE FROM resource_categories WHERE tenant_id = $1 AND id = $2',
        [tenantId, id],
      );
      return { deleted: true };
    });
  };

  proto.createResource = async function createResource(tenantId, input) {
    return this.withTenantTx(tenantId, async (client) => {
      const category = await client.query(
        'SELECT id FROM resource_categories WHERE tenant_id = $1 AND id = $2',
        [tenantId, input.categoryId],
      );
      if (!category.rows.length) return { categoryNotFound: true };
      const existing = await client.query(
        'SELECT id FROM resources WHERE tenant_id = $1 AND id = $2', [tenantId, input.id],
      );
      if (existing.rows.length) return { conflict: true };
      const { rows } = await client.query(
        `INSERT INTO resources(tenant_id, id, category_id, name, position, geometry, properties)
         VALUES ($1,$2,$3,$4,ST_SetSRID(ST_MakePoint($5,$6),4326),
                 CASE WHEN $7::text IS NULL THEN NULL ELSE ST_GeomFromGeoJSON($7) END,$8)
         RETURNING ${RESOURCE_COLUMNS}`,
        [tenantId, input.id, input.categoryId, input.name,
          input.position[0], input.position[1],
          input.geometry ? JSON.stringify(input.geometry) : null,
          JSON.stringify(input.properties ?? {})],
      );
      return { resource: publicResource(rows[0]) };
    });
  };

  proto.getResource = async function getResource(tenantId, id) {
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT ${RESOURCE_COLUMNS} FROM resources WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
      return rows.length ? publicResource(rows[0]) : null;
    });
  };

  proto.listResources = async function listResources(tenantId, {
    categoryId, bbox, q, propFilters, limit, offset,
  }) {
    return this.withTenantTx(tenantId, async (client) => {
      const params = [tenantId];
      const conditions = ['tenant_id = $1'];
      if (categoryId) {
        params.push(categoryId);
        conditions.push(`category_id = $${params.length}`);
      }
      if (bbox) {
        params.push(bbox[0], bbox[1], bbox[2], bbox[3]);
        const n = params.length;
        conditions.push(
          `position && ST_MakeEnvelope($${n - 3}, $${n - 2}, $${n - 1}, $${n}, 4326)`,
        );
      }
      if (q) {
        params.push(`%${q.replace(/[%_\\]/g, '\\$&')}%`);
        conditions.push(
          `(name ILIKE $${params.length} OR properties::text ILIKE $${params.length})`,
        );
      }
      for (const [field, value] of Object.entries(propFilters ?? {})) {
        params.push(field, value);
        conditions.push(
          `(properties->>$${params.length - 1} = $${params.length}` +
          ` OR (jsonb_typeof(properties->$${params.length - 1}) = 'array'` +
          ` AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(` +
          `properties->$${params.length - 1}) AS e WHERE e = $${params.length})))`,
        );
      }
      const where = conditions.join(' AND ');
      const { rows: counted } = await client.query(
        `SELECT count(*) AS n FROM resources WHERE ${where}`, params,
      );
      const { rows } = await client.query(
        `SELECT ${RESOURCE_COLUMNS} FROM resources WHERE ${where}
          ORDER BY created_at, id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset],
      );
      return { resources: rows.map(publicResource), total: Number(counted[0].n) };
    });
  };

  proto.updateResource = async function updateResource(tenantId, id, patch, expectedVersion) {
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        'SELECT version FROM resources WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [tenantId, id],
      );
      if (!rows.length) return null;
      if (patch.categoryId !== undefined) {
        const category = await client.query(
          'SELECT id FROM resource_categories WHERE tenant_id = $1 AND id = $2',
          [tenantId, patch.categoryId],
        );
        if (!category.rows.length) return { categoryNotFound: true };
      }
      if (expectedVersion !== undefined && expectedVersion !== rows[0].version) {
        return { conflict: true, currentVersion: rows[0].version };
      }
      const { rows: updated } = await client.query(
        `UPDATE resources SET
           category_id = COALESCE($3, category_id),
           name = COALESCE($4, name),
           position = CASE WHEN $5 THEN ST_SetSRID(ST_MakePoint($6, $7), 4326)
                           ELSE position END,
           geometry = CASE WHEN $8 THEN
                        CASE WHEN $9::text IS NULL THEN NULL
                             ELSE ST_GeomFromGeoJSON($9) END
                      ELSE geometry END,
           properties = COALESCE($10::jsonb, properties),
           version = version + 1, updated_at = now()
         WHERE tenant_id = $1 AND id = $2
         RETURNING ${RESOURCE_COLUMNS}`,
        [tenantId, id, patch.categoryId ?? null, patch.name ?? null,
          patch.position !== undefined,
          patch.position?.[0] ?? null, patch.position?.[1] ?? null,
          patch.geometry !== undefined,
          patch.geometry ? JSON.stringify(patch.geometry) : null,
          patch.properties !== undefined ? JSON.stringify(patch.properties) : null],
      );
      return { resource: publicResource(updated[0]) };
    });
  };

  proto.deleteResource = async function deleteResource(tenantId, id) {
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        'DELETE FROM resources WHERE tenant_id = $1 AND id = $2 RETURNING id',
        [tenantId, id],
      );
      return rows.length > 0;
    });
  };
}
