import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { loadConfig } from '../src/config.mjs';
import { MemoryStore } from '../src/store.mjs';
import { bootstrap, createApp } from '../src/app.mjs';

/**
 * Phase-1 data service tests against the MemoryStore (same interface and
 * semantics as PgStore; the PostGIS path needs a real database and is
 * exercised in Compose, not here). Fake object storage holds real bytes
 * so asset validation runs its actual magic-byte/reference checks.
 */

const BOOTSTRAP_KEY = 'test-bootstrap-key-not-a-real-secret';
const ALL_SCOPES = [
  'basemap:read', 'asset:read', 'asset:write', 'layer:read', 'layer:write',
  'snapshot:read', 'aggregate:run', 'scene:read', 'scene:write',
];

let server;
let base;
let store;
let objects; // objectKey -> Buffer (fake RustFS contents)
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
    async getObject(key) {
      const bytes = objects.get(key);
      if (!bytes) {
        const err = new Error(`Object "${key}" does not exist in storage.`);
        err.code = 'OBJECT_NOT_FOUND';
        err.status = 404;
        throw err;
      }
      return { bytes, contentType: 'application/octet-stream', sizeBytes: bytes.length };
    },
  };
}

async function call(method, pathname, { key = BOOTSTRAP_KEY, body } = {}) {
  const res = await fetch(`${base}${pathname}`, {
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

const point = (lng, lat, properties = {}) => ({
  type: 'Feature',
  geometry: { type: 'Point', coordinates: [lng, lat] },
  properties,
});

async function makeLayer(body = {}) {
  const res = await call('POST', '/api/v1/layers', {
    body: { name: 'test layer', geometryType: 'mixed', ...body },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.data;
}

before(async () => {
  objects = new Map();
  const config = { ...loadConfig({}), bootstrapKey: BOOTSTRAP_KEY, perMinuteLimit: 10000 };
  store = new MemoryStore();
  const storage = fakeStorage();
  await bootstrap({ config, store, storage });
  server = createServer(createApp({ config, store, storage }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  const created = await call('POST', '/api/v1/admin/access-keys', {
    body: { name: 'other-tenant', tenantSlug: 'other', scopes: ALL_SCOPES, dailyQuota: 100000 },
  });
  assert.equal(created.status, 201);
  otherTenantKey = created.json.data.accessKey;
});

after(() => server.close());

test('layer CRUD with optimistic locking', async () => {
  const layer = await makeLayer({
    name: 'parks',
    description: 'city parks',
    geometryType: 'polygon',
    schema: { fields: [{ name: 'name', type: 'string', required: true }] },
    style: { fill: '#2e7d32' },
  });
  assert.equal(layer.status, 'draft');
  assert.equal(layer.version, 1);
  assert.equal(layer.featureCount, 0);
  assert.equal(layer.currentSnapshotVersion, null);

  const listed = await call('GET', '/api/v1/layers');
  assert.ok(listed.json.data.some((l) => l.id === layer.id));

  const patched = await call('PATCH', `/api/v1/layers/${layer.id}`, {
    body: { description: 'updated', expectedVersion: 1 },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.data.version, 2);
  assert.equal(patched.json.data.description, 'updated');

  const conflict = await call('PATCH', `/api/v1/layers/${layer.id}`, {
    body: { description: 'stale write', expectedVersion: 1 },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.code, 'LAYER_VERSION_CONFLICT');
  assert.equal(conflict.json.details.currentVersion, 2);

  const immutable = await call('PATCH', `/api/v1/layers/${layer.id}`, {
    body: { geometryType: 'point', expectedVersion: 2 },
  });
  assert.equal(immutable.status, 422);
  assert.equal(immutable.json.code, 'GEOMETRY_TYPE_IMMUTABLE');

  const badCreate = await call('POST', '/api/v1/layers', { body: { geometryType: 'point' } });
  assert.equal(badCreate.status, 422);

  const deleted = await call('DELETE', `/api/v1/layers/${layer.id}`);
  assert.equal(deleted.status, 200);
  assert.equal(deleted.json.data.deleted, true);
  assert.equal((await call('GET', `/api/v1/layers/${layer.id}`)).status, 404);
});

test('feature CRUD, bbox query, geometry + schema validation, conflicts', async () => {
  const layer = await makeLayer({
    name: 'pois', geometryType: 'point',
    schema: { required: ['name'], properties: { name: { type: 'string' }, level: { type: 'integer' } } },
  });

  const created = await call('POST', `/api/v1/layers/${layer.id}/features`, {
    body: {
      features: [
        point(121.47, 31.23, { name: 'a', level: 1, _version: 99 }),
        point(121.48, 31.24, { name: 'b' }),
        point(116.40, 39.90, { name: 'far' }),
      ],
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.data.created.length, 3);
  const first = created.json.data.features.features[0];
  assert.equal(first.properties._version, 1, 'client _version is stripped, server version wins');

  const all = await call('GET', `/api/v1/layers/${layer.id}/features`);
  assert.equal(all.json.data.type, 'FeatureCollection');
  assert.equal(all.json.meta.total, 3);
  assert.equal(all.json.meta.returned, 3);
  assert.equal(all.json.meta.truncated, false);

  const boxed = await call('GET',
    `/api/v1/layers/${layer.id}/features?bbox=121.4,31.2,121.5,31.3`);
  assert.equal(boxed.json.meta.total, 2);

  const paged = await call('GET', `/api/v1/layers/${layer.id}/features?limit=2`);
  assert.equal(paged.json.meta.returned, 2);
  assert.equal(paged.json.meta.truncated, true);

  const badBbox = await call('GET', `/api/v1/layers/${layer.id}/features?bbox=1,2,3`);
  assert.equal(badBbox.status, 422);
  assert.equal(badBbox.json.code, 'INVALID_BBOX');

  // Geometry type mismatch + index reporting.
  const wrongType = await call('POST', `/api/v1/layers/${layer.id}/features`, {
    body: {
      features: [point(121.47, 31.23, { name: 'ok' }), {
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: [[121.4, 31.2], [121.5, 31.3]] },
        properties: { name: 'line in point layer' },
      }],
    },
  });
  assert.equal(wrongType.status, 422);
  assert.equal(wrongType.json.code, 'INVALID_GEOMETRY');
  assert.equal(wrongType.json.details.index, 1);

  const outOfRange = await call('POST', `/api/v1/layers/${layer.id}/features`, {
    body: point(200, 31.23, { name: 'nowhere' }),
  });
  assert.equal(outOfRange.status, 422);
  assert.equal(outOfRange.json.code, 'INVALID_GEOMETRY');
  assert.equal(outOfRange.json.details.index, 0);

  const missingField = await call('POST', `/api/v1/layers/${layer.id}/features`, {
    body: { features: [point(121.47, 31.23, { level: 2 })] },
  });
  assert.equal(missingField.status, 422);
  assert.equal(missingField.json.code, 'SCHEMA_VALIDATION');
  assert.deepEqual(missingField.json.details.missing, ['name']);

  const wrongFieldType = await call('POST', `/api/v1/layers/${layer.id}/features`, {
    body: { features: [point(121.47, 31.23, { name: 'x', level: 'high' })] },
  });
  assert.equal(wrongFieldType.status, 422);
  assert.equal(wrongFieldType.json.code, 'SCHEMA_VALIDATION');
  assert.equal(wrongFieldType.json.details.typeErrors[0].field, 'level');

  // Single-Feature and FeatureCollection body shapes.
  const single = await call('POST', `/api/v1/layers/${layer.id}/features`, {
    body: point(121.49, 31.25, { name: 'single' }),
  });
  assert.equal(single.status, 201);
  const collection = await call('POST', `/api/v1/layers/${layer.id}/features`, {
    body: { type: 'FeatureCollection', features: [point(121.50, 31.26, { name: 'fc' })] },
  });
  assert.equal(collection.status, 201);

  // PATCH merges properties and bumps _version; stale write conflicts.
  const featureId = first.id;
  const patched = await call('PATCH', `/api/v1/layers/${layer.id}/features/${featureId}`, {
    body: { properties: { level: 5 }, expectedVersion: 1 },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.data.properties.name, 'a', 'merge keeps untouched properties');
  assert.equal(patched.json.data.properties.level, 5);
  assert.equal(patched.json.data.properties._version, 2);

  const conflict = await call('PATCH', `/api/v1/layers/${layer.id}/features/${featureId}`, {
    body: { properties: { level: 6 }, expectedVersion: 1 },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.code, 'FEATURE_VERSION_CONFLICT');
  assert.equal(conflict.json.details.currentVersion, 2);

  const deleteConflict = await call('DELETE',
    `/api/v1/layers/${layer.id}/features/${featureId}?expectedVersion=1`);
  assert.equal(deleteConflict.status, 409);

  const deleted = await call('DELETE',
    `/api/v1/layers/${layer.id}/features/${featureId}`, { body: { expectedVersion: 2 } });
  assert.equal(deleted.status, 200);
  const afterDelete = await call('GET', `/api/v1/layers/${layer.id}/features`);
  assert.equal(afterDelete.json.meta.total, 4);
  assert.ok(!afterDelete.json.data.features.some((f) => f.id === featureId));
});

test('polygon ring closure and self-intersection are rejected', async () => {
  const layer = await makeLayer({ name: 'zones', geometryType: 'polygon' });
  const unclosed = await call('POST', `/api/v1/layers/${layer.id}/features`, {
    body: {
      features: [{
        type: 'Feature',
        geometry: {
          type: 'Polygon',
          coordinates: [[[121.4, 31.2], [121.5, 31.2], [121.5, 31.3], [121.4, 31.3]]],
        },
        properties: {},
      }],
    },
  });
  assert.equal(unclosed.status, 422);
  assert.equal(unclosed.json.code, 'INVALID_GEOMETRY');
  assert.match(unclosed.json.message, /not closed/);

  const bowtie = await call('POST', `/api/v1/layers/${layer.id}/features`, {
    body: {
      features: [{
        type: 'Feature',
        geometry: {
          type: 'Polygon',
          coordinates: [[[121.4, 31.2], [121.5, 31.3], [121.5, 31.2], [121.4, 31.3], [121.4, 31.2]]],
        },
        properties: {},
      }],
    },
  });
  assert.equal(bowtie.status, 422);
  assert.equal(bowtie.json.code, 'INVALID_GEOMETRY');
});

test('import / export round trip', async () => {
  const layer = await makeLayer({ name: 'imported', geometryType: 'mixed' });
  const geojson = {
    type: 'FeatureCollection',
    features: [
      point(121.47, 31.23, { name: 'p' }),
      {
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: [[121.4, 31.2], [121.5, 31.3]] },
        properties: { name: 'l' },
      },
    ],
  };
  const imported = await call('POST', `/api/v1/layers/${layer.id}/import`, { body: { geojson } });
  assert.equal(imported.status, 201, JSON.stringify(imported.json));
  assert.equal(imported.json.data.created.length, 2);

  const exported = await call('GET', `/api/v1/layers/${layer.id}/export`);
  assert.equal(exported.status, 200);
  assert.equal(exported.json.data.type, 'FeatureCollection');
  assert.equal(exported.json.data.features.length, 2);
  assert.deepEqual(
    exported.json.data.features.map((f) => f.properties.name).sort(), ['l', 'p'],
  );
  assert.ok(exported.json.data.features.every((f) => f.properties._version === 1));
});

test('publish freezes an immutable snapshot; draft edits and rollback do not touch it', async () => {
  const layer = await makeLayer({ name: 'snapshotted', geometryType: 'point', style: { color: 'red' } });
  await call('POST', `/api/v1/layers/${layer.id}/features`, {
    body: { features: [point(121.47, 31.23, { name: 'v1' })] },
  });

  const published = await call('POST', `/api/v1/layers/${layer.id}/publish`, {
    body: { note: 'first release' },
  });
  assert.equal(published.status, 201, JSON.stringify(published.json));
  const snap1 = published.json.data;
  assert.equal(snap1.version, 1);
  assert.equal(snap1.featureCount, 1);
  assert.match(snap1.hash, /^[0-9a-f]{64}$/);
  assert.equal(snap1.note, 'first release');

  const layerAfter = await call('GET', `/api/v1/layers/${layer.id}`);
  assert.equal(layerAfter.json.data.currentSnapshotVersion, 1);

  // Draft keeps evolving after publish.
  await call('POST', `/api/v1/layers/${layer.id}/features`, {
    body: { features: [point(121.48, 31.24, { name: 'draft-only' })] },
  });
  const snap1Full = await call('GET', `/api/v1/snapshots/${snap1.id}`);
  assert.equal(snap1Full.status, 200);
  assert.equal(snap1Full.json.data.content.features.length, 1, 'snapshot content is frozen');
  assert.equal(snap1Full.json.data.content.features[0].properties.name, 'v1');
  assert.equal(snap1Full.json.data.style.color, 'red');
  assert.equal(snap1Full.json.data.aggregate.method, 'grid');
  assert.equal(snap1Full.json.data.aggregate.totalFeatures, 1);

  const published2 = await call('POST', `/api/v1/layers/${layer.id}/publish`, { body: {} });
  assert.equal(published2.json.data.version, 2);
  assert.equal(published2.json.data.featureCount, 2);
  assert.notEqual(published2.json.data.hash, snap1.hash);

  const snapshots = await call('GET', `/api/v1/layers/${layer.id}/snapshots`);
  assert.deepEqual(snapshots.json.data.map((s) => s.version), [1, 2]);

  // No update/delete path exists for snapshots (default deny).
  const patchAttempt = await call('PATCH', `/api/v1/snapshots/${snap1.id}`, { body: { note: 'tamper' } });
  assert.equal(patchAttempt.status, 403);
  assert.equal(patchAttempt.json.code, 'ENDPOINT_NOT_MAPPED');
  const deleteAttempt = await call('DELETE', `/api/v1/snapshots/${snap1.id}`);
  assert.equal(deleteAttempt.status, 403);

  // Rollback only moves the pointer.
  const rolledBack = await call('POST', `/api/v1/layers/${layer.id}/rollback`, { body: { version: 1 } });
  assert.equal(rolledBack.status, 200);
  assert.equal(rolledBack.json.data.currentSnapshotVersion, 1);
  const snap2Full = await call('GET', `/api/v1/snapshots/${published2.json.data.id}`);
  assert.equal(snap2Full.json.data.content.features.length, 2, 'rollback does not alter snapshots');

  const badRollback = await call('POST', `/api/v1/layers/${layer.id}/rollback`, { body: { version: 99 } });
  assert.equal(badRollback.status, 404);
  assert.equal(badRollback.json.code, 'SNAPSHOT_NOT_FOUND');
});

test('grid and dbscan aggregation with explicit statistical note', async () => {
  const layer = await makeLayer({ name: 'clustered', geometryType: 'point' });
  const features = [];
  // Two tight groups ~5 km apart plus one far outlier.
  for (let i = 0; i < 5; i += 1) features.push(point(121.470 + i * 0.0001, 31.230 + i * 0.0001));
  for (let i = 0; i < 4; i += 1) features.push(point(121.520 + i * 0.0001, 31.230 + i * 0.0001));
  features.push(point(116.40, 39.90));
  await call('POST', `/api/v1/layers/${layer.id}/features`, { body: { features } });

  const grid = await call('POST', '/api/v1/aggregate', {
    body: { layerId: layer.id, method: 'grid', cellSizeMeters: 1000 },
  });
  assert.equal(grid.status, 200, JSON.stringify(grid.json));
  assert.equal(grid.json.data.totalFeatures, 10);
  assert.equal(grid.json.data.clusters.reduce((s, c) => s + c.count, 0), 10);
  assert.ok(grid.json.data.clusters.length >= 3);
  assert.match(grid.json.data.note, /supercluster/);
  for (const cluster of grid.json.data.clusters) {
    assert.equal(cluster.center.length, 2);
    assert.equal(cluster.bbox.length, 4);
  }

  const dbscan = await call('POST', '/api/v1/aggregate', {
    body: { layerId: layer.id, method: 'dbscan', epsMeters: 300, minPoints: 3 },
  });
  assert.equal(dbscan.status, 200);
  assert.deepEqual(dbscan.json.data.clusters.map((c) => c.count), [5, 4]);
  assert.equal(dbscan.json.data.noiseCount, 1, 'far outlier is DBSCAN noise');

  const h3 = await call('POST', '/api/v1/aggregate', {
    body: { layerId: layer.id, method: 'h3', resolution: 9 },
  });
  assert.equal(h3.status, 200, JSON.stringify(h3.json));
  assert.equal(h3.json.data.method, 'h3');
  assert.equal(h3.json.data.resolution, 9);
  assert.equal(h3.json.data.clusters.reduce((sum, c) => sum + c.count, 0), 10);
  for (const cluster of h3.json.data.clusters) {
    assert.match(cluster.cell, /^[0-9a-f]+$/);
    assert.ok(cluster.boundary.length >= 6, 'hexagon boundary');
  }
  assert.match(h3.json.data.note, /h3-js/);

  const badMethod = await call('POST', '/api/v1/aggregate', {
    body: { layerId: layer.id, method: 'kmeans' },
  });
  assert.equal(badMethod.status, 422);

  const missingLayer = await call('POST', '/api/v1/aggregate', {
    body: { layerId: '00000000-0000-0000-0000-000000000000', method: 'grid' },
  });
  assert.equal(missingLayer.status, 404);
});

test('cross-tenant access is 404 everywhere, never leaked', async () => {
  const layer = await makeLayer({ name: 'private', geometryType: 'point' });
  const created = await call('POST', `/api/v1/layers/${layer.id}/features`, {
    body: { features: [point(121.47, 31.23)] },
  });
  const featureId = created.json.data.created[0];
  const published = await call('POST', `/api/v1/layers/${layer.id}/publish`, { body: {} });
  const snapshotId = published.json.data.id;

  const attempts = [
    ['GET', `/api/v1/layers/${layer.id}`],
    ['PATCH', `/api/v1/layers/${layer.id}`],
    ['DELETE', `/api/v1/layers/${layer.id}`],
    ['GET', `/api/v1/layers/${layer.id}/features`],
    ['POST', `/api/v1/layers/${layer.id}/features`],
    ['PATCH', `/api/v1/layers/${layer.id}/features/${featureId}`],
    ['DELETE', `/api/v1/layers/${layer.id}/features/${featureId}`],
    ['GET', `/api/v1/layers/${layer.id}/export`],
    ['POST', `/api/v1/layers/${layer.id}/publish`],
    ['GET', `/api/v1/layers/${layer.id}/snapshots`],
    ['POST', `/api/v1/layers/${layer.id}/rollback`],
    ['GET', `/api/v1/snapshots/${snapshotId}`],
  ];
  for (const [method, pathname] of attempts) {
    const res = await call(method, pathname, {
      key: otherTenantKey,
      body: method === 'GET' || method === 'DELETE' ? undefined : {},
    });
    assert.equal(res.status, 404, `${method} ${pathname} -> ${res.status} ${JSON.stringify(res.json)}`);
  }

  const aggregate = await call('POST', '/api/v1/aggregate', {
    key: otherTenantKey, body: { layerId: layer.id, method: 'grid' },
  });
  assert.equal(aggregate.status, 404);

  const otherList = await call('GET', '/api/v1/layers', { key: otherTenantKey });
  assert.ok(!otherList.json.data.some((l) => l.id === layer.id));
});

test('asset registration, validation (magic bytes + glTF references), download', async () => {
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('fake-png-body'),
  ]);
  objects.set('tenants/default/assets/icon/pin.png', png);
  objects.set('tenants/default/assets/icon/evil.png', Buffer.from('<html>not a png</html>'));
  objects.set('tenants/default/assets/icon/script.svg',
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'));
  objects.set('tenants/default/assets/icon/ok.svg',
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>'));

  const registered = await call('POST', '/api/v1/assets', {
    body: {
      assetType: 'icon', name: 'pin',
      objectKey: 'tenants/default/assets/icon/pin.png',
      metadata: { group: 'markers' },
    },
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.json));
  assert.equal(registered.json.data.status, 'registered');
  const pinId = registered.json.data.id;

  const validated = await call('POST', `/api/v1/assets/${pinId}/validate`, { body: {} });
  assert.equal(validated.status, 200, JSON.stringify(validated.json));
  assert.equal(validated.json.data.status, 'validated');
  assert.equal(validated.json.data.validation.format, 'png');
  assert.match(validated.json.data.sha256, /^[0-9a-f]{64}$/);
  assert.equal(validated.json.data.sizeBytes, png.length);

  const download = await call('GET', `/api/v1/assets/${pinId}/download`);
  assert.equal(download.status, 200);
  assert.match(download.json.data.url, /^https:\/\/storage\.example\.test\//);

  // Bad magic bytes -> rejected + 422, and no longer downloadable.
  const evil = await call('POST', '/api/v1/assets', {
    body: { assetType: 'icon', name: 'evil', objectKey: 'tenants/default/assets/icon/evil.png' },
  });
  const evilValidated = await call('POST', `/api/v1/assets/${evil.json.data.id}/validate`, { body: {} });
  assert.equal(evilValidated.status, 422);
  assert.equal(evilValidated.json.code, 'ASSET_VALIDATION_FAILED');
  assert.equal(evilValidated.json.details.asset.status, 'rejected');
  const evilDownload = await call('GET', `/api/v1/assets/${evil.json.data.id}/download`);
  assert.equal(evilDownload.status, 403);
  assert.equal(evilDownload.json.code, 'ASSET_REJECTED');

  // SVG with script refused; clean SVG passes.
  const scriptSvg = await call('POST', '/api/v1/assets', {
    body: { assetType: 'icon', name: 'script', objectKey: 'tenants/default/assets/icon/script.svg' },
  });
  const scriptResult = await call('POST', `/api/v1/assets/${scriptSvg.json.data.id}/validate`, { body: {} });
  assert.equal(scriptResult.status, 422);
  assert.match(scriptResult.json.details.reason, /script/);

  const okSvg = await call('POST', '/api/v1/assets', {
    body: { assetType: 'icon', name: 'dot', objectKey: 'tenants/default/assets/icon/ok.svg' },
  });
  assert.equal((await call('POST', `/api/v1/assets/${okSvg.json.data.id}/validate`, { body: {} })).status, 200);

  // Registered but never uploaded: explicit 422, status untouched.
  const missing = await call('POST', '/api/v1/assets', {
    body: { assetType: 'icon', name: 'ghost', objectKey: 'tenants/default/assets/icon/ghost.png' },
  });
  const missingResult = await call('POST', `/api/v1/assets/${missing.json.data.id}/validate`, { body: {} });
  assert.equal(missingResult.status, 422);
  assert.equal(missingResult.json.code, 'ASSET_OBJECT_MISSING');
  const ghostAfter = await call('GET', `/api/v1/assets/${missing.json.data.id}`);
  assert.equal(ghostAfter.json.data.status, 'registered');

  // Cross-tenant object key registration hides behind 404.
  const crossTenant = await call('POST', '/api/v1/assets', {
    body: { assetType: 'icon', name: 'theft', objectKey: 'tenants/other/assets/icon/pin.png' },
  });
  assert.equal(crossTenant.status, 404);

  const icons = await call('GET', '/api/v1/assets?assetType=icon');
  assert.ok(icons.json.data.length >= 4);
  assert.ok(icons.json.data.every((a) => a.assetType === 'icon'));
  const grouped = await call('GET', '/api/v1/assets?assetType=icon&group=markers');
  assert.deepEqual(grouped.json.data.map((a) => a.id), [pinId]);

  const crossRead = await call('GET', `/api/v1/assets/${pinId}`, { key: otherTenantKey });
  assert.equal(crossRead.status, 404);
});

test('glTF validation: GLB magic, JSON form, external URI refusal', async () => {
  const gltfDoc = (uri) => Buffer.from(JSON.stringify({
    asset: { version: '2.0' },
    buffers: [{ uri, byteLength: 4 }],
  }));
  objects.set('tenants/default/assets/gltf/embedded.gltf',
    gltfDoc('data:application/octet-stream;base64,AAAAAA=='));
  objects.set('tenants/default/assets/gltf/external.gltf',
    gltfDoc('http://169.254.169.254/latest/meta-data/'));
  objects.set('tenants/default/assets/gltf/relative.gltf', gltfDoc('buffer.bin'));

  const json = JSON.stringify({ asset: { version: '2.0' }, buffers: [{ byteLength: 4 }] });
  const jsonChunk = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4, ' '));
  const glb = Buffer.alloc(20 + jsonChunk.length);
  glb.write('glTF', 0, 'latin1');
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(glb.length, 8);
  glb.writeUInt32LE(jsonChunk.length, 12);
  glb.write('JSON', 16, 'latin1');
  jsonChunk.copy(glb, 20);
  objects.set('tenants/default/assets/gltf/model.glb', glb);

  async function registerAndValidate(name, objectKey) {
    const registered = await call('POST', '/api/v1/assets', {
      body: { assetType: 'gltf', name, objectKey },
    });
    assert.equal(registered.status, 201, JSON.stringify(registered.json));
    return call('POST', `/api/v1/assets/${registered.json.data.id}/validate`, { body: {} });
  }

  const embedded = await registerAndValidate('embedded', 'tenants/default/assets/gltf/embedded.gltf');
  assert.equal(embedded.status, 200, JSON.stringify(embedded.json));
  assert.equal(embedded.json.data.validation.format, 'gltf-json');

  const binary = await registerAndValidate('model', 'tenants/default/assets/gltf/model.glb');
  assert.equal(binary.status, 200);
  assert.equal(binary.json.data.validation.format, 'glb');

  const external = await registerAndValidate('external', 'tenants/default/assets/gltf/external.gltf');
  assert.equal(external.status, 422);
  assert.equal(external.json.code, 'ASSET_VALIDATION_FAILED');
  assert.match(external.json.details.reason, /external\/absolute/);
  assert.equal(external.json.details.asset.status, 'rejected');

  const relative = await registerAndValidate('relative', 'tenants/default/assets/gltf/relative.gltf');
  assert.equal(relative.status, 200);
  assert.match(relative.json.data.validation.warnings[0], /not validated/);
});

test('icon groups round trip through the store', async () => {
  objects.set('tenants/default/assets/icon/star.png', Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('star'),
  ]));
  const icon = await call('POST', '/api/v1/assets', {
    body: { assetType: 'icon', name: 'star', objectKey: 'tenants/default/assets/icon/star.png' },
  });
  const model = await call('POST', '/api/v1/assets', {
    body: { assetType: 'gltf', name: 'not-icon', objectKey: 'tenants/default/assets/gltf/model.glb' },
  });

  const group = await call('POST', '/api/v1/icon-groups', { body: { name: 'poi-icons' } });
  assert.equal(group.status, 201, JSON.stringify(group.json));
  const groupId = group.json.data.id;

  const again = await call('POST', '/api/v1/icon-groups', { body: { name: 'poi-icons' } });
  assert.equal(again.status, 200, 'same name returns the existing group');
  assert.equal(again.json.data.id, groupId);

  const added = await call('POST', `/api/v1/icon-groups/${groupId}/icons`, {
    body: { assetId: icon.json.data.id },
  });
  assert.equal(added.status, 200);
  assert.deepEqual(added.json.data.iconAssetIds, [icon.json.data.id]);
  assert.equal(added.json.data.icons[0].name, 'star');

  const notIcon = await call('POST', `/api/v1/icon-groups/${groupId}/icons`, {
    body: { assetId: model.json.data.id },
  });
  assert.equal(notIcon.status, 422);
  assert.equal(notIcon.json.code, 'ASSET_NOT_ICON');

  const listed = await call('GET', '/api/v1/icon-groups');
  assert.ok(listed.json.data.some((g) => g.id === groupId && g.iconAssetIds.length === 1));

  const crossTenant = await call('GET', `/api/v1/icon-groups/${groupId}`, { key: otherTenantKey });
  assert.equal(crossTenant.status, 404);
});

test('scene storage round trip with version checks and optimistic locking', async () => {
  const document = {
    sceneVersion: '1.0',
    crs: 'WGS84',
    basemap: { id: 'sample-city', version: '2026.12.31' },
    objects: [{ id: 'obj-1', type: 'marker', position: [121.47, 31.23] }],
    camera: { center: [121.47, 31.23], zoom: 14 },
  };
  const missing = await call('GET', '/api/v1/scenes/home');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.code, 'SCENE_NOT_FOUND');

  const created = await call('PUT', '/api/v1/scenes/home', { body: { document } });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.data.version, 1);
  assert.deepEqual(created.json.data.document, document);

  const fetched = await call('GET', '/api/v1/scenes/home');
  assert.equal(fetched.status, 200);
  assert.deepEqual(fetched.json.data.document, document);

  const updated = await call('PUT', '/api/v1/scenes/home', {
    body: { document: { ...document, camera: { center: [121.5, 31.25], zoom: 15 } }, expectedVersion: 1 },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.data.version, 2);

  const conflict = await call('PUT', '/api/v1/scenes/home', {
    body: { document, expectedVersion: 1 },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.code, 'SCENE_VERSION_CONFLICT');
  assert.equal(conflict.json.details.currentVersion, 2);

  // Bare-document body shape also works.
  const bare = await call('PUT', '/api/v1/scenes/bare', { body: document });
  assert.equal(bare.status, 201);

  const futureVersion = await call('PUT', '/api/v1/scenes/future', {
    body: { document: { ...document, sceneVersion: '9.0' } },
  });
  assert.equal(futureVersion.status, 422);
  assert.equal(futureVersion.json.code, 'SCENE_VERSION_UNSUPPORTED');

  const badCrs = await call('PUT', '/api/v1/scenes/gcj', {
    body: { document: { ...document, crs: 'GCJ-02' } },
  });
  assert.equal(badCrs.status, 422);

  const crossTenant = await call('GET', '/api/v1/scenes/home', { key: otherTenantKey });
  assert.equal(crossTenant.status, 404, 'scenes are tenant-isolated even with the same id');
});

test('scope enforcement on phase-1 routes', async () => {
  const created = await call('POST', '/api/v1/admin/access-keys', {
    body: { name: 'layer-reader', scopes: ['layer:read'], dailyQuota: 1000 },
  });
  const readerKey = created.json.data.accessKey;
  assert.equal((await call('GET', '/api/v1/layers', { key: readerKey })).status, 200);
  const denied = await call('POST', '/api/v1/layers', {
    key: readerKey, body: { name: 'nope' },
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.code, 'INSUFFICIENT_SCOPE');
  assert.equal(denied.json.details.requiredScope, 'layer:write');
  const deniedAggregate = await call('POST', '/api/v1/aggregate', {
    key: readerKey, body: { layerId: 'x', method: 'grid' },
  });
  assert.equal(deniedAggregate.status, 403);
});
