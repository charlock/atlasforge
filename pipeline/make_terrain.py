#!/usr/bin/env python3
"""Build Cesium quantized-mesh terrain from a terrarium DEM png-dir package.

Input : deploy/data/textures/huangshan-dem (terrarium PNG tiles + manifest
        with bbox / licence / attribution). The highest-zoom tiles are
        decoded back to elevations (terrarium: elev = R*256 + G + B/256
        - 32768) and bilinearly sampled onto regular grids.
Output: deploy/data/terrain/<name>/layer.json + {z}/{x}/{y}.terrain
        (quantized-mesh-1.0, EPSG:4326 geographic tiling, TMS y) +
        manifest.json recording provenance, licence and the limits below.
        Each tile carries the octvertexnormals extension (id 1, ECEF
        per-vertex normals from the height grid gradient) so Cesium
        globe.enableLighting shades real relief; without vertex normals
        Cesium renders the globe unlit and relief is invisible on a
        plain base colour. layer.json declares the extension, so tiles
        and layer.json must be deployed together (old tiles without the
        extension bytes would misparse if only layer.json is updated).

Honesty notes (also written into manifest.json and the demo UI):
- Elevations inside the DEM bbox are the real decoded SRTM-derived values.
  The terrarium tiles sample at ~16.5 m (z13 at lat 30) but the underlying
  SRTM source is ~30 m, so effective terrain resolution is ~30 m; the mesh
  grid spacing (~16.5 m at level 14) does not create detail beyond that.
- Outside the DEM bbox there is no data. Heights feather to the ellipsoid
  (0 m) over --feather-deg degrees using edge-clamped elevations scaled by
  a smoothstep; that apron is a visual transition, NOT measured terrain.
  Beyond the apron height is exactly 0 (ellipsoid). The demo states this.
- Attribution/licence are copied from the source manifest; generation
  refuses to run without them (decision D2).

Stdlib only. .terrain files are stored uncompressed; nginx gzips them
(application/vnd.quantized-mesh) on the wire. Large output stays out of
git (see .gitignore); regenerate with:

    python3 pipeline/make_terrain.py --force
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import shutil
import struct
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from texture_tool import decode_elev_pixel, png_decode  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_SOURCE = REPO_ROOT / "deploy" / "data" / "textures" / "huangshan-dem"
DEFAULT_OUT = REPO_ROOT / "deploy" / "data" / "terrain" / "huangshan"

# WGS84 ellipsoid
A = 6378137.0
F = 1.0 / 298.257223563
B = A * (1.0 - F)
E2 = F * (2.0 - F)
RADII = (A, A, B)


class TerrainError(Exception):
    pass


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# ---------------------------------------------------------------- DEM source
class TerrariumDem:
    """Elevation sampler over the highest-zoom tiles of a png-dir package."""

    def __init__(self, package_dir: Path, manifest: dict):
        self.bbox = [float(v) for v in manifest["bbox"]]
        self.encoding = manifest.get("encoding") or "terrarium"
        if self.encoding not in ("terrarium", "terrain-rgb"):
            raise TerrainError(f"unsupported DEM encoding {self.encoding!r}")
        zoom = int(manifest["maxzoom"])
        self.zoom = zoom
        tiles = {}
        for tile_path in sorted(package_dir.glob(f"{zoom}/*/*.png")):
            x, y = int(tile_path.parent.name), int(tile_path.stem)
            width, height, rgba, _warnings = png_decode(tile_path.read_bytes())
            if width != 256 or height != 256:
                raise TerrainError(f"unexpected tile size {width}x{height}: {tile_path}")
            tiles[(x, y)] = rgba
        if not tiles:
            raise TerrainError(f"no z{zoom} tiles under {package_dir}")
        self.tiles = tiles
        self.min_tx = min(x for x, _ in tiles)
        self.min_ty = min(y for _, y in tiles)
        self.max_tx = max(x for x, _ in tiles)
        self.max_ty = max(y for _, y in tiles)
        # Observed elevation range over opaque pixels (evidence, not a claim
        # about the summit: SRTM sampling misses the true peak).
        lo, hi = math.inf, -math.inf
        for rgba in tiles.values():
            for i in range(0, len(rgba), 4):
                if rgba[i + 3] == 0:
                    continue
                elev = decode_elev_pixel(rgba[i], rgba[i + 1], rgba[i + 2],
                                         self.encoding)
                lo, hi = min(lo, elev), max(hi, elev)
        self.observed_min, self.observed_max = lo, hi

    def _pixel_elev(self, gx: int, gy: int):
        """Elevation at global pixel (gx, gy) at source zoom, or None."""
        tx, px = divmod(gx, 256)
        ty, py = divmod(gy, 256)
        rgba = self.tiles.get((tx, ty))
        if rgba is None:
            return None
        i = (py * 256 + px) * 4
        if rgba[i + 3] == 0:
            return None
        return decode_elev_pixel(rgba[i], rgba[i + 1], rgba[i + 2], self.encoding)

    def sample_inside(self, lng: float, lat: float):
        """Bilinear elevation; caller guarantees lng/lat inside bbox.
        Neighbour pixels outside the mosaic are clamped to the edge so
        boundary vertices keep the edge elevation."""
        n = 2 ** self.zoom
        gx = (lng + 180.0) / 360.0 * n * 256 - 0.5
        lat_c = max(-85.05112878, min(85.05112878, lat))
        gy = (1.0 - math.asinh(math.tan(math.radians(lat_c))) / math.pi) \
            / 2.0 * n * 256 - 0.5
        x0, y0 = math.floor(gx), math.floor(gy)
        fx, fy = gx - x0, gy - y0
        lo_gx, hi_gx = self.min_tx * 256, (self.max_tx + 1) * 256 - 1
        lo_gy, hi_gy = self.min_ty * 256, (self.max_ty + 1) * 256 - 1

        def px(dx, dy):
            return self._pixel_elev(
                max(lo_gx, min(hi_gx, x0 + dx)),
                max(lo_gy, min(hi_gy, y0 + dy)))

        corners = [px(0, 0), px(1, 0), px(0, 1), px(1, 1)]
        if any(c is None for c in corners):
            # Nodata hole inside the bbox: nearest opaque corner, else None.
            opaque = [c for c in corners if c is not None]
            return opaque[0] if opaque else None
        top = corners[0] * (1 - fx) + corners[1] * fx
        bottom = corners[2] * (1 - fx) + corners[3] * fx
        return top * (1 - fy) + bottom * fy

    def height(self, lng: float, lat: float, feather_deg: float) -> float:
        """Mesh height: real inside bbox, feathered apron, else 0."""
        min_lng, min_lat, max_lng, max_lat = self.bbox
        if min_lng <= lng <= max_lng and min_lat <= lat <= max_lat:
            elev = self.sample_inside(lng, lat)
            return elev if elev is not None else 0.0
        if feather_deg <= 0:
            return 0.0
        dx = max(min_lng - lng, lng - max_lng, 0.0)
        dy = max(min_lat - lat, lat - max_lat, 0.0)
        dist = max(dx, dy)
        if dist >= feather_deg:
            return 0.0
        # Edge height blurred over a window that grows with distance
        # outside, so edge-clamped streaks fade instead of radiating
        # as ridges across the apron (skirt seam softening).
        cx = max(min_lng, min(max_lng, lng))
        cy = max(min_lat, min(max_lat, lat))
        radius = dist * 0.6
        samples = []
        for ox in (-radius, 0.0, radius):
            for oy in (-radius, 0.0, radius):
                value = self.sample_inside(
                    max(min_lng, min(max_lng, cx + ox)),
                    max(min_lat, min(max_lat, cy + oy)))
                if value is not None:
                    samples.append(value)
        if not samples:
            return 0.0
        edge = sum(samples) / len(samples)
        t = 1.0 - dist / feather_deg
        smooth = t * t * (3.0 - 2.0 * t)
        return edge * smooth


# ------------------------------------------------------------------- geodesy
def geodetic_to_ecef(lng_deg: float, lat_deg: float, height: float):
    lng, lat = math.radians(lng_deg), math.radians(lat_deg)
    sin_lat = math.sin(lat)
    n = A / math.sqrt(1.0 - E2 * sin_lat * sin_lat)
    return ((n + height) * math.cos(lat) * math.cos(lng),
            (n + height) * math.cos(lat) * math.sin(lng),
            (n * (1.0 - E2) + height) * sin_lat)


def horizon_occlusion_point(center_ecef, positions):
    """Ellipsoid-scaled horizon culling point, following Cesium's
    EllipsoidalOccluder.computeHorizonCullingPoint. For hemisphere-scale
    tiles (level 0) that computation is undefined (vertices face away
    from the centre direction); fall back to a far point along the centre
    direction, which is never horizon-culled — conservative, only costs
    drawing two root tiles."""
    scaled_dir = [center_ecef[i] / RADII[i] for i in range(3)]
    norm = math.sqrt(sum(v * v for v in scaled_dir)) or 1.0
    scaled_dir = [v / norm for v in scaled_dir]
    result_magnitude = 0.0
    for pos in positions:
        scaled = [pos[i] / RADII[i] for i in range(3)]
        mag2 = sum(v * v for v in scaled)
        mag = math.sqrt(mag2) or 1.0
        direction = [v / mag for v in scaled]
        mag2 = max(1.0, mag2)
        mag = max(1.0, mag)
        cos_alpha = sum(direction[i] * scaled_dir[i] for i in range(3))
        cross = (direction[1] * scaled_dir[2] - direction[2] * scaled_dir[1],
                 direction[2] * scaled_dir[0] - direction[0] * scaled_dir[2],
                 direction[0] * scaled_dir[1] - direction[1] * scaled_dir[0])
        sin_alpha = math.sqrt(sum(v * v for v in cross))
        cos_beta = 1.0 / mag
        sin_beta = math.sqrt(mag2 - 1.0) * cos_beta
        denom = cos_alpha * cos_beta - sin_alpha * sin_beta
        if denom <= 0:
            return tuple(v * 10.0 for v in scaled_dir)
        result_magnitude = max(result_magnitude, 1.0 / denom)
    if not (0 < result_magnitude < math.inf):
        return tuple(v * 10.0 for v in scaled_dir)
    return tuple(v * result_magnitude for v in scaled_dir)


# -------------------------------------------------------------- mesh encoding
def zigzag_delta_encode(values):
    out, prev = [], 0
    for value in values:
        delta = value - prev
        prev = value
        out.append(((delta << 1) ^ (delta >> 31)) & 0xFFFF)
    return out


def oct_encode_normal(nx: float, ny: float, nz: float) -> bytes:
    """Oct-encode a unit ECEF normal to 2 bytes, matching Cesium
    AttributeCompression.octEncode (SNorm range 255)."""
    denom = abs(nx) + abs(ny) + abs(nz) or 1.0
    px, py = nx / denom, ny / denom
    if nz < 0:
        px, py = ((1.0 - abs(py)) * (1.0 if px >= 0 else -1.0),
                  (1.0 - abs(px)) * (1.0 if py >= 0 else -1.0))

    def to_snorm(v: float) -> int:
        return max(0, min(255, round((max(-1.0, min(1.0, v)) * 0.5 + 0.5)
                                     * 255)))

    return bytes((to_snorm(px), to_snorm(py)))


def grid_vertex_normals(lngs, lats, heights, grid: int) -> list:
    """Per-vertex ECEF normals (grid order) from central-difference
    height gradients in local ENU, rotated to ECEF. Edge vertices use
    one-sided differences (neighbour tile recomputes its own edge, so
    seams may shade very slightly differently; heights still match)."""
    normals = []
    dlng = lngs[1] - lngs[0] if grid > 1 else 0.0
    dlat = lats[1] - lats[0] if grid > 1 else 0.0
    for r in range(grid):
        lat = math.radians(lats[r])
        dx_m = math.radians(dlng) * A * math.cos(lat)
        dy_m = math.radians(dlat) * A
        for c in range(grid):
            c0, c1 = max(c - 1, 0), min(c + 1, grid - 1)
            r0, r1 = max(r - 1, 0), min(r + 1, grid - 1)
            dhdx = ((heights[r * grid + c1] - heights[r * grid + c0])
                    / ((c1 - c0) * dx_m)) if dx_m and c1 > c0 else 0.0
            dhdy = ((heights[r1 * grid + c] - heights[r0 * grid + c])
                    / ((r1 - r0) * dy_m)) if dy_m and r1 > r0 else 0.0
            # ENU normal of the height surface, then ENU -> ECEF basis.
            inv = 1.0 / math.sqrt(dhdx * dhdx + dhdy * dhdy + 1.0)
            ne, nn, nu = -dhdx * inv, -dhdy * inv, inv
            lng = math.radians(lngs[c])
            slat, clat = math.sin(lat), math.cos(lat)
            slng, clng = math.sin(lng), math.cos(lng)
            normals.append((
                ne * -slng + nn * -slat * clng + nu * clat * clng,
                ne * clng + nn * -slat * slng + nu * clat * slng,
                nn * clat + nu * slat,
            ))
    return normals


def tile_rectangle(level: int, x: int, y_tms: int):
    width = 180.0 / (2 ** level)
    west = -180.0 + x * width
    south = -90.0 + y_tms * width
    return west, south, west + width, south + width


def build_tile(dem: TerrariumDem, level: int, x: int, y_tms: int,
               grid: int, feather_deg: float) -> bytes:
    west, south, east, north = tile_rectangle(level, x, y_tms)
    # Vertices row-major south->north, west->east.
    lngs = [west + (east - west) * c / (grid - 1) for c in range(grid)]
    lats = [south + (north - south) * r / (grid - 1) for r in range(grid)]
    heights = []
    for lat in lats:
        for lng in lngs:
            heights.append(dem.height(lng, lat, feather_deg))
    min_h, max_h = min(heights), max(heights)
    header_min, header_max = min_h, max_h
    if header_max - header_min < 1e-6:
        header_min -= 0.5
        header_max += 0.5
    span = header_max - header_min

    def quantize_u(c):
        return round(c / (grid - 1) * 32767)

    def quantize_v(r):
        return round(r / (grid - 1) * 32767)

    def quantize_h(h):
        return max(0, min(32767, round((h - header_min) / span * 32767)))

    vertices = []  # (u, v, h) in grid order
    for r in range(grid):
        for c in range(grid):
            vertices.append((quantize_u(c), quantize_v(r),
                             quantize_h(heights[r * grid + c])))
    # Triangles CCW seen from outside the ellipsoid (x east, y north):
    # (SW, SE, NE) and (SW, NE, NW).
    triangles = []
    for r in range(grid - 1):
        for c in range(grid - 1):
            a = r * grid + c
            b, d, e = a + 1, a + grid, a + grid + 1
            triangles.append((a, b, e))
            triangles.append((a, e, d))
    # Reorder vertices by first use so high-water-mark index encoding is
    # valid (every new index equals the current high-water mark).
    remap, ordered, ordered_grid_idx = {}, [], []
    for tri in triangles:
        for idx in tri:
            if idx not in remap:
                remap[idx] = len(ordered)
                ordered.append(vertices[idx])
                ordered_grid_idx.append(idx)
    indices = [remap[idx] for tri in triangles for idx in tri]
    # Edge index order Cesium expects: west S->N, south E->W, east N->S,
    # north W->E.
    west_idx = [remap[r * grid] for r in range(grid)]
    south_idx = [remap[c] for c in range(grid - 1, -1, -1)]
    east_idx = [remap[r * grid + grid - 1] for r in range(grid - 1, -1, -1)]
    north_idx = [remap[(grid - 1) * grid + c] for c in range(grid)]

    center_lng, center_lat = (west + east) / 2, (south + north) / 2
    center = geodetic_to_ecef(center_lng, center_lat, (min_h + max_h) / 2)
    positions = [geodetic_to_ecef(lngs[c], lats[r], heights[r * grid + c])
                 for r in range(grid) for c in range(grid)]
    radius = max(math.dist(center, pos) for pos in positions)
    occlusion = horizon_occlusion_point(center, positions)

    out = bytearray()
    out += struct.pack("<3d", *center)
    out += struct.pack("<2f", header_min, header_max)
    out += struct.pack("<3d", *center)
    out += struct.pack("<d", radius)
    out += struct.pack("<3d", *occlusion)
    vertex_count = len(ordered)
    out += struct.pack("<I", vertex_count)
    for component in range(3):
        encoded = zigzag_delta_encode([v[component] for v in ordered])
        out += struct.pack(f"<{vertex_count}H", *encoded)
    bytes_per_index = 2 if vertex_count <= 65536 else 4
    while len(out) % bytes_per_index:
        out += b"\x00"
    # High-water-mark encode indices.
    encoded_indices, highest = [], 0
    for idx in indices:
        code = highest - idx
        if code < 0:
            raise TerrainError("index order breaks high-water-mark encoding")
        encoded_indices.append(code)
        if code == 0:
            highest += 1
    out += struct.pack("<I", len(triangles))
    fmt = "H" if bytes_per_index == 2 else "I"
    out += struct.pack(f"<{len(encoded_indices)}{fmt}", *encoded_indices)
    for edge in (west_idx, south_idx, east_idx, north_idx):
        out += struct.pack("<I", len(edge))
        out += struct.pack(f"<{len(edge)}{fmt}", *edge)
    # octvertexnormals extension (id 1): 2 bytes per vertex in the same
    # reordered vertex order as the index buffer. Cesium only reads it
    # when layer.json declares the extension and the provider was
    # created with requestVertexNormals: true.
    grid_normals = grid_vertex_normals(lngs, lats, heights, grid)
    payload = b"".join(oct_encode_normal(*grid_normals[idx])
                        for idx in ordered_grid_idx)
    out += struct.pack("<BI", 1, len(payload))
    out += payload
    return bytes(out)


def decode_terrain(data: bytes) -> dict:
    """Parse a .terrain tile the way CesiumTerrainProvider does; used by
    --verify and the unit tests."""
    if len(data) < 88 + 4:
        raise TerrainError("terrain tile too short")
    center = struct.unpack_from("<3d", data, 0)
    min_h, max_h = struct.unpack_from("<2f", data, 24)
    sphere_center = struct.unpack_from("<3d", data, 32)
    (radius,) = struct.unpack_from("<d", data, 56)
    occlusion = struct.unpack_from("<3d", data, 64)
    pos = 88
    (vertex_count,) = struct.unpack_from("<I", data, pos)
    pos += 4
    components = []
    for _ in range(3):
        raw = struct.unpack_from(f"<{vertex_count}H", data, pos)
        pos += vertex_count * 2
        values, acc = [], 0
        for code in raw:
            delta = (code >> 1) ^ -(code & 1)
            acc += delta
            values.append(acc)
        components.append(values)
    bytes_per_index = 2 if vertex_count <= 65536 else 4
    while pos % bytes_per_index:
        pos += 1
    (triangle_count,) = struct.unpack_from("<I", data, pos)
    pos += 4
    fmt = "H" if bytes_per_index == 2 else "I"
    raw_indices = struct.unpack_from(
        f"<{triangle_count * 3}{fmt}", data, pos)
    pos += triangle_count * 3 * bytes_per_index
    indices, highest = [], 0
    for code in raw_indices:
        indices.append(highest - code)
        if code == 0:
            highest += 1
    edges = []
    for _ in range(4):
        (count,) = struct.unpack_from("<I", data, pos)
        pos += 4
        edges.append(list(struct.unpack_from(f"<{count}{fmt}", data, pos)))
        pos += count * bytes_per_index
    # Extensions: 1-byte id + uint32 length + payload (little-endian for
    # octvertexnormals, matching Cesium's littleEndianExtensionSize).
    extensions = {}
    while pos < len(data):
        if pos + 5 > len(data):
            raise TerrainError(f"truncated extension header at {pos}")
        ext_id, ext_len = struct.unpack_from("<BI", data, pos)
        pos += 5
        if pos + ext_len > len(data):
            raise TerrainError(
                f"extension {ext_id} overruns tile: {ext_len} bytes")
        extensions[ext_id] = data[pos:pos + ext_len]
        pos += ext_len
    oct_normals = extensions.get(1)
    if oct_normals is not None and len(oct_normals) != vertex_count * 2:
        raise TerrainError(
            f"octvertexnormals payload {len(oct_normals)} bytes, "
            f"expected {vertex_count * 2}")
    heights = [min_h + (max_h - min_h) * h / 32767
               for h in components[2]]
    return {
        "center": center, "minHeight": min_h, "maxHeight": max_h,
        "boundingSphereCenter": sphere_center, "boundingSphereRadius": radius,
        "horizonOcclusionPoint": occlusion,
        "vertexCount": vertex_count,
        "u": components[0], "v": components[1], "heightQuantized": components[2],
        "heights": heights, "triangleCount": triangle_count,
        "indices": indices,
        "westIndices": edges[0], "southIndices": edges[1],
        "eastIndices": edges[2], "northIndices": edges[3],
        "extensions": extensions,
        "octVertexNormals": oct_normals,
    }


# ---------------------------------------------------------------- generation
def tile_range_for_extent(level: int, extent):
    """Inclusive (minX, minYtms, maxX, maxYtms) intersecting extent."""
    min_lng, min_lat, max_lng, max_lat = extent
    width = 180.0 / (2 ** level)
    max_x_tiles, max_y_tiles = 2 ** (level + 1), 2 ** level

    def clamp(value, hi):
        return max(0, min(hi - 1, value))

    min_x = clamp(math.floor((min_lng + 180.0) / width), max_x_tiles)
    max_x = clamp(math.floor((max_lng + 180.0) / width), max_x_tiles)
    min_y = clamp(math.floor((min_lat + 90.0) / width), max_y_tiles)
    max_y = clamp(math.floor((max_lat + 90.0) / width), max_y_tiles)
    # An extent edge exactly on a tile boundary does not need the next tile.
    if max_lng == -180.0 + (max_x) * width and max_x > min_x:
        max_x -= 1
    if max_lat == -90.0 + (max_y) * width and max_y > min_y:
        max_y -= 1
    return min_x, min_y, max_x, max_y


def generate(*, source_dir: Path, manifest_path: Path, out_dir: Path,
             name: str, version: str, max_level: int, grid: int,
             feather_deg: float, force: bool) -> dict:
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    license_block = manifest.get("license") or {}
    attribution = manifest.get("attribution")
    if not attribution or not license_block.get("license") \
            or not license_block.get("source"):
        raise TerrainError(
            "source manifest lacks attribution/licence; refusing to "
            "generate terrain without a licence record (D2)")
    if manifest.get("kind") != "dem":
        raise TerrainError("source package is not a DEM")
    dem = TerrariumDem(source_dir, manifest)
    min_lng, min_lat, max_lng, max_lat = dem.bbox
    extent = [min_lng - feather_deg, min_lat - feather_deg,
              max_lng + feather_deg, max_lat + feather_deg]

    if out_dir.exists() and any(out_dir.iterdir()) and not force:
        raise TerrainError(f"{out_dir} exists and is not empty; pass --force "
                           "to replace it (publish new versions to a new "
                           "directory to keep rollback)")
    tmp_dir = out_dir.with_name(out_dir.name + ".tmp")
    if tmp_dir.exists():
        shutil.rmtree(tmp_dir)
    tmp_dir.mkdir(parents=True)

    available, tile_count, total_bytes = [], 0, 0
    tiles_by_level = {}
    try:
        for level in range(max_level + 1):
            if level == 0:
                # Both root tiles: the western hemisphere is flat
                # ellipsoid so Cesium can render/refine the whole globe.
                min_x, min_y, max_x, max_y = 0, 0, 1, 0
            else:
                min_x, min_y, max_x, max_y = tile_range_for_extent(level, extent)
            available.append([{"startX": min_x, "startY": min_y,
                               "endX": max_x, "endY": max_y}])
            count = 0
            for x in range(min_x, max_x + 1):
                for y_tms in range(min_y, max_y + 1):
                    data = build_tile(dem, level, x, y_tms, grid, feather_deg)
                    tile_path = tmp_dir / str(level) / str(x) / f"{y_tms}.terrain"
                    tile_path.parent.mkdir(parents=True, exist_ok=True)
                    tile_path.write_bytes(data)
                    tile_count += 1
                    total_bytes += len(data)
                    count += 1
            tiles_by_level[str(level)] = count

        layer = {
            "tilejson": "2.1.0",
            "name": name,
            "description": (
                "Quantized-mesh terrain decoded from terrarium DEM tiles; "
                "real elevations inside the DEM bbox, feathered to the "
                "ellipsoid outside it (see manifest.json)."),
            "version": version,
            "format": "quantized-mesh-1.0",
            "scheme": "tms",
            "projection": "EPSG:4326",
            "tiles": ["{z}/{x}/{y}.terrain"],
            # Cesium only requests/reads vertex normals when declared
            # here; tiles carry the matching extension bytes, so deploy
            # layer.json and .terrain tiles together.
            "extensions": ["octvertexnormals"],
            "bounds": extent,
            "available": available,
            "attribution": attribution,
        }
        (tmp_dir / "layer.json").write_text(
            json.dumps(layer, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8")

        terrain_manifest = {
            "schema": "atlasforge-terrain-manifest/1",
            "name": name,
            "version": version,
            "format": "quantized-mesh-1.0",
            "projection": "EPSG:4326",
            "scheme": "tms",
            "crs": "EPSG:4326",
            "demBbox": dem.bbox,
            "extentWithFeather": extent,
            "featherDeg": feather_deg,
            "maxLevel": max_level,
            "gridVerticesPerSide": grid,
            "vertexNormals": "octvertexnormals (ECEF, from height-grid "
                             "gradient; enables Cesium globe lighting)",
            "tileCount": tile_count,
            "tilesByLevel": tiles_by_level,
            "terrainBytes": total_bytes,
            "observedElevationMinM": round(dem.observed_min, 2),
            "observedElevationMaxM": round(dem.observed_max, 2),
            "attribution": attribution,
            "license": license_block,
            "synthetic": bool(manifest.get("synthetic")),
            "sourcePackage": manifest.get("name"),
            "sourceManifest": manifest_path.name,
            "sourceManifestSha256": sha256_file(manifest_path),
            "sourceEncoding": dem.encoding,
            "sourceZoom": dem.zoom,
            "generatedAt": now_iso(),
            "warnings": [
                "Elevations inside demBbox are decoded terrarium values "
                "(SRTM-derived). Terrarium z13 samples ~16.5 m at this "
                "latitude but the SRTM source is ~30 m; effective "
                "resolution is ~30 m and the mesh does not add detail "
                "beyond the source.",
                f"Outside demBbox heights feather to the ellipsoid over "
                f"{feather_deg} degrees (edge-clamped, smoothstep); the "
                "apron is a visual transition, not measured terrain. "
                "Beyond it height is 0 (ellipsoid).",
                "Level 0 covers both hemispheres (flat outside the DEM) "
                "so Cesium can refine from the globe root tiles.",
            ],
        }
        (tmp_dir / "manifest.json").write_text(
            json.dumps(terrain_manifest, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8")
    except BaseException:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise

    if out_dir.exists():
        shutil.rmtree(out_dir)
    os.replace(tmp_dir, out_dir)
    return {"outDir": str(out_dir), "layer": layer,
            "manifest": terrain_manifest}


def verify(out_dir: Path) -> dict:
    layer = json.loads((out_dir / "layer.json").read_text(encoding="utf-8"))
    errors, checked, max_height = [], 0, -math.inf
    expected = set()
    for level, ranges in enumerate(layer["available"]):
        for r in ranges:
            for x in range(r["startX"], r["endX"] + 1):
                for y in range(r["startY"], r["endY"] + 1):
                    expected.add((level, x, y))
    actual = set()
    for tile_path in out_dir.glob("*/*/*.terrain"):
        actual.add((int(tile_path.parent.parent.name),
                    int(tile_path.parent.name), int(tile_path.stem)))
    if expected != actual:
        errors.append(f"available/files mismatch: missing "
                      f"{sorted(expected - actual)[:5]}, extra "
                      f"{sorted(actual - expected)[:5]}")
    for level, x, y in sorted(actual):
        data = (out_dir / str(level) / str(x) / f"{y}.terrain").read_bytes()
        try:
            tile = decode_terrain(data)
        except TerrainError as exc:
            errors.append(f"{level}/{x}/{y}: {exc}")
            continue
        checked += 1
        max_height = max(max_height, tile["maxHeight"])
        if any(i < 0 or i >= tile["vertexCount"] for i in tile["indices"]):
            errors.append(f"{level}/{x}/{y}: index out of range")
        if max(tile["u"]) > 32767 or max(tile["v"]) > 32767:
            errors.append(f"{level}/{x}/{y}: u/v out of quantized range")
        # layer.json/tiles consistency: declaring octvertexnormals while
        # serving old tiles without the extension misparses in Cesium.
        declares_normals = "octvertexnormals" in (layer.get("extensions")
                                                  or [])
        if declares_normals and tile["octVertexNormals"] is None:
            errors.append(f"{level}/{x}/{y}: layer.json declares "
                          "octvertexnormals but tile lacks the extension")
    return {"ok": not errors, "errors": errors, "tilesChecked": checked,
            "maxHeightM": max_height if checked else None,
            "attribution": layer.get("attribution")}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--source-dir", type=Path, default=DEFAULT_SOURCE,
                    help="terrarium DEM png-dir package")
    ap.add_argument("--source-manifest", type=Path,
                    help="default: <source-dir>.manifest.json beside it")
    ap.add_argument("--out-dir", type=Path, default=DEFAULT_OUT)
    ap.add_argument("--name", default="huangshan")
    ap.add_argument("--version", default="1.0.0")
    ap.add_argument("--max-level", type=int, default=14)
    ap.add_argument("--grid", type=int, default=65,
                    help="vertices per tile side (65 -> ~16.5 m at level 14)")
    ap.add_argument("--feather-deg", type=float, default=0.018,
                    help="apron width in degrees (~1.9 km; wider = gentler skirt)")
    ap.add_argument("--force", action="store_true",
                    help="replace an existing output directory")
    ap.add_argument("--verify-only", action="store_true",
                    help="only verify --out-dir against its layer.json")
    args = ap.parse_args(argv)
    try:
        if args.verify_only:
            result = verify(args.out_dir)
            print(json.dumps(result, ensure_ascii=False))
            return 0 if result["ok"] else 1
        manifest_path = args.source_manifest or Path(
            str(args.source_dir) + ".manifest.json")
        result = generate(source_dir=args.source_dir,
                          manifest_path=manifest_path,
                          out_dir=args.out_dir, name=args.name,
                          version=args.version, max_level=args.max_level,
                          grid=args.grid, feather_deg=args.feather_deg,
                          force=args.force)
        check = verify(args.out_dir)
        m = result["manifest"]
        print(f"terrain {m['name']} v{m['version']} -> {result['outDir']}: "
              f"{m['tileCount']} tiles, {m['terrainBytes']} bytes, "
              f"levels 0-{m['maxLevel']}, observed elevation "
              f"{m['observedElevationMinM']}..{m['observedElevationMaxM']} m, "
              f"verify ok={check['ok']} tilesChecked={check['tilesChecked']}")
        if not check["ok"]:
            print(f"verify errors: {check['errors']}", file=sys.stderr)
            return 1
        return 0
    except (TerrainError, OSError, ValueError, KeyError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
