#!/usr/bin/env python3
"""Build the bundled Lujiazui sample PMTiles from real OSM vector tiles.

BUILD-TIME ONLY, needs network: fetches a handful of real OpenMapTiles-schema
vector tiles around Lujiazui, Shanghai (z10-z14) from OpenFreeMap's public
planet tileset and packs them into a spec-compliant PMTiles v3 archive with
the stdlib codec in pmtiles_codec.py. The runtime never does this: production
packages come from build-basemap.sh (Planetiler + OSM PBF).

Data: © OpenStreetMap contributors, ODbL. Tiles: OpenFreeMap / OpenMapTiles.
The sample exists so the whole stack (Martin -> style.json -> SDK, offline
acceptance, CI verification) can run before a real regional cut exists.
It is NOT a production basemap: coverage is a few tiles around one point.

Usage:
    python3 pipeline/make_sample_pmtiles.py
    python3 pipeline/make_sample_pmtiles.py --out /tmp/x.pmtiles --manifest-out /tmp/m.json
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from make_manifest import ATTRIBUTION_HTML, build_manifest  # noqa: E402
from pmtiles_codec import (  # noqa: E402
    COMPRESSION_GZIP, Entry, Header, serialize_directory, zxy_to_tileid,
)

ROOT = Path(__file__).resolve().parent.parent
TILEJSON_URL = "https://tiles.openfreemap.org/planet"
CENTER_LON, CENTER_LAT = 121.505, 31.2397  # Lujiazui, Shanghai
# (zoom, x offsets, y offsets) around the center tile: 1+1+1+4+9 = 16 tiles.
PLAN = [(10, [0], [0]), (11, [0], [0]), (12, [0], [0]),
        (13, [0, 1], [-1, 0]), (14, [-1, 0, 1], [-1, 0, 1])]


def fetch(url: str) -> bytes:
    req = urllib.request.Request(
        url, headers={"User-Agent": "AtlasForge-sample-builder/0.1 (build-time)"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        return resp.read()


def center_tile(z: int) -> tuple[int, int]:
    n = 1 << z
    x = int((CENTER_LON + 180.0) / 360.0 * n)
    y = int((1.0 - math.asinh(math.tan(math.radians(CENTER_LAT))) / math.pi) / 2.0 * n)
    return x, y


def tile_bounds(z: int, x: int, y: int) -> tuple[float, float, float, float]:
    n = 1 << z
    lon = lambda tx: tx / n * 360.0 - 180.0  # noqa: E731
    lat = lambda ty: math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * ty / n))))  # noqa: E731
    return lon(x), lat(y + 1), lon(x + 1), lat(y)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", type=Path,
                    default=ROOT / "deploy/data/pmtiles/lujiazui-sample.pmtiles")
    ap.add_argument("--manifest-out", type=Path,
                    default=ROOT / "deploy/data/basemap/manifest.json")
    ap.add_argument("--version", default=datetime.now(timezone.utc).strftime("%Y.%m.%d"))
    args = ap.parse_args()

    tilejson = json.loads(fetch(TILEJSON_URL))
    template = tilejson["tiles"][0]
    print(f"source tileset: {template}")

    tiles: list[tuple[int, int, int, bytes]] = []  # z, x, y, gzipped MVT
    for z, dxs, dys in PLAN:
        cx, cy = center_tile(z)
        for x in (cx + dx for dx in dxs):
            for y in (cy + dy for dy in dys):
                raw = fetch(template.format(z=z, x=x, y=y))
                if not raw:
                    raise SystemExit(f"empty tile {z}/{x}/{y} from {template}")
                tiles.append((z, x, y, gzip.compress(raw, compresslevel=9, mtime=0)))
                print(f"  {z}/{x}/{y}: {len(raw)}B MVT -> {len(tiles[-1][3])}B gzip")

    # Clustered layout: sort by Hilbert tile id, dedupe identical contents.
    tiles.sort(key=lambda t: zxy_to_tileid(t[0], t[1], t[2]))
    contents: dict[bytes, tuple[int, int]] = {}
    tile_data = bytearray()
    entries: list[Entry] = []
    for z, x, y, blob in tiles:
        if blob not in contents:
            contents[blob] = (len(tile_data), len(blob))
            tile_data += blob
        offset, length = contents[blob]
        entries.append(Entry(zxy_to_tileid(z, x, y), offset, length, run_length=1))

    max_zoom = max(z for z, *_ in tiles)
    bounds_list = [tile_bounds(z, x, y) for z, x, y, _ in tiles if z == max_zoom]
    bounds = [min(b[0] for b in bounds_list), min(b[1] for b in bounds_list),
              max(b[2] for b in bounds_list), max(b[3] for b in bounds_list)]

    metadata = {
        "name": "lujiazui-sample",
        "description": "AtlasForge phase-0 sample basemap: real OSM vector tiles "
                       "around Lujiazui, Shanghai (z10-z14). Sample only; "
                       "production packages are cut with Planetiler.",
        "attribution": ATTRIBUTION_HTML,
        "type": "overlay",
        "format": "pbf",
        "minzoom": str(min(z for z, *_ in tiles)),
        "maxzoom": str(max_zoom),
        "bounds": ",".join(f"{v:.6f}" for v in bounds),
        "center": f"{CENTER_LON},{CENTER_LAT},{max_zoom}",
        "vector_layers": tilejson.get("vector_layers", []),
        "atlasforge": {
            "crs": "EPSG:4326",
            "sample": True,
            "sourceTileset": template,
            "builtAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        },
    }
    metadata_blob = gzip.compress(
        json.dumps(metadata, ensure_ascii=False).encode("utf-8"),
        compresslevel=9, mtime=0)
    root_dir = gzip.compress(serialize_directory(entries),
                             compresslevel=9, mtime=0)

    header = Header(
        root_offset=127, root_length=len(root_dir),
        metadata_offset=127 + len(root_dir), metadata_length=len(metadata_blob),
        leaf_offset=127 + len(root_dir) + len(metadata_blob), leaf_length=0,
        tile_data_offset=127 + len(root_dir) + len(metadata_blob),
        tile_data_length=len(tile_data),
        num_addressed_tiles=len(entries), num_tile_entries=len(entries),
        num_tile_contents=len(contents), clustered=1,
        internal_compression=COMPRESSION_GZIP, tile_compression=COMPRESSION_GZIP,
        min_zoom=min(z for z, *_ in tiles), max_zoom=max_zoom,
        min_lon_e7=round(bounds[0] * 1e7), min_lat_e7=round(bounds[1] * 1e7),
        max_lon_e7=round(bounds[2] * 1e7), max_lat_e7=round(bounds[3] * 1e7),
        center_zoom=max_zoom,
        center_lon_e7=round(CENTER_LON * 1e7),
        center_lat_e7=round(CENTER_LAT * 1e7),
    )
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_bytes(header.to_bytes() + root_dir + metadata_blob + bytes(tile_data))
    print(f"wrote {args.out} ({args.out.stat().st_size} bytes, {len(entries)} tiles)")

    manifest = build_manifest(
        args.out, name="lujiazui-sample", version=args.version,
        source=f"OpenFreeMap planet tileset ({template}), build-time fetch; "
               "© OpenStreetMap contributors (ODbL), OpenMapTiles schema",
        extra={"sample": True,
               "sampleNote": "Phase-0 sample around Lujiazui only (z10-z14, "
                             "16 tiles). Not a production basemap; cut real "
                             "regional packages with pipeline/build-basemap.sh."})
    args.manifest_out.parent.mkdir(parents=True, exist_ok=True)
    args.manifest_out.write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {args.manifest_out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
