#!/usr/bin/env python3
"""Render same-origin raster basemap tiles for Cesium from our PMTiles.

Cesium cannot consume the MapLibre vector style, and pointing it at an
external tile service would break the offline / zero-external-request
rule. This build-time script renders the *same* style.json + PMTiles
package that the 2D map uses into 512px PNG XYZ tiles with headless
Chromium + MapLibre GL (the exact renderer/style the user sees in 2D,
including Chinese labels from the same-origin glyphs), and writes them
to deploy/data/basemap-raster/{z}/{x}/{y}.png plus a manifest with
bounds/zoom/attribution. Nginx serves them same-origin at
/basemap-raster/; the SDK loads them as the default Cesium base layer.

Data provenance: the input PMTiles is our own offline package cut from
OSM data (see its manifest; ODbL, attribution retained in the raster
manifest and in the Cesium credit). No external tiles are fetched:
the local HTTP server below only serves repo files, and Chromium is
launched with all other network effectively unused (page references
only 127.0.0.1 URLs).

Usage:
  python3 pipeline/render_basemap_raster.py \
      [--pmtiles deploy/data/pmtiles/lujiazui-2027.01.01.pmtiles] \
      [--style deploy/data/basemap/style.json] \
      [--out deploy/data/basemap-raster] [--min-zoom 10] [--max-zoom 15] \
      [--chromium /path/to/chrome-headless-shell]

Zoom above the PMTiles maxZoom renders MapLibre overzoom (same vector
data, sharper labels/roads when Cesium zooms in); it does not invent
detail beyond the source package.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import os
import shutil
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

sys.path.insert(0, str(Path(__file__).resolve().parent))
from pmtiles_codec import Header, deserialize_directory, zxy_to_tileid  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
TILE_PX = 512


def load_pmtiles_tiles(path: Path) -> tuple[Header, dict[int, bytes]]:
    data = path.read_bytes()
    header = Header.from_bytes(data[:127])
    root = data[header.root_offset:header.root_offset + header.root_length]
    if header.internal_compression == 2:
        root = gzip.decompress(root)
    entries = deserialize_directory(root)
    # Leaf directories (large packages): resolve one level.
    tiles: dict[int, bytes] = {}
    for e in entries:
        chunk = data[header.tile_data_offset + e.offset:
                     header.tile_data_offset + e.offset + e.length]
        if e.run_length == 0:  # leaf directory pointer
            leaf = data[header.leaf_offset + e.offset:
                        header.leaf_offset + e.offset + e.length]
            if header.internal_compression == 2:
                leaf = gzip.decompress(leaf)
            for le in deserialize_directory(leaf):
                tiles[le.tile_id] = data[
                    header.tile_data_offset + le.offset:
                    header.tile_data_offset + le.offset + le.length]
        else:
            for i in range(e.run_length):
                tiles[e.tile_id + i] = chunk
    return header, tiles


def tile_range(bounds: list[float], z: int) -> list[tuple[int, int]]:
    n = 2 ** z

    def xy(lon: float, lat: float) -> tuple[float, float]:
        x = (lon + 180.0) / 360.0 * n
        y = (1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * n
        return x, y

    x1, y1 = xy(bounds[0], bounds[3])
    x2, y2 = xy(bounds[2], bounds[1])
    return [(x, y)
            for x in range(math.floor(x1), math.floor(x2) + 1)
            for y in range(math.floor(y1), math.floor(y2) + 1)]


def tile_center(z: int, x: int, y: int) -> tuple[float, float]:
    n = 2 ** z
    lon = (x + 0.5) / n * 360.0 - 180.0
    lat = math.degrees(math.atan(math.sinh(
        math.pi * (1.0 - 2.0 * (y + 0.5) / n))))
    return lon, lat


RENDER_PAGE = """<!DOCTYPE html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/maplibre-gl.css">
<style>html,body,#map{margin:0;width:512px;height:512px;overflow:hidden}
.maplibregl-ctrl-attrib{display:none}</style></head>
<body><div id="map"></div>
<script type="module">
import * as maplibregl from "/maplibre-gl.mjs";
const q = new URLSearchParams(location.search);
const z = +q.get("z"), x = +q.get("x"), y = +q.get("y");
maplibregl.setWorkerUrl("/maplibre-gl-worker.mjs");
const style = await (await fetch("/style.json")).json();
const map = new maplibregl.Map({
  container: "map", style, interactive: false, attributionControl: false,
  fadeDuration: 0, preserveDrawingBuffer: true,
  center: [ +q.get("lon"), +q.get("lat") ], zoom: z,
  // Exact tile framing: 512px viewport at zoom z == one XYZ tile.
  maxBounds: undefined,
});
map.on("idle", async () => {
  const blob = await new Promise(r => map.getCanvas().toBlob(r, "image/png"));
  await fetch(`/upload/${z}/${x}/${y}`, { method: "POST", body: blob });
  document.title = "tile-done";
});
map.on("error", (e) => { document.title = "tile-error:" + (e.error?.message ?? e); });
</script></body></html>"""


def make_handler(tiles: dict[int, bytes], style: dict, basemap_dir: Path,
                 maplibre_dist: Path, out_dir: Path):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):  # quiet
            pass

        def _send(self, code: int, body: bytes, ctype: str,
                  extra: dict | None = None):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            for k, v in (extra or {}).items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            parts = urlparse(self.path).path.strip("/").split("/")
            if len(parts) == 4 and parts[0] == "upload":
                length = int(self.headers.get("Content-Length", 0))
                body = self.rfile.read(length)
                dest = out_dir / parts[1] / parts[2] / f"{parts[3]}.png"
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(body)
                return self._send(200, b"ok", "text/plain")
            return self._send(404, b"not found", "text/plain")

        def do_GET(self):
            path = urlparse(self.path).path
            if path == "/render.html":
                return self._send(200, RENDER_PAGE.encode(), "text/html")
            if path == "/style.json":
                return self._send(200, json.dumps(style).encode(),
                                  "application/json")
            if path in ("/maplibre-gl.mjs", "/maplibre-gl.css",
                        "/maplibre-gl-worker.mjs",
                        "/maplibre-gl-shared.mjs"):
                f = maplibre_dist / path[1:]
                ctype = "text/css" if path.endswith(".css") \
                    else "application/javascript"
                return self._send(200, f.read_bytes(), ctype)
            if path.startswith("/martin/"):
                parts = path.strip("/").split("/")
                # /martin/<pkg>/{z}/{x}/{y}
                z, x, y = (int(parts[-3]), int(parts[-2]), int(parts[-1]))
                raw = tiles.get(zxy_to_tileid(z, x, y))
                if raw is None:
                    # Outside the package: empty tile (background only).
                    return self._send(204, b"", "application/x-protobuf")
                # PMTiles stores tiles gzip-compressed; serve as-is.
                return self._send(200, raw, "application/x-protobuf",
                                  {"Content-Encoding": "gzip"})
            if path.startswith("/basemap/"):
                f = basemap_dir / path[len("/basemap/"):]
                if f.is_file() and basemap_dir in f.resolve().parents:
                    ctype = {".pbf": "application/x-protobuf",
                             ".png": "image/png",
                             ".json": "application/json"}.get(
                                 f.suffix, "application/octet-stream")
                    return self._send(200, f.read_bytes(), ctype)
                return self._send(404, b"not found", "text/plain")
            return self._send(404, b"not found", "text/plain")

    return Handler


def find_chromium(explicit: str | None) -> str:
    if explicit:
        return explicit
    for name in ("chromium", "chromium-browser", "google-chrome",
                 "chrome-headless-shell"):
        found = shutil.which(name)
        if found:
            return found
    cache = Path.home() / ".cache/ms-playwright"
    for cand in sorted(cache.glob(
            "chromium_headless_shell-*/chrome-headless-shell-linux64/"
            "chrome-headless-shell")):
        return str(cand)
    raise SystemExit("no Chromium found; pass --chromium")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--pmtiles", default=str(
        ROOT / "deploy/data/pmtiles/lujiazui-2027.01.01.pmtiles"))
    ap.add_argument("--style", default=str(
        ROOT / "deploy/data/basemap/style.json"))
    ap.add_argument("--out", default=str(ROOT / "deploy/data/basemap-raster"))
    ap.add_argument("--min-zoom", type=int, default=10)
    ap.add_argument("--max-zoom", type=int, default=15)
    ap.add_argument("--chromium", default=None)
    args = ap.parse_args()

    pmtiles_path = Path(args.pmtiles)
    style_path = Path(args.style)
    out = Path(args.out)
    header, tiles = load_pmtiles_tiles(pmtiles_path)
    bounds = header.bounds
    print(f"pmtiles {pmtiles_path.name}: {len(tiles)} tiles, "
          f"z{header.min_zoom}-{header.max_zoom}, bounds {bounds}")

    style = json.loads(style_path.read_text())
    # Same style as 2D, pointed at the local tile server; glyphs/sprite
    # absolutized to the local server so labels render identically.
    server = ThreadingHTTPServer(("127.0.0.1", 0), object)  # placeholder
    port = server.server_address[1]
    server.server_close()
    base = f"http://127.0.0.1:{port}"
    for src in style.get("sources", {}).values():
        if src.get("type") == "vector":
            src["tiles"] = [f"{base}/martin/pkg/{{z}}/{{x}}/{{y}}"]
            src["minzoom"] = 0
            src["maxzoom"] = header.max_zoom
    if style.get("glyphs"):
        style["glyphs"] = f"{base}/basemap/glyphs/{{fontstack}}/{{range}}.pbf"
    if style.get("sprite"):
        style["sprite"] = f"{base}/basemap/sprites-v2/sprite"

    maplibre_dist = ROOT / "node_modules/maplibre-gl/dist"
    handler = make_handler(tiles, style, style_path.parent, maplibre_dist, out)
    server = ThreadingHTTPServer(("127.0.0.1", port), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    chromium = find_chromium(args.chromium)
    print(f"rendering with {chromium} via {base}")

    if out.exists():
        shutil.rmtree(out)
    total_bytes = 0
    count = 0
    for z in range(args.min_zoom, args.max_zoom + 1):
        for (x, y) in tile_range(bounds, z):
            lon, lat = tile_center(z, x, y)
            dest = out / str(z) / str(x) / f"{y}.png"
            dest.parent.mkdir(parents=True, exist_ok=True)
            url = (f"{base}/render.html?z={z}&x={x}&y={y}"
                   f"&lon={lon}&lat={lat}")
            cmd = [chromium, "--headless", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
                   "--use-gl=swiftshader", "--no-sandbox",
                   "--hide-scrollbars", f"--window-size={TILE_PX},{TILE_PX}",
                   url]
            env = {**os.environ}
            for k in list(env):
                if "proxy" in k.lower():
                    del env[k]
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT, text=True,
                                    env=env)
            try:
                # Page POSTs the canvas PNG back on map idle; wait for it.
                import time
                deadline = time.time() + 30
                while time.time() < deadline:
                    if dest.is_file() and dest.stat().st_size > 1000:
                        break
                    if proc.poll() is not None:
                        break
                    time.sleep(0.2)
            finally:
                proc.kill()
            if not dest.is_file() or dest.stat().st_size < 1000:
                out_log = proc.stdout.read() if proc.stdout else ""
                print(out_log, file=sys.stderr)
                raise SystemExit(f"render failed for {z}/{x}/{y}")
            # Palette-quantize: flat-colour cartography compresses ~3x
            # with no visible label degradation at 256 colours.
            try:
                from PIL import Image
                img = Image.open(dest).convert("RGB").quantize(256)
                img.save(dest, "PNG", optimize=True)
            except ImportError:
                pass
            total_bytes += dest.stat().st_size
            count += 1
        print(f"z{z} done")
    server.shutdown()

    manifest = {
        "name": "basemap-raster",
        "kind": "basemap-raster-xyz-png",
        "tileSize": TILE_PX,
        "minZoom": args.min_zoom,
        "maxZoom": args.max_zoom,
        "bounds": bounds,
        "tileCount": count,
        "bytes": total_bytes,
        "attribution": "© OpenStreetMap contributors",
        "license": "ODbL-1.0 (OpenStreetMap data); attribution required",
        "source": (f"Rendered at build time by "
                   f"pipeline/render_basemap_raster.py from our own "
                   f"offline vector package {pmtiles_path.name} "
                   f"(sha256 {hashlib.sha256(pmtiles_path.read_bytes()).hexdigest()}) "
                   f"with the same style.json as the 2D map; no external "
                   f"tiles fetched. Zoom above the package maxZoom "
                   f"({header.max_zoom}) is vector overzoom."),
        "coverageNote": ("Raster basemap covers only the package bounds; "
                         "outside them Cesium shows the plain globe "
                         "colour (declared degradation, not imagery)."),
    }
    (out / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
    print(f"wrote {count} tiles, {total_bytes} bytes -> {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
