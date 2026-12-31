import { randomUUID } from 'node:crypto';
import { HttpError } from './errors.mjs';
import { isPlainObject, validateGeometry } from './geo.mjs';
import {
  DEFAULT_SPEED_KMH,
  ROAD_SNAP_METERS,
  buildRoadGraph,
  circlePolygon,
  dijkstra,
  extractGeometry,
  extractPoint,
  jsBufferUnionOfLines,
  nearestNode,
  reachableEdges,
  reconstructRoute,
  routeGeometry,
} from './topology.mjs';

/**
 * Phase-2 handlers: topology, road networks (route/isochrone),
 * geofences, tracks + events (incl. SSE), rich-resource categories and
 * resources. Contract: docs/API.md. Success {data: ...}; cross-tenant
 * 404; optimistic locking via expectedVersion -> 409.
 *
 * Honesty rules baked into responses:
 *   - engine + note on every topology/route/isochrone result: PostGIS
 *     exact vs dev-memory JS approximation, static speed estimates
 *     (not real-time navigation), no pgRouting in the deployed image
 *     so routing is backend Dijkstra over the stored graph.
 *   - tracks store real samples only; gaps and gap-crossing
 *     "uncertain" events are explicit, positions are never interpolated.
 */

const notFound = (code, message) => new HttpError(404, code, message);
const invalid = (code, message, details) => new HttpError(422, code, message, details);

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function requireName(body, field = 'name') {
  const name = body?.[field];
  if (typeof name !== 'string' || name.trim() === '' || name.length > 200) {
    throw invalid('INVALID_NAME', `${field} must be a non-empty string of at most 200 characters.`);
  }
  return name;
}

function optionalId(body, { slug = false } = {}) {
  const id = body?.id;
  if (id === undefined || id === null || id === '') return null;
  if (typeof id !== 'string' || !(slug ? SLUG_PATTERN : ID_PATTERN).test(id)) {
    throw invalid('INVALID_ID', slug
      ? 'id must be a slug: lowercase letters/digits, "-" or "_", at most 64 characters.'
      : 'id must be 1-128 characters of [A-Za-z0-9._-] starting alphanumeric.');
  }
  return id;
}

function optionalExpectedVersion(body) {
  const value = body?.expectedVersion;
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || value < 0) {
    throw invalid('INVALID_EXPECTED_VERSION', 'expectedVersion must be a non-negative integer.');
  }
  return value;
}

function boundedNumber(value, fallback, min, max, field, code = 'INVALID_FIELD') {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw invalid(code, `${field} must be a number between ${min} and ${max}.`, { field });
  }
  return n;
}

function parseLimit(query, fallback = 100, max = 1000) {
  const raw = query.get('limit');
  const limit = raw === null ? fallback : Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > max) {
    throw invalid('INVALID_PAGINATION', `limit must be an integer between 1 and ${max}.`);
  }
  return limit;
}

function parseBbox(raw) {
  if (!raw) return null;
  const parts = raw.split(',').map((p) => Number(p.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n)) ||
      parts[0] < -180 || parts[2] > 180 || parts[1] < -90 || parts[3] > 90 ||
      parts[0] > parts[2] || parts[1] > parts[3]) {
    throw invalid('INVALID_BBOX',
      'bbox must be "minLng,minLat,maxLng,maxLat" within WGS84 ranges, min <= max.');
  }
  return parts;
}

function requireGeometry(input, field, kinds = 'mixed') {
  const geometry = extractGeometry(input);
  if (!geometry) {
    throw invalid('INVALID_GEOMETRY',
      `${field} must be a GeoJSON Geometry or Feature.`, { field });
  }
  const error = validateGeometry(geometry, kinds);
  if (error) throw invalid('INVALID_GEOMETRY', `${field}: ${error}.`, { field });
  return geometry;
}

function requirePoint(input, field) {
  const point = extractPoint(input);
  if (!point || point[0] < -180 || point[0] > 180 || point[1] < -90 || point[1] > 90) {
    throw invalid('INVALID_POINT',
      `${field} must be [lng, lat] within WGS84 ranges (or a Point geometry/Feature).`,
      { field });
  }
  return point;
}

const isProduction = (ctx) => ctx.store.mode === 'postgres';
const engineOf = (ctx) => (isProduction(ctx) ? 'postgis' : 'js-approx');
const topologyNote = (ctx) => (isProduction(ctx)
  ? 'Computed in PostGIS (ST_* on WGS84 geometry; distances/buffers on geography metres). ' +
    'Topology is computed only in the backend; the frontend renders results.'
  : 'Dev-memory mode: JS approximation (local projection; overlay via signed-distance ' +
    'marching squares, boundary accuracy about one grid cell; line/point-only overlay ' +
    'results return null). Production runs the same operation exactly in PostGIS. ' +
    'Topology is computed only in the backend; the frontend renders results.');

// ---- Topology ----

export const TOPOLOGY_OPERATIONS = [
  'contains', 'intersects', 'within', 'dwithin', 'buffer',
  'union', 'intersection', 'difference', 'nearest', 'route', 'isochrone',
];

export async function topology(ctx) {
  const operation = ctx.params.operation;
  if (!TOPOLOGY_OPERATIONS.includes(operation)) {
    throw invalid('UNKNOWN_OPERATION',
      `Unknown topology operation "${operation}".`,
      { operations: TOPOLOGY_OPERATIONS });
  }
  const body = ctx.body ?? {};
  if (operation === 'nearest') return topologyNearest(ctx, body);
  if (operation === 'route') return topologyRoute(ctx, body);
  if (operation === 'isochrone') return topologyIsochrone(ctx, body);

  const a = requireGeometry(body.a, 'a');
  let b = null;
  let distanceMeters;
  if (operation === 'buffer') {
    distanceMeters = boundedNumber(body.distanceMeters, undefined, -100000, 100000,
      'distanceMeters', 'INVALID_DISTANCE');
    if (distanceMeters === undefined) {
      throw invalid('INVALID_DISTANCE', 'distanceMeters is required for buffer.');
    }
  } else {
    b = requireGeometry(body.b, 'b');
    if (operation === 'dwithin') {
      distanceMeters = boundedNumber(body.distanceMeters, undefined, 0, 1000000,
        'distanceMeters', 'INVALID_DISTANCE');
      if (distanceMeters === undefined) {
        throw invalid('INVALID_DISTANCE', 'distanceMeters is required for dwithin.');
      }
    }
  }
  const { result } = await ctx.store.topologyOperation(
    ctx.key.tenantId, operation, { a, b, distanceMeters },
  );
  return {
    status: 200,
    body: {
      data: {
        operation,
        result,
        ...(distanceMeters !== undefined ? { distanceMeters } : {}),
        engine: engineOf(ctx),
        note: topologyNote(ctx) +
          (result === null ? ' Result is null: the operation produced an empty geometry.' : ''),
      },
    },
  };
}

async function topologyNearest(ctx, body) {
  const point = requirePoint(body.point, 'point');
  const limit = body.limit === undefined ? 5
    : boundedNumber(body.limit, 5, 1, 100, 'limit', 'INVALID_PAGINATION');
  if (!Number.isInteger(limit)) {
    throw invalid('INVALID_PAGINATION', 'limit must be an integer.');
  }
  let features = null;
  if (body.features !== undefined) {
    const list = Array.isArray(body.features)
      ? body.features
      : (body.features?.type === 'FeatureCollection' ? body.features.features : null);
    if (!Array.isArray(list)) {
      throw invalid('INVALID_FEATURES',
        'features must be an array of Features or a FeatureCollection.');
    }
    if (list.length > 10000) {
      throw invalid('TOO_MANY_FEATURES', 'At most 10000 features per nearest request.');
    }
    features = list.map((feature, index) => {
      if (!isPlainObject(feature) || feature.type !== 'Feature') {
        throw invalid('INVALID_FEATURE',
          `Feature at index ${index} must be a GeoJSON Feature.`, { index });
      }
      const geometry = requireGeometry(feature, `features[${index}]`);
      return {
        ...(feature.id !== undefined ? { id: feature.id } : {}),
        geometry,
        properties: isPlainObject(feature.properties) ? feature.properties : {},
      };
    });
  }
  const layerId = typeof body.layerId === 'string' && body.layerId !== '' ? body.layerId : null;
  if (!layerId && !features) {
    throw invalid('INVALID_NEAREST_PARAMS',
      'Provide layerId (search a stored layer) and/or features (search supplied features).');
  }
  const found = await ctx.store.nearestFeatures(ctx.key.tenantId, point, {
    layerId, features: features ?? [], limit,
  });
  if (found === null) throw notFound('LAYER_NOT_FOUND', 'Layer not found.');
  return {
    status: 200,
    body: {
      data: {
        operation: 'nearest',
        result: {
          type: 'FeatureCollection',
          features: found.map(({ feature, distanceMeters }) => ({
            type: 'Feature',
            ...(feature.id !== undefined ? { id: feature.id } : {}),
            geometry: feature.geometry,
            properties: {
              ...(feature.properties ?? {}),
              _distanceMeters: Math.round(distanceMeters * 10) / 10,
            },
          })),
        },
        engine: engineOf(ctx),
        note: (isProduction(ctx)
          ? 'Distances computed in PostGIS (ST_Distance on geography, metres), ascending.'
          : 'Dev-memory mode: JS distances in a local projection (metres), ascending; ' +
            'production uses PostGIS ST_Distance on geography.'),
      },
    },
  };
}

// ---- Road networks ----

const ROAD_NETWORK_NOTE =
  'Graph built by snapping LineString endpoints within ' +
  `${ROAD_SNAP_METERS} m and splitting lines at vertices shared with other ` +
  'endpoints; crossings without a shared vertex are not connected ' +
  '(no planarization). Edge weight: durationSeconds, else cost ' +
  '(seconds-equivalent), else length / speedKmh (default ' +
  `${DEFAULT_SPEED_KMH} km/h). oneway is honoured when declared. ` +
  'The deployed PostGIS image has no pgRouting/H3 extension, so routing ' +
  'is a backend Dijkstra over this stored graph. Times are static ' +
  'estimates from declared speeds — not real-time navigation, no ' +
  'traffic or turn restrictions. Uploading a network replaces nothing: ' +
  'each upload is a new immutable version under its own id; delete the ' +
  'old id when superseded.';

const MAX_ROAD_FEATURES = 20000;
const MAX_ROAD_VERTICES = 400000;

export async function createRoadNetwork(ctx) {
  const body = ctx.body ?? {};
  const name = requireName(body);
  const id = optionalId(body) ?? randomUUID();
  const source = body.source === undefined || body.source === null
    ? null
    : String(body.source).slice(0, 500);
  const geojson = body.geojson;
  if (!isPlainObject(geojson) || geojson.type !== 'FeatureCollection' ||
      !Array.isArray(geojson.features)) {
    throw invalid('INVALID_GEOJSON',
      'geojson must be a GeoJSON FeatureCollection of LineString features.');
  }
  if (geojson.features.length === 0) {
    throw invalid('INVALID_GEOJSON', 'geojson.features must not be empty.');
  }
  if (geojson.features.length > MAX_ROAD_FEATURES) {
    throw invalid('TOO_MANY_FEATURES',
      `At most ${MAX_ROAD_FEATURES} road features per network.`,
      { limit: MAX_ROAD_FEATURES, received: geojson.features.length });
  }
  const lines = [];
  let vertices = 0;
  geojson.features.forEach((feature, index) => {
    if (!isPlainObject(feature) || feature.type !== 'Feature') {
      throw invalid('INVALID_FEATURE',
        `Feature at index ${index} must be a GeoJSON Feature.`, { index });
    }
    const geometry = feature.geometry;
    if (!isPlainObject(geometry) ||
        !['LineString', 'MultiLineString'].includes(geometry.type)) {
      throw invalid('INVALID_GEOMETRY',
        `Feature at index ${index}: road geometry must be LineString (or MultiLineString).`,
        { index });
    }
    const error = validateGeometry(geometry, 'line');
    if (error) {
      throw invalid('INVALID_GEOMETRY', `Feature at index ${index}: ${error}.`, { index });
    }
    const properties = isPlainObject(feature.properties) ? feature.properties : {};
    for (const field of ['cost', 'durationSeconds', 'speedKmh']) {
      if (properties[field] !== undefined && properties[field] !== null &&
          !(Number(properties[field]) > 0)) {
        throw invalid('INVALID_ROAD_PROPERTIES',
          `Feature at index ${index}: properties.${field} must be a positive number when present.`,
          { index, field });
      }
    }
    const partsList = geometry.type === 'LineString'
      ? [geometry.coordinates]
      : geometry.coordinates;
    for (const coordinates of partsList) {
      vertices += coordinates.length;
      lines.push({ coordinates, properties });
    }
  });
  if (vertices > MAX_ROAD_VERTICES) {
    throw invalid('TOO_MANY_VERTICES',
      `At most ${MAX_ROAD_VERTICES} vertices per network.`,
      { limit: MAX_ROAD_VERTICES, received: vertices });
  }
  const graph = buildRoadGraph(lines);
  if (graph.edges.length === 0) {
    throw invalid('INVALID_GEOJSON',
      'No usable road edges: every LineString collapsed to zero length.');
  }
  const result = await ctx.store.createRoadNetwork(ctx.key.tenantId, {
    id, name, source, note: ROAD_NETWORK_NOTE, graph,
  });
  if (result.conflict) {
    throw new HttpError(409, 'ROAD_NETWORK_EXISTS',
      `Road network id "${id}" already exists in this tenant; ` +
      'upload a new version under a new id or delete the old one first.');
  }
  return { status: 201, body: { data: result.network } };
}

export async function listRoadNetworks(ctx) {
  return { status: 200, body: { data: await ctx.store.listRoadNetworks(ctx.key.tenantId) } };
}

export async function getRoadNetwork(ctx) {
  const network = await ctx.store.getRoadNetwork(ctx.key.tenantId, ctx.params.id);
  if (!network) throw notFound('ROAD_NETWORK_NOT_FOUND', 'Road network not found.');
  return { status: 200, body: { data: network } };
}

export async function deleteRoadNetwork(ctx) {
  const deleted = await ctx.store.deleteRoadNetwork(ctx.key.tenantId, ctx.params.id);
  if (!deleted) throw notFound('ROAD_NETWORK_NOT_FOUND', 'Road network not found.');
  return { status: 200, body: { data: { id: ctx.params.id, deleted: true } } };
}

async function loadGraph(ctx, body) {
  const networkId = body.networkId;
  if (typeof networkId !== 'string' || networkId === '') {
    throw invalid('INVALID_NETWORK_ID', 'networkId is required.');
  }
  const graph = await ctx.store.getRoadGraph(ctx.key.tenantId, networkId);
  if (!graph) throw notFound('ROAD_NETWORK_NOT_FOUND', 'Road network not found.');
  return graph;
}

async function topologyRoute(ctx, body) {
  const graph = await loadGraph(ctx, body);
  const from = requirePoint(body.from, 'from');
  const to = requirePoint(body.to, 'to');
  const start = nearestNode(graph.nodes, from);
  const end = nearestNode(graph.nodes, to);
  const { dist, prev } = dijkstra(graph.nodes, graph.edges, start.node.id);
  const route = reconstructRoute(prev, start.node.id, end.node.id);
  if (!route) {
    throw new HttpError(422, 'ROUTE_NOT_FOUND',
      'No route exists between the snapped start and end nodes in this ' +
      'network (disconnected components or oneway restrictions).',
      {
        networkId: graph.network.id,
        componentCount: graph.network.componentCount,
        snapDistanceMeters: { from: start.distanceMeters, to: end.distanceMeters },
      });
  }
  const distanceMeters = route.edges.reduce((s, step) => s + step.edge.lengthMeters, 0);
  const durationSeconds = dist.get(end.node.id) ?? 0;
  const geometry = route.edges.length
    ? routeGeometry(route.edges)
    : { type: 'LineString', coordinates: [start.node.position, end.node.position] };
  return {
    status: 200,
    body: {
      data: {
        operation: 'route',
        networkId: graph.network.id,
        result: {
          type: 'Feature',
          geometry,
          properties: {
            distanceMeters: Math.round(distanceMeters * 10) / 10,
            durationSeconds: Math.round(durationSeconds * 10) / 10,
            pathNodeCount: route.nodeIds.length,
            edgeIds: route.edges.map((step) => step.edge.id),
          },
        },
        distanceMeters: Math.round(distanceMeters * 10) / 10,
        durationSeconds: Math.round(durationSeconds * 10) / 10,
        pathNodeCount: route.nodeIds.length,
        snapDistanceMeters: { from: start.distanceMeters, to: end.distanceMeters },
        engine: 'backend-dijkstra',
        note: 'Shortest path by static edge duration over the stored graph ' +
          '(backend Dijkstra; no pgRouting in the deployed PostGIS image). ' +
          'Start/end snap to the nearest graph node; the off-network snap ' +
          'segment is not part of the route geometry and its distance is ' +
          'reported in snapDistanceMeters. Duration is a static estimate ' +
          'from declared speeds, not real-time navigation.',
      },
    },
  };
}

const ISOCHRONE_BUFFER_METERS = 50;

async function topologyIsochrone(ctx, body) {
  const graph = await loadGraph(ctx, body);
  const from = requirePoint(body.from, 'from');
  const maxMinutes = boundedNumber(body.maxMinutes, undefined, 0.1, 1440,
    'maxMinutes', 'INVALID_ISOCHRONE_PARAMS');
  if (maxMinutes === undefined) {
    throw invalid('INVALID_ISOCHRONE_PARAMS', 'maxMinutes is required.');
  }
  const start = nearestNode(graph.nodes, from);
  const { dist } = dijkstra(graph.nodes, graph.edges, start.node.id);
  const maxSeconds = maxMinutes * 60;
  const reachable = reachableEdges(graph.edges, dist, maxSeconds);
  const reachableNodeCount = [...dist.values()].filter((d) => d <= maxSeconds).length;

  let geometry = null;
  let geometryEngine = 'js-approx';
  if (reachable.length) {
    geometry = await ctx.store.bufferUnionEdges(
      ctx.key.tenantId, graph.network.id,
      reachable.map((e) => e.id), ISOCHRONE_BUFFER_METERS,
    );
    if (geometry) geometryEngine = 'postgis';
    else {
      geometry = jsBufferUnionOfLines(
        reachable.map((e) => e.geometry.coordinates), ISOCHRONE_BUFFER_METERS,
      );
    }
  }
  if (!geometry) {
    geometry = circlePolygon(start.node.position, ISOCHRONE_BUFFER_METERS);
  }
  return {
    status: 200,
    body: {
      data: {
        operation: 'isochrone',
        networkId: graph.network.id,
        result: {
          type: 'Feature',
          geometry,
          properties: {
            maxMinutes,
            reachableEdgeCount: reachable.length,
            reachableNodeCount,
          },
        },
        reachableEdgeCount: reachable.length,
        reachableNodeCount,
        snapDistanceMeters: start.distanceMeters,
        engine: `backend-dijkstra+${geometryEngine}`,
        note: 'Approximation: edges fully traversable within maxMinutes ' +
          '(static speeds, backend Dijkstra) buffered by ' +
          `${ISOCHRONE_BUFFER_METERS} m and unioned` +
          (geometryEngine === 'postgis'
            ? ' in PostGIS (ST_Union/ST_Buffer).'
            : ' via JS marching squares in dev-memory mode.') +
          ' Partially reachable edges are excluded, so the boundary ' +
          'understates reach along long edges. Not real-time navigation.',
      },
    },
  };
}

// ---- Geofences ----

function parseGeofenceBody(body, { partial = false } = {}) {
  const patch = {};
  if (!partial || body.name !== undefined) patch.name = requireName(body);
  if (!partial || body.geometry !== undefined) {
    patch.geometry = requireGeometry(body.geometry, 'geometry', 'polygon');
  }
  if (!partial || body.hysteresisMeters !== undefined) {
    patch.hysteresisMeters = boundedNumber(
      body.hysteresisMeters, 10, 0, 10000, 'hysteresisMeters', 'INVALID_GEOFENCE');
  }
  if (!partial || body.minDwellSeconds !== undefined) {
    patch.minDwellSeconds = boundedNumber(
      body.minDwellSeconds, 0, 0, 86400, 'minDwellSeconds', 'INVALID_GEOFENCE');
  }
  if (!partial || body.enabled !== undefined) {
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      throw invalid('INVALID_GEOFENCE', 'enabled must be a boolean.');
    }
    patch.enabled = body.enabled ?? true;
  }
  return patch;
}

export async function createGeofence(ctx) {
  const body = ctx.body ?? {};
  const id = optionalId(body) ?? randomUUID();
  const result = await ctx.store.createGeofence(ctx.key.tenantId, {
    id, ...parseGeofenceBody(body),
  });
  if (result.conflict) {
    throw new HttpError(409, 'GEOFENCE_EXISTS',
      `Geofence id "${id}" already exists in this tenant.`);
  }
  return { status: 201, body: { data: result.geofence } };
}

export async function listGeofences(ctx) {
  return { status: 200, body: { data: await ctx.store.listGeofences(ctx.key.tenantId) } };
}

export async function getGeofence(ctx) {
  const geofence = await ctx.store.getGeofence(ctx.key.tenantId, ctx.params.id);
  if (!geofence) throw notFound('GEOFENCE_NOT_FOUND', 'Geofence not found.');
  return { status: 200, body: { data: geofence } };
}

export async function updateGeofence(ctx) {
  const body = ctx.body ?? {};
  const patch = parseGeofenceBody(body, { partial: true });
  if (Object.keys(patch).length === 0) {
    throw invalid('EMPTY_PATCH',
      'Provide at least one of name, geometry, hysteresisMeters, minDwellSeconds, enabled.');
  }
  const result = await ctx.store.updateGeofence(
    ctx.key.tenantId, ctx.params.id, patch, optionalExpectedVersion(body),
  );
  if (!result) throw notFound('GEOFENCE_NOT_FOUND', 'Geofence not found.');
  if (result.conflict) {
    throw new HttpError(409, 'GEOFENCE_VERSION_CONFLICT',
      'Geofence was modified since the version you based this edit on; reload and retry.',
      { currentVersion: result.currentVersion });
  }
  return { status: 200, body: { data: result.geofence } };
}

export async function deleteGeofence(ctx) {
  const deleted = await ctx.store.deleteGeofence(ctx.key.tenantId, ctx.params.id);
  if (!deleted) throw notFound('GEOFENCE_NOT_FOUND', 'Geofence not found.');
  return {
    status: 200,
    body: {
      data: {
        id: ctx.params.id, deleted: true,
        note: 'Geofence states were removed; past events are kept with ' +
          'geofenceId null and the geofence name snapshot.',
      },
    },
  };
}

export async function listGeofenceEvents(ctx) {
  const geofence = await ctx.store.getGeofence(ctx.key.tenantId, ctx.params.id);
  if (!geofence) throw notFound('GEOFENCE_NOT_FOUND', 'Geofence not found.');
  const limit = parseLimit(ctx.query);
  const events = await ctx.store.listEvents(ctx.key.tenantId, {
    geofenceId: ctx.params.id, limit, mode: 'latest',
  });
  return { status: 200, body: { data: events } };
}

// ---- Tracks & events ----

export async function createTrack(ctx) {
  const body = ctx.body ?? {};
  const id = optionalId(body) ?? randomUUID();
  if (body.name !== undefined && body.name !== null &&
      (typeof body.name !== 'string' || body.name.length > 200)) {
    throw invalid('INVALID_NAME', 'name must be a string of at most 200 characters.');
  }
  if (body.subjectId !== undefined && body.subjectId !== null &&
      (typeof body.subjectId !== 'string' || body.subjectId.length > 200)) {
    throw invalid('INVALID_FIELD', 'subjectId must be a string of at most 200 characters.');
  }
  const result = await ctx.store.createTrack(ctx.key.tenantId, {
    id, name: body.name ?? null, subjectId: body.subjectId ?? null,
  });
  if (result.conflict) {
    throw new HttpError(409, 'TRACK_EXISTS',
      `Track id "${id}" already exists in this tenant.`);
  }
  return { status: 201, body: { data: result.track } };
}

export async function listTracks(ctx) {
  return { status: 200, body: { data: await ctx.store.listTracks(ctx.key.tenantId) } };
}

export async function getTrack(ctx) {
  const track = await ctx.store.getTrack(ctx.key.tenantId, ctx.params.id);
  if (!track) throw notFound('TRACK_NOT_FOUND', 'Track not found.');
  return { status: 200, body: { data: track } };
}

const MAX_POSITIONS_PER_REQUEST = 5000;

function parsePositions(body) {
  const raw = body.positions;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw invalid('INVALID_POSITIONS', 'positions must be a non-empty array.');
  }
  if (raw.length > MAX_POSITIONS_PER_REQUEST) {
    throw invalid('TOO_MANY_POSITIONS',
      `At most ${MAX_POSITIONS_PER_REQUEST} positions per request.`,
      { limit: MAX_POSITIONS_PER_REQUEST, received: raw.length });
  }
  const positions = raw.map((entry, index) => {
    if (!isPlainObject(entry)) {
      throw invalid('INVALID_POSITION',
        `Position at index ${index} must be an object {lngLat, at, ...}.`, { index });
    }
    const lngLat = extractPoint(entry.lngLat ?? entry.position ?? entry.coordinates);
    if (!lngLat || lngLat[0] < -180 || lngLat[0] > 180 || lngLat[1] < -90 || lngLat[1] > 90) {
      throw invalid('INVALID_POSITION',
        `Position at index ${index}: lngLat must be [lng, lat] within WGS84 ranges.`,
        { index });
    }
    let atMs;
    if (typeof entry.at === 'number' && Number.isFinite(entry.at)) atMs = entry.at;
    else if (typeof entry.at === 'string') atMs = Date.parse(entry.at);
    else if (entry.at === undefined || entry.at === null) atMs = Date.now();
    else atMs = NaN;
    if (!Number.isFinite(atMs)) {
      throw invalid('INVALID_POSITION',
        `Position at index ${index}: at must be an ISO8601 timestamp or epoch milliseconds.`,
        { index });
    }
    let accuracyMeters = null;
    if (entry.accuracyMeters !== undefined && entry.accuracyMeters !== null) {
      accuracyMeters = Number(entry.accuracyMeters);
      if (!Number.isFinite(accuracyMeters) || accuracyMeters < 0) {
        throw invalid('INVALID_POSITION',
          `Position at index ${index}: accuracyMeters must be a non-negative number.`,
          { index });
      }
    }
    return {
      lngLat,
      at: new Date(atMs).toISOString(),
      accuracyMeters,
      source: typeof entry.source === 'string' ? entry.source.slice(0, 100) : null,
    };
  });
  // Real samples, evaluated in sample-time order. Nothing is interpolated
  // between them; gaps are measured and reported.
  positions.sort((a, b) => a.at.localeCompare(b.at));
  return positions;
}

// In-process SSE subscribers per tenant. Events generated by another API
// replica are not pushed live (single-instance phase 2); clients can
// reconnect with ?since=<lastEventId> to replay from the events table.
const sseSubscribers = new Map(); // tenantId -> Set<send(eventName, data)>

export function publishSse(tenantId, eventName, data) {
  const subscribers = sseSubscribers.get(tenantId);
  if (!subscribers) return;
  for (const send of subscribers) {
    try { send(eventName, data); } catch { /* dead socket cleaned on close */ }
  }
}

export async function reportPositions(ctx) {
  const body = ctx.body ?? {};
  const trackId = body.trackId;
  if (typeof trackId !== 'string' || !ID_PATTERN.test(trackId)) {
    throw invalid('INVALID_TRACK_ID',
      'trackId is required: 1-128 characters of [A-Za-z0-9._-].');
  }
  const gapSeconds = boundedNumber(body.gapSeconds, 120, 1, 86400,
    'gapSeconds', 'INVALID_GAP');
  const positions = parsePositions(body);
  const result = await ctx.store.ingestPositions(
    ctx.key.tenantId, trackId, positions, gapSeconds,
  );
  for (const event of result.events) {
    publishSse(ctx.key.tenantId, `geofence:${event.type}`, event);
  }
  publishSse(ctx.key.tenantId, 'track:update', {
    trackId,
    accepted: result.accepted,
    lastPosition: result.lastPosition,
    lastAt: result.lastAt,
    gaps: result.gaps,
  });
  return {
    status: 201,
    body: {
      data: {
        trackId,
        trackCreated: result.trackCreated,
        accepted: result.accepted,
        events: result.events,
        gaps: result.gaps,
        ...(result.ignoredOutOfOrder
          ? { ignoredOutOfOrder: result.ignoredOutOfOrder }
          : {}),
        note: 'Positions are stored as reported and evaluated in sample-time ' +
          'order; nothing is interpolated between samples. Gaps longer than ' +
          'gapSeconds are listed, and a fence crossing inside such a gap ' +
          'yields an "uncertain" event instead of a fabricated enter/exit.' +
          (result.trackCreated
            ? ' The track did not exist and was auto-created (name = trackId).'
            : '') +
          (result.ignoredOutOfOrder
            ? ' Out-of-order samples (at <= last processed) were stored but ' +
              'not re-evaluated against geofences.'
            : ''),
      },
    },
  };
}

export async function listTrackPositions(ctx) {
  const limit = parseLimit(ctx.query, 1000, 10000);
  const gapSeconds = boundedNumber(
    ctx.query.get('gapSeconds') === null ? undefined : Number(ctx.query.get('gapSeconds')),
    120, 1, 86400, 'gapSeconds', 'INVALID_GAP',
  );
  const parseTime = (raw, field) => {
    if (raw === null) return null;
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) {
      throw invalid('INVALID_TIME_RANGE', `${field} must be an ISO8601 timestamp.`);
    }
    return new Date(ms).toISOString();
  };
  const from = parseTime(ctx.query.get('from'), 'from');
  const to = parseTime(ctx.query.get('to'), 'to');
  const result = await ctx.store.listTrackPoints(ctx.key.tenantId, ctx.params.id, {
    from, to, limit,
  });
  if (!result) throw notFound('TRACK_NOT_FOUND', 'Track not found.');
  const gaps = [];
  for (let i = 1; i < result.points.length; i += 1) {
    const delta = (Date.parse(result.points[i].at) -
      Date.parse(result.points[i - 1].at)) / 1000;
    if (delta > gapSeconds) {
      gaps.push({
        fromAt: result.points[i - 1].at,
        toAt: result.points[i].at,
        durationSeconds: Math.round(delta * 10) / 10,
      });
    }
  }
  return {
    status: 200,
    body: {
      data: {
        trackId: ctx.params.id,
        points: result.points,
        gaps,
        meta: {
          total: result.total,
          returned: result.points.length,
          truncated: result.truncated,
          gapSeconds,
          note: 'Real reported samples only, chronological; gaps are ' +
            'measured between samples and positions are never interpolated. ' +
            (from
              ? 'With from: earliest points in range.'
              : 'Without from: latest points.'),
        },
      },
    },
  };
}

export async function listTrackEvents(ctx) {
  const track = await ctx.store.getTrack(ctx.key.tenantId, ctx.params.id);
  if (!track) throw notFound('TRACK_NOT_FOUND', 'Track not found.');
  const limit = parseLimit(ctx.query);
  const events = await ctx.store.listEvents(ctx.key.tenantId, {
    trackId: ctx.params.id, limit, mode: 'latest',
  });
  return { status: 200, body: { data: events } };
}

export async function listEvents(ctx) {
  const limit = parseLimit(ctx.query);
  const events = await ctx.store.listEvents(ctx.key.tenantId, {
    trackId: ctx.query.get('trackId') || undefined,
    geofenceId: ctx.query.get('geofenceId') || undefined,
    limit,
    mode: 'latest',
  });
  return {
    status: 200,
    body: {
      data: events,
      meta: { returned: events.length, order: 'chronological within the latest page' },
    },
  };
}

/**
 * SSE stream. The app pipeline has already authenticated, authorized
 * (track:read), rate-limited, quota-charged (once, at connect) and will
 * audit this request when the handler returns; the socket then stays
 * open under this handler's timers until the client disconnects.
 * ?since=<eventId> or ?since=<ISO8601> replays stored geofence events
 * first (track:update is live-only and is not replayed).
 */
export async function streamEvents(ctx) {
  const sinceRaw = ctx.query.get('since');
  let sinceId;
  let sinceAt;
  if (sinceRaw) {
    if (/^\d+$/.test(sinceRaw)) sinceId = Number(sinceRaw);
    else if (Number.isFinite(Date.parse(sinceRaw))) {
      sinceAt = new Date(Date.parse(sinceRaw)).toISOString();
    } else {
      throw invalid('INVALID_SINCE',
        'since must be a numeric event id or an ISO8601 timestamp.');
    }
  }
  const replay = sinceRaw
    ? await ctx.store.listEvents(ctx.key.tenantId, {
      limit: 1000, sinceId, sinceAt, mode: 'since',
    })
    : [];

  const { req, res, baseHeaders } = ctx;
  if (res.destroyed || req.destroyed) return { status: 200, streamed: true };
  res.writeHead(200, {
    ...baseHeaders,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = (eventName, data) => {
    if (res.writableEnded) return;
    const idLine = data && data.id !== undefined ? `id: ${data.id}\n` : '';
    res.write(`${idLine}event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  send('ready', {
    replayed: replay.length,
    note: 'Live geofence:enter/exit/uncertain and track:update events for ' +
      'this tenant. Reconnect with ?since=<last event id> to replay ' +
      'stored geofence events; track:update is live-only.',
  });
  for (const event of replay) send(`geofence:${event.type}`, event);

  const tenantId = ctx.key.tenantId;
  if (!sseSubscribers.has(tenantId)) sseSubscribers.set(tenantId, new Set());
  sseSubscribers.get(tenantId).add(send);
  const heartbeatMs = ctx.config.sseHeartbeatMs ?? 15000;
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(': heartbeat\n\n');
  }, heartbeatMs);
  heartbeat.unref?.();
  const cleanup = () => {
    clearInterval(heartbeat);
    sseSubscribers.get(tenantId)?.delete(send);
  };
  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);
  return { status: 200, streamed: true };
}

// ---- Rich resources ----

export const RESOURCE_FIELD_TYPES = [
  'string', 'number', 'integer', 'boolean', 'enum', 'array', 'object',
];

export const RESOURCE_CATEGORY_TEMPLATES = [
  {
    id: 'hotel', name: '酒店', icon: 'hotel',
    fields: [
      { name: 'starLevel', label: '星级', type: 'integer', required: false },
      { name: 'rooms', label: '客房数', type: 'integer', required: false },
      { name: 'phone', label: '电话', type: 'string', required: false },
      { name: 'address', label: '地址', type: 'string', required: false },
      { name: 'checkInTime', label: '入住时间', type: 'string', required: false },
      { name: 'hasParking', label: '有停车场', type: 'boolean', required: false },
    ],
    detailCard: { title: 'name', fields: ['starLevel', 'phone', 'address', 'checkInTime'] },
    filters: [{ field: 'starLevel', label: '星级' }, { field: 'hasParking', label: '有停车场' }],
  },
  {
    id: 'scenic', name: '景区', icon: 'scenic',
    fields: [
      { name: 'level', label: '等级', type: 'enum', required: false, options: ['5A', '4A', '3A', '2A', '1A', '未评级'] },
      { name: 'ticketPrice', label: '门票价（元）', type: 'number', required: false },
      { name: 'openHours', label: '开放时间', type: 'string', required: false },
      { name: 'phone', label: '电话', type: 'string', required: false },
      { name: 'address', label: '地址', type: 'string', required: false },
    ],
    detailCard: { title: 'name', fields: ['level', 'ticketPrice', 'openHours', 'phone'] },
    filters: [{ field: 'level', label: '等级' }],
  },
  {
    id: 'restaurant', name: '餐饮', icon: 'restaurant',
    fields: [
      { name: 'cuisine', label: '菜系', type: 'string', required: false },
      { name: 'avgPrice', label: '人均（元）', type: 'number', required: false },
      { name: 'phone', label: '电话', type: 'string', required: false },
      { name: 'address', label: '地址', type: 'string', required: false },
      { name: 'openHours', label: '营业时间', type: 'string', required: false },
    ],
    detailCard: { title: 'name', fields: ['cuisine', 'avgPrice', 'phone', 'openHours'] },
    filters: [{ field: 'cuisine', label: '菜系' }],
  },
  {
    id: 'parking', name: '停车场', icon: 'parking',
    fields: [
      { name: 'capacity', label: '车位数', type: 'integer', required: false },
      { name: 'pricePerHour', label: '每小时价格（元）', type: 'number', required: false },
      { name: 'isIndoor', label: '室内', type: 'boolean', required: false },
      { name: 'address', label: '地址', type: 'string', required: false },
    ],
    detailCard: { title: 'name', fields: ['capacity', 'pricePerHour', 'isIndoor'] },
    filters: [{ field: 'isIndoor', label: '室内' }],
  },
];

export async function listResourceCategoryTemplates() {
  return {
    status: 200,
    body: {
      data: RESOURCE_CATEGORY_TEMPLATES,
      meta: {
        note: 'Built-in templates only: POST one (optionally edited) to ' +
          '/api/v1/resource-categories to create the category in your tenant.',
      },
    },
  };
}

function parseCategoryFields(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw invalid('INVALID_CATEGORY_FIELDS', 'fields must be an array.');
  }
  if (raw.length > 100) {
    throw invalid('INVALID_CATEGORY_FIELDS', 'At most 100 fields per category.');
  }
  const seen = new Set();
  return raw.map((field, index) => {
    if (!isPlainObject(field) || typeof field.name !== 'string' ||
        !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(field.name)) {
      throw invalid('INVALID_CATEGORY_FIELDS',
        `Field at index ${index}: name must match [A-Za-z][A-Za-z0-9_]*.`, { index });
    }
    if (seen.has(field.name)) {
      throw invalid('INVALID_CATEGORY_FIELDS',
        `Duplicate field name "${field.name}".`, { index, field: field.name });
    }
    seen.add(field.name);
    const type = field.type ?? 'string';
    if (!RESOURCE_FIELD_TYPES.includes(type)) {
      throw invalid('INVALID_CATEGORY_FIELDS',
        `Field "${field.name}": type must be one of ${RESOURCE_FIELD_TYPES.join(', ')}.`,
        { index, field: field.name });
    }
    const parsed = {
      name: field.name,
      label: typeof field.label === 'string' && field.label !== ''
        ? field.label.slice(0, 100)
        : field.name,
      type,
      required: field.required === true,
    };
    if (type === 'enum') {
      if (!Array.isArray(field.options) || field.options.length === 0 ||
          field.options.some((o) => typeof o !== 'string' || o === '')) {
        throw invalid('INVALID_CATEGORY_FIELDS',
          `Field "${field.name}": enum fields need a non-empty options array of strings.`,
          { index, field: field.name });
      }
      parsed.options = [...new Set(field.options)].slice(0, 200);
    }
    return parsed;
  });
}

function parseCategoryBody(body, { partial = false } = {}) {
  const patch = {};
  if (!partial || body.name !== undefined) patch.name = requireName(body);
  if (!partial || body.fields !== undefined) patch.fields = parseCategoryFields(body.fields);
  if (!partial || body.icon !== undefined) {
    if (body.icon !== undefined && body.icon !== null &&
        (typeof body.icon !== 'string' || body.icon.length > 200)) {
      throw invalid('INVALID_FIELD', 'icon must be a string of at most 200 characters or null.');
    }
    patch.icon = body.icon ?? null;
  }
  for (const field of ['detailCard', 'filters']) {
    if (!partial || body[field] !== undefined) {
      const value = body[field];
      if (value !== undefined && value !== null &&
          !isPlainObject(value) && !Array.isArray(value)) {
        throw invalid('INVALID_FIELD', `${field} must be a JSON object/array or null.`);
      }
      patch[field] = value ?? null;
    }
  }
  return patch;
}

export async function createResourceCategory(ctx) {
  const body = ctx.body ?? {};
  let id = optionalId(body, { slug: true });
  const parsed = parseCategoryBody(body);
  if (!id) {
    const slug = parsed.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '').slice(0, 48);
    id = slug || `category-${randomUUID().slice(0, 8)}`;
  }
  const result = await ctx.store.createResourceCategory(ctx.key.tenantId, { id, ...parsed });
  if (result.conflict) {
    throw new HttpError(409, 'RESOURCE_CATEGORY_EXISTS',
      `Resource category id "${id}" already exists in this tenant.`);
  }
  return { status: 201, body: { data: result.category } };
}

export async function listResourceCategories(ctx) {
  return {
    status: 200,
    body: { data: await ctx.store.listResourceCategories(ctx.key.tenantId) },
  };
}

export async function getResourceCategory(ctx) {
  const category = await ctx.store.getResourceCategory(ctx.key.tenantId, ctx.params.id);
  if (!category) throw notFound('RESOURCE_CATEGORY_NOT_FOUND', 'Resource category not found.');
  return { status: 200, body: { data: category } };
}

export async function updateResourceCategory(ctx) {
  const body = ctx.body ?? {};
  const patch = parseCategoryBody(body, { partial: true });
  if (Object.keys(patch).length === 0) {
    throw invalid('EMPTY_PATCH',
      'Provide at least one of name, fields, icon, detailCard, filters.');
  }
  const result = await ctx.store.updateResourceCategory(
    ctx.key.tenantId, ctx.params.id, patch, optionalExpectedVersion(body),
  );
  if (!result) throw notFound('RESOURCE_CATEGORY_NOT_FOUND', 'Resource category not found.');
  if (result.conflict) {
    throw new HttpError(409, 'RESOURCE_CATEGORY_VERSION_CONFLICT',
      'Category was modified since the version you based this edit on; reload and retry.',
      { currentVersion: result.currentVersion });
  }
  return {
    status: 200,
    body: {
      data: {
        ...result.category,
        ...(patch.fields !== undefined
          ? {
            note: 'Field schema changed: existing resources are not ' +
              'retroactively revalidated; new/updated resources must ' +
              'satisfy the new schema.',
          }
          : {}),
      },
    },
  };
}

export async function deleteResourceCategory(ctx) {
  const result = await ctx.store.deleteResourceCategory(ctx.key.tenantId, ctx.params.id);
  if (!result) throw notFound('RESOURCE_CATEGORY_NOT_FOUND', 'Resource category not found.');
  if (result.inUse) {
    throw new HttpError(409, 'RESOURCE_CATEGORY_IN_USE',
      `Category still has ${result.inUse} resource(s); delete or move them first.`,
      { resourceCount: result.inUse });
  }
  return { status: 200, body: { data: { id: ctx.params.id, deleted: true } } };
}

/** Validate resource properties against the category field schema. */
function validateResourceProperties(category, properties) {
  const errors = [];
  for (const field of category.fields ?? []) {
    const value = properties[field.name];
    const absent = value === undefined || value === null || value === '';
    if (absent) {
      if (field.required) {
        errors.push({ field: field.name, reason: 'required field is missing' });
      }
      continue;
    }
    const typeOk = {
      string: typeof value === 'string',
      number: typeof value === 'number' && Number.isFinite(value),
      integer: Number.isInteger(value),
      boolean: typeof value === 'boolean',
      enum: typeof value === 'string',
      array: Array.isArray(value),
      object: isPlainObject(value),
    }[field.type] ?? true;
    if (!typeOk) {
      errors.push({ field: field.name, reason: `expected type ${field.type}` });
      continue;
    }
    if (field.type === 'enum' && Array.isArray(field.options) &&
        !field.options.includes(value)) {
      errors.push({
        field: field.name,
        reason: `value must be one of: ${field.options.join(', ')}`,
      });
    }
  }
  return errors;
}

function parseResourceBody(body, { partial = false } = {}) {
  const patch = {};
  if (!partial || body.categoryId !== undefined) {
    if (typeof body.categoryId !== 'string' || body.categoryId === '') {
      throw invalid('INVALID_CATEGORY_ID', 'categoryId is required.');
    }
    patch.categoryId = body.categoryId;
  }
  if (!partial || body.name !== undefined) patch.name = requireName(body);
  if (body.geometry !== undefined) {
    patch.geometry = body.geometry === null
      ? null
      : requireGeometry(body.geometry, 'geometry');
  }
  if (!partial || body.position !== undefined) {
    if (body.position !== undefined && body.position !== null) {
      patch.position = requirePoint(body.position, 'position');
    } else if (patch.geometry?.type === 'Point') {
      patch.position = patch.geometry.coordinates;
    } else if (!partial) {
      throw invalid('INVALID_POSITION',
        'position [lng, lat] is required (or provide a Point geometry).');
    }
  }
  if (!partial && patch.geometry === undefined) {
    patch.geometry = { type: 'Point', coordinates: patch.position };
  }
  if (!partial || body.properties !== undefined) {
    if (body.properties !== undefined && !isPlainObject(body.properties)) {
      throw invalid('INVALID_PROPERTIES', 'properties must be a JSON object.');
    }
    patch.properties = body.properties ?? {};
  }
  return patch;
}

export async function createResource(ctx) {
  const body = ctx.body ?? {};
  const id = optionalId(body) ?? randomUUID();
  const parsed = parseResourceBody(body);
  const category = await ctx.store.getResourceCategory(ctx.key.tenantId, parsed.categoryId);
  if (!category) throw notFound('RESOURCE_CATEGORY_NOT_FOUND', 'Resource category not found.');
  const errors = validateResourceProperties(category, parsed.properties);
  if (errors.length) {
    throw invalid('RESOURCE_SCHEMA_VALIDATION',
      'Resource properties do not satisfy the category schema.',
      { fields: errors });
  }
  const result = await ctx.store.createResource(ctx.key.tenantId, { id, ...parsed });
  if (result.categoryNotFound) {
    throw notFound('RESOURCE_CATEGORY_NOT_FOUND', 'Resource category not found.');
  }
  if (result.conflict) {
    throw new HttpError(409, 'RESOURCE_EXISTS',
      `Resource id "${id}" already exists in this tenant.`);
  }
  return { status: 201, body: { data: result.resource } };
}

export async function listResources(ctx) {
  const limit = parseLimit(ctx.query, 100, 1000);
  const offsetRaw = ctx.query.get('offset');
  const offset = offsetRaw === null ? 0 : Number(offsetRaw);
  if (!Number.isInteger(offset) || offset < 0) {
    throw invalid('INVALID_PAGINATION', 'offset must be a non-negative integer.');
  }
  const propFilters = {};
  for (const [key, value] of ctx.query.entries()) {
    if (key.startsWith('prop.') && key.length > 5) {
      propFilters[key.slice(5)] = value;
    }
  }
  const { resources, total } = await ctx.store.listResources(ctx.key.tenantId, {
    categoryId: ctx.query.get('category') || undefined,
    bbox: parseBbox(ctx.query.get('bbox')),
    q: ctx.query.get('q') || undefined,
    propFilters,
    limit,
    offset,
  });
  return {
    status: 200,
    body: {
      data: resources,
      meta: {
        total, returned: resources.length,
        truncated: offset + resources.length < total,
      },
    },
  };
}

export async function getResource(ctx) {
  const resource = await ctx.store.getResource(ctx.key.tenantId, ctx.params.id);
  if (!resource) throw notFound('RESOURCE_NOT_FOUND', 'Resource not found.');
  return { status: 200, body: { data: resource } };
}

export async function updateResource(ctx) {
  const body = ctx.body ?? {};
  const current = await ctx.store.getResource(ctx.key.tenantId, ctx.params.id);
  if (!current) throw notFound('RESOURCE_NOT_FOUND', 'Resource not found.');
  const patch = parseResourceBody(body, { partial: true });
  if (Object.keys(patch).length === 0) {
    throw invalid('EMPTY_PATCH',
      'Provide at least one of categoryId, name, position, geometry, properties.');
  }
  if (patch.position !== undefined && patch.geometry === undefined &&
      (!current.geometry || current.geometry.type === 'Point')) {
    patch.geometry = { type: 'Point', coordinates: patch.position };
  }
  const expectedVersion = optionalExpectedVersion(body);
  // Validate the merged result against the (possibly new) category,
  // unless the version is already stale (409 takes precedence).
  if (expectedVersion === undefined || expectedVersion === current.version) {
    const categoryId = patch.categoryId ?? current.categoryId;
    const category = await ctx.store.getResourceCategory(ctx.key.tenantId, categoryId);
    if (!category) {
      throw notFound('RESOURCE_CATEGORY_NOT_FOUND', 'Resource category not found.');
    }
    const merged = { ...current.properties, ...(patch.properties ?? {}) };
    const errors = validateResourceProperties(category, merged);
    if (errors.length) {
      throw invalid('RESOURCE_SCHEMA_VALIDATION',
        'Resource properties do not satisfy the category schema.',
        { fields: errors });
    }
    if (patch.properties !== undefined) patch.properties = merged;
  }
  const result = await ctx.store.updateResource(
    ctx.key.tenantId, ctx.params.id, patch, expectedVersion,
  );
  if (!result) throw notFound('RESOURCE_NOT_FOUND', 'Resource not found.');
  if (result.categoryNotFound) {
    throw notFound('RESOURCE_CATEGORY_NOT_FOUND', 'Resource category not found.');
  }
  if (result.conflict) {
    throw new HttpError(409, 'RESOURCE_VERSION_CONFLICT',
      'Resource was modified since the version you based this edit on; reload and retry.',
      { currentVersion: result.currentVersion });
  }
  return { status: 200, body: { data: result.resource } };
}

export async function deleteResource(ctx) {
  const deleted = await ctx.store.deleteResource(ctx.key.tenantId, ctx.params.id);
  if (!deleted) throw notFound('RESOURCE_NOT_FOUND', 'Resource not found.');
  return { status: 200, body: { data: { id: ctx.params.id, deleted: true } } };
}
