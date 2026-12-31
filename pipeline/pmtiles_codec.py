"""Minimal PMTiles v3 codec (stdlib only).

Implements the parts AtlasForge needs at build/verify time:
header encode/decode, root-directory (de)serialization, Hilbert-curve
tile-id <-> z/x/y conversion, and a minimal MVT (Mapbox Vector Tile)
layer/feature counter for validation. Spec: https://github.com/protomaps/PMTiles
"""
from __future__ import annotations

import struct
from dataclasses import dataclass, field

MAGIC = b"PMTiles"
VERSION = 3
HEADER_LEN = 127

# Compression enum (PMTiles spec)
COMPRESSION_NONE = 1
COMPRESSION_GZIP = 2
COMPRESSION_BROTLI = 3
COMPRESSION_ZSTD = 4
COMPRESSION_NAMES = {0: "unknown", 1: "none", 2: "gzip", 3: "brotli", 4: "zstd"}

# Tile type enum (PMTiles spec)
TILETYPE_MVT = 1
TILETYPE_NAMES = {0: "unknown", 1: "mvt", 2: "png", 3: "jpeg", 4: "webp", 5: "avif"}


# ---------------------------------------------------------------- varint
def encode_varint(value: int) -> bytes:
    if value < 0:
        raise ValueError("varint cannot be negative")
    out = bytearray()
    while True:
        b = value & 0x7F
        value >>= 7
        if value:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def decode_varint(data: bytes, pos: int) -> tuple[int, int]:
    result = 0
    shift = 0
    while True:
        if pos >= len(data):
            raise ValueError("truncated varint")
        b = data[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if not (b & 0x80):
            return result, pos
        shift += 7
        if shift > 70:
            raise ValueError("varint too long")


# ------------------------------------------------------- Hilbert tile ids
def _rotate(n: int, x: int, y: int, rx: int, ry: int) -> tuple[int, int]:
    if ry == 0:
        if rx == 1:
            x = n - 1 - x
            y = n - 1 - y
        x, y = y, x
    return x, y


def zxy_to_tileid(z: int, x: int, y: int) -> int:
    if not (0 <= z <= 31):
        raise ValueError(f"zoom out of range: {z}")
    n = 1 << z
    if not (0 <= x < n and 0 <= y < n):
        raise ValueError(f"tile coordinate out of range: {z}/{x}/{y}")
    acc = (4**z - 1) // 3  # tiles in all zooms below z
    d = 0
    s = n // 2
    while s > 0:
        rx = 1 if (x & s) else 0
        ry = 1 if (y & s) else 0
        d += s * s * ((3 * rx) ^ ry)
        x, y = _rotate(s, x, y, rx, ry)
        s //= 2
    return acc + d


def tileid_to_zxy(tile_id: int) -> tuple[int, int, int]:
    if tile_id < 0:
        raise ValueError("tile id cannot be negative")
    z = 0
    acc = 0
    while True:
        count = 4**z
        if tile_id < acc + count:
            break
        acc += count
        z += 1
        if z > 31:
            raise ValueError("tile id too large")
    d = tile_id - acc
    n = 1 << z
    x = y = 0
    s = 1
    t = d
    while s < n:
        rx = 1 & (t // 2)
        ry = 1 & (t ^ rx)
        x, y = _rotate(s, x, y, rx, ry)
        x += s * rx
        y += s * ry
        t //= 4
        s *= 2
    return z, x, y


# ------------------------------------------------------------------ header
@dataclass
class Header:
    root_offset: int = 0
    root_length: int = 0
    metadata_offset: int = 0
    metadata_length: int = 0
    leaf_offset: int = 0
    leaf_length: int = 0
    tile_data_offset: int = 0
    tile_data_length: int = 0
    num_addressed_tiles: int = 0
    num_tile_entries: int = 0
    num_tile_contents: int = 0
    clustered: int = 1
    internal_compression: int = COMPRESSION_GZIP
    tile_compression: int = COMPRESSION_GZIP
    tile_type: int = TILETYPE_MVT
    min_zoom: int = 0
    max_zoom: int = 0
    min_lon_e7: int = 0
    min_lat_e7: int = 0
    max_lon_e7: int = 0
    max_lat_e7: int = 0
    center_zoom: int = 0
    center_lon_e7: int = 0
    center_lat_e7: int = 0

    @property
    def bounds(self) -> list[float]:
        return [self.min_lon_e7 / 1e7, self.min_lat_e7 / 1e7,
                self.max_lon_e7 / 1e7, self.max_lat_e7 / 1e7]

    @property
    def center(self) -> list[float]:
        return [self.center_lon_e7 / 1e7, self.center_lat_e7 / 1e7]

    def to_bytes(self) -> bytes:
        out = bytearray()
        out += MAGIC
        out.append(VERSION)
        for v in (self.root_offset, self.root_length, self.metadata_offset,
                  self.metadata_length, self.leaf_offset, self.leaf_length,
                  self.tile_data_offset, self.tile_data_length,
                  self.num_addressed_tiles, self.num_tile_entries,
                  self.num_tile_contents):
            out += struct.pack("<Q", v)
        out += bytes([self.clustered, self.internal_compression,
                      self.tile_compression, self.tile_type,
                      self.min_zoom, self.max_zoom])
        out += struct.pack("<iiii", self.min_lon_e7, self.min_lat_e7,
                           self.max_lon_e7, self.max_lat_e7)
        out.append(self.center_zoom)
        out += struct.pack("<ii", self.center_lon_e7, self.center_lat_e7)
        assert len(out) == HEADER_LEN, len(out)
        return bytes(out)

    @classmethod
    def from_bytes(cls, data: bytes) -> "Header":
        if len(data) < HEADER_LEN:
            raise ValueError(f"file too small for PMTiles header: {len(data)} bytes")
        if data[:7] != MAGIC:
            raise ValueError(f"bad magic: {data[:7]!r} (expected b'PMTiles')")
        if data[7] != VERSION:
            raise ValueError(f"unsupported PMTiles version: {data[7]} (expected 3)")
        u64 = struct.unpack_from("<11Q", data, 8)
        flags = data[96:102]
        bounds = struct.unpack_from("<iiii", data, 102)
        center_zoom = data[118]
        center = struct.unpack_from("<ii", data, 119)
        return cls(*u64, *flags, *bounds, center_zoom, *center)


# --------------------------------------------------------------- directory
@dataclass
class Entry:
    tile_id: int
    offset: int
    length: int
    run_length: int = 1


def serialize_directory(entries: list[Entry]) -> bytes:
    """Entries must be sorted by tile_id. Offset 0 encodes 'contiguous'."""
    out = bytearray()
    out += encode_varint(len(entries))
    last_id = 0
    for e in entries:
        out += encode_varint(e.tile_id - last_id)
        last_id = e.tile_id
    for e in entries:
        out += encode_varint(e.run_length)
    for e in entries:
        out += encode_varint(e.length)
    last_offset = 0
    last_length = 0
    for i, e in enumerate(entries):
        if i > 0 and e.offset == last_offset + last_length:
            out += encode_varint(0)
        else:
            out += encode_varint(e.offset + 1)
        last_offset, last_length = e.offset, e.length
    return bytes(out)


def deserialize_directory(data: bytes) -> list[Entry]:
    pos = 0
    count, pos = decode_varint(data, pos)
    tile_ids: list[int] = []
    last_id = 0
    for _ in range(count):
        delta, pos = decode_varint(data, pos)
        last_id += delta
        tile_ids.append(last_id)
    run_lengths = []
    for _ in range(count):
        v, pos = decode_varint(data, pos)
        run_lengths.append(v)
    lengths = []
    for _ in range(count):
        v, pos = decode_varint(data, pos)
        lengths.append(v)
    entries: list[Entry] = []
    last_offset = 0
    last_length = 0
    for i in range(count):
        v, pos = decode_varint(data, pos)
        offset = (last_offset + last_length) if v == 0 else v - 1
        entries.append(Entry(tile_ids[i], offset, lengths[i], run_lengths[i]))
        last_offset, last_length = offset, lengths[i]
    return entries


# ------------------------------------------------------------ MVT checking
@dataclass
class MvtLayer:
    name: str
    feature_count: int
    version: int = 0
    extent: int = 4096


def _iter_protobuf_fields(data: bytes):
    """Yield (field_number, wire_type, value) for varint / length-delim fields."""
    pos = 0
    while pos < len(data):
        key, pos = decode_varint(data, pos)
        field_no, wire = key >> 3, key & 0x07
        if wire == 0:
            value, pos = decode_varint(data, pos)
            yield field_no, wire, value
        elif wire == 2:
            length, pos = decode_varint(data, pos)
            end = pos + length
            if end > len(data):
                raise ValueError("truncated length-delimited field")
            yield field_no, wire, data[pos:end]
            pos = end
        elif wire == 5:
            yield field_no, wire, data[pos:pos + 4]
            pos += 4
        elif wire == 1:
            yield field_no, wire, data[pos:pos + 8]
            pos += 8
        else:
            raise ValueError(f"unsupported protobuf wire type {wire}")


def parse_mvt_layers(data: bytes) -> list[MvtLayer]:
    """Parse an (uncompressed) MVT tile; return its layers.

    Tile message: field 3 = repeated Layer. Layer: 1=name, 2=features,
    5=extent, 15=version.
    """
    layers: list[MvtLayer] = []
    for field_no, wire, value in _iter_protobuf_fields(data):
        if field_no != 3 or wire != 2:
            continue
        name, features, version, extent = "", 0, 0, 4096
        for lf, lw, lv in _iter_protobuf_fields(value):
            if lf == 1 and lw == 2:
                name = lv.decode("utf-8", errors="replace")
            elif lf == 2 and lw == 2:
                features += 1
            elif lf == 5 and lw == 0:
                extent = lv
            elif lf == 15 and lw == 0:
                version = lv
        layers.append(MvtLayer(name=name, feature_count=features,
                               version=version, extent=extent))
    if not layers:
        raise ValueError("no MVT layers found (not a valid vector tile?)")
    return layers
