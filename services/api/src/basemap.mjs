import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const OSM_ATTRIBUTION = '© OpenStreetMap contributors';

/**
 * Basemap package list, in priority order:
 *   1. basemap_packages table (when PostGIS has rows)
 *   2. deploy/data/basemap-packages.json manifest file (non-empty)
 *   3. deploy/data/basemap/manifest.json (pipeline single-package manifest)
 *   4. *.pmtiles / *.mbtiles files in the Martin package directories
 *      (deploy/data/pmtiles + deploy/data/mbtiles, synthesized entries)
 *   5. empty list with source "none" — never invent a package that is not there
 */
export async function listBasemapPackages({ store, config }) {
  let fromDb = [];
  try {
    fromDb = await store.listBasemapPackages();
  } catch (err) {
    console.error(`[atlasforge] basemap_packages query failed, falling back to manifest: ${err.message}`);
  }
  if (fromDb.length) {
    return { source: 'database', packages: fromDb.map((p) => normalize(p, config)) };
  }

  if (config.basemapManifestPath && existsSync(config.basemapManifestPath)) {
    try {
      const raw = JSON.parse(await readFile(config.basemapManifestPath, 'utf8'));
      const list = Array.isArray(raw) ? raw : raw.packages ?? [];
      if (list.length) {
        return { source: 'manifest', packages: list.map((p) => normalize(p, config)) };
      }
    } catch (err) {
      console.error(`[atlasforge] Could not parse basemap manifest ${config.basemapManifestPath}: ${err.message}`);
      return {
        source: 'manifest-error',
        packages: [],
        note: `Manifest file exists but could not be parsed: ${err.message}`,
      };
    }
  }

  // Pipeline single-package manifest (deploy/data/basemap/manifest.json).
  if (config.basemapPackageManifestPath && existsSync(config.basemapPackageManifestPath)) {
    try {
      const pkg = JSON.parse(await readFile(config.basemapPackageManifestPath, 'utf8'));
      if (pkg && (pkg.name || pkg.file)) {
        return { source: 'package-manifest', packages: [normalize(pkg, config)] };
      }
    } catch (err) {
      console.error(`[atlasforge] Could not parse package manifest ${config.basemapPackageManifestPath}: ${err.message}`);
    }
  }

  const packages = [];
  for (const [dir, format] of [
    [config.pmtilesDir, 'pmtiles'],
    [config.mbtilesDir, 'mbtiles'],
  ]) {
    if (!dir || !existsSync(dir)) continue;
    const files = (await readdir(dir))
      .filter((f) => f.toLowerCase().endsWith(`.${format}`))
      .sort();
    for (const file of files) {
      const info = await stat(path.join(dir, file));
      const id = file.slice(0, -(format.length + 1));
      packages.push(normalize({
        id, name: id, version: 'unversioned', file, format,
        sizeBytes: info.size,
        note: `Synthesized from a .${format} file on disk; add a manifest entry for version/bounds/style metadata.`,
      }, config));
    }
  }
  if (packages.length) {
    return {
      source: packages.some((p) => p.format === 'mbtiles')
        ? 'tile-directory' : 'pmtiles-directory',
      packages,
    };
  }

  return {
    source: 'none',
    packages: [],
    note: 'No basemap package is installed yet. Drop a .pmtiles file into deploy/data/pmtiles ' +
      '(or .mbtiles into deploy/data/mbtiles) and describe it in ' +
      'deploy/data/basemap-packages.json (see deploy/README.md).',
  };
}

function normalize(p, config) {
  const id = p.id ?? p.slug ?? p.name;
  return {
    id,
    name: p.name ?? id,
    version: p.version ?? null,
    // D1 locked decision: intranet first, WGS84 single package.
    crs: p.crs ?? 'EPSG:4326',
    format: p.format ?? 'pmtiles',
    file: p.file ?? p.objectKey ?? null,
    tileUrlTemplate: p.tileUrlTemplate ?? `${config.martinPublicUrl}/${id}/{z}/{x}/{y}`,
    styleUrl: p.styleUrl ?? p.style ?? null,
    bounds: p.bounds ?? null,
    center: p.center ?? null,
    minzoom: p.minzoom ?? p.minZoom ?? null,
    maxzoom: p.maxzoom ?? p.maxZoom ?? null,
    sizeBytes: (p.sizeBytes ?? p.bytes) != null ? Number(p.sizeBytes ?? p.bytes) : null,
    sha256: p.sha256 ?? null,
    attribution: p.attribution ?? OSM_ATTRIBUTION,
    ...(p.sample ? { sample: true } : {}),
    ...((p.note ?? p.sampleNote) ? { note: p.note ?? p.sampleNote } : {}),
  };
}
