import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError } from './errors.mjs';
import { aggregateFeatures, finalizeClusterSummaries, geometryBbox } from './geo.mjs';
import { installPhase2Memory, installPhase2Pg } from './store-phase2.mjs';
import { installPersistMemory, installPersistPg } from './store-persist.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = path.resolve(here, '..', 'migrations');

function todayUtc(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

const nowIso = () => new Date().toISOString();
const clone = (v) => (v === undefined ? undefined : structuredClone(v));

/** Feature row -> GeoJSON Feature. The optimistic-lock version is exposed
 *  as properties._version (server-managed; client values are stripped). */
export function featureToGeoJson(row) {
  return {
    type: 'Feature',
    id: row.id,
    geometry: clone(row.geometry),
    properties: { ...clone(row.properties ?? {}), _version: row.version },
  };
}

function snapshotContentOf(featureRows) {
  return { type: 'FeatureCollection', features: featureRows.map(featureToGeoJson) };
}

function snapshotHash(content) {
  return createHash('sha256').update(JSON.stringify(content), 'utf8').digest('hex');
}

/** Precomputed publish-time aggregate: 1000 m grid over feature centroids. */
function publishAggregate(featureRows) {
  const { clusters, noiseCount } = aggregateFeatures(featureRows, { method: 'grid', cellSizeMeters: 1000 });
  return {
    method: 'grid',
    cellSizeMeters: 1000,
    totalFeatures: featureRows.length,
    clusters,
    noiseCount,
    note: 'Precomputed at publish time: backend grid aggregation over feature centroids ' +
      '(Web-Mercator metres). Frontend supercluster is display-only and is not the statistical source.',
  };
}

function publicAsset(row) {
  if (!row) return null;
  return {
    id: row.id,
    assetType: row.assetType,
    name: row.name ?? null,
    objectKey: row.objectKey,
    bucket: row.bucket,
    contentType: row.contentType ?? null,
    sizeBytes: row.sizeBytes === null || row.sizeBytes === undefined ? null : Number(row.sizeBytes),
    sha256: row.sha256 ?? null,
    status: row.status,
    metadata: clone(row.metadata ?? {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt ?? row.createdAt,
  };
}

/**
 * In-memory store used only when DATABASE_URL is absent. It implements the
 * exact same interface as PgStore so auth/quota/audit logic is identical;
 * /health labels this mode "dev-memory" and reports degraded, because data
 * does not survive a restart and must never be mistaken for production.
 */
export class MemoryStore {
  mode = 'dev-memory';
  tenants = new Map(); // slug -> tenant
  keysByHash = new Map();
  usage = new Map(); // `${keyId}:${day}` -> count
  auditLogs = [];
  basemapPackages = [];
  assets = new Map(); // objectKey -> asset
  assetsById = new Map(); // id -> asset (same row objects as `assets`)
  layers = new Map(); // id -> layer row (with tenantId)
  features = new Map(); // id -> feature row (with tenantId, layerId)
  snapshots = new Map(); // id -> snapshot row (immutable once created)
  featureHistory = [];
  scenes = new Map(); // `${tenantId}:${id}` -> scene row
  iconGroups = new Map(); // id -> group row (with tenantId)
  iconGroupItems = new Map(); // groupId -> Set<assetId>
  // Phase 2 (methods in store-phase2.mjs, same semantics as PgStore).
  roadNetworks = new Map(); // `${tenantId}:${id}` -> network row (nodes+edges)
  geofences = new Map(); // `${tenantId}:${id}` -> geofence row
  geofenceStates = new Map(); // `${tenantId}:${trackId}:${geofenceId}` -> state
  tracks = new Map(); // `${tenantId}:${id}` -> track row
  trackPoints = []; // real reported samples, insertion order
  events = []; // geofence enter/exit/uncertain, insertion order
  eventSeq = 0;
  resourceCategories = new Map(); // `${tenantId}:${id}` -> category row
  resources = new Map(); // `${tenantId}:${id}` -> resource row
  // Persist + retention (methods in store-persist.mjs, migration 004).
  offlineJobs = new Map(); // id -> job record (with tenantId)
  textureStates = new Map(); // `${tenantId}:${packageId}` -> enabled
  retentionPolicies = new Map(); // `${tenantId}:${layerId}` -> policy
  retentionAudits = []; // dry-run/execute audit rows, insertion order

  async init() {}

  async ping() {
    return { status: 'not_configured', detail: 'DATABASE_URL is not set; using in-memory dev store (data lost on restart).' };
  }

  #tenant(slug) {
    if (!this.tenants.has(slug)) {
      this.tenants.set(slug, { id: randomUUID(), slug, name: slug, enabled: true });
    }
    return this.tenants.get(slug);
  }

  async upsertBootstrapKey({ keyHash, prefix, tenantSlug, scopes, dailyQuota }) {
    const tenant = this.#tenant(tenantSlug);
    const existing = this.keysByHash.get(keyHash);
    const key = {
      id: existing?.id ?? randomUUID(),
      tenantId: tenant.id,
      tenantSlug,
      tenantEnabled: tenant.enabled,
      name: 'bootstrap-admin',
      keyHash,
      keyPrefix: prefix,
      scopes,
      dailyQuota,
      enabled: true,
      expiresAt: null,
      revokedAt: null,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    this.keysByHash.set(keyHash, key);
    return key;
  }

  async findKeyByHash(keyHash) {
    return this.keysByHash.get(keyHash) ?? null;
  }

  async createAccessKey({ tenantSlug, name, keyHash, prefix, scopes, dailyQuota, expiresAt }) {
    const tenant = this.#tenant(tenantSlug);
    const key = {
      id: randomUUID(), tenantId: tenant.id, tenantSlug, tenantEnabled: tenant.enabled,
      name, keyHash, keyPrefix: prefix, scopes, dailyQuota,
      enabled: true, expiresAt: expiresAt ?? null, revokedAt: null,
      createdAt: new Date().toISOString(),
    };
    this.keysByHash.set(keyHash, key);
    return key;
  }

  async listAccessKeys(tenantSlug) {
    return [...this.keysByHash.values()]
      .filter((k) => !tenantSlug || k.tenantSlug === tenantSlug)
      .map(publicKey);
  }

  async revokeAccessKey(id, tenantSlug) {
    for (const key of this.keysByHash.values()) {
      if (key.id === id && (!tenantSlug || key.tenantSlug === tenantSlug)) {
        key.enabled = false;
        key.revokedAt = new Date().toISOString();
        return publicKey(key);
      }
    }
    return null;
  }

  async consumeQuota(keyId, dailyQuota, now = new Date()) {
    const limit = dailyQuota ?? 0;
    const bucket = `${keyId}:${todayUtc(now)}`;
    const used = this.usage.get(bucket) ?? 0;
    if (limit > 0 && used >= limit) return { allowed: false, used, limit };
    this.usage.set(bucket, used + 1);
    return { allowed: true, used: used + 1, limit };
  }

  async audit(entry) {
    this.auditLogs.push({ id: this.auditLogs.length + 1, ...entry });
  }

  async listAuditLogs(limit = 50) {
    return this.auditLogs.slice(-limit).reverse();
  }

  async listBasemapPackages() {
    return this.basemapPackages.filter((p) => p.enabled !== false);
  }

  async recordAsset(asset) {
    const existing = this.assets.get(asset.objectKey);
    const row = {
      id: existing?.id ?? randomUUID(),
      name: existing?.name ?? null,
      sha256: existing?.sha256 ?? null,
      createdAt: existing?.createdAt ?? nowIso(),
      ...asset,
      metadata: { ...(existing?.metadata ?? {}), ...(asset.metadata ?? {}) },
      updatedAt: nowIso(),
    };
    this.assets.set(asset.objectKey, row);
    this.assetsById.set(row.id, row);
    return row;
  }

  async findAssetByKey(objectKey) {
    return this.assets.get(objectKey) ?? null;
  }

  // ---- Phase 1: layers / features / snapshots / aggregate / assets /
  // ---- icon groups / scenes. Every method is tenant-scoped; a row owned
  // ---- by another tenant is indistinguishable from a missing row (null).

  #publicLayer(row) {
    let featureCount = 0;
    for (const f of this.features.values()) if (f.layerId === row.id) featureCount += 1;
    return {
      id: row.id, name: row.name, description: row.description,
      geometryType: row.geometryType, schema: clone(row.schema), style: clone(row.style),
      status: row.status, version: row.version, featureCount,
      currentSnapshotVersion: row.currentSnapshotVersion,
      createdAt: row.createdAt, updatedAt: row.updatedAt,
    };
  }

  #layerRow(tenantId, layerId) {
    const row = this.layers.get(layerId);
    return row && row.tenantId === tenantId ? row : null;
  }

  #layerFeatures(layerId) {
    return [...this.features.values()]
      .filter((f) => f.layerId === layerId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  #publicFeature(row) {
    return {
      id: row.id, geometry: clone(row.geometry), properties: clone(row.properties),
      version: row.version, createdAt: row.createdAt, updatedAt: row.updatedAt,
    };
  }

  #history(row, action) {
    this.featureHistory.push({
      tenantId: row.tenantId, layerId: row.layerId, featureId: row.id,
      action, version: row.version,
      geometry: clone(row.geometry), properties: clone(row.properties),
      createdAt: nowIso(),
    });
  }

  async createLayer({ tenantId, name, description, geometryType, schema, style }) {
    const row = {
      id: randomUUID(), tenantId, name, description: description ?? '',
      geometryType: geometryType ?? 'mixed', schema: clone(schema ?? {}),
      style: clone(style ?? {}), status: 'draft', version: 1,
      currentSnapshotVersion: null, createdAt: nowIso(), updatedAt: nowIso(),
    };
    this.layers.set(row.id, row);
    return this.#publicLayer(row);
  }

  async listLayers(tenantId) {
    return [...this.layers.values()]
      .filter((l) => l.tenantId === tenantId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((l) => this.#publicLayer(l));
  }

  async getLayer(tenantId, layerId) {
    const row = this.#layerRow(tenantId, layerId);
    return row ? this.#publicLayer(row) : null;
  }

  async updateLayer(tenantId, layerId, patch, expectedVersion) {
    const row = this.#layerRow(tenantId, layerId);
    if (!row) return null;
    if (expectedVersion !== undefined && expectedVersion !== row.version) {
      return { conflict: true, currentVersion: row.version };
    }
    for (const field of ['name', 'description', 'schema', 'style']) {
      if (patch[field] !== undefined) row[field] = clone(patch[field]);
    }
    row.version += 1;
    row.updatedAt = nowIso();
    return { layer: this.#publicLayer(row) };
  }

  async deleteLayer(tenantId, layerId) {
    const row = this.#layerRow(tenantId, layerId);
    if (!row) return false;
    this.layers.delete(layerId);
    for (const [id, f] of this.features) if (f.layerId === layerId) this.features.delete(id);
    for (const [id, s] of this.snapshots) if (s.layerId === layerId) this.snapshots.delete(id);
    this.featureHistory = this.featureHistory.filter((h) => h.layerId !== layerId);
    // Retention policy cascades with the layer (FK in PG); retention
    // audits intentionally survive layer deletion in both stores.
    for (const key of this.retentionPolicies.keys()) {
      if (key.endsWith(`:${layerId}`)) this.retentionPolicies.delete(key);
    }
    return true;
  }

  async listFeatures(tenantId, layerId, { bbox, limit, offset }) {
    if (!this.#layerRow(tenantId, layerId)) return null;
    let rows = this.#layerFeatures(layerId);
    if (bbox) {
      // Dev-mode approximation: geometry-bbox intersection (production uses
      // exact ST_Intersects). Superset of the exact result, never a subset.
      rows = rows.filter((f) => {
        const b = geometryBbox(f.geometry);
        return b && b[0] <= bbox[2] && b[2] >= bbox[0] && b[1] <= bbox[3] && b[3] >= bbox[1];
      });
    }
    const total = rows.length;
    return { features: rows.slice(offset, offset + limit).map((f) => this.#publicFeature(f)), total };
  }

  async createFeatures(tenantId, layerId, features) {
    if (!this.#layerRow(tenantId, layerId)) return null;
    const created = features.map((f) => {
      const row = {
        id: randomUUID(), tenantId, layerId,
        geometry: clone(f.geometry), properties: clone(f.properties ?? {}),
        version: 1, createdAt: nowIso(), updatedAt: nowIso(),
      };
      this.features.set(row.id, row);
      this.#history(row, 'create');
      return this.#publicFeature(row);
    });
    return created;
  }

  async getFeature(tenantId, layerId, featureId) {
    if (!this.#layerRow(tenantId, layerId)) return null;
    const row = this.features.get(featureId);
    if (!row || row.layerId !== layerId || row.tenantId !== tenantId) return null;
    return this.#publicFeature(row);
  }

  async updateFeature(tenantId, layerId, featureId, { geometry, properties }, expectedVersion) {
    if (!this.#layerRow(tenantId, layerId)) return null;
    const row = this.features.get(featureId);
    if (!row || row.layerId !== layerId || row.tenantId !== tenantId) return null;
    if (expectedVersion !== undefined && expectedVersion !== row.version) {
      return { conflict: true, currentVersion: row.version };
    }
    if (geometry !== undefined) row.geometry = clone(geometry);
    if (properties !== undefined) row.properties = { ...row.properties, ...clone(properties) };
    row.version += 1;
    row.updatedAt = nowIso();
    this.#history(row, 'update');
    return { feature: this.#publicFeature(row) };
  }

  async deleteFeature(tenantId, layerId, featureId, expectedVersion) {
    if (!this.#layerRow(tenantId, layerId)) return null;
    const row = this.features.get(featureId);
    if (!row || row.layerId !== layerId || row.tenantId !== tenantId) return null;
    if (expectedVersion !== undefined && expectedVersion !== row.version) {
      return { conflict: true, currentVersion: row.version };
    }
    this.features.delete(featureId);
    this.#history(row, 'delete');
    return { deleted: true };
  }

  #snapshotMeta(row) {
    return {
      id: row.id, layerId: row.layerId, version: row.version, hash: row.hash,
      featureCount: row.featureCount, note: row.note, createdAt: row.createdAt,
    };
  }

  async publishSnapshot(tenantId, layerId, { note }) {
    const layer = this.#layerRow(tenantId, layerId);
    if (!layer) return null;
    const rows = this.#layerFeatures(layerId);
    const content = snapshotContentOf(rows);
    const version = Math.max(0, ...[...this.snapshots.values()]
      .filter((s) => s.layerId === layerId).map((s) => s.version)) + 1;
    const row = {
      id: randomUUID(), tenantId, layerId, version,
      hash: snapshotHash(content), featureCount: rows.length,
      note: note ?? null, schema: clone(layer.schema), style: clone(layer.style),
      geometryType: layer.geometryType,
      content, aggregate: publishAggregate(rows), createdAt: nowIso(),
    };
    this.snapshots.set(row.id, row);
    layer.currentSnapshotVersion = version;
    layer.updatedAt = nowIso();
    return this.#snapshotMeta(row);
  }

  async listSnapshots(tenantId, layerId) {
    if (!this.#layerRow(tenantId, layerId)) return null;
    return [...this.snapshots.values()]
      .filter((s) => s.layerId === layerId && s.tenantId === tenantId)
      .sort((a, b) => a.version - b.version)
      .map((s) => this.#snapshotMeta(s));
  }

  async getSnapshot(tenantId, snapshotId) {
    const row = this.snapshots.get(snapshotId);
    if (!row || row.tenantId !== tenantId) return null;
    return {
      ...this.#snapshotMeta(row),
      geometryType: row.geometryType,
      schema: clone(row.schema), style: clone(row.style),
      content: clone(row.content), aggregate: clone(row.aggregate),
    };
  }

  async rollbackSnapshot(tenantId, layerId, version) {
    const layer = this.#layerRow(tenantId, layerId);
    if (!layer) return null;
    const exists = [...this.snapshots.values()]
      .some((s) => s.layerId === layerId && s.tenantId === tenantId && s.version === version);
    if (!exists) return { snapshotNotFound: true };
    layer.currentSnapshotVersion = version;
    layer.updatedAt = nowIso();
    return { layer: this.#publicLayer(layer) };
  }

  async aggregateLayer(tenantId, layerId, params) {
    if (!this.#layerRow(tenantId, layerId)) return null;
    const rows = this.#layerFeatures(layerId);
    const { clusters, noiseCount } = aggregateFeatures(rows, params);
    return { totalFeatures: rows.length, clusters, noiseCount };
  }

  async listAssets(tenantId, { assetType, status, group } = {}) {
    return [...this.assetsById.values()]
      .filter((a) => a.tenantId === tenantId)
      .filter((a) => !assetType || a.assetType === assetType)
      .filter((a) => !status || a.status === status)
      .filter((a) => !group || a.metadata?.group === group)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 500)
      .map(publicAsset);
  }

  async registerAsset({ tenantId, accessKeyId, assetType, name, objectKey, bucket, contentType, metadata }) {
    const existing = this.assets.get(objectKey);
    if (existing && existing.tenantId !== tenantId) return null;
    const row = {
      id: existing?.id ?? randomUUID(), tenantId,
      accessKeyId: accessKeyId ?? existing?.accessKeyId ?? null,
      assetType, name, objectKey, bucket,
      contentType: contentType ?? existing?.contentType ?? null,
      sizeBytes: existing?.sizeBytes ?? null, sha256: existing?.sha256 ?? null,
      status: 'registered',
      metadata: { ...(existing?.metadata ?? {}), ...(metadata ?? {}) },
      createdAt: existing?.createdAt ?? nowIso(), updatedAt: nowIso(),
    };
    this.assets.set(objectKey, row);
    this.assetsById.set(row.id, row);
    return publicAsset(row);
  }

  async getAsset(tenantId, assetId) {
    const row = this.assetsById.get(assetId);
    return row && row.tenantId === tenantId ? publicAsset(row) : null;
  }

  async updateAssetValidation(tenantId, assetId, { status, sha256, sizeBytes, contentType, metadataPatch }) {
    const row = this.assetsById.get(assetId);
    if (!row || row.tenantId !== tenantId) return null;
    row.status = status;
    if (sha256 !== undefined) row.sha256 = sha256;
    if (sizeBytes !== undefined) row.sizeBytes = sizeBytes;
    if (contentType !== undefined) row.contentType = contentType;
    row.metadata = { ...(row.metadata ?? {}), ...(metadataPatch ?? {}) };
    row.updatedAt = nowIso();
    return publicAsset(row);
  }

  #publicIconGroup(row) {
    const ids = [...(this.iconGroupItems.get(row.id) ?? [])];
    return {
      id: row.id, name: row.name,
      iconAssetIds: ids,
      icons: ids.map((id) => publicAsset(this.assetsById.get(id))).filter(Boolean),
      createdAt: row.createdAt, updatedAt: row.updatedAt,
    };
  }

  async createIconGroup(tenantId, name) {
    const existing = [...this.iconGroups.values()]
      .find((g) => g.tenantId === tenantId && g.name === name);
    if (existing) return { group: this.#publicIconGroup(existing), created: false };
    const row = { id: randomUUID(), tenantId, name, createdAt: nowIso(), updatedAt: nowIso() };
    this.iconGroups.set(row.id, row);
    this.iconGroupItems.set(row.id, new Set());
    return { group: this.#publicIconGroup(row), created: true };
  }

  async listIconGroups(tenantId) {
    return [...this.iconGroups.values()]
      .filter((g) => g.tenantId === tenantId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((g) => this.#publicIconGroup(g));
  }

  async getIconGroup(tenantId, groupId) {
    const row = this.iconGroups.get(groupId);
    return row && row.tenantId === tenantId ? this.#publicIconGroup(row) : null;
  }

  async addIconToGroup(tenantId, groupId, assetId) {
    const group = this.iconGroups.get(groupId);
    if (!group || group.tenantId !== tenantId) return null;
    const asset = this.assetsById.get(assetId);
    if (!asset || asset.tenantId !== tenantId) return { assetNotFound: true };
    if (asset.assetType !== 'icon') return { notIcon: true };
    if (!this.iconGroupItems.has(groupId)) this.iconGroupItems.set(groupId, new Set());
    this.iconGroupItems.get(groupId).add(assetId);
    group.updatedAt = nowIso();
    return { group: this.#publicIconGroup(group) };
  }

  async getScene(tenantId, sceneId) {
    const row = this.scenes.get(`${tenantId}:${sceneId}`);
    if (!row) return null;
    return {
      id: row.id, version: row.version, document: clone(row.document),
      createdAt: row.createdAt, updatedAt: row.updatedAt,
    };
  }

  async putScene(tenantId, sceneId, document, expectedVersion) {
    const key = `${tenantId}:${sceneId}`;
    const existing = this.scenes.get(key);
    if (!existing) {
      if (expectedVersion !== undefined && expectedVersion !== 0) {
        return { conflict: true, currentVersion: 0 };
      }
      const row = {
        id: sceneId, tenantId, document: clone(document), version: 1,
        createdAt: nowIso(), updatedAt: nowIso(),
      };
      this.scenes.set(key, row);
      return { scene: await this.getScene(tenantId, sceneId), created: true };
    }
    if (expectedVersion !== undefined && expectedVersion !== existing.version) {
      return { conflict: true, currentVersion: existing.version };
    }
    existing.document = clone(document);
    existing.version += 1;
    existing.updatedAt = nowIso();
    return { scene: await this.getScene(tenantId, sceneId), created: false };
  }

  async close() {}
}

function publicKey(k) {
  return {
    id: k.id, tenantId: k.tenantId, tenantSlug: k.tenantSlug, name: k.name,
    keyPrefix: k.keyPrefix, scopes: k.scopes, dailyQuota: k.dailyQuota,
    enabled: k.enabled, expiresAt: k.expiresAt, revokedAt: k.revokedAt,
    createdAt: k.createdAt,
  };
}

/**
 * PostGIS-backed store. `pg` is imported lazily so unit tests and the
 * dev-memory smoke run work with zero installed dependencies; the Docker
 * image installs pg + the AWS SDK for the real path.
 */
export class PgStore {
  mode = 'postgres';

  constructor(databaseUrl) {
    this.databaseUrl = databaseUrl;
    this.pool = null;
  }

  async init({ autoMigrate = true } = {}) {
    let pg;
    try {
      pg = await import('pg');
    } catch {
      throw new Error('DATABASE_URL is set but the "pg" package is not installed. Run npm install in services/api.');
    }
    this.pool = new pg.Pool({ connectionString: this.databaseUrl, max: 10 });
    if (autoMigrate) await this.migrate();
    // Jobs queued/running in a previous process lost their worker
    // subprocess with it: mark them 'interrupted' instead of leaving
    // jobs that look alive forever (migration 004). A failure here
    // (e.g. autoMigrate off and 004 not applied yet) is logged loudly;
    // job creation itself will then fail visibly, never silently fall
    // back to memory.
    try {
      const interrupted = await this.markInterruptedJobs();
      if (interrupted > 0) {
        console.log(`[atlasforge] marked ${interrupted} offline/texture job(s) interrupted (previous process ended mid-job; not resumed).`);
      }
    } catch (err) {
      console.warn(`[atlasforge] interrupted-job sweep failed: ${err.message}. Apply migration 004_persist_retention.sql.`);
    }
  }

  async migrate() {
    const client = await this.pool.connect();
    try {
      await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
      const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
      for (const file of files) {
        const { rows } = await client.query('SELECT 1 FROM schema_migrations WHERE version = $1', [file]);
        if (rows.length) continue;
        const sql = await readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query('INSERT INTO schema_migrations(version) VALUES ($1)', [file]);
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK');
          throw new Error(`Migration ${file} failed: ${err.message}`);
        }
      }
    } finally {
      client.release();
    }
  }

  async ping() {
    try {
      const { rows } = await this.pool.query('SELECT PostGIS_Version() AS v');
      return { status: 'ok', detail: `PostGIS ${rows[0].v}` };
    } catch (err) {
      return { status: 'error', detail: `Database check failed: ${err.message}` };
    }
  }

  async #ensureTenant(client, slug) {
    const { rows } = await client.query(
      `INSERT INTO tenants(slug, name) VALUES ($1, $1)
       ON CONFLICT (slug) DO UPDATE SET slug = EXCLUDED.slug
       RETURNING id, slug, status`,
      [slug],
    );
    return rows[0];
  }

  async upsertBootstrapKey({ keyHash, prefix, tenantSlug, scopes, dailyQuota }) {
    const client = await this.pool.connect();
    try {
      const tenant = await this.#ensureTenant(client, tenantSlug);
      const { rows } = await client.query(
        `INSERT INTO access_keys(tenant_id, name, key_hash, key_prefix, scopes, daily_quota, enabled)
         VALUES ($1, 'bootstrap-admin', $2, $3, $4, $5, true)
         ON CONFLICT (key_hash) DO UPDATE
           SET scopes = EXCLUDED.scopes, daily_quota = EXCLUDED.daily_quota,
               enabled = true, revoked_at = NULL, tenant_id = EXCLUDED.tenant_id
         RETURNING *`,
        [tenant.id, keyHash, prefix, scopes, dailyQuota],
      );
      return mapKey(rows[0], tenantSlug, tenant.status);
    } finally {
      client.release();
    }
  }

  async findKeyByHash(keyHash) {
    const { rows } = await this.pool.query(
      `SELECT k.*, t.slug AS tenant_slug, t.status AS tenant_status
         FROM access_keys k JOIN tenants t ON t.id = k.tenant_id
        WHERE k.key_hash = $1`,
      [keyHash],
    );
    if (!rows.length) return null;
    // Fire-and-forget last-used stamp; never block or fail the request on it.
    this.pool.query('UPDATE access_keys SET last_used_at = now() WHERE id = $1', [rows[0].id]).catch(() => {});
    return mapKey(rows[0], rows[0].tenant_slug, rows[0].tenant_status);
  }

  async createAccessKey({ tenantSlug, name, keyHash, prefix, scopes, dailyQuota, expiresAt }) {
    const client = await this.pool.connect();
    try {
      const tenant = await this.#ensureTenant(client, tenantSlug);
      const { rows } = await client.query(
        `INSERT INTO access_keys(tenant_id, name, key_hash, key_prefix, scopes, daily_quota, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [tenant.id, name, keyHash, prefix, scopes, dailyQuota, expiresAt ?? null],
      );
      return mapKey(rows[0], tenantSlug, tenant.status);
    } finally {
      client.release();
    }
  }

  async listAccessKeys(tenantSlug) {
    const { rows } = await this.pool.query(
      `SELECT k.*, t.slug AS tenant_slug, t.status AS tenant_status
         FROM access_keys k JOIN tenants t ON t.id = k.tenant_id
        WHERE ($1::text IS NULL OR t.slug = $1)
        ORDER BY k.created_at DESC LIMIT 200`,
      [tenantSlug ?? null],
    );
    return rows.map((r) => publicKey(mapKey(r, r.tenant_slug, r.tenant_status)));
  }

  async revokeAccessKey(id, tenantSlug) {
    const { rows } = await this.pool.query(
      `UPDATE access_keys k SET enabled = false, revoked_at = now()
         FROM tenants t
        WHERE t.id = k.tenant_id AND k.id = $1 AND ($2::text IS NULL OR t.slug = $2)
        RETURNING k.*, t.slug AS tenant_slug, t.status AS tenant_status`,
      [id, tenantSlug ?? null],
    );
    return rows.length ? publicKey(mapKey(rows[0], rows[0].tenant_slug, rows[0].tenant_status)) : null;
  }

  /** Atomic daily-quota consumption: the UPDATE only fires below the limit,
   *  so concurrent requests cannot overshoot it. dailyQuota 0 = unlimited. */
  async consumeQuota(keyId, dailyQuota) {
    const limit = dailyQuota ?? 0;
    if (limit <= 0) {
      const { rows } = await this.pool.query(
        `INSERT INTO access_key_usage(access_key_id, usage_day, used_count)
         VALUES ($1, CURRENT_DATE, 1)
         ON CONFLICT (access_key_id, usage_day)
         DO UPDATE SET used_count = access_key_usage.used_count + 1
         RETURNING used_count`,
        [keyId],
      );
      return { allowed: true, used: rows[0].used_count, limit };
    }
    const { rows } = await this.pool.query(
      `INSERT INTO access_key_usage(access_key_id, usage_day, used_count)
       VALUES ($1, CURRENT_DATE, 1)
       ON CONFLICT (access_key_id, usage_day)
       DO UPDATE SET used_count = access_key_usage.used_count + 1
         WHERE access_key_usage.used_count < $2
       RETURNING used_count`,
      [keyId, limit],
    );
    if (rows.length) return { allowed: true, used: rows[0].used_count, limit };
    const cur = await this.pool.query(
      'SELECT used_count FROM access_key_usage WHERE access_key_id = $1 AND usage_day = CURRENT_DATE',
      [keyId],
    );
    return { allowed: false, used: cur.rows[0]?.used_count ?? limit, limit };
  }

  async audit(entry) {
    await this.pool.query(
      `INSERT INTO audit_logs(tenant_id, access_key_id, request_id, method, path, scope,
                              status_code, duration_ms, ip, user_agent)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        entry.tenantId ?? null, entry.accessKeyId ?? null, entry.requestId,
        entry.method, entry.path, entry.scope ?? null, entry.statusCode,
        entry.durationMs, entry.ip ?? null, entry.userAgent ?? null,
      ],
    );
  }

  async listAuditLogs(limit = 50) {
    const { rows } = await this.pool.query(
      `SELECT id, tenant_id AS "tenantId", access_key_id AS "accessKeyId",
              request_id AS "requestId", method, path, scope,
              status_code AS "statusCode", duration_ms AS "durationMs",
              created_at AS "createdAt"
         FROM audit_logs ORDER BY created_at DESC, id DESC LIMIT $1`,
      [Math.min(Math.max(limit, 1), 500)],
    );
    return rows;
  }

  async listBasemapPackages() {
    const { rows } = await this.pool.query(
      `SELECT slug AS id, name, version, crs, format, object_key AS "objectKey",
              tile_url_template AS "tileUrlTemplate", style_url AS "styleUrl",
              bounds, minzoom, maxzoom, size_bytes AS "sizeBytes", sha256, attribution
         FROM basemap_packages WHERE enabled = true ORDER BY name, version`,
    );
    return rows;
  }

  /**
   * Run fn(client) in a transaction with atlasforge.tenant_id set
   * (SET LOCAL via set_config). This is what makes the RLS policies in
   * migration 002 enforce isolation when the API connects as a non-owner
   * role; as table owner the policies are bypassed (no FORCE, see the
   * migration header) and the explicit tenant_id filters below remain
   * the primary gate either way.
   */
  async #tx(tenantId, fn) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (tenantId) {
        await client.query("SELECT set_config('atlasforge.tenant_id', $1, true)", [tenantId]);
      }
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** Tenant-scoped transaction for store-phase2.mjs (see #tx). */
  async withTenantTx(tenantId, fn) {
    return this.#tx(tenantId, fn);
  }

  async recordAsset(asset) {
    return this.#tx(asset.tenantId, async (client) => {
      const { rows } = await client.query(
        `INSERT INTO assets(tenant_id, access_key_id, asset_type, bucket, object_key,
                            content_type, size_bytes, status, metadata)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (object_key) DO UPDATE
           SET content_type = EXCLUDED.content_type, size_bytes = EXCLUDED.size_bytes,
               status = EXCLUDED.status,
               metadata = assets.metadata || EXCLUDED.metadata, updated_at = now()
           WHERE assets.tenant_id = EXCLUDED.tenant_id
         RETURNING id, object_key AS "objectKey", status, created_at AS "createdAt"`,
        [
          asset.tenantId, asset.accessKeyId ?? null, asset.assetType, asset.bucket,
          asset.objectKey, asset.contentType ?? null, asset.sizeBytes ?? null,
          asset.status, JSON.stringify(asset.metadata ?? {}),
        ],
      );
      return rows[0] ?? null;
    });
  }

  async findAssetByKey(objectKey, tenantId = null) {
    const run = async (client) => {
      const { rows } = await client.query(
        `SELECT id, tenant_id AS "tenantId", asset_type AS "assetType", name, bucket,
                object_key AS "objectKey", content_type AS "contentType",
                size_bytes AS "sizeBytes", sha256, status, metadata,
                created_at AS "createdAt", updated_at AS "updatedAt"
           FROM assets WHERE object_key = $1 AND ($2::uuid IS NULL OR tenant_id = $2)`,
        [objectKey, tenantId],
      );
      return rows[0] ?? null;
    };
    return tenantId ? this.#tx(tenantId, run) : run(this.pool);
  }

  // ---- Phase 1 (same interface/semantics as MemoryStore) ----

  async createLayer({ tenantId, name, description, geometryType, schema, style }) {
    return this.#tx(tenantId, async (client) => {
      const { rows } = await client.query(
        `INSERT INTO layers(tenant_id, name, description, geometry_type, schema, style)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [tenantId, name, description ?? '', geometryType ?? 'mixed',
          JSON.stringify(schema ?? {}), JSON.stringify(style ?? {})],
      );
      return mapLayer(rows[0], 0);
    });
  }

  async listLayers(tenantId) {
    return this.#tx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT l.*, (SELECT count(*) FROM features f WHERE f.layer_id = l.id) AS feature_count
           FROM layers l WHERE l.tenant_id = $1 ORDER BY l.created_at, l.id`,
        [tenantId],
      );
      return rows.map((r) => mapLayer(r, r.feature_count));
    });
  }

  async getLayer(tenantId, layerId) {
    if (!isUuid(layerId)) return null;
    return this.#tx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT l.*, (SELECT count(*) FROM features f WHERE f.layer_id = l.id) AS feature_count
           FROM layers l WHERE l.tenant_id = $1 AND l.id = $2`,
        [tenantId, layerId],
      );
      return rows.length ? mapLayer(rows[0], rows[0].feature_count) : null;
    });
  }

  async updateLayer(tenantId, layerId, patch, expectedVersion) {
    if (!isUuid(layerId)) return null;
    return this.#tx(tenantId, async (client) => {
      const { rows } = await client.query(
        'SELECT * FROM layers WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [tenantId, layerId],
      );
      if (!rows.length) return null;
      const current = rows[0];
      if (expectedVersion !== undefined && expectedVersion !== current.version) {
        return { conflict: true, currentVersion: current.version };
      }
      const { rows: updated } = await client.query(
        `UPDATE layers SET
           name = COALESCE($3, name),
           description = COALESCE($4, description),
           schema = COALESCE($5::jsonb, schema),
           style = COALESCE($6::jsonb, style),
           version = version + 1, updated_at = now()
         WHERE tenant_id = $1 AND id = $2 RETURNING *`,
        [tenantId, layerId,
          patch.name ?? null, patch.description ?? null,
          patch.schema !== undefined ? JSON.stringify(patch.schema) : null,
          patch.style !== undefined ? JSON.stringify(patch.style) : null],
      );
      const { rows: counted } = await client.query(
        'SELECT count(*) AS n FROM features WHERE layer_id = $1', [layerId],
      );
      return { layer: mapLayer(updated[0], counted[0].n) };
    });
  }

  async deleteLayer(tenantId, layerId) {
    if (!isUuid(layerId)) return false;
    return this.#tx(tenantId, async (client) => {
      const { rows } = await client.query(
        'DELETE FROM layers WHERE tenant_id = $1 AND id = $2 RETURNING id',
        [tenantId, layerId],
      );
      return rows.length > 0;
    });
  }

  async listFeatures(tenantId, layerId, { bbox, limit, offset }) {
    if (!isUuid(layerId)) return null;
    return this.#tx(tenantId, async (client) => {
      const layer = await client.query(
        'SELECT id FROM layers WHERE tenant_id = $1 AND id = $2', [tenantId, layerId],
      );
      if (!layer.rows.length) return null;
      const params = [tenantId, layerId];
      let bboxClause = '';
      if (bbox) {
        params.push(bbox[0], bbox[1], bbox[2], bbox[3]);
        bboxClause = `AND ST_Intersects(geometry,
          ST_MakeEnvelope($3, $4, $5, $6, 4326))`;
      }
      const { rows: counted } = await client.query(
        `SELECT count(*) AS n FROM features
          WHERE tenant_id = $1 AND layer_id = $2 ${bboxClause}`,
        params,
      );
      const { rows } = await client.query(
        `SELECT id, ST_AsGeoJSON(geometry)::jsonb AS geometry, properties, version,
                created_at AS "createdAt", updated_at AS "updatedAt"
           FROM features
          WHERE tenant_id = $1 AND layer_id = $2 ${bboxClause}
          ORDER BY created_at, id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset],
      );
      return { features: rows, total: Number(counted[0].n) };
    });
  }

  async createFeatures(tenantId, layerId, features) {
    if (!isUuid(layerId)) return null;
    return this.#tx(tenantId, async (client) => {
      const layer = await client.query(
        'SELECT id FROM layers WHERE tenant_id = $1 AND id = $2', [tenantId, layerId],
      );
      if (!layer.rows.length) return null;
      const ids = features.map(() => randomUUID());
      const geometries = features.map((f) => JSON.stringify(f.geometry));
      const properties = features.map((f) => JSON.stringify(f.properties ?? {}));
      // PostGIS validity gate (ST_IsValid) on top of the JS structural
      // checks: catches e.g. self-intersecting rings the JS check capped.
      try {
        const { rows: checked } = await client.query(
          `SELECT ord, ST_IsValid(ST_GeomFromGeoJSON(g)) AS valid
             FROM unnest($1::text[]) WITH ORDINALITY AS t(g, ord)`,
          [geometries],
        );
        const invalid = checked.find((r) => !r.valid);
        if (invalid) {
          throw new HttpError(422, 'INVALID_GEOMETRY',
            `Feature at index ${Number(invalid.ord) - 1} is not a valid geometry (ST_IsValid failed).`,
            { index: Number(invalid.ord) - 1 });
        }
      } catch (err) {
        if (err instanceof HttpError) throw err;
        // A parse failure somewhere in the batch: re-check one by one to
        // name the offending index instead of failing opaquely.
        for (let i = 0; i < geometries.length; i += 1) {
          try {
            const { rows } = await client.query(
              'SELECT ST_IsValid(ST_GeomFromGeoJSON($1)) AS valid', [geometries[i]],
            );
            if (!rows[0].valid) {
              throw new HttpError(422, 'INVALID_GEOMETRY',
                `Feature at index ${i} is not a valid geometry (ST_IsValid failed).`, { index: i });
            }
          } catch (inner) {
            if (inner instanceof HttpError) throw inner;
            throw new HttpError(422, 'INVALID_GEOMETRY',
              `Feature at index ${i} could not be parsed as GeoJSON geometry: ${inner.message}`,
              { index: i });
          }
        }
        throw err;
      }
      const { rows } = await client.query(
        `INSERT INTO features(id, tenant_id, layer_id, geometry, properties)
         SELECT t.id, $1, $2, ST_GeomFromGeoJSON(t.g), t.p::jsonb
           FROM unnest($3::uuid[], $4::text[], $5::text[]) AS t(id, g, p)
         RETURNING id, ST_AsGeoJSON(geometry)::jsonb AS geometry, properties, version,
                   created_at AS "createdAt", updated_at AS "updatedAt"`,
        [tenantId, layerId, ids, geometries, properties],
      );
      await client.query(
        `INSERT INTO feature_history(tenant_id, layer_id, feature_id, action, version, geometry, properties)
         SELECT tenant_id, layer_id, id, 'create', version, geometry, properties
           FROM features WHERE id = ANY($1::uuid[])`,
        [ids],
      );
      const byId = new Map(rows.map((r) => [r.id, r]));
      return ids.map((id) => byId.get(id));
    });
  }

  async getFeature(tenantId, layerId, featureId) {
    if (!isUuid(layerId) || !isUuid(featureId)) return null;
    return this.#tx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT id, ST_AsGeoJSON(geometry)::jsonb AS geometry, properties, version,
                created_at AS "createdAt", updated_at AS "updatedAt"
           FROM features WHERE tenant_id = $1 AND layer_id = $2 AND id = $3`,
        [tenantId, layerId, featureId],
      );
      return rows[0] ?? null;
    });
  }

  async updateFeature(tenantId, layerId, featureId, { geometry, properties }, expectedVersion) {
    if (!isUuid(layerId) || !isUuid(featureId)) return null;
    return this.#tx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT id, properties, version FROM features
          WHERE tenant_id = $1 AND layer_id = $2 AND id = $3 FOR UPDATE`,
        [tenantId, layerId, featureId],
      );
      if (!rows.length) return null;
      const current = rows[0];
      if (expectedVersion !== undefined && expectedVersion !== current.version) {
        return { conflict: true, currentVersion: current.version };
      }
      if (geometry !== undefined) {
        const { rows: checked } = await client.query(
          'SELECT ST_IsValid(ST_GeomFromGeoJSON($1)) AS valid', [JSON.stringify(geometry)],
        ).catch((err) => {
          throw new HttpError(422, 'INVALID_GEOMETRY',
            `Geometry could not be parsed as GeoJSON geometry: ${err.message}`);
        });
        if (!checked[0].valid) {
          throw new HttpError(422, 'INVALID_GEOMETRY',
            'Geometry is not valid (ST_IsValid failed).');
        }
      }
      const mergedProperties = properties !== undefined
        ? { ...(current.properties ?? {}), ...properties }
        : null;
      const { rows: updated } = await client.query(
        `UPDATE features SET
           geometry = CASE WHEN $4::text IS NULL THEN geometry
                           ELSE ST_GeomFromGeoJSON($4) END,
           properties = COALESCE($5::jsonb, properties),
           version = version + 1, updated_at = now()
         WHERE tenant_id = $1 AND layer_id = $2 AND id = $3
         RETURNING id, ST_AsGeoJSON(geometry)::jsonb AS geometry, properties, version,
                   created_at AS "createdAt", updated_at AS "updatedAt"`,
        [tenantId, layerId, featureId,
          geometry !== undefined ? JSON.stringify(geometry) : null,
          mergedProperties ? JSON.stringify(mergedProperties) : null],
      );
      await client.query(
        `INSERT INTO feature_history(tenant_id, layer_id, feature_id, action, version, geometry, properties)
         SELECT tenant_id, layer_id, id, 'update', version, geometry, properties
           FROM features WHERE id = $1`,
        [featureId],
      );
      return { feature: updated[0] };
    });
  }

  async deleteFeature(tenantId, layerId, featureId, expectedVersion) {
    if (!isUuid(layerId) || !isUuid(featureId)) return null;
    return this.#tx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT version FROM features
          WHERE tenant_id = $1 AND layer_id = $2 AND id = $3 FOR UPDATE`,
        [tenantId, layerId, featureId],
      );
      if (!rows.length) return null;
      if (expectedVersion !== undefined && expectedVersion !== rows[0].version) {
        return { conflict: true, currentVersion: rows[0].version };
      }
      await client.query(
        `INSERT INTO feature_history(tenant_id, layer_id, feature_id, action, version, geometry, properties)
         SELECT tenant_id, layer_id, id, 'delete', version, geometry, properties
           FROM features WHERE id = $1`,
        [featureId],
      );
      await client.query('DELETE FROM features WHERE id = $1', [featureId]);
      return { deleted: true };
    });
  }

  async publishSnapshot(tenantId, layerId, { note }) {
    if (!isUuid(layerId)) return null;
    return this.#tx(tenantId, async (client) => {
      // Locking the layer row serializes concurrent publishes, so the
      // version sequence and the frozen content stay consistent.
      const { rows: layers } = await client.query(
        'SELECT * FROM layers WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [tenantId, layerId],
      );
      if (!layers.length) return null;
      const layer = layers[0];
      const { rows: featureRows } = await client.query(
        `SELECT id, ST_AsGeoJSON(geometry)::jsonb AS geometry, properties, version
           FROM features WHERE tenant_id = $1 AND layer_id = $2
          ORDER BY created_at, id`,
        [tenantId, layerId],
      );
      const content = snapshotContentOf(featureRows);
      const { rows: versioned } = await client.query(
        `SELECT COALESCE(max(version), 0) + 1 AS next FROM snapshots WHERE layer_id = $1`,
        [layerId],
      );
      const version = Number(versioned[0].next);
      const { rows } = await client.query(
        `INSERT INTO snapshots(tenant_id, layer_id, version, hash, feature_count,
                               note, schema, style, content, aggregate)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         RETURNING id, layer_id AS "layerId", version, hash,
                   feature_count AS "featureCount", note, created_at AS "createdAt"`,
        [tenantId, layerId, version, snapshotHash(content), featureRows.length,
          note ?? null, JSON.stringify(layer.schema ?? {}), JSON.stringify(layer.style ?? {}),
          JSON.stringify(content), JSON.stringify(publishAggregate(featureRows))],
      );
      await client.query(
        `UPDATE layers SET current_snapshot_version = $3, updated_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, layerId, version],
      );
      return rows[0];
    });
  }

  async listSnapshots(tenantId, layerId) {
    if (!isUuid(layerId)) return null;
    return this.#tx(tenantId, async (client) => {
      const layer = await client.query(
        'SELECT id FROM layers WHERE tenant_id = $1 AND id = $2', [tenantId, layerId],
      );
      if (!layer.rows.length) return null;
      const { rows } = await client.query(
        `SELECT id, layer_id AS "layerId", version, hash,
                feature_count AS "featureCount", note, created_at AS "createdAt"
           FROM snapshots WHERE tenant_id = $1 AND layer_id = $2 ORDER BY version`,
        [tenantId, layerId],
      );
      return rows;
    });
  }

  async getSnapshot(tenantId, snapshotId) {
    if (!isUuid(snapshotId)) return null;
    return this.#tx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT s.id, s.layer_id AS "layerId", s.version, s.hash,
                s.feature_count AS "featureCount", s.note,
                s.created_at AS "createdAt", l.geometry_type AS "geometryType",
                s.schema, s.style, s.content, s.aggregate
           FROM snapshots s JOIN layers l ON l.id = s.layer_id
          WHERE s.tenant_id = $1 AND s.id = $2`,
        [tenantId, snapshotId],
      );
      return rows[0] ?? null;
    });
  }

  async rollbackSnapshot(tenantId, layerId, version) {
    if (!isUuid(layerId)) return null;
    return this.#tx(tenantId, async (client) => {
      const { rows: layers } = await client.query(
        'SELECT * FROM layers WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [tenantId, layerId],
      );
      if (!layers.length) return null;
      const { rows: snapshots } = await client.query(
        'SELECT id FROM snapshots WHERE tenant_id = $1 AND layer_id = $2 AND version = $3',
        [tenantId, layerId, version],
      );
      if (!snapshots.length) return { snapshotNotFound: true };
      const { rows: updated } = await client.query(
        `UPDATE layers SET current_snapshot_version = $3, updated_at = now()
          WHERE tenant_id = $1 AND id = $2 RETURNING *`,
        [tenantId, layerId, version],
      );
      const { rows: counted } = await client.query(
        'SELECT count(*) AS n FROM features WHERE layer_id = $1', [layerId],
      );
      return { layer: mapLayer(updated[0], counted[0].n) };
    });
  }

  async aggregateLayer(tenantId, layerId, { method, cellSizeMeters, epsMeters, minPoints, resolution }) {
    if (!isUuid(layerId)) return null;
    return this.#tx(tenantId, async (client) => {
      const layer = await client.query(
        'SELECT id FROM layers WHERE tenant_id = $1 AND id = $2', [tenantId, layerId],
      );
      if (!layer.rows.length) return null;
      const { rows: counted } = await client.query(
        'SELECT count(*) AS n FROM features WHERE tenant_id = $1 AND layer_id = $2',
        [tenantId, layerId],
      );
      const totalFeatures = Number(counted[0].n);
      // Statistical definition (both methods): feature centroids in
      // Web-Mercator metres. Grid cells are anchored at the Mercator
      // origin with floor division (origin offset cell/2 makes
      // ST_SnapToGrid's round-to-nearest match floor bucketing).
      const summaryColumns = `count(*)::int AS n,
        avg(ST_X(c)) AS cx, avg(ST_Y(c)) AS cy,
        min(ST_XMin(g)) AS min_lng, min(ST_YMin(g)) AS min_lat,
        max(ST_XMax(g)) AS max_lng, max(ST_YMax(g)) AS max_lat`;
      if (method === 'h3') {
        // H3 分格在应用层 h3-js 完成（钉版镜像无 h3-pg 扩展）：
        // PostGIS 取质心，口径与 grid/dbscan 一致，note 明示。
        const { rows: pts } = await client.query(
          `SELECT ST_AsGeoJSON(ST_Centroid(geometry)) AS c,
                  ST_AsGeoJSON(geometry) AS g
             FROM features WHERE tenant_id = $1 AND layer_id = $2`,
          [tenantId, layerId],
        );
        const features = pts.map((r) => ({ geometry: JSON.parse(r.g) }));
        const { clusters, noiseCount } = aggregateFeatures(features, {
          method: 'h3', resolution: resolution ?? 9,
        });
        return { totalFeatures, clusters, noiseCount };
      }
      let rows;
      if (method === 'dbscan') {
        ({ rows } = await client.query(
          `SELECT cid, ${summaryColumns}
             FROM (SELECT ST_Centroid(geometry) AS c, geometry AS g,
                          ST_ClusterDBSCAN(ST_Transform(ST_Centroid(geometry), 3857), $3, $4)
                            OVER () AS cid
                     FROM features WHERE tenant_id = $1 AND layer_id = $2) pts
            GROUP BY cid`,
          [tenantId, layerId, epsMeters, minPoints],
        ));
      } else {
        ({ rows } = await client.query(
          `SELECT ${summaryColumns}
             FROM (SELECT ST_Centroid(geometry) AS c, geometry AS g,
                          ST_SnapToGrid(ST_Transform(ST_Centroid(geometry), 3857),
                                        $3 / 2.0, $3 / 2.0, $3, $3) AS cell
                     FROM features WHERE tenant_id = $1 AND layer_id = $2) pts
            GROUP BY cell`,
          [tenantId, layerId, cellSizeMeters],
        ));
      }
      let noiseCount = 0;
      const summaries = [];
      for (const row of rows) {
        if (method === 'dbscan' && row.cid === null) {
          noiseCount = Number(row.n);
          continue;
        }
        summaries.push({
          count: Number(row.n),
          center: [Number(row.cx), Number(row.cy)],
          bbox: [Number(row.min_lng), Number(row.min_lat), Number(row.max_lng), Number(row.max_lat)],
        });
      }
      return { totalFeatures, clusters: finalizeClusterSummaries(summaries), noiseCount };
    });
  }

  async listAssets(tenantId, { assetType, status, group } = {}) {
    return this.#tx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT id, asset_type AS "assetType", name, object_key AS "objectKey", bucket,
                content_type AS "contentType", size_bytes AS "sizeBytes", sha256,
                status, metadata, created_at AS "createdAt", updated_at AS "updatedAt"
           FROM assets
          WHERE tenant_id = $1
            AND ($2::text IS NULL OR asset_type = $2)
            AND ($3::text IS NULL OR status = $3)
            AND ($4::text IS NULL OR metadata->>'group' = $4)
          ORDER BY created_at DESC LIMIT 500`,
        [tenantId, assetType ?? null, status ?? null, group ?? null],
      );
      return rows.map(publicAsset);
    });
  }

  async registerAsset({ tenantId, accessKeyId, assetType, name, objectKey, bucket, contentType, metadata }) {
    return this.#tx(tenantId, async (client) => {
      const { rows } = await client.query(
        `INSERT INTO assets(tenant_id, access_key_id, asset_type, name, bucket,
                            object_key, content_type, status, metadata)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'registered',$8)
         ON CONFLICT (object_key) DO UPDATE
           SET asset_type = EXCLUDED.asset_type, name = EXCLUDED.name,
               content_type = COALESCE(EXCLUDED.content_type, assets.content_type),
               status = 'registered',
               metadata = assets.metadata || EXCLUDED.metadata, updated_at = now()
           WHERE assets.tenant_id = EXCLUDED.tenant_id
         RETURNING id, asset_type AS "assetType", name, object_key AS "objectKey", bucket,
                   content_type AS "contentType", size_bytes AS "sizeBytes", sha256,
                   status, metadata, created_at AS "createdAt", updated_at AS "updatedAt"`,
        [tenantId, accessKeyId ?? null, assetType, name, bucket, objectKey,
          contentType ?? null, JSON.stringify(metadata ?? {})],
      );
      return rows.length ? publicAsset(rows[0]) : null;
    });
  }

  async getAsset(tenantId, assetId) {
    if (!isUuid(assetId)) return null;
    return this.#tx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT id, asset_type AS "assetType", name, object_key AS "objectKey", bucket,
                content_type AS "contentType", size_bytes AS "sizeBytes", sha256,
                status, metadata, created_at AS "createdAt", updated_at AS "updatedAt"
           FROM assets WHERE tenant_id = $1 AND id = $2`,
        [tenantId, assetId],
      );
      return rows.length ? publicAsset(rows[0]) : null;
    });
  }

  async updateAssetValidation(tenantId, assetId, { status, sha256, sizeBytes, contentType, metadataPatch }) {
    if (!isUuid(assetId)) return null;
    return this.#tx(tenantId, async (client) => {
      const { rows } = await client.query(
        `UPDATE assets SET
           status = $3,
           sha256 = COALESCE($4, sha256),
           size_bytes = COALESCE($5, size_bytes),
           content_type = COALESCE($6, content_type),
           metadata = metadata || $7::jsonb,
           updated_at = now()
         WHERE tenant_id = $1 AND id = $2
         RETURNING id, asset_type AS "assetType", name, object_key AS "objectKey", bucket,
                   content_type AS "contentType", size_bytes AS "sizeBytes", sha256,
                   status, metadata, created_at AS "createdAt", updated_at AS "updatedAt"`,
        [tenantId, assetId, status, sha256 ?? null, sizeBytes ?? null,
          contentType ?? null, JSON.stringify(metadataPatch ?? {})],
      );
      return rows.length ? publicAsset(rows[0]) : null;
    });
  }

  async #iconGroupWithIcons(client, tenantId, groupId) {
    const { rows: groups } = await client.query(
      `SELECT id, name, created_at AS "createdAt", updated_at AS "updatedAt"
         FROM icon_groups WHERE tenant_id = $1 AND id = $2`,
      [tenantId, groupId],
    );
    if (!groups.length) return null;
    const { rows: icons } = await client.query(
      `SELECT a.id, a.asset_type AS "assetType", a.name, a.object_key AS "objectKey",
              a.bucket, a.content_type AS "contentType", a.size_bytes AS "sizeBytes",
              a.sha256, a.status, a.metadata,
              a.created_at AS "createdAt", a.updated_at AS "updatedAt"
         FROM icon_group_items i JOIN assets a ON a.id = i.asset_id
        WHERE i.group_id = $1 ORDER BY i.created_at, a.id`,
      [groupId],
    );
    const mapped = icons.map(publicAsset);
    return { ...groups[0], iconAssetIds: mapped.map((a) => a.id), icons: mapped };
  }

  async createIconGroup(tenantId, name) {
    return this.#tx(tenantId, async (client) => {
      const { rows } = await client.query(
        `INSERT INTO icon_groups(tenant_id, name) VALUES ($1, $2)
         ON CONFLICT (tenant_id, name) DO UPDATE SET updated_at = icon_groups.updated_at
         RETURNING id, (xmax = 0) AS inserted`,
        [tenantId, name],
      );
      const group = await this.#iconGroupWithIcons(client, tenantId, rows[0].id);
      return { group, created: rows[0].inserted === true };
    });
  }

  async listIconGroups(tenantId) {
    return this.#tx(tenantId, async (client) => {
      const { rows } = await client.query(
        'SELECT id FROM icon_groups WHERE tenant_id = $1 ORDER BY created_at, id',
        [tenantId],
      );
      const groups = [];
      for (const row of rows) {
        groups.push(await this.#iconGroupWithIcons(client, tenantId, row.id));
      }
      return groups;
    });
  }

  async getIconGroup(tenantId, groupId) {
    if (!isUuid(groupId)) return null;
    return this.#tx(tenantId, (client) => this.#iconGroupWithIcons(client, tenantId, groupId));
  }

  async addIconToGroup(tenantId, groupId, assetId) {
    if (!isUuid(groupId)) return null;
    if (!isUuid(assetId)) return { assetNotFound: true };
    return this.#tx(tenantId, async (client) => {
      const { rows: groups } = await client.query(
        'SELECT id FROM icon_groups WHERE tenant_id = $1 AND id = $2', [tenantId, groupId],
      );
      if (!groups.length) return null;
      const { rows: assets } = await client.query(
        'SELECT asset_type FROM assets WHERE tenant_id = $1 AND id = $2', [tenantId, assetId],
      );
      if (!assets.length) return { assetNotFound: true };
      if (assets[0].asset_type !== 'icon') return { notIcon: true };
      await client.query(
        `INSERT INTO icon_group_items(group_id, asset_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING`,
        [groupId, assetId],
      );
      await client.query('UPDATE icon_groups SET updated_at = now() WHERE id = $1', [groupId]);
      return { group: await this.#iconGroupWithIcons(client, tenantId, groupId) };
    });
  }

  async getScene(tenantId, sceneId) {
    return this.#tx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT id, version, document, created_at AS "createdAt", updated_at AS "updatedAt"
           FROM scenes WHERE tenant_id = $1 AND id = $2`,
        [tenantId, sceneId],
      );
      return rows[0] ?? null;
    });
  }

  async putScene(tenantId, sceneId, document, expectedVersion) {
    return this.#tx(tenantId, async (client) => {
      const { rows } = await client.query(
        'SELECT version FROM scenes WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [tenantId, sceneId],
      );
      if (!rows.length) {
        if (expectedVersion !== undefined && expectedVersion !== 0) {
          return { conflict: true, currentVersion: 0 };
        }
        const { rows: inserted } = await client.query(
          `INSERT INTO scenes(tenant_id, id, document) VALUES ($1, $2, $3)
           RETURNING id, version, document,
                     created_at AS "createdAt", updated_at AS "updatedAt"`,
          [tenantId, sceneId, JSON.stringify(document)],
        );
        return { scene: inserted[0], created: true };
      }
      const currentVersion = rows[0].version;
      if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
        return { conflict: true, currentVersion };
      }
      const { rows: updated } = await client.query(
        `UPDATE scenes SET document = $3, version = version + 1, updated_at = now()
          WHERE tenant_id = $1 AND id = $2
          RETURNING id, version, document,
                    created_at AS "createdAt", updated_at AS "updatedAt"`,
        [tenantId, sceneId, JSON.stringify(document)],
      );
      return { scene: updated[0], created: false };
    });
  }

  async close() {
    await this.pool?.end();
  }
}

function isUuid(value) {
  return typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function mapLayer(row, featureCount) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    geometryType: row.geometry_type,
    schema: row.schema ?? {},
    style: row.style ?? {},
    status: row.status,
    version: row.version,
    featureCount: Number(featureCount ?? 0),
    currentSnapshotVersion: row.current_snapshot_version ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapKey(row, tenantSlug, tenantStatus) {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    tenantSlug,
    tenantEnabled: tenantStatus === 'active',
    name: row.name,
    keyHash: row.key_hash,
    keyPrefix: row.key_prefix,
    scopes: row.scopes ?? [],
    dailyQuota: row.daily_quota,
    enabled: row.enabled,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  };
}

// Phase-2 methods (topology/road networks/geofences/tracks/events/
// resources) live in store-phase2.mjs and are installed on both stores.
installPhase2Memory(MemoryStore);
installPhase2Pg(PgStore);
// Persist + retention methods (jobs / texture state / snapshot reclaim).
installPersistMemory(MemoryStore);
installPersistPg(PgStore);

export function createStore(config) {
  return config.databaseUrl ? new PgStore(config.databaseUrl) : new MemoryStore();
}
