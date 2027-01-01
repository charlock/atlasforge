import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
// services/api/src -> repo root is three levels up.
const repoRoot = path.resolve(here, '..', '..', '..');

function intEnv(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function boolEnv(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).toLowerCase());
}

function firstExisting(candidates) {
  return candidates.find((p) => p && existsSync(p)) ?? candidates[0] ?? null;
}

/**
 * All configuration comes from the environment. No secret has a default:
 * when DATABASE_URL / S3 credentials are absent the service runs in an
 * explicitly-labelled degraded mode instead of pretending to be healthy.
 */
export function loadConfig(env = process.env) {
  const s3Endpoint = env.S3_ENDPOINT || null;
  const s3AccessKeyId = env.S3_ACCESS_KEY_ID || env.RUSTFS_ACCESS_KEY || null;
  const s3SecretAccessKey = env.S3_SECRET_ACCESS_KEY || env.RUSTFS_SECRET_KEY || null;

  const manifestCandidates = [
    env.BASEMAP_MANIFEST_PATH || null,
    path.join(repoRoot, 'deploy', 'data', 'basemap-packages.json'),
    path.resolve(process.cwd(), 'deploy', 'data', 'basemap-packages.json'),
    '/app/deploy-data/basemap-packages.json',
  ].filter(Boolean);

  const textureDir = firstExisting([
    env.TEXTURE_DIR || null,
    '/app/deploy-data/textures',
    path.join(repoRoot, 'deploy', 'data', 'textures'),
  ].filter(Boolean));
  const deployDataDir = firstExisting([
    env.OFFLINE_DEPLOY_DIR || null,
    '/app/deploy-data',
    path.join(repoRoot, 'deploy', 'data'),
  ].filter(Boolean));
  const inContainer = existsSync('/app/pipeline/offline_map.py');

  const pmtilesCandidates = [
    env.PMTILES_DIR || null,
    path.join(repoRoot, 'deploy', 'data', 'pmtiles'),
    '/app/deploy-data/pmtiles',
  ].filter(Boolean);
  const mbtilesCandidates = [
    env.MBTILES_DIR || null,
    path.join(repoRoot, 'deploy', 'data', 'mbtiles'),
    '/app/deploy-data/mbtiles',
  ].filter(Boolean);

  return {
    host: env.HOST || '0.0.0.0',
    port: intEnv(env, 'PORT', 3000),
    version: env.ATLASFORGE_VERSION || '0.3.0-phase2',
    databaseUrl: env.DATABASE_URL || null,
    autoMigrate: boolEnv(env, 'AUTO_MIGRATE', true),
    bootstrapKey: env.ATLASFORGE_BOOTSTRAP_KEY || null,
    bootstrapTenant: env.ATLASFORGE_BOOTSTRAP_TENANT || 'default',
    bootstrapScopes: env.ATLASFORGE_BOOTSTRAP_SCOPES
      ? env.ATLASFORGE_BOOTSTRAP_SCOPES.split(',').map((s) => s.trim()).filter(Boolean)
      : null, // null -> all known scopes (see auth.mjs)
    bootstrapDailyQuota: intEnv(env, 'ATLASFORGE_BOOTSTRAP_DAILY_QUOTA', 100000),
    corsOrigins: (env.CORS_ORIGINS || '*').split(',').map((s) => s.trim()).filter(Boolean),
    // 16 MiB default: phase-1 GeoJSON import batches (up to 10000 features)
    // do not fit the phase-0 1 MiB cap. Still bounded; 413 above this.
    bodyLimitBytes: intEnv(env, 'BODY_LIMIT_BYTES', 16 * 1024 * 1024),
    perMinuteLimit: intEnv(env, 'PER_MINUTE_LIMIT', 600),
    // SSE heartbeat comment interval (keeps proxies from idling the
    // event stream out); quota is charged once at connect.
    sseHeartbeatMs: intEnv(env, 'SSE_HEARTBEAT_MS', 15000),
    martinPublicUrl: (env.MARTIN_PUBLIC_URL || 'http://localhost:3001').replace(/\/$/, ''),
    basemapManifestPath: firstExisting(manifestCandidates),
    // Single-package manifest produced by the basemap build pipeline
    // (deploy/data/basemap/manifest.json); read when the packages list
    // manifest above is empty.
    basemapPackageManifestPath: firstExisting([
      env.BASEMAP_PACKAGE_MANIFEST_PATH || null,
      path.join(repoRoot, 'deploy', 'data', 'basemap', 'manifest.json'),
      '/app/deploy-data/basemap/manifest.json',
    ].filter(Boolean)),
    pmtilesDir: firstExisting(pmtilesCandidates),
    mbtilesDir: firstExisting(mbtilesCandidates),
    // 工具2 纹理包目录 + CLI（API 镜像内含 python3 与 pipeline 脚本）。
    textureDir,
    texture: {
      pythonBin: env.TEXTURE_PYTHON_BIN || 'python3',
      cliPath: env.TEXTURE_CLI_PATH || (inContainer
        ? '/app/pipeline/texture_tool.py'
        : path.join(repoRoot, 'pipeline', 'texture_tool.py')),
      workDir: env.TEXTURE_WORK_DIR || '/tmp/atlasforge-texture-work',
    },
    // 工具1 离线地图任务设置（offline.mjs resolveSettings 消费）。
    // 容器内无 JDK/Planetiler：build 步真实失败 MISSING_TOOL 明示，
    // estimate/fetch/package/verify 可用；真切包在构建机跑 CLI。
    offline: {
      pythonBin: env.OFFLINE_PYTHON_BIN || 'python3',
      cliPath: env.OFFLINE_CLI_PATH || (inContainer
        ? '/app/pipeline/offline_map.py'
        : path.join(repoRoot, 'pipeline', 'offline_map.py')),
      workDir: env.OFFLINE_WORK_DIR || (inContainer
        ? '/tmp/atlasforge-offline-jobs'
        : path.join(repoRoot, 'pipeline', '.work', 'offline-jobs')),
      deployDir: deployDataDir,
      basemapAssetsDir: path.join(deployDataDir, 'basemap'),
      samplePmtiles: path.join(deployDataDir, 'pmtiles', 'lujiazui-sample.pmtiles'),
      javaBin: env.OFFLINE_JAVA_BIN || null,
      planetilerJar: env.OFFLINE_PLANETILER_JAR || env.PLANETILER_JAR || null,
      javaMem: env.OFFLINE_JAVA_MEM || '4g',
      maxEstimatedBytes: intEnv(env, 'OFFLINE_MAX_ESTIMATED_BYTES', 2 * 1024 ** 3),
      jobStorePath: env.OFFLINE_JOB_STORE_PATH || null,
    },
    s3: {
      endpoint: s3Endpoint,
      // Presigned URLs are handed to browsers/clients, so they must be signed
      // for a host the client can reach. Inside Compose the API talks to
      // http://rustfs:9000 while clients use S3_PUBLIC_ENDPOINT.
      publicEndpoint: (env.S3_PUBLIC_ENDPOINT || s3Endpoint || '').replace(/\/$/, '') || null,
      region: env.S3_REGION || 'us-east-1',
      bucket: env.S3_BUCKET || 'atlasforge-assets',
      accessKeyId: s3AccessKeyId,
      secretAccessKey: s3SecretAccessKey,
      forcePathStyle: boolEnv(env, 'S3_FORCE_PATH_STYLE', true),
      autoCreateBucket: boolEnv(env, 'S3_AUTO_CREATE_BUCKET', false),
      presignExpiresSeconds: Math.min(intEnv(env, 'S3_PRESIGN_EXPIRES_SECONDS', 900), 3600),
      maxAssetBytes: intEnv(env, 'MAX_ASSET_BYTES', 512 * 1024 * 1024),
      configured: Boolean(s3Endpoint && s3AccessKeyId && s3SecretAccessKey),
    },
  };
}
