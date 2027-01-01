-- AtlasForge persist + snapshot-retention schema (子任务A).
--
-- 1. Offline/texture jobs and per-tenant texture enable state move from
--    process memory into PostGIS, so history and toggles survive an API
--    restart. Jobs that were queued/running when the process died are
--    marked 'interrupted' at startup (store-persist.mjs
--    markInterruptedJobs) — the subprocess is gone, so the job is never
--    presented as still running or silently resumed.
-- 2. Snapshot retention: a per-layer policy (keep-latest count and/or
--    max age in days), dry-run/execute reclaim, and an audit row for
--    every reclaim decision. Snapshot content stays immutable: the
--    UPDATE trigger from 002 is untouched, and a new DELETE guard
--    refuses direct deletes while the parent layer exists unless the
--    transaction explicitly opted into the audited retention path
--    (set_config('atlasforge.snapshot_retention','on',true)). Cascade
--    deletes (layer/tenant removal) still work: by the time the
--    snapshot rows are deleted the parent layer row is already gone,
--    which the guard detects and allows.
--
-- Same口径 as 002/003: tenant isolation is enforced primarily in the
-- application query layer (every query carries tenant_id; cross-tenant
-- access answers 404). RLS below is the backstop: ENABLE without FORCE
-- (the Compose API connects as table owner), PgStore sets
-- atlasforge.tenant_id (SET LOCAL) in every tenant transaction, and an
-- unset setting matches no rows for non-owner roles (fail closed). The
-- startup interrupted-job sweep runs outside any tenant transaction and
-- therefore needs the owner/admin connection, exactly like migrations.
-- This file is idempotent (IF NOT EXISTS / DROP ... IF EXISTS).

-- ---- Offline / texture jobs (shared shape, 工具1 + 工具2) ----

CREATE TABLE IF NOT EXISTS offline_jobs (
  id                uuid PRIMARY KEY,
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- Denormalized for display/debugging; tenant_id stays authoritative.
  tenant_slug       text NOT NULL,
  job_type          text NOT NULL CHECK (job_type IN ('offline-map', 'texture')),
  status            text NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued', 'running', 'succeeded',
                                      'failed', 'cancelled', 'interrupted')),
  params            jsonb NOT NULL DEFAULT '{}'::jsonb,
  estimate          jsonb,
  disk_check        jsonb,
  progress          jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Offline jobs log {at, stream, line} objects, texture jobs plain
  -- strings; both are stored verbatim (capped at 1000 entries by the
  -- API, with log_dropped counting what fell off).
  log               jsonb NOT NULL DEFAULT '[]'::jsonb,
  log_dropped       integer NOT NULL DEFAULT 0 CHECK (log_dropped >= 0),
  result            jsonb,
  error             jsonb,
  created_by_key_id uuid REFERENCES access_keys(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  started_at        timestamptz,
  finished_at       timestamptz,
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS offline_jobs_tenant_idx
  ON offline_jobs(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS offline_jobs_tenant_type_idx
  ON offline_jobs(tenant_id, job_type, created_at DESC);
CREATE INDEX IF NOT EXISTS offline_jobs_status_idx
  ON offline_jobs(status) WHERE status IN ('queued', 'running');

-- ---- Texture package enable state (per tenant) ----
-- The registry file (textures.json) stays the package catalogue; this
-- table only records each tenant's enable/disable override over it, so
-- one tenant toggling a package never changes another tenant's view.

CREATE TABLE IF NOT EXISTS texture_package_states (
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  package_id        text NOT NULL,
  enabled           boolean NOT NULL,
  updated_by_key_id uuid REFERENCES access_keys(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, package_id)
);

-- ---- Snapshot retention policy (per layer) ----
-- keep_latest / max_age_days are both nullable: NULL = that criterion
-- is off. Both NULL (or no row) = retention disabled, nothing is ever
-- reclaimed. When both are set a snapshot is a reclaim candidate only
-- when it exceeds BOTH (union of keeps — the safer reading). The
-- layer's current published version is always protected regardless of
-- policy; protect_rollback_target additionally protects the newest
-- version below the current one, and protected_versions pins explicit
-- versions.

CREATE TABLE IF NOT EXISTS snapshot_retention_policies (
  tenant_id              uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  layer_id               uuid NOT NULL REFERENCES layers(id) ON DELETE CASCADE,
  keep_latest            integer CHECK (keep_latest IS NULL OR keep_latest >= 1),
  max_age_days           integer CHECK (max_age_days IS NULL OR max_age_days >= 1),
  protect_rollback_target boolean NOT NULL DEFAULT true,
  protected_versions     integer[] NOT NULL DEFAULT '{}',
  updated_by_key_id      uuid REFERENCES access_keys(id) ON DELETE SET NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, layer_id)
);

-- ---- Snapshot retention audit ----
-- One row per dry-run and per execute, recording the effective policy,
-- the candidate list (with reasons), what was kept (with reasons) and
-- how many snapshots were actually deleted. layer_id intentionally
-- has no FK and layer_name is snapshotted, so the audit survives the
-- layer itself being deleted later.

CREATE TABLE IF NOT EXISTS snapshot_retention_audits (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  layer_id      uuid NOT NULL,
  layer_name    text,
  mode          text NOT NULL CHECK (mode IN ('dry-run', 'execute')),
  policy        jsonb NOT NULL DEFAULT '{}'::jsonb,
  candidates    jsonb NOT NULL DEFAULT '[]'::jsonb,
  kept          jsonb NOT NULL DEFAULT '[]'::jsonb,
  deleted_count integer NOT NULL DEFAULT 0 CHECK (deleted_count >= 0),
  actor_key_id  uuid REFERENCES access_keys(id) ON DELETE SET NULL,
  request_id    text,
  note          text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS snapshot_retention_audits_layer_idx
  ON snapshot_retention_audits(tenant_id, layer_id, created_at DESC);

-- ---- Snapshot DELETE guard (controlled reclaim path only) ----
-- UPDATE remains refused by the 002 trigger. DELETE of a snapshot
-- whose layer still exists is refused unless the transaction set
-- atlasforge.snapshot_retention = 'on' (only the audited retention
-- execute path in store-persist.mjs does this, in the same transaction
-- that writes the audit row). When the layer row is already gone the
-- delete is a layer/tenant cascade and is allowed.

CREATE OR REPLACE FUNCTION atlasforge_snapshots_delete_guard() RETURNS trigger AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM layers WHERE id = OLD.layer_id)
     AND COALESCE(current_setting('atlasforge.snapshot_retention', true), '') <> 'on' THEN
    RAISE EXCEPTION
      'snapshots are immutable (id %): direct DELETE refused; use the audited retention reclaim path or delete the layer',
      OLD.id USING ERRCODE = 'raise_exception';
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS snapshots_delete_guard ON snapshots;
CREATE TRIGGER snapshots_delete_guard
  BEFORE DELETE ON snapshots
  FOR EACH ROW EXECUTE FUNCTION atlasforge_snapshots_delete_guard();

-- Row-level security backstop (see header). ENABLE without FORCE.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['offline_jobs', 'texture_package_states',
                           'snapshot_retention_policies',
                           'snapshot_retention_audits']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I '
      || 'USING (tenant_id = NULLIF(current_setting(''atlasforge.tenant_id'', true), '''')::uuid) '
      || 'WITH CHECK (tenant_id = NULLIF(current_setting(''atlasforge.tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END $$;
