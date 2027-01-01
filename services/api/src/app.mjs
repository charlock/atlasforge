import { randomUUID } from 'node:crypto';
import { KNOWN_SCOPES, generateKey, hashKey, hasScope, isKeyUsable, keyPrefix, parseBearer } from './auth.mjs';
import { listBasemapPackages } from './basemap.mjs';
import { HttpError } from './errors.mjs';
import { offlineRoutes } from './offline.mjs';
import * as phase1 from './phase1.mjs';
import { TEXTURE_ROUTES } from './texture.mjs';
import { RETENTION_ROUTES } from './retention.mjs';
import * as phase2 from './phase2.mjs';

export { HttpError };

const ASSET_TYPES = ['imagery', 'dem', 'hillshade', '3d-tiles', 'gltf', 'icon', 'texture', 'pmtiles', 'other'];
const BLOCKED_CONTENT_TYPES = new Set([
  'text/html', 'application/xhtml+xml', 'application/x-msdownload',
  'application/x-executable', 'application/x-sh',
]);

/**
 * Route table = the complete mapped surface. Anything under /api that is
 * not listed here (path or method) is denied by default: 401 without a
 * valid key, 403 with one. Order matters where a literal segment and a
 * :param segment could both match (road-networks before :operation,
 * tracks/positions before tracks/:id, resource-categories/templates
 * before resource-categories/:id).
 * Snapshot update/delete routes are deliberately absent (immutability):
 * they fall under the default-deny rule like any unmapped endpoint.
 */
export const ROUTES = [
  { method: 'GET', pattern: '/api/v1/basemap/packages', scope: 'basemap:read', handler: basemapPackages },
  // Alias matching the design document's path (ch. 7).
  { method: 'GET', pattern: '/api/v1/basemaps', scope: 'basemap:read', handler: basemapPackages },
  { method: 'POST', pattern: '/api/v1/assets/presign-upload', scope: 'asset:write', handler: presignUpload },
  { method: 'GET', pattern: '/api/v1/assets/presign-download', scope: 'asset:read', handler: presignDownload },
  { method: 'POST', pattern: '/api/v1/assets/presign-download', scope: 'asset:read', handler: presignDownload },
  { method: 'POST', pattern: '/api/v1/admin/access-keys', scope: 'admin:keys', handler: createAccessKey },
  { method: 'GET', pattern: '/api/v1/admin/access-keys', scope: 'admin:keys', handler: listAccessKeys },
  { method: 'DELETE', pattern: '/api/v1/admin/access-keys/:id', scope: 'admin:keys', handler: revokeAccessKey },
  { method: 'GET', pattern: '/api/v1/admin/audit-logs', scope: 'admin:audit', handler: listAuditLogs },
  // ---- Phase 1: layers / features / snapshots / aggregate ----
  { method: 'POST', pattern: '/api/v1/layers', scope: 'layer:write', handler: phase1.createLayer },
  { method: 'GET', pattern: '/api/v1/layers', scope: 'layer:read', handler: phase1.listLayers },
  { method: 'GET', pattern: '/api/v1/layers/:id', scope: 'layer:read', handler: phase1.getLayer },
  { method: 'PATCH', pattern: '/api/v1/layers/:id', scope: 'layer:write', handler: phase1.updateLayer },
  { method: 'DELETE', pattern: '/api/v1/layers/:id', scope: 'layer:write', handler: phase1.deleteLayer },
  { method: 'GET', pattern: '/api/v1/layers/:id/features', scope: 'layer:read', handler: phase1.listFeatures },
  { method: 'POST', pattern: '/api/v1/layers/:id/features', scope: 'layer:write', handler: phase1.createFeatures },
  { method: 'PATCH', pattern: '/api/v1/layers/:id/features/:featureId', scope: 'layer:write', handler: phase1.updateFeature },
  { method: 'DELETE', pattern: '/api/v1/layers/:id/features/:featureId', scope: 'layer:write', handler: phase1.deleteFeature },
  { method: 'POST', pattern: '/api/v1/layers/:id/import', scope: 'layer:write', handler: phase1.importFeatures },
  { method: 'GET', pattern: '/api/v1/layers/:id/export', scope: 'layer:read', handler: phase1.exportFeatures },
  { method: 'POST', pattern: '/api/v1/layers/:id/publish', scope: 'layer:write', handler: phase1.publishSnapshot },
  { method: 'GET', pattern: '/api/v1/layers/:id/snapshots', scope: 'layer:read', handler: phase1.listSnapshots },
  { method: 'POST', pattern: '/api/v1/layers/:id/rollback', scope: 'layer:write', handler: phase1.rollbackSnapshot },
  { method: 'GET', pattern: '/api/v1/snapshots/:id', scope: 'snapshot:read', handler: phase1.getSnapshot },
  { method: 'POST', pattern: '/api/v1/aggregate', scope: 'aggregate:run', handler: phase1.aggregate },
  // ---- Phase 1: assets / icon groups ----
  { method: 'GET', pattern: '/api/v1/assets', scope: 'asset:read', handler: phase1.listAssets },
  { method: 'POST', pattern: '/api/v1/assets', scope: 'asset:write', handler: phase1.registerAsset },
  { method: 'GET', pattern: '/api/v1/assets/:id', scope: 'asset:read', handler: phase1.getAsset },
  { method: 'POST', pattern: '/api/v1/assets/:id/validate', scope: 'asset:write', handler: phase1.validateAsset },
  { method: 'GET', pattern: '/api/v1/assets/:id/download', scope: 'asset:read', handler: phase1.downloadAsset },
  { method: 'POST', pattern: '/api/v1/icon-groups', scope: 'asset:write', handler: phase1.createIconGroup },
  { method: 'GET', pattern: '/api/v1/icon-groups', scope: 'asset:read', handler: phase1.listIconGroups },
  { method: 'GET', pattern: '/api/v1/icon-groups/:id', scope: 'asset:read', handler: phase1.getIconGroup },
  { method: 'POST', pattern: '/api/v1/icon-groups/:id/icons', scope: 'asset:write', handler: phase1.addIconToGroup },
  // ---- Phase 1: scene storage ----
  { method: 'GET', pattern: '/api/v1/scenes/:id', scope: 'scene:read', handler: phase1.getScene },
  { method: 'PUT', pattern: '/api/v1/scenes/:id', scope: 'scene:write', handler: phase1.putScene },
  // ---- Phase 2: topology / road networks ----
  { method: 'POST', pattern: '/api/v1/topology/road-networks', scope: 'topology:run', handler: phase2.createRoadNetwork },
  { method: 'GET', pattern: '/api/v1/topology/road-networks', scope: 'topology:run', handler: phase2.listRoadNetworks },
  { method: 'GET', pattern: '/api/v1/topology/road-networks/:id', scope: 'topology:run', handler: phase2.getRoadNetwork },
  { method: 'DELETE', pattern: '/api/v1/topology/road-networks/:id', scope: 'topology:run', handler: phase2.deleteRoadNetwork },
  { method: 'POST', pattern: '/api/v1/topology/:operation', scope: 'topology:run', handler: phase2.topology },
  // ---- Phase 2: geofences ----
  { method: 'POST', pattern: '/api/v1/geofences', scope: 'geofence:write', handler: phase2.createGeofence },
  { method: 'GET', pattern: '/api/v1/geofences', scope: 'geofence:read', handler: phase2.listGeofences },
  { method: 'GET', pattern: '/api/v1/geofences/:id', scope: 'geofence:read', handler: phase2.getGeofence },
  { method: 'PATCH', pattern: '/api/v1/geofences/:id', scope: 'geofence:write', handler: phase2.updateGeofence },
  { method: 'DELETE', pattern: '/api/v1/geofences/:id', scope: 'geofence:write', handler: phase2.deleteGeofence },
  { method: 'GET', pattern: '/api/v1/geofences/:id/events', scope: 'geofence:read', handler: phase2.listGeofenceEvents },
  // ---- Phase 2: tracks / events / SSE ----
  { method: 'POST', pattern: '/api/v1/tracks', scope: 'track:write', handler: phase2.createTrack },
  { method: 'GET', pattern: '/api/v1/tracks', scope: 'track:read', handler: phase2.listTracks },
  { method: 'POST', pattern: '/api/v1/tracks/positions', scope: 'track:write', handler: phase2.reportPositions },
  { method: 'GET', pattern: '/api/v1/tracks/:id', scope: 'track:read', handler: phase2.getTrack },
  { method: 'GET', pattern: '/api/v1/tracks/:id/positions', scope: 'track:read', handler: phase2.listTrackPositions },
  { method: 'GET', pattern: '/api/v1/tracks/:id/events', scope: 'track:read', handler: phase2.listTrackEvents },
  { method: 'GET', pattern: '/api/v1/events', scope: 'track:read', handler: phase2.listEvents },
  { method: 'GET', pattern: '/api/v1/events/stream', scope: 'track:read', handler: phase2.streamEvents },
  // ---- Phase 2: rich resources ----
  { method: 'GET', pattern: '/api/v1/resource-categories/templates', scope: 'resource:read', handler: phase2.listResourceCategoryTemplates },
  { method: 'POST', pattern: '/api/v1/resource-categories', scope: 'resource:write', handler: phase2.createResourceCategory },
  { method: 'GET', pattern: '/api/v1/resource-categories', scope: 'resource:read', handler: phase2.listResourceCategories },
  { method: 'GET', pattern: '/api/v1/resource-categories/:id', scope: 'resource:read', handler: phase2.getResourceCategory },
  { method: 'PATCH', pattern: '/api/v1/resource-categories/:id', scope: 'resource:write', handler: phase2.updateResourceCategory },
  { method: 'DELETE', pattern: '/api/v1/resource-categories/:id', scope: 'resource:write', handler: phase2.deleteResourceCategory },
  { method: 'POST', pattern: '/api/v1/resources', scope: 'resource:write', handler: phase2.createResource },
  { method: 'GET', pattern: '/api/v1/resources', scope: 'resource:read', handler: phase2.listResources },
  { method: 'GET', pattern: '/api/v1/resources/:id', scope: 'resource:read', handler: phase2.getResource },
  { method: 'PATCH', pattern: '/api/v1/resources/:id', scope: 'resource:write', handler: phase2.updateResource },
  { method: 'DELETE', pattern: '/api/v1/resources/:id', scope: 'resource:write', handler: phase2.deleteResource },
  // ---- Offline tools (工具1 离线地图 / 工具2 纹理): no new scopes,
  // reads reuse basemap:read / asset:read, writes asset:write, so the
  // resident 16-scope owner-editor key works unchanged (OFFLINE-TOOLS.md).
  ...offlineRoutes,
  ...TEXTURE_ROUTES,
  // ---- Snapshot retention/reclaim (migration 004): existing
  // layer:read/layer:write scopes, dry-run + audited execute.
  ...RETENTION_ROUTES,
];

function matchRoute(method, pathname) {
  for (const route of ROUTES) {
    if (route.method !== method) continue;
    const patternParts = route.pattern.split('/').filter(Boolean);
    const pathParts = pathname.split('/').filter(Boolean);
    if (patternParts.length !== pathParts.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < patternParts.length; i += 1) {
      if (patternParts[i].startsWith(':')) params[patternParts[i].slice(1)] = decodeURIComponent(pathParts[i]);
      else if (patternParts[i] !== pathParts[i]) { ok = false; break; }
    }
    if (ok) return { route, params };
  }
  return null;
}

async function basemapPackages(ctx) {
  const { source, packages, note } = await listBasemapPackages(ctx);
  return {
    status: 200,
    body: {
      data: packages,
      source,
      crs: 'EPSG:4326',
      attribution: '© OpenStreetMap contributors',
      ...(note ? { note } : {}),
    },
  };
}

function sanitizeFilename(name) {
  const base = String(name || 'asset').split(/[\\/]/).pop() || 'asset';
  return base.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || 'asset';
}

function assertSafeObjectKey(key) {
  if (!key || key.length > 512 || key.startsWith('/') || key.includes('\\') ||
      key.split('/').includes('..') || key.includes('\0')) {
    throw new HttpError(422, 'INVALID_OBJECT_KEY', 'Object key is empty, too long, or contains illegal path segments.');
  }
}

async function presignUpload(ctx) {
  const body = ctx.body ?? {};
  const assetType = body.assetType ?? 'other';
  if (!ASSET_TYPES.includes(assetType)) {
    throw new HttpError(422, 'INVALID_ASSET_TYPE', `assetType must be one of: ${ASSET_TYPES.join(', ')}.`);
  }
  const contentType = body.contentType || 'application/octet-stream';
  if (BLOCKED_CONTENT_TYPES.has(String(contentType).toLowerCase())) {
    throw new HttpError(422, 'CONTENT_TYPE_NOT_ALLOWED', `Content type ${contentType} is not allowed for asset upload.`);
  }
  let sizeBytes = null;
  if (body.sizeBytes !== undefined && body.sizeBytes !== null) {
    sizeBytes = Number(body.sizeBytes);
    if (!Number.isInteger(sizeBytes) || sizeBytes <= 0) {
      throw new HttpError(422, 'INVALID_SIZE', 'sizeBytes must be a positive integer.');
    }
    if (sizeBytes > ctx.config.s3.maxAssetBytes) {
      throw new HttpError(422, 'ASSET_TOO_LARGE',
        `sizeBytes ${sizeBytes} exceeds the configured limit of ${ctx.config.s3.maxAssetBytes} bytes.`);
    }
  }
  const tenantPrefix = `tenants/${ctx.key.tenantSlug}/`;
  let objectKey;
  if (body.key) {
    objectKey = String(body.key);
    assertSafeObjectKey(objectKey);
    if (!objectKey.startsWith(tenantPrefix)) {
      throw new HttpError(403, 'ASSET_KEY_FORBIDDEN',
        `Object key must start with your tenant prefix "${tenantPrefix}".`);
    }
  } else {
    objectKey = `${tenantPrefix}assets/${assetType}/${randomUUID()}-${sanitizeFilename(body.filename)}`;
  }

  const signed = await ctx.storage.presign({
    method: 'PUT', key: objectKey, contentType, contentLength: sizeBytes,
    expiresSeconds: body.expiresSeconds ? Number(body.expiresSeconds) : undefined,
  });

  let asset = null;
  try {
    asset = await ctx.store.recordAsset({
      tenantId: ctx.key.tenantId, accessKeyId: ctx.key.id, assetType,
      bucket: ctx.config.s3.bucket, objectKey, contentType, sizeBytes,
      status: 'presigned', metadata: { filename: body.filename ?? null },
    });
  } catch (err) {
    // The URL is still valid; say so instead of failing the whole request.
    console.error(`[atlasforge] asset record failed for ${objectKey}: ${err.message}`);
  }

  return {
    status: 200,
    body: {
      data: {
        url: signed.url, method: 'PUT', key: objectKey, bucket: ctx.config.s3.bucket,
        expiresAt: signed.expiresAt, expiresIn: signed.expiresIn,
        headers: { 'Content-Type': contentType, ...(sizeBytes ? { 'Content-Length': String(sizeBytes) } : {}) },
        assetId: asset?.id ?? null,
        status: 'presigned',
        note: 'Upload is not confirmed until the object exists in storage. Register the asset ' +
          '(POST /api/v1/assets) and run POST /api/v1/assets/:id/validate for magic-byte / reference checks.',
      },
    },
  };
}

async function presignDownload(ctx) {
  const objectKey = ctx.query.get('key') || ctx.body?.key;
  if (!objectKey) {
    throw new HttpError(422, 'MISSING_OBJECT_KEY', 'Provide the object key as ?key=... (or JSON body {"key": ...}).');
  }
  assertSafeObjectKey(String(objectKey));
  const tenantPrefix = `tenants/${ctx.key.tenantSlug}/`;
  if (!String(objectKey).startsWith(tenantPrefix)) {
    // Cross-tenant access answers "not found" so existence is not leaked.
    throw new HttpError(404, 'ASSET_NOT_FOUND', 'Asset not found.');
  }
  const registered = await ctx.store.findAssetByKey(String(objectKey), ctx.key.tenantId).catch(() => null);
  const signed = await ctx.storage.presign({
    method: 'GET', key: String(objectKey),
    expiresSeconds: ctx.query.get('expiresSeconds') ? Number(ctx.query.get('expiresSeconds')) : undefined,
  });
  return {
    status: 200,
    body: {
      data: {
        url: signed.url, method: 'GET', key: String(objectKey), bucket: ctx.config.s3.bucket,
        expiresAt: signed.expiresAt, expiresIn: signed.expiresIn,
        registered: Boolean(registered),
        assetId: registered?.id ?? null,
        assetStatus: registered?.status ?? null,
      },
    },
  };
}

async function createAccessKey(ctx) {
  const body = ctx.body ?? {};
  const scopes = body.scopes ?? [];
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new HttpError(422, 'INVALID_SCOPES', 'scopes must be a non-empty array.');
  }
  const unknown = scopes.filter((s) => !KNOWN_SCOPES.includes(s));
  if (unknown.length) {
    throw new HttpError(422, 'UNKNOWN_SCOPE', `Unknown scope(s): ${unknown.join(', ')}.`,
      { knownScopes: KNOWN_SCOPES });
  }
  const dailyQuota = body.dailyQuota === undefined ? 10000 : Number(body.dailyQuota);
  if (!Number.isInteger(dailyQuota) || dailyQuota < 0) {
    throw new HttpError(422, 'INVALID_QUOTA', 'dailyQuota must be a non-negative integer (0 = unlimited).');
  }
  const expiresInDays = body.expiresInDays === undefined ? 90 : Number(body.expiresInDays);
  if (!Number.isFinite(expiresInDays) || expiresInDays <= 0 || expiresInDays > 3650) {
    throw new HttpError(422, 'INVALID_EXPIRY', 'expiresInDays must be between 1 and 3650.');
  }
  const plaintext = generateKey();
  const created = await ctx.store.createAccessKey({
    tenantSlug: body.tenantSlug || ctx.key.tenantSlug,
    name: body.name || 'unnamed',
    keyHash: hashKey(plaintext),
    prefix: keyPrefix(plaintext),
    scopes, dailyQuota,
    expiresAt: new Date(Date.now() + expiresInDays * 86400_000).toISOString(),
  });
  return {
    status: 201,
    body: {
      data: {
        id: created.id, tenantSlug: created.tenantSlug, name: created.name,
        scopes: created.scopes, dailyQuota: created.dailyQuota, expiresAt: created.expiresAt,
        accessKey: plaintext,
        note: 'This plaintext key is shown once. Only its sha256 hash is stored.',
      },
    },
  };
}

async function listAccessKeys(ctx) {
  const tenantSlug = ctx.query.get('tenantSlug') || undefined;
  return { status: 200, body: { data: await ctx.store.listAccessKeys(tenantSlug) } };
}

async function revokeAccessKey(ctx) {
  const revoked = await ctx.store.revokeAccessKey(ctx.params.id, ctx.query.get('tenantSlug') || undefined);
  if (!revoked) throw new HttpError(404, 'ACCESS_KEY_NOT_FOUND', 'Access key not found.');
  return { status: 200, body: { data: revoked } };
}

async function listAuditLogs(ctx) {
  const limit = Number(ctx.query.get('limit') || 50);
  return { status: 200, body: { data: await ctx.store.listAuditLogs(Number.isFinite(limit) ? limit : 50) } };
}

async function readJsonBody(req, limitBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limitBytes) {
      throw new HttpError(413, 'BODY_TOO_LARGE', `Request body exceeds ${limitBytes} bytes.`);
    }
    chunks.push(chunk);
  }
  if (!total) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'INVALID_JSON', 'Request body is not valid JSON.');
  }
}

function secondsToUtcMidnight(now = new Date()) {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((midnight - now.getTime()) / 1000));
}

/** One-time startup work: store init/migrations, bootstrap admin key
 *  (plaintext only from env, hashed before storage), bucket ensure. */
export async function bootstrap({ config, store, storage }) {
  await store.init({ autoMigrate: config.autoMigrate });
  if (config.bootstrapKey) {
    await store.upsertBootstrapKey({
      keyHash: hashKey(config.bootstrapKey),
      prefix: keyPrefix(config.bootstrapKey),
      tenantSlug: config.bootstrapTenant,
      scopes: config.bootstrapScopes ?? [...KNOWN_SCOPES],
      dailyQuota: config.bootstrapDailyQuota,
    });
    console.log(`[atlasforge] Bootstrap admin key registered for tenant "${config.bootstrapTenant}" (hash only).`);
  } else {
    console.warn('[atlasforge] ATLASFORGE_BOOTSTRAP_KEY is not set: no admin key exists, all /api requests will be rejected until one is configured.');
  }
  await storage.ensureBucket();
}

export function createApp({ config, store, storage }) {
  // Per-key minute limiter. In-process only: with multiple API replicas the
  // effective limit multiplies — the daily quota in the store is the hard
  // limit. Phase 0 is single-machine Compose, so this is acceptable and noted.
  const minuteWindows = new Map();

  function checkMinuteLimit(keyId) {
    const limit = config.perMinuteLimit;
    if (!limit || limit <= 0) return { allowed: true };
    const now = Date.now();
    const windowStart = Math.floor(now / 60000) * 60000;
    const entry = minuteWindows.get(keyId);
    if (!entry || entry.windowStart !== windowStart) {
      minuteWindows.set(keyId, { windowStart, count: 1 });
      return { allowed: true };
    }
    entry.count += 1;
    if (entry.count > limit) {
      return { allowed: false, retryAfter: Math.max(1, Math.ceil((windowStart + 60000 - now) / 1000)) };
    }
    return { allowed: true };
  }

  async function healthBody() {
    const [database, objectStorage] = await Promise.all([
      store.ping().catch((err) => ({ status: 'error', detail: err.message })),
      storage.ping().catch((err) => ({ status: 'error', detail: err.message })),
    ]);
    const ok = database.status === 'ok' && objectStorage.status === 'ok';
    return {
      status: ok ? 'ok' : 'degraded',
      mode: store.mode,
      version: config.version,
      crs: 'EPSG:4326',
      time: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      bootstrapKeyConfigured: Boolean(config.bootstrapKey),
      checks: { database, objectStorage },
      ...(ok ? {} : {
        note: 'Degraded means a dependency is missing or unreachable; the API process itself is up. ' +
          'In dev-memory mode auth/quota/audit work but nothing persists across restarts.',
      }),
    };
  }

  return async function handler(req, res) {
    const started = Date.now();
    const requestId = req.headers['x-request-id'] || randomUUID();
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    const corsOrigin = config.corsOrigins.includes('*')
      ? '*'
      : (config.corsOrigins.includes(req.headers.origin) ? req.headers.origin : config.corsOrigins[0]);
    const baseHeaders = {
      'Access-Control-Allow-Origin': corsOrigin,
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Request-Id',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'X-Content-Type-Options': 'nosniff',
      'X-AtlasForge-Version': config.version,
      'X-Request-Id': requestId,
    };

    const send = (status, body, extraHeaders = {}) => {
      const payload = JSON.stringify(body);
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...baseHeaders, ...extraHeaders });
      res.end(payload);
      return status;
    };
    const sendError = (err) => send(
      err.status ?? 500,
      {
        code: err.code ?? 'INTERNAL_ERROR',
        message: err.status ? err.message : 'Internal server error.',
        requestId,
        ...(err.details ? { details: err.details } : {}),
      },
      err.headers ?? {},
    );

    if (req.method === 'OPTIONS') {
      res.writeHead(204, baseHeaders);
      res.end();
      return;
    }

    // Public, unauthenticated surface.
    if (pathname === '/health/live' && req.method === 'GET') {
      send(200, { status: 'ok', version: config.version });
      return;
    }
    if ((pathname === '/health' || pathname === '/health/ready') && req.method === 'GET') {
      const body = await healthBody();
      // /health always answers 200 with an explicit status field so dashboards
      // can read the degradation detail; /health/ready is the strict probe.
      send(pathname === '/health/ready' && body.status !== 'ok' ? 503 : 200, body);
      return;
    }
    if (pathname === '/' && req.method === 'GET') {
      send(200, {
        service: 'atlasforge-api', version: config.version, phase: 2, crs: 'EPSG:4326',
        health: '/health',
        endpoints: ROUTES.map((r) => `${r.method} ${r.pattern} (scope: ${r.scope})`),
        note: 'All /api endpoints require a Bearer access_key; unmapped endpoints are denied by default.',
      });
      return;
    }
    if (!pathname.startsWith('/api/')) {
      sendError(new HttpError(404, 'NOT_FOUND', 'Not found.'));
      return;
    }

    // ---- Authenticated /api pipeline: auth -> mapped? -> scope -> limits -> handler.
    // Every outcome (including rejections) is audited; plaintext keys and
    // request bodies are never written to the audit log.
    let key = null;
    let requiredScope = null;
    let statusCode = 500;
    try {
      const plaintext = parseBearer(req.headers.authorization);
      if (!plaintext) {
        throw new HttpError(401, 'MISSING_ACCESS_KEY', 'Provide an access key as "Authorization: Bearer <key>".');
      }
      key = await store.findKeyByHash(hashKey(plaintext));
      const usable = isKeyUsable(key);
      if (!usable.ok) throw new HttpError(401, usable.code, usable.message);

      const matched = matchRoute(req.method, pathname);
      if (!matched) {
        throw new HttpError(403, 'ENDPOINT_NOT_MAPPED',
          `${req.method} ${pathname} is not a mapped endpoint; access is denied by default.`);
      }
      requiredScope = matched.route.scope;
      if (!hasScope(key.scopes, requiredScope)) {
        throw new HttpError(403, 'INSUFFICIENT_SCOPE',
          `This endpoint requires scope "${requiredScope}".`,
          { requiredScope, grantedScopes: key.scopes });
      }

      const minute = checkMinuteLimit(key.id);
      if (!minute.allowed) {
        throw new HttpError(429, 'RATE_LIMITED', 'Per-minute rate limit exceeded.',
          { retryAfterSeconds: minute.retryAfter }, { 'Retry-After': String(minute.retryAfter) });
      }

      const quota = await store.consumeQuota(key.id, key.dailyQuota);
      const quotaHeaders = quota.limit > 0
        ? {
            'X-RateLimit-Limit': String(quota.limit),
            'X-RateLimit-Remaining': String(Math.max(0, quota.limit - quota.used)),
          }
        : {};
      if (!quota.allowed) {
        const retryAfter = secondsToUtcMidnight();
        throw new HttpError(429, 'QUOTA_EXCEEDED',
          `Daily quota of ${quota.limit} requests for this access key is exhausted (UTC day).`,
          { limit: quota.limit, used: quota.used, retryAfterSeconds: retryAfter },
          { 'Retry-After': String(retryAfter), ...quotaHeaders });
      }

      const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)
        ? await readJsonBody(req, config.bodyLimitBytes)
        : null;

      const result = await matched.route.handler({
        config, store, storage, key,
        params: matched.params, query: url.searchParams, body, requestId,
        req, res, baseHeaders: { ...baseHeaders, ...quotaHeaders },
      });
      statusCode = result.streamed
        ? (result.status ?? 200)
        : send(result.status ?? 200, result.body, { ...quotaHeaders, ...(result.headers ?? {}) });
    } catch (err) {
      if (err instanceof HttpError) {
        statusCode = sendError(err);
      } else if (err && err.code && err.status) {
        statusCode = sendError(new HttpError(err.status, err.code, err.message));
      } else {
        console.error(`[atlasforge] ${requestId} ${req.method} ${pathname} failed:`, err);
        statusCode = sendError(err);
      }
    } finally {
      store.audit({
        tenantId: key?.tenantId ?? null,
        accessKeyId: key?.id ?? null,
        requestId,
        method: req.method,
        path: pathname,
        scope: requiredScope,
        statusCode,
        durationMs: Date.now() - started,
        ip: req.socket?.remoteAddress ?? null,
        userAgent: String(req.headers['user-agent'] || '').slice(0, 256) || null,
        createdAt: new Date().toISOString(),
      }).catch((err) => console.error(`[atlasforge] audit write failed: ${err.message}`));
    }
  };
}
