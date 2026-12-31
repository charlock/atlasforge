import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { loadConfig } from '../src/config.mjs';
import { MemoryStore } from '../src/store.mjs';
import { bootstrap, createApp } from '../src/app.mjs';

const BOOTSTRAP_KEY = 'test-bootstrap-key-not-a-real-secret';

let server;
let base;
let store;
let manifestDir;

/** Fake object storage: records presign calls, returns a deterministic URL.
 *  The real RustFS path is exercised only in Compose (no Docker here). */
function fakeStorage() {
  const calls = [];
  return {
    configured: true,
    calls,
    async ping() { return { status: 'ok', detail: 'fake storage for tests' }; },
    async ensureBucket() {},
    async presign(args) {
      calls.push(args);
      return {
        url: `https://storage.example.test/${args.key}?sig=fake`,
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
        expiresIn: 900,
      };
    },
  };
}

async function startApp(overrides = {}) {
  const config = {
    ...loadConfig({}),
    bootstrapKey: BOOTSTRAP_KEY,
    basemapManifestPath: path.join(manifestDir, 'basemap-packages.json'),
    basemapPackageManifestPath: path.join(manifestDir, 'basemap', 'manifest.json'),
    pmtilesDir: path.join(manifestDir, 'pmtiles'),
    perMinuteLimit: 600,
    ...overrides,
  };
  const s = new MemoryStore();
  const storage = fakeStorage();
  await bootstrap({ config, store: s, storage });
  const srv = createServer(createApp({ config, store: s, storage }));
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  return { srv, store: s, storage, url: `http://127.0.0.1:${srv.address().port}` };
}

async function call(url, method, pathname, { key, body } = {}) {
  const res = await fetch(`${url}${pathname}`, {
    method,
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, headers: res.headers, json };
}

before(async () => {
  manifestDir = await mkdtemp(path.join(tmpdir(), 'atlasforge-test-'));
  await writeFile(path.join(manifestDir, 'basemap-packages.json'), JSON.stringify({
    packages: [{
      id: 'test-city', name: 'Test City', version: '2026.12', file: 'test-city.pmtiles',
      bounds: [121.3, 31.0, 121.8, 31.5], minzoom: 0, maxzoom: 16,
    }],
  }));
  const started = await startApp();
  server = started.srv;
  store = started.store;
  base = started.url;
});

after(() => server.close());

test('health is degraded (not fake-ok) in dev-memory mode without DB config', async () => {
  const { status, json } = await call(base, 'GET', '/health');
  assert.equal(status, 200);
  assert.equal(json.mode, 'dev-memory');
  assert.equal(json.checks.database.status, 'not_configured');
  // Storage is faked ok here, DB is not configured, so overall must degrade.
  assert.equal(json.status, 'degraded');
  const ready = await call(base, 'GET', '/health/ready');
  assert.equal(ready.status, 503);
  const live = await call(base, 'GET', '/health/live');
  assert.equal(live.status, 200);
  assert.equal(live.json.status, 'ok');
});

test('missing or unknown access key is rejected with 401', async () => {
  const noKey = await call(base, 'GET', '/api/v1/basemap/packages');
  assert.equal(noKey.status, 401);
  assert.equal(noKey.json.code, 'MISSING_ACCESS_KEY');
  assert.ok(noKey.json.requestId);

  const badKey = await call(base, 'GET', '/api/v1/basemap/packages', { key: 'afk_not-a-real-key' });
  assert.equal(badKey.status, 401);
  assert.equal(badKey.json.code, 'INVALID_ACCESS_KEY');
});

test('unmapped endpoint is denied by default with 403 for a valid key', async () => {
  const { status, json } = await call(base, 'GET', '/api/v1/does-not-exist', { key: BOOTSTRAP_KEY });
  assert.equal(status, 403);
  assert.equal(json.code, 'ENDPOINT_NOT_MAPPED');

  const wrongMethod = await call(base, 'DELETE', '/api/v1/basemap/packages', { key: BOOTSTRAP_KEY });
  assert.equal(wrongMethod.status, 403);
  assert.equal(wrongMethod.json.code, 'ENDPOINT_NOT_MAPPED');
});

test('basemap packages come from the manifest with WGS84 + Martin template', async () => {
  const { status, json } = await call(base, 'GET', '/api/v1/basemap/packages', { key: BOOTSTRAP_KEY });
  assert.equal(status, 200);
  assert.equal(json.source, 'manifest');
  assert.equal(json.crs, 'EPSG:4326');
  assert.equal(json.data.length, 1);
  assert.equal(json.data[0].id, 'test-city');
  assert.match(json.data[0].tileUrlTemplate, /\/test-city\/\{z\}\/\{x\}\/\{y\}$/);
});

test('scope is enforced: read-only key cannot presign uploads or administer keys', async () => {
  const created = await call(base, 'POST', '/api/v1/admin/access-keys', {
    key: BOOTSTRAP_KEY,
    body: { name: 'reader', scopes: ['basemap:read', 'asset:read'], dailyQuota: 100 },
  });
  assert.equal(created.status, 201);
  const readerKey = created.json.data.accessKey;
  assert.ok(readerKey.startsWith('afk_'));

  const ok = await call(base, 'GET', '/api/v1/basemap/packages', { key: readerKey });
  assert.equal(ok.status, 200);

  const denied = await call(base, 'POST', '/api/v1/assets/presign-upload', {
    key: readerKey, body: { filename: 'model.glb', assetType: 'gltf' },
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.code, 'INSUFFICIENT_SCOPE');
  assert.equal(denied.json.details.requiredScope, 'asset:write');

  const deniedAdmin = await call(base, 'GET', '/api/v1/admin/access-keys', { key: readerKey });
  assert.equal(deniedAdmin.status, 403);
});

test('presign upload/download round trip is tenant-prefixed', async () => {
  const up = await call(base, 'POST', '/api/v1/assets/presign-upload', {
    key: BOOTSTRAP_KEY,
    body: { filename: 'truck model.glb', assetType: 'gltf', contentType: 'model/gltf-binary', sizeBytes: 1234 },
  });
  assert.equal(up.status, 200);
  assert.match(up.json.data.key, /^tenants\/default\/assets\/gltf\/.+-truck_model\.glb$/);
  assert.equal(up.json.data.status, 'presigned');
  assert.match(up.json.data.url, /^https:\/\/storage\.example\.test\//);

  const down = await call(base, 'GET',
    `/api/v1/assets/presign-download?key=${encodeURIComponent(up.json.data.key)}`,
    { key: BOOTSTRAP_KEY });
  assert.equal(down.status, 200);
  assert.equal(down.json.data.registered, true);

  const crossTenant = await call(base, 'GET',
    `/api/v1/assets/presign-download?key=${encodeURIComponent('tenants/other/assets/gltf/x.glb')}`,
    { key: BOOTSTRAP_KEY });
  assert.equal(crossTenant.status, 404);
  assert.equal(crossTenant.json.code, 'ASSET_NOT_FOUND');
});

test('phase-2 topology is implemented (no longer a 501 stub)', async () => {
  const topology = await call(base, 'POST', '/api/v1/topology/buffer', {
    key: BOOTSTRAP_KEY,
    body: { a: { type: 'Point', coordinates: [121.47, 31.23] }, distanceMeters: 100 },
  });
  assert.equal(topology.status, 200);
  assert.equal(topology.json.data.operation, 'buffer');
  assert.equal(topology.json.data.result.type, 'Polygon');
  assert.equal(topology.json.data.engine, 'js-approx');

  const root = await call(base, 'GET', '/');
  assert.equal(root.json.phase, 2);
  assert.equal(root.json.version, '0.3.0-phase2');

  // Phase-1 layers are implemented now (full coverage in phase1.test.mjs).
  const layers = await call(base, 'GET', '/api/v1/layers', { key: BOOTSTRAP_KEY });
  assert.equal(layers.status, 200);
  assert.ok(Array.isArray(layers.json.data));

  const unauthenticated = await call(base, 'GET', '/api/v1/layers');
  assert.equal(unauthenticated.status, 401);
});

test('daily quota is enforced per key with 429 + Retry-After', async () => {
  const created = await call(base, 'POST', '/api/v1/admin/access-keys', {
    key: BOOTSTRAP_KEY,
    body: { name: 'tiny-quota', scopes: ['basemap:read'], dailyQuota: 2 },
  });
  const tinyKey = created.json.data.accessKey;
  assert.equal((await call(base, 'GET', '/api/v1/basemap/packages', { key: tinyKey })).status, 200);
  assert.equal((await call(base, 'GET', '/api/v1/basemap/packages', { key: tinyKey })).status, 200);
  const third = await call(base, 'GET', '/api/v1/basemap/packages', { key: tinyKey });
  assert.equal(third.status, 429);
  assert.equal(third.json.code, 'QUOTA_EXCEEDED');
  assert.ok(Number(third.headers.get('retry-after')) > 0);
});

test('audit log records successes and rejections without plaintext keys', async () => {
  await call(base, 'GET', '/api/v1/basemap/packages', { key: BOOTSTRAP_KEY });
  await call(base, 'GET', '/api/v1/basemap/packages', { key: 'afk_wrong' });
  await call(base, 'GET', '/api/v1/unmapped', { key: BOOTSTRAP_KEY });

  const { status, json } = await call(base, 'GET', '/api/v1/admin/audit-logs?limit=100', { key: BOOTSTRAP_KEY });
  assert.equal(status, 200);
  const statuses = json.data.map((row) => row.statusCode);
  assert.ok(statuses.includes(200), 'success audited');
  assert.ok(statuses.includes(401), 'rejection audited');
  assert.ok(statuses.includes(403), 'unmapped denial audited');
  const serialized = JSON.stringify(json.data);
  assert.ok(!serialized.includes(BOOTSTRAP_KEY), 'plaintext bootstrap key must never appear in audit logs');
  assert.ok(!serialized.includes('afk_wrong'), 'presented plaintext key must never appear in audit logs');
  assert.ok(store.auditLogs.length >= 3);
});

test('revoked key stops working immediately', async () => {
  const created = await call(base, 'POST', '/api/v1/admin/access-keys', {
    key: BOOTSTRAP_KEY,
    body: { name: 'to-revoke', scopes: ['basemap:read'], dailyQuota: 100 },
  });
  const { id, accessKey } = created.json.data;
  assert.equal((await call(base, 'GET', '/api/v1/basemap/packages', { key: accessKey })).status, 200);
  const revoked = await call(base, 'DELETE', `/api/v1/admin/access-keys/${id}`, { key: BOOTSTRAP_KEY });
  assert.equal(revoked.status, 200);
  const afterRevoke = await call(base, 'GET', '/api/v1/basemap/packages', { key: accessKey });
  assert.equal(afterRevoke.status, 401);
  assert.equal(afterRevoke.json.code, 'ACCESS_KEY_DISABLED');
});

test('pipeline single-package manifest is used when the packages list is empty', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'atlasforge-pkg-'));
  await writeFile(path.join(dir, 'basemap-packages.json'), JSON.stringify({ packages: [] }));
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({
    name: 'sample-city', version: '2026.12.31', file: 'sample-city.pmtiles',
    bytes: 1549334, sha256: 'b'.repeat(64), minZoom: 10, maxZoom: 14,
    bounds: [121.46, 31.2, 121.53, 31.26], center: [121.505, 31.2397],
    style: 'basemap/style.json', sample: true, sampleNote: 'sample only',
  }));
  const started = await startApp({
    basemapManifestPath: path.join(dir, 'basemap-packages.json'),
    basemapPackageManifestPath: path.join(dir, 'manifest.json'),
    pmtilesDir: path.join(dir, 'pmtiles'),
  });
  try {
    const { status, json } = await call(started.url, 'GET', '/api/v1/basemap/packages', { key: BOOTSTRAP_KEY });
    assert.equal(status, 200);
    assert.equal(json.source, 'package-manifest');
    assert.equal(json.data[0].id, 'sample-city');
    assert.equal(json.data[0].version, '2026.12.31');
    assert.equal(json.data[0].minzoom, 10);
    assert.equal(json.data[0].sizeBytes, 1549334);
    assert.equal(json.data[0].sample, true);
  } finally {
    started.srv.close();
  }
});

test('unknown scope names are rejected when creating a key', async () => {
  const { status, json } = await call(base, 'POST', '/api/v1/admin/access-keys', {
    key: BOOTSTRAP_KEY, body: { name: 'bad', scopes: ['basemap:reed'] },
  });
  assert.equal(status, 422);
  assert.equal(json.code, 'UNKNOWN_SCOPE');
});
