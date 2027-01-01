import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { hasScope } from '../src/auth.mjs';
import {
  FileJobStore, OFFLINE_SCOPES, createOfflineModule, offlineRoutes,
} from '../src/offline.mjs';

/**
 * Offline-map module tests (wired into app.mjs; scopes map onto the
 * existing basemap:read / asset:write, see docs/OFFLINE-TOOLS.md):
 * route table + scopes, quota guard, job state machine driven by a fake
 * CLI runner, tenant isolation. One test runs the real python CLI for
 * estimate; the full fetch/build/package path is exercised manually
 * against Geofabrik + Planetiler (recorded in the doc), not in CI.
 */

// Not os.tmpdir(): the disk-quota guard (correctly) refuses jobs
// when the work-dir filesystem is full, and /tmp is a small tmpfs.
const cacheDir = path.join(homedir(), '.cache');
mkdirSync(cacheDir, { recursive: true });
const tmp = mkdtempSync(path.join(cacheDir, 'offline-test-'));

function ctx(body = {}, { tenant = 'default', params = {}, query = '' } = {}) {
  return { body, params, query: new URLSearchParams(query),
    key: { id: 'key-1', tenantSlug: tenant, scopes: Object.values(OFFLINE_SCOPES) },
    config: {} };
}

const ESTIMATE = { ok: true, command: 'estimate', gridTileCount: 29,
  estimatedBytes: { low: 1, typical: 2, high: 3 } };

function fakeRunner({ failStage = null } = {}) {
  const calls = [];
  const runner = async (settings, args, { onLine } = {}) => {
    calls.push(args[0]);
    onLine?.(`PROGRESS stage=${args[0]} percent=50.0`, 'stdout');
    if (args[0] === 'estimate') return { exitCode: 0, result: ESTIMATE };
    if (args[0] === failStage) {
      return { exitCode: 3, result: { ok: false, code: 'MISSING_TOOL',
        error: 'missing java (JDK; Planetiler v0.12 needs Java 25+, older 21+)' } };
    }
    const result = { ok: true, command: args[0], bytes: 10, sha256: 'ab' };
    if (args[0] === 'fetch') result.source = 'Geofabrik extract area=shanghai';
    if (args[0] === 'build') result.cutPerformed = true;
    onLine?.(`PROGRESS stage=${args[0]} percent=100.0`, 'stdout');
    return { exitCode: 0, result };
  };
  return { runner, calls };
}

async function waitFor(mod, id, statuses, tenant = 'default') {
  for (let i = 0; i < 200; i += 1) {
    const { body } = await mod.handlers.getJob(ctx({}, { tenant, params: { id } }));
    if (statuses.includes(body.data.status)) return body.data;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`job ${id} never reached ${statuses}`);
}

const JOB_BODY = { name: 'lujiazui', version: '2027.01.01',
  bbox: [121.47, 31.22, 121.53, 31.26], minZoom: 0, maxZoom: 14,
  source: { kind: 'geofabrik', area: 'shanghai' } };

test('route table maps onto existing scopes (owner 16-scope key works)', () => {
  const byPattern = Object.fromEntries(
    offlineRoutes.map((r) => [`${r.method} ${r.pattern}`, r.scope]));
  assert.equal(byPattern['POST /api/v1/offline/estimate'], 'basemap:read');
  assert.equal(byPattern['POST /api/v1/offline/jobs'], 'asset:write');
  assert.equal(byPattern['GET /api/v1/offline/jobs/:id'], 'basemap:read');
  assert.equal(byPattern['GET /api/v1/offline/jobs/:id/log'], 'basemap:read');
  assert.equal(byPattern['GET /api/v1/offline/packages'], 'basemap:read');
  assert.deepEqual({ ...OFFLINE_SCOPES },
    { read: 'basemap:read', write: 'asset:write' });
  assert.equal(hasScope(['basemap:read'], 'asset:write'), false);
  assert.equal(hasScope(['basemap:read', 'asset:write'], 'asset:write'), true);
});

test('job runs fetch->build->package->verify and succeeds with real progress', async () => {
  const { runner, calls } = fakeRunner();
  const mod = createOfflineModule({ runner, settings: { workDir: tmp } });
  const created = await mod.handlers.createJob(ctx(JOB_BODY));
  assert.equal(created.status, 201);
  const job = await waitFor(mod, created.body.data.id, ['succeeded', 'failed']);
  assert.equal(job.status, 'succeeded', JSON.stringify(job.error));
  assert.deepEqual(calls, ['estimate', 'fetch', 'build', 'package', 'verify']);
  assert.equal(job.progress.percent, 100);
  assert.equal(job.result.cutPerformed, true);
  const log = await mod.handlers.getJobLog(
    ctx({}, { params: { id: job.id } }));
  assert.ok(log.body.data.lines.some((l) => l.line.includes('PROGRESS stage=build')));
});

test('missing Planetiler fails the job with the CLI error recorded', async () => {
  const { runner } = fakeRunner({ failStage: 'build' });
  const mod = createOfflineModule({ runner, settings: { workDir: tmp } });
  const created = await mod.handlers.createJob(ctx(JOB_BODY));
  const job = await waitFor(mod, created.body.data.id, ['failed']);
  assert.equal(job.error.code, 'MISSING_TOOL');
  assert.equal(job.error.stage, 'build');
  assert.match(job.error.message, /Java 25\+/);
});

test('quota guard: high estimate over limit -> 422, no job created', async () => {
  const { runner } = fakeRunner();
  const mod = createOfflineModule({ runner,
    settings: { workDir: tmp, maxEstimatedBytes: 2 } }); // high=3 > 2
  await assert.rejects(mod.handlers.createJob(ctx(JOB_BODY)),
    (err) => err.status === 422 && err.code === 'OFFLINE_QUOTA_EXCEEDED');
  const list = await mod.handlers.listJobs(ctx());
  assert.equal(list.body.data.length, 0);
});

test('validation: sample fallback needs explicit confirmation; private URL refused', async () => {
  const { runner } = fakeRunner();
  const mod = createOfflineModule({ runner, settings: { workDir: tmp } });
  await assert.rejects(
    mod.handlers.createJob(ctx({ ...JOB_BODY, source: { kind: 'sample' } })),
    (err) => err.code === 'SAMPLE_FALLBACK_NOT_CONFIRMED');
  await assert.rejects(
    mod.handlers.createJob(ctx({ ...JOB_BODY,
      source: { kind: 'url', url: 'https://127.0.0.1/x.osm.pbf' } })),
    (err) => err.code === 'INVALID_SOURCE');
  await assert.rejects(
    mod.handlers.createJob(ctx({ ...JOB_BODY, bbox: [1, 2, 0, 3] })),
    (err) => err.code === 'INVALID_BBOX');
});

test('tenant isolation: other tenant sees 404 and empty list', async () => {
  const { runner } = fakeRunner();
  const mod = createOfflineModule({ runner, settings: { workDir: tmp } });
  const created = await mod.handlers.createJob(ctx(JOB_BODY));
  await waitFor(mod, created.body.data.id, ['succeeded']);
  await assert.rejects(
    mod.handlers.getJob(ctx({}, { tenant: 'other', params: { id: created.body.data.id } })),
    (err) => err.status === 404);
  const list = await mod.handlers.listJobs(ctx({}, { tenant: 'other' }));
  assert.equal(list.body.data.length, 0);
});

test('cancel queued job; finished job is not cancellable', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const runner = async (settings, args, { onLine } = {}) => {
    if (args[0] === 'estimate') return { exitCode: 0, result: ESTIMATE };
    await gate;
    return { exitCode: 0, result: { ok: true, command: args[0], cutPerformed: true } };
  };
  const mod = createOfflineModule({ runner, settings: { workDir: tmp } });
  const first = await mod.handlers.createJob(ctx(JOB_BODY));
  const second = await mod.handlers.createJob(ctx({ ...JOB_BODY, name: 'second' }));
  const cancelled = await mod.handlers.cancelJob(
    ctx({}, { params: { id: second.body.data.id } }));
  assert.equal(cancelled.body.data.status, 'cancelled');
  release();
  const done = await waitFor(mod, first.body.data.id, ['succeeded']);
  await assert.rejects(
    mod.handlers.cancelJob(ctx({}, { params: { id: done.id } })),
    (err) => err.code === 'JOB_NOT_CANCELLABLE');
});

test('FileJobStore marks interrupted jobs interrupted on reload', () => {
  const file = path.join(tmp, 'jobs.json');
  writeFileSync(file, JSON.stringify([{ id: 'j1', status: 'running',
    tenantSlug: 'default', log: [], createdAt: '2027-01-01T00:00:00Z' }]));
  const store = new FileJobStore(file);
  assert.equal(store.get('j1').status, 'interrupted');
  assert.equal(store.get('j1').error.code, 'INTERRUPTED_BY_RESTART');
});

test('real CLI estimate through the default spawn runner', async () => {
  const mod = createOfflineModule({ settings: { workDir: tmp } });
  const res = await mod.handlers.estimate(ctx(
    { bbox: [121.47, 31.22, 121.53, 31.26], minZoom: 0, maxZoom: 14 }));
  assert.equal(res.status, 200);
  assert.equal(res.body.data.gridTileCount, 29);
  assert.ok(res.body.data.estimatedBytes.high > res.body.data.estimatedBytes.low);
  assert.equal(res.body.withinQuota, true);
});
