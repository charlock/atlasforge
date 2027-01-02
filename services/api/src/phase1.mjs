import { createHash } from 'node:crypto';
import { HttpError } from './errors.mjs';
import { isPlainObject, validateGeometry, validatePropertiesAgainstSchema } from './geo.mjs';
import { featureToGeoJson } from './store.mjs';

/**
 * Phase-1 data-service handlers: layers, features, import/export,
 * immutable snapshots, statistical aggregation, asset registration +
 * content validation, icon groups, scene storage.
 *
 * Contract (docs/API.md): success bodies are {data: ...} (list-features
 * adds meta), errors are the unified {code, message, requestId, details}.
 * Cross-tenant access always answers 404 so existence is never leaked.
 * Optimistic locking: expectedVersion is optional on writes; when sent
 * it must match the current version or the write is refused with 409.
 */

const GEOMETRY_KINDS = ['point', 'line', 'polygon', 'mixed'];
const MAX_FEATURES_PER_REQUEST = 10000;
const VALIDATION_MAX_BYTES = 64 * 1024 * 1024;

const notFound = (code, message) => new HttpError(404, code, message);
const layerNotFound = () => notFound('LAYER_NOT_FOUND', 'Layer not found.');

function requireName(body, field = 'name') {
  const name = body?.[field];
  if (typeof name !== 'string' || name.trim() === '' || name.length > 200) {
    throw new HttpError(422, 'INVALID_NAME', `${field} must be a non-empty string of at most 200 characters.`);
  }
  return name;
}

function optionalObject(body, field) {
  const value = body?.[field];
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw new HttpError(422, 'INVALID_FIELD', `${field} must be a JSON object.`);
  }
  return value;
}

function optionalExpectedVersion(body) {
  const value = body?.expectedVersion;
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || value < 0) {
    throw new HttpError(422, 'INVALID_EXPECTED_VERSION', 'expectedVersion must be a non-negative integer.');
  }
  return value;
}

// ---- Layers ----

export async function createLayer(ctx) {
  const body = ctx.body ?? {};
  const name = requireName(body);
  const geometryType = body.geometryType ?? 'mixed';
  if (!GEOMETRY_KINDS.includes(geometryType)) {
    throw new HttpError(422, 'INVALID_GEOMETRY_TYPE',
      `geometryType must be one of: ${GEOMETRY_KINDS.join(', ')}.`);
  }
  if (body.description !== undefined && typeof body.description !== 'string') {
    throw new HttpError(422, 'INVALID_FIELD', 'description must be a string.');
  }
  const layer = await ctx.store.createLayer({
    tenantId: ctx.key.tenantId,
    name,
    description: body.description ?? '',
    geometryType,
    schema: optionalObject(body, 'schema') ?? {},
    style: optionalObject(body, 'style') ?? {},
  });
  return { status: 201, body: { data: layer } };
}

export async function listLayers(ctx) {
  return { status: 200, body: { data: await ctx.store.listLayers(ctx.key.tenantId) } };
}

export async function getLayer(ctx) {
  const layer = await ctx.store.getLayer(ctx.key.tenantId, ctx.params.id);
  if (!layer) throw layerNotFound();
  return { status: 200, body: { data: layer } };
}

export async function updateLayer(ctx) {
  const body = ctx.body ?? {};
  if (body.geometryType !== undefined) {
    const current = await ctx.store.getLayer(ctx.key.tenantId, ctx.params.id);
    if (!current) throw layerNotFound();
    if (body.geometryType !== current.geometryType) {
      throw new HttpError(422, 'GEOMETRY_TYPE_IMMUTABLE',
        'geometryType cannot be changed after layer creation; create a new layer instead.');
    }
  }
  const patch = {};
  if (body.name !== undefined) patch.name = requireName(body);
  if (body.description !== undefined) {
    if (typeof body.description !== 'string') {
      throw new HttpError(422, 'INVALID_FIELD', 'description must be a string.');
    }
    patch.description = body.description;
  }
  const schema = optionalObject(body, 'schema');
  if (schema !== undefined) patch.schema = schema;
  const style = optionalObject(body, 'style');
  if (style !== undefined) patch.style = style;
  const result = await ctx.store.updateLayer(
    ctx.key.tenantId, ctx.params.id, patch, optionalExpectedVersion(body),
  );
  if (!result) throw layerNotFound();
  if (result.conflict) {
    throw new HttpError(409, 'LAYER_VERSION_CONFLICT',
      'Layer was modified since the version you based this edit on; reload and retry.',
      { currentVersion: result.currentVersion });
  }
  return { status: 200, body: { data: result.layer } };
}

export async function deleteLayer(ctx) {
  const deleted = await ctx.store.deleteLayer(ctx.key.tenantId, ctx.params.id);
  if (!deleted) throw layerNotFound();
  return { status: 200, body: { data: { id: ctx.params.id, deleted: true } } };
}

// ---- Features ----

function parseBbox(raw) {
  if (!raw) return null;
  const parts = raw.split(',').map((p) => Number(p.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n)) ||
      parts[0] < -180 || parts[2] > 180 || parts[1] < -90 || parts[3] > 90 ||
      parts[0] > parts[2] || parts[1] > parts[3]) {
    throw new HttpError(422, 'INVALID_BBOX',
      'bbox must be "minLng,minLat,maxLng,maxLat" within WGS84 ranges, min <= max.');
  }
  return parts;
}

function parseLimitOffset(query) {
  const rawLimit = query.get('limit');
  const rawOffset = query.get('offset');
  const limit = rawLimit === null ? 1000 : Number(rawLimit);
  const offset = rawOffset === null ? 0 : Number(rawOffset);
  if (!Number.isInteger(limit) || limit < 1 || limit > 10000) {
    throw new HttpError(422, 'INVALID_PAGINATION', 'limit must be an integer between 1 and 10000.');
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new HttpError(422, 'INVALID_PAGINATION', 'offset must be a non-negative integer.');
  }
  return { limit, offset };
}

export async function listFeatures(ctx) {
  const bbox = parseBbox(ctx.query.get('bbox'));
  const { limit, offset } = parseLimitOffset(ctx.query);
  const result = await ctx.store.listFeatures(ctx.key.tenantId, ctx.params.id, { bbox, limit, offset });
  if (!result) throw layerNotFound();
  const features = result.features.map(featureToGeoJson);
  return {
    status: 200,
    body: {
      data: { type: 'FeatureCollection', features },
      meta: {
        total: result.total,
        returned: features.length,
        truncated: offset + features.length < result.total,
      },
    },
  };
}

/** Accept {features:[...]}, a FeatureCollection, or a single Feature. */
function extractFeatureList(body) {
  if (!isPlainObject(body)) {
    throw new HttpError(422, 'INVALID_FEATURES',
      'Body must be {features: [...]}, a GeoJSON FeatureCollection, or a single Feature.');
  }
  if (Array.isArray(body.features)) return body.features;
  if (body.type === 'Feature') return [body];
  if (body.type === 'FeatureCollection') {
    throw new HttpError(422, 'INVALID_FEATURES', 'FeatureCollection.features must be an array.');
  }
  throw new HttpError(422, 'INVALID_FEATURES',
    'Body must be {features: [...]}, a GeoJSON FeatureCollection, or a single Feature.');
}

function cleanProperties(raw, index) {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) {
    throw new HttpError(422, 'INVALID_FEATURE',
      `Feature at index ${index}: properties must be a JSON object.`, { index });
  }
  const { _version, ...rest } = raw; // server-managed, never client-set
  return rest;
}

/** Validate a batch against the layer; returns store-ready features. */
function validateFeatureBatch(layer, features) {
  if (features.length === 0) {
    throw new HttpError(422, 'INVALID_FEATURES', 'At least one feature is required.');
  }
  if (features.length > MAX_FEATURES_PER_REQUEST) {
    throw new HttpError(422, 'TOO_MANY_FEATURES',
      `At most ${MAX_FEATURES_PER_REQUEST} features per request (got ${features.length}); split the import.`,
      { limit: MAX_FEATURES_PER_REQUEST, received: features.length });
  }
  return features.map((feature, index) => {
    if (!isPlainObject(feature) || feature.type !== 'Feature') {
      throw new HttpError(422, 'INVALID_FEATURE',
        `Feature at index ${index} must be a GeoJSON Feature object.`, { index });
    }
    const geometryError = validateGeometry(feature.geometry, layer.geometryType);
    if (geometryError) {
      throw new HttpError(422, 'INVALID_GEOMETRY',
        `Feature at index ${index}: ${geometryError}.`, { index });
    }
    const properties = cleanProperties(feature.properties, index);
    const { missing, typeErrors } = validatePropertiesAgainstSchema(layer.schema, properties);
    if (missing.length || typeErrors.length) {
      throw new HttpError(422, 'SCHEMA_VALIDATION',
        `Feature at index ${index} does not satisfy the layer schema.`,
        { index, missing, typeErrors });
    }
    return { geometry: feature.geometry, properties };
  });
}

async function insertFeatures(ctx, layerId, extractRawFeatures) {
  // Layer existence first: cross-tenant writes answer 404 regardless of
  // how malformed the body is (no existence oracle via validation order).
  const layer = await ctx.store.getLayer(ctx.key.tenantId, layerId);
  if (!layer) throw layerNotFound();
  const validated = validateFeatureBatch(layer, extractRawFeatures());
  const created = await ctx.store.createFeatures(ctx.key.tenantId, layerId, validated);
  if (!created) throw layerNotFound();
  return {
    status: 201,
    body: {
      data: {
        created: created.map((f) => f.id),
        features: { type: 'FeatureCollection', features: created.map(featureToGeoJson) },
      },
    },
  };
}

export async function createFeatures(ctx) {
  return insertFeatures(ctx, ctx.params.id, () => extractFeatureList(ctx.body));
}

export async function importFeatures(ctx) {
  const body = ctx.body ?? {};
  const geojson = isPlainObject(body.geojson) ? body.geojson : body;
  return insertFeatures(ctx, ctx.params.id, () => extractFeatureList(geojson));
}

export async function exportFeatures(ctx) {
  const layer = await ctx.store.getLayer(ctx.key.tenantId, ctx.params.id);
  if (!layer) throw layerNotFound();
  const result = await ctx.store.listFeatures(
    ctx.key.tenantId, ctx.params.id, { bbox: null, limit: Number.MAX_SAFE_INTEGER, offset: 0 },
  );
  if (!result) throw layerNotFound();
  const features = result.features.map(featureToGeoJson);
  return {
    status: 200,
    body: {
      data: { type: 'FeatureCollection', features },
      meta: { total: result.total, returned: features.length, truncated: false },
    },
  };
}

export async function updateFeature(ctx) {
  const body = ctx.body ?? {};
  const layer = await ctx.store.getLayer(ctx.key.tenantId, ctx.params.id);
  if (!layer) throw layerNotFound();
  const patch = {};
  if (body.geometry !== undefined) {
    const geometryError = validateGeometry(body.geometry, layer.geometryType);
    if (geometryError) {
      throw new HttpError(422, 'INVALID_GEOMETRY', `${geometryError}.`);
    }
    patch.geometry = body.geometry;
  }
  const expectedVersion = optionalExpectedVersion(body);
  if (body.properties !== undefined) {
    // PATCH merges properties shallowly; validate the merged result
    // against the schema before writing (unless the version is already
    // stale, in which case the store's 409 takes precedence).
    patch.properties = cleanProperties(body.properties, 0);
    const current = await ctx.store.getFeature(ctx.key.tenantId, ctx.params.id, ctx.params.featureId);
    if (!current) throw notFound('FEATURE_NOT_FOUND', 'Feature not found.');
    if (expectedVersion === undefined || expectedVersion === current.version) {
      const { missing, typeErrors } = validatePropertiesAgainstSchema(
        layer.schema, { ...current.properties, ...patch.properties },
      );
      if (missing.length || typeErrors.length) {
        throw new HttpError(422, 'SCHEMA_VALIDATION',
          'Updated properties do not satisfy the layer schema.',
          { missing, typeErrors });
      }
    }
  }
  if (patch.geometry === undefined && patch.properties === undefined) {
    throw new HttpError(422, 'EMPTY_PATCH', 'Provide geometry and/or properties to update.');
  }
  const result = await ctx.store.updateFeature(
    ctx.key.tenantId, ctx.params.id, ctx.params.featureId, patch, expectedVersion,
  );
  if (!result) throw notFound('FEATURE_NOT_FOUND', 'Feature not found.');
  if (result.conflict) {
    throw new HttpError(409, 'FEATURE_VERSION_CONFLICT',
      'Feature was modified since the version you based this edit on; reload and retry.',
      { currentVersion: result.currentVersion });
  }
  return { status: 200, body: { data: featureToGeoJson(result.feature) } };
}

export async function deleteFeature(ctx) {
  const fromQuery = ctx.query.get('expectedVersion');
  const expectedVersion = fromQuery !== null
    ? optionalExpectedVersion({ expectedVersion: Number(fromQuery) })
    : optionalExpectedVersion(ctx.body ?? {});
  const result = await ctx.store.deleteFeature(
    ctx.key.tenantId, ctx.params.id, ctx.params.featureId, expectedVersion,
  );
  if (!result) throw notFound('FEATURE_NOT_FOUND', 'Feature not found.');
  if (result.conflict) {
    throw new HttpError(409, 'FEATURE_VERSION_CONFLICT',
      'Feature was modified since the version you based this delete on; reload and retry.',
      { currentVersion: result.currentVersion });
  }
  return { status: 200, body: { data: { id: ctx.params.featureId, deleted: true } } };
}

// ---- Snapshots ----

export async function publishSnapshot(ctx) {
  const layer = await ctx.store.getLayer(ctx.key.tenantId, ctx.params.id);
  if (!layer) throw layerNotFound();
  const note = ctx.body?.note;
  if (note !== undefined && note !== null && typeof note !== 'string') {
    throw new HttpError(422, 'INVALID_FIELD', 'note must be a string.');
  }
  const snapshot = await ctx.store.publishSnapshot(
    ctx.key.tenantId, ctx.params.id, { note: note ?? null },
  );
  if (!snapshot) throw layerNotFound();
  return { status: 201, body: { data: snapshot } };
}

export async function listSnapshots(ctx) {
  const snapshots = await ctx.store.listSnapshots(ctx.key.tenantId, ctx.params.id);
  if (!snapshots) throw layerNotFound();
  return { status: 200, body: { data: snapshots } };
}

export async function getSnapshot(ctx) {
  const snapshot = await ctx.store.getSnapshot(ctx.key.tenantId, ctx.params.id);
  if (!snapshot) throw notFound('SNAPSHOT_NOT_FOUND', 'Snapshot not found.');
  return { status: 200, body: { data: snapshot } };
}

export async function rollbackSnapshot(ctx) {
  const layer = await ctx.store.getLayer(ctx.key.tenantId, ctx.params.id);
  if (!layer) throw layerNotFound();
  const version = ctx.body?.version;
  if (!Number.isInteger(version) || version < 1) {
    throw new HttpError(422, 'INVALID_VERSION', 'version must be a positive integer snapshot version.');
  }
  const result = await ctx.store.rollbackSnapshot(ctx.key.tenantId, ctx.params.id, version);
  if (!result) throw layerNotFound();
  if (result.snapshotNotFound) {
    throw notFound('SNAPSHOT_NOT_FOUND', `Snapshot version ${version} not found for this layer.`);
  }
  return { status: 200, body: { data: result.layer } };
}

// ---- Aggregation ----

function boundedNumber(value, fallback, min, max, field) {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new HttpError(422, 'INVALID_AGGREGATE_PARAMS',
      `${field} must be a number between ${min} and ${max}.`);
  }
  return n;
}

export async function aggregate(ctx) {
  const body = ctx.body ?? {};
  if (typeof body.layerId !== 'string' || body.layerId === '') {
    throw new HttpError(422, 'INVALID_LAYER_ID', 'layerId is required.');
  }
  const method = body.method;
  if (!['grid', 'dbscan', 'h3'].includes(method)) {
    throw new HttpError(422, 'INVALID_AGGREGATE_METHOD', 'method must be "grid", "dbscan" or "h3".');
  }
  const cellSizeMeters = boundedNumber(body.cellSizeMeters, 1000, 10, 100000, 'cellSizeMeters');
  const epsMeters = boundedNumber(body.epsMeters, 500, 1, 100000, 'epsMeters');
  const minPointsRaw = boundedNumber(body.minPoints, 3, 1, 1000, 'minPoints');
  if (!Number.isInteger(minPointsRaw)) {
    throw new HttpError(422, 'INVALID_AGGREGATE_PARAMS', 'minPoints must be an integer.');
  }
  const resolutionRaw = boundedNumber(body.resolution, 9, 0, 15, 'resolution');
  if (!Number.isInteger(resolutionRaw)) {
    throw new HttpError(422, 'INVALID_AGGREGATE_PARAMS', 'resolution must be an integer.');
  }
  const result = await ctx.store.aggregateLayer(ctx.key.tenantId, body.layerId, {
    method, cellSizeMeters, epsMeters, minPoints: minPointsRaw,
    resolution: resolutionRaw,
  });
  if (!result) throw layerNotFound();
  const production = ctx.store.mode === 'postgres';
  const h3Note = method === 'h3'
    ? 'H3 hexagon aggregation (h3-js, Apache-2.0) over feature centroids ' +
      'at the requested resolution; each cluster carries its H3 cell id and ' +
      'boundary polygon. Computed in the application layer over centroids ' +
      '(PostGIS h3-pg extension is not in the pinned image), same centroid ' +
      'definition as grid/dbscan. '
    : '';
  const note = h3Note + (production
    ? 'Backend statistical aggregation in PostGIS (ST_ClusterDBSCAN for dbscan, ' +
      'ST_SnapToGrid grid for grid) over feature centroids in Web-Mercator metres; ' +
      'this is the statistical source of truth. Frontend supercluster is display-only. ' +
      'DBSCAN noise points are excluded from clusters and counted in noiseCount.'
    : 'Dev-memory mode: JS equivalent of the PostGIS definition (ST_ClusterDBSCAN / ' +
      'ST_SnapToGrid grid over feature centroids in Web-Mercator metres); production ' +
      'runs the same definition in PostGIS. Frontend supercluster is display-only. ' +
      'DBSCAN noise points are excluded from clusters and counted in noiseCount.');
  return {
    status: 200,
    body: {
      data: {
        method,
        layerId: body.layerId,
        totalFeatures: result.totalFeatures,
        clusters: result.clusters,
        noiseCount: result.noiseCount,
        ...(method === 'grid' ? { cellSizeMeters }
          : method === 'h3' ? { resolution: resolutionRaw }
          : { epsMeters, minPoints: minPointsRaw }),
        note,
      },
    },
  };
}

// ---- Assets ----

const REGISTERABLE_ASSET_TYPES = ['icon', 'gltf'];

export async function listAssets(ctx) {
  const assets = await ctx.store.listAssets(ctx.key.tenantId, {
    assetType: ctx.query.get('assetType') || undefined,
    status: ctx.query.get('status') || undefined,
    group: ctx.query.get('group') || undefined,
  });
  return { status: 200, body: { data: assets } };
}

export async function registerAsset(ctx) {
  const body = ctx.body ?? {};
  if (!REGISTERABLE_ASSET_TYPES.includes(body.assetType)) {
    throw new HttpError(422, 'INVALID_ASSET_TYPE',
      `assetType must be one of: ${REGISTERABLE_ASSET_TYPES.join(', ')} for registration.`);
  }
  const name = requireName(body);
  const objectKey = body.objectKey;
  if (typeof objectKey !== 'string' || objectKey === '' || objectKey.length > 512 ||
      objectKey.startsWith('/') || objectKey.includes('\\') ||
      objectKey.split('/').includes('..') || objectKey.includes('\0')) {
    throw new HttpError(422, 'INVALID_OBJECT_KEY',
      'objectKey is empty, too long, or contains illegal path segments.');
  }
  const tenantPrefix = `tenants/${ctx.key.tenantSlug}/`;
  if (!objectKey.startsWith(tenantPrefix)) {
    // Cross-tenant keys answer 404 so other tenants' namespaces stay hidden.
    throw notFound('ASSET_NOT_FOUND', 'Asset not found.');
  }
  const metadata = optionalObject(body, 'metadata') ?? {};
  const asset = await ctx.store.registerAsset({
    tenantId: ctx.key.tenantId,
    accessKeyId: ctx.key.id,
    assetType: body.assetType,
    name,
    objectKey,
    bucket: ctx.config.s3.bucket,
    contentType: typeof body.contentType === 'string' ? body.contentType : undefined,
    metadata,
  });
  if (!asset) throw notFound('ASSET_NOT_FOUND', 'Asset not found.');
  return {
    status: 201,
    body: {
      data: {
        ...asset,
        note: 'Registered only: the object content has not been validated yet. ' +
          'Call POST /api/v1/assets/:id/validate to run magic-byte and reference checks.',
      },
    },
  };
}

export async function getAsset(ctx) {
  const asset = await ctx.store.getAsset(ctx.key.tenantId, ctx.params.id);
  if (!asset) throw notFound('ASSET_NOT_FOUND', 'Asset not found.');
  return { status: 200, body: { data: asset } };
}

export async function downloadAsset(ctx) {
  const asset = await ctx.store.getAsset(ctx.key.tenantId, ctx.params.id);
  if (!asset) throw notFound('ASSET_NOT_FOUND', 'Asset not found.');
  if (asset.status === 'rejected') {
    throw new HttpError(403, 'ASSET_REJECTED',
      'This asset failed content validation and is not downloadable.');
  }
  const signed = await ctx.storage.presign({
    method: 'GET', key: asset.objectKey,
    expiresSeconds: ctx.query.get('expiresSeconds')
      ? Number(ctx.query.get('expiresSeconds')) : undefined,
  });
  return {
    status: 200,
    body: {
      data: {
        url: signed.url, method: 'GET', key: asset.objectKey, bucket: asset.bucket,
        expiresAt: signed.expiresAt, expiresIn: signed.expiresIn,
        assetId: asset.id, assetStatus: asset.status,
      },
    },
  };
}

/** External-reference check for glTF buffers/images URIs. data: URIs and
 *  plain relative sibling filenames are allowed (the sibling file itself
 *  is not fetched); anything absolute or network-addressed is refused so
 *  a model can never make clients/servers call out (SSRF / intranet). */
function checkGltfUri(uri, where) {
  if (typeof uri !== 'string' || uri === '') return null; // embedded (GLB) buffer
  if (uri.startsWith('data:')) return null;
  if (/^(https?|file|ftp|ws|wss):/i.test(uri) || uri.startsWith('//') ||
      uri.startsWith('/') || uri.includes('\\') ||
      uri.split('/').includes('..')) {
    return `${where} uri "${uri}" is an external/absolute reference and is refused; ` +
      'embed resources (data: URI / GLB) or use a plain relative sibling filename';
  }
  return null;
}

function checkGltfDocument(doc) {
  if (!isPlainObject(doc) || !isPlainObject(doc.asset) ||
      typeof doc.asset.version !== 'string') {
    return { error: 'glTF JSON must contain asset.version' };
  }
  const warnings = [];
  for (const [kind, items] of [['buffers', doc.buffers], ['images', doc.images]]) {
    if (!Array.isArray(items)) continue;
    for (let i = 0; i < items.length; i += 1) {
      const uri = items[i]?.uri;
      const err = checkGltfUri(uri, `${kind}[${i}]`);
      if (err) return { error: err };
      if (typeof uri === 'string' && uri !== '' && !uri.startsWith('data:')) {
        warnings.push(`${kind}[${i}] references relative file "${uri}"; ` +
          'its existence/content was not validated');
      }
    }
  }
  return { format: 'gltf-json', warnings };
}

function validateIconBytes(bytes) {
  if (bytes.length >= 8 &&
      bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { format: 'png', contentType: 'image/png' };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { format: 'jpeg', contentType: 'image/jpeg' };
  }
  if (bytes.length >= 12 &&
      bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
      bytes.subarray(8, 12).toString('latin1') === 'WEBP') {
    return { format: 'webp', contentType: 'image/webp' };
  }
  if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('latin1'))) {
    return { format: 'gif', contentType: 'image/gif' };
  }
  const text = bytes.subarray(0, 65536).toString('utf8').trimStart();
  if ((text.startsWith('<svg') || text.startsWith('<?xml')) && text.includes('<svg')) {
    if (/<script[\s>]/i.test(text)) {
      return { error: 'SVG contains a <script> element and is refused' };
    }
    if (/(?:href|src)\s*=\s*["']\s*(?:https?:)?\/\//i.test(text)) {
      return { error: 'SVG references an external resource (href/src to http(s) or protocol-relative URL) and is refused' };
    }
    return { format: 'svg', contentType: 'image/svg+xml' };
  }
  return { error: 'icon content is not PNG, JPEG, WebP, GIF, or SVG (magic-byte check failed)' };
}

function validateGltfBytes(bytes) {
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'glTF') {
    const version = bytes.readUInt32LE(4);
    const declaredLength = bytes.readUInt32LE(8);
    if (version !== 2) return { error: `GLB version ${version} is not supported (expected 2)` };
    if (declaredLength !== bytes.length) {
      return { error: `GLB declared length ${declaredLength} does not match object size ${bytes.length}` };
    }
    // First chunk must be the JSON chunk; run the same reference checks.
    if (bytes.length < 20) return { error: 'GLB is truncated (missing JSON chunk header)' };
    const chunkLength = bytes.readUInt32LE(12);
    const chunkType = bytes.subarray(16, 20).toString('latin1');
    if (chunkType !== 'JSON') return { error: 'GLB first chunk is not the JSON chunk' };
    let doc;
    try {
      doc = JSON.parse(bytes.subarray(20, 20 + chunkLength).toString('utf8'));
    } catch {
      return { error: 'GLB JSON chunk is not valid JSON' };
    }
    const checked = checkGltfDocument(doc);
    if (checked.error) return checked;
    return { format: 'glb', contentType: 'model/gltf-binary', warnings: checked.warnings };
  }
  let doc;
  try {
    doc = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { error: 'glTF content is neither binary GLB (glTF magic) nor valid glTF JSON' };
  }
  const checked = checkGltfDocument(doc);
  if (checked.error) return checked;
  return { format: 'gltf-json', contentType: 'model/gltf+json', warnings: checked.warnings };
}

export async function validateAsset(ctx) {
  const asset = await ctx.store.getAsset(ctx.key.tenantId, ctx.params.id);
  if (!asset) throw notFound('ASSET_NOT_FOUND', 'Asset not found.');
  if (!REGISTERABLE_ASSET_TYPES.includes(asset.assetType)) {
    throw new HttpError(422, 'ASSET_VALIDATION_UNSUPPORTED',
      `Content validation is implemented for icon and gltf assets, not "${asset.assetType}".`);
  }
  let object;
  try {
    object = await ctx.storage.getObject(asset.objectKey, { maxBytes: VALIDATION_MAX_BYTES });
  } catch (err) {
    if (err.code === 'OBJECT_NOT_FOUND') {
      // Not a content verdict: the upload simply has not happened (or was
      // deleted). Status stays untouched; say so explicitly.
      throw new HttpError(422, 'ASSET_OBJECT_MISSING',
        'The registered object does not exist in storage yet; upload it via presign-upload, then validate. Asset status was not changed.');
    }
    if (err.code === 'OBJECT_TOO_LARGE') {
      throw new HttpError(422, 'ASSET_TOO_LARGE_FOR_VALIDATION',
        `${err.message} Asset status was not changed.`);
    }
    // Storage unavailable / not configured: 503, never a fake pass.
    throw new HttpError(err.status ?? 503, err.code ?? 'OBJECT_STORAGE_UNAVAILABLE',
      `${err.message} Asset status was not changed; validation did not run.`);
  }
  const checked = asset.assetType === 'icon'
    ? validateIconBytes(object.bytes)
    : validateGltfBytes(object.bytes);
  const checkedAt = new Date().toISOString();
  if (checked.error) {
    const updated = await ctx.store.updateAssetValidation(ctx.key.tenantId, asset.id, {
      status: 'rejected',
      sizeBytes: object.sizeBytes,
      metadataPatch: {
        validation: { checkedAt, result: 'rejected', reason: checked.error },
      },
    });
    throw new HttpError(422, 'ASSET_VALIDATION_FAILED',
      `Asset content validation failed: ${checked.error}.`,
      { reason: checked.error, asset: updated });
  }
  const sha256 = createHash('sha256').update(object.bytes).digest('hex');
  const updated = await ctx.store.updateAssetValidation(ctx.key.tenantId, asset.id, {
    status: 'validated',
    sha256,
    sizeBytes: object.sizeBytes,
    contentType: checked.contentType,
    metadataPatch: {
      validation: {
        checkedAt, result: 'validated', format: checked.format,
        ...(checked.warnings?.length ? { warnings: checked.warnings } : {}),
      },
    },
  });
  return {
    status: 200,
    body: {
      data: {
        ...updated,
        validation: {
          result: 'validated', format: checked.format, checkedAt,
          ...(checked.warnings?.length ? { warnings: checked.warnings } : {}),
        },
      },
    },
  };
}

// ---- Icon groups ----

export async function createIconGroup(ctx) {
  const name = requireName(ctx.body ?? {});
  const { group, created } = await ctx.store.createIconGroup(ctx.key.tenantId, name);
  return { status: created ? 201 : 200, body: { data: group } };
}

export async function listIconGroups(ctx) {
  return { status: 200, body: { data: await ctx.store.listIconGroups(ctx.key.tenantId) } };
}

export async function getIconGroup(ctx) {
  const group = await ctx.store.getIconGroup(ctx.key.tenantId, ctx.params.id);
  if (!group) throw notFound('ICON_GROUP_NOT_FOUND', 'Icon group not found.');
  return { status: 200, body: { data: group } };
}

export async function addIconToGroup(ctx) {
  const assetId = ctx.body?.assetId;
  if (typeof assetId !== 'string' || assetId === '') {
    throw new HttpError(422, 'INVALID_ASSET_ID', 'assetId is required.');
  }
  const result = await ctx.store.addIconToGroup(ctx.key.tenantId, ctx.params.id, assetId);
  if (!result) throw notFound('ICON_GROUP_NOT_FOUND', 'Icon group not found.');
  if (result.assetNotFound) throw notFound('ASSET_NOT_FOUND', 'Asset not found.');
  if (result.notIcon) {
    throw new HttpError(422, 'ASSET_NOT_ICON', 'Only assets with assetType "icon" can join an icon group.');
  }
  return { status: 200, body: { data: result.group } };
}

// ---- Scenes (phase-1 storage stub) ----

const SCENE_PROTOCOL_MAJOR = 1; // mirrors packages/core SCENE_PROTOCOL_MAJOR

function validateSceneDocument(document) {
  if (!isPlainObject(document)) {
    throw new HttpError(422, 'INVALID_SCENE', 'Scene document must be a JSON object.');
  }
  const version = document.sceneVersion;
  if (typeof version !== 'string' || !/^\d+\.\d+$/.test(version)) {
    throw new HttpError(422, 'INVALID_SCENE_VERSION',
      'sceneVersion must be a "major.minor" string, e.g. "1.0".');
  }
  const major = Number(version.split('.')[0]);
  if (major > SCENE_PROTOCOL_MAJOR) {
    throw new HttpError(422, 'SCENE_VERSION_UNSUPPORTED',
      `Scene protocol ${version} is newer than the supported ${SCENE_PROTOCOL_MAJOR}.x; upgrade the SDK instead of silently misreading it.`);
  }
  if (major < SCENE_PROTOCOL_MAJOR - 1) {
    throw new HttpError(422, 'SCENE_VERSION_UNSUPPORTED',
      `Scene protocol ${version} is too old; supported majors are ${SCENE_PROTOCOL_MAJOR - 1}.x and ${SCENE_PROTOCOL_MAJOR}.x.`);
  }
  if (document.crs !== undefined && document.crs !== 'WGS84') {
    throw new HttpError(422, 'INVALID_SCENE_CRS',
      'crs must be "WGS84" (locked D1 single-package decision).');
  }
  if (document.objects !== undefined && !Array.isArray(document.objects)) {
    throw new HttpError(422, 'INVALID_SCENE', 'objects must be an array when present.');
  }
}

export async function getScene(ctx) {
  const scene = await ctx.store.getScene(ctx.key.tenantId, ctx.params.id);
  if (!scene) throw notFound('SCENE_NOT_FOUND', 'Scene not found.');
  return { status: 200, body: { data: scene } };
}

export async function putScene(ctx) {
  const sceneId = ctx.params.id;
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(sceneId)) {
    throw new HttpError(422, 'INVALID_SCENE_ID',
      'Scene id must be 1-128 characters of [A-Za-z0-9._-].');
  }
  const body = ctx.body ?? {};
  const expectedVersion = optionalExpectedVersion(body);
  // Accept {document: {...}, expectedVersion} or the bare scene document
  // with expectedVersion alongside its own fields.
  let document;
  if (isPlainObject(body.document)) {
    document = body.document;
  } else {
    const { expectedVersion: _ignored, ...rest } = body;
    document = rest;
  }
  validateSceneDocument(document);
  const result = await ctx.store.putScene(ctx.key.tenantId, sceneId, document, expectedVersion);
  if (result.conflict) {
    throw new HttpError(409, 'SCENE_VERSION_CONFLICT',
      'Scene was modified since the version you based this save on; reload and retry.',
      { currentVersion: result.currentVersion });
  }
  return { status: result.created ? 201 : 200, body: { data: result.scene } };
}
