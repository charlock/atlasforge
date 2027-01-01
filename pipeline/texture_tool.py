#!/usr/bin/env python3
"""AtlasForge 纹理贴图离线部署工具（工具2）。

把影像 / DEM 高度栅格离线切成 Web Mercator XYZ 瓦片包（MBTiles 或
z/x/y PNG 目录），供内网断网供给：MapLibre raster / raster-dem
（terrarium 或 terrain-rgb 编码）+ Cesium 影像。构建期运行，运行时
只读包文件。

硬规则（设计决策 D1/D2）：
  - 坐标系只认 WGS84（EPSG:4326）。声明 GCJ-02 / BD-09 直接拒绝并
    明示；投影坐标系（如 EPSG:3857 / UTM）明示拒绝——本工具不做
    datum shift / 重投影，需先用 GDAL 转 EPSG:4326 再导入。
  - 授权登记必填：source / license / expires 缺一拒绝进包；已过期
    拒绝。无授权不进包，没有例外开关。
  - 真实优先：合成样例必须标 synthetic=true，不冒充真实 DEM；
    解码/编码的降级（PIL 兜底、16bit 截断、nodata 透明）在
    manifest.warnings 明示，不静默。

依赖：python3 标准库为核心（PNG 编解码、GeoTIFF 基础解析、
MBTiles=sqlite3、hillshade 梯度算法全自研）。PIL 若可用，仅作
JPEG/WebP/隔行 PNG 的解码兜底。GDAL 缺失时明示：压缩 GeoTIFF
（LZW/DEFLATE/JPEG-in-TIFF 等）与重投影不在本工具能力内。

用法见 docs/TEXTURE-TOOL.md。子命令：inspect / import / tile /
hillshade / manifest / publish / verify / sample-dem / build。
"""
import argparse
import array
import hashlib
import json
import math
import os
import shutil
import sqlite3
import struct
import sys
import urllib.request
import zlib
from datetime import date, datetime, timezone

TOOL_VERSION = "1.0.0"
TILE_SIZE = 256
MAX_MERCATOR_LAT = 85.05112878
DEFAULT_MAX_TILES = 20000


class TextureError(Exception):
    """带稳定错误码的拒绝/失败，CLI 以 JSON 输出并 exit 2。"""
    def __init__(self, code, message, details=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = details or {}


# ---------------------------------------------------------------- 授权与坐标系

GCJ_ALIASES = {"gcj-02", "gcj02", "gcj_02", "bd-09", "bd09", "bd_09",
               "mars", "火星坐标系"}
WGS84_ALIASES = {"epsg:4326", "4326", "wgs84", "wgs-84", "wgs_84",
                 "crs84", "epsg:4979"}


def validate_crs(declared, detected=None):
    """返回规范化 'EPSG:4326'；GCJ-02/非 WGS84 明确拒绝。"""
    for label, value in (("声明", declared), ("文件内嵌", detected)):
        if not value:
            continue
        norm = str(value).strip().lower()
        if norm in GCJ_ALIASES or "gcj" in norm or "bd-09" in norm or "bd09" in norm:
            raise TextureError(
                "CRS_REJECTED_GCJ02",
                f"{label}坐标系为 {value}（GCJ-02/BD-09 偏移坐标系），拒绝进包。"
                "D1 锁定 WGS84 单包：请先在构建期把源数据变换回 WGS84 并另行"
                "核对偏移，工具不在供给层逐瓦片偏移（接缝与标注错位）。",
                {"declared": declared, "detected": detected})
        if norm not in WGS84_ALIASES:
            raise TextureError(
                "CRS_NOT_WGS84",
                f"{label}坐标系为 {value}，不是 WGS84（EPSG:4326），拒绝进包。"
                "本工具不做重投影/datum shift（无 GDAL 降级明示）：请先用 "
                "gdalwarp -t_srs EPSG:4326 转好再导入。",
                {"declared": declared, "detected": detected})
    if not declared and not detected:
        raise TextureError(
            "CRS_UNDECLARED",
            "文件未内嵌坐标系且未用 --crs 声明。须显式声明 --crs EPSG:4326 "
            "（声明即担责：坐标数值确为 WGS84 经纬度），工具不猜坐标系。")
    return "EPSG:4326"


def validate_license(source, license_, expires, *, today=None):
    """D2：source/license/expires 必填，过期拒绝。expires 可为
    YYYY-MM-DD 或 'perpetual'（开放数据无到期，须 license 文本佐证）。"""
    missing = [name for name, val in
               (("source", source), ("license", license_), ("expires", expires))
               if not (val and str(val).strip())]
    if missing:
        raise TextureError(
            "LICENSE_REQUIRED",
            "授权登记必填（D2 无授权不进包），缺失：" + ", ".join(missing) +
            "。须提供 --source（数据来源）--license（授权/许可文本）"
            "--expires（到期日 YYYY-MM-DD，开放数据无到期写 perpetual）。",
            {"missing": missing})
    exp = str(expires).strip()
    if exp.lower() != "perpetual":
        try:
            exp_date = date.fromisoformat(exp)
        except ValueError:
            raise TextureError(
                "LICENSE_EXPIRES_INVALID",
                f"expires={expires!r} 不是 YYYY-MM-DD 日期或 perpetual。")
        if exp_date < (today or date.today()):
            raise TextureError(
                "LICENSE_EXPIRED",
                f"授权已于 {exp} 过期，拒绝进包。续期后更新登记再导入。",
                {"expires": exp})
    return {"source": str(source).strip(), "license": str(license_).strip(),
            "expires": exp}


def validate_bbox(bbox):
    if (not bbox or len(bbox) != 4 or
            any(not math.isfinite(v) for v in bbox)):
        raise TextureError("INVALID_BBOX", f"bbox 不合法：{bbox!r}")
    min_lng, min_lat, max_lng, max_lat = bbox
    if not (-180 <= min_lng < max_lng <= 180 and -90 <= min_lat < max_lat <= 90):
        raise TextureError(
            "INVALID_BBOX",
            f"bbox {bbox} 超出 WGS84 经纬度范围或 min>=max。若数值是投影米制"
            "坐标，说明源数据不是 EPSG:4326，请先重投影（见 CRS 拒绝口径）。")
    return [float(v) for v in bbox]


# ---------------------------------------------------------------- PNG 编解码（标准库）

def png_encode_rgba(width, height, rgba):
    """RGBA bytes -> PNG bytes（filter 0，zlib 压缩）。"""
    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)
        raw += rgba[y * stride:(y + 1) * stride]

    def chunk(tag, data):
        out = struct.pack(">I", len(data)) + tag + data
        return out + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) +
            chunk(b"IDAT", zlib.compress(bytes(raw), 6)) + chunk(b"IEND", b""))


def png_decode(data):
    """PNG -> (width, height, rgba bytes, warnings)。支持色型
    0/2/3/4/6、位深 8/16、非隔行；隔行/低位深抛错由 PIL 兜底。"""
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise TextureError("NOT_PNG", "文件头不是 PNG。")
    pos, idat, plte, trns = 8, bytearray(), None, None
    width = height = bit_depth = color_type = interlace = None
    while pos + 8 <= len(data):
        (length,) = struct.unpack(">I", data[pos:pos + 4])
        tag = data[pos + 4:pos + 8]
        body = data[pos + 8:pos + 8 + length]
        if tag == b"IHDR":
            width, height, bit_depth, color_type, _c, _f, interlace = \
                struct.unpack(">IIBBBBB", body)
        elif tag == b"PLTE":
            plte = body
        elif tag == b"tRNS":
            trns = body
        elif tag == b"IDAT":
            idat += body
        elif tag == b"IEND":
            break
        pos += 12 + length
    if width is None:
        raise TextureError("PNG_NO_IHDR", "PNG 缺 IHDR。")
    if interlace:
        raise TextureError("PNG_INTERLACED",
                           "隔行（Adam7）PNG 标准库解码不支持，需 PIL 兜底。")
    if bit_depth not in (8, 16):
        raise TextureError("PNG_BIT_DEPTH",
                           f"PNG 位深 {bit_depth} 不支持（仅 8/16），需 PIL 兜底。")
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}.get(color_type)
    if channels is None:
        raise TextureError("PNG_COLOR_TYPE", f"PNG 色型 {color_type} 不支持。")
    warnings = []
    if bit_depth == 16:
        warnings.append("16bit PNG 截断为 8bit（取高字节），精度损失明示。")
    bpp = channels * (bit_depth // 8)
    stride = width * bpp
    raw = zlib.decompress(bytes(idat))
    rows, prev, p = [], bytearray(stride), 0
    for _y in range(height):
        f = raw[p]; p += 1
        line = bytearray(raw[p:p + stride]); p += stride
        if f == 1:
            for i in range(bpp, stride):
                line[i] = (line[i] + line[i - bpp]) & 0xFF
        elif f == 2:
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif f == 3:
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + ((left + prev[i]) >> 1)) & 0xFF
        elif f == 4:
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                pred = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[i] = (line[i] + pred) & 0xFF
        elif f != 0:
            raise TextureError("PNG_FILTER", f"未知 PNG filter {f}。")
        rows.append(bytes(line))
        prev = line
    step = bit_depth // 8
    rgba = bytearray(width * height * 4)
    for y, row in enumerate(rows):
        for x in range(width):
            src = x * bpp
            dst = (y * width + x) * 4
            vals = [row[src + i * step] for i in range(channels)]
            if color_type == 0:
                rgba[dst:dst + 4] = bytes((vals[0], vals[0], vals[0], 255))
            elif color_type == 2:
                rgba[dst:dst + 4] = bytes((vals[0], vals[1], vals[2], 255))
            elif color_type == 3:
                idx = vals[0] * 3
                if plte is None or idx + 2 >= len(plte):
                    raise TextureError("PNG_PALETTE", "调色板 PNG 缺 PLTE 或索引越界。")
                alpha = trns[vals[0]] if trns and vals[0] < len(trns) else 255
                rgba[dst:dst + 4] = bytes((plte[idx], plte[idx + 1],
                                            plte[idx + 2], alpha))
            elif color_type == 4:
                rgba[dst:dst + 4] = bytes((vals[0], vals[0], vals[0], vals[1]))
            else:
                rgba[dst:dst + 4] = bytes(vals)
    return width, height, bytes(rgba), warnings


def image_decode(path):
    """图片 -> RGBA。PNG 走标准库；其余格式/隔行走 PIL 兜底并明示，
    PIL 也缺失则明确拒绝（不假装能读）。"""
    with open(path, "rb") as fh:
        data = fh.read()
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        try:
            w, h, rgba, warnings = png_decode(data)
            return w, h, rgba, warnings + ["decoder=stdlib-png"]
        except TextureError:
            pass  # 落到 PIL 兜底
    try:
        from PIL import Image
    except ImportError:
        raise TextureError(
            "IMAGE_DECODER_MISSING",
            f"{os.path.basename(path)} 非标准库可解 PNG，且环境无 PIL 兜底、"
            "无 GDAL。请转成非隔行 8bit PNG 或安装 Pillow 后重试。")
    import io
    img = Image.open(io.BytesIO(data)).convert("RGBA")
    return img.width, img.height, img.tobytes(), [f"decoder=PIL({img.format})"]


# ---------------------------------------------------------------- 栅格模型

class Raster:
    """WGS84 经纬度等距网格栅格。kind=imagery 时 rgba 为 bytes；
    kind=dem 时 elev 为 array('f')，nodata 为哨兵值或 None。
    bbox 为像元外边缘 [minLng,minLat,maxLng,maxLat]。"""
    def __init__(self, kind, width, height, bbox, rgba=None, elev=None,
                 nodata=None, meta=None, warnings=None):
        self.kind, self.width, self.height = kind, width, height
        self.bbox = validate_bbox(bbox)
        self.rgba, self.elev, self.nodata = rgba, elev, nodata
        self.meta = meta or {}
        self.warnings = warnings or []

    def _grid_pos(self, lng, lat):
        min_lng, min_lat, max_lng, max_lat = self.bbox
        gx = (lng - min_lng) / (max_lng - min_lng) * self.width - 0.5
        gy = (max_lat - lat) / (max_lat - min_lat) * self.height - 0.5
        return gx, gy

    def sample_rgba(self, lng, lat):
        """双线性采样 RGBA；范围外返回全透明（不外推造数）。"""
        gx, gy = self._grid_pos(lng, lat)
        if gx < -0.5 or gy < -0.5 or gx > self.width - 0.5 or gy > self.height - 0.5:
            return (0, 0, 0, 0)
        x0 = max(0, min(self.width - 1, int(math.floor(gx))))
        y0 = max(0, min(self.height - 1, int(math.floor(gy))))
        x1, y1 = min(x0 + 1, self.width - 1), min(y0 + 1, self.height - 1)
        fx = max(0.0, min(1.0, gx - x0))
        fy = max(0.0, min(1.0, gy - y0))
        out = []
        for c in range(4):
            def px(x, y):
                return self.rgba[(y * self.width + x) * 4 + c]
            top = px(x0, y0) * (1 - fx) + px(x1, y0) * fx
            bot = px(x0, y1) * (1 - fx) + px(x1, y1) * fx
            out.append(int(round(top * (1 - fy) + bot * fy)))
        return tuple(out)

    def sample_elev(self, lng, lat):
        """双线性采样高程（米）；范围外/nodata 邻域返回 None。"""
        gx, gy = self._grid_pos(lng, lat)
        if gx < -0.5 or gy < -0.5 or gx > self.width - 0.5 or gy > self.height - 0.5:
            return None
        x0 = max(0, min(self.width - 1, int(math.floor(gx))))
        y0 = max(0, min(self.height - 1, int(math.floor(gy))))
        x1, y1 = min(x0 + 1, self.width - 1), min(y0 + 1, self.height - 1)
        fx = max(0.0, min(1.0, gx - x0))
        fy = max(0.0, min(1.0, gy - y0))
        total = weight = 0.0
        for x, y, w in ((x0, y0, (1 - fx) * (1 - fy)), (x1, y0, fx * (1 - fy)),
                        (x0, y1, (1 - fx) * fy), (x1, y1, fx * fy)):
            v = self.elev[y * self.width + x]
            if self.nodata is not None and v == self.nodata:
                continue
            if not math.isfinite(v):
                continue
            total += v * w
            weight += w
        return total / weight if weight > 0 else None

    def elev_stats(self):
        vals = [v for v in self.elev
                if math.isfinite(v) and v != self.nodata]
        if not vals:
            return {"min": None, "max": None, "nodataCount": self.width * self.height}
        return {"min": min(vals), "max": max(vals),
                "nodataCount": self.width * self.height - len(vals)}


# ---------------------------------------------------------------- GeoTIFF 基础解析

_TIFF_TYPES = {1: ("B", 1), 2: ("c", 1), 3: ("H", 2), 4: ("I", 4),
               5: ("II", 8), 6: ("b", 1), 7: ("B", 1), 8: ("h", 2),
               9: ("i", 4), 10: ("ii", 8), 11: ("f", 4), 12: ("d", 8)}


def _packbits_decode(data, expected):
    out = bytearray()
    i = 0
    while i < len(data) and len(out) < expected:
        n = data[i]; i += 1
        if n < 128:
            out += data[i:i + n + 1]; i += n + 1
        elif n > 128:
            out += bytes([data[i]]) * (257 - n); i += 1
    return bytes(out[:expected])


def parse_geotiff(path):
    """解析 GeoTIFF 头/IFD/GeoKey，返回 (meta, pixel_reader)。
    支持无压缩与 PackBits、条带与分块、chunky 平面；其余压缩
    （LZW/DEFLATE/JPEG-in-TIFF）明确拒绝并提示 GDAL 预处理。"""
    with open(path, "rb") as fh:
        data = fh.read()
    if len(data) < 8 or data[:2] not in (b"II", b"MM"):
        raise TextureError("NOT_TIFF", "文件头不是 TIFF。")
    endian = "<" if data[:2] == b"II" else ">"
    magic, ifd_off = struct.unpack(endian + "HI", data[2:8])
    if magic == 43:
        raise TextureError("BIGTIFF_UNSUPPORTED",
                           "BigTIFF 标准库解析不支持，请用 GDAL 转普通 GeoTIFF。")
    if magic != 42:
        raise TextureError("NOT_TIFF", f"TIFF magic={magic} 不合法。")
    (count,) = struct.unpack(endian + "H", data[ifd_off:ifd_off + 2])
    tags = {}
    for i in range(count):
        off = ifd_off + 2 + i * 12
        tag, typ, num = struct.unpack(endian + "HHI", data[off:off + 8])
        fmt, size = _TIFF_TYPES.get(typ, ("B", 1))
        total = size * num
        raw = data[off + 8:off + 12] if total <= 4 else \
            data[struct.unpack(endian + "I", data[off + 8:off + 12])[0]:
                 struct.unpack(endian + "I", data[off + 8:off + 12])[0] + total]
        if typ == 2:
            value = raw.rstrip(b"\x00").decode("utf-8", "replace")
        elif typ in (5, 10):
            pairs = struct.unpack(endian + fmt * num, raw[:size * num])
            value = [pairs[j] / pairs[j + 1] if pairs[j + 1] else 0.0
                     for j in range(0, len(pairs), 2)]
        else:
            value = list(struct.unpack(endian + fmt * num, raw[:size * num]))
        tags[tag] = value

    def scalar(tag, default=None):
        v = tags.get(tag, default)
        return v[0] if isinstance(v, list) and v else v

    width, height = scalar(256), scalar(257)
    if not width or not height:
        raise TextureError("TIFF_NO_SIZE", "GeoTIFF 缺 ImageWidth/ImageLength。")
    bands = scalar(277, 1)
    bits = tags.get(258, [8])
    bits = bits if isinstance(bits, list) else [bits]
    if len(bits) == 1:
        bits = bits * bands
    compression = scalar(259, 1)
    if compression not in (1, 32773):
        raise TextureError(
            "TIFF_COMPRESSION_UNSUPPORTED",
            f"GeoTIFF 压缩方式 {compression} 不支持（仅无压缩=1 / PackBits=32773；"
            "无 GDAL 降级明示）。请先 gdal_translate -co COMPRESS=NONE 转码。")
    if scalar(284, 1) != 1:
        raise TextureError("TIFF_PLANAR_UNSUPPORTED",
                           "PlanarConfiguration=2（波段分离）不支持，请转 chunky。")
    if scalar(317, 1) != 1:
        raise TextureError("TIFF_PREDICTOR_UNSUPPORTED",
                           "TIFF Predictor 不支持，请转无压缩无预测。")
    sample_format = tags.get(339, [1] * bands)
    if isinstance(sample_format, int):
        sample_format = [sample_format]
    if len(sample_format) == 1:
        sample_format = sample_format * bands

    # 地理参考：ModelPixelScale+ModelTiepoint 或 ModelTransformation
    bbox, geo_note = None, None
    scale, tie = tags.get(33550), tags.get(33922)
    transform = tags.get(34264)
    if transform and len(transform) >= 16:
        a, b, _c, d = transform[0], transform[1], transform[2], transform[3]
        e, f, _g, h = transform[4], transform[5], transform[6], transform[7]
        if b or e:
            raise TextureError("TIFF_ROTATED",
                               "GeoTIFF 含旋转变换，本工具只处理北向上栅格，"
                               "请先用 GDAL 北向上重采样。")
        bbox = [d, h + f * height, d + a * width, h]
        geo_note = "ModelTransformation"
    elif scale and tie and len(scale) >= 2 and len(tie) >= 6:
        sx, sy = scale[0], scale[1]
        # tiepoint: 栅格 (I,J) 对应模型 (X,Y)，像元角点约定
        min_lng = tie[3] - tie[0] * sx
        max_lat = tie[4] + tie[1] * sy
        bbox = [min_lng, max_lat - sy * height, min_lng + sx * width, max_lat]
        geo_note = "ModelPixelScale+ModelTiepoint"

    # GeoKey：2048=GeographicTypeGeoKey, 3072=ProjectedCSTypeGeoKey
    detected_crs = None
    geokeys = tags.get(34735)
    if isinstance(geokeys, list) and len(geokeys) >= 4:
        for i in range(4, len(geokeys) - 3, 4):
            key, _loc, _cnt, val = geokeys[i:i + 4]
            if key == 2048 and val not in (0, 32767):
                detected_crs = f"EPSG:{val}"
            if key == 3072 and val not in (0, 32767):
                detected_crs = f"EPSG:{val}"
    nodata = None
    if isinstance(tags.get(42113), str):
        try:
            nodata = float(tags[42113])
        except ValueError:
            nodata = None
    meta = {"format": "geotiff", "width": width, "height": height,
            "bands": bands, "bitsPerSample": bits,
            "sampleFormat": sample_format, "compression": compression,
            "bbox": bbox, "geoReference": geo_note,
            "detectedCrs": detected_crs, "nodata": nodata,
            "gdalAvailable": shutil.which("gdalinfo") is not None}

    def read_pixels():
        """返回逐像元波段值列表的扁平 array('d')，行优先 chunky。"""
        bytes_per = [b // 8 for b in bits]
        if any(b % 8 for b in bits):
            raise TextureError("TIFF_BITS_UNSUPPORTED",
                               f"BitsPerSample={bits} 非整字节，不支持。")
        pixel_bytes = sum(bytes_per)
        fmt_chars = {(1, 1): "B", (2, 1): "H", (4, 1): "I", (8, 1): "Q",
                     (1, 2): "b", (2, 2): "h", (4, 2): "i", (8, 2): "q",
                     (4, 3): "f", (8, 3): "d"}
        fmts = []
        for bp, sf in zip(bytes_per, sample_format):
            ch = fmt_chars.get((bp, sf))
            if not ch:
                raise TextureError("TIFF_SAMPLE_UNSUPPORTED",
                                   f"样本格式 bytes={bp} format={sf} 不支持。")
            fmts.append(ch)
        out = array.array("d", bytes(8 * width * height * bands))

        def put_block(raw, x0, y0, bw, bh):
            pos = 0
            for row in range(bh):
                for col in range(bw):
                    base = ((y0 + row) * width + (x0 + col)) * bands
                    for b in range(bands):
                        size = bytes_per[b]
                        out[base + b] = struct.unpack_from(
                            endian + fmts[b], raw, pos)[0]
                        pos += size

        if 324 in tags:  # TileOffsets 分块
            tw, th = scalar(322), scalar(323)
            offsets, counts = tags[324], tags[325]
            tiles_x = (width + tw - 1) // tw
            for idx, (off, cnt) in enumerate(zip(offsets, counts)):
                raw = data[off:off + cnt]
                if compression == 32773:
                    raw = _packbits_decode(raw, tw * th * pixel_bytes)
                tx, ty = (idx % tiles_x) * tw, (idx // tiles_x) * th
                # 边缘块可能含填充像元：逐行只取有效宽
                bw, bh = min(tw, width - tx), min(th, height - ty)
                for row in range(bh):
                    seg = raw[row * tw * pixel_bytes:
                              row * tw * pixel_bytes + bw * pixel_bytes]
                    pos = 0
                    for col in range(bw):
                        base = ((ty + row) * width + (tx + col)) * bands
                        for b in range(bands):
                            out[base + b] = struct.unpack_from(
                                endian + fmts[b], seg, pos)[0]
                            pos += bytes_per[b]
        elif 273 in tags:  # StripOffsets 条带
            offsets = tags[273]
            counts = tags.get(279, [])
            rows_per = scalar(278, height)
            y = 0
            for off, cnt in zip(offsets, counts):
                rows = min(rows_per, height - y)
                raw = data[off:off + cnt]
                if compression == 32773:
                    raw = _packbits_decode(raw, rows * width * pixel_bytes)
                put_block(raw, 0, y, width, rows)
                y += rows
        else:
            raise TextureError("TIFF_NO_PIXELS", "GeoTIFF 无条带/分块像元数据。")
        return out

    return meta, read_pixels


# ---------------------------------------------------------------- 其他栅格格式

def parse_world_file(path, width, height):
    """世界文件 .pgw/.jgw/.tfw：6 行 A D B E C F（C/F 为左上像元中心）。
    旋转项非零拒绝；米制坐标由 bbox 校验拒绝并明示。"""
    with open(path, "r", encoding="utf-8") as fh:
        nums = [float(line.strip()) for line in fh if line.strip()]
    if len(nums) != 6:
        raise TextureError("WORLD_FILE_INVALID",
                           f"世界文件须 6 行数值，实际 {len(nums)} 行。")
    a, d, b, e, c, f = nums
    if d or b:
        raise TextureError("WORLD_FILE_ROTATED",
                           "世界文件含旋转项（D/B 非零），只处理北向上栅格。")
    if a <= 0 or e >= 0:
        raise TextureError("WORLD_FILE_INVALID",
                           "世界文件 A 须为正、E 须为负（北向上）。")
    min_lng = c - a / 2
    max_lat = f - e / 2
    return validate_bbox([min_lng, max_lat + e * height,
                          min_lng + a * width, max_lat])


def parse_ascii_grid(path):
    """ESRI ASCII grid DEM（.asc）：ncols/nrows/xllcorner/yllcorner/
    cellsize/NODATA_value 头 + 高程矩阵。"""
    with open(path, "r", encoding="utf-8") as fh:
        header, rest = {}, []
        keys = ("ncols", "nrows", "xllcorner", "yllcorner",
                "xllcenter", "yllcenter", "cellsize", "nodata_value")
        for line in fh:
            parts = line.split()
            if (len(parts) == 2 and parts[0].lower() in keys
                    and "ncols" not in rest):
                header[parts[0].lower()] = float(parts[1])
            else:
                rest.extend(parts)
        if "ncols" not in header or "cellsize" not in header:
            raise TextureError("ASC_HEADER_INVALID", "ASCII grid 头不完整。")
    width, height = int(header["ncols"]), int(header["nrows"])
    cell = header["cellsize"]
    nodata = header.get("nodata_value")
    if "xllcorner" in header:
        min_lng, min_lat = header["xllcorner"], header["yllcorner"]
    else:
        min_lng = header["xllcenter"] - cell / 2
        min_lat = header["yllcenter"] - cell / 2
    bbox = validate_bbox([min_lng, min_lat,
                          min_lng + cell * width, min_lat + cell * height])
    values = [float(v) for v in rest[:width * height]]
    if len(values) < width * height:
        raise TextureError("ASC_TRUNCATED",
                           f"ASCII grid 数值不足：{len(values)} < {width * height}。")
    meta = {"format": "esri-ascii-grid", "width": width, "height": height,
            "bands": 1, "bbox": bbox, "detectedCrs": None, "nodata": nodata}
    return meta, array.array("f", values)


def parse_hgt(path):
    """SRTM .hgt：文件名如 N30E118.hgt 给左下角，1201/3601 方阵
    大端 int16 高程，void=-32768。"""
    name = os.path.basename(path).upper()
    import re
    m = re.match(r"([NS])(\d{2})([EW])(\d{3})\.HGT$", name)
    if not m:
        raise TextureError("HGT_NAME_INVALID",
                           "HGT 文件名须形如 N30E118.hgt（左下角经纬度）。")
    lat0 = int(m.group(2)) * (1 if m.group(1) == "N" else -1)
    lng0 = int(m.group(4)) * (1 if m.group(3) == "E" else -1)
    size = os.path.getsize(path)
    side = int(math.isqrt(size // 2))
    if side * side * 2 != size or side < 2:
        raise TextureError("HGT_SIZE_INVALID",
                           f"HGT 大小 {size} 不是方阵 int16。")
    with open(path, "rb") as fh:
        raw = fh.read()
    vals = struct.unpack(">" + "h" * (side * side), raw)
    bbox = validate_bbox([lng0, lat0, lng0 + 1, lat0 + 1])
    meta = {"format": "srtm-hgt", "width": side, "height": side, "bands": 1,
            "bbox": bbox, "detectedCrs": "EPSG:4326", "nodata": -32768.0,
            "note": "SRTM HGT 像元为格网点采样，bbox 按 1°x1° 外边缘近似"}
    return meta, array.array("f", [float(v) for v in vals])


def inspect_source(path):
    """只读元数据（不解像元）：尺寸/波段/bbox/内嵌坐标系。"""
    ext = os.path.splitext(path)[1].lower()
    if ext in (".tif", ".tiff"):
        meta, _ = parse_geotiff(path)
        return meta
    if ext == ".asc":
        meta, _ = parse_ascii_grid(path)
        return meta
    if ext == ".hgt":
        meta, _ = parse_hgt(path)
        return meta
    if ext in (".png", ".jpg", ".jpeg", ".webp", ".bmp"):
        w, h, _rgba, warnings = image_decode(path)
        meta = {"format": ext.lstrip("."), "width": w, "height": h,
                "bands": 4, "bbox": None, "detectedCrs": None,
                "nodata": None, "warnings": warnings}
        for wf_ext in (".pgw", ".jgw", ".tfw", ".wld"):
            wf = os.path.splitext(path)[0] + wf_ext
            if os.path.exists(wf):
                meta["bbox"] = parse_world_file(wf, w, h)
                meta["worldFile"] = os.path.basename(wf)
                break
        return meta
    raise TextureError(
        "FORMAT_UNSUPPORTED",
        f"扩展名 {ext} 不支持。支持：GeoTIFF(.tif) / 图片+世界文件"
        "(.png/.jpg + .pgw/.jgw) / DEM(.asc/.hgt/单波段 GeoTIFF)。")


def load_raster(path, kind, bbox_override=None):
    """按 kind 加载栅格。kind=imagery|dem；dem 须单波段数值。"""
    ext = os.path.splitext(path)[1].lower()
    if ext in (".tif", ".tiff"):
        meta, read_pixels = parse_geotiff(path)
        bbox = bbox_override or meta["bbox"]
        if not bbox:
            raise TextureError(
                "GEOREFERENCE_MISSING",
                "GeoTIFF 无地理参考 tag（ModelPixelScale/Tiepoint 或 "
                "ModelTransformation），且未用 --bbox 显式给出范围。")
        pixels = read_pixels()
        w, h, bands = meta["width"], meta["height"], meta["bands"]
        warnings = []
        if kind == "dem":
            if bands != 1:
                raise TextureError("DEM_BANDS",
                                   f"DEM 须单波段，实际 {bands} 波段。")
            return Raster("dem", w, h, bbox,
                          elev=array.array("f", pixels),
                          nodata=meta["nodata"], meta=meta, warnings=warnings)
        if bands not in (1, 3, 4):
            raise TextureError("IMAGERY_BANDS",
                               f"影像波段数 {bands} 不支持（1 灰度/3 RGB/4 RGBA）。")
        max_bits = max(meta["bitsPerSample"])
        scale = 255.0 / ((1 << max_bits) - 1) if max_bits > 8 else 1.0
        if max_bits > 8:
            warnings.append(f"{max_bits}bit 影像线性缩放为 8bit，明示。")
        rgba = bytearray(w * h * 4)
        for i in range(w * h):
            vals = [max(0, min(255, int(round(pixels[i * bands + b] * scale))))
                    for b in range(bands)]
            if bands == 1:
                rgba[i * 4:i * 4 + 4] = bytes((vals[0], vals[0], vals[0], 255))
            elif bands == 3:
                rgba[i * 4:i * 4 + 4] = bytes((*vals, 255))
            else:
                rgba[i * 4:i * 4 + 4] = bytes(vals)
        return Raster("imagery", w, h, bbox, rgba=bytes(rgba),
                      meta=meta, warnings=warnings)
    if ext in (".asc", ".hgt"):
        if kind != "dem":
            raise TextureError("KIND_MISMATCH", f"{ext} 是 DEM 高程栅格，kind 须为 dem。")
        meta, elev = parse_ascii_grid(path) if ext == ".asc" else parse_hgt(path)
        return Raster("dem", meta["width"], meta["height"],
                      bbox_override or meta["bbox"], elev=elev,
                      nodata=meta["nodata"], meta=meta)
    if ext in (".png", ".jpg", ".jpeg", ".webp", ".bmp"):
        if kind != "imagery":
            raise TextureError("KIND_MISMATCH", "图片文件 kind 须为 imagery；"
                               "DEM 请用 GeoTIFF/.asc/.hgt。")
        w, h, rgba, warnings = image_decode(path)
        bbox = bbox_override
        if not bbox:
            for wf_ext in (".pgw", ".jgw", ".tfw", ".wld"):
                wf = os.path.splitext(path)[0] + wf_ext
                if os.path.exists(wf):
                    bbox = parse_world_file(wf, w, h)
                    break
        if not bbox:
            raise TextureError(
                "GEOREFERENCE_MISSING",
                "图片无世界文件（.pgw/.jgw）且未用 --bbox 给出范围，"
                "无法定位，拒绝猜测范围。")
        meta = {"format": ext.lstrip("."), "width": w, "height": h,
                "bands": 4, "bbox": bbox, "detectedCrs": None}
        return Raster("imagery", w, h, bbox, rgba=rgba, meta=meta,
                      warnings=warnings)
    raise TextureError("FORMAT_UNSUPPORTED", f"扩展名 {ext} 不支持，见 inspect。")


# ---------------------------------------------------------------- DEM 编码与 hillshade

def encode_elev_pixel(elev, encoding):
    """高程（米）-> RGB。terrarium: elev=(R*256+G+B/256)-32768；
    terrain-rgb(Mapbox): elev=-10000+((R*65536+G*256+B)*0.1)。
    选型明示：默认 terrarium（MapLibre raster-dem 原生支持、
    AWS Terrain Tiles 同编码便于对照）；terrain-rgb 兼容 Mapbox 生态。"""
    if encoding == "terrarium":
        v = max(0.0, min(65535.996, elev + 32768.0))
        r = int(v // 256)
        g = int(v - r * 256)
        b = int(round((v - r * 256 - g) * 256))
        if b == 256:
            b, g = 0, g + 1
        if g == 256:
            g, r = 0, r + 1
        return (min(r, 255), g, b)
    if encoding == "terrain-rgb":
        v = int(round((elev + 10000.0) / 0.1))
        v = max(0, min(0xFFFFFF, v))
        return ((v >> 16) & 0xFF, (v >> 8) & 0xFF, v & 0xFF)
    raise TextureError("ENCODING_UNKNOWN", f"DEM 编码 {encoding} 不支持。")


def decode_elev_pixel(r, g, b, encoding):
    if encoding == "terrarium":
        return r * 256 + g + b / 256.0 - 32768.0
    if encoding == "terrain-rgb":
        return -10000.0 + (r * 65536 + g * 256 + b) * 0.1
    raise TextureError("ENCODING_UNKNOWN", f"DEM 编码 {encoding} 不支持。")


def hillshade_raster(dem, azimuth_deg=315.0, altitude_deg=45.0,
                     exaggeration=1.0):
    """纯 python Horn 梯度 hillshade -> 灰度 imagery Raster。
    像元米制尺寸按 bbox 中心纬度换算；nodata 像元输出透明。"""
    if dem.kind != "dem":
        raise TextureError("KIND_MISMATCH", "hillshade 输入须为 DEM。")
    w, h = dem.width, dem.height
    min_lng, min_lat, max_lng, max_lat = dem.bbox
    center_lat = (min_lat + max_lat) / 2
    dx_m = (max_lng - min_lng) / w * 111320.0 * math.cos(math.radians(center_lat))
    dy_m = (max_lat - min_lat) / h * 110540.0
    if dx_m <= 0 or dy_m <= 0:
        raise TextureError("INVALID_BBOX", "DEM 范围退化，无法算梯度。")
    az = math.radians(360.0 - azimuth_deg + 90.0)
    alt = math.radians(altitude_deg)
    rgba = bytearray(w * h * 4)

    def z(x, y):
        x = max(0, min(w - 1, x))
        y = max(0, min(h - 1, y))
        v = dem.elev[y * w + x]
        return None if (dem.nodata is not None and v == dem.nodata) \
            or not math.isfinite(v) else v * exaggeration

    for y in range(h):
        for x in range(w):
            center = z(x, y)
            if center is None:
                continue  # 透明
            # Horn 3x3；邻域 nodata 以中心值替代（明示于 warnings 由调用方加）
            a = z(x - 1, y - 1); b = z(x, y - 1); c = z(x + 1, y - 1)
            d = z(x - 1, y); f = z(x + 1, y)
            g = z(x - 1, y + 1); hh = z(x, y + 1); i = z(x + 1, y + 1)
            a, b, c, d, f, g, hh, i = [center if v is None else v
                                       for v in (a, b, c, d, f, g, hh, i)]
            dzdx = ((c + 2 * f + i) - (a + 2 * d + g)) / (8 * dx_m)
            dzdy = ((g + 2 * hh + i) - (a + 2 * b + c)) / (8 * dy_m)
            slope = math.atan(math.hypot(dzdx, dzdy))
            aspect = math.atan2(dzdy, -dzdx)
            shade = (math.sin(alt) * math.cos(slope) +
                     math.cos(alt) * math.sin(slope) * math.cos(az - aspect))
            gray = max(0, min(255, int(round(255 * shade))))
            pos = (y * w + x) * 4
            rgba[pos:pos + 4] = bytes((gray, gray, gray, 255))
    meta = dict(dem.meta)
    meta.update({"derived": "hillshade", "azimuth": azimuth_deg,
                 "altitude": altitude_deg, "exaggeration": exaggeration,
                 "algorithm": "Horn 3x3 gradient, pure python"})
    return Raster("imagery", w, h, dem.bbox, rgba=bytes(rgba), meta=meta,
                  warnings=list(dem.warnings) +
                  ["hillshade 邻域 nodata 以中心高程替代，边缘/空洞处明示近似。"])


# ---------------------------------------------------------------- 切瓦片

def lnglat_to_tile(lng, lat, z):
    n = 2 ** z
    x = int((lng + 180.0) / 360.0 * n)
    lat = max(-MAX_MERCATOR_LAT, min(MAX_MERCATOR_LAT, lat))
    y = int((1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * n)
    return max(0, min(n - 1, x)), max(0, min(n - 1, y))


def tile_pixel_lnglat(z, tx, ty, px, py):
    """瓦片内像元中心 -> WGS84 经纬度（Web Mercator 逆变换）。"""
    n = 2 ** z
    lng = (tx + (px + 0.5) / TILE_SIZE) / n * 360.0 - 180.0
    merc_y = 1.0 - 2.0 * (ty + (py + 0.5) / TILE_SIZE) / n
    lat = math.degrees(math.atan(math.sinh(math.pi * merc_y)))
    return lng, lat


def render_tile(raster, z, tx, ty, encoding="terrarium"):
    """渲染单瓦片 PNG bytes；全透明返回 None（调用方计数明示）。"""
    rgba = bytearray(TILE_SIZE * TILE_SIZE * 4)
    any_opaque = False
    col_lngs = [tile_pixel_lnglat(z, tx, ty, px, 0)[0]
                for px in range(TILE_SIZE)]
    for py in range(TILE_SIZE):
        lat = tile_pixel_lnglat(z, tx, ty, 0, py)[1]
        for px in range(TILE_SIZE):
            lng = col_lngs[px]
            pos = (py * TILE_SIZE + px) * 4
            if raster.kind == "dem":
                elev = raster.sample_elev(lng, lat)
                if elev is None:
                    continue
                r, g, b = encode_elev_pixel(elev, encoding)
                rgba[pos:pos + 4] = bytes((r, g, b, 255))
                any_opaque = True
            else:
                pixel = raster.sample_rgba(lng, lat)
                if pixel[3] == 0:
                    continue
                rgba[pos:pos + 4] = bytes(pixel)
                any_opaque = True
    if not any_opaque:
        return None
    return png_encode_rgba(TILE_SIZE, TILE_SIZE, bytes(rgba))


def tile_plan(bbox, minzoom, maxzoom):
    plan = []
    for z in range(minzoom, maxzoom + 1):
        x0, y1 = lnglat_to_tile(bbox[0], bbox[1], z)
        x1, y0 = lnglat_to_tile(bbox[2], bbox[3], z)
        for ty in range(y0, y1 + 1):
            for tx in range(x0, x1 + 1):
                plan.append((z, tx, ty))
    return plan


def write_mbtiles(path, tiles, metadata):
    """MBTiles 1.3 标准格式（sqlite）：metadata + tiles（TMS y 翻转）。"""
    if os.path.exists(path):
        os.remove(path)
    conn = sqlite3.connect(path)
    try:
        conn.execute("CREATE TABLE metadata (name text, value text)")
        conn.execute("CREATE TABLE tiles (zoom_level integer, "
                     "tile_column integer, tile_row integer, tile_data blob)")
        conn.execute("CREATE UNIQUE INDEX tile_index ON tiles "
                     "(zoom_level, tile_column, tile_row)")
        conn.executemany("INSERT INTO metadata VALUES (?, ?)",
                         [(k, str(v)) for k, v in metadata.items()])
        conn.executemany(
            "INSERT INTO tiles VALUES (?, ?, ?, ?)",
            [(z, x, (2 ** z - 1) - y, sqlite3.Binary(png))
             for (z, x, y), png in tiles.items()])
        conn.commit()
    finally:
        conn.close()


def read_mbtiles(path):
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        metadata = dict(conn.execute("SELECT name, value FROM metadata"))
        rows = conn.execute(
            "SELECT zoom_level, tile_column, tile_row, tile_data FROM tiles"
        ).fetchall()
    finally:
        conn.close()
    tiles = {(z, x, (2 ** z - 1) - row): bytes(data)
             for z, x, row, data in rows}
    return metadata, tiles


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def build_manifest(*, name, kind, package_file, package_format, raster_bbox,
                   minzoom, maxzoom, tile_count, skipped_transparent,
                   license_block, encoding, synthetic, attribution,
                   warnings, source_meta, hillshade=None):
    manifest = {
        "schema": "atlasforge-texture-manifest/1",
        "tool": {"name": "texture_tool.py", "version": TOOL_VERSION},
        "name": name,
        "kind": kind,  # imagery | dem | hillshade
        "crs": "EPSG:4326",
        "tileScheme": "xyz-web-mercator",
        "tileSize": TILE_SIZE,
        "format": package_format,  # mbtiles | png-dir
        "file": os.path.basename(package_file) if package_file else None,
        "bbox": raster_bbox,
        "minzoom": minzoom,
        "maxzoom": maxzoom,
        "tileCount": tile_count,
        "skippedTransparentTiles": skipped_transparent,
        "encoding": encoding if kind == "dem" else None,
        "license": license_block,
        "attribution": attribution or license_block["source"],
        "synthetic": bool(synthetic),
        "source": {k: source_meta.get(k) for k in
                   ("format", "width", "height", "bands", "nodata",
                    "geoReference", "derived", "algorithm") if k in source_meta},
        "warnings": warnings,
        "generatedAt": now_iso(),
    }
    if synthetic:
        manifest["warnings"] = warnings + [
            "SYNTHETIC 合成样例：程序生成的高程函数栅格，不是真实 DEM，"
            "不得作为真实地形数据交付。"]
    if hillshade:
        manifest["hillshade"] = hillshade
    if package_file and os.path.isfile(package_file):
        manifest["sha256"] = sha256_file(package_file)
        manifest["sizeBytes"] = os.path.getsize(package_file)
    return manifest


def tile_raster(raster, *, name, kind, out_path, package_format,
                minzoom, maxzoom, encoding, license_block, synthetic,
                attribution, max_tiles=DEFAULT_MAX_TILES):
    """切瓦片写包 + manifest dict。out_path 为 .mbtiles 文件或目录。"""
    if not (0 <= minzoom <= maxzoom <= 22):
        raise TextureError("INVALID_ZOOM", f"zoom 范围 {minzoom}-{maxzoom} 不合法。")
    plan = tile_plan(raster.bbox, minzoom, maxzoom)
    if len(plan) > max_tiles:
        raise TextureError(
            "TOO_MANY_TILES",
            f"计划瓦片 {len(plan)} 超上限 {max_tiles}，请缩小范围/zoom "
            "或显式 --max-tiles 上调（纯 python 渲染，量级明示）。",
            {"planned": len(plan), "maxTiles": max_tiles})
    tiles, skipped = {}, 0
    for z, tx, ty in plan:
        png = render_tile(raster, z, tx, ty, encoding)
        if png is None:
            skipped += 1
        else:
            tiles[(z, tx, ty)] = png
    if not tiles:
        raise TextureError("NO_TILES",
                           "全部瓦片透明（范围与数据不相交或全 nodata），不产空包。")
    if package_format == "mbtiles":
        os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
        write_mbtiles(out_path, tiles, {
            "name": name, "format": "png",
            "type": "overlay",
            "bounds": ",".join(str(v) for v in raster.bbox),
            "minzoom": minzoom, "maxzoom": maxzoom,
            "attribution": attribution or license_block["source"],
            "description": f"AtlasForge texture {kind} package; "
                           f"license: {license_block['license']}",
            "atlasforge:kind": kind,
            "atlasforge:crs": "EPSG:4326",
            "atlasforge:encoding": encoding if kind == "dem" else "",
            "atlasforge:synthetic": "true" if synthetic else "false",
        })
        package_file = out_path
    elif package_format == "png-dir":
        for (z, tx, ty), png in tiles.items():
            dest = os.path.join(out_path, str(z), str(tx), f"{ty}.png")
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with open(dest, "wb") as fh:
                fh.write(png)
        package_file = None
    else:
        raise TextureError("FORMAT_UNKNOWN",
                           f"包格式 {package_format} 不支持（mbtiles/png-dir；"
                           "PMTiles 栅格包未实现，明示不冒充）。")
    manifest = build_manifest(
        name=name, kind=kind, package_file=package_file,
        package_format=package_format, raster_bbox=raster.bbox,
        minzoom=minzoom, maxzoom=maxzoom, tile_count=len(tiles),
        skipped_transparent=skipped, license_block=license_block,
        encoding=encoding, synthetic=synthetic, attribution=attribution,
        warnings=list(raster.warnings), source_meta=raster.meta)
    if package_format == "png-dir":
        digest = hashlib.sha256()
        for key in sorted(tiles):
            digest.update(f"{key[0]}/{key[1]}/{key[2]}".encode())
            digest.update(tiles[key])
        manifest["sha256"] = digest.hexdigest()
        manifest["sizeBytes"] = sum(len(v) for v in tiles.values())
        manifest["file"] = os.path.basename(os.path.abspath(out_path))
    return manifest


# ---------------------------------------------------------------- publish / verify

SLUG_OK = set("abcdefghijklmnopqrstuvwxyz0123456789-_")


def validate_name(name):
    if not name or any(c not in SLUG_OK for c in name) or len(name) > 64:
        raise TextureError("INVALID_NAME",
                           "包名须为小写 slug [a-z0-9-_]，≤64 字符。")
    return name


def publish_package(manifest, package_path, dest_dir):
    """发布到 dest_dir（默认 deploy/data/textures/）：复制包+manifest，
    更新登记清单 textures.json。发布前复核授权（过期/缺失拒绝）。"""
    lic = manifest.get("license") or {}
    validate_license(lic.get("source"), lic.get("license"), lic.get("expires"))
    name = validate_name(manifest["name"])
    os.makedirs(dest_dir, exist_ok=True)
    if manifest["format"] == "mbtiles":
        dest_file = os.path.join(dest_dir, f"{name}.mbtiles")
        # Atomic rename from a temp name Martin's watcher ignores
        # (*.tmp does not match *.mbtiles): the supervisor only sees
        # the complete package and reloads Martin in-place.
        tmp_file = dest_file + ".tmp"
        shutil.copyfile(package_path, tmp_file)
        os.replace(tmp_file, dest_file)
        rel_file = f"{name}.mbtiles"
    else:
        dest_file = os.path.join(dest_dir, name)
        if os.path.exists(dest_file):
            shutil.rmtree(dest_file)
        shutil.copytree(package_path, dest_file)
        rel_file = name
    manifest = dict(manifest)
    manifest["file"] = rel_file
    if manifest["format"] == "mbtiles":
        manifest["sha256"] = sha256_file(dest_file)
        manifest["sizeBytes"] = os.path.getsize(dest_file)
    manifest_path = os.path.join(dest_dir, f"{name}.manifest.json")
    with open(manifest_path + ".tmp", "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, ensure_ascii=False, indent=2)
    os.replace(manifest_path + ".tmp", manifest_path)
    registry_path = os.path.join(dest_dir, "textures.json")
    registry = {"schema": "atlasforge-texture-registry/1", "packages": []}
    if os.path.exists(registry_path):
        with open(registry_path, encoding="utf-8") as fh:
            registry = json.load(fh)
    entry = {k: manifest.get(k) for k in
             ("name", "kind", "crs", "format", "file", "bbox", "minzoom",
              "maxzoom", "tileCount", "encoding", "license", "attribution",
              "synthetic", "sha256", "sizeBytes", "warnings")}
    entry.update({"id": name, "enabled": True, "publishedAt": now_iso(),
                  "manifest": f"{name}.manifest.json"})
    registry["packages"] = [p for p in registry.get("packages", [])
                            if p.get("id") != name] + [entry]
    registry["updatedAt"] = now_iso()
    with open(registry_path + ".tmp", "w", encoding="utf-8") as fh:
        json.dump(registry, fh, ensure_ascii=False, indent=2)
    os.replace(registry_path + ".tmp", registry_path)
    return {"published": name, "destDir": dest_dir, "file": rel_file,
            "manifest": f"{name}.manifest.json", "registry": "textures.json",
            "sha256": entry["sha256"], "synthetic": entry["synthetic"],
            "tileNote": ("mbtiles 由 Martin 供给（textures 为 Martin "
                         "mbtiles 路径），监督进程原地 reload，无需重启容器；"
                         f"瓦片 /martin/{name}/{{z}}/{{x}}/{{y}}"
                         if manifest["format"] == "mbtiles" else
                         "png-dir 由 nginx 同源供给 /textures/")}


def verify_package(package_path, manifest=None):
    """校验包可读：MBTiles 元数据/瓦片计数/PNG 可解码抽样；
    png-dir 遍历计数。manifest 给定时核对 sha256/计数/bbox。"""
    result = {"package": package_path, "ok": False, "checks": []}
    if os.path.isfile(package_path) and package_path.endswith(".mbtiles"):
        metadata, tiles = read_mbtiles(package_path)
        result["metadata"] = metadata
        result["tileCount"] = len(tiles)
        result["zooms"] = sorted({z for z, _x, _y in tiles})
        sample = next(iter(tiles.values()))
        w, h, _rgba, _warn = png_decode(sample)
        result["checks"].append(f"sample tile PNG decodes {w}x{h}")
        if (w, h) != (TILE_SIZE, TILE_SIZE):
            raise TextureError("VERIFY_FAILED", f"瓦片尺寸 {w}x{h} != 256x256。")
        if manifest:
            actual = sha256_file(package_path)
            if manifest.get("sha256") and actual != manifest["sha256"]:
                raise TextureError("VERIFY_SHA_MISMATCH",
                                   "包 sha256 与 manifest 不一致。")
            result["checks"].append("sha256 matches manifest")
            if manifest.get("tileCount") != len(tiles):
                raise TextureError("VERIFY_COUNT_MISMATCH",
                                   "瓦片数与 manifest 不一致。")
            result["checks"].append("tileCount matches manifest")
    elif os.path.isdir(package_path):
        count = 0
        for root, _dirs, files in os.walk(package_path):
            for f in files:
                if f.endswith(".png"):
                    count += 1
                    if count == 1:
                        with open(os.path.join(root, f), "rb") as fh:
                            png_decode(fh.read())
        result["tileCount"] = count
        result["checks"].append("png-dir tiles counted, sample decodes")
        if count == 0:
            raise TextureError("VERIFY_FAILED", "png-dir 无瓦片。")
    else:
        raise TextureError("PACKAGE_NOT_FOUND", f"包不存在：{package_path}")
    result["ok"] = True
    return result


# ---------------------------------------------------------------- 样例 DEM

AWS_TERRARIUM_URL = ("https://s3.amazonaws.com/elevation-tiles-prod/"
                     "terrarium/{z}/{x}/{y}.png")
AWS_TERRARIUM_LICENSE = {
    "source": "AWS Terrain Tiles (Mapzen) terrarium tiles, "
              "elevation-tiles-prod open dataset",
    "license": "Open data, attribution required; composite of public "
               "sources incl. SRTM (NASA/USGS), GMTED, ETOPO1 et al. "
               "See https://github.com/tilezen/joerd/blob/master/docs/attribution.md",
    "expires": "perpetual",
}


def fetch_aws_terrarium_dem(lng, lat, zoom=12, grid=512):
    """下载真实公开 DEM 瓦片（构建期联网），解码 terrarium 高程，
    从 Web Mercator 网格重采样为 WGS84 等距网格 Raster。
    网络不可达抛错，调用方降级合成样例并明示。"""
    tx, ty = lnglat_to_tile(lng, lat, zoom)
    url = AWS_TERRARIUM_URL.format(z=zoom, x=tx, y=ty)
    req = urllib.request.Request(url, headers={"User-Agent": "atlasforge-texture-tool"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = resp.read()
    w, h, rgba, _warn = png_decode(data)
    n = 2 ** zoom
    min_lng = tx / n * 360.0 - 180.0
    max_lng = (tx + 1) / n * 360.0 - 180.0

    def merc_lat(frac_y):
        return math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * frac_y))))

    max_lat = merc_lat(ty / n)
    min_lat = merc_lat((ty + 1) / n)
    elev_src = [decode_elev_pixel(rgba[i * 4], rgba[i * 4 + 1],
                                  rgba[i * 4 + 2], "terrarium")
                for i in range(w * h)]
    grid_h = max(2, round(grid * (max_lat - min_lat) / (max_lng - min_lng)))
    elev = array.array("f", bytes(4 * grid * grid_h))
    for gy in range(grid_h):
        lat_g = max_lat - (gy + 0.5) / grid_h * (max_lat - min_lat)
        # 纬度 -> mercator 分数 -> 源像元行
        frac = (1 - math.asinh(math.tan(math.radians(lat_g))) / math.pi) / 2
        src_y = (frac * n - ty) * h - 0.5
        y0 = max(0, min(h - 1, int(math.floor(src_y))))
        y1 = min(y0 + 1, h - 1)
        fy = max(0.0, min(1.0, src_y - y0))
        for gx in range(grid):
            src_x = (gx + 0.5) / grid * w - 0.5
            x0 = max(0, min(w - 1, int(math.floor(src_x))))
            x1 = min(x0 + 1, w - 1)
            fx = max(0.0, min(1.0, src_x - x0))
            top = elev_src[y0 * w + x0] * (1 - fx) + elev_src[y0 * w + x1] * fx
            bot = elev_src[y1 * w + x0] * (1 - fx) + elev_src[y1 * w + x1] * fx
            elev[gy * grid + gx] = top * (1 - fy) + bot * fy
    meta = {"format": "aws-terrarium-tile", "width": grid, "height": grid_h,
            "bands": 1, "bbox": [min_lng, min_lat, max_lng, max_lat],
            "detectedCrs": "EPSG:4326", "nodata": None,
            "sourceUrl": url, "sourceTile": f"{zoom}/{tx}/{ty}"}
    return Raster("dem", grid, grid_h, meta["bbox"], elev=elev, meta=meta,
                  warnings=["源为 Web Mercator terrarium 瓦片，已双线性"
                            "重采样为 WGS84 等距网格（构建期变换，明示）。"])


def synthetic_dem(bbox=(118.10, 30.08, 118.24, 30.18), grid=256):
    """合成高程函数栅格（多峰高斯+脊线）。仅作无网降级样例，
    synthetic 标记贯穿 manifest，绝不冒充真实 DEM。"""
    grid_h = max(2, round(grid * (bbox[3] - bbox[1]) / (bbox[2] - bbox[0])))
    elev = array.array("f", bytes(4 * grid * grid_h))
    peaks = [(0.35, 0.45, 1500.0, 0.16), (0.62, 0.38, 1860.0, 0.11),
             (0.78, 0.66, 1100.0, 0.20), (0.20, 0.75, 800.0, 0.14)]
    for gy in range(grid_h):
        v = gy / (grid_h - 1)
        for gx in range(grid):
            u = gx / (grid - 1)
            z = 220.0 + 60.0 * math.sin(u * 9.0) * math.cos(v * 7.0)
            for pu, pv, amp, sigma in peaks:
                z += amp * math.exp(-(((u - pu) ** 2 + (v - pv) ** 2)
                                      / (2 * sigma ** 2)))
            elev[gy * grid + gx] = z
    meta = {"format": "synthetic-elevation-function", "width": grid,
            "height": grid_h, "bands": 1, "bbox": list(bbox),
            "detectedCrs": "EPSG:4326", "nodata": None}
    return Raster("dem", grid, grid_h, list(bbox), elev=elev, meta=meta,
                  warnings=["SYNTHETIC 合成高程函数栅格，非真实 DEM。"])


def write_ascii_grid(raster, path):
    min_lng, min_lat, max_lng, _max_lat = raster.bbox
    cell = (max_lng - min_lng) / raster.width
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(f"ncols {raster.width}\nnrows {raster.height}\n"
                 f"xllcorner {min_lng}\nyllcorner {min_lat}\n"
                 f"cellsize {cell}\nNODATA_value -9999\n")
        for y in range(raster.height):
            row = raster.elev[y * raster.width:(y + 1) * raster.width]
            fh.write(" ".join(f"{v:.2f}" for v in row) + "\n")


# ---------------------------------------------------------------- CLI

def _add_license_args(parser):
    parser.add_argument("--source", help="授权登记：数据来源（必填）")
    parser.add_argument("--license", dest="license",
                        help="授权登记：许可文本（必填）")
    parser.add_argument("--expires",
                        help="授权登记：到期日 YYYY-MM-DD 或 perpetual（必填）")
    parser.add_argument("--attribution", help="地图署名文本（缺省用 source）")
    parser.add_argument("--crs", help="声明坐标系，只认 EPSG:4326；"
                                      "GCJ-02 声明将被拒绝并明示")
    parser.add_argument("--synthetic", action="store_true",
                        help="标记为合成样例（manifest 明示，不冒充真实数据）")


def _add_tile_args(parser):
    parser.add_argument("--minzoom", type=int, default=10)
    parser.add_argument("--maxzoom", type=int, default=14)
    parser.add_argument("--format", choices=("mbtiles", "png-dir"),
                        default="mbtiles")
    parser.add_argument("--encoding", choices=("terrarium", "terrain-rgb"),
                        default="terrarium",
                        help="DEM 编码选型：terrarium（默认，MapLibre 原生）"
                             "或 terrain-rgb（Mapbox 生态）")
    parser.add_argument("--max-tiles", type=int, default=DEFAULT_MAX_TILES)


def _parse_bbox_arg(raw):
    if not raw:
        return None
    parts = [float(p) for p in raw.split(",")]
    return validate_bbox(parts)


def _load_validated(args):
    """import/build/tile 共用：授权+坐标系校验后加载栅格。"""
    license_block = validate_license(args.source, args.license, args.expires)
    meta = inspect_source(args.input)
    validate_crs(args.crs, meta.get("detectedCrs"))
    raster = load_raster(args.input, args.kind,
                         _parse_bbox_arg(getattr(args, "bbox", None)))
    return raster, license_block, meta


def cmd_inspect(args):
    meta = inspect_source(args.input)
    meta["gdalAvailable"] = shutil.which("gdalinfo") is not None
    if not meta["gdalAvailable"]:
        meta["note"] = ("环境无 GDAL：压缩 GeoTIFF/重投影需构建机预处理，"
                        "本工具明示拒绝而非假装支持。")
    return meta


def cmd_import(args):
    validate_name(args.name)
    raster, license_block, meta = _load_validated(args)
    dest = os.path.join(args.workdir, args.name)
    os.makedirs(dest, exist_ok=True)
    copied = os.path.join(dest, os.path.basename(args.input))
    shutil.copyfile(args.input, copied)
    for wf_ext in (".pgw", ".jgw", ".tfw", ".wld"):
        wf = os.path.splitext(args.input)[0] + wf_ext
        if os.path.exists(wf):
            shutil.copyfile(wf, os.path.join(dest, os.path.basename(wf)))
    record = {
        "schema": "atlasforge-texture-import/1", "name": args.name,
        "kind": args.kind, "crs": "EPSG:4326", "file": os.path.basename(copied),
        "sourceSha256": sha256_file(args.input), "bbox": raster.bbox,
        "width": raster.width, "height": raster.height,
        "license": license_block, "attribution": args.attribution,
        "synthetic": bool(args.synthetic), "meta": meta,
        "warnings": raster.warnings, "importedAt": now_iso(),
    }
    if args.kind == "dem":
        record["elevStats"] = raster.elev_stats()
    with open(os.path.join(dest, "source.json"), "w", encoding="utf-8") as fh:
        json.dump(record, fh, ensure_ascii=False, indent=2)
    return {"imported": args.name, "workdir": dest, "bbox": raster.bbox,
            "kind": args.kind, "synthetic": record["synthetic"],
            "warnings": raster.warnings}


def _tile_from_raster(args, raster, license_block, kind, name, synthetic,
                      attribution):
    out = args.out or os.path.join(
        args.workdir, f"{name}.mbtiles" if args.format == "mbtiles" else name)
    manifest = tile_raster(
        raster, name=name, kind=kind, out_path=out,
        package_format=args.format, minzoom=args.minzoom,
        maxzoom=args.maxzoom, encoding=args.encoding,
        license_block=license_block, synthetic=synthetic,
        attribution=attribution, max_tiles=args.max_tiles)
    manifest_path = (out + ".manifest.json" if args.format == "mbtiles"
                     else os.path.join(out, "manifest.json"))
    with open(manifest_path, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, ensure_ascii=False, indent=2)
    result = {"package": out, "manifest": manifest_path,
              "tileCount": manifest["tileCount"],
              "skippedTransparentTiles": manifest["skippedTransparentTiles"],
              "sha256": manifest.get("sha256"), "kind": kind,
              "encoding": manifest["encoding"], "bbox": manifest["bbox"]}
    if getattr(args, "hillshade", False):
        if raster.kind != "dem":
            raise TextureError("KIND_MISMATCH", "--hillshade 仅 DEM 输入。")
        hs = hillshade_raster(raster, azimuth_deg=args.azimuth,
                              altitude_deg=args.altitude,
                              exaggeration=args.exaggeration)
        hs_name = f"{name}-hillshade"
        hs_out = os.path.join(os.path.dirname(os.path.abspath(out)),
                              f"{hs_name}.mbtiles"
                              if args.format == "mbtiles" else hs_name)
        hs_manifest = tile_raster(
            hs, name=hs_name, kind="hillshade", out_path=hs_out,
            package_format=args.format, minzoom=args.minzoom,
            maxzoom=args.maxzoom, encoding=args.encoding,
            license_block=license_block, synthetic=synthetic,
            attribution=attribution, max_tiles=args.max_tiles)
        hs_manifest["hillshade"] = {
            "azimuth": args.azimuth, "altitude": args.altitude,
            "exaggeration": args.exaggeration,
            "algorithm": "Horn 3x3 gradient, pure python",
            "derivedFrom": name}
        hs_manifest_path = (hs_out + ".manifest.json"
                            if args.format == "mbtiles"
                            else os.path.join(hs_out, "manifest.json"))
        with open(hs_manifest_path, "w", encoding="utf-8") as fh:
            json.dump(hs_manifest, fh, ensure_ascii=False, indent=2)
        result["hillshade"] = {"package": hs_out, "manifest": hs_manifest_path,
                               "tileCount": hs_manifest["tileCount"],
                               "sha256": hs_manifest.get("sha256")}
    if getattr(args, "publish", None):
        result["publish"] = publish_package(manifest, out, args.publish)
        if "hillshade" in result:
            with open(result["hillshade"]["manifest"], encoding="utf-8") as fh:
                hs_manifest = json.load(fh)
            result["hillshade"]["publish"] = publish_package(
                hs_manifest, result["hillshade"]["package"], args.publish)
    return result


def cmd_tile(args):
    """tile --from-import <dir> 或 tile <input> --kind ...（含授权校验）。"""
    if args.from_import:
        with open(os.path.join(args.from_import, "source.json"),
                  encoding="utf-8") as fh:
            record = json.load(fh)
        lic = record["license"]
        license_block = validate_license(lic["source"], lic["license"],
                                         lic["expires"])
        raster = load_raster(os.path.join(args.from_import, record["file"]),
                             record["kind"], record["bbox"])
        return _tile_from_raster(args, raster, license_block, record["kind"],
                                 record["name"], record["synthetic"],
                                 record.get("attribution"))
    validate_name(args.name)
    raster, license_block, _meta = _load_validated(args)
    return _tile_from_raster(args, raster, license_block, args.kind,
                             args.name, args.synthetic, args.attribution)


def cmd_hillshade(args):
    validate_name(args.name)
    args.kind = "dem"
    raster, license_block, _meta = _load_validated(args)
    hs = hillshade_raster(raster, azimuth_deg=args.azimuth,
                          altitude_deg=args.altitude,
                          exaggeration=args.exaggeration)
    args.hillshade = False
    result = _tile_from_raster(args, hs, license_block, "hillshade",
                               args.name, args.synthetic, args.attribution)
    return result


def cmd_manifest(args):
    with open(args.manifest, encoding="utf-8") as fh:
        manifest = json.load(fh)
    lic = manifest.get("license") or {}
    validate_license(lic.get("source"), lic.get("license"), lic.get("expires"))
    return manifest


def cmd_publish(args):
    with open(args.manifest, encoding="utf-8") as fh:
        manifest = json.load(fh)
    return publish_package(manifest, args.package, args.dest)


def cmd_verify(args):
    manifest = None
    if args.manifest:
        with open(args.manifest, encoding="utf-8") as fh:
            manifest = json.load(fh)
    return verify_package(args.package, manifest)


def cmd_sample_dem(args):
    """真实样例优先：AWS Terrain Tiles 公开 DEM；--synthetic 或
    网络不可达（--allow-synthetic-fallback）才用合成并明示。"""
    if args.synthetic:
        raster = synthetic_dem()
        license_block = {"source": "synthetic elevation function (this tool)",
                         "license": "synthetic sample, no real-world data",
                         "expires": "perpetual"}
        synthetic = True
    else:
        try:
            raster = fetch_aws_terrarium_dem(args.lng, args.lat, args.zoom)
            license_block = dict(AWS_TERRARIUM_LICENSE)
            synthetic = False
        except Exception as err:
            if not args.allow_synthetic_fallback:
                raise TextureError(
                    "SAMPLE_FETCH_FAILED",
                    f"公开 DEM 样例下载失败：{err}。加 "
                    "--allow-synthetic-fallback 可降级合成样例（明示标记）。")
            raster = synthetic_dem()
            license_block = {"source": "synthetic elevation function (fallback)",
                             "license": "synthetic sample, no real-world data",
                             "expires": "perpetual"}
            synthetic = True
            raster.warnings.append(f"真实样例下载失败降级合成：{err}")
    os.makedirs(args.workdir, exist_ok=True)
    asc_path = os.path.join(args.workdir, f"{args.name}.asc")
    write_ascii_grid(raster, asc_path)
    provenance = {"name": args.name, "synthetic": synthetic,
                  "license": license_block, "bbox": raster.bbox,
                  "elevStats": raster.elev_stats(), "meta": raster.meta,
                  "warnings": raster.warnings, "file": asc_path}
    with open(os.path.join(args.workdir, f"{args.name}.provenance.json"),
              "w", encoding="utf-8") as fh:
        json.dump(provenance, fh, ensure_ascii=False, indent=2)
    return provenance


def cmd_build(args):
    """一站式：校验授权/坐标系 -> 切瓦片（+hillshade）-> 可选 publish。"""
    return cmd_tile(args)


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="texture_tool.py",
        description="AtlasForge 纹理贴图离线部署工具（影像/DEM -> MBTiles 瓦片包）")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("inspect", help="只读元数据：尺寸/波段/bbox/内嵌坐标系")
    p.add_argument("input")
    p.set_defaults(func=cmd_inspect)

    p = sub.add_parser("import", help="校验授权/坐标系并登记到工作目录")
    p.add_argument("input")
    p.add_argument("--name", required=True)
    p.add_argument("--kind", choices=("imagery", "dem"), required=True)
    p.add_argument("--bbox", help="minLng,minLat,maxLng,maxLat（无地理参考时必填）")
    p.add_argument("--workdir", default="texture-work")
    _add_license_args(p)
    p.set_defaults(func=cmd_import)

    for name, help_text in (("tile", "切瓦片成包"), ("build", "一站式切包")):
        p = sub.add_parser(name, help=help_text)
        p.add_argument("input", nargs="?")
        p.add_argument("--from-import", help="import 登记目录（与 input 二选一）")
        p.add_argument("--name")
        p.add_argument("--kind", choices=("imagery", "dem"))
        p.add_argument("--bbox")
        p.add_argument("--out", help="输出 .mbtiles 路径或 png-dir 目录")
        p.add_argument("--workdir", default="texture-work")
        p.add_argument("--hillshade", action="store_true",
                       help="DEM 额外生成 hillshade 包")
        p.add_argument("--azimuth", type=float, default=315.0)
        p.add_argument("--altitude", type=float, default=45.0)
        p.add_argument("--exaggeration", type=float, default=1.0)
        p.add_argument("--publish", metavar="DIR",
                       help="切完发布到该目录（如 deploy/data/textures）")
        _add_license_args(p)
        _add_tile_args(p)
        p.set_defaults(func=cmd_tile if name == "tile" else cmd_build)

    p = sub.add_parser("hillshade", help="DEM -> hillshade 瓦片包")
    p.add_argument("input")
    p.add_argument("--name", required=True)
    p.add_argument("--bbox")
    p.add_argument("--out")
    p.add_argument("--workdir", default="texture-work")
    p.add_argument("--azimuth", type=float, default=315.0)
    p.add_argument("--altitude", type=float, default=45.0)
    p.add_argument("--exaggeration", type=float, default=1.0)
    p.add_argument("--publish", metavar="DIR")
    _add_license_args(p)
    _add_tile_args(p)
    p.set_defaults(func=cmd_hillshade)

    p = sub.add_parser("manifest", help="校验并打印 manifest（授权复核）")
    p.add_argument("manifest")
    p.set_defaults(func=cmd_manifest)

    p = sub.add_parser("publish", help="发布包到 deploy/data/textures 并登记清单")
    p.add_argument("package")
    p.add_argument("--manifest", required=True)
    p.add_argument("--dest", default="deploy/data/textures")
    p.set_defaults(func=cmd_publish)

    p = sub.add_parser("verify", help="校验包可读（计数/PNG 解码/sha256）")
    p.add_argument("package")
    p.add_argument("--manifest")
    p.set_defaults(func=cmd_verify)

    p = sub.add_parser("sample-dem", help="真实公开 DEM 样例（AWS Terrain Tiles）"
                                          "或合成降级样例")
    p.add_argument("--name", default="sample-dem")
    p.add_argument("--lng", type=float, default=118.17, help="黄山附近经度")
    p.add_argument("--lat", type=float, default=30.13)
    p.add_argument("--zoom", type=int, default=12)
    p.add_argument("--workdir", default="texture-work")
    p.add_argument("--synthetic", action="store_true")
    p.add_argument("--allow-synthetic-fallback", action="store_true")
    p.set_defaults(func=cmd_sample_dem)

    args = parser.parse_args(argv)
    if args.command in ("tile", "build") and not args.from_import:
        if not args.input or not args.name or not args.kind:
            parser.error("tile/build 须给 input+--name+--kind，或 --from-import")
    try:
        result = args.func(args)
    except TextureError as err:
        print(json.dumps({"error": {"code": err.code, "message": err.message,
                                    "details": err.details}},
                         ensure_ascii=False), file=sys.stderr)
        return 2
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
