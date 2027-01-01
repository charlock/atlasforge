#!/usr/bin/env python3
"""Tests for offline_map.py (stdlib unittest, no network beyond loopback).

Run: python3 -m unittest pipeline.test_offline_map  (from repo root)
 or: python3 pipeline/test_offline_map.py
"""
from __future__ import annotations

import hashlib
import json
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import offline_map as om  # noqa: E402

REPO = Path(__file__).resolve().parent.parent
SAMPLE = REPO / "deploy" / "data" / "pmtiles" / "lujiazui-sample.pmtiles"
STYLE = REPO / "deploy" / "data" / "basemap" / "style.json"
SPRITES = REPO / "deploy" / "data" / "basemap" / "sprites"


class EstimateTest(unittest.TestCase):
    def test_world_z0_one_tile(self):
        est = om.estimate([-180, -85, 180, 85], 0, 0)
        self.assertEqual(est["gridTileCount"], 1)

    def test_lujiazui_counts_and_range(self):
        est = om.estimate([121.47, 31.22, 121.53, 31.26], 0, 14)
        self.assertEqual(est["tilesByZoom"]["14"]["tiles"], 12)
        b = est["estimatedBytes"]
        self.assertLess(b["low"], b["typical"])
        self.assertLess(b["typical"], b["high"])
        self.assertIn("Uncalibrated", est["assumptions"])

    def test_invalid_bbox_and_zoom(self):
        with self.assertRaises(om.ToolError):
            om.parse_bbox("121.53,31.22,121.47,31.26")
        with self.assertRaises(om.ToolError):
            om.estimate([0, 0, 1, 1], 5, 4)


class _RangeHandler(BaseHTTPRequestHandler):
    payload = b"x" * 100_000
    seen_ranges: list = []
    fail_first = False
    requests = 0

    def log_message(self, *args):  # silence
        pass

    def do_GET(self):
        type(self).requests += 1
        if type(self).fail_first and type(self).requests == 1:
            self.send_response(500)
            self.end_headers()
            return
        rng = self.headers.get("Range")
        type(self).seen_ranges.append(rng)
        data = type(self).payload
        if rng:
            start = int(rng.removeprefix("bytes=").removesuffix("-"))
            body = data[start:]
            self.send_response(206)
            self.send_header("Content-Range",
                             f"bytes {start}-{len(data) - 1}/{len(data)}")
        else:
            body = data
            self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class FetchTest(unittest.TestCase):
    def setUp(self):
        _RangeHandler.seen_ranges = []
        _RangeHandler.requests = 0
        _RangeHandler.fail_first = False
        self.server = HTTPServer(("127.0.0.1", 0), _RangeHandler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/x.osm.pbf"
        self.tmp = tempfile.TemporaryDirectory()
        self.dest = Path(self.tmp.name) / "x.osm.pbf"

    def tearDown(self):
        self.server.shutdown()
        self.tmp.cleanup()

    def test_resume_from_part(self):
        part = self.dest.with_name(self.dest.name + ".part")
        part.write_bytes(_RangeHandler.payload[:40_000])
        result = om.fetch_file(self.url, self.dest, backoff_seconds=0.01)
        self.assertEqual(_RangeHandler.seen_ranges, ["bytes=40000-"])
        self.assertEqual(result["resumedFromBytes"], 40_000)
        self.assertEqual(self.dest.read_bytes(), _RangeHandler.payload)
        self.assertEqual(
            result["sha256"],
            hashlib.sha256(_RangeHandler.payload).hexdigest())

    def test_retry_then_success(self):
        _RangeHandler.fail_first = True
        result = om.fetch_file(self.url, self.dest, retries=2,
                               backoff_seconds=0.01)
        self.assertEqual(result["attempts"], 2)
        self.assertEqual(self.dest.read_bytes(), _RangeHandler.payload)

    def test_sha256_mismatch_keeps_part_no_dest(self):
        with self.assertRaises(om.ToolError) as ctx:
            om.fetch_file(self.url, self.dest, expected_sha256="0" * 64,
                          backoff_seconds=0.01)
        self.assertEqual(ctx.exception.code, "SHA256_MISMATCH")
        self.assertFalse(self.dest.exists())


@unittest.skipUnless(SAMPLE.is_file(), "sample PMTiles not in repo")
class PackagePublishTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def _package(self, **kw):
        return om.package_offline(
            pmtiles=SAMPLE, name="lujiazui", version="2027.01.01",
            out_dir=self.root / "out", style=STYLE, sprites_dir=SPRITES,
            provenance={"source": "test", "cutPerformed": False}, **kw)

    def test_package_manifest_and_verify(self):
        result = self._package()
        manifest = result["manifest"]
        self.assertEqual(manifest["kind"], "offline-map-package")
        self.assertEqual(manifest["attribution"],
                         "© OpenStreetMap contributors")
        self.assertFalse(manifest["cutPerformed"])
        self.assertEqual(manifest["includedAssets"],
                         ["pmtiles", "style", "sprites"])
        self.assertEqual(manifest["excludedAssets"], ["glyphs"])
        for asset in manifest["assets"]:
            data = (Path(result["packageDir"]) / asset["path"]).read_bytes()
            self.assertEqual(hashlib.sha256(data).hexdigest(), asset["sha256"])
        self.assertTrue(manifest["verification"]["ok"])

    def test_publish_index_alignment_and_replace(self):
        pkg = self._package()["packageDir"]
        deploy = self.root / "deploy-data"
        first = om.publish_package(package_dir=Path(pkg), deploy_dir=deploy)
        entry = first["entry"]
        # Fields basemap.mjs normalize() reads.
        for field in ("id", "name", "version", "crs", "format", "file",
                      "bounds", "center", "minZoom", "maxZoom", "bytes",
                      "sha256", "attribution"):
            self.assertIn(field, entry)
        self.assertEqual(entry["id"], "lujiazui-2027.01.01")
        self.assertTrue(entry["sample"])  # cutPerformed=false is stamped
        self.assertTrue((deploy / "pmtiles" / entry["file"]).is_file())
        second = om.publish_package(package_dir=Path(pkg), deploy_dir=deploy)
        self.assertEqual(second["packageCount"], 1)  # replaced, not duplicated
        index = json.loads((deploy / "basemap-packages.json").read_text())
        self.assertEqual(len(index["packages"]), 1)

    def test_mbtiles_package_publish_and_rollback_retention(self):
        sample_mbtiles = (REPO / "deploy" / "data" / "textures"
                          / "huangshan-dem-mbtiles.mbtiles")
        result = om.package_offline(
            mbtiles=sample_mbtiles, name="huangshan-dem",
            version="2027.01.01", out_dir=self.root / "out",
            provenance={
                "license": "Open data, attribution required; composite "
                           "incl. SRTM (NASA/USGS)",
                "source": "AWS Terrain Tiles terrarium, repackaged"})
        manifest = result["manifest"]
        self.assertEqual(manifest["format"], "mbtiles")
        self.assertEqual(manifest["includedAssets"], ["mbtiles"])
        self.assertEqual(manifest["attribution"],
                         "Terrain: AWS Terrain Tiles / SRTM")
        self.assertEqual(manifest["verification"]["tileCount"], 7)
        deploy = self.root / "deploy-data"
        first = om.publish_package(
            package_dir=Path(result["packageDir"]), deploy_dir=deploy)
        self.assertEqual(first["entry"]["format"], "mbtiles")
        self.assertTrue(
            (deploy / "mbtiles" / "huangshan-dem-2027.01.01.mbtiles").is_file())
        self.assertIn("no container restart", first["note"])
        # A newer version publishes alongside; the old package stays on
        # disk (and served) for rollback.
        newer = om.package_offline(
            mbtiles=sample_mbtiles, name="huangshan-dem",
            version="2027.02.01", out_dir=self.root / "out",
            provenance={"license": "Open data, attribution required"})
        second = om.publish_package(
            package_dir=Path(newer["packageDir"]), deploy_dir=deploy)
        self.assertEqual(second["packageCount"], 2)
        self.assertTrue(
            (deploy / "mbtiles" / "huangshan-dem-2027.01.01.mbtiles").is_file())
        self.assertTrue(
            (deploy / "mbtiles" / "huangshan-dem-2027.02.01.mbtiles").is_file())

    def test_mbtiles_package_requires_licence(self):
        sample_mbtiles = (REPO / "deploy" / "data" / "textures"
                          / "huangshan-dem-mbtiles.mbtiles")
        with self.assertRaises(om.ToolError) as ctx:
            om.package_offline(
                mbtiles=sample_mbtiles, name="huangshan-dem",
                version="2027.01.01", out_dir=self.root / "out")
        self.assertEqual(ctx.exception.code, "LICENSE_REQUIRED")

    def test_verify_mbtiles(self):
        sample_mbtiles = (REPO / "deploy" / "data" / "textures"
                          / "huangshan-dem-mbtiles.mbtiles")
        result = om.verify_mbtiles(sample_mbtiles)
        self.assertTrue(result["ok"], result["errors"])
        self.assertEqual(result["tileCount"], 7)
        self.assertEqual(result["tilesByZoom"],
                         {"10": 1, "11": 1, "12": 1, "13": 4})

    def test_publish_refuses_corrupted_package(self):
        pkg = Path(self._package()["packageDir"])
        tile = pkg / "lujiazui-2027.01.01.pmtiles"
        tile.write_bytes(tile.read_bytes() + b"corrupt")
        with self.assertRaises(om.ToolError) as ctx:
            om.publish_package(package_dir=pkg, deploy_dir=self.root / "d")
        self.assertEqual(ctx.exception.code, "SHA256_MISMATCH")

    def test_build_sample_fallback_is_explicit(self):
        out = self.root / "fallback.pmtiles"
        result = om.build_pmtiles(
            pbf=None, out=out, bbox=[121.47, 31.22, 121.53, 31.26],
            min_zoom=0, max_zoom=14, sample_fallback=SAMPLE)
        self.assertFalse(result["cutPerformed"])
        self.assertIn("NO Planetiler cut", result["warning"])

    def test_build_missing_tool_is_explicit(self):
        with self.assertRaises(om.ToolError) as ctx:
            om.build_pmtiles(
                pbf=SAMPLE, out=self.root / "x.pmtiles", bbox=None,
                min_zoom=0, max_zoom=14, java="/nonexistent/java",
                planetiler_jar=self.root / "nope.jar")
        self.assertEqual(ctx.exception.code, "MISSING_TOOL")
        self.assertEqual(ctx.exception.exit_code, 3)
        self.assertIn("Java 25+", str(ctx.exception))


if __name__ == "__main__":
    unittest.main(verbosity=2)
