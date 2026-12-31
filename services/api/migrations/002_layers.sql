-- AtlasForge phase 1 schema: custom layers, features, immutable snapshots,
-- feature history, scenes, icon groups, asset validation status.
--
-- Tenant isolation is enforced primarily in the application query layer
-- (every phase-1 query carries tenant_id; cross-tenant access answers
-- 404). Row-level security below is the backstop, NOT the primary gate:
--   * RLS is ENABLEd but not FORCEd, because in the Compose deployment the
--     API connects as the table owner and owners bypass RLS unless FORCE
--     is set — forcing it without a dedicated non-owner role would lock
--     the API out of its own tables.
--   * The PgStore sets atlasforge.tenant_id (SET LOCAL) inside every
--     phase-1 transaction, so if the deployment switches the API to a
--     non-owner role, these policies immediately enforce the same
--     isolation in the database with no code change.
--   * Policies compare against NULLIF(current_setting(...),'')::uuid, so
--     an unset setting matches no rows for non-owner roles (fail closed).
-- Geometry is WGS84 geometry(Geometry, 4326) per locked decision D1.

-- Assets: display name + 'validated' status for the phase-1 pipeline
-- (magic-byte / reference checks). 'registered' = declared by the tenant,
-- 'validated' = content checks passed, 'rejected' = checks failed.
ALTER TABLE assets ADD COLUMN IF NOT EXISTS name text;
ALTER TABLE assets DROP CONSTRAINT IF EXISTS assets_status_check;
ALTER TABLE assets ADD CONSTRAINT assets_status_check
  CHECK (status IN ('presigned', 'uploaded', 'registered', 'validated', 'rejected'));

CREATE TABLE IF NOT EXISTS layers (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name                     text NOT NULL,
  description              text NOT NULL DEFAULT '',
  geometry_type            text NOT NULL DEFAULT 'mixed'
                           CHECK (geometry_type IN ('point', 'line', 'polygon', 'mixed')),
  schema                   jsonb NOT NULL DEFAULT '{}'::jsonb,
  style                    jsonb NOT NULL DEFAULT '{}'::jsonb,
  status                   text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft')),
  -- Optimistic-lock counter for layer metadata edits (PATCH expectedVersion).
  version                  integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  -- Pointer to the published snapshot version; NULL = never published.
  -- Rollback only moves this pointer; snapshots themselves never change.
  current_snapshot_version integer CHECK (current_snapshot_version IS NULL OR current_snapshot_version >= 1),
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS layers_tenant_idx ON layers(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS layers_schema_gin ON layers USING gin(schema);

CREATE TABLE IF NOT EXISTS features (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  layer_id   uuid NOT NULL REFERENCES layers(id) ON DELETE CASCADE,
  geometry   geometry(Geometry, 4326) NOT NULL CHECK (ST_IsValid(geometry)),
  properties jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Optimistic-lock counter, surfaced to clients as properties._version.
  version    integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS features_geometry_gist ON features USING gist(geometry);
CREATE INDEX IF NOT EXISTS features_layer_idx ON features(layer_id, created_at, id);
CREATE INDEX IF NOT EXISTS features_tenant_idx ON features(tenant_id);
CREATE INDEX IF NOT EXISTS features_properties_gin ON features USING gin(properties);

-- Append-only audit of feature mutations (create/update/delete with the
-- resulting version). feature_id intentionally has no FK so history
-- survives feature deletion; it cascades with the layer/tenant.
CREATE TABLE IF NOT EXISTS feature_history (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  layer_id   uuid NOT NULL REFERENCES layers(id) ON DELETE CASCADE,
  feature_id uuid NOT NULL,
  action     text NOT NULL CHECK (action IN ('create', 'update', 'delete')),
  version    integer NOT NULL,
  geometry   geometry(Geometry, 4326),
  properties jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS feature_history_layer_idx ON feature_history(layer_id, created_at);
CREATE INDEX IF NOT EXISTS feature_history_feature_idx ON feature_history(feature_id, created_at);

-- Immutable published snapshots. content is the frozen FeatureCollection
-- (with _version per feature), aggregate the precomputed grid statistics
-- at publish time, hash the sha256 of the canonical content JSON.
CREATE TABLE IF NOT EXISTS snapshots (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  layer_id      uuid NOT NULL REFERENCES layers(id) ON DELETE CASCADE,
  version       integer NOT NULL CHECK (version >= 1),
  hash          char(64) NOT NULL,
  feature_count integer NOT NULL DEFAULT 0 CHECK (feature_count >= 0),
  note          text,
  schema        jsonb NOT NULL DEFAULT '{}'::jsonb,
  style         jsonb NOT NULL DEFAULT '{}'::jsonb,
  content       jsonb NOT NULL,
  aggregate     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (layer_id, version)
);
CREATE INDEX IF NOT EXISTS snapshots_tenant_idx ON snapshots(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS snapshots_layer_idx ON snapshots(layer_id, version);

-- Snapshot immutability at the database level: UPDATE is always refused.
-- DELETE has no application path; it only happens via layer/tenant
-- cascade, so no delete trigger (a trigger cannot reliably distinguish
-- cascade from direct delete and must not break layer deletion).
CREATE OR REPLACE FUNCTION atlasforge_snapshots_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'snapshots are immutable (id %)', OLD.id USING ERRCODE = 'raise_exception';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS snapshots_immutable_update ON snapshots;
CREATE TRIGGER snapshots_immutable_update
  BEFORE UPDATE ON snapshots
  FOR EACH ROW EXECUTE FUNCTION atlasforge_snapshots_immutable();

-- Scene documents (phase-1 storage stub): one JSON document per
-- (tenant, id), optimistic-lock version, sceneVersion checked in the API.
CREATE TABLE IF NOT EXISTS scenes (
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id         text NOT NULL,
  document   jsonb NOT NULL,
  version    integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS scenes_document_gin ON scenes USING gin(document);

CREATE TABLE IF NOT EXISTS icon_groups (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS icon_group_items (
  group_id   uuid NOT NULL REFERENCES icon_groups(id) ON DELETE CASCADE,
  asset_id   uuid NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, asset_id)
);
CREATE INDEX IF NOT EXISTS icon_group_items_asset_idx ON icon_group_items(asset_id);

-- Row-level security backstop (see header). ENABLE without FORCE.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['layers', 'features', 'feature_history', 'snapshots', 'scenes', 'icon_groups', 'assets']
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

ALTER TABLE icon_group_items ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON icon_group_items;
CREATE POLICY tenant_isolation ON icon_group_items
  USING (EXISTS (
    SELECT 1 FROM icon_groups g
     WHERE g.id = icon_group_items.group_id
       AND g.tenant_id = NULLIF(current_setting('atlasforge.tenant_id', true), '')::uuid))
  WITH CHECK (EXISTS (
    SELECT 1 FROM icon_groups g
     WHERE g.id = icon_group_items.group_id
       AND g.tenant_id = NULLIF(current_setting('atlasforge.tenant_id', true), '')::uuid));
