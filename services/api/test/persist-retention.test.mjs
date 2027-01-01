import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createOfflineModule } from '../src/offline.mjs';
import {
  RETENTION_ROUTES, dryRunRetention, executeRetention,
  getRetentionPolicy, listRetentionAudits, putRetentionPolicy,
} from '../src/retention.mjs';
import { MemoryStore } from '../src/store.mjs';
import {
  normalizeRetentionPolicy, planSnapshotRetention,
} from '../src/store-persist.mjs';
import {
  _resetTextureStateForTests, createTextureJob, getTextureJob,
  listTextureJobs, listTexturePackages, setTexturePackageEnabled,
} from '../src/texture.mjs';

/**
 * 子任务A tests: job/texture persistence (migration 004 semantics via
 * MemoryStore, which shares the PgStore interface), interrupted-job
 * marking, snapshot retention planner + dry-run/execute/audit, tenant
 * isolation (404), and migration-file guards. No live PostGIS in unit
 * CI, so the SQL itself is asserted textually (tables, delete-guard
 * trigger, RLS) and the store logic runs against MemoryStore.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const cacheDir = path.join(homedir(), '.cache');
mkdirSync(cacheDir, { recursive: true });
const tmp = mkdtempSync(path.join(cacheDir, 'persist-test-'));

const DAY = 86400_000;
const NOW = new Date('2027-06-01T00:00:00Z');
const snap = (version, ageDays) => ({
  id: `snap-${version}`, version, hash: 'h'.repeat(64), featureCount: 1,
  note: null, createdAt: new Date(NOW.getTime() - ageDays * DAY).toISOString(),
});

// ---------- retention planner (pure) ----------

test('planner: no policy configured -> nothing is a candidate', () => {
  const plan = planSnapshotRetention({
    snapshots: [snap(1, 900), snap(2, 800), snap(3, 1)],
    currentVersion: 3,
    policy: { keepLatest: null, maxAgeDays: null, protectRollbackTarget: true, protectedVersions: [] },
    now: NOW,
  });
  assert.equal(plan.candidates.length, 0);
  assert.ok(plan.kept.every((k) => k.reasons.length > 0));
});

test('planner: keepLatest only, current + rollback target protected', () => {
  const plan = planSnapshotRetention({
    snapshots: [snap(1, 10), snap(2, 9), snap(3, 8), snap(4, 7), snap(5, 6)],
    currentVersion: 5,
    policy: { keepLatest: 2, maxAgeDays: null, protectRollbackTarget: true, protectedVersions: [] },
    now: NOW,
  });
  // keep v5 (current/within), v4 (rollback/within); reclaim v1..v3
  assert.deepEqual(plan.candidates.map((c) => c.version), [1, 2, 3]);
  assert.ok(plan.candidates.every((c) => c.reasons.includes('beyond-keep-latest')));
  assert.equal(plan.rollbackTargetVersion, 4);
});

test('planner: current version protected even when oldest (rolled back)', () => {
  const plan = planSnapshotRetention({
    snapshots: [snap(1, 100), snap(2, 90), snap(3, 80), snap(4, 70)],
    currentVersion: 1, // rolled back to the oldest
    policy: { keepLatest: 1, maxAgeDays: 30, protectRollbackTarget: false, protectedVersions: [] },
    now: NOW,
  });
  assert.deepEqual(plan.candidates.map((c) => c.version), [2, 3]);
  const kept1 = plan.kept.find((k) => k.version === 1);
  assert.ok(kept1.reasons.includes('current-published'));
  assert.ok(plan.kept.find((k) => k.version === 4)
    .reasons.includes('within-keep-latest'));
});

test('planner: both criteria set -> reclaim only when exceeding BOTH', () => {
  const plan = planSnapshotRetention({
    snapshots: [snap(1, 100), snap(2, 5), snap(3, 4), snap(4, 3)],
    currentVersion: 4,
    policy: { keepLatest: 2, maxAgeDays: 30, protectRollbackTarget: false, protectedVersions: [] },
    now: NOW,
  });
  // v1: beyond keep-latest AND older than 30d -> candidate.
  // v2: beyond keep-latest but only 5d old -> kept within-max-age.
  assert.deepEqual(plan.candidates.map((c) => c.version), [1]);
  assert.ok(plan.kept.find((k) => k.version === 2)
    .reasons.includes('within-max-age'));
});

test('planner: pinned versions and unknown age are kept', () => {
  const plan = planSnapshotRetention({
    snapshots: [snap(1, 100), snap(2, 100),
      { id: 'snap-x', version: 3, hash: 'h', featureCount: 0, note: null, createdAt: 'not-a-date' },
      snap(4, 1)],
    currentVersion: 4,
    policy: { keepLatest: null, maxAgeDays: 30, protectRollbackTarget: false, protectedVersions: [1] },
    now: NOW,
  });
  assert.deepEqual(plan.candidates.map((c) => c.version), [2]);
  assert.ok(plan.kept.find((k) => k.version === 1).reasons.includes('pinned'));
  assert.ok(plan.kept.find((k) => k.version === 3)
    .reasons.includes('unknown-age-kept'));
});

test('policy validation rejects bad values, normalizes pins', () => {
  assert.throws(() => normalizeRetentionPolicy({ keepLatest: 0 }),
    (err) => err.status === 422);
  assert.throws(() => normalizeRetentionPolicy({ maxAgeDays: -1 }),
    (err) => err.status === 422);
  assert.throws(() => normalizeRetentionPolicy({ protectedVersions: [1.5] }),
    (err) => err.status === 422);
  const p = normalizeRetentionPolicy({ keepLatest: 3, protectedVersions: [5, 2, 5] });
  assert.deepEqual(p.protectedVersions, [2, 5]);
  assert.equal(p.maxAgeDays, null);
  assert.equal(p.protectRollbackTarget, true);
});

// ---------- retention handlers + MemoryStore ----------

async function layerWithSnapshots(store, tenantId, count, ageDaysList) {
  const layer = await store.createLayer({
    tenantId, name: 'retention-layer', geometryType: 'point',
    schema: {}, style: {},
  });
  const metas = [];
  for (let i = 0; i < count; i += 1) {
    metas.push(await store.publishSnapshot(tenantId, layer.id, { note: `v${i + 1}` }));
  }
  // Age the snapshot rows directly (test-only time travel).
  metas.forEach((meta, i) => {
    const row = store.snapshots.get(meta.id);
    row.createdAt = new Date(Date.now() - ageDaysList[i] * DAY).toISOString();
  });
  return { layer, metas };
}

function retentionCtx(store, tenantId, layerId, body = {}) {
  return { store, params: { id: layerId }, body,
    query: new URLSearchParams(), requestId: 'req-test',
    key: { id: 'key-1', tenantId, tenantSlug: 'default' } };
}

test('retention flow: policy, dry-run deletes nothing, execute reclaims + audits', async () => {
  const store = new MemoryStore();
  const tenantId = 'tenant-a';
  const { layer, metas } = await layerWithSnapshots(
    store, tenantId, 5, [100, 90, 80, 10, 1]);

  // Default: disabled.
  const before = await getRetentionPolicy(retentionCtx(store, tenantId, layer.id));
  assert.equal(before.body.data.policy.configured, false);
  const dryDefault = await dryRunRetention(retentionCtx(store, tenantId, layer.id));
  assert.equal(dryDefault.body.data.candidates.length, 0);
  assert.equal(dryDefault.body.data.deletedCount, 0);

  // Save policy keepLatest=2 (current v5 + rollback v4 protected anyway).
  const saved = await putRetentionPolicy(retentionCtx(store, tenantId, layer.id,
    { policy: { keepLatest: 2, maxAgeDays: null } }));
  assert.equal(saved.body.data.policy.keepLatest, 2);

  const dry = await dryRunRetention(retentionCtx(store, tenantId, layer.id));
  assert.deepEqual(dry.body.data.candidates.map((c) => c.version), [1, 2, 3]);
  assert.equal(dry.body.data.deletedCount, 0);
  assert.equal((await store.listSnapshots(tenantId, layer.id)).length, 5,
    'dry-run must not delete');

  // Execute requires explicit confirm.
  await assert.rejects(
    executeRetention(retentionCtx(store, tenantId, layer.id, {})),
    (err) => err.status === 422 && err.code === 'RETENTION_CONFIRM_REQUIRED');
  assert.equal((await store.listSnapshots(tenantId, layer.id)).length, 5);

  const exec = await executeRetention(
    retentionCtx(store, tenantId, layer.id, { confirm: true }));
  assert.equal(exec.body.data.deletedCount, 3);
  const remaining = await store.listSnapshots(tenantId, layer.id);
  assert.deepEqual(remaining.map((s) => s.version), [4, 5]);
  // Deleted snapshot is really gone; kept ones still readable.
  assert.equal(await store.getSnapshot(tenantId, metas[0].id), null);
  assert.ok(await store.getSnapshot(tenantId, metas[4].id));

  // Audit trail: dry-run(s) + execute, newest first, with candidate lists.
  const audits = await listRetentionAudits(retentionCtx(store, tenantId, layer.id));
  const modes = audits.body.data.map((a) => a.mode);
  assert.equal(modes[0], 'execute');
  assert.ok(modes.includes('dry-run'));
  const execAudit = audits.body.data[0];
  assert.equal(execAudit.deletedCount, 3);
  assert.deepEqual(execAudit.candidates.map((c) => c.version), [1, 2, 3]);
  assert.equal(execAudit.policy.keepLatest, 2);
});

test('retention: rolled-back current version is never reclaimed', async () => {
  const store = new MemoryStore();
  const tenantId = 'tenant-a';
  const { layer } = await layerWithSnapshots(store, tenantId, 4, [100, 90, 80, 70]);
  await store.rollbackSnapshot(tenantId, layer.id, 1);
  await putRetentionPolicy(retentionCtx(store, tenantId, layer.id,
    { policy: { keepLatest: 1, maxAgeDays: 30, protectRollbackTarget: false } }));
  const exec = await executeRetention(
    retentionCtx(store, tenantId, layer.id, { confirm: true }));
  assert.deepEqual(exec.body.data.candidates.map((c) => c.version), [2, 3]);
  assert.deepEqual(
    (await store.listSnapshots(tenantId, layer.id)).map((s) => s.version), [1, 4]);
  assert.equal(exec.body.data.layer.currentSnapshotVersion, 1);
});

test('retention tenant isolation: other tenant gets 404 everywhere', async () => {
  const store = new MemoryStore();
  const { layer } = await layerWithSnapshots(store, 'tenant-a', 3, [100, 90, 1]);
  for (const call of [
    () => getRetentionPolicy(retentionCtx(store, 'tenant-b', layer.id)),
    () => putRetentionPolicy(retentionCtx(store, 'tenant-b', layer.id,
      { policy: { keepLatest: 1 } })),
    () => dryRunRetention(retentionCtx(store, 'tenant-b', layer.id)),
    () => executeRetention(retentionCtx(store, 'tenant-b', layer.id, { confirm: true })),
    () => listRetentionAudits(retentionCtx(store, 'tenant-b', layer.id)),
  ]) {
    await assert.rejects(call(), (err) => err.status === 404);
  }
  assert.equal((await store.listSnapshots('tenant-a', layer.id)).length, 3);
});

test('retention routes reuse layer scopes (no new scope)', () => {
  const byPattern = Object.fromEntries(
    RETENTION_ROUTES.map((r) => [`${r.method} ${r.pattern}`, r.scope]));
  assert.equal(byPattern['GET /api/v1/layers/:id/snapshot-retention'], 'layer:read');
  assert.equal(byPattern['PUT /api/v1/layers/:id/snapshot-retention'], 'layer:write');
  assert.equal(byPattern['POST /api/v1/layers/:id/snapshot-retention/dry-run'], 'layer:read');
  assert.equal(byPattern['POST /api/v1/layers/:id/snapshot-retention/execute'], 'layer:write');
  assert.equal(byPattern['GET /api/v1/layers/:id/snapshot-retention/audits'], 'layer:read');
});

// ---------- offline job persistence ----------

const ESTIMATE = { ok: true, command: 'estimate', gridTileCount: 29,
  estimatedBytes: { low: 1, typical: 2, high: 3 } };
const JOB_BODY = { name: 'lujiazui', version: '2027.01.01',
  bbox: [121.47, 31.22, 121.53, 31.26], minZoom: 0, maxZoom: 14,
  source: { kind: 'geofabrik', area: 'shanghai' } };

function offlineCtx(store, tenantId, tenantSlug, body = {}, params = {}) {
  return { body, params, query: new URLSearchParams(), store, config: {},
    key: { id: 'key-1', tenantId, tenantSlug, scopes: [] } };
}

test('offline jobs persist in store and survive a module restart', async () => {
  const store = new MemoryStore();
  const runner = async (settings, args, { onLine } = {}) => {
    onLine?.(`PROGRESS stage=${args[0]} percent=100.0`, 'stdout');
    if (args[0] === 'estimate') return { exitCode: 0, result: ESTIMATE };
    const result = { ok: true, command: args[0], bytes: 10, sha256: 'ab' };
    if (args[0] === 'build') result.cutPerformed = true;
    return { exitCode: 0, result };
  };
  const mod = createOfflineModule({ runner, settings: { workDir: tmp } });
  const created = await mod.handlers.createJob(
    offlineCtx(store, 'tenant-a', 'default', JOB_BODY));
  assert.equal(created.status, 201);
  assert.equal(created.body.data.persisted, true);
  const id = created.body.data.id;
  for (let i = 0; i < 200; i += 1) {
    const { body } = await mod.handlers.getJob(
      offlineCtx(store, 'tenant-a', 'default', {}, { id }));
    if (body.data.status === 'succeeded') break;
    await new Promise((r) => setTimeout(r, 5));
  }
  // Simulated API restart: brand-new module (empty cache), same store.
  const mod2 = createOfflineModule({ runner, settings: { workDir: tmp } });
  const list = await mod2.handlers.listJobs(
    offlineCtx(store, 'tenant-a', 'default'));
  assert.equal(list.body.data.length, 1);
  assert.equal(list.body.data[0].status, 'succeeded');
  assert.equal(list.body.meta.persistence, 'store');
  const got = await mod2.handlers.getJob(
    offlineCtx(store, 'tenant-a', 'default', {}, { id }));
  assert.equal(got.body.data.result.cutPerformed, true);
  const log = await mod2.handlers.getJobLog(
    offlineCtx(store, 'tenant-a', 'default', {}, { id }));
  assert.ok(log.body.data.lines.length > 0, 'log persisted too');
  // Cross-tenant: 404 + empty list.
  await assert.rejects(
    mod2.handlers.getJob(offlineCtx(store, 'tenant-b', 'other', {}, { id })),
    (err) => err.status === 404);
  const otherList = await mod2.handlers.listJobs(
    offlineCtx(store, 'tenant-b', 'other'));
  assert.equal(otherList.body.data.length, 0);
});

test('startup sweep marks queued/running jobs interrupted, keeps finished', async () => {
  const store = new MemoryStore();
  const base = {
    type: 'offline-map', tenantId: 'tenant-a', tenantSlug: 'default',
    params: { name: 'x' }, progress: { stage: 'build', percent: 40 },
    log: [], createdAt: new Date().toISOString(),
  };
  await store.createJobRecord({ ...base, id: 'job-running', status: 'running' });
  await store.createJobRecord({ ...base, id: 'job-queued', status: 'queued' });
  await store.createJobRecord({ ...base, id: 'job-done', status: 'succeeded' });
  const count = await store.markInterruptedJobs();
  assert.equal(count, 2);
  const running = await store.getJobRecord('tenant-a', 'job-running');
  assert.equal(running.status, 'interrupted');
  assert.equal(running.error.code, 'INTERRUPTED_BY_RESTART');
  assert.match(running.error.message, /NOT resumed/);
  assert.ok(running.finishedAt);
  assert.equal((await store.getJobRecord('tenant-a', 'job-done')).status, 'succeeded');
  // Cross-tenant read is null (handler maps to 404).
  assert.equal(await store.getJobRecord('tenant-b', 'job-running'), null);
});

// ---------- texture state + job persistence ----------

async function textureFixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'atlas-textures-persist-'));
  const manifest = {
    schema: 'atlasforge-texture-manifest/1', name: 'huangshan-dem',
    kind: 'dem', crs: 'EPSG:4326', format: 'png-dir',
    file: 'huangshan-dem', bbox: [118.125, 30.069, 118.213, 30.145],
    minzoom: 10, maxzoom: 13, tileCount: 7, encoding: 'terrarium',
    license: { source: 'AWS Terrain Tiles', license: 'open data',
      expires: 'perpetual' },
    attribution: 'Terrain', synthetic: false, sha256: 'abc', sizeBytes: 123,
  };
  writeFileSync(path.join(dir, 'huangshan-dem.manifest.json'),
    JSON.stringify(manifest));
  writeFileSync(path.join(dir, 'textures.json'), JSON.stringify({
    schema: 'atlasforge-texture-registry/1',
    packages: [{ ...manifest, id: 'huangshan-dem', enabled: true,
      manifest: 'huangshan-dem.manifest.json' }],
  }));
  return { textureDir: dir };
}

function textureCtx(store, config, tenantId, extra = {}) {
  return { store, config, params: {}, query: new URLSearchParams(),
    key: { id: 'key-1', tenantId, tenantSlug: tenantId }, ...extra };
}

test('texture toggle persists per tenant and survives cache reset', async () => {
  _resetTextureStateForTests();
  const config = await textureFixture();
  const store = new MemoryStore();
  const off = await setTexturePackageEnabled(textureCtx(store, config, 'tenant-a',
    { params: { id: 'huangshan-dem' }, body: { enabled: false } }));
  assert.equal(off.body.data.enabled, false);
  assert.equal(off.body.data.persisted, true);
  assert.match(off.body.data.stateNote, /persisted per tenant/);

  // Simulated restart: in-memory caches cleared, store retained.
  _resetTextureStateForTests();
  const listA = await listTexturePackages(textureCtx(store, config, 'tenant-a'));
  assert.equal(listA.body.data[0].enabled, false, 'toggle restored after restart');
  // Other tenant still sees the registry default.
  const listB = await listTexturePackages(textureCtx(store, config, 'tenant-b'));
  assert.equal(listB.body.data[0].enabled, true);
});

test('texture jobs persist and are visible after cache reset', async () => {
  _resetTextureStateForTests();
  const config = await textureFixture();
  const store = new MemoryStore();
  const res = await createTextureJob(textureCtx(store, config, 'tenant-a', {
    body: {
      name: 'park-imagery', kind: 'imagery',
      input: '/tmp/atlasforge-nonexistent-input.png', crs: 'EPSG:4326',
      license: { source: 'vendor', license: 'internal', expires: '2099-01-01' },
      minzoom: 12, maxzoom: 16,
    },
  }));
  assert.equal(res.status, 201);
  assert.equal(res.body.data.persisted, true);
  const id = res.body.data.id;
  let final = res.body.data;
  for (let i = 0; i < 200 && !['succeeded', 'failed'].includes(final.status); i += 1) {
    await new Promise((r) => setTimeout(r, 25));
    final = (await getTextureJob(
      textureCtx(store, config, 'tenant-a', { params: { id } }))).body.data;
  }
  assert.equal(final.status, 'failed', 'missing input fails honestly');
  _resetTextureStateForTests();
  const list = await listTextureJobs(textureCtx(store, config, 'tenant-a'));
  assert.ok(list.body.data.some((j) => j.id === id && j.status === 'failed'),
    'history restored from store');
  await assert.rejects(
    getTextureJob(textureCtx(store, config, 'tenant-b', { params: { id } })),
    (err) => err.status === 404);
});

// ---------- migration 004 guards (textual; no live PG in unit CI) ----------

test('migration 004: tables, delete guard, RLS, interrupted status', () => {
  const sql = readFileSync(
    path.join(here, '..', 'migrations', '004_persist_retention.sql'), 'utf8');
  for (const table of ['offline_jobs', 'texture_package_states',
    'snapshot_retention_policies', 'snapshot_retention_audits']) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}`));
  }
  assert.match(sql, /'interrupted'/);
  assert.match(sql, /atlasforge_snapshots_delete_guard/);
  assert.match(sql, /atlasforge\.snapshot_retention/);
  assert.match(sql, /direct DELETE refused/);
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
  // Immutability: 004 must not weaken the 002 UPDATE trigger.
  assert.doesNotMatch(sql, /DROP TRIGGER IF EXISTS snapshots_immutable_update/);
});
