import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listBasemapPackages } from './basemap.mjs';
import { HttpError } from './errors.mjs';

/**
 * Tool 1 — offline-map acquisition (docs/OFFLINE-MAP-TOOL.md).
 *
 * Wired into app.mjs ROUTES. Scope mapping (owner decision, see
 * docs/OFFLINE-TOOLS.md): no new scopes — reads map to the existing
 * 'basemap:read', writes to 'asset:write', so the resident owner-editor
 * key (16 scopes issued before these tools existed) works unchanged.
 * Finer offline:* scopes may split out later with a key re-issue.
 * Settings come from config.offline / OFFLINE_* env (config.mjs).
 *
 * Honesty rules: jobs run the real CLI (pipeline/offline_map.py) as a
 * subprocess, one at a time; progress comes only from the CLI's
 * PROGRESS lines (percent stays null when the CLI does not know it);
 * a missing java/Planetiler fails the build step with the CLI's own
 * error recorded on the job. Sample fallback requires an explicit
 * params.allowSampleFallback=true and is stamped on the result.
 *
 * Persistence (migration 004): when a store is available (ctx.store in
 * the app, deps.store in tests) every job is written to PostGIS
 * (offline_jobs) before it is queued and at each step boundary, so
 * history survives an API restart; the in-process cache only holds
 * live state (abort handle, streaming log). Jobs left queued/running
 * by a dead process are marked 'interrupted' at startup, never
 * resumed or shown as still running. Without a store the module falls
 * back to the legacy memory/file job store and says so in list meta.
 */

export const OFFLINE_SCOPES = Object.freeze({ read: 'basemap:read', write: 'asset:write' });

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..');
const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LOG_CAP = 1000;

const invalid = (code, message, details) => new HttpError(422, code, message, details);
const notFound = () => new HttpError(404, 'OFFLINE_JOB_NOT_FOUND', 'Offline-map job not found.');

function envSettings(env = process.env) {
  const num = (name) => {
    const n = Number(env[name]);
    return env[name] !== undefined && Number.isFinite(n) ? n : undefined;
  };
  return {
    pythonBin: env.OFFLINE_PYTHON_BIN || undefined,
    cliPath: env.OFFLINE_CLI_PATH || undefined,
    workDir: env.OFFLINE_WORK_DIR || undefined,
    deployDir: env.OFFLINE_DEPLOY_DIR || undefined,
    javaBin: env.OFFLINE_JAVA_BIN || undefined,
    planetilerJar: env.OFFLINE_PLANETILER_JAR || env.PLANETILER_JAR || undefined,
    javaMem: env.OFFLINE_JAVA_MEM || undefined,
    maxEstimatedBytes: num('OFFLINE_MAX_ESTIMATED_BYTES'),
    jobStorePath: env.OFFLINE_JOB_STORE_PATH || undefined,
  };
}

export function resolveSettings(ctx, overrides = {}) {
  const s = {
    pythonBin: 'python3',
    cliPath: path.join(repoRoot, 'pipeline', 'offline_map.py'),
    workDir: path.join(repoRoot, 'pipeline', '.work', 'offline-jobs'),
    deployDir: path.join(repoRoot, 'deploy', 'data'),
    basemapAssetsDir: path.join(repoRoot, 'deploy', 'data', 'basemap'),
    samplePmtiles: path.join(repoRoot, 'deploy', 'data', 'pmtiles', 'lujiazui-sample.pmtiles'),
    javaBin: null, planetilerJar: null, javaMem: '4g',
    waterPolygonsPath: null, lakeCenterlinesPath: null, naturalEarthPath: null,
    // Guard rails: refuse jobs whose *high* estimate exceeds this, and
    // jobs that would not fit on the work-dir filesystem (estimate x3
    // for PBF + PMTiles + packaged copy — an assumption, stated in the
    // 422 details, not a measurement).
    maxEstimatedBytes: 2 * 1024 ** 3,
    diskHeadroomFactor: 3,
    stepTimeoutMs: 2 * 60 * 60 * 1000,
    allowPrivateSource: false,
    jobStorePath: null,
  };
  for (const layer of [envSettings(), ctx?.config?.offline ?? {}, overrides]) {
    for (const [k, v] of Object.entries(layer)) {
      if (v !== undefined) s[k] = v;
    }
  }
  return s;
}

/** Job persistence interface (store pattern): create/get/list/update.
 *  Memory by default; FileJobStore when settings.jobStorePath is set.
 *  A DB-backed store only needs the same four methods (see docs for the
 *  suggested offline_jobs DDL — not applied by this module). */
export class MemoryJobStore {
  constructor() { this.jobs = new Map(); }
  create(job) { this.jobs.set(job.id, job); return job; }
  get(id) { return this.jobs.get(id) ?? null; }
  list() { return [...this.jobs.values()]; }
  update(job) { this.jobs.set(job.id, job); return job; }
}

export class FileJobStore extends MemoryJobStore {
  constructor(filePath) {
    super();
    this.filePath = filePath;
    if (existsSync(filePath)) {
      for (const job of JSON.parse(readFileSync(filePath, 'utf8'))) {
        if (job.status === 'running' || job.status === 'queued') {
          // The subprocess died with the previous process; say so instead
          // of leaving a job that looks alive forever.
          job.status = 'interrupted';
          job.error = { code: 'INTERRUPTED_BY_RESTART',
            message: 'API restarted while this job was queued/running; ' +
              'the worker subprocess is gone and the job was NOT resumed. ' +
              'Re-create it if still needed.' };
          job.finishedAt = job.finishedAt ?? new Date().toISOString();
        }
        this.jobs.set(job.id, job);
      }
    }
  }
  persist() {
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify([...this.jobs.values()], null, 2));
    renameSync(tmp, this.filePath);
  }
  create(job) { super.create(job); this.persist(); return job; }
  update(job) { super.update(job); this.persist(); return job; }
}

/** Default runner: spawn the real CLI, stream lines, parse RESULT. */
export function spawnCliRunner(settings, args, { onLine, signal } = {}) {
  return new Promise((resolve) => {
    // detached: own process group, so cancel/timeout kills the CLI *and*
    // its Planetiler/java child instead of orphaning the cut.
    const child = spawn(settings.pythonBin, [settings.cliPath, ...args], {
      cwd: repoRoot, env: process.env, detached: true,
    });
    const killTree = (signal) => {
      try { process.kill(-child.pid, signal); }
      catch { try { child.kill(signal); } catch { /* already gone */ } }
    };
    let result = null;
    let buffer = '';
    const tail = [];
    const timer = settings.stepTimeoutMs > 0
      ? setTimeout(() => killTree('SIGKILL'), settings.stepTimeoutMs) : null;
    const onAbort = () => killTree('SIGTERM');
    signal?.addEventListener('abort', onAbort, { once: true });
    const feed = (chunk, stream) => {
      buffer += chunk.toString('utf8');
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        tail.push(line); if (tail.length > 50) tail.shift();
        if (line.startsWith('RESULT ')) {
          try { result = JSON.parse(line.slice(7)); } catch { /* keep null */ }
        }
        onLine?.(line, stream);
      }
    };
    child.stdout.on('data', (c) => feed(c, 'stdout'));
    child.stderr.on('data', (c) => feed(c, 'stderr'));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: -1, result,
        error: `cannot spawn ${settings.pythonBin} ${settings.cliPath}: ${err.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (buffer.trim()) onLine?.(buffer.trim(), 'stdout');
      resolve({ exitCode: code ?? -1, result, tail });
    });
  });
}

function parseBbox(raw) {
  const parts = Array.isArray(raw) ? raw.map(Number)
    : typeof raw === 'string' ? raw.split(',').map((p) => Number(p.trim())) : null;
  if (!parts || parts.length !== 4 || parts.some((n) => !Number.isFinite(n)) ||
      !(parts[0] >= -180 && parts[0] < parts[2] && parts[2] <= 180) ||
      !(parts[1] >= -90 && parts[1] < parts[3] && parts[3] <= 90)) {
    throw invalid('INVALID_BBOX',
      'bbox must be [minLon,minLat,maxLon,maxLat] (or "minLon,minLat,maxLon,maxLat") ' +
      'within WGS84, min < max; antimeridian-crossing boxes are unsupported.');
  }
  return parts;
}

function parseParams(body, settings) {
  if (!body || typeof body !== 'object') throw invalid('INVALID_BODY', 'JSON body required.');
  const name = body.name;
  if (typeof name !== 'string' || !SLUG.test(name)) {
    throw invalid('INVALID_NAME', 'name must be a slug [a-z0-9_-], max 64 characters.');
  }
  const version = body.version ??
    new Date().toISOString().slice(0, 10).replaceAll('-', '.');
  if (typeof version !== 'string' || !VERSION.test(version)) {
    throw invalid('INVALID_VERSION', 'version must match [A-Za-z0-9._-], max 64 characters.');
  }
  const bbox = parseBbox(body.bbox);
  const minZoom = body.minZoom ?? 0;
  const maxZoom = body.maxZoom ?? 14;
  if (!Number.isInteger(minZoom) || !Number.isInteger(maxZoom) ||
      minZoom < 0 || maxZoom > 18 || minZoom > maxZoom) {
    throw invalid('INVALID_ZOOM', 'zoom must satisfy 0<=minZoom<=maxZoom<=18 (integers).');
  }
  const source = body.source ?? {};
  const kind = source.kind ?? (source.area ? 'geofabrik' : source.url ? 'url' : null);
  if (!['geofabrik', 'url', 'pbf', 'sample'].includes(kind)) {
    throw invalid('INVALID_SOURCE',
      'source.kind must be "geofabrik" (area), "url" (https PBF URL), ' +
      '"pbf" (server-local path) or "sample" (explicit fallback, not a cut).');
  }
  if (kind === 'geofabrik' && typeof source.area !== 'string') {
    throw invalid('INVALID_SOURCE', 'source.area is required for kind=geofabrik.');
  }
  if (kind === 'url') {
    let url;
    try { url = new URL(source.url); } catch {
      throw invalid('INVALID_SOURCE', 'source.url must be a valid URL.');
    }
    if (url.protocol !== 'https:' && !(settings.allowPrivateSource && url.protocol === 'http:')) {
      throw invalid('INVALID_SOURCE', 'source.url must be https (http only with allowPrivateSource).');
    }
    const host = url.hostname.toLowerCase();
    const privateHost = host === 'localhost' || host.endsWith('.local') ||
      /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host === '::1';
    if (privateHost && !settings.allowPrivateSource) {
      throw invalid('INVALID_SOURCE',
        'source.url host looks private/loopback; refused unless allowPrivateSource is configured.');
    }
  }
  if (kind === 'pbf' && typeof source.path !== 'string') {
    throw invalid('INVALID_SOURCE', 'source.path is required for kind=pbf.');
  }
  if (kind === 'sample' && body.allowSampleFallback !== true) {
    throw invalid('SAMPLE_FALLBACK_NOT_CONFIRMED',
      'kind=sample copies the prebuilt sample PMTiles and performs NO cut; ' +
      'pass allowSampleFallback=true to confirm that is what you want.');
  }
  return {
    name, version, bbox, minZoom, maxZoom,
    source: { kind, area: source.area ?? null, url: source.url ?? null,
              path: source.path ?? null, sha256: source.sha256 ?? null },
    publish: body.publish === true,
    withAssets: body.withAssets === true,
    includeGlyphs: body.includeGlyphs !== false,
    downloadSources: body.downloadSources === true,
    allowSampleFallback: body.allowSampleFallback === true,
  };
}

function publicJob(job, { withLog = false } = {}) {
  const { abortController, ...rest } = job;
  return withLog ? rest : { ...rest, log: undefined, logLines: job.log.length };
}

export function createOfflineModule(deps = {}) {
  const settings0 = resolveSettings(null, deps.settings ?? {});
  const jobStore = deps.jobStore ??
    (settings0.jobStorePath ? new FileJobStore(settings0.jobStorePath)
                            : new MemoryJobStore());
  const runner = deps.runner ?? spawnCliRunner;
  const queue = [];
  let running = false;
  // Live cache (abort handles, streaming logs). The store (PostGIS via
  // ctx.store, migration 004) is the durable record; the cache is
  // seeded from the legacy job store so file-backed history still shows.
  const cache = new Map(jobStore.list().map((j) => [j.id, j]));
  const storeFor = (ctx) => deps.store ?? ctx?.store ?? null;

  async function persistJob(job, store, { create = false, required = false } = {}) {
    job.updatedAt = new Date().toISOString();
    if (store) {
      try {
        const saved = create
          ? await store.createJobRecord(job)
          : await store.updateJobRecord(job);
        if (!saved) throw new Error('job record rejected (tenant mismatch)');
        job.persisted = true;
        delete job.persistenceError;
      } catch (err) {
        job.persisted = false;
        job.persistenceError = err.message;
        // Required (job creation): fail before mirroring/caching, so a
        // rejected job never appears as a queued ghost in history.
        if (required) throw err;
        console.error(`[atlasforge] offline job ${job.id} persist failed: ${err.message}`);
      }
    } else {
      job.persisted = false;
    }
    // Legacy memory/file mirror (no-op cost when a DB store is primary).
    try {
      if (create) jobStore.create(job); else jobStore.update(job);
    } catch { /* cache below still holds the live job */ }
    cache.set(job.id, job);
    return job.persisted;
  }

  const settingsFor = (ctx) => resolveSettings(ctx, deps.settings ?? {});

  async function runEstimate(settings, bbox, minZoom, maxZoom) {
    const { exitCode, result, error } = await runner(settings,
      ['estimate', '--bbox', bbox.join(','), '--minzoom', String(minZoom),
       '--maxzoom', String(maxZoom)], {});
    if (exitCode !== 0 || !result?.ok) {
      throw new HttpError(503, 'OFFLINE_CLI_UNAVAILABLE',
        `offline_map.py estimate failed: ${result?.error ?? error ?? `exit ${exitCode}`}. ` +
        'Check OFFLINE_PYTHON_BIN / OFFLINE_CLI_PATH on the API host.');
    }
    return result;
  }

  async function guardQuota(settings, estimate) {
    const high = estimate.estimatedBytes.high;
    if (high > settings.maxEstimatedBytes) {
      throw invalid('OFFLINE_QUOTA_EXCEEDED',
        `Estimated package size (high scenario ${high} bytes) exceeds the ` +
        `configured limit of ${settings.maxEstimatedBytes} bytes. Shrink the ` +
        'bbox/maxZoom or raise OFFLINE_MAX_ESTIMATED_BYTES.',
        { estimate, maxEstimatedBytes: settings.maxEstimatedBytes });
    }
    let disk = { checked: false, note: 'statfs unavailable; disk check skipped' };
    try {
      mkdirSync(settings.workDir, { recursive: true });
      const st = await statfs(settings.workDir);
      const free = Number(st.bavail) * Number(st.bsize);
      const required = high * settings.diskHeadroomFactor;
      disk = { checked: true, freeBytes: free, requiredBytes: required,
        assumption: `required = high estimate x ${settings.diskHeadroomFactor} ` +
          '(PBF + PMTiles + packaged copy)' };
      if (required > free * 0.95) {
        throw invalid('OFFLINE_DISK_QUOTA_EXCEEDED',
          `Job needs ~${required} bytes (high estimate x ` +
          `${settings.diskHeadroomFactor}) but only ${free} bytes are free ` +
          `on the work-dir filesystem.`, { estimate, disk });
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
      disk = { checked: false, note: `statfs failed: ${err.message}` };
    }
    return disk;
  }

  function appendLog(job, stream, line) {
    job.log.push({ at: new Date().toISOString(), stream, line });
    if (job.log.length > LOG_CAP) {
      const dropped = job.log.length - LOG_CAP;
      job.log.splice(0, dropped);
      job.logDropped = (job.logDropped ?? 0) + dropped;
    }
    const m = /^PROGRESS stage=(\S+)(?: percent=([\d.]+))?/.exec(line);
    if (m) {
      job.progress = { stage: m[1],
        percent: m[2] !== undefined ? Number(m[2]) : null,
        updatedAt: new Date().toISOString() };
    }
  }

  function jobSteps(job, settings) {
    const p = job.params;
    const dir = path.join(settings.workDir, job.id);
    const pbf = path.join(dir, 'source.osm.pbf');
    const pmtiles = path.join(dir, `${p.name}-${p.version}.pmtiles`);
    const steps = [];
    if (p.source.kind === 'geofabrik' || p.source.kind === 'url') {
      steps.push({ stage: 'fetch', args: ['fetch',
        ...(p.source.kind === 'geofabrik'
          ? ['--area', p.source.area] : ['--url', p.source.url]),
        '--out', pbf,
        ...(p.source.sha256 ? ['--sha256', p.source.sha256] : [])] });
    }
    const buildArgs = ['build', '--out', pmtiles,
      '--bbox', p.bbox.join(','), '--minzoom', String(p.minZoom),
      '--maxzoom', String(p.maxZoom), '--java-mem', settings.javaMem,
      '--work-dir', path.join(dir, 'planetiler-work')];
    if (p.source.kind === 'sample') {
      buildArgs.push('--sample-fallback', settings.samplePmtiles);
    } else {
      buildArgs.push('--pbf', p.source.kind === 'pbf' ? p.source.path : pbf);
      if (settings.javaBin) buildArgs.push('--java', settings.javaBin);
      if (settings.planetilerJar) buildArgs.push('--planetiler-jar', settings.planetilerJar);
      if (p.downloadSources) buildArgs.push('--download-sources');
      if (settings.waterPolygonsPath) buildArgs.push('--water-polygons-path', settings.waterPolygonsPath);
      if (settings.lakeCenterlinesPath) buildArgs.push('--lake-centerlines-path', settings.lakeCenterlinesPath);
      if (settings.naturalEarthPath) buildArgs.push('--natural-earth-path', settings.naturalEarthPath);
    }
    steps.push({ stage: 'build', args: buildArgs });
    steps.push({ stage: 'package', args: ['package', '--pmtiles', pmtiles,
      '--name', p.name, '--version', p.version, '--out-dir', dir,
      '--style', path.join(settings.basemapAssetsDir, 'style.json'),
      '--sprites-dir', path.join(settings.basemapAssetsDir, 'sprites'),
      ...(p.includeGlyphs
        ? ['--glyphs-dir', path.join(settings.basemapAssetsDir, 'glyphs')] : []),
      '--provenance-json', path.join(dir, 'provenance.json')] });
    const pkgDir = path.join(dir, `${p.name}-${p.version}`);
    steps.push({ stage: 'verify', args: ['verify',
      path.join(pkgDir, `${p.name}-${p.version}.pmtiles`),
      '--manifest', path.join(pkgDir, 'manifest.json')] });
    if (p.publish) {
      steps.push({ stage: 'publish', args: ['publish', '--package-dir', pkgDir,
        '--deploy-dir', settings.deployDir,
        ...(p.withAssets ? ['--with-assets'] : [])] });
    }
    return { dir, steps };
  }

  async function execute(job, settings, store) {
    job.status = 'running';
    job.startedAt = new Date().toISOString();
    job.progress = { stage: 'starting', percent: null, updatedAt: job.startedAt };
    job.abortController = new AbortController();
    await persistJob(job, store);
    const { dir, steps } = jobSteps(job, settings);
    mkdirSync(dir, { recursive: true });
    const provenance = { jobId: job.id, params: job.params,
      estimate: job.estimate, steps: {} };
    try {
      for (const step of steps) {
        if (step.stage === 'package') {
          // Embed what fetch/build actually reported (source, sha256,
          // cutPerformed) — never a reconstruction.
          writeFileSync(path.join(dir, 'provenance.json'),
            JSON.stringify(provenance, null, 2));
        }
        job.progress = { stage: step.stage, percent: null,
          updatedAt: new Date().toISOString() };
        appendLog(job, 'system', `$ offline_map.py ${step.args.join(' ')}`);
        await persistJob(job, store);
        const { exitCode, result, error } = await runner(settings, step.args, {
          signal: job.abortController.signal,
          onLine: (line, stream) => { appendLog(job, stream, line); },
        });
        await persistJob(job, store);
        if (job.abortController.signal.aborted) {
          job.status = 'cancelled';
          job.error = { code: 'CANCELLED', stage: step.stage,
            message: 'Job cancelled by request.' };
          return;
        }
        if (exitCode !== 0 || !result?.ok) {
          job.status = 'failed';
          job.error = { code: result?.code ?? 'STEP_FAILED', stage: step.stage,
            exitCode, message: result?.error ?? error ??
              `offline_map.py ${step.stage} exited ${exitCode}; see job log.` };
          return;
        }
        provenance.steps[step.stage] = result;
        if (step.stage === 'fetch') provenance.source = result.source;
        if (step.stage === 'build') provenance.cutPerformed = result.cutPerformed;
      }
      job.status = 'succeeded';
      job.result = {
        packageDir: path.join(dir, `${job.params.name}-${job.params.version}`),
        cutPerformed: provenance.cutPerformed ?? null,
        published: job.params.publish,
        steps: Object.fromEntries(Object.entries(provenance.steps)
          .map(([k, v]) => [k, { ok: v.ok, bytes: v.bytes ?? null,
            sha256: v.sha256 ?? null }])),
        ...(provenance.cutPerformed === false ? {
          warning: 'Sample fallback: NO Planetiler cut was performed; ' +
            'coverage is the sample package, not the requested bbox.' } : {}),
      };
      job.progress = { stage: 'done', percent: 100,
        updatedAt: new Date().toISOString() };
    } catch (err) {
      job.status = 'failed';
      job.error = { code: 'JOB_FAILED', message: err.message };
    } finally {
      job.finishedAt = new Date().toISOString();
      delete job.abortController;
      await persistJob(job, store);
    }
  }

  async function pump() {
    if (running) return;
    const next = queue.shift();
    if (!next) return;
    running = true;
    try { await execute(next.job, next.settings, next.store); }
    finally { running = false; pump(); }
  }

  async function ownJob(ctx, id) {
    let job = cache.get(id) ?? null;
    if (!job) {
      const store = storeFor(ctx);
      if (store && ctx.key.tenantId) {
        const record = await store.getJobRecord(ctx.key.tenantId, id);
        if (record && record.type === 'offline-map') {
          job = { ...record };
          cache.set(job.id, job);
        }
      }
    }
    // Cross-tenant access answers 404, exactly like a missing job.
    if (!job || job.tenantSlug !== ctx.key.tenantSlug ||
        (job.tenantId && ctx.key.tenantId && job.tenantId !== ctx.key.tenantId)) {
      throw notFound();
    }
    return job;
  }

  const handlers = {
    async estimate(ctx) {
      const settings = settingsFor(ctx);
      const bbox = parseBbox(ctx.body?.bbox);
      const minZoom = ctx.body?.minZoom ?? 0;
      const maxZoom = ctx.body?.maxZoom ?? 14;
      if (!Number.isInteger(minZoom) || !Number.isInteger(maxZoom) ||
          minZoom < 0 || maxZoom > 18 || minZoom > maxZoom) {
        throw invalid('INVALID_ZOOM', 'zoom must satisfy 0<=minZoom<=maxZoom<=18.');
      }
      const estimate = await runEstimate(settings, bbox, minZoom, maxZoom);
      return { status: 200, body: { data: estimate,
        withinQuota: estimate.estimatedBytes.high <= settings.maxEstimatedBytes,
        maxEstimatedBytes: settings.maxEstimatedBytes } };
    },

    async createJob(ctx) {
      const store = storeFor(ctx);
      if (store && !ctx.key.tenantId) {
        throw new HttpError(500, 'TENANT_CONTEXT_MISSING',
          'Access key has no tenant id; job cannot be persisted.');
      }
      const settings = settingsFor(ctx);
      const params = parseParams(ctx.body, settings);
      const estimate = await runEstimate(settings, params.bbox,
        params.minZoom, params.maxZoom);
      const disk = await guardQuota(settings, estimate);
      const now = new Date().toISOString();
      const job = {
        id: randomUUID(), type: 'offline-map', status: 'queued',
        tenantId: ctx.key.tenantId ?? null,
        tenantSlug: ctx.key.tenantSlug, createdByKeyId: ctx.key.id ?? null,
        params, estimate, diskCheck: disk,
        progress: { stage: 'queued', percent: null, updatedAt: now },
        log: [], logDropped: 0, result: null, error: null,
        createdAt: now, startedAt: null, finishedAt: null, updatedAt: now,
        persisted: Boolean(store),
      };
      // Persist before queueing: a 201 must never describe a job that
      // a restart would silently erase.
      await persistJob(job, store, { create: true, required: Boolean(store) });
      queue.push({ job, settings, store });
      pump();
      return { status: 201, body: { data: publicJob(job) } };
    },

    async listJobs(ctx) {
      const store = storeFor(ctx);
      const byId = new Map();
      if (store && ctx.key.tenantId) {
        for (const record of await store.listJobRecords(
          ctx.key.tenantId, { type: 'offline-map' })) {
          byId.set(record.id, { ...record });
        }
      }
      // Live cache wins over the stored snapshot for in-flight jobs.
      for (const job of cache.values()) {
        if (job.tenantSlug === ctx.key.tenantSlug) byId.set(job.id, job);
      }
      const jobs = [...byId.values()]
        .filter((j) => j.tenantSlug === ctx.key.tenantSlug)
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      const persistence = store
        ? (store.mode === 'postgres' ? 'postgres' : 'store')
        : (settings0.jobStorePath ? 'file' : 'memory');
      return { status: 200, body: {
        data: jobs.map((j) => publicJob(j)),
        meta: { persistence, note: persistence === 'postgres'
          ? 'Jobs are persisted in PostGIS (offline_jobs); history ' +
            'survives API restarts, interrupted jobs are marked as such.'
          : persistence === 'store'
            ? 'Jobs are persisted in the configured store (dev-memory ' +
              'mode does not survive a restart).'
            : 'No database store: jobs live in process memory/file ' +
              'only and history may not survive a restart.' },
      } };
    },

    async getJob(ctx) {
      return { status: 200, body: { data: publicJob(await ownJob(ctx, ctx.params.id)) } };
    },

    async getJobLog(ctx) {
      const job = await ownJob(ctx, ctx.params.id);
      const after = Number(ctx.query.get('after') ?? 0);
      const offset = Number.isInteger(after) && after > 0 ? after : 0;
      return { status: 200, body: { data: {
        id: job.id, status: job.status, progress: job.progress,
        logDropped: job.logDropped,
        lines: job.log.slice(offset), nextAfter: job.log.length } } };
    },

    async cancelJob(ctx) {
      const job = await ownJob(ctx, ctx.params.id);
      const store = storeFor(ctx);
      const queueIdx = queue.findIndex((q) => q.job.id === job.id);
      if (job.status === 'queued' && queueIdx >= 0) {
        queue.splice(queueIdx, 1);
        job.status = 'cancelled';
        job.error = { code: 'CANCELLED', message: 'Cancelled while queued.' };
        job.finishedAt = new Date().toISOString();
        await persistJob(job, store);
      } else if (job.status === 'running' && job.abortController) {
        job.abortController.abort();
      } else if (job.status === 'queued' || job.status === 'running') {
        // Recorded as active but no live worker in this process (the
        // process that owned it is gone): mark interrupted honestly
        // instead of pretending a cancel reached a worker.
        job.status = 'interrupted';
        job.error = { code: 'INTERRUPTED_BY_RESTART',
          message: 'Job was recorded as queued/running but no live ' +
            'worker exists in this process; marked interrupted, not resumed.' };
        job.progress = { ...(job.progress ?? {}), stage: 'interrupted' };
        job.finishedAt = job.finishedAt ?? new Date().toISOString();
        await persistJob(job, store);
      } else {
        throw invalid('JOB_NOT_CANCELLABLE',
          `Job is already ${job.status}; only queued/running jobs can be cancelled.`);
      }
      return { status: 200, body: { data: publicJob(job) } };
    },

    async listPackages(ctx) {
      const { source, packages, note } = await listBasemapPackages(ctx);
      return { status: 200, body: { data: packages, source,
        crs: 'EPSG:4326', attribution: '© OpenStreetMap contributors',
        ...(note ? { note } : {}) } };
    },
  };

  const routes = [
    { method: 'POST', pattern: '/api/v1/offline/estimate', scope: OFFLINE_SCOPES.read, handler: handlers.estimate },
    { method: 'POST', pattern: '/api/v1/offline/jobs', scope: OFFLINE_SCOPES.write, handler: handlers.createJob },
    { method: 'GET', pattern: '/api/v1/offline/jobs', scope: OFFLINE_SCOPES.read, handler: handlers.listJobs },
    { method: 'GET', pattern: '/api/v1/offline/jobs/:id', scope: OFFLINE_SCOPES.read, handler: handlers.getJob },
    { method: 'GET', pattern: '/api/v1/offline/jobs/:id/log', scope: OFFLINE_SCOPES.read, handler: handlers.getJobLog },
    { method: 'POST', pattern: '/api/v1/offline/jobs/:id/cancel', scope: OFFLINE_SCOPES.write, handler: handlers.cancelJob },
    { method: 'GET', pattern: '/api/v1/offline/packages', scope: OFFLINE_SCOPES.read, handler: handlers.listPackages },
  ];

  return { routes, handlers, jobStore,
    _internals: { queue, parseParams, guardQuota, runEstimate, publicJob } };
}

/** Static route table for app.mjs: `...offlineRoutes` inside ROUTES.
 *  Settings resolve per-request from ctx.config.offline / OFFLINE_* env. */
const defaultModule = createOfflineModule();
export const offlineRoutes = defaultModule.routes;
export const offlineHandlers = defaultModule.handlers;
