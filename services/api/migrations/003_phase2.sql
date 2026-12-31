-- AtlasForge phase 2 schema: topology road networks, geofences + state
-- machine, tracks/track points/events, rich-resource categories and
-- resources.
--
-- Same口径 as 002: tenant isolation is enforced primarily in the
-- application query layer (every query carries tenant_id; cross-tenant
-- access answers 404). RLS below is the backstop: ENABLE without FORCE
-- (the Compose API connects as table owner), PgStore sets
-- atlasforge.tenant_id (SET LOCAL) in every transaction, and an unset
-- setting matches no rows for non-owner roles (fail closed).
-- Geometry is WGS84 geometry(Geometry, 4326) per locked decision D1.
-- Ids are text (client slug or server uuid) scoped by tenant, hence
-- composite primary keys (tenant_id, id) and composite foreign keys.
-- This file is idempotent (IF NOT EXISTS / DROP POLICY IF EXISTS).
--
-- Road networks are stored whole per version (nodes + edges): the
-- deployed PostGIS image has no pgRouting/H3 extension (postgis 3.4.3
-- only, verified on the VPS), so routing/isochrone run a backend
-- Dijkstra over these tables; PostGIS still does topology predicates,
-- buffers, unions and geofence classification (ST_Covers/ST_Distance).

-- ---- Road networks ----

CREATE TABLE IF NOT EXISTS road_networks (
  tenant_id          uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id                 text NOT NULL,
  name               text NOT NULL,
  -- Provenance declared by the uploader (e.g. "OSM extract 2026-12",
  -- "hand-drawn"); NULL = not declared, never invented by the server.
  source             text,
  edge_count         integer NOT NULL DEFAULT 0 CHECK (edge_count >= 0),
  node_count         integer NOT NULL DEFAULT 0 CHECK (node_count >= 0),
  -- Undirected connected components over the snapped graph; a count > 1
  -- means parts of the network cannot route to each other (明示).
  component_count    integer NOT NULL DEFAULT 0 CHECK (component_count >= 0),
  isolated_edge_count integer NOT NULL DEFAULT 0 CHECK (isolated_edge_count >= 0),
  bbox               jsonb,
  note               text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS road_networks_tenant_idx
  ON road_networks(tenant_id, created_at);

CREATE TABLE IF NOT EXISTS road_nodes (
  tenant_id  uuid NOT NULL,
  network_id text NOT NULL,
  id         text NOT NULL,
  position   geometry(Point, 4326) NOT NULL,
  PRIMARY KEY (tenant_id, network_id, id),
  FOREIGN KEY (tenant_id, network_id)
    REFERENCES road_networks(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS road_nodes_position_gist
  ON road_nodes USING gist(position);

CREATE TABLE IF NOT EXISTS road_edges (
  tenant_id        uuid NOT NULL,
  network_id       text NOT NULL,
  id               text NOT NULL,
  source_node      text NOT NULL,
  target_node      text NOT NULL,
  geometry         geometry(LineString, 4326) NOT NULL CHECK (ST_IsValid(geometry)),
  name             text,
  length_meters    double precision NOT NULL CHECK (length_meters > 0),
  -- Static traversal estimate: declared durationSeconds, else cost
  -- (seconds-equivalent), else length / speedKmh (default 30 km/h).
  -- cost mirrors duration_seconds as the Dijkstra weight.
  duration_seconds double precision NOT NULL CHECK (duration_seconds > 0),
  cost             double precision NOT NULL CHECK (cost > 0),
  oneway           boolean NOT NULL DEFAULT false,
  properties       jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, network_id, id),
  FOREIGN KEY (tenant_id, network_id)
    REFERENCES road_networks(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, network_id, source_node)
    REFERENCES road_nodes(tenant_id, network_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, network_id, target_node)
    REFERENCES road_nodes(tenant_id, network_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS road_edges_geometry_gist
  ON road_edges USING gist(geometry);
CREATE INDEX IF NOT EXISTS road_edges_network_idx
  ON road_edges(tenant_id, network_id);
CREATE INDEX IF NOT EXISTS road_edges_properties_gin
  ON road_edges USING gin(properties);

-- ---- Geofences + state machine ----

CREATE TABLE IF NOT EXISTS geofences (
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id                text NOT NULL,
  name              text NOT NULL,
  geometry          geometry(Geometry, 4326) NOT NULL
                    CHECK (ST_IsValid(geometry)
                           AND ST_GeometryType(geometry)
                               IN ('ST_Polygon', 'ST_MultiPolygon')),
  -- Enter requires this depth inside; exit requires this distance
  -- outside. 0 disables hysteresis.
  hysteresis_meters double precision NOT NULL DEFAULT 10
                    CHECK (hysteresis_meters >= 0),
  -- A transition must be observed for this many seconds of sample time
  -- before enter/exit fires (sampling-driven, no wall-clock timer).
  min_dwell_seconds double precision NOT NULL DEFAULT 0
                    CHECK (min_dwell_seconds >= 0),
  enabled           boolean NOT NULL DEFAULT true,
  version           integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS geofences_geometry_gist
  ON geofences USING gist(geometry);
CREATE INDEX IF NOT EXISTS geofences_tenant_idx
  ON geofences(tenant_id, created_at);

-- ---- Tracks ----

CREATE TABLE IF NOT EXISTS tracks (
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id            text NOT NULL,
  name          text,
  subject_id    text,
  point_count   bigint NOT NULL DEFAULT 0 CHECK (point_count >= 0),
  last_position geometry(Point, 4326),
  last_at       timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS tracks_tenant_idx ON tracks(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS tracks_last_position_gist
  ON tracks USING gist(last_position);

-- Real reported samples only. Positions are never interpolated between
-- samples; gaps are measured from `at` deltas at read/ingest time.
CREATE TABLE IF NOT EXISTS track_points (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       uuid NOT NULL,
  track_id        text NOT NULL,
  position        geometry(Point, 4326) NOT NULL,
  at              timestamptz NOT NULL,
  accuracy_meters double precision CHECK (accuracy_meters IS NULL OR accuracy_meters >= 0),
  source          text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, track_id)
    REFERENCES tracks(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS track_points_track_at_idx
  ON track_points(tenant_id, track_id, at, id);
CREATE INDEX IF NOT EXISTS track_points_position_gist
  ON track_points USING gist(position);

-- Persisted per (track, geofence) state: a restart resumes from the
-- confirmed status and never re-emits enter/exit. pending_* carries an
-- in-progress dwell transition across restarts too.
CREATE TABLE IF NOT EXISTS geofence_states (
  tenant_id       uuid NOT NULL,
  track_id        text NOT NULL,
  geofence_id     text NOT NULL,
  status          text NOT NULL DEFAULT 'unknown'
                  CHECK (status IN ('unknown', 'inside', 'outside')),
  pending_status  text CHECK (pending_status IN ('inside', 'outside')),
  pending_since   timestamptz,
  last_sample_at  timestamptz,
  last_position   geometry(Point, 4326),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, track_id, geofence_id),
  FOREIGN KEY (tenant_id, track_id)
    REFERENCES tracks(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, geofence_id)
    REFERENCES geofences(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS geofence_states_geofence_idx
  ON geofence_states(tenant_id, geofence_id);

-- Geofence events. 'uncertain' = the fence was crossed during a
-- sampling gap longer than the threshold; the crossing time is unknown
-- and is not fabricated. geofence_id intentionally has no FK: deleting
-- a geofence keeps its event history with geofence_id nulled by the
-- application and geofence_name as the readable snapshot.
CREATE TABLE IF NOT EXISTS events (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  track_id      text NOT NULL,
  geofence_id   text,
  geofence_name text,
  type          text NOT NULL CHECK (type IN ('enter', 'exit', 'uncertain')),
  at            timestamptz NOT NULL,
  position      geometry(Point, 4326) NOT NULL,
  -- fromStatus/toStatus/since/gapSeconds/reason/note as applicable.
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, track_id)
    REFERENCES tracks(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS events_tenant_id_idx ON events(tenant_id, id);
CREATE INDEX IF NOT EXISTS events_track_idx ON events(tenant_id, track_id, id);
CREATE INDEX IF NOT EXISTS events_geofence_idx ON events(tenant_id, geofence_id, id);
CREATE INDEX IF NOT EXISTS events_at_idx ON events(tenant_id, at);
CREATE INDEX IF NOT EXISTS events_payload_gin ON events USING gin(payload);
CREATE INDEX IF NOT EXISTS events_position_gist ON events USING gist(position);

-- ---- Rich resources ----

CREATE TABLE IF NOT EXISTS resource_categories (
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- Slug id, unique per tenant (hotel/scenic/... or custom).
  id          text NOT NULL,
  name        text NOT NULL,
  -- [{name, label, type, required, options?}] field schema.
  fields      jsonb NOT NULL DEFAULT '[]'::jsonb,
  icon        text,
  detail_card jsonb,
  filters     jsonb,
  version     integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS resource_categories_tenant_idx
  ON resource_categories(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS resource_categories_fields_gin
  ON resource_categories USING gin(fields);

CREATE TABLE IF NOT EXISTS resources (
  tenant_id   uuid NOT NULL,
  id          text NOT NULL,
  category_id text NOT NULL,
  name        text NOT NULL,
  position    geometry(Point, 4326) NOT NULL,
  -- Optional richer geometry (building footprint etc.); position stays
  -- the canonical point for bbox/nearest-style queries.
  geometry    geometry(Geometry, 4326) CHECK (geometry IS NULL OR ST_IsValid(geometry)),
  properties  jsonb NOT NULL DEFAULT '{}'::jsonb,
  version     integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, category_id)
    REFERENCES resource_categories(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS resources_position_gist
  ON resources USING gist(position);
CREATE INDEX IF NOT EXISTS resources_geometry_gist
  ON resources USING gist(geometry);
CREATE INDEX IF NOT EXISTS resources_category_idx
  ON resources(tenant_id, category_id, created_at, id);
CREATE INDEX IF NOT EXISTS resources_properties_gin
  ON resources USING gin(properties);

-- Row-level security backstop (see header). ENABLE without FORCE.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'road_networks', 'road_nodes', 'road_edges',
    'geofences', 'geofence_states', 'tracks', 'track_points', 'events',
    'resource_categories', 'resources'
  ]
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
