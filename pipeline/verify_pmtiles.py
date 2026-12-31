#!/usr/bin/env python3
"""Verify a PMTiles v3 archive (stdlib only, no network).

Checks: magic/version, header field sanity, root (+leaf) directory
decoding, entry offsets/lengths inside the tile-data section, tile
count vs header counters, and decompresses sample tiles to validate
they are real MVT with named layers and features.

Usage:
    python3 pipeline/verify_pmtiles.py deploy/data/pmtiles/lujiazui-sample.pmtiles
    python3 pipeline/verify_pmtiles.py <file> --json --samples 3

Exit code 0 = all checks passed, 1 = verification failed.
"""
from __future__ import annotations

import argparse
import gzip
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from pmtiles_codec import (  # noqa: E402
    COMPRESSION_GZIP, COMPRESSION_NAMES, COMPRESSION_NONE, HEADER_LEN,
    TILETYPE_NAMES, Entry, Header, deserialize_directory, parse_mvt_layers,
    tileid_to_zxy,
)


def decompress(data: bytes, compression: int, what: str) -> bytes:
    if compression == COMPRESSION_NONE:
        return data
    if compression == COMPRESSION_GZIP:
        return gzip.decompress(data)
    raise ValueError(
        f"{what}: unsupported compression "
        f"{COMPRESSION_NAMES.get(compression, compression)} in this verifier "
        "(gzip/none only; brotli/zstd archives need another tool)")


def collect_entries(blob: bytes, header: Header) -> list[Entry]:
    """Root directory entries, expanding leaf directories (run_length=0)."""
    root = decompress(
        blob[header.root_offset:header.root_offset + header.root_length],
        header.internal_compression, "root directory")
    entries: list[Entry] = []
    for e in deserialize_directory(root):
        if e.run_length == 0:  # leaf directory pointer
            leaf_raw = blob[header.leaf_offset + e.offset:
                            header.leaf_offset + e.offset + e.length]
            leaf = decompress(leaf_raw, header.internal_compression,
                              "leaf directory")
            entries.extend(deserialize_directory(leaf))
        else:
            entries.append(e)
    return entries


def verify(path: Path, samples: int = 3) -> dict:
    blob = path.read_bytes()
    errors: list[str] = []
    header = Header.from_bytes(blob)  # raises on bad magic/version

    for name, off, length in (
            ("root", header.root_offset, header.root_length),
            ("metadata", header.metadata_offset, header.metadata_length),
            ("leaf", header.leaf_offset, header.leaf_length),
            ("tile_data", header.tile_data_offset, header.tile_data_length)):
        if off + length > len(blob):
            errors.append(f"{name} section [{off}, {off + length}) exceeds "
                          f"file size {len(blob)}")
    if header.root_offset < HEADER_LEN:
        errors.append(f"root directory overlaps header (offset {header.root_offset})")
    if header.min_zoom > header.max_zoom:
        errors.append(f"min_zoom {header.min_zoom} > max_zoom {header.max_zoom}")

    metadata = {}
    if header.metadata_length:
        try:
            raw = decompress(
                blob[header.metadata_offset:
                     header.metadata_offset + header.metadata_length],
                header.internal_compression, "metadata")
            metadata = json.loads(raw.decode("utf-8"))
        except Exception as exc:  # noqa: BLE001 - report, don't crash
            errors.append(f"metadata not valid JSON: {exc}")

    entries = collect_entries(blob, header)
    addressed = sum(e.run_length for e in entries)
    if addressed != header.num_addressed_tiles:
        errors.append(f"addressed tiles: header={header.num_addressed_tiles} "
                      f"directory sum={addressed}")
    if len(entries) != header.num_tile_entries:
        errors.append(f"tile entries: header={header.num_tile_entries} "
                      f"directory={len(entries)}")
    contents = {(e.offset, e.length) for e in entries}
    if len(contents) != header.num_tile_contents:
        errors.append(f"tile contents: header={header.num_tile_contents} "
                      f"unique directory contents={len(contents)}")

    zooms: dict[int, int] = {}
    tiles = []
    for e in entries:
        if e.offset + e.length > header.tile_data_length:
            errors.append(f"tile_id {e.tile_id} exceeds tile-data section")
        for run in range(e.run_length):
            z, x, y = tileid_to_zxy(e.tile_id + run)
            zooms[z] = zooms.get(z, 0) + 1
            tiles.append((z, x, y, e))

    # Decompress + MVT-parse sample tiles spread across the archive.
    sample_reports = []
    if tiles and samples > 0:
        picks = sorted({0, len(tiles) // 2, len(tiles) - 1})[:samples] \
            if samples >= 3 else list(range(min(samples, len(tiles))))
        for idx in picks:
            z, x, y, e = tiles[idx]
            raw = blob[header.tile_data_offset + e.offset:
                       header.tile_data_offset + e.offset + e.length]
            try:
                data = decompress(raw, header.tile_compression, f"tile {z}/{x}/{y}")
                layers = parse_mvt_layers(data)
            except Exception as exc:  # noqa: BLE001
                errors.append(f"tile {z}/{x}/{y}: {exc}")
                continue
            sample_reports.append({
                "z": z, "x": x, "y": y,
                "stored_bytes": e.length, "mvt_bytes": len(data),
                "layers": {l.name: l.feature_count for l in layers},
                "total_features": sum(l.feature_count for l in layers),
            })
            if not any(l.feature_count for l in layers):
                errors.append(f"tile {z}/{x}/{y} has layers but zero features")

    return {
        "file": str(path),
        "file_bytes": len(blob),
        "ok": not errors,
        "errors": errors,
        "header": {
            "version": 3,
            "tile_type": TILETYPE_NAMES.get(header.tile_type, header.tile_type),
            "tile_compression": COMPRESSION_NAMES.get(
                header.tile_compression, header.tile_compression),
            "internal_compression": COMPRESSION_NAMES.get(
                header.internal_compression, header.internal_compression),
            "clustered": bool(header.clustered),
            "min_zoom": header.min_zoom, "max_zoom": header.max_zoom,
            "bounds": header.bounds, "center": header.center,
            "center_zoom": header.center_zoom,
            "num_addressed_tiles": header.num_addressed_tiles,
            "num_tile_entries": header.num_tile_entries,
            "num_tile_contents": header.num_tile_contents,
        },
        "tiles_by_zoom": {str(z): zooms[z] for z in sorted(zooms)},
        "metadata_name": metadata.get("name"),
        "metadata_attribution": metadata.get("attribution"),
        "samples": sample_reports,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("file", type=Path)
    ap.add_argument("--json", action="store_true", help="machine-readable output")
    ap.add_argument("--samples", type=int, default=3,
                    help="number of tiles to decompress and MVT-parse")
    args = ap.parse_args()
    try:
        report = verify(args.file, samples=args.samples)
    except Exception as exc:  # noqa: BLE001
        print(f"FAIL {args.file}: {exc}", file=sys.stderr)
        return 1
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        h = report["header"]
        print(f"{'OK  ' if report['ok'] else 'FAIL'} {report['file']} "
              f"({report['file_bytes']} bytes)")
        print(f"  type={h['tile_type']} tile_compression={h['tile_compression']} "
              f"internal={h['internal_compression']} clustered={h['clustered']}")
        print(f"  zoom {h['min_zoom']}-{h['max_zoom']} bounds={h['bounds']} "
              f"center={h['center']}@{h['center_zoom']}")
        print(f"  tiles addressed={h['num_addressed_tiles']} "
              f"entries={h['num_tile_entries']} contents={h['num_tile_contents']} "
              f"by_zoom={report['tiles_by_zoom']}")
        for s in report["samples"]:
            top = sorted(s["layers"].items(), key=lambda kv: -kv[1])[:5]
            print(f"  sample {s['z']}/{s['x']}/{s['y']}: {s['stored_bytes']}B stored, "
                  f"{s['mvt_bytes']}B MVT, {len(s['layers'])} layers, "
                  f"{s['total_features']} features, top={top}")
        for err in report["errors"]:
            print(f"  ERROR: {err}", file=sys.stderr)
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
