import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { listBasemapPackages } from '../src/basemap.mjs';

/**
 * Directory fallback: with no DB rows and no manifest, *.pmtiles and
 * *.mbtiles files in the Martin package directories are listed with
 * their real format (Martin serves both; supervisor hot-reloads).
 */
test('directory fallback lists pmtiles and mbtiles packages', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'atlas-basemap-'));
  const pmtilesDir = path.join(root, 'pmtiles');
  const mbtilesDir = path.join(root, 'mbtiles');
  await mkdir(pmtilesDir);
  await mkdir(mbtilesDir);
  await writeFile(path.join(pmtilesDir, 'city-2027.01.01.pmtiles'), 'x');
  await writeFile(path.join(mbtilesDir, 'dem-2027.01.01.mbtiles'), 'yy');
  await writeFile(path.join(mbtilesDir, 'partial.mbtiles.tmp'), 'zzz');
  const result = await listBasemapPackages({
    store: { listBasemapPackages: async () => [] },
    config: {
      basemapManifestPath: path.join(root, 'nope.json'),
      basemapPackageManifestPath: path.join(root, 'nope2.json'),
      pmtilesDir,
      mbtilesDir,
      martinPublicUrl: 'https://maps.example/martin',
    },
  });
  assert.equal(result.source, 'tile-directory');
  assert.equal(result.packages.length, 2);
  const byFormat = Object.fromEntries(
    result.packages.map((p) => [p.format, p]));
  assert.equal(byFormat.pmtiles.id, 'city-2027.01.01');
  assert.equal(byFormat.mbtiles.id, 'dem-2027.01.01');
  assert.equal(byFormat.mbtiles.tileUrlTemplate,
    'https://maps.example/martin/dem-2027.01.01/{z}/{x}/{y}');
});

test('empty directories report none with both drop locations', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'atlas-basemap-'));
  const result = await listBasemapPackages({
    store: { listBasemapPackages: async () => [] },
    config: {
      basemapManifestPath: path.join(root, 'nope.json'),
      basemapPackageManifestPath: path.join(root, 'nope2.json'),
      pmtilesDir: path.join(root, 'pmtiles'),
      mbtilesDir: path.join(root, 'mbtiles'),
      martinPublicUrl: 'https://maps.example/martin',
    },
  });
  assert.equal(result.source, 'none');
  assert.match(result.note, /deploy\/data\/pmtiles/);
  assert.match(result.note, /deploy\/data\/mbtiles/);
});
