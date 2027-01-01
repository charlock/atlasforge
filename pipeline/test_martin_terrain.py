#!/usr/bin/env python3
"""Tests for make_sample_mbtiles.py + make_terrain.py + atomic texture
publish (Martin hot-reload path). Stdlib unittest, real Huangshan sample
data from deploy/data, outputs in temp dirs.

Run: python3 -m unittest pipeline.test_martin_terrain  (from repo root)
 or: python3 pipeline/test_martin_terrain.py
"""
from __future__ import annotations

import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import make_sample_mbtiles as sample  # noqa: E402
import make_terrain as terrain  # noqa: E402
import texture_tool as tt  # noqa: E402

REPO = Path(__file__).resolve().parent.parent
TEXTURES = REPO / "deploy" / "data" / "textures"
DEM_DIR = TEXTURES / "huangshan-dem"
DEM_MANIFEST = TEXTURES / "huangshan-dem.manifest.json"


class SampleMbtilesTest(unittest.TestCase):
    def test_build_sample_roundtrip_and_metadata(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "huangshan-dem-mbtiles.mbtiles"
            manifest = sample.build_sample(DEM_DIR, out)
            self.assertEqual(manifest["format"], "mbtiles")
            self.assertEqual(manifest["tileCount"], 7)
            self.assertEqual(manifest["attribution"],
                             "Terrain: AWS Terrain Tiles / SRTM")
            self.assertFalse(manifest["synthetic"])
            metadata, tiles = tt.read_mbtiles(str(out))
            self.assertEqual(metadata["format"], "png")
            self.assertEqual(metadata["atlasforge:encoding"], "terrarium")
            self.assertEqual(len(tiles), 7)
            # TMS row flip: XYZ z13/x6784/y3376 -> tile_row 2^13-1-3376.
            conn = sqlite3.connect(f"file:{out}?mode=ro", uri=True)
            row = conn.execute(
                "SELECT length(tile_data) FROM tiles WHERE zoom_level=13 "
                "AND tile_column=6784 AND tile_row=4815").fetchone()
            conn.close()
            source = (DEM_DIR / "13" / "6784" / "3376.png").read_bytes()
            self.assertEqual(row[0], len(source))
            # No temp file left behind for the Martin watcher to trip on.
            self.assertEqual(sorted(p.name for p in Path(tmp).iterdir()),
                             ["huangshan-dem-mbtiles.manifest.json",
                              "huangshan-dem-mbtiles.mbtiles"])

    def test_register_upserts_registry(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "huangshan-dem-mbtiles.mbtiles"
            manifest = sample.build_sample(DEM_DIR, out)
            registry_path = Path(tmp) / "textures.json"
            registry_path.write_text(json.dumps(
                {"schema": "atlasforge-texture-registry/1", "packages": []}))
            sample.register(registry_path, manifest)
            sample.register(registry_path, manifest)  # idempotent upsert
            registry = json.loads(registry_path.read_text())
            self.assertEqual(len(registry["packages"]), 1)
            self.assertEqual(registry["packages"][0]["id"],
                             "huangshan-dem-mbtiles")


class TexturePublishAtomicTest(unittest.TestCase):
    def test_mbtiles_publish_atomic_and_note(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            built = root / "built.mbtiles"
            manifest = sample.build_sample(DEM_DIR, built)
            dest = root / "textures"
            result = tt.publish_package(manifest, str(built), str(dest))
            self.assertTrue((dest / "huangshan-dem-mbtiles.mbtiles").is_file())
            self.assertEqual(list(dest.glob("*.tmp")), [])
            self.assertIn("/martin/huangshan-dem-mbtiles/{z}/{x}/{y}",
                          result["tileNote"])
            registry = json.loads((dest / "textures.json").read_text())
            self.assertEqual(registry["packages"][0]["format"], "mbtiles")


class TerrainGenerateTest(unittest.TestCase):
    def test_generate_verify_and_honesty_bounds(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "huangshan"
            result = terrain.generate(
                source_dir=DEM_DIR, manifest_path=DEM_MANIFEST,
                out_dir=out, name="huangshan", version="test",
                max_level=12, grid=17, feather_deg=0.006, force=False)
            manifest = result["manifest"]
            self.assertEqual(manifest["attribution"],
                             "Terrain: AWS Terrain Tiles / SRTM")
            self.assertGreater(manifest["observedElevationMaxM"], 1800)
            self.assertLess(manifest["observedElevationMinM"], 300)
            check = terrain.verify(out)
            self.assertTrue(check["ok"], check["errors"])
            self.assertEqual(check["tilesChecked"], manifest["tileCount"])
            # Mesh max is the sampled vertex max, close to observed peak.
            self.assertGreater(check["maxHeightM"], 1700)
            layer = json.loads((out / "layer.json").read_text())
            self.assertEqual(layer["format"], "quantized-mesh-1.0")
            self.assertEqual(layer["scheme"], "tms")
            # Vertex normals declared so Cesium enableLighting can shade
            # relief; every tile must carry the extension bytes.
            self.assertEqual(layer["extensions"], ["octvertexnormals"])
            self.assertIn("octvertexnormals", manifest["vertexNormals"])
            self.assertEqual(layer["available"][0],
                             [{"startX": 0, "startY": 0,
                               "endX": 1, "endY": 0}])
            # Western root tile is flat ellipsoid, never invented terrain.
            root = terrain.decode_terrain(
                (out / "0" / "0" / "0.terrain").read_bytes())
            self.assertTrue(all(abs(h) < 1 for h in root["heights"]))
            self.assertEqual(root["vertexCount"], 17 * 17)
            self.assertEqual(len(root["westIndices"]), 17)
            self.assertTrue(all(0 <= i < root["vertexCount"]
                                for i in root["indices"]))
            # Oct normals present, 2 bytes per vertex (ECEF up rotates
            # across a hemisphere root tile, so values legitimately vary).
            self.assertEqual(len(root["octVertexNormals"]),
                             root["vertexCount"] * 2)
            # A Huangshan tile at the deepest generated level has real
            # relief, so its normals must actually vary (not all up).
            deep = sorted(out.glob("12/*/*.terrain"))
            self.assertTrue(deep)
            varied = False
            for path in deep:
                tile = terrain.decode_terrain(path.read_bytes())
                pairs = {tile["octVertexNormals"][i:i + 2]
                         for i in range(0, len(tile["octVertexNormals"]), 2)}
                if len(pairs) > 20:
                    varied = True
            self.assertTrue(varied, "Huangshan normals do not vary")

    def test_height_outside_dem_is_zero_and_feather_between(self):
        manifest = json.loads(DEM_MANIFEST.read_text())
        dem = terrain.TerrariumDem(DEM_DIR, manifest)
        inside = dem.height(118.169, 30.107, 0.006)
        self.assertGreater(inside, 500)
        # Far outside: exactly ellipsoid.
        self.assertEqual(dem.height(121.5005, 31.2365, 0.006), 0.0)
        # Feather apron: between 0 and the edge elevation.
        min_lng = manifest["bbox"][0]
        apron = dem.height(min_lng - 0.003, 30.107, 0.006)
        edge = dem.height(min_lng, 30.107, 0.006)
        self.assertGreater(apron, 0)
        self.assertLess(apron, edge)

    def test_oct_normal_roundtrip_matches_cesium_decode(self):
        # Cesium octDecodeInRange(x, y, 255): SNorm -> fold -> normalize.
        import math

        def decode(pair):
            x = pair[0] / 255 * 2 - 1
            y = pair[1] / 255 * 2 - 1
            z = 1 - (abs(x) + abs(y))
            if z < 0:
                x, y = ((1 - abs(y)) * (1 if x >= 0 else -1),
                        (1 - abs(x)) * (1 if y >= 0 else -1))
            norm = math.sqrt(x * x + y * y + z * z)
            return x / norm, y / norm, z / norm

        # Geodetic up at Huangshan + a tilted slope normal.
        lng, lat = math.radians(118.169), math.radians(30.107)
        up = (math.cos(lat) * math.cos(lng), math.cos(lat) * math.sin(lng),
              math.sin(lat))
        for vec in (up, (0.2, -0.3, 0.9327379053088177), (-0.6, 0.1, -0.7937)):
            norm = math.sqrt(sum(v * v for v in vec))
            unit = tuple(v / norm for v in vec)
            back = decode(terrain.oct_encode_normal(*unit))
            dot = sum(a * b for a, b in zip(unit, back))
            self.assertGreater(dot, 0.999, f"{unit} -> {back}")

    def test_generate_refuses_missing_licence(self):
        with tempfile.TemporaryDirectory() as tmp:
            bad_manifest = Path(tmp) / "bad.manifest.json"
            manifest = json.loads(DEM_MANIFEST.read_text())
            manifest["license"] = {}
            bad_manifest.write_text(json.dumps(manifest))
            with self.assertRaises(terrain.TerrainError):
                terrain.generate(
                    source_dir=DEM_DIR, manifest_path=bad_manifest,
                    out_dir=Path(tmp) / "out", name="x", version="test",
                    max_level=2, grid=5, feather_deg=0.006, force=False)


if __name__ == "__main__":
    unittest.main(verbosity=2)
