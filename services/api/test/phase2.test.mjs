import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { loadConfig } from '../src/config.mjs';
import { MemoryStore } from '../src/store.mjs';
import { bootstrap, createApp } from '../src/app.mjs';

/**
 * Phase-2 tests against the MemoryStore (JS-approx topology; the
 * PostGIS ST_* path needs a real database and is exercised in Compose).
 * Routing, the geofence state machine and resource schema validation
 * are the same code in both modes.
 */

const BOOTSTRAP_KEY = 'test-bootstrap-key-not-a-real-secret';
const PHASE2_SCOPES = [
  'topology:run', 'geofence:read', 'geofence:write',
  'track:read', 'track:write', 'resource:read', 'resource:write',
  'layer:read', 'layer:write',
];

let server;
let base;
let store;
let config;
let storage;
let otherTenantKey;

function fakeStorage() {
  return {
    configured: true,
    async ping() { return { status: 'ok', detail: 'fake storage for tests' }; },
    async ensureBucket() {},
    async presign(args) {
      return {
        url: `https://storage.example.test/${args.key}?sig=fake`,
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
        expiresIn: 900,
      };
    },
    async getObject() {
      const err = new Error('missing');
      err.code = 'OBJECT_NOT_FOUND';
      throw err;
    },
  };
}

async function call(method, pathname, { key = BOOTSTRAP_KEY, body, url = base } = {}) {
  const res = await fetch(`${url}${pathname}`, {
    method,
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

const square = (lng, lat, half) => ({
  type: 'Polygon',
  coordinates: [[
    [lng - half, lat - half], [lng + half, lat - half],
    [lng + half, lat + half], [lng - half, lat + half],
    [lng - half, lat - half],
  ]],
});
const point = (lng, lat) => ({ type: 'Point', coordinates: [lng, lat] });
const feature = (geometry, properties = {}) => ({ type: 'Feature', geometry, properties });
const lineFeature = (coords, properties = {}) =>
  feature({ type: 'LineString', coordinates: coords }, properties);

const T0 = Date.parse('2026-12-31T00:00:00.000Z');
const at = (seconds) => new Date(T0 + seconds * 1000).toISOString();

before(async () => {
  config = {
    ...loadConfig({}),
    bootstrapKey: BOOTSTRAP_KEY,
    perMinuteLimit: 100000,
    sseHeartbeatMs: 100,
  };
  store = new MemoryStore();
  storage = fakeStorage();
  await bootstrap({ config, store, storage });
  server = createServer(createApp({ config, store, storage }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  const created = await call('POST', '/api/v1/admin/access-keys', {
    body: {
      name: 'other-tenant', tenantSlug: 'other',
      scopes: PHASE2_SCOPES, dailyQuota: 100000,
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  otherTenantKey = created.json.data.accessKey;
});

after(() => server.close());

test('topology predicates with Geometry/Feature inputs, engine + note', async () => {
  const fence = square(121.47, 31.23, 0.005);
  const inside = feature(point(121.47, 31.23));
  const outside = point(121.50, 31.23);

  const contains = await call('POST', '/api/v1/topology/contains', {
    body: { a: fence, b: inside },
  });
  assert.equal(contains.status, 200);
  assert.equal(contains.json.data.result, true);
  assert.equal(contains.json.data.engine, 'js-approx');
  assert.match(contains.json.data.note, /Dev-memory/);

  const containsFalse = await call('POST', '/api/v1/topology/contains', {
    body: { a: fence, b: outside },
  });
  assert.equal(containsFalse.json.data.result, false);

  const within = await call('POST', '/api/v1/topology/within', {
    body: { a: inside, b: fence },
  });
  assert.equal(within.json.data.result, true);

  const intersects = await call('POST', '/api/v1/topology/intersects', {
    body: { a: fence, b: square(121.474, 31.23, 0.005) },
  });
  assert.equal(intersects.json.data.result, true);
  const disjoint = await call('POST', '/api/v1/topology/intersects', {
    body: { a: fence, b: square(121.60, 31.23, 0.005) },
  });
  assert.equal(disjoint.json.data.result, false);

  // ~0.025 deg lng east of the fence edge is well over 1 km away.
  const dwithinNear = await call('POST', '/api/v1/topology/dwithin', {
    body: { a: fence, b: point(121.476, 31.23), distanceMeters: 500 },
  });
  assert.equal(dwithinNear.json.data.result, true);
  const dwithinFar = await call('POST', '/api/v1/topology/dwithin', {
    body: { a: fence, b: outside, distanceMeters: 500 },
  });
  assert.equal(dwithinFar.json.data.result, false);

  const unknown = await call('POST', '/api/v1/topology/centroid', { body: {} });
  assert.equal(unknown.status, 422);
  assert.equal(unknown.json.code, 'UNKNOWN_OPERATION');

  const invalid = await call('POST', '/api/v1/topology/contains', {
    body: { a: { type: 'Polygon', coordinates: [[[0, 0], [1, 1]]] }, b: inside },
  });
  assert.equal(invalid.status, 422);
  assert.equal(invalid.json.code, 'INVALID_GEOMETRY');
  assert.equal(invalid.json.details.field, 'a');
});

test('topology overlay: buffer/union/intersection/difference, empty = null', async () => {
  const buffer = await call('POST', '/api/v1/topology/buffer', {
    body: { a: point(121.47, 31.23), distanceMeters: 200 },
  });
  assert.equal(buffer.status, 200);
  assert.equal(buffer.json.data.result.type, 'Polygon');
  const ring = buffer.json.data.result.coordinates[0];
  assert.ok(ring.length > 20);
  // Buffer reaches roughly 200 m north (~0.0018 deg lat).
  const maxLat = Math.max(...ring.map((p) => p[1]));
  assert.ok(maxLat > 31.2312 && maxLat < 31.2324, `maxLat ${maxLat}`);

  const union = await call('POST', '/api/v1/topology/union', {
    body: { a: square(121.47, 31.23, 0.005), b: square(121.476, 31.23, 0.005) },
  });
  assert.equal(union.json.data.result.type, 'Polygon');

  const intersection = await call('POST', '/api/v1/topology/intersection', {
    body: { a: square(121.47, 31.23, 0.005), b: square(121.476, 31.23, 0.005) },
  });
  assert.equal(intersection.json.data.result.type, 'Polygon');

  const emptyIntersection = await call('POST', '/api/v1/topology/intersection', {
    body: { a: square(121.47, 31.23, 0.005), b: square(121.60, 31.23, 0.005) },
  });
  assert.equal(emptyIntersection.json.data.result, null);
  assert.match(emptyIntersection.json.data.note, /empty/);

  const difference = await call('POST', '/api/v1/topology/difference', {
    body: { a: square(121.47, 31.23, 0.005), b: square(121.47, 31.23, 0.002) },
  });
  assert.equal(difference.json.data.result.type, 'Polygon');
  assert.equal(difference.json.data.result.coordinates.length, 2); // hole ring
});

test('nearest over supplied features and over a stored layer', async () => {
  const features = [
    feature(point(121.480, 31.230), { name: 'far' }),
    feature(point(121.471, 31.230), { name: 'near' }),
    feature(point(121.475, 31.230), { name: 'mid' }),
  ];
  const res = await call('POST', '/api/v1/topology/nearest', {
    body: { point: [121.470, 31.230], features, limit: 2 },
  });
  assert.equal(res.status, 200);
  const found = res.json.data.result.features;
  assert.equal(found.length, 2);
  assert.equal(found[0].properties.name, 'near');
  assert.ok(found[0].properties._distanceMeters < found[1].properties._distanceMeters);
  assert.ok(found[0].properties._distanceMeters > 50 &&
    found[0].properties._distanceMeters < 150);

  const layer = await call('POST', '/api/v1/layers', {
    body: { name: 'pois', geometryType: 'point' },
  });
  const layerId = layer.json.data.id;
  await call('POST', `/api/v1/layers/${layerId}/features`, {
    body: { features },
  });
  const byLayer = await call('POST', '/api/v1/topology/nearest', {
    body: { point: point(121.470, 31.230), layerId, limit: 1 },
  });
  assert.equal(byLayer.json.data.result.features[0].properties.name, 'near');

  const missingLayer = await call('POST', '/api/v1/topology/nearest', {
    body: { point: [121.47, 31.23], layerId: 'no-such-layer' },
  });
  assert.equal(missingLayer.status, 404);

  const crossTenant = await call('POST', '/api/v1/topology/nearest', {
    key: otherTenantKey, body: { point: [121.47, 31.23], layerId },
  });
  assert.equal(crossTenant.status, 404);
});

// Square road loop A-B-C-D plus one isolated edge far away.
const A = [121.470, 31.230];
const B = [121.480, 31.230];
const C = [121.480, 31.240];
const D = [121.470, 31.240];

async function makeNetwork(body = {}) {
  const res = await call('POST', '/api/v1/topology/road-networks', {
    body: {
      name: 'test roads',
      source: 'unit test fixture',
      geojson: {
        type: 'FeatureCollection',
        features: [
          lineFeature([A, B], { name: 'AB', speedKmh: 36 }),
          lineFeature([B, C], { name: 'BC', speedKmh: 36 }),
          lineFeature([C, D], { name: 'CD' }),
          lineFeature([D, A], { name: 'DA' }),
          lineFeature([[121.600, 31.300], [121.610, 31.300]], { name: 'isolated' }),
        ],
      },
      ...body,
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.data;
}

test('road network build stats, route, no-route, isochrone', async () => {
  const network = await makeNetwork();
  assert.equal(network.edgeCount, 5);
  assert.equal(network.nodeCount, 6);
  assert.equal(network.componentCount, 2);
  assert.equal(network.isolatedEdgeCount, 1);
  assert.match(network.note, /Dijkstra/);
  assert.match(network.note, /not real-time/);

  const listed = await call('GET', '/api/v1/topology/road-networks');
  assert.ok(listed.json.data.some((n) => n.id === network.id));
  const detail = await call('GET', `/api/v1/topology/road-networks/${network.id}`);
  assert.equal(detail.json.data.geojson.features.length, 5);

  const route = await call('POST', '/api/v1/topology/route', {
    body: { networkId: network.id, from: A, to: C },
  });
  assert.equal(route.status, 200, JSON.stringify(route.json));
  assert.equal(route.json.data.result.geometry.type, 'LineString');
  // A-B (~953 m) + B-C (~1112 m) at 36 km/h beats A-D-C at default 30.
  assert.ok(route.json.data.distanceMeters > 1900 &&
    route.json.data.distanceMeters < 2200, `${route.json.data.distanceMeters}`);
  assert.equal(route.json.data.pathNodeCount, 3);
  assert.equal(route.json.data.engine, 'backend-dijkstra');
  assert.ok(route.json.data.durationSeconds > 180 &&
    route.json.data.durationSeconds < 230);

  const noRoute = await call('POST', '/api/v1/topology/route', {
    body: { networkId: network.id, from: A, to: [121.600, 31.300] },
  });
  assert.equal(noRoute.status, 422);
  assert.equal(noRoute.json.code, 'ROUTE_NOT_FOUND');
  assert.equal(noRoute.json.details.componentCount, 2);

  const iso = await call('POST', '/api/v1/topology/isochrone', {
    body: { networkId: network.id, from: A, maxMinutes: 60 },
  });
  assert.equal(iso.status, 200, JSON.stringify(iso.json));
  assert.equal(iso.json.data.reachableEdgeCount, 4); // isolated edge unreachable
  assert.ok(['Polygon', 'MultiPolygon'].includes(iso.json.data.result.geometry.type));
  assert.match(iso.json.data.note, /Approximation/);

  const isoTiny = await call('POST', '/api/v1/topology/isochrone', {
    body: { networkId: network.id, from: A, maxMinutes: 0.1 },
  });
  assert.equal(isoTiny.json.data.reachableEdgeCount, 0);
  assert.equal(isoTiny.json.data.result.geometry.type, 'Polygon'); // start buffer

  const crossTenant = await call('GET', `/api/v1/topology/road-networks/${network.id}`, {
    key: otherTenantKey,
  });
  assert.equal(crossTenant.status, 404);

  const deleted = await call('DELETE', `/api/v1/topology/road-networks/${network.id}`);
  assert.equal(deleted.status, 200);
  assert.equal((await call('GET', `/api/v1/topology/road-networks/${network.id}`)).status, 404);
});

test('road endpoint snapping and oneway', async () => {
  // Second line starts ~5 m east of B: must snap into the same node.
  const res = await call('POST', '/api/v1/topology/road-networks', {
    body: {
      name: 'snap+oneway',
      geojson: {
        type: 'FeatureCollection',
        features: [
          lineFeature([A, B], { oneway: true }),
          lineFeature([[121.48005, 31.230], C]),
        ],
      },
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.equal(res.json.data.nodeCount, 3);
  assert.equal(res.json.data.componentCount, 1);

  const forward = await call('POST', '/api/v1/topology/route', {
    body: { networkId: res.json.data.id, from: A, to: C },
  });
  assert.equal(forward.status, 200);
  const backward = await call('POST', '/api/v1/topology/route', {
    body: { networkId: res.json.data.id, from: C, to: A },
  });
  assert.equal(backward.status, 422); // AB is oneway A->B
  assert.equal(backward.json.code, 'ROUTE_NOT_FOUND');
});

test('geofence CRUD + optimistic locking + geometry validation', async () => {
  const created = await call('POST', '/api/v1/geofences', {
    body: { id: 'yard', name: '园区', geometry: square(121.47, 31.23, 0.005) },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.data.hysteresisMeters, 10);
  assert.equal(created.json.data.minDwellSeconds, 0);
  assert.equal(created.json.data.enabled, true);
  assert.equal(created.json.data.version, 1);

  const duplicate = await call('POST', '/api/v1/geofences', {
    body: { id: 'yard', name: 'dup', geometry: square(121.47, 31.23, 0.005) },
  });
  assert.equal(duplicate.status, 409);

  const badGeometry = await call('POST', '/api/v1/geofences', {
    body: { name: 'bad', geometry: point(121.47, 31.23) },
  });
  assert.equal(badGeometry.status, 422);

  const patched = await call('PATCH', '/api/v1/geofences/yard', {
    body: { hysteresisMeters: 25, expectedVersion: 1 },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.data.version, 2);
  const conflict = await call('PATCH', '/api/v1/geofences/yard', {
    body: { hysteresisMeters: 30, expectedVersion: 1 },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.details.currentVersion, 2);

  const crossTenant = await call('GET', '/api/v1/geofences/yard', { key: otherTenantKey });
  assert.equal(crossTenant.status, 404);
  const otherList = await call('GET', '/api/v1/geofences', { key: otherTenantKey });
  assert.ok(!otherList.json.data.some((g) => g.id === 'yard'));
});

async function makeFence(id, overrides = {}) {
  const res = await call('POST', '/api/v1/geofences', {
    body: {
      id, name: id, geometry: square(121.47, 31.23, 0.005),
      hysteresisMeters: 10, minDwellSeconds: 0, ...overrides,
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.data;
}

async function report(trackId, positions, extra = {}) {
  const res = await call('POST', '/api/v1/tracks/positions', {
    body: { trackId, positions, ...extra },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.data;
}

const pos = (lng, lat, seconds) => ({ lngLat: [lng, lat], at: at(seconds) });

test('track enter/exit without duplicates, gaps, positions query', async () => {
  await makeFence('flow-fence');
  const track = await call('POST', '/api/v1/tracks', {
    body: { id: 'truck-1', name: '货车1', subjectId: 'vehicle-9' },
  });
  assert.equal(track.status, 201);
  assert.equal(track.json.data.pointCount, 0);
  assert.equal(track.json.data.lastPosition, null);

  // Outside (silent establishment), then inside -> enter, inside again
  // (no duplicate), then outside -> exit. But 'yard' fence from the
  // previous test also covers this area; filter events by fence.
  let result = await report('truck-1', [pos(121.490, 31.230, 0)]);
  assert.equal(result.events.filter((e) => e.geofenceId === 'flow-fence').length, 0);
  result = await report('truck-1', [pos(121.470, 31.230, 30)]);
  let fenceEvents = result.events.filter((e) => e.geofenceId === 'flow-fence');
  assert.equal(fenceEvents.length, 1);
  assert.equal(fenceEvents[0].type, 'enter');
  result = await report('truck-1', [pos(121.471, 31.230, 60)]);
  assert.equal(result.events.filter((e) => e.geofenceId === 'flow-fence').length, 0);
  result = await report('truck-1', [pos(121.490, 31.230, 90)]);
  fenceEvents = result.events.filter((e) => e.geofenceId === 'flow-fence');
  assert.equal(fenceEvents.length, 1);
  assert.equal(fenceEvents[0].type, 'exit');

  const detail = await call('GET', '/api/v1/tracks/truck-1');
  assert.equal(detail.json.data.pointCount, 4);
  assert.deepEqual(detail.json.data.lastPosition, [121.490, 31.230]);
  assert.equal(detail.json.data.lastAt, at(90));

  const positions = await call('GET', '/api/v1/tracks/truck-1/positions');
  assert.equal(positions.json.data.points.length, 4);
  assert.equal(positions.json.data.gaps.length, 0);
  assert.equal(positions.json.data.meta.total, 4);

  const trackEvents = await call('GET', '/api/v1/tracks/truck-1/events');
  const types = trackEvents.json.data
    .filter((e) => e.geofenceId === 'flow-fence').map((e) => e.type);
  assert.deepEqual(types, ['enter', 'exit']);

  const fenceEventList = await call('GET', '/api/v1/geofences/flow-fence/events');
  assert.equal(fenceEventList.json.data.length, 2);

  const filtered = await call('GET',
    '/api/v1/events?trackId=truck-1&geofenceId=flow-fence&limit=10');
  assert.equal(filtered.json.data.length, 2);

  const crossTenant = await call('GET', '/api/v1/tracks/truck-1', { key: otherTenantKey });
  assert.equal(crossTenant.status, 404);
});

test('hysteresis deadband suppresses boundary flip-flop', async () => {
  await makeFence('hyst-fence', { hysteresisMeters: 50 });
  // West edge at lng 121.465. 121.4652 is ~19 m inside (depth < 50):
  // no enter. Centre: enter. 121.4648 is ~19 m outside: no exit.
  // 121.460 is ~476 m outside: exit.
  let result = await report('hyst-track', [pos(121.4652, 31.230, 0)]);
  assert.equal(result.events.filter((e) => e.geofenceId === 'hyst-fence').length, 0);
  result = await report('hyst-track', [pos(121.470, 31.230, 30)]);
  assert.deepEqual(
    result.events.filter((e) => e.geofenceId === 'hyst-fence').map((e) => e.type),
    ['enter'],
  );
  result = await report('hyst-track', [pos(121.4648, 31.230, 60)]);
  assert.equal(result.events.filter((e) => e.geofenceId === 'hyst-fence').length, 0);
  result = await report('hyst-track', [pos(121.460, 31.230, 90)]);
  assert.deepEqual(
    result.events.filter((e) => e.geofenceId === 'hyst-fence').map((e) => e.type),
    ['exit'],
  );
  assert.equal(result.trackCreated, false); // auto-created on first report
});

test('min dwell requires continuous presence; early return cancels', async () => {
  await makeFence('dwell-fence', { hysteresisMeters: 0, minDwellSeconds: 60 });
  const mine = (r) => r.events.filter((e) => e.geofenceId === 'dwell-fence');
  let result = await report('dwell-track', [pos(121.470, 31.230, 0)]);
  assert.equal(mine(result).length, 0); // pending enter
  result = await report('dwell-track', [pos(121.470, 31.230, 30)]);
  assert.equal(mine(result).length, 0); // 30 s < 60 s dwell
  result = await report('dwell-track', [pos(121.470, 31.230, 70)]);
  assert.equal(mine(result).length, 1);
  assert.equal(mine(result)[0].type, 'enter');
  assert.equal(mine(result)[0].since, at(0));
  assert.equal(mine(result)[0].at, at(70));

  result = await report('dwell-track', [pos(121.490, 31.230, 80)]); // pending exit
  assert.equal(mine(result).length, 0);
  result = await report('dwell-track', [pos(121.470, 31.230, 90)]); // cancels
  assert.equal(mine(result).length, 0);
  result = await report('dwell-track', [pos(121.490, 31.230, 100)]); // pending again
  assert.equal(mine(result).length, 0);
  result = await report('dwell-track', [pos(121.490, 31.230, 170)]);
  assert.deepEqual(mine(result).map((e) => e.type), ['exit']);
  assert.equal(mine(result)[0].since, at(100));
});

test('sampling gap crossing yields uncertain, gap listed, no interpolation', async () => {
  await makeFence('gap-fence', { hysteresisMeters: 0 });
  const mine = (r) => r.events.filter((e) => e.geofenceId === 'gap-fence');
  let result = await report('gap-track', [pos(121.470, 31.230, 0)]);
  assert.deepEqual(mine(result).map((e) => e.type), ['enter']);

  // 600 s later the track is outside: crossing time unknown.
  result = await report('gap-track', [pos(121.490, 31.230, 600)]);
  assert.equal(mine(result).length, 1);
  assert.equal(mine(result)[0].type, 'uncertain');
  assert.equal(mine(result)[0].fromStatus, 'inside');
  assert.equal(mine(result)[0].toStatus, 'outside');
  assert.equal(mine(result)[0].gapSeconds, 600);
  assert.equal(result.gaps.length, 1);
  assert.equal(result.gaps[0].durationSeconds, 600);

  // State was updated: still outside -> no repeated event.
  result = await report('gap-track', [pos(121.490, 31.230, 630)]);
  assert.equal(mine(result).length, 0);

  // Back inside after another long gap -> uncertain again.
  result = await report('gap-track', [pos(121.470, 31.230, 1300)]);
  assert.deepEqual(mine(result).map((e) => e.type), ['uncertain']);
  assert.equal(mine(result)[0].toStatus, 'inside');

  const positions = await call('GET', '/api/v1/tracks/gap-track/positions?gapSeconds=120');
  assert.equal(positions.json.data.points.length, 4); // no interpolated points
  assert.equal(positions.json.data.gaps.length, 2);
});

test('geofence state survives an app restart (no re-emitted enter)', async () => {
  await makeFence('restart-fence', { hysteresisMeters: 0 });
  const first = await report('restart-track', [pos(121.470, 31.230, 0)]);
  assert.deepEqual(
    first.events.filter((e) => e.geofenceId === 'restart-fence').map((e) => e.type),
    ['enter'],
  );
  // New app instance over the same store = process restart with the
  // state table intact (PgStore persists it in geofence_states).
  const server2 = createServer(createApp({ config, store, storage }));
  await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${server2.address().port}`;
    const res = await call('POST', '/api/v1/tracks/positions', {
      url,
      body: { trackId: 'restart-track', positions: [pos(121.470, 31.230, 30)] },
    });
    assert.equal(res.status, 201);
    assert.equal(
      res.json.data.events.filter((e) => e.geofenceId === 'restart-fence').length, 0,
    );
  } finally {
    server2.close();
  }
});

test('SSE: since replay, live geofence + track:update, heartbeat', async () => {
  await makeFence('sse-fence', { hysteresisMeters: 0 });
  const entered = await report('sse-track', [pos(121.470, 31.230, 0)]);
  const enterEvent = entered.events.find((e) => e.geofenceId === 'sse-fence');
  assert.ok(enterEvent);

  const controller = new AbortController();
  const res = await fetch(`${base}/api/v1/events/stream?since=0`, {
    headers: { Authorization: `Bearer ${BOOTSTRAP_KEY}` },
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const readUntil = async (needle, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (!text.includes(needle)) {
      if (Date.now() > deadline) throw new Error(`SSE timeout waiting for ${needle}; got: ${text}`);
      const { value, done } = await reader.read();
      if (done) throw new Error(`SSE closed waiting for ${needle}; got: ${text}`);
      text += decoder.decode(value, { stream: true });
    }
  };
  try {
    await readUntil('event: ready');
    await readUntil('event: geofence:enter'); // replayed via since=0
    assert.ok(text.includes(`id: ${enterEvent.id}`));
    await report('sse-track', [pos(121.490, 31.230, 30)]);
    await readUntil('event: geofence:exit'); // live
    await readUntil('event: track:update');
    await readUntil(': heartbeat');
  } finally {
    controller.abort();
    await reader.cancel().catch(() => {});
  }
});

test('resource templates, category CRUD, schema validation, filters', async () => {
  const templates = await call('GET', '/api/v1/resource-categories/templates');
  assert.equal(templates.status, 200);
  assert.deepEqual(
    templates.json.data.map((t) => t.id),
    ['hotel', 'scenic', 'restaurant', 'parking'],
  );

  const hotel = templates.json.data[0];
  const category = await call('POST', '/api/v1/resource-categories', {
    body: {
      ...hotel,
      fields: hotel.fields.map((f) =>
        f.name === 'phone' ? { ...f, required: true } : f),
    },
  });
  assert.equal(category.status, 201, JSON.stringify(category.json));
  assert.equal(category.json.data.id, 'hotel');
  assert.equal(category.json.data.resourceCount, 0);

  const duplicate = await call('POST', '/api/v1/resource-categories', {
    body: { id: 'hotel', name: '酒店2', fields: [] },
  });
  assert.equal(duplicate.status, 409);

  const missingRequired = await call('POST', '/api/v1/resources', {
    body: {
      categoryId: 'hotel', name: '无电话酒店', position: [121.47, 31.23],
      properties: { starLevel: 5 },
    },
  });
  assert.equal(missingRequired.status, 422);
  assert.equal(missingRequired.json.code, 'RESOURCE_SCHEMA_VALIDATION');
  assert.equal(missingRequired.json.details.fields[0].field, 'phone');

  const wrongType = await call('POST', '/api/v1/resources', {
    body: {
      categoryId: 'hotel', name: '类型错酒店', position: [121.47, 31.23],
      properties: { phone: '123', starLevel: 'five' },
    },
  });
  assert.equal(wrongType.status, 422);
  assert.equal(wrongType.json.details.fields[0].field, 'starLevel');

  const created = await call('POST', '/api/v1/resources', {
    body: {
      id: 'hotel-a', categoryId: 'hotel', name: '滨江大酒店',
      position: [121.470, 31.230],
      properties: { phone: '021-1234', starLevel: 5, hasParking: true },
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.data.version, 1);
  assert.equal(created.json.data.geometry.type, 'Point');

  await call('POST', '/api/v1/resources', {
    body: {
      id: 'hotel-b', categoryId: 'hotel', name: '远郊旅馆',
      position: [121.600, 31.300],
      properties: { phone: '021-9999', starLevel: 3, hasParking: false },
    },
  });

  const byCategory = await call('GET', '/api/v1/resources?category=hotel');
  assert.equal(byCategory.json.data.length, 2);
  assert.equal(byCategory.json.meta.total, 2);
  const byBbox = await call('GET',
    '/api/v1/resources?category=hotel&bbox=121.46,31.22,121.48,31.24');
  assert.deepEqual(byBbox.json.data.map((r) => r.id), ['hotel-a']);
  const byProp = await call('GET', '/api/v1/resources?category=hotel&prop.starLevel=5');
  assert.deepEqual(byProp.json.data.map((r) => r.id), ['hotel-a']);
  const byQuery = await call('GET', '/api/v1/resources?q=滨江');
  assert.deepEqual(byQuery.json.data.map((r) => r.id), ['hotel-a']);

  const patched = await call('PATCH', '/api/v1/resources/hotel-a', {
    body: { properties: { starLevel: 4 }, expectedVersion: 1 },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.data.properties.starLevel, 4);
  assert.equal(patched.json.data.properties.phone, '021-1234'); // merged
  const conflict = await call('PATCH', '/api/v1/resources/hotel-a', {
    body: { name: '改名', expectedVersion: 1 },
  });
  assert.equal(conflict.status, 409);

  const deleteInUse = await call('DELETE', '/api/v1/resource-categories/hotel');
  assert.equal(deleteInUse.status, 409);
  assert.equal(deleteInUse.json.code, 'RESOURCE_CATEGORY_IN_USE');

  const crossTenant = await call('GET', '/api/v1/resources/hotel-a', {
    key: otherTenantKey,
  });
  assert.equal(crossTenant.status, 404);
  const crossCategory = await call('GET', '/api/v1/resource-categories/hotel', {
    key: otherTenantKey,
  });
  assert.equal(crossCategory.status, 404);

  // Enum validation via a scenic category.
  const scenic = templates.json.data.find((t) => t.id === 'scenic');
  await call('POST', '/api/v1/resource-categories', { body: scenic });
  const badEnum = await call('POST', '/api/v1/resources', {
    body: {
      categoryId: 'scenic', name: '某景区', position: [121.47, 31.23],
      properties: { level: '6A' },
    },
  });
  assert.equal(badEnum.status, 422);
  assert.equal(badEnum.json.details.fields[0].field, 'level');

  assert.equal((await call('DELETE', '/api/v1/resources/hotel-a')).status, 200);
  assert.equal((await call('DELETE', '/api/v1/resources/hotel-b')).status, 200);
  assert.equal((await call('DELETE', '/api/v1/resource-categories/hotel')).status, 200);
  assert.equal((await call('GET', '/api/v1/resource-categories/hotel')).status, 404);
});

test('scope enforcement on phase-2 routes', async () => {
  const created = await call('POST', '/api/v1/admin/access-keys', {
    body: {
      name: 'track-reader', scopes: ['track:read', 'resource:read'],
      dailyQuota: 100000,
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const readerKey = created.json.data.accessKey;

  assert.equal((await call('GET', '/api/v1/tracks', { key: readerKey })).status, 200);
  assert.equal((await call('GET', '/api/v1/resources', { key: readerKey })).status, 200);
  assert.equal(
    (await call('GET', '/api/v1/resource-categories/templates', { key: readerKey })).status,
    200,
  );

  const deniedWrite = await call('POST', '/api/v1/tracks/positions', {
    key: readerKey,
    body: { trackId: 'x', positions: [pos(121.47, 31.23, 0)] },
  });
  assert.equal(deniedWrite.status, 403);
  assert.equal(deniedWrite.json.details.requiredScope, 'track:write');

  const deniedTopology = await call('POST', '/api/v1/topology/contains', {
    key: readerKey,
    body: { a: square(121.47, 31.23, 0.005), b: point(121.47, 31.23) },
  });
  assert.equal(deniedTopology.status, 403);
  assert.equal(deniedTopology.json.details.requiredScope, 'topology:run');

  const deniedResource = await call('POST', '/api/v1/resources', {
    key: readerKey,
    body: { categoryId: 'hotel', name: 'x', position: [121.47, 31.23] },
  });
  assert.equal(deniedResource.status, 403);
  assert.equal(deniedResource.json.details.requiredScope, 'resource:write');

  const deniedGeofence = await call('GET', '/api/v1/geofences', { key: readerKey });
  assert.equal(deniedGeofence.status, 403);

  const unauthenticated = await call('GET', '/api/v1/tracks', { key: null });
  assert.equal(unauthenticated.status, 401);
});
