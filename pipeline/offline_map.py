#!/usr/bin/env python3
"""AtlasForge offline-map acquisition tool (tool 1) — stdlib only.

Subcommands: estimate / fetch / build / package / verify / publish.
Build-time only: fetching OSM data and cutting tiles needs network and
(for build) a JDK + Planetiler
(Planetiler v0.12 requires Java 25+; older releases ran on 21+); the runtime stack never runs this.

Honesty rules (same as the rest of the pipeline):
  - Missing java / Planetiler is an explicit error with install guidance,
    never a silent fallback. The sample-PMTiles fallback exists only when
    explicitly requested (--sample-fallback) and is stamped
    cutPerformed=false in every manifest it touches.
  - Estimates are ranges with the per-tile size assumptions printed;
    they are NOT measured sizes.
  - Progress lines report only what was actually observed (bytes read /
    percent lines emitted by Planetiler). Unknown totals stay unknown.

Machine-readable protocol (consumed by services/api/src/offline.mjs):
  PROGRESS stage=<stage> [percent=<0-100>] [bytes=<n>] [total=<n>]
  RESULT <single-line JSON>          (last line, also on failure)
Human log lines go to stdout, errors to stderr.
Exit codes: 0 ok, 1 failure, 2 usage/validation, 3 missing external tool.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from make_manifest import ATTRIBUTION, build_manifest  # noqa: E402
from verify_pmtiles import verify as verify_pmtiles  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parent.parent
LICENSE = ("ODbL-1.0 (OpenStreetMap data); attribution required, "
           "share-alike applies to derived databases")
# Verified against pipeline/README.md / Geofabrik layout. Any other
# Geofabrik extract can be addressed with --geofabrik <path> or --url.
GEOFABRIK_AREAS = {
    "china": "asia/china",
    "shanghai": "asia/china/shanghai",
    "jiangsu": "asia/china/jiangsu",
}
NAME_PATTERN = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
MAX_MERCATOR_LAT = 85.05112878


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def emit_result(payload: dict) -> None:
    print("RESULT " + json.dumps(payload, ensure_ascii=False), flush=True)


def emit_progress(stage: str, percent=None, bytes_done=None, total=None) -> None:
    parts = [f"PROGRESS stage={stage}"]
    if percent is not None:
        parts.append(f"percent={max(0.0, min(100.0, float(percent))):.1f}")
    if bytes_done is not None:
        parts.append(f"bytes={int(bytes_done)}")
    if total is not None:
        parts.append(f"total={int(total)}")
    print(" ".join(parts), flush=True)


class ToolError(Exception):
    def __init__(self, message: str, exit_code: int = 1, code: str = "FAILED"):
        super().__init__(message)
        self.exit_code = exit_code
        self.code = code


# ---------------------------------------------------------------- estimate
def parse_bbox(raw) -> list[float]:
    if isinstance(raw, (list, tuple)):
        parts = [float(v) for v in raw]
    else:
        parts = [float(p.strip()) for p in str(raw).split(",")]
    if len(parts) != 4:
        raise ToolError("bbox must be minLon,minLat,maxLon,maxLat", 2, "INVALID_BBOX")
    min_lon, min_lat, max_lon, max_lat = parts
    if not (-180 <= min_lon < max_lon <= 180 and -90 <= min_lat < max_lat <= 90):
        raise ToolError(
            "bbox must satisfy -180<=minLon<maxLon<=180 and "
            "-90<=minLat<maxLat<=90 (antimeridian-crossing boxes unsupported)",
            2, "INVALID_BBOX")
    return parts


def tile_range(bbox: list[float], zoom: int) -> tuple[int, int, int, int]:
    """Inclusive (x_min, y_min, x_max, y_max) Web-Mercator tile range."""
    n = 2 ** zoom
    min_lon, min_lat, max_lon, max_lat = bbox
    min_lat = max(-MAX_MERCATOR_LAT, min_lat)
    max_lat = min(MAX_MERCATOR_LAT, max_lat)

    def x_of(lon: float) -> int:
        return max(0, min(n - 1, int((lon + 180.0) / 360.0 * n)))

    def y_of(lat: float) -> int:
        rad = math.radians(lat)
        return max(0, min(n - 1, int(
            (1.0 - math.log(math.tan(rad) + 1.0 / math.cos(rad)) / math.pi) / 2.0 * n)))

    return x_of(min_lon), y_of(max_lat), x_of(max_lon), y_of(min_lat)


# Per-addressed-tile stored-size assumptions (gzip MVT, OpenMapTiles schema).
# Anchor: the bundled Lujiazui sample is 1,549,334 bytes / 16 tiles ≈ 97 KB
# per tile at z10-14 in dense urban fabric — that is the "dense" scenario,
# not the typical one. Low-zoom tiles aggregate more features per tile, so
# they are assumed larger; empty tiles are omitted by Planetiler, so the
# grid count is an upper bound on addressed tiles. These are planning
# assumptions, uncalibrated against a formal Planetiler cut of a city
# package; the estimate says so in its output.
def _bytes_per_tile(zoom: int) -> dict[str, int]:
    if zoom <= 6:
        return {"sparse": 20_000, "typical": 80_000, "dense": 250_000}
    if zoom <= 9:
        return {"sparse": 10_000, "typical": 45_000, "dense": 140_000}
    if zoom <= 12:
        return {"sparse": 6_000, "typical": 30_000, "dense": 95_000}
    return {"sparse": 4_000, "typical": 22_000, "dense": 95_000}


def estimate(bbox: list[float], min_zoom: int, max_zoom: int) -> dict:
    if not (0 <= min_zoom <= max_zoom <= 18):
        raise ToolError("zoom must satisfy 0<=minZoom<=maxZoom<=18", 2, "INVALID_ZOOM")
    by_zoom = {}
    totals = {"sparse": 0, "typical": 0, "dense": 0}
    tile_total = 0
    for z in range(min_zoom, max_zoom + 1):
        x0, y0, x1, y1 = tile_range(bbox, z)
        count = (x1 - x0 + 1) * (y1 - y0 + 1)
        per = _bytes_per_tile(z)
        by_zoom[str(z)] = {"tiles": count, "bytesPerTile": per}
        tile_total += count
        for k in totals:
            totals[k] += count * per[k]
    min_lon, min_lat, max_lon, max_lat = bbox
    mid_lat = math.radians((min_lat + max_lat) / 2.0)
    width_km = (max_lon - min_lon) * 111.32 * math.cos(mid_lat)
    height_km = (max_lat - min_lat) * 110.57
    return {
        "bbox": bbox, "minZoom": min_zoom, "maxZoom": max_zoom,
        "areaKm2Approx": round(width_km * height_km, 2),
        "gridTileCount": tile_total,
        "tilesByZoom": by_zoom,
        "estimatedBytes": {
            "low": totals["sparse"], "typical": totals["typical"],
            "high": totals["dense"],
        },
        "assumptions": (
            "Grid tile count is exact for the bbox; addressed tiles will be "
            "<= that (empty tiles omitted). Byte range = grid tiles x "
            "assumed stored bytes/tile per zoom band (sparse/typical/dense; "
            "dense anchored on the Lujiazui sample ~97KB/tile z10-14). "
            "Uncalibrated planning estimate, not a measured size; actual "
            "size depends on feature density and Planetiler simplification. "
            "Excludes style/glyphs/sprites (glyphs alone ~49MB in repo) "
            "and the source PBF download."),
        "crs": "EPSG:4326",
    }


# ------------------------------------------------------------------- fetch
def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _open(url: str, offset: int, timeout: float):
    req = urllib.request.Request(url, headers={
        "User-Agent": "AtlasForge-offline-map/1.0 (build-time OSM fetch)",
        **({"Range": f"bytes={offset}-"} if offset > 0 else {}),
    })
    return urllib.request.urlopen(req, timeout=timeout)


def fetch_file(url: str, dest: Path, *, expected_sha256: str | None = None,
               retries: int = 4, backoff_seconds: float = 2.0,
               timeout: float = 60.0, stage: str = "fetch") -> dict:
    """Download with Range resume + exponential backoff; atomic rename.

    A pre-existing <dest>.part is resumed. If the server ignores Range
    (200 instead of 206) the partial file is discarded and restarted —
    recorded in the result, never silently spliced.
    """
    if not re.match(r"^https?://", url):
        raise ToolError(f"only http(s) URLs are supported: {url}", 2, "INVALID_URL")
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".part")
    resumed_from = part.stat().st_size if part.exists() else 0
    restarted = False
    total = None
    attempt = 0
    while True:
        attempt += 1
        offset = part.stat().st_size if part.exists() else 0
        try:
            with _open(url, offset, timeout) as resp:
                status = getattr(resp, "status", 200)
                if offset > 0 and status == 200:
                    restarted = True
                    offset = 0
                if offset > 0 and status == 206:
                    crange = resp.headers.get("Content-Range", "")
                    m = re.match(r"bytes (\d+)-", crange)
                    if not m or int(m.group(1)) != offset:
                        raise ToolError(
                            f"server resumed at wrong offset (Content-Range: "
                            f"{crange!r}, wanted {offset}); refusing to splice",
                            1, "FETCH_RANGE_MISMATCH")
                length = resp.headers.get("Content-Length")
                total = (offset + int(length)) if length else None
                mode = "ab" if offset > 0 and status == 206 else "wb"
                done = offset if mode == "ab" else 0
                last_pct = -1.0
                with part.open(mode) as fh:
                    while True:
                        chunk = resp.read(256 * 1024)
                        if not chunk:
                            break
                        fh.write(chunk)
                        done += len(chunk)
                        if total:
                            pct = done * 100.0 / total
                            if pct - last_pct >= 1.0:
                                last_pct = pct
                                emit_progress(stage, pct, done, total)
                        else:
                            emit_progress(stage, None, done, None)
            break
        except (urllib.error.URLError, OSError, TimeoutError) as exc:
            if attempt > retries:
                raise ToolError(
                    f"download failed after {attempt} attempt(s): {url}: {exc} "
                    f"(partial file kept at {part} for resume)", 1, "FETCH_FAILED")
            wait = backoff_seconds * (2 ** (attempt - 1))
            print(f"fetch attempt {attempt} failed ({exc}); "
                  f"retrying in {wait:.1f}s, resuming from "
                  f"{part.stat().st_size if part.exists() else 0} bytes", flush=True)
            time.sleep(wait)
    size = part.stat().st_size
    if total is not None and size != total:
        raise ToolError(
            f"download incomplete: got {size} of {total} bytes; "
            f"partial file kept at {part}", 1, "FETCH_INCOMPLETE")
    digest = sha256_file(part)
    if expected_sha256 and digest.lower() != expected_sha256.lower():
        raise ToolError(
            f"sha256 mismatch for {url}: expected {expected_sha256}, got "
            f"{digest}; partial file kept at {part}, destination untouched",
            1, "SHA256_MISMATCH")
    os.replace(part, dest)
    emit_progress(stage, 100.0, size, total or size)
    return {"url": url, "file": str(dest), "bytes": size, "sha256": digest,
            "resumedFromBytes": resumed_from, "restarted": restarted,
            "attempts": attempt}


def fetch_geofabrik_md5(url: str, timeout: float = 30.0) -> str | None:
    """Geofabrik publishes <file>.md5 next to each extract; use it when the
    caller gave no sha256. Returns None when unavailable (not an error)."""
    try:
        with _open(url + ".md5", 0, timeout) as resp:
            text = resp.read(4096).decode("utf-8", "replace")
        m = re.search(r"\b([0-9a-fA-F]{32})\b", text)
        return m.group(1).lower() if m else None
    except Exception:  # noqa: BLE001 - md5 sidecar is best-effort
        return None


def md5_file(path: Path) -> str:
    h = hashlib.md5()  # noqa: S324 - Geofabrik publishes md5; integrity only
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


# ------------------------------------------------------------------- build

def _jvm_proxy_opts() -> list[str]:
    """Translate http(s)_proxy env vars to JVM system properties.

    curl/python honour the env proxy; the JVM does not, and Planetiler's
    auxiliary-source downloads then fail with opaque SSL errors behind a
    proxy. Host/port only: proxy credentials in the URL are NOT forwarded
    (Planetiler would need them in argv, visible in ps/job logs)."""
    opts = []
    for scheme in ("https", "http"):
        raw = os.environ.get(f"{scheme}_proxy") or os.environ.get(f"{scheme.upper()}_PROXY")
        if not raw:
            continue
        parsed = urllib.parse.urlparse(raw if "://" in raw else f"http://{raw}")
        if parsed.hostname:
            opts += [f"-D{scheme}.proxyHost={parsed.hostname}",
                     f"-D{scheme}.proxyPort={parsed.port or 80}"]
    return opts

def _java_version(java: str) -> str:
    try:
        out = subprocess.run([java, "-version"], capture_output=True,
                             text=True, timeout=30)
        lines = (out.stderr or out.stdout).strip().splitlines()
        # JVM warnings (e.g. hsperfdata) can precede the version line.
        return next((l for l in lines if "version" in l),
                    lines[0] if lines else "unknown")
    except Exception as exc:  # noqa: BLE001
        return f"unavailable ({exc})"


def build_pmtiles(*, pbf: Path | None, out: Path, bbox: list[float] | None,
                  min_zoom: int, max_zoom: int, java: str | None = None,
                  planetiler_jar: Path | None = None,
                  download_planetiler: bool = False,
                  planetiler_version: str = "latest",
                  download_sources: bool = False,
                  aux_paths: dict | None = None,
                  java_mem: str = "4g", sample_fallback: Path | None = None,
                  timeout_seconds: float | None = None,
                  work_dir: Path | None = None) -> dict:
    out.parent.mkdir(parents=True, exist_ok=True)
    if sample_fallback is not None:
        if not sample_fallback.is_file():
            raise ToolError(f"sample fallback not found: {sample_fallback}",
                            2, "SAMPLE_NOT_FOUND")
        print("WARNING: --sample-fallback given: copying the prebuilt sample "
              "PMTiles. NO Planetiler cut is performed; this is not a "
              "production basemap for the requested bbox.", flush=True)
        shutil.copyfile(sample_fallback, out)
        result = {
            "file": str(out), "bytes": out.stat().st_size,
            "sha256": sha256_file(out), "cutPerformed": False,
            "engine": "sample-fallback (no cut)",
            "sampleSource": str(sample_fallback),
            "warning": "NO Planetiler cut performed: sample PMTiles copied "
                       "verbatim; coverage/zoom are "
                       "the sample's, not the requested bbox/zoom.",
            "requestedBbox": bbox, "requestedZoom": [min_zoom, max_zoom],
            "generatedAt": now_iso(),
        }
        _write_sidecar(out, ".build.json", result)
        emit_progress("build", 100.0)
        return result

    java_bin = java or shutil.which("java")
    jar = planetiler_jar or (
        Path(os.environ["PLANETILER_JAR"]) if os.environ.get("PLANETILER_JAR")
        else REPO_ROOT / "pipeline" / ".work" / f"planetiler-{planetiler_version}.jar")
    if download_planetiler and not jar.is_file():
        url = ("https://github.com/onthegomap/planetiler/releases/latest/"
               "download/planetiler.jar" if planetiler_version == "latest" else
               "https://github.com/onthegomap/planetiler/releases/download/"
               f"{planetiler_version}/planetiler.jar")
        print(f"downloading Planetiler: {url}", flush=True)
        fetch_file(url, jar, stage="fetch-planetiler")
    missing = []
    if not java_bin or not Path(java_bin).exists() and not shutil.which(str(java_bin)):
        missing.append("java (JDK; Planetiler v0.12 needs 25+, older 21+)")
    if not jar.is_file():
        missing.append(f"planetiler.jar at {jar}")
    if missing:
        raise ToolError(
            "cannot cut tiles: missing " + " and ".join(missing) + ". "
            "Install a JDK on the BUILD machine (runtime needs no Java; "
            "Planetiler v0.12 requires Java 25+, older releases 21+), "
            "then either pass --planetiler-jar <path>, set PLANETILER_JAR, "
            "or re-run with --download-planetiler. To only exercise the "
            "packaging path, pass --sample-fallback "
            "deploy/data/pmtiles/lujiazui-sample.pmtiles (explicitly not a "
            "real cut).", 3, "MISSING_TOOL")
    if pbf is None or not pbf.is_file():
        raise ToolError(f"PBF input not found: {pbf} (fetch it first)",
                        2, "PBF_NOT_FOUND")

    tmp_out = out.with_name(out.name + ".tmp.pmtiles")
    cmd = [str(java_bin), f"-Xmx{java_mem}", *_jvm_proxy_opts(),
           "-jar", str(jar),
           f"--osm-path={pbf}", f"--minzoom={min_zoom}",
           f"--maxzoom={max_zoom}", f"--output={tmp_out}", "--force"]
    if bbox:
        cmd.append("--bounds=" + ",".join(str(v) for v in bbox))
    if download_sources:
        cmd.append("--download")
    # Pre-downloaded auxiliary sources (water polygons / lake centerlines /
    # Natural Earth). Behind a proxy the JVM cannot use, fetch these with
    # the fetch subcommand / curl and pass the local paths instead of
    # --download-sources.
    for flag, path in (aux_paths or {}).items():
        if path:
            if not Path(path).exists():
                raise ToolError(f"auxiliary source not found: {path}",
                                2, "AUX_NOT_FOUND")
            cmd.append(f"--{flag}={path}")
    if work_dir:
        work_dir.mkdir(parents=True, exist_ok=True)
        cmd.append(f"--tmpdir={work_dir}")
    print("running: " + " ".join(
        re.sub(r"(proxy(?:Host|Port)=).*", r"\1<from-env>", c) for c in cmd),
        flush=True)
    emit_progress("build")
    started = time.time()
    # JVM unpacks native libs (zstd) into java.io.tmpdir; point it at the
    # work dir so a small/full /tmp tmpfs does not kill the cut.
    env = {**os.environ, "TMPDIR": str(work_dir or out.parent)}
    cmd[1:1] = [f"-Djava.io.tmpdir={work_dir or out.parent}"]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, text=True, env=env,
                            cwd=str(work_dir or REPO_ROOT))
    tail: list[str] = []
    try:
        assert proc.stdout is not None
        for line in proc.stdout:
            line = line.rstrip("\n")
            tail.append(line)
            del tail[:-50]
            print(f"[planetiler] {line}", flush=True)
            m = re.search(r"(\d+(?:\.\d+)?)\s*%", line)
            if m:
                emit_progress("build", float(m.group(1)))
        proc.wait(timeout=timeout_seconds)
    except subprocess.TimeoutExpired:
        proc.kill()
        raise ToolError(f"Planetiler timed out after {timeout_seconds}s; "
                        f"last output: {tail[-5:]}", 1, "BUILD_TIMEOUT")
    if proc.returncode != 0 or not tmp_out.is_file():
        tmp_out.unlink(missing_ok=True)
        # Planetiler failures end in a stack trace; surface the root-cause
        # lines first so job errors are readable without the full log.
        causes = [l for l in tail if any(
            k in l for k in ("ERROR", "Caused by", "Failed", "requires"))][-5:]
        raise ToolError(
            f"Planetiler failed (exit {proc.returncode})"
            + ("; " + " | ".join(causes) if causes else "")
            + "; last output:\n" + "\n".join(tail[-10:]),
            1, "BUILD_FAILED")
    os.replace(tmp_out, out)
    result = {
        "file": str(out), "bytes": out.stat().st_size,
        "sha256": sha256_file(out), "cutPerformed": True,
        "engine": "planetiler", "java": _java_version(str(java_bin)),
        "planetilerJar": str(jar), "planetilerJarSha256": sha256_file(jar),
        "planetilerVersionRequested": planetiler_version,
        "pbf": str(pbf), "pbfBytes": pbf.stat().st_size,
        "pbfSha256": sha256_file(pbf),
        "requestedBbox": bbox, "requestedZoom": [min_zoom, max_zoom],
        "durationSeconds": round(time.time() - started, 1),
        "generatedAt": now_iso(),
    }
    _write_sidecar(out, ".build.json", result)
    emit_progress("build", 100.0)
    return result


def _write_sidecar(artifact: Path, suffix: str, payload: dict) -> Path:
    sidecar = artifact.with_name(artifact.name + suffix)
    sidecar.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
                       encoding="utf-8")
    return sidecar


# ----------------------------------------------------------------- package
def _copy_asset(src: Path, dest: Path, assets: list[dict], root: Path) -> None:
    if src.is_dir():
        for item in sorted(src.rglob("*")):
            if item.is_file():
                _copy_asset(item, dest / item.relative_to(src), assets, root)
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(src, dest)
    assets.append({"path": str(dest.relative_to(root)),
                   "bytes": dest.stat().st_size,
                   "sha256": sha256_file(dest)})


def verify_mbtiles(path: Path) -> dict:
    """MBTiles 1.3 structure check: metadata + tiles tables, format,
    zoom range, bounds, non-empty tile blobs. Read-only."""
    try:
        conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
        try:
            metadata = dict(conn.execute(
                "SELECT name, value FROM metadata"))
            rows = conn.execute(
                "SELECT zoom_level, COUNT(*), COALESCE(SUM(length(tile_data)),0) "
                "FROM tiles GROUP BY zoom_level ORDER BY zoom_level").fetchall()
            empty = conn.execute(
                "SELECT COUNT(*) FROM tiles WHERE tile_data IS NULL "
                "OR length(tile_data)=0").fetchone()[0]
        finally:
            conn.close()
    except sqlite3.Error as exc:
        raise ToolError(f"MBTiles not a readable SQLite archive: {exc}",
                        1, "VERIFY_FAILED")
    errors = []
    if not metadata.get("format"):
        errors.append("metadata.format missing (pbf/png/jpg/webp expected)")
    if not rows:
        errors.append("tiles table is empty")
    if empty:
        errors.append(f"{empty} empty tile blob(s)")
    bounds = None
    if metadata.get("bounds"):
        try:
            bounds = [float(v) for v in metadata["bounds"].split(",")]
            if len(bounds) != 4:
                raise ValueError("bounds must have 4 numbers")
        except ValueError as exc:
            errors.append(f"metadata.bounds invalid: {exc}")
    center = None
    if metadata.get("center"):
        try:
            parts = [float(v) for v in metadata["center"].split(",")]
            center = parts[:2] if len(parts) >= 2 else None
        except ValueError:
            center = None
    zooms = [r[0] for r in rows]
    return {
        "ok": not errors, "errors": errors, "metadata": metadata,
        "format": metadata.get("format"),
        "tileCount": sum(r[1] for r in rows),
        "tilesByZoom": {str(r[0]): r[1] for r in rows},
        "minZoom": min(zooms) if zooms else None,
        "maxZoom": max(zooms) if zooms else None,
        "bounds": bounds, "center": center,
        "attribution": metadata.get("attribution"),
    }


def package_offline(*, pmtiles: Path | None = None,
                    mbtiles: Path | None = None,
                    name: str, version: str, out_dir: Path,
                    style: Path | None = None, glyphs_dir: Path | None = None,
                    sprites_dir: Path | None = None,
                    provenance: dict | None = None,
                    skip_verify: bool = False) -> dict:
    if not NAME_PATTERN.match(name):
        raise ToolError("name must be a slug [a-z0-9_-], max 64 chars",
                        2, "INVALID_NAME")
    if (pmtiles is None) == (mbtiles is None):
        raise ToolError("exactly one of --pmtiles / --mbtiles is required",
                        2, "INVALID_PACKAGE")
    tile_format = "mbtiles" if mbtiles is not None else "pmtiles"
    tile_src = mbtiles if mbtiles is not None else pmtiles
    assert tile_src is not None
    if not tile_src.is_file():
        raise ToolError(f"{tile_format} file not found: {tile_src}",
                        2, "TILE_FILE_NOT_FOUND")
    emit_progress("package")
    verification = None
    if skip_verify:
        print(f"WARNING: --skip-verify given; {tile_format} structure "
              "NOT checked.", flush=True)
    elif tile_format == "pmtiles":
        verification = verify_pmtiles(tile_src)
        if not verification["ok"]:
            raise ToolError("PMTiles verification failed: "
                            + "; ".join(verification["errors"]),
                            1, "VERIFY_FAILED")
    else:
        verification = verify_mbtiles(tile_src)
        if not verification["ok"]:
            raise ToolError("MBTiles verification failed: "
                            + "; ".join(verification["errors"]),
                            1, "VERIFY_FAILED")
    pkg_dir = out_dir / f"{name}-{version}"
    pkg_dir.mkdir(parents=True, exist_ok=True)
    assets: list[dict] = []
    tile_name = f"{name}-{version}.{tile_format}"
    _copy_asset(tile_src, pkg_dir / tile_name, assets, pkg_dir)
    included, excluded = [tile_format], []
    for label, src, dest in (
            ("style", style, pkg_dir / "basemap" / "style.json"),
            ("glyphs", glyphs_dir, pkg_dir / "basemap" / "glyphs"),
            ("sprites", sprites_dir, pkg_dir / "basemap" / "sprites")):
        if src is None:
            excluded.append(label)
        elif not src.exists():
            raise ToolError(f"{label} source not found: {src}", 2, "ASSET_NOT_FOUND")
        else:
            _copy_asset(src, dest, assets, pkg_dir)
            included.append(label)
    prov = provenance or {}
    source_desc = prov.get("source") or (
        f"Sample fallback copy of {prov.get('sampleSource')}; "
        "NO Planetiler cut performed" if prov.get("cutPerformed") is False
        else "OSM data via Planetiler/OpenMapTiles; see provenance"
        if tile_format == "pmtiles"
        else f"MBTiles archive {tile_src.name}; see provenance")
    verification_summary = (
        {"ok": verification["ok"],
         "tilesByZoom": verification.get("tiles_by_zoom")
         or verification.get("tilesByZoom"),
         **({"samples": len(verification["samples"])}
            if "samples" in verification else
            {"tileCount": verification.get("tileCount")})}
        if verification else
        {"ok": None, "note": "skipped via --skip-verify"})
    extra = {
        "kind": "offline-map-package",
        "format": tile_format,
        "assets": assets, "includedAssets": included,
        "excludedAssets": excluded,
        "provenance": provenance or {},
        "verification": verification_summary,
        "cutPerformed": prov.get("cutPerformed"),
    }
    if tile_format == "pmtiles":
        manifest = build_manifest(
            pkg_dir / tile_name, name=name, version=version,
            source=source_desc,
            style="basemap/style.json" if "style" in included else None,
            extra={"attribution": ATTRIBUTION, "license": LICENSE, **extra})
    else:
        attribution = prov.get("attribution") or (
            verification.get("attribution") if verification else None)
        if not attribution:
            raise ToolError(
                "MBTiles package has no attribution (neither provenance "
                "--attribution nor MBTiles metadata.attribution); "
                "refusing to package uncredited tiles",
                2, "ATTRIBUTION_REQUIRED")
        license_text = prov.get("license") or (
            (verification.get("metadata") or {}).get("license")
            if verification else None)
        if not license_text:
            raise ToolError(
                "MBTiles package has no licence record (pass --license); "
                "refusing to package tiles without a licence (D2)",
                2, "LICENSE_REQUIRED")
        tile_path = pkg_dir / tile_name
        manifest = {
            "name": name, "version": version,
            "crs": "EPSG:4326",
            "crsNote": "WGS84 single package (decision D1); GCJ-02 would "
                       "be a separate build-time package, never a "
                       "runtime offset.",
            "file": tile_name,
            "bytes": tile_path.stat().st_size,
            "sha256": sha256_file(tile_path),
            "tileType": (verification.get("format") if verification else None),
            "minZoom": verification.get("minZoom") if verification else None,
            "maxZoom": verification.get("maxZoom") if verification else None,
            "bounds": verification.get("bounds") if verification else None,
            "center": verification.get("center") if verification else None,
            "tileCount": verification.get("tileCount") if verification else None,
            "style": "basemap/style.json" if "style" in included else None,
            "attribution": attribution, "license": license_text,
            "source": source_desc,
            "generatedAt": now_iso(),
            **extra,
        }
    (pkg_dir / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8")
    emit_progress("package", 100.0)
    return {"packageDir": str(pkg_dir), "manifest": manifest}


# ----------------------------------------------------------------- publish
def publish_package(*, package_dir: Path, deploy_dir: Path,
                    with_assets: bool = False) -> dict:
    manifest_path = package_dir / "manifest.json"
    if not manifest_path.is_file():
        raise ToolError(f"manifest.json not found in {package_dir}",
                        2, "MANIFEST_NOT_FOUND")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    tile_file = manifest.get("file")
    src = package_dir / tile_file if tile_file else None
    if not src or not src.is_file():
        raise ToolError(f"package tile file missing: {src}", 2, "TILE_FILE_NOT_FOUND")
    tile_format = manifest.get("format") or (
        "mbtiles" if str(tile_file).endswith(".mbtiles") else "pmtiles")
    if tile_format not in ("pmtiles", "mbtiles"):
        raise ToolError(f"unsupported package format: {tile_format!r}",
                        2, "INVALID_PACKAGE")
    if sha256_file(src) != manifest.get("sha256"):
        raise ToolError(f"package {tile_format} sha256 does not match its "
                        "manifest; refusing to publish a corrupted package",
                        1, "SHA256_MISMATCH")
    emit_progress("publish")
    # Martin-watched directory per format (deploy/martin.yaml). The
    # temp name does not match *.pmtiles/*.mbtiles, so the supervisor
    # only sees the package at the atomic rename; previous package
    # versions stay on disk and remain served for rollback.
    tile_dir = deploy_dir / tile_format
    tile_dir.mkdir(parents=True, exist_ok=True)
    dest = tile_dir / tile_file
    tmp = dest.with_name(dest.name + ".tmp")
    shutil.copyfile(src, tmp)
    os.replace(tmp, dest)
    assets_copied = []
    if with_assets and (package_dir / "basemap").is_dir():
        # Explicit opt-in only: overwriting shared style/glyphs/sprites
        # affects every package, so publish does not do it by default.
        shutil.copytree(package_dir / "basemap", deploy_dir / "basemap",
                        dirs_exist_ok=True)
        assets_copied = ["basemap/ (style/glyphs/sprites as packaged)"]

    entry = {
        "id": Path(tile_file).stem,
        "name": manifest.get("name"), "version": manifest.get("version"),
        "crs": manifest.get("crs", "EPSG:4326"), "format": tile_format,
        "file": tile_file, "style": manifest.get("style"),
        "bounds": manifest.get("bounds"), "center": manifest.get("center"),
        "minZoom": manifest.get("minZoom"), "maxZoom": manifest.get("maxZoom"),
        "bytes": manifest.get("bytes"), "sha256": manifest.get("sha256"),
        "attribution": manifest.get("attribution", ATTRIBUTION),
        "license": manifest.get("license", LICENSE),
        "source": manifest.get("source"),
        "generatedAt": manifest.get("generatedAt"),
        "publishedAt": now_iso(),
    }
    if manifest.get("cutPerformed") is False:
        entry["sample"] = True
        entry["note"] = ("Sample-fallback package: no Planetiler cut was "
                         "performed; coverage is the sample's.")
    index_path = deploy_dir / "basemap-packages.json"
    packages = []
    if index_path.is_file():
        try:
            raw = json.loads(index_path.read_text(encoding="utf-8"))
            packages = raw.get("packages", []) if isinstance(raw, dict) else raw
        except json.JSONDecodeError as exc:
            raise ToolError(f"existing {index_path} is not valid JSON ({exc}); "
                            "refusing to overwrite it", 1, "INDEX_INVALID")
    packages = [p for p in packages if p.get("id") != entry["id"]] + [entry]
    tmp_index = index_path.with_name(index_path.name + ".tmp")
    tmp_index.write_text(json.dumps({"packages": packages},
                                    ensure_ascii=False, indent=2) + "\n",
                         encoding="utf-8")
    os.replace(tmp_index, index_path)
    emit_progress("publish", 100.0)
    return {"publishedFile": str(dest), "indexFile": str(index_path),
            "entry": entry, "packageCount": len(packages),
            "assetsCopied": assets_copied,
            "note": f"Martin serves deploy/data/{tile_format} "
                    f"(deploy/martin.yaml); the supervisor reloads Martin "
                    "in-place within a few seconds of the atomic rename, "
                    "no container restart. Verify via /martin/catalog "
                    f"and one tile /martin/{entry['id']}/{{z}}/{{x}}/{{y}}. "
                    "Previous packages are kept on disk and still served "
                    "for rollback (point the style/registry back at the "
                    "old package id)."}


# --------------------------------------------------------------------- CLI
def _add_bbox_zoom(ap: argparse.ArgumentParser, zoom_required=False) -> None:
    ap.add_argument("--bbox", help="minLon,minLat,maxLon,maxLat (WGS84)")
    ap.add_argument("--minzoom", type=int, default=0)
    ap.add_argument("--maxzoom", type=int, default=14)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="command", required=True)

    p = sub.add_parser("estimate", help="tile count + size range for bbox/zoom")
    p.add_argument("--bbox", required=True)
    p.add_argument("--minzoom", type=int, default=0)
    p.add_argument("--maxzoom", type=int, default=14)

    p = sub.add_parser("fetch", help="download OSM PBF (resume/retry/sha256)")
    src = p.add_mutually_exclusive_group(required=True)
    src.add_argument("--url")
    src.add_argument("--area", choices=sorted(GEOFABRIK_AREAS))
    src.add_argument("--geofabrik", help="Geofabrik path, e.g. asia/china/shanghai")
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--sha256", help="expected sha256; mismatch aborts")
    p.add_argument("--retries", type=int, default=4)
    p.add_argument("--backoff-seconds", type=float, default=2.0)

    p = sub.add_parser("build", help="Planetiler cut PBF -> PMTiles")
    p.add_argument("--pbf", type=Path)
    p.add_argument("--out", type=Path, required=True)
    _add_bbox_zoom(p)
    p.add_argument("--java")
    p.add_argument("--planetiler-jar", type=Path)
    p.add_argument("--download-planetiler", action="store_true")
    p.add_argument("--planetiler-version", default="latest")
    p.add_argument("--download-sources", action="store_true",
                   help="let Planetiler download auxiliary sources "
                        "(water polygons / Natural Earth)")
    p.add_argument("--java-mem", default="4g")
    p.add_argument("--water-polygons-path", type=Path)
    p.add_argument("--lake-centerlines-path", type=Path)
    p.add_argument("--natural-earth-path", type=Path)
    p.add_argument("--work-dir", type=Path)
    p.add_argument("--timeout-seconds", type=float)
    p.add_argument("--sample-fallback", type=Path,
                   help="copy this prebuilt PMTiles instead of cutting "
                        "(explicitly not a real cut)")

    p = sub.add_parser("package", help="assemble offline package + manifest")
    tile_src = p.add_mutually_exclusive_group(required=True)
    tile_src.add_argument("--pmtiles", type=Path)
    tile_src.add_argument("--mbtiles", type=Path,
                          help="MBTiles archive instead of PMTiles; "
                               "requires attribution (metadata or "
                               "--attribution) and --license")
    p.add_argument("--name", required=True)
    p.add_argument("--version", default=datetime.now(timezone.utc).strftime("%Y.%m.%d"))
    p.add_argument("--out-dir", type=Path, required=True)
    p.add_argument("--style", type=Path)
    p.add_argument("--glyphs-dir", type=Path)
    p.add_argument("--sprites-dir", type=Path)
    p.add_argument("--provenance-json", type=Path,
                   help="fetch/build sidecar JSON to embed as provenance")
    p.add_argument("--attribution", help="tile attribution (MBTiles)")
    p.add_argument("--license", help="tile licence record (MBTiles)")
    p.add_argument("--source", help="tile source description (MBTiles)")
    p.add_argument("--skip-verify", action="store_true")

    p = sub.add_parser("verify", help="PMTiles/MBTiles structure checks")
    p.add_argument("file", type=Path)
    p.add_argument("--manifest", type=Path,
                   help="also check sha256/bytes/zoom against this manifest")
    p.add_argument("--samples", type=int, default=3)

    p = sub.add_parser("publish", help="copy package into deploy/data + index")
    p.add_argument("--package-dir", type=Path, required=True)
    p.add_argument("--deploy-dir", type=Path,
                   default=REPO_ROOT / "deploy" / "data")
    p.add_argument("--with-assets", action="store_true",
                   help="also copy packaged basemap/ assets over "
                        "deploy/data/basemap (shared by all packages)")

    args = ap.parse_args(argv)
    try:
        if args.command == "estimate":
            result = estimate(parse_bbox(args.bbox), args.minzoom, args.maxzoom)
            est = result["estimatedBytes"]
            print(f"bbox={result['bbox']} zoom={args.minzoom}-{args.maxzoom} "
                  f"area≈{result['areaKm2Approx']}km2 "
                  f"gridTiles={result['gridTileCount']} "
                  f"estimatedBytes low={est['low']} typical={est['typical']} "
                  f"high={est['high']} (assumptions in RESULT)")
        elif args.command == "fetch":
            if args.area:
                url = (f"https://download.geofabrik.de/"
                       f"{GEOFABRIK_AREAS[args.area]}-latest.osm.pbf")
                source = f"Geofabrik extract area={args.area}"
            elif args.geofabrik:
                if not re.fullmatch(r"[a-z0-9/_-]+", args.geofabrik):
                    raise ToolError("invalid --geofabrik path", 2, "INVALID_SOURCE")
                url = f"https://download.geofabrik.de/{args.geofabrik}-latest.osm.pbf"
                source = f"Geofabrik extract {args.geofabrik}"
            else:
                url, source = args.url, f"OSM PBF {args.url}"
            result = fetch_file(url, args.out, expected_sha256=args.sha256,
                                retries=args.retries,
                                backoff_seconds=args.backoff_seconds)
            md5_expected = None if args.sha256 else fetch_geofabrik_md5(url)
            if md5_expected:
                actual = md5_file(args.out)
                if actual != md5_expected:
                    raise ToolError(
                        f"Geofabrik md5 mismatch: expected {md5_expected}, "
                        f"got {actual}; file kept at {args.out} for "
                        "inspection, do not build from it", 1, "MD5_MISMATCH")
                result["md5"] = actual
                result["md5VerifiedAgainst"] = url + ".md5"
            result.update({"source": source, "attribution": ATTRIBUTION,
                           "license": LICENSE, "downloadedAt": now_iso(),
                           "crs": "EPSG:4326"})
            _write_sidecar(args.out, ".source.json", result)
            print(f"fetched {result['bytes']} bytes sha256={result['sha256'][:16]}… "
                  f"-> {args.out}")
        elif args.command == "build":
            result = build_pmtiles(
                pbf=args.pbf, out=args.out,
                bbox=parse_bbox(args.bbox) if args.bbox else None,
                min_zoom=args.minzoom, max_zoom=args.maxzoom, java=args.java,
                planetiler_jar=args.planetiler_jar,
                download_planetiler=args.download_planetiler,
                planetiler_version=args.planetiler_version,
                download_sources=args.download_sources,
                aux_paths={"water-polygons-path": args.water_polygons_path,
                           "lake-centerlines-path": args.lake_centerlines_path,
                           "natural-earth-path": args.natural_earth_path},
                java_mem=args.java_mem, sample_fallback=args.sample_fallback,
                timeout_seconds=args.timeout_seconds, work_dir=args.work_dir)
            print(f"built {result['file']} ({result['bytes']} bytes, "
                  f"cutPerformed={result['cutPerformed']})")
        elif args.command == "package":
            provenance = (json.loads(args.provenance_json.read_text("utf-8"))
                          if args.provenance_json else {})
            for key in ("attribution", "license", "source"):
                if getattr(args, key):
                    provenance[key] = getattr(args, key)
            result = package_offline(
                pmtiles=args.pmtiles, mbtiles=args.mbtiles,
                name=args.name, version=args.version,
                out_dir=args.out_dir, style=args.style,
                glyphs_dir=args.glyphs_dir, sprites_dir=args.sprites_dir,
                provenance=provenance or None,
                skip_verify=args.skip_verify)
            print(f"packaged -> {result['packageDir']} "
                  f"(assets: {result['manifest']['includedAssets']}, "
                  f"excluded: {result['manifest']['excludedAssets']})")
        elif args.command == "verify":
            if args.file.suffix.lower() == ".mbtiles":
                result = verify_mbtiles(args.file)
                header = {"min_zoom": result["minZoom"],
                          "max_zoom": result["maxZoom"],
                          "bounds": result["bounds"],
                          "num_addressed_tiles": result["tileCount"]}
            else:
                result = verify_pmtiles(args.file, samples=args.samples)
                header = result["header"]
            if args.manifest:
                manifest = json.loads(args.manifest.read_text("utf-8"))
                checks = {
                    "sha256": sha256_file(args.file) == manifest.get("sha256"),
                    "bytes": args.file.stat().st_size == manifest.get("bytes"),
                    "minZoom": header["min_zoom"] == manifest.get("minZoom"),
                    "maxZoom": header["max_zoom"] == manifest.get("maxZoom"),
                }
                result["manifestChecks"] = checks
                if not all(checks.values()):
                    result["ok"] = False
                    result["errors"].append(f"manifest mismatch: {checks}")
            print(f"{'OK' if result['ok'] else 'FAIL'} {args.file} "
                  f"tiles={header['num_addressed_tiles']} "
                  f"zoom={header['min_zoom']}-{header['max_zoom']} "
                  f"bounds={header['bounds']}")
            emit_result({"ok": result["ok"], "command": "verify", **result})
            return 0 if result["ok"] else 1
        elif args.command == "publish":
            result = publish_package(package_dir=args.package_dir,
                                     deploy_dir=args.deploy_dir,
                                     with_assets=args.with_assets)
            print(f"published {result['entry']['id']} -> {result['publishedFile']}; "
                  f"index {result['indexFile']} now lists "
                  f"{result['packageCount']} package(s)")
        emit_result({"ok": True, "command": args.command, **result})
        return 0
    except ToolError as exc:
        print(f"error: {exc}", file=sys.stderr)
        emit_result({"ok": False, "command": args.command,
                     "code": exc.code, "error": str(exc)})
        return exc.exit_code
    except Exception as exc:  # noqa: BLE001 - CLI boundary
        print(f"error: {exc}", file=sys.stderr)
        emit_result({"ok": False, "command": args.command,
                     "code": "FAILED", "error": str(exc)})
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
