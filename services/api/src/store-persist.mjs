import { randomUUID } from 'node:crypto';
import { HttpError } from './errors.mjs';

/**
 * Persist + snapshot-retention store layer (子任务A, migration 004).
 *
 * Installed on both stores exactly like store-phase2.mjs, so MemoryStore
 * (dev-memory, explicitly labelled degraded) and PgStore share one
 * interface and one semantics:
 *
 *   Jobs:      createJobRecord / updateJobRecord / getJobRecord /
 *              listJobRecords / markInterruptedJobs
 *   Textures:  getTextureStates / setTextureState (per tenant)
 *   Retention: getRetentionPolicy / upsertRetentionPolicy /
 *              executeRetention (dry-run or execute, always audited) /
 *              listRetentionAudits
 *
 * Honesty rules: a job that was queued/running when the API process
 * died is marked 'interrupted' at startup — its worker subprocess is
 * gone and it is never presented as still running or silently resumed.
 * Snapshot reclaim only ever deletes through executeRetention, which
 * plans from the live snapshot list inside the same transaction that
 * writes the audit row; the current published version is always
 * protected, and the DB delete-guard trigger (004) refuses any other
 * direct DELETE while the layer exists.
 */

export const INTERRUPTED_ERROR = Object.freeze({
  code: 'INTERRUPTED_BY_RESTART',
  message: 'API restarted while this job was queued/running; the worker ' +
    'subprocess is gone and the job was NOT resumed. Re-create it if ' +
    'still needed.',
});

/** No saved policy = retention disabled; nothing is ever reclaimed. */
export const DEFAULT_RETENTION_POLICY = Object.freeze({
  keepLatest: null,
  maxAgeDays: null,
  protectRollbackTarget: true,
  protectedVersions: [],
  configured: false,
});

const nowIso = () => new Date().toISOString();
const clone = (v) => (v === undefined ? undefined : structuredClone(v));
const isUuid = (v) => typeof v === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const toIso = (v) => (v instanceof Date ? v.toISOString() : v ?? null);

/** Validate + normalize a retention policy from an API body / DB row. */
export function normalizeRetentionPolicy(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(422, 'INVALID_RETENTION_POLICY',
      'Retention policy must be an object {keepLatest, maxAgeDays, ' +
      'protectRollbackTarget, protectedVersions}.');
  }
  const boundedInt = (value, field, max) => {
    if (value === undefined || value === null) return null;
    if (!Number.isInteger(value) || value < 1 || value > max) {
      throw new HttpError(422, 'INVALID_RETENTION_POLICY',
        `${field} must be null (criterion off) or an integer between 1 and ${max}.`,
        { field });
    }
    return value;
  };
  const keepLatest = boundedInt(input.keepLatest, 'keepLatest', 10000);
  const maxAgeDays = boundedInt(input.maxAgeDays, 'maxAgeDays', 36500);
  let protectRollbackTarget = true;
  if (input.protectRollbackTarget !== undefined) {
    if (typeof input.protectRollbackTarget !== 'boolean') {
      throw new HttpError(422, 'INVALID_RETENTION_POLICY',
        'protectRollbackTarget must be a boolean.', { field: 'protectRollbackTarget' });
    }
    protectRollbackTarget = input.protectRollbackTarget;
  }
  let protectedVersions = [];
  if (input.protectedVersions !== undefined) {
    if (!Array.isArray(input.protectedVersions) ||
        input.protectedVersions.length > 1000 ||
        input.protectedVersions.some((v) => !Number.isInteger(v) || v < 1)) {
      throw new HttpError(422, 'INVALID_RETENTION_POLICY',
        'protectedVersions must be an array of positive integer snapshot versions.',
        { field: 'protectedVersions' });
    }
    protectedVersions = [...new Set(input.protectedVersions)].sort((a, b) => a - b);
  }
  return { keepLatest, maxAgeDays, protectRollbackTarget, protectedVersions,
    configured: true };
}

/**
 * Pure retention planner (unit-tested directly).
 *
 * A snapshot is a reclaim candidate only when it is not protected AND
 * it exceeds every configured criterion: beyond the keep-latest count
 * (when set) and older than max-age days (when set). Configuring both
 * therefore keeps the union — the safer reading, stated in the editor.
 * Always protected: the layer's current published version. Optionally
 * protected: the immediate rollback target (newest version below the
 * current one) and explicitly pinned versions. A snapshot whose age
 * cannot be determined is kept, never guessed into the candidate list.
 */
export function planSnapshotRetention({ snapshots, currentVersion, policy, now = new Date() }) {
  const p = { ...DEFAULT_RETENTION_POLICY, ...policy };
  const sorted = [...snapshots].sort((a, b) => b.version - a.version);
  const rollbackTarget = currentVersion === null || currentVersion === undefined
    ? null
    : sorted.find((s) => s.version < currentVersion)?.version ?? null;
  const pinned = new Set(p.protectedVersions ?? []);
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const candidates = [];
  const kept = [];
  sorted.forEach((snap, index) => {
    const rank = index + 1; // 1 = newest
    const createdMs = Date.parse(snap.createdAt ?? '');
    const ageDays = Number.isFinite(createdMs)
      ? (nowMs - createdMs) / 86400_000 : null;
    const entry = {
      id: snap.id, version: snap.version, hash: snap.hash ?? null,
      featureCount: snap.featureCount ?? null, note: snap.note ?? null,
      createdAt: snap.createdAt ?? null,
      ageDays: ageDays === null ? null : Math.round(ageDays * 100) / 100,
    };
    const keepReasons = [];
    if (currentVersion !== null && currentVersion !== undefined &&
        snap.version === currentVersion) {
      keepReasons.push('current-published');
    }
    if (p.protectRollbackTarget && snap.version === rollbackTarget) {
      keepReasons.push('rollback-target');
    }
    if (pinned.has(snap.version)) keepReasons.push('pinned');
    const beyondKeepLatest = p.keepLatest !== null && rank > p.keepLatest;
    if (p.keepLatest !== null && !beyondKeepLatest) {
      keepReasons.push('within-keep-latest');
    }
    const olderThanMaxAge = p.maxAgeDays !== null &&
      ageDays !== null && ageDays > p.maxAgeDays;
    if (p.maxAgeDays !== null && ageDays === null) {
      keepReasons.push('unknown-age-kept');
    } else if (p.maxAgeDays !== null && !olderThanMaxAge) {
      keepReasons.push('within-max-age');
    }
    const anyCriterion = p.keepLatest !== null || p.maxAgeDays !== null;
    const exceedsAll = (p.keepLatest === null || beyondKeepLatest) &&
      (p.maxAgeDays === null || olderThanMaxAge);
    if (anyCriterion && exceedsAll && keepReasons.length === 0) {
      const reasons = [];
      if (beyondKeepLatest) reasons.push('beyond-keep-latest');
      if (olderThanMaxAge) reasons.push('older-than-max-age');
      candidates.push({ ...entry, reasons });
    } else {
      kept.push({ ...entry,
        reasons: keepReasons.length ? keepReasons : ['retention-disabled'] });
    }
  });
  // Present oldest-first: reclaim lists read naturally that way.
  candidates.sort((a, b) => a.version - b.version);
  kept.sort((a, b) => a.version - b.version);
  return { candidates, kept, rollbackTargetVersion: rollbackTarget };
}

function jobRecordOf(job) {
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    tenantId: job.tenantId ?? null,
    tenantSlug: job.tenantSlug ?? null,
    createdByKeyId: job.createdByKeyId ?? null,
    params: clone(job.params ?? {}),
    estimate: clone(job.estimate ?? null),
    diskCheck: clone(job.diskCheck ?? null),
    progress: clone(job.progress ?? {}),
    log: clone(job.log ?? []),
    logDropped: job.logDropped ?? 0,
    result: clone(job.result ?? null),
    error: clone(job.error ?? null),
    createdAt: job.createdAt,
    startedAt: job.startedAt ?? null,
    finishedAt: job.finishedAt ?? null,
    updatedAt: job.updatedAt ?? job.createdAt,
    persisted: true,
  };
}

function snapshotMetaOf(row) {
  return {
    id: row.id, layerId: row.layerId, version: row.version,
    hash: row.hash, featureCount: row.featureCount,
    note: row.note ?? null, createdAt: toIso(row.createdAt),
  };
}

function memInit(store) {
  store.offlineJobs ??= new Map(); // id -> job record (with tenantId)
  store.textureStates ??= new Map(); // `${tenantId}:${packageId}` -> enabled
  store.retentionPolicies ??= new Map(); // `${tenantId}:${layerId}` -> policy
  store.retentionAudits ??= []; // audit rows, insertion order
}

export function installPersistMemory(MemoryStore) {
  const proto = MemoryStore.prototype;

  proto.createJobRecord = async function createJobRecord(job) {
    memInit(this);
    const record = jobRecordOf(job);
    this.offlineJobs.set(record.id, record);
    return clone(record);
  };
  proto.updateJobRecord = async function updateJobRecord(job) {
    memInit(this);
    const existing = this.offlineJobs.get(job.id);
    if (existing && existing.tenantId !== (job.tenantId ?? null)) return null;
    const record = jobRecordOf({ ...job, updatedAt: nowIso() });
    this.offlineJobs.set(record.id, record);
    return clone(record);
  };
  proto.getJobRecord = async function getJobRecord(tenantId, id) {
    memInit(this);
    const row = this.offlineJobs.get(id);
    return row && row.tenantId === tenantId ? clone(row) : null;
  };
  proto.listJobRecords = async function listJobRecords(tenantId, { type, limit = 200 } = {}) {
    memInit(this);
    return [...this.offlineJobs.values()]
      .filter((j) => j.tenantId === tenantId && (!type || j.type === type))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, Math.min(Math.max(limit, 1), 500))
      .map(clone);
  };
  proto.markInterruptedJobs = async function markInterruptedJobs() {
    memInit(this);
    let count = 0;
    for (const job of this.offlineJobs.values()) {
      if (job.status === 'queued' || job.status === 'running') {
        job.status = 'interrupted';
        job.error = { ...INTERRUPTED_ERROR };
        job.progress = { ...(job.progress ?? {}), stage: 'interrupted' };
        job.finishedAt = job.finishedAt ?? nowIso();
        job.updatedAt = nowIso();
        count += 1;
      }
    }
    return count;
  };

  proto.getTextureStates = async function getTextureStates(tenantId) {
    memInit(this);
    const states = {};
    for (const [key, enabled] of this.textureStates) {
      if (key.startsWith(`${tenantId}:`)) {
        states[key.slice(tenantId.length + 1)] = enabled;
      }
    }
    return states;
  };
  proto.setTextureState = async function setTextureState(tenantId, packageId, enabled) {
    memInit(this);
    this.textureStates.set(`${tenantId}:${packageId}`, enabled);
    return { packageId, enabled };
  };

  proto.getRetentionPolicy = async function getRetentionPolicy(tenantId, layerId) {
    memInit(this);
    const policy = this.retentionPolicies.get(`${tenantId}:${layerId}`);
    return policy ? clone(policy) : null;
  };
  proto.upsertRetentionPolicy = async function upsertRetentionPolicy(
    tenantId, layerId, policy, actorKeyId,
  ) {
    memInit(this);
    const layer = this.layers.get(layerId);
    if (!layer || layer.tenantId !== tenantId) return null;
    const saved = { ...clone(policy), updatedByKeyId: actorKeyId ?? null,
      updatedAt: nowIso() };
    this.retentionPolicies.set(`${tenantId}:${layerId}`, saved);
    return clone(saved);
  };
  proto.executeRetention = async function executeRetention(
    tenantId, layerId, { policy, dryRun, actorKeyId, requestId, note, now } = {},
  ) {
    memInit(this);
    const layer = this.layers.get(layerId);
    if (!layer || layer.tenantId !== tenantId) return null;
    const snapshots = [...this.snapshots.values()]
      .filter((s) => s.layerId === layerId && s.tenantId === tenantId)
      .map(snapshotMetaOf);
    const plan = planSnapshotRetention({
      snapshots, currentVersion: layer.currentSnapshotVersion, policy, now,
    });
    let deletedCount = 0;
    if (!dryRun) {
      for (const candidate of plan.candidates) {
        if (this.snapshots.delete(candidate.id)) deletedCount += 1;
      }
    }
    const audit = {
      id: randomUUID(), layerId, layerName: layer.name,
      mode: dryRun ? 'dry-run' : 'execute',
      policy: clone(policy), candidates: plan.candidates, kept: plan.kept,
      deletedCount, actorKeyId: actorKeyId ?? null,
      requestId: requestId ?? null, note: note ?? null, createdAt: nowIso(),
    };
    this.retentionAudits.push({ tenantId, ...audit });
    return {
      layer: { id: layer.id, name: layer.name,
        currentSnapshotVersion: layer.currentSnapshotVersion },
      rollbackTargetVersion: plan.rollbackTargetVersion, ...audit,
    };
  };
  proto.listRetentionAudits = async function listRetentionAudits(
    tenantId, layerId, limit = 50,
  ) {
    memInit(this);
    return this.retentionAudits
      .filter((a) => a.tenantId === tenantId && a.layerId === layerId)
      .slice(-Math.min(Math.max(limit, 1), 200))
      .reverse()
      .map(({ tenantId: _tenantId, ...rest }) => clone(rest));
  };
}

const JOB_COLUMNS = `id, job_type AS "type", status, tenant_id AS "tenantId",
  tenant_slug AS "tenantSlug", created_by_key_id AS "createdByKeyId",
  params, estimate, disk_check AS "diskCheck", progress, log,
  log_dropped AS "logDropped", result, error,
  created_at AS "createdAt", started_at AS "startedAt",
  finished_at AS "finishedAt", updated_at AS "updatedAt"`;

function mapJobRow(row) {
  return {
    ...row,
    createdAt: toIso(row.createdAt), startedAt: toIso(row.startedAt),
    finishedAt: toIso(row.finishedAt), updatedAt: toIso(row.updatedAt),
    persisted: true,
  };
}

function mapPolicyRow(row) {
  if (!row) return null;
  return {
    keepLatest: row.keep_latest, maxAgeDays: row.max_age_days,
    protectRollbackTarget: row.protect_rollback_target,
    protectedVersions: row.protected_versions ?? [],
    configured: true,
    updatedByKeyId: row.updated_by_key_id ?? null,
    updatedAt: toIso(row.updated_at),
  };
}

export function installPersistPg(PgStore) {
  const proto = PgStore.prototype;

  async function upsertJob(store, job) {
    const record = jobRecordOf(job);
    return store.withTenantTx(record.tenantId, async (client) => {
      const { rows } = await client.query(
        `INSERT INTO offline_jobs(id, tenant_id, tenant_slug, job_type, status,
           params, estimate, disk_check, progress, log, log_dropped, result,
           error, created_by_key_id, created_at, started_at, finished_at,
           updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,now())
         ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status, params = EXCLUDED.params,
           estimate = EXCLUDED.estimate, disk_check = EXCLUDED.disk_check,
           progress = EXCLUDED.progress, log = EXCLUDED.log,
           log_dropped = EXCLUDED.log_dropped, result = EXCLUDED.result,
           error = EXCLUDED.error, started_at = EXCLUDED.started_at,
           finished_at = EXCLUDED.finished_at, updated_at = now()
         WHERE offline_jobs.tenant_id = EXCLUDED.tenant_id
         RETURNING ${JOB_COLUMNS}`,
        [record.id, record.tenantId, record.tenantSlug, record.type,
          record.status, JSON.stringify(record.params),
          record.estimate === null ? null : JSON.stringify(record.estimate),
          record.diskCheck === null ? null : JSON.stringify(record.diskCheck),
          JSON.stringify(record.progress), JSON.stringify(record.log),
          record.logDropped,
          record.result === null ? null : JSON.stringify(record.result),
          record.error === null ? null : JSON.stringify(record.error),
          isUuid(record.createdByKeyId) ? record.createdByKeyId : null,
          record.createdAt, record.startedAt, record.finishedAt],
      );
      return rows.length ? mapJobRow(rows[0]) : null;
    });
  }

  proto.createJobRecord = async function createJobRecord(job) {
    return upsertJob(this, job);
  };
  proto.updateJobRecord = async function updateJobRecord(job) {
    return upsertJob(this, job);
  };
  proto.getJobRecord = async function getJobRecord(tenantId, id) {
    if (!isUuid(id)) return null;
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT ${JOB_COLUMNS} FROM offline_jobs
          WHERE tenant_id = $1 AND id = $2`, [tenantId, id]);
      return rows.length ? mapJobRow(rows[0]) : null;
    });
  };
  proto.listJobRecords = async function listJobRecords(tenantId, { type, limit = 200 } = {}) {
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT ${JOB_COLUMNS} FROM offline_jobs
          WHERE tenant_id = $1 AND ($2::text IS NULL OR job_type = $2)
          ORDER BY created_at DESC LIMIT $3`,
        [tenantId, type ?? null, Math.min(Math.max(limit, 1), 500)]);
      return rows.map(mapJobRow);
    });
  };
  // Startup sweep, outside any tenant transaction: needs the owner/admin
  // connection (same as migrations). Under a non-owner RLS role this
  // matches no rows and returns 0 — jobs would stay visibly queued/
  // running rather than being silently mis-marked; see migration 004.
  proto.markInterruptedJobs = async function markInterruptedJobs() {
    const { rows } = await this.pool.query(
      `UPDATE offline_jobs SET status = 'interrupted', error = $1,
         progress = progress || '{"stage":"interrupted"}'::jsonb,
         finished_at = COALESCE(finished_at, now()), updated_at = now()
        WHERE status IN ('queued', 'running') RETURNING id`,
      [JSON.stringify(INTERRUPTED_ERROR)],
    );
    return rows.length;
  };

  proto.getTextureStates = async function getTextureStates(tenantId) {
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT package_id, enabled FROM texture_package_states
          WHERE tenant_id = $1`, [tenantId]);
      return Object.fromEntries(rows.map((r) => [r.package_id, r.enabled]));
    });
  };
  proto.setTextureState = async function setTextureState(
    tenantId, packageId, enabled, actorKeyId,
  ) {
    return this.withTenantTx(tenantId, async (client) => {
      await client.query(
        `INSERT INTO texture_package_states(tenant_id, package_id, enabled,
           updated_by_key_id)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (tenant_id, package_id) DO UPDATE
           SET enabled = EXCLUDED.enabled,
               updated_by_key_id = EXCLUDED.updated_by_key_id,
               updated_at = now()`,
        [tenantId, packageId, enabled,
          isUuid(actorKeyId) ? actorKeyId : null]);
      return { packageId, enabled };
    });
  };

  proto.getRetentionPolicy = async function getRetentionPolicy(tenantId, layerId) {
    if (!isUuid(layerId)) return null;
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT * FROM snapshot_retention_policies
          WHERE tenant_id = $1 AND layer_id = $2`, [tenantId, layerId]);
      return mapPolicyRow(rows[0] ?? null);
    });
  };
  proto.upsertRetentionPolicy = async function upsertRetentionPolicy(
    tenantId, layerId, policy, actorKeyId,
  ) {
    if (!isUuid(layerId)) return null;
    return this.withTenantTx(tenantId, async (client) => {
      const layer = await client.query(
        'SELECT id FROM layers WHERE tenant_id = $1 AND id = $2',
        [tenantId, layerId]);
      if (!layer.rows.length) return null;
      const { rows } = await client.query(
        `INSERT INTO snapshot_retention_policies(tenant_id, layer_id,
           keep_latest, max_age_days, protect_rollback_target,
           protected_versions, updated_by_key_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (tenant_id, layer_id) DO UPDATE SET
           keep_latest = EXCLUDED.keep_latest,
           max_age_days = EXCLUDED.max_age_days,
           protect_rollback_target = EXCLUDED.protect_rollback_target,
           protected_versions = EXCLUDED.protected_versions,
           updated_by_key_id = EXCLUDED.updated_by_key_id,
           updated_at = now()
         RETURNING *`,
        [tenantId, layerId, policy.keepLatest, policy.maxAgeDays,
          policy.protectRollbackTarget, policy.protectedVersions,
          isUuid(actorKeyId) ? actorKeyId : null]);
      return mapPolicyRow(rows[0]);
    });
  };
  proto.executeRetention = async function executeRetention(
    tenantId, layerId, { policy, dryRun, actorKeyId, requestId, note, now } = {},
  ) {
    if (!isUuid(layerId)) return null;
    return this.withTenantTx(tenantId, async (client) => {
      // Locking the layer row serializes reclaim against publish /
      // rollback, so the plan and the current-version protection are
      // computed from one consistent state.
      const { rows: layers } = await client.query(
        `SELECT id, name, current_snapshot_version FROM layers
          WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [tenantId, layerId]);
      if (!layers.length) return null;
      const layer = layers[0];
      const { rows: snapshots } = await client.query(
        `SELECT id, layer_id AS "layerId", version, hash,
                feature_count AS "featureCount", note,
                created_at AS "createdAt"
           FROM snapshots WHERE tenant_id = $1 AND layer_id = $2
          ORDER BY version`, [tenantId, layerId]);
      const plan = planSnapshotRetention({
        snapshots: snapshots.map(snapshotMetaOf),
        currentVersion: layer.current_snapshot_version, policy, now,
      });
      let deletedCount = 0;
      if (!dryRun && plan.candidates.length) {
        // The one controlled exception to snapshot immutability: this
        // transaction-local opt-in is what the 004 delete-guard trigger
        // checks, and the audit row below is written in the same
        // transaction, so a reclaim can never happen unaudited.
        await client.query(
          "SELECT set_config('atlasforge.snapshot_retention', 'on', true)");
        const { rows: deleted } = await client.query(
          `DELETE FROM snapshots
            WHERE tenant_id = $1 AND layer_id = $2 AND id = ANY($3::uuid[])
            RETURNING id`,
          [tenantId, layerId, plan.candidates.map((c) => c.id)]);
        deletedCount = deleted.length;
      }
      const { rows: audits } = await client.query(
        `INSERT INTO snapshot_retention_audits(tenant_id, layer_id,
           layer_name, mode, policy, candidates, kept, deleted_count,
           actor_key_id, request_id, note)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING id, created_at AS "createdAt"`,
        [tenantId, layerId, layer.name, dryRun ? 'dry-run' : 'execute',
          JSON.stringify(policy), JSON.stringify(plan.candidates),
          JSON.stringify(plan.kept), deletedCount,
          isUuid(actorKeyId) ? actorKeyId : null,
          requestId ?? null, note ?? null]);
      return {
        layer: { id: layer.id, name: layer.name,
          currentSnapshotVersion: layer.current_snapshot_version },
        rollbackTargetVersion: plan.rollbackTargetVersion,
        id: audits[0].id, layerId, layerName: layer.name,
        mode: dryRun ? 'dry-run' : 'execute', policy: clone(policy),
        candidates: plan.candidates, kept: plan.kept, deletedCount,
        actorKeyId: actorKeyId ?? null, requestId: requestId ?? null,
        note: note ?? null, createdAt: toIso(audits[0].createdAt),
      };
    });
  };
  proto.listRetentionAudits = async function listRetentionAudits(
    tenantId, layerId, limit = 50,
  ) {
    if (!isUuid(layerId)) return [];
    return this.withTenantTx(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT id, layer_id AS "layerId", layer_name AS "layerName", mode,
                policy, candidates, kept, deleted_count AS "deletedCount",
                actor_key_id AS "actorKeyId", request_id AS "requestId",
                note, created_at AS "createdAt"
           FROM snapshot_retention_audits
          WHERE tenant_id = $1 AND layer_id = $2
          ORDER BY created_at DESC, id DESC LIMIT $3`,
        [tenantId, layerId, Math.min(Math.max(limit, 1), 200)]);
      return rows.map((r) => ({ ...r, createdAt: toIso(r.createdAt) }));
    });
  };
}
