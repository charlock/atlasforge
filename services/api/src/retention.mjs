import { HttpError } from './errors.mjs';
import {
  DEFAULT_RETENTION_POLICY, normalizeRetentionPolicy,
} from './store-persist.mjs';

/**
 * Snapshot retention + reclaim (子任务A, migration 004).
 *
 * No new scopes: reads reuse 'layer:read', writes 'layer:write' (the
 * same scopes that already govern publish/rollback), so the resident
 * owner-editor key works unchanged. Cross-tenant layer access answers
 * 404, like every other layer endpoint.
 *
 * Semantics (also stated in the editor): no saved policy = retention
 * disabled, nothing is reclaimed. keepLatest and maxAgeDays are
 * independent criteria; when both are set a snapshot is reclaimed only
 * when it exceeds BOTH. The current published version is always
 * protected; the immediate rollback target and pinned versions are
 * protected per policy. Dry-run and execute both write an audit row;
 * execute additionally requires an explicit confirm:true and deletes
 * only through the store's controlled, audited path — snapshot content
 * itself remains immutable (UPDATE still refused by trigger).
 */

const layerNotFound = () =>
  new HttpError(404, 'LAYER_NOT_FOUND', 'Layer not found.');

async function requireLayer(ctx) {
  const layer = await ctx.store.getLayer(ctx.key.tenantId, ctx.params.id);
  if (!layer) throw layerNotFound();
  return layer;
}

async function effectivePolicy(ctx, { allowOverride = false } = {}) {
  if (allowOverride && ctx.body?.policy !== undefined) {
    return { policy: normalizeRetentionPolicy(ctx.body.policy),
      source: 'request-override' };
  }
  const saved = await ctx.store.getRetentionPolicy(
    ctx.key.tenantId, ctx.params.id);
  return saved
    ? { policy: saved, source: 'saved' }
    : { policy: { ...DEFAULT_RETENTION_POLICY }, source: 'default-disabled' };
}

function reclaimBody(result, policySource) {
  return {
    data: {
      layer: result.layer,
      mode: result.mode,
      policy: result.policy,
      policySource,
      rollbackTargetVersion: result.rollbackTargetVersion,
      candidates: result.candidates,
      kept: result.kept,
      deletedCount: result.deletedCount,
      auditId: result.id,
      note: result.mode === 'dry-run'
        ? 'Dry-run only: nothing was deleted. The candidate/kept lists ' +
          'and this decision were recorded in the retention audit.'
        : `Reclaimed ${result.deletedCount} snapshot(s) through the ` +
          'audited retention path; deleted versions are listed in ' +
          'candidates and in the retention audit. Snapshot content ' +
          'remains immutable — reclaim is deletion, never mutation.',
    },
  };
}

export async function getRetentionPolicy(ctx) {
  const layer = await requireLayer(ctx);
  const { policy, source } = await effectivePolicy(ctx);
  const audits = await ctx.store.listRetentionAudits(
    ctx.key.tenantId, ctx.params.id, 20);
  return {
    status: 200,
    body: {
      data: {
        layerId: layer.id,
        currentSnapshotVersion: layer.currentSnapshotVersion,
        policy, policySource: source, recentAudits: audits,
      },
    },
  };
}

export async function putRetentionPolicy(ctx) {
  await requireLayer(ctx);
  const policy = normalizeRetentionPolicy(ctx.body?.policy ?? ctx.body);
  const saved = await ctx.store.upsertRetentionPolicy(
    ctx.key.tenantId, ctx.params.id, policy, ctx.key.id);
  if (!saved) throw layerNotFound();
  return { status: 200, body: { data: { layerId: ctx.params.id, policy: saved } } };
}

export async function dryRunRetention(ctx) {
  await requireLayer(ctx);
  const { policy, source } = await effectivePolicy(ctx, { allowOverride: true });
  const result = await ctx.store.executeRetention(
    ctx.key.tenantId, ctx.params.id, {
      policy, dryRun: true, actorKeyId: ctx.key.id,
      requestId: ctx.requestId ?? null,
      note: source === 'request-override'
        ? 'dry-run with request policy override (not saved)' : null,
    });
  if (!result) throw layerNotFound();
  return { status: 200, body: reclaimBody(result, source) };
}

export async function executeRetention(ctx) {
  await requireLayer(ctx);
  if (ctx.body?.confirm !== true) {
    throw new HttpError(422, 'RETENTION_CONFIRM_REQUIRED',
      'Executing snapshot reclaim deletes snapshots permanently. ' +
      'Run the dry-run first, then pass {"confirm": true} to execute. ' +
      'The current published version is always protected.');
  }
  const { policy, source } = await effectivePolicy(ctx, { allowOverride: true });
  const result = await ctx.store.executeRetention(
    ctx.key.tenantId, ctx.params.id, {
      policy, dryRun: false, actorKeyId: ctx.key.id,
      requestId: ctx.requestId ?? null,
      note: source === 'request-override'
        ? 'executed with request policy override (not saved)' : null,
    });
  if (!result) throw layerNotFound();
  return { status: 200, body: reclaimBody(result, source) };
}

export async function listRetentionAudits(ctx) {
  await requireLayer(ctx);
  const limit = Number(ctx.query.get('limit') || 50);
  const audits = await ctx.store.listRetentionAudits(
    ctx.key.tenantId, ctx.params.id,
    Number.isFinite(limit) ? limit : 50);
  return { status: 200, body: { data: audits } };
}

/** Route table fragment for app.mjs ROUTES (existing layer scopes). */
export const RETENTION_ROUTES = [
  { method: 'GET', pattern: '/api/v1/layers/:id/snapshot-retention', scope: 'layer:read', handler: getRetentionPolicy },
  { method: 'PUT', pattern: '/api/v1/layers/:id/snapshot-retention', scope: 'layer:write', handler: putRetentionPolicy },
  { method: 'POST', pattern: '/api/v1/layers/:id/snapshot-retention/dry-run', scope: 'layer:read', handler: dryRunRetention },
  { method: 'POST', pattern: '/api/v1/layers/:id/snapshot-retention/execute', scope: 'layer:write', handler: executeRetention },
  { method: 'GET', pattern: '/api/v1/layers/:id/snapshot-retention/audits', scope: 'layer:read', handler: listRetentionAudits },
];
