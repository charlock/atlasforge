#!/usr/bin/env python3
"""Generate a basemap manifest.json for a PMTiles archive (stdlib only).

The manifest is the version pointer the runtime/SDK reads: which package,
which version, what area/zoom/coordinate system, and the sha256 to verify
after copying into an offline deployment. Used by build-basemap.sh and by
make_sample_pmtiles.py.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from pmtiles_codec import COMPRESSION_NAMES, TILETYPE_NAMES, Header  # noqa: E402

ATTRIBUTION = "© OpenStreetMap contributors"
ATTRIBUTION_HTML = (
    '&copy; <a href="https://www.openstreetmap.org/copyright">'
    "OpenStreetMap</a> contributors"
)


def build_manifest(pmtiles: Path, *, name: str, version: str, crs: str = "EPSG:4326",
                   source: str = "", style: str = "basemap/style.json",
                   extra: dict | None = None) -> dict:
    blob = pmtiles.read_bytes()
    header = Header.from_bytes(blob)
    manifest = {
        "name": name,
        "version": version,
        "kind": "basemap-vector-pmtiles",
        "crs": crs,
        "crsNote": "WGS84 single package (decision D1); GCJ-02 would be a "
                   "separate build-time package, never a runtime offset.",
        "file": pmtiles.name,
        "bytes": len(blob),
        "sha256": hashlib.sha256(blob).hexdigest(),
        "tileType": TILETYPE_NAMES.get(header.tile_type, header.tile_type),
        "tileCompression": COMPRESSION_NAMES.get(
            header.tile_compression, header.tile_compression),
        "minZoom": header.min_zoom,
        "maxZoom": header.max_zoom,
        "bounds": header.bounds,
        "center": header.center,
        "centerZoom": header.center_zoom,
        "tileCount": header.num_addressed_tiles,
        "style": style,
        "attribution": ATTRIBUTION,
        "attributionHtml": ATTRIBUTION_HTML,
        "license": "ODbL-1.0 (OpenStreetMap data); attribution required, "
                   "share-alike applies to derived databases",
        "source": source,
        "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }
    if extra:
        manifest.update(extra)
    return manifest


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("pmtiles", type=Path)
    ap.add_argument("--name", required=True)
    ap.add_argument("--version", required=True)
    ap.add_argument("--crs", default="EPSG:4326")
    ap.add_argument("--source", default="")
    ap.add_argument("--style", default="basemap/style.json")
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()
    manifest = build_manifest(args.pmtiles, name=args.name, version=args.version,
                              crs=args.crs, source=args.source, style=args.style)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
                        encoding="utf-8")
    print(f"wrote {args.out} sha256={manifest['sha256'][:16]}… "
          f"tiles={manifest['tileCount']} zoom={manifest['minZoom']}-{manifest['maxZoom']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
