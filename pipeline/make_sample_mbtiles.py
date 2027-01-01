#!/usr/bin/env python3
"""Pack the Huangshan DEM png-dir tiles into a real MBTiles sample.

The tiles are copied byte-for-byte from the published terrarium
png-dir package (deploy/data/textures/huangshan-dem, AWS Terrain
Tiles / SRTM, attribution in the manifest) into an MBTiles 1.3
SQLite archive that Martin serves at /martin/huangshan-dem-mbtiles/
{z}/{x}/{y}. Nothing is resampled or invented: tile count, zoom
range, bounds and licence come from the source manifest, and the
script verifies every tile round-trips through the archive.

Usage:
  python3 pipeline/make_sample_mbtiles.py \
      [--src deploy/data/textures/huangshan-dem] \
      [--out deploy/data/textures/huangshan-dem-mbtiles.mbtiles] \
      [--register deploy/data/textures/textures.json]

--register also upserts the package into the texture registry so
GET /api/v1/textures lists it with its Martin tileUrlTemplate.
Publishing the file into a Martin-watched directory (textures/ is
one, see deploy/martin.yaml) is what makes it servable; the Martin
supervisor reloads in-place, no container restart.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from texture_tool import read_mbtiles, write_mbtiles  # noqa: E402

REPO = Path(__file__).resolve().parent.parent
DEFAULT_SRC = REPO / "deploy" / "data" / "textures" / "huangshan-dem"
DEFAULT_NAME = "huangshan-dem-mbtiles"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def load_png_dir(src: Path) -> dict[tuple[int, int, int], bytes]:
    tiles: dict[tuple[int, int, int], bytes] = {}
    for png in sorted(src.rglob("*.png")):
        parts = png.relative_to(src).parts
        if len(parts) != 3:
            raise ValueError(f"unexpected tile path layout: {png}")
        z, x, y = int(parts[0]), int(parts[1]), int(parts[2][:-4])
        tiles[(z, x, y)] = png.read_bytes()
    if not tiles:
        raise ValueError(f"no PNG tiles under {src}")
    return tiles


def build_sample(src: Path, out: Path, name: str = DEFAULT_NAME) -> dict:
    src_manifest_path = src.with_name(src.name + ".manifest.json")
    if not src_manifest_path.is_file():
        # png-dir packages also carry manifest.json inside the dir.
        src_manifest_path = src / "manifest.json"
    src_manifest = json.loads(src_manifest_path.read_text(encoding="utf-8"))
    tiles = load_png_dir(src)
    zooms = sorted({z for z, _x, _y in tiles})
    bbox = src_manifest["bbox"]
    attribution = src_manifest.get("attribution") or "Terrain: AWS Terrain Tiles / SRTM"
    license_block = src_manifest.get("license") or {}
    if not license_block.get("source"):
        raise ValueError("source manifest has no licence registration; "
                         "refusing to pack unlicensed tiles (D2)")

    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(out.name + ".tmp")
    write_mbtiles(str(tmp), tiles, {
        "name": name,
        "format": "png",
        "type": "overlay",
        "bounds": ",".join(str(v) for v in bbox),
        "center": f"{(bbox[0] + bbox[2]) / 2},{(bbox[1] + bbox[3]) / 2},{zooms[-1]}",
        "minzoom": zooms[0],
        "maxzoom": zooms[-1],
        "attribution": attribution,
        "description": (
            "Huangshan DEM terrarium tiles repackaged from the "
            f"{src_manifest.get('name')} png-dir package; licence: "
            f"{license_block.get('license')}"),
        "atlasforge:kind": src_manifest.get("kind", "dem"),
        "atlasforge:crs": "EPSG:4326",
        "atlasforge:encoding": src_manifest.get("encoding") or "terrarium",
        "atlasforge:synthetic": "true" if src_manifest.get("synthetic") else "false",
        "atlasforge:source-package": src_manifest.get("name", src.name),
    })
    # Compact + stamp, then verify a byte-exact round trip before the
    # atomic rename into the Martin-watched directory.
    conn = sqlite3.connect(str(tmp))
    try:
        conn.execute("PRAGMA user_version=1")
        conn.commit()
        conn.execute("VACUUM")
    finally:
        conn.close()
    metadata, roundtrip = read_mbtiles(str(tmp))
    if roundtrip != tiles:
        tmp.unlink(missing_ok=True)
        raise ValueError("MBTiles round-trip mismatch: tiles differ from source")
    if metadata.get("format") != "png":
        tmp.unlink(missing_ok=True)
        raise ValueError(f"MBTiles metadata format={metadata.get('format')!r}, want png")
    tmp.replace(out)

    manifest = {
        "schema": "atlasforge-texture-manifest/1",
        "tool": {"name": "make_sample_mbtiles.py", "version": "1.0.0"},
        "name": name,
        "kind": src_manifest.get("kind", "dem"),
        "crs": "EPSG:4326",
        "tileScheme": "xyz-web-mercator",
        "tileSize": src_manifest.get("tileSize", 256),
        "format": "mbtiles",
        "file": out.name,
        "bbox": bbox,
        "minzoom": zooms[0],
        "maxzoom": zooms[-1],
        "tileCount": len(tiles),
        "encoding": src_manifest.get("encoding") or "terrarium",
        "license": license_block,
        "attribution": attribution,
        "synthetic": bool(src_manifest.get("synthetic")),
        "source": {
            "format": "png-dir-repackaged",
            "sourcePackage": src_manifest.get("name", src.name),
            "sourceManifestSha256": src_manifest.get("sha256"),
            "note": "Tiles copied byte-for-byte from the png-dir package; "
                    "no resampling. Served by Martin from the textures "
                    "directory (deploy/martin.yaml).",
        },
        "warnings": [],
        "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "sha256": sha256_file(out),
        "sizeBytes": out.stat().st_size,
    }
    manifest_path = out.with_name(name + ".manifest.json")
    manifest_tmp = manifest_path.with_name(manifest_path.name + ".tmp")
    manifest_tmp.write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8")
    manifest_tmp.replace(manifest_path)
    return manifest


def register(registry_path: Path, manifest: dict) -> dict:
    registry = {"schema": "atlasforge-texture-registry/1", "packages": []}
    if registry_path.is_file():
        registry = json.loads(registry_path.read_text(encoding="utf-8"))
    entry = {k: manifest.get(k) for k in (
        "name", "kind", "crs", "format", "file", "bbox", "minzoom",
        "maxzoom", "tileCount", "encoding", "license", "attribution",
        "synthetic", "sha256", "sizeBytes", "warnings")}
    entry.update({
        "id": manifest["name"],
        "enabled": True,
        "publishedAt": manifest["generatedAt"],
        "manifest": manifest["name"] + ".manifest.json",
    })
    registry["packages"] = [
        p for p in registry.get("packages", []) if p.get("id") != entry["id"]
    ] + [entry]
    registry["updatedAt"] = manifest["generatedAt"]
    tmp = registry_path.with_name(registry_path.name + ".tmp")
    tmp.write_text(json.dumps(registry, ensure_ascii=False, indent=2) + "\n",
                   encoding="utf-8")
    tmp.replace(registry_path)
    return entry


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--src", type=Path, default=DEFAULT_SRC,
                    help="png-dir package directory")
    ap.add_argument("--name", default=DEFAULT_NAME)
    ap.add_argument("--out", type=Path, default=None,
                    help="output .mbtiles (default: beside the source, "
                         "in the Martin-watched textures directory)")
    ap.add_argument("--register", type=Path, default=None,
                    help="texture registry (textures.json) to upsert into")
    args = ap.parse_args(argv)
    out = args.out or (args.src.parent / f"{args.name}.mbtiles")
    manifest = build_sample(args.src, out, args.name)
    print(f"wrote {out} ({manifest['sizeBytes']} bytes, "
          f"{manifest['tileCount']} tiles z{manifest['minzoom']}-"
          f"{manifest['maxzoom']}, sha256={manifest['sha256'][:16]}…)")
    print(f"manifest {out.with_name(args.name + '.manifest.json')}")
    if args.register:
        register(args.register, manifest)
        print(f"registered {args.name} in {args.register}")
    print(f"Martin tile template: /martin/{args.name}/{{z}}/{{x}}/{{y}} "
          "(supervisor reloads in-place after the atomic rename)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
