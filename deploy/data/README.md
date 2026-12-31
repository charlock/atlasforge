# deploy/data — basemap packages

Phase 0 ships **no** basemap data. The API reports an empty package list
(`source: "none"`) until a real package is installed — it never invents one.

## Install a package

1. Put the PMTiles file in `pmtiles/`, e.g. `pmtiles/shanghai.pmtiles`.
   Martin serves it read-only at `http://<host>:<MARTIN_PORT>/shanghai/{z}/{x}/{y}`.
2. Describe it in `basemap-packages.json` (WGS84 / EPSG:4326 only in phase 0,
   per locked decision D1 — intranet first, single WGS84 package):

```json
{
  "packages": [
    {
      "id": "shanghai",
      "name": "上海",
      "version": "2026.12",
      "file": "shanghai.pmtiles",
      "bounds": [120.85, 30.67, 122.12, 31.87],
      "minzoom": 0,
      "maxzoom": 16,
      "sizeBytes": 0,
      "sha256": "<sha256 of the .pmtiles file>",
      "styleUrl": null,
      "attribution": "© OpenStreetMap contributors"
    }
  ]
}
```

   `id` must match the PMTiles file name (without extension) so the
   `tileUrlTemplate` the API hands out resolves on Martin. Set `sizeBytes`
   and `sha256` to the real values (`sha256sum pmtiles/shanghai.pmtiles`).
3. Restart `martin` (to pick up the new file) — the API reads the manifest
   per request, no restart needed:
   `docker compose restart martin`
4. Verify: `GET /api/v1/basemap/packages` with a `basemap:read` key, then
   fetch one tile URL from the response.

If the manifest is absent/empty, the API falls back to listing `*.pmtiles`
files found in `pmtiles/` with synthesized entries (`version: "unversioned"`,
explicitly noted). Rows in the `basemap_packages` table, when present, take
precedence over the manifest.

Data licensing: OSM-derived packages must keep the
`© OpenStreetMap contributors` attribution (ODbL). Imagery/DEM packages need
their licence recorded before they enter this directory (decision D2).
