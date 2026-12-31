-- AtlasForge phase 0 schema.
-- PostGIS is the single data base; geometry is WGS84 (EPSG:4326) per the
-- locked D1 decision (intranet first, WGS84 single package).
-- Access keys are stored ONLY as sha256 hashes. Audit logs never contain
-- plaintext keys or request bodies.
-- Row-level security is intentionally not enabled in phase 0: tenant
-- isolation is enforced in the application query layer (cross-tenant asset
-- access answers 404). RLS is scheduled with the phase-1 layer tables and
-- must be isolation-tested before it is switched on.

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE IF NOT EXISTS tenants (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug       text NOT NULL UNIQUE,
  name       text NOT NULL,
  status     text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS access_keys (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        text NOT NULL DEFAULT 'unnamed',
  key_hash    char(64) NOT NULL UNIQUE,
  key_prefix  text NOT NULL,
  scopes      text[] NOT NULL DEFAULT '{}',
  daily_quota integer NOT NULL DEFAULT 10000 CHECK (daily_quota >= 0),
  enabled     boolean NOT NULL DEFAULT true,
  expires_at  timestamptz,
  revoked_at  timestamptz,
  last_used_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS access_keys_tenant_idx ON access_keys(tenant_id);
CREATE INDEX IF NOT EXISTS access_keys_enabled_idx ON access_keys(enabled) WHERE enabled;

-- Atomic per-key daily quota counters (UTC day). Kept separate from
-- audit_logs so quota checks never race on log inserts.
CREATE TABLE IF NOT EXISTS access_key_usage (
  access_key_id uuid NOT NULL REFERENCES access_keys(id) ON DELETE CASCADE,
  usage_day     date NOT NULL,
  used_count    integer NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  PRIMARY KEY (access_key_id, usage_day)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     uuid REFERENCES tenants(id) ON DELETE SET NULL,
  access_key_id uuid REFERENCES access_keys(id) ON DELETE SET NULL,
  request_id    text NOT NULL,
  method        text NOT NULL,
  path          text NOT NULL,
  scope         text,
  status_code   integer NOT NULL,
  duration_ms   integer NOT NULL DEFAULT 0,
  ip            inet,
  user_agent    text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_logs_created_idx ON audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS audit_logs_key_created_idx ON audit_logs(access_key_id, created_at DESC);
CREATE INDEX IF NOT EXISTS audit_logs_tenant_created_idx ON audit_logs(tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS basemap_packages (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug              text NOT NULL,
  name              text NOT NULL,
  version           text NOT NULL,
  crs               text NOT NULL DEFAULT 'EPSG:4326' CHECK (crs = 'EPSG:4326'),
  format            text NOT NULL DEFAULT 'pmtiles',
  object_key        text,
  tile_url_template text,
  style_url         text,
  bounds            jsonb,
  extent            geometry(Polygon, 4326),
  minzoom           integer CHECK (minzoom BETWEEN 0 AND 24),
  maxzoom           integer CHECK (maxzoom BETWEEN 0 AND 24),
  size_bytes        bigint CHECK (size_bytes IS NULL OR size_bytes >= 0),
  sha256            char(64),
  attribution       text NOT NULL DEFAULT '© OpenStreetMap contributors',
  enabled           boolean NOT NULL DEFAULT true,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (slug, version)
);
CREATE INDEX IF NOT EXISTS basemap_packages_enabled_idx ON basemap_packages(enabled) WHERE enabled;
CREATE INDEX IF NOT EXISTS basemap_packages_extent_gist ON basemap_packages USING gist(extent);

CREATE TABLE IF NOT EXISTS assets (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  access_key_id uuid REFERENCES access_keys(id) ON DELETE SET NULL,
  asset_type    text NOT NULL DEFAULT 'other',
  bucket        text NOT NULL,
  object_key    text NOT NULL UNIQUE,
  content_type  text,
  size_bytes    bigint CHECK (size_bytes IS NULL OR size_bytes >= 0),
  sha256        char(64),
  version       integer NOT NULL DEFAULT 1,
  -- 'presigned' = upload URL issued, object existence NOT yet confirmed.
  -- Content validation (magic bytes, quarantine, SSRF-safe references)
  -- arrives with the phase-1 asset pipeline; phase 0 never marks an
  -- asset as validated.
  status        text NOT NULL DEFAULT 'presigned'
                CHECK (status IN ('presigned', 'uploaded', 'registered', 'rejected')),
  extent        geometry(Polygon, 4326),
  metadata      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS assets_tenant_type_idx ON assets(tenant_id, asset_type);
CREATE INDEX IF NOT EXISTS assets_status_idx ON assets(status);
CREATE INDEX IF NOT EXISTS assets_extent_gist ON assets USING gist(extent);
CREATE INDEX IF NOT EXISTS assets_metadata_gin ON assets USING gin(metadata);
