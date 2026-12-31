import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = path.resolve(here, '..', 'migrations');

function todayUtc(now = new Date()) {
  return now.toISOString().slice(0, 10);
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
    const row = { id: randomUUID(), createdAt: new Date().toISOString(), ...asset };
    this.assets.set(asset.objectKey, row);
    return row;
  }

  async findAssetByKey(objectKey) {
    return this.assets.get(objectKey) ?? null;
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

  async recordAsset(asset) {
    const { rows } = await this.pool.query(
      `INSERT INTO assets(tenant_id, access_key_id, asset_type, bucket, object_key,
                          content_type, size_bytes, status, metadata)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (object_key) DO UPDATE
         SET content_type = EXCLUDED.content_type, size_bytes = EXCLUDED.size_bytes,
             status = EXCLUDED.status, updated_at = now()
       RETURNING id, object_key AS "objectKey", status, created_at AS "createdAt"`,
      [
        asset.tenantId, asset.accessKeyId ?? null, asset.assetType, asset.bucket,
        asset.objectKey, asset.contentType ?? null, asset.sizeBytes ?? null,
        asset.status, JSON.stringify(asset.metadata ?? {}),
      ],
    );
    return rows[0];
  }

  async findAssetByKey(objectKey) {
    const { rows } = await this.pool.query(
      `SELECT id, tenant_id AS "tenantId", asset_type AS "assetType", bucket,
              object_key AS "objectKey", content_type AS "contentType",
              size_bytes AS "sizeBytes", sha256, status
         FROM assets WHERE object_key = $1`,
      [objectKey],
    );
    return rows[0] ?? null;
  }

  async close() {
    await this.pool?.end();
  }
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

export function createStore(config) {
  return config.databaseUrl ? new PgStore(config.databaseUrl) : new MemoryStore();
}
