import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError } from './errors.mjs';

/**
 * Texture packages (工具2 纹理贴图离线部署): list/detail/enable-toggle
 * over the on-disk registry written by pipeline/texture_tool.py publish
 * (deploy/data/textures/textures.json + <name>.manifest.json), plus
 * import jobs.
 *
 * Wired into app.mjs ROUTES. Scope mapping (owner decision, see
 * docs/OFFLINE-TOOLS.md): no new scopes — reads map to the existing
 * 'asset:read', writes to 'asset:write', so the resident owner-editor
 * key (16 scopes) works unchanged. config.textureDir points at the
 * textures directory (deploy/data/textures in repo,
 * /app/deploy-data/textures in Compose); without a registry the list
 * answers source:"none" with an explicit note — never invented.
 * Import jobs run pipeline/texture_tool.py as a subprocess (serial
 * queue, real exit code / CLI JSON recorded; progress is stage-only,
 * never a faked percent). png-dir packages are served same-origin by
 * nginx at /textures/<id>/{z}/{x}/{y}.png; mbtiles packages are
 * served by Martin (the textures directory is a Martin mbtiles path,
 * deploy/martin.yaml) at <martinPublicUrl>/<file-stem>/{z}/{x}/{y},
 * hot-reloaded in-place by the Martin supervisor on publish.
 * Enable/disable state is a per-tenant override over the registry
 * file, persisted in PostGIS (texture_package_states, migration 004)
 * when a store is available, so toggles survive restarts and one
 * tenant's toggle never changes another tenant's view; import jobs
 * likewise persist in offline_jobs and queued/running jobs left by a
 * dead process are marked 'interrupted' at startup, never resumed.
 * Without a store both fall back to process memory and every response
 * says so (stateNote / persisted:false).
 *
 * Hard rules (D1/D2): license registration (source/license/expires) is
 * mandatory — missing fields answer 422 LICENSE_REQUIRED, expired
 * 422 LICENSE_EXPIRED; declared GCJ-02/BD-09 answers
 * 422 CRS_REJECTED_GCJ02, other non-WGS84 422 CRS_NOT_WGS84.
 * Job shape is shared with 工具1: {id, type:'texture', status,
 * progress, log, params, result}.
 */

export const TEXTURE_SCOPES = Object.freeze({
  read: 'asset:read',
  write: 'asset:write',
});

const KINDS = ['imagery', 'dem', 'hillshade'];
const ENCODINGS = ['terrarium', 'terrain-rgb'];
const invalid = (code, message, details) => new HttpError(422, code, message, details);
const notFound = (code, message) => new HttpError(404, code, message);

// Fallback/cache state. With a store (ctx.store in the app) the
// durable record is PostGIS; these maps then only hold live jobs and
// serve the no-store fallback, which responses label as memory-only.
const enabledOverrides = new Map(); // packageId -> boolean (fallback)
const jobs = new Map(); // jobId -> live job (tenant-scoped reads)

const storeFor = (ctx) => ctx?.store ?? null;
const persistedNote = (ctx) => (storeFor(ctx) && ctx.key.tenantId
  ? 'enabled state is persisted per tenant in PostGIS ' +
    '(texture_package_states); it survives API restarts.'
  : 'enabled state is an in-memory override over the registry file ' +
    '(no database store); it resets on restart.');

async function loadOverrides(ctx) {
  const store = storeFor(ctx);
  if (store && ctx.key.tenantId) return store.getTextureStates(ctx.key.tenantId);
  return Object.fromEntries(enabledOverrides);
}

export function _resetTextureStateForTests() {
  enabledOverrides.clear();
  jobs.clear();
}

function textureDirCandidates(config) {
  const dirs = [];
  if (config?.textureDir) dirs.push(config.textureDir);
  dirs.push(path.join(process.cwd(), 'deploy', 'data', 'textures'));
  dirs.push('/app/deploy-data/textures');
  return dirs;
}

async function readRegistry(config) {
  for (const dir of textureDirCandidates(config)) {
    const registryPath = path.join(dir, 'textures.json');
    if (!existsSync(registryPath)) continue;
    try {
      const raw = JSON.parse(await readFile(registryPath, 'utf8'));
      const packages = Array.isArray(raw) ? raw : raw.packages ?? [];
      return { source: 'registry', dir, packages };
    } catch (err) {
      return {
        source: 'registry-error', dir, packages: [],
        note: `Texture registry exists but could not be parsed: ${err.message}`,
      };
    }
  }
  return {
    source: 'none', dir: null, packages: [],
    note: 'No texture package registry found. Publish with ' +
      'pipeline/texture_tool.py publish --dest deploy/data/textures, ' +
      'or set config.textureDir. No package is invented here.',
  };
}

function normalizePackage(p, overrides = {}, config) {
  const id = p.id ?? p.name;
  // Martin source id is the .mbtiles file stem (deploy/martin.yaml
  // watches the textures directory); it normally equals the package
  // id, but the file name is the truth Martin serves.
  const mbtilesStem = typeof p.file === 'string' && p.file.endsWith('.mbtiles')
    ? path.basename(p.file, '.mbtiles') : id;
  const martinBase = (config?.martinPublicUrl || 'http://localhost:3001')
    .replace(/\/$/, '');
  return {
    id,
    name: p.name ?? id,
    kind: p.kind ?? null,
    crs: p.crs ?? 'EPSG:4326',
    format: p.format ?? null,
    file: p.file ?? null,
    manifest: p.manifest ?? null,
    bbox: p.bbox ?? null,
    minzoom: p.minzoom ?? null,
    maxzoom: p.maxzoom ?? null,
    tileCount: p.tileCount ?? null,
    encoding: p.encoding ?? null,
    license: p.license ?? null,
    attribution: p.attribution ?? null,
    synthetic: Boolean(p.synthetic),
    sha256: p.sha256 ?? null,
    sizeBytes: p.sizeBytes ?? null,
    warnings: p.warnings ?? [],
    enabled: Object.hasOwn(overrides, id) ? overrides[id]
      : p.enabled !== false,
    // ?v= busts CDN-cached 404s from before the nginx fallback tile
    // existed; bump when the fallback/package layout changes.
    tileUrlTemplate: p.format === 'png-dir'
      ? `/textures/${id}/{z}/{x}/{y}.png?v=20270102`
      : p.format === 'mbtiles'
        ? `${martinBase}/${mbtilesStem}/{z}/{x}/{y}` : null,
    ...(p.format === 'mbtiles' ? {
      tileNote: 'mbtiles 包由 Martin 供给（textures 目录为 Martin ' +
        'mbtiles 路径，发布后监督进程原地 reload，无需重启容器）。',
    } : p.format === 'png-dir' ? {} : {
      tileNote: `未知包格式 ${p.format ?? '(无)'}，无瓦片端点，明示不冒充。`,
    }),
    publishedAt: p.publishedAt ?? null,
  };
}


export async function listTexturePackages(ctx) {
  const { source, packages, note } = await readRegistry(ctx.config);
  const overrides = await loadOverrides(ctx);
  const kind = ctx.query.get('kind');
  const enabledParam = ctx.query.get('enabled');
  let list = packages.map((p) => normalizePackage(p, overrides, ctx.config));
  if (kind) list = list.filter((p) => p.kind === kind);
  if (enabledParam !== null) {
    const wanted = enabledParam === 'true';
    list = list.filter((p) => p.enabled === wanted);
  }
  return {
    status: 200,
    body: { data: list, meta: { source, note: note ?? persistedNote(ctx) } },
  };
}

export async function getTexturePackage(ctx) {
  const { dir, packages } = await readRegistry(ctx.config);
  const overrides = await loadOverrides(ctx);
  const found = packages.map((p) => normalizePackage(p, overrides, ctx.config))
    .find((p) => p.id === ctx.params.id);
  if (!found) throw notFound('TEXTURE_PACKAGE_NOT_FOUND',
    'Texture package not found.');
  let manifest = null;
  if (dir && found.manifest) {
    const manifestPath = path.join(dir, path.basename(found.manifest));
    if (existsSync(manifestPath)) {
      try {
        manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      } catch {
        manifest = null;
      }
    }
  }
  return {
    status: 200,
    body: {
      data: {
        ...found,
        manifest,
        ...(manifest ? {} : {
          note: 'Manifest file not readable beside the registry; ' +
            'registry entry only, nothing invented.',
        }),
        stateNote: persistedNote(ctx),
      },
    },
  };
}

export async function setTexturePackageEnabled(ctx) {
  const { packages } = await readRegistry(ctx.config);
  const overrides = await loadOverrides(ctx);
  const found = packages.map((p) => normalizePackage(p, overrides, ctx.config))
    .find((p) => p.id === ctx.params.id);
  if (!found) throw notFound('TEXTURE_PACKAGE_NOT_FOUND',
    'Texture package not found.');
  const enabled = ctx.body?.enabled;
  if (typeof enabled !== 'boolean') {
    throw invalid('INVALID_FIELD', 'enabled must be a boolean.', { field: 'enabled' });
  }
  const store = storeFor(ctx);
  if (store && ctx.key.tenantId) {
    // Persist first: a 200 must never describe a toggle a restart
    // would silently revert.
    await store.setTextureState(ctx.key.tenantId, found.id, enabled, ctx.key.id);
  } else if (store) {
    throw new HttpError(500, 'TENANT_CONTEXT_MISSING',
      'Access key has no tenant id; texture state cannot be persisted.');
  } else {
    enabledOverrides.set(found.id, enabled);
  }
  return {
    status: 200,
    body: { data: { ...found, enabled,
      persisted: Boolean(store && ctx.key.tenantId),
      stateNote: persistedNote(ctx) } },
  };
}

// ---- Import jobs (shared shape with 工具1) ----

export function validateTextureLicense(license) {
  const missing = ['source', 'license', 'expires'].filter(
    (field) => !license?.[field] || String(license[field]).trim() === '');
  if (missing.length) {
    throw invalid('LICENSE_REQUIRED',
      'License registration is mandatory (D2: no license, no package). ' +
      `Missing: ${missing.join(', ')}. Provide license.source, ` +
      'license.license and license.expires (YYYY-MM-DD or "perpetual").',
      { missing });
  }
  const expires = String(license.expires).trim();
  if (expires.toLowerCase() !== 'perpetual') {
    const date = new Date(`${expires}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expires) || Number.isNaN(date.getTime())) {
      throw invalid('LICENSE_EXPIRES_INVALID',
        'license.expires must be YYYY-MM-DD or "perpetual".');
    }
    if (date.getTime() < Date.now() - 24 * 3600 * 1000) {
      throw invalid('LICENSE_EXPIRED',
        `License expired on ${expires}; renew the registration first.`,
        { expires });
    }
  }
  return {
    source: String(license.source).trim(),
    license: String(license.license).trim(),
    expires,
  };
}

export function validateTextureCrs(crs) {
  if (crs === undefined || crs === null || crs === '') return 'EPSG:4326';
  const norm = String(crs).trim().toLowerCase();
  if (norm.includes('gcj') || norm.includes('bd-09') || norm.includes('bd09')) {
    throw invalid('CRS_REJECTED_GCJ02',
      `Declared CRS ${crs} is a GCJ-02/BD-09 offset coordinate system; ` +
      'refused. D1 locks WGS84 single packages: transform source data ' +
      'back to WGS84 at build time, never offset per tile at serve time.',
      { crs });
  }
  if (!['epsg:4326', '4326', 'wgs84', 'wgs-84', 'crs84'].includes(norm)) {
    throw invalid('CRS_NOT_WGS84',
      `Declared CRS ${crs} is not WGS84 (EPSG:4326); refused. ` +
      'Reproject with GDAL (gdalwarp -t_srs EPSG:4326) before import.',
      { crs });
  }
  return 'EPSG:4326';
}

function validateJobParams(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw invalid('INVALID_FIELD', 'Request body must be a JSON object.');
  }
  const name = body.name;
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) {
    throw invalid('INVALID_NAME',
      'name must be a lowercase slug [a-z0-9_-], at most 64 characters.');
  }
  if (!KINDS.includes(body.kind)) {
    throw invalid('INVALID_KIND', `kind must be one of: ${KINDS.join(', ')}.`);
  }
  const minzoom = body.minzoom ?? 10;
  const maxzoom = body.maxzoom ?? 14;
  if (!Number.isInteger(minzoom) || !Number.isInteger(maxzoom) ||
      minzoom < 0 || maxzoom > 22 || minzoom > maxzoom) {
    throw invalid('INVALID_ZOOM', 'minzoom/maxzoom must be integers, 0 <= minzoom <= maxzoom <= 22.');
  }
  const encoding = body.encoding ?? 'terrarium';
  if (body.kind === 'dem' && !ENCODINGS.includes(encoding)) {
    throw invalid('INVALID_ENCODING',
      `encoding must be one of: ${ENCODINGS.join(', ')} (DEM only).`);
  }
  const format = body.format ?? 'png-dir';
  if (!['mbtiles', 'png-dir'].includes(format)) {
    throw invalid('INVALID_FORMAT',
      'format must be "mbtiles" or "png-dir" (raster PMTiles is not implemented).');
  }
  if (typeof body.input !== 'string' || body.input.trim() === '') {
    throw invalid('INVALID_FIELD',
      'input is required: server-side source path or uploaded asset reference ' +
      'the texture worker will read.', { field: 'input' });
  }
  return {
    name,
    kind: body.kind,
    input: body.input,
    crs: validateTextureCrs(body.crs),
    license: validateTextureLicense(body.license),
    attribution: typeof body.attribution === 'string' ? body.attribution : null,
    synthetic: Boolean(body.synthetic),
    minzoom,
    maxzoom,
    encoding: body.kind === 'dem' ? encoding : null,
    format,
    hillshade: Boolean(body.hillshade),
  };
}

function publicJob(job) {
  const { tenantId, ...rest } = job;
  return rest;
}

// ---- Import worker: serial subprocess queue over texture_tool.py ----
// Progress is stage-only ({stage, percent:null}); the CLI prints one
// JSON result on stdout, errors as JSON on stderr with exit 2.
const jobQueue = [];
let jobRunning = false;

function textureSettings(config) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoCli = path.resolve(here, '..', '..', '..', 'pipeline', 'texture_tool.py');
  return {
    pythonBin: config?.texture?.pythonBin || process.env.TEXTURE_PYTHON_BIN || 'python3',
    cliPath: config?.texture?.cliPath || process.env.TEXTURE_CLI_PATH ||
      (existsSync('/app/pipeline/texture_tool.py')
        ? '/app/pipeline/texture_tool.py' : repoCli),
    publishDir: config?.textureDir || process.env.TEXTURE_DIR || null,
    workDir: config?.texture?.workDir || process.env.TEXTURE_WORK_DIR || '/tmp/atlasforge-texture-work',
  };
}

function assertInputAllowed(params, config, settings) {
  const resolved = path.resolve(params.input);
  const roots = [settings.publishDir, settings.workDir, '/tmp',
    config?.offline?.workDir, config?.offline?.deployDir, process.cwd(),
    '/app/deploy-data'].filter(Boolean).map((p) => path.resolve(p));
  if (!roots.some((root) => resolved === root ||
      resolved.startsWith(root + path.sep))) {
    throw invalid('INPUT_PATH_NOT_ALLOWED',
      'input must be a server-side path under the textures/work/deploy ' +
      `directories or /tmp; got ${params.input}. Upload the source first ` +
      'or run texture_tool.py on the build machine.', { input: params.input });
  }
  return resolved;
}

function jobArgs(job, settings) {
  const p = job.params;
  const common = ['--name', p.name, '--minzoom', String(p.minzoom),
    '--maxzoom', String(p.maxzoom), '--format', p.format,
    '--source', p.license.source, '--license', p.license.license,
    '--expires', p.license.expires, '--crs', p.crs,
    ...(p.attribution ? ['--attribution', p.attribution] : []),
    ...(p.synthetic ? ['--synthetic'] : []),
    ...(settings.publishDir ? ['--publish', settings.publishDir] : [])];
  if (p.kind === 'hillshade') return ['hillshade', p.input, ...common];
  return ['build', p.input, '--kind', p.kind,
    ...(p.kind === 'dem' ? ['--encoding', p.encoding] : []),
    ...(p.hillshade ? ['--hillshade'] : []),
    '--workdir', settings.workDir, ...common];
}

function runTextureJob(job, settings) {
  return new Promise((resolve) => {
    const args = jobArgs(job, settings);
    job.log.push(`$ ${settings.pythonBin} ${settings.cliPath} ${args.join(' ')}`);
    const child = spawn(settings.pythonBin, [settings.cliPath, ...args],
      { env: process.env });
    let stdout = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => {
      for (const line of c.toString('utf8').split('\n')) {
        if (line.trim()) job.log.push(line.trim());
      }
    });
    child.on('error', (err) => resolve({
      exitCode: -1, error: `cannot spawn ${settings.pythonBin}: ${err.message}`,
    }));
    child.on('close', (code) => {
      let result = null;
      try { result = JSON.parse(stdout); } catch { /* keep null */ }
      resolve({ exitCode: code ?? -1, result });
    });
  });
}

async function persistTextureJob(job, store, { create = false, required = false } = {}) {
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
      if (required) throw err;
      console.error(`[atlasforge] texture job ${job.id} persist failed: ${err.message}`);
    }
  } else {
    job.persisted = false;
  }
  jobs.set(job.id, job);
  return job.persisted;
}

async function pumpTextureJobs() {
  if (jobRunning) return;
  const next = jobQueue.shift();
  if (!next) return;
  jobRunning = true;
  const { job, settings, store } = next;
  job.status = 'running';
  job.startedAt = new Date().toISOString();
  job.progress = { stage: 'tile', percent: null, updatedAt: job.startedAt };
  job.updatedAt = job.progress.updatedAt;
  await persistTextureJob(job, store);
  try {
    const { exitCode, result, error } = await runTextureJob(job, settings);
    if (exitCode === 0 && result) {
      job.status = 'succeeded';
      job.result = result;
      job.progress = { stage: 'done', percent: 100, updatedAt: new Date().toISOString() };
      job.log.push('succeeded: package published and registered (see result).');
    } else {
      job.status = 'failed';
      job.error = { code: 'TEXTURE_CLI_FAILED', exitCode,
        message: error || 'texture_tool.py failed; see log for the CLI error JSON.' };
      job.progress = { stage: 'failed', percent: null, updatedAt: new Date().toISOString() };
      job.log.push(`failed: exit=${exitCode} ${job.error.message}`);
    }
  } catch (err) {
    job.status = 'failed';
    job.error = { code: 'TEXTURE_WORKER_ERROR', message: err.message };
    job.log.push(`failed: ${err.message}`);
  } finally {
    if (job.log.length > 1000) job.log = job.log.slice(-1000);
    job.finishedAt = new Date().toISOString();
    job.updatedAt = job.finishedAt;
    await persistTextureJob(job, store);
    jobRunning = false;
    void pumpTextureJobs();
  }
}

export async function createTextureJob(ctx) {
  const store = storeFor(ctx);
  if (store && !ctx.key.tenantId) {
    throw new HttpError(500, 'TENANT_CONTEXT_MISSING',
      'Access key has no tenant id; job cannot be persisted.');
  }
  const params = validateJobParams(ctx.body ?? {});
  const settings = textureSettings(ctx.config);
  params.input = assertInputAllowed(params, ctx.config, settings);
  const now = new Date().toISOString();
  const job = {
    id: randomUUID(),
    type: 'texture',
    status: 'queued',
    progress: { stage: 'queued', percent: null, updatedAt: now },
    log: [
      `${now} validated: license registration present, CRS ${params.crs}, ` +
      `kind=${params.kind} zooms=${params.minzoom}-${params.maxzoom} ` +
      `format=${params.format}`,
      settings.publishDir
        ? `queued: worker runs texture_tool.py and publishes to ${settings.publishDir}.`
        : 'queued: no publish dir configured (config.textureDir unset); ' +
          'the CLI will tile without registering a package.',
    ],
    params,
    result: null,
    error: null,
    tenantId: ctx.key.tenantId ?? null,
    tenantSlug: ctx.key.tenantSlug ?? null,
    createdByKeyId: ctx.key.id ?? null,
    logDropped: 0,
    persisted: Boolean(store),
    createdAt: now,
    startedAt: null,
    finishedAt: null,
    updatedAt: now,
  };
  // Persist before queueing (see offline jobs): no 201 for a job a
  // restart would silently erase.
  await persistTextureJob(job, store, { create: true, required: Boolean(store) });
  jobQueue.push({ job, settings, store });
  void pumpTextureJobs();
  return { status: 201, body: { data: publicJob(job) } };
}

export async function listTextureJobs(ctx) {
  const store = storeFor(ctx);
  const byId = new Map();
  if (store && ctx.key.tenantId) {
    for (const record of await store.listJobRecords(
      ctx.key.tenantId, { type: 'texture' })) {
      byId.set(record.id, { ...record });
    }
  }
  // Live cache wins over the stored snapshot for in-flight jobs.
  for (const job of jobs.values()) {
    if (job.tenantId === ctx.key.tenantId) byId.set(job.id, job);
  }
  const mine = [...byId.values()]
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
    .map(publicJob);
  const persistence = store
    ? (store.mode === 'postgres' ? 'postgres' : 'store') : 'memory';
  return { status: 200, body: { data: mine, meta: { persistence,
    note: persistence === 'postgres'
      ? 'Jobs are persisted in PostGIS (offline_jobs); history survives ' +
        'API restarts, interrupted jobs are marked as such.'
      : persistence === 'store'
        ? 'Jobs are persisted in the configured store (dev-memory mode ' +
          'does not survive a restart).'
        : 'No database store: jobs live in process memory only.' } } };
}

export async function getTextureJob(ctx) {
  let job = jobs.get(ctx.params.id) ?? null;
  if (!job) {
    const store = storeFor(ctx);
    if (store && ctx.key.tenantId) {
      const record = await store.getJobRecord(ctx.key.tenantId, ctx.params.id);
      if (record && record.type === 'texture') {
        job = { ...record };
        jobs.set(job.id, job);
      }
    }
  }
  if (!job || job.tenantId !== ctx.key.tenantId) {
    throw notFound('TEXTURE_JOB_NOT_FOUND', 'Texture job not found.');
  }
  return { status: 200, body: { data: publicJob(job) } };
}

/** Route table fragment for the coordinator to spread into app.mjs ROUTES.
 * Order matters: /textures/jobs before /textures/:id. */
export const TEXTURE_ROUTES = [
  { method: 'GET', pattern: '/api/v1/textures', scope: TEXTURE_SCOPES.read, handler: listTexturePackages },
  { method: 'POST', pattern: '/api/v1/textures/jobs', scope: TEXTURE_SCOPES.write, handler: createTextureJob },
  { method: 'GET', pattern: '/api/v1/textures/jobs', scope: TEXTURE_SCOPES.read, handler: listTextureJobs },
  { method: 'GET', pattern: '/api/v1/textures/jobs/:id', scope: TEXTURE_SCOPES.read, handler: getTextureJob },
  { method: 'GET', pattern: '/api/v1/textures/:id', scope: TEXTURE_SCOPES.read, handler: getTexturePackage },
  { method: 'PATCH', pattern: '/api/v1/textures/:id', scope: TEXTURE_SCOPES.write, handler: setTexturePackageEnabled },
];

export function registerTextureRoutes(routes) {
  routes.push(...TEXTURE_ROUTES);
  return routes;
}
