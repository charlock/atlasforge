import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { before, test } from 'node:test';
import {
  TEXTURE_ROUTES,
  _resetTextureStateForTests,
  createTextureJob,
  getTextureJob,
  getTexturePackage,
  listTextureJobs,
  listTexturePackages,
  setTexturePackageEnabled,
} from '../src/texture.mjs';

/**
 * Texture module tests: handlers called directly with a fake ctx
 * (module is mounted in app.mjs; scopes map onto asset:read/write).
 * Registry fixture mimics texture_tool.py publish output.
 */

let config;

function ctx({ params = {}, query = new URLSearchParams(), body, tenantId = 't1' } = {}) {
  return { config, params, query, body, key: { tenantId } };
}

before(async () => {
  _resetTextureStateForTests();
  const dir = await mkdtemp(path.join(tmpdir(), 'atlas-textures-'));
  const manifest = {
    schema: 'atlasforge-texture-manifest/1', name: 'huangshan-dem',
    kind: 'dem', crs: 'EPSG:4326', format: 'mbtiles',
    file: 'huangshan-dem.mbtiles', bbox: [118.125, 30.069, 118.213, 30.145],
    minzoom: 10, maxzoom: 13, tileCount: 7, encoding: 'terrarium',
    license: { source: 'AWS Terrain Tiles', license: 'open data, attribution',
               expires: 'perpetual' },
    attribution: 'Terrain: AWS Terrain Tiles / SRTM', synthetic: false,
    sha256: 'abc', sizeBytes: 123,
  };
  await writeFile(path.join(dir, 'huangshan-dem.manifest.json'),
    JSON.stringify(manifest));
  await writeFile(path.join(dir, 'textures.json'), JSON.stringify({
    schema: 'atlasforge-texture-registry/1',
    packages: [{ ...manifest, id: 'huangshan-dem', enabled: true,
                 manifest: 'huangshan-dem.manifest.json' }],
  }));
  config = { textureDir: dir, martinPublicUrl: 'https://maps.example/martin/' };
});

test('list packages from registry with license/encoding/synthetic', async () => {
  const res = await listTexturePackages(ctx());
  assert.equal(res.status, 200);
  assert.equal(res.body.meta.source, 'registry');
  assert.equal(res.body.data.length, 1);
  const pkg = res.body.data[0];
  assert.equal(pkg.kind, 'dem');
  assert.equal(pkg.encoding, 'terrarium');
  assert.equal(pkg.synthetic, false);
  assert.equal(pkg.license.expires, 'perpetual');
  assert.equal(pkg.enabled, true);
  // MBTiles texture packages are served by Martin (textures is a Martin
  // mbtiles path); the template uses the .mbtiles file stem as source id.
  assert.equal(pkg.tileUrlTemplate,
    'https://maps.example/martin/huangshan-dem/{z}/{x}/{y}');
  assert.match(pkg.tileNote, /Martin/);
});

test('detail returns manifest; unknown id 404', async () => {
  const res = await getTexturePackage(ctx({ params: { id: 'huangshan-dem' } }));
  assert.equal(res.body.data.manifest.tileCount, 7);
  await assert.rejects(
    getTexturePackage(ctx({ params: { id: 'nope' } })),
    (err) => err.status === 404 && err.code === 'TEXTURE_PACKAGE_NOT_FOUND');
});

test('enable toggle flips state and list filter follows', async () => {
  const off = await setTexturePackageEnabled(
    ctx({ params: { id: 'huangshan-dem' }, body: { enabled: false } }));
  assert.equal(off.body.data.enabled, false);
  const list = await listTexturePackages(
    ctx({ query: new URLSearchParams('enabled=true') }));
  assert.equal(list.body.data.length, 0);
  await setTexturePackageEnabled(
    ctx({ params: { id: 'huangshan-dem' }, body: { enabled: true } }));
  await assert.rejects(
    setTexturePackageEnabled(
      ctx({ params: { id: 'huangshan-dem' }, body: { enabled: 'yes' } })),
    (err) => err.status === 422);
});

test('no registry -> empty list with explicit note, nothing invented', async () => {
  const res = await listTexturePackages(
    { config: { textureDir: '/nonexistent/atlas-textures' },
      params: {}, query: new URLSearchParams(), key: { tenantId: 't1' } });
  assert.equal(res.body.data.length, 0);
  assert.equal(res.body.meta.source, 'none');
  assert.match(res.body.meta.note, /No texture package registry/);
});

const validJob = {
  name: 'park-imagery', kind: 'imagery', input: 'assets/park.png',
  crs: 'EPSG:4326',
  license: { source: 'survey vendor', license: 'internal use',
             expires: '2099-01-01' },
  minzoom: 12, maxzoom: 16,
};

test('create job: worker really runs CLI, missing input fails honestly', async () => {
  const res = await createTextureJob(ctx({ body: validJob }));
  assert.equal(res.status, 201);
  const job = res.body.data;
  assert.equal(job.type, 'texture');
  assert.ok(['queued', 'running'].includes(job.status));
  assert.equal(job.progress.percent, null);
  // assets/park.png does not exist: the real texture_tool.py must fail
  // and the job must record it, never a faked success.
  let final = job;
  for (let i = 0; i < 200 && !['succeeded', 'failed'].includes(final.status); i += 1) {
    await new Promise((r) => setTimeout(r, 25));
    final = (await getTextureJob(ctx({ params: { id: job.id } }))).body.data;
  }
  assert.equal(final.status, 'failed');
  assert.equal(final.error.code, 'TEXTURE_CLI_FAILED');
  assert.ok(final.log.some((l) => l.includes('texture_tool.py')));
  const list = await listTextureJobs(ctx());
  assert.ok(list.body.data.some((j) => j.id === job.id));
});

test('job tenant isolation: other tenant 404 and empty list', async () => {
  const res = await createTextureJob(ctx({ body: validJob }));
  await assert.rejects(
    getTextureJob(ctx({ params: { id: res.body.data.id }, tenantId: 't2' })),
    (err) => err.status === 404);
  const list = await listTextureJobs(ctx({ tenantId: 't2' }));
  assert.equal(list.body.data.length, 0);
});

test('license missing -> 422 LICENSE_REQUIRED with missing fields', async () => {
  await assert.rejects(
    createTextureJob(ctx({ body: { ...validJob, license: { source: 'x' } } })),
    (err) => err.status === 422 && err.code === 'LICENSE_REQUIRED' &&
      err.details.missing.includes('license') &&
      err.details.missing.includes('expires'));
  await assert.rejects(
    createTextureJob(ctx({ body: { ...validJob, license: undefined } })),
    (err) => err.code === 'LICENSE_REQUIRED');
});

test('license expired -> 422 LICENSE_EXPIRED', async () => {
  await assert.rejects(
    createTextureJob(ctx({
      body: { ...validJob,
              license: { source: 's', license: 'l', expires: '2000-01-01' } },
    })),
    (err) => err.status === 422 && err.code === 'LICENSE_EXPIRED');
});

test('GCJ-02 declared -> 422 CRS_REJECTED_GCJ02; EPSG:3857 -> CRS_NOT_WGS84', async () => {
  await assert.rejects(
    createTextureJob(ctx({ body: { ...validJob, crs: 'GCJ-02' } })),
    (err) => err.status === 422 && err.code === 'CRS_REJECTED_GCJ02');
  await assert.rejects(
    createTextureJob(ctx({ body: { ...validJob, crs: 'EPSG:3857' } })),
    (err) => err.status === 422 && err.code === 'CRS_NOT_WGS84');
});

test('route fragment: jobs before :id, existing asset scopes', () => {
  const patterns = TEXTURE_ROUTES.map((r) => `${r.method} ${r.pattern} ${r.scope}`);
  assert.ok(patterns.indexOf('POST /api/v1/textures/jobs asset:write') <
            patterns.indexOf('GET /api/v1/textures/:id asset:read'));
  assert.ok(patterns.includes('PATCH /api/v1/textures/:id asset:write'));
});
