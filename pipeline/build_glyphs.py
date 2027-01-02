#!/usr/bin/env python3
"""生成 MapLibre glyph SDF PBF（生产字体，同源供给）。

字体：Noto Sans Regular/Bold（拉丁等）+ Noto Sans CJK SC Regular/Bold
（中文），均为 SIL OFL 1.1，LICENSE.txt 随产物入仓。fontstack 名沿用
style.json 的 "Noto Sans Regular" / "Noto Sans Bold"，每个 fontstack
内按码位选字体渲染（拉丁优先 Noto Sans，中文用 CJK SC）。

SDF 参数与 fontnik 一致：字号 24px、buffer 3、radius 8、cutoff 0.25；
PBF 为 glyphs.proto 结构（fontstack{name,range,glyphs[]}，
glyph{id,bitmap,width,height,left,top,advance}，width/height 为
墨迹尺寸，bitmap 含四周 buffer，left/top 已含 buffer 偏移）。

覆盖策略（--coverage）：
- full（缺省，生产口径）：Noto Sans 全部码位（ASCII/Latin/Greek/
  Cyrillic/标点等）+ CJK 标点/假名（U+3000–30FF）+ CJK 扩展 A
  （U+3400–4DBF）+ CJK 统一汉字（U+4E00–9FFF）+ 兼容汉字
  （U+F900–FAFF）+ 全角（U+FF00–FFEF），与字体 cmap 取交集。
  未覆盖：韩文音节（U+AC00–D7AF）等——样例包中文标注不需要，
  需要时以 --coverage full+hangul 重新生成并明示体积。
- gb2312：汉字只取 GB2312 字符集（体积小，生僻地名缺字，
  缺字在地图上跳过不报错，但须明示降级）。

全部 256 个 BMP 区间文件都生成：无字形区间写合法空 fontstack PBF，
MapLibre 请求任意区间都不会 404（无 console 错误）；区间内缺字
同样只是跳过该字，不报错。

依赖（构建期，运行时零依赖）：Pillow、fontTools、scipy、numpy，
及系统 Noto 字体文件（路径可用环境变量覆盖，见下方常量）。
用法：python3 pipeline/build_glyphs.py [--coverage full|gb2312]
      [--out deploy/data/basemap/glyphs]
"""
import argparse
import gzip
import os
import struct
import sys
from pathlib import Path

import numpy as np
from fontTools.ttLib import TTCollection, TTFont
from PIL import Image, ImageDraw, ImageFont
from scipy.ndimage import distance_transform_edt

SIZE = 24
BUFFER = 3
RADIUS = 8
CUTOFF = 0.25

LATIN_FONTS = {
    "Noto Sans Regular": os.environ.get(
        "ATLAS_FONT_NOTO_SANS_REGULAR",
        "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf"),
    "Noto Sans Bold": os.environ.get(
        "ATLAS_FONT_NOTO_SANS_BOLD",
        "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf"),
}
CJK_TTC = {
    "Noto Sans Regular": os.environ.get(
        "ATLAS_FONT_NOTO_CJK_REGULAR",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"),
    "Noto Sans Bold": os.environ.get(
        "ATLAS_FONT_NOTO_CJK_BOLD",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc"),
}
CJK_SC_INDEX = 2  # TTC 内 Noto Sans CJK SC 的索引（JP/KR/SC/TC/HK/...）

CJK_RANGES = [
    (0x3000, 0x30FF), (0x3400, 0x4DBF), (0x4E00, 0x9FFF),
    (0xF900, 0xFAFF), (0xFF00, 0xFFEF),
]
HANGUL_RANGE = (0xAC00, 0xD7AF)


def gb2312_codepoints() -> set:
    points = set()
    for hi in range(0xA1, 0xF8):
        for lo in range(0xA1, 0xFF):
            try:
                ch = bytes([hi, lo]).decode("gb2312")
            except UnicodeDecodeError:
                continue
            if len(ch) == 1:
                points.add(ord(ch))
    return points


class FontFace:
    def __init__(self, pil_font, tt_font):
        self.pil = pil_font
        self.cmap = tt_font.getBestCmap()
        self.upem = tt_font["head"].unitsPerEm
        self.hmtx = tt_font["hmtx"]

    def advance_px(self, codepoint: int) -> float:
        glyph_name = self.cmap.get(codepoint)
        if glyph_name is None:
            return SIZE * 0.5
        advance, _ = self.hmtx[glyph_name]
        return advance * SIZE / self.upem


def load_faces(fontstack: str):
    latin_path = LATIN_FONTS[fontstack]
    cjk_path = CJK_TTC[fontstack]
    for path in (latin_path, cjk_path):
        if not Path(path).exists():
            sys.exit(f"字体文件不存在：{path}（可用环境变量 ATLAS_FONT_* 覆盖路径）")
    latin = FontFace(
        ImageFont.truetype(latin_path, SIZE), TTFont(latin_path))
    cjk_tt = TTCollection(cjk_path).fonts[CJK_SC_INDEX]
    cjk = FontFace(
        ImageFont.truetype(cjk_path, SIZE, index=CJK_SC_INDEX), cjk_tt)
    return latin, cjk


def coverage_codepoints(coverage: str, latin: FontFace, cjk: FontFace):
    """返回 {codepoint: face}，拉丁优先 Noto Sans，中文用 CJK SC。"""
    chosen = {}
    for cp in latin.cmap:
        if cp <= 0xFFFF:
            chosen[cp] = latin
    ranges = list(CJK_RANGES)
    if coverage == "full+hangul":
        ranges.append(HANGUL_RANGE)
    if coverage == "gb2312":
        allowed = gb2312_codepoints()
        for cp in allowed:
            if cp in cjk.cmap and cp not in chosen:
                chosen[cp] = cjk
        # 标点/假名/全角仍全量（体积小，地名标注常用）
        for lo, hi in [(0x3000, 0x30FF), (0xFF00, 0xFFEF)]:
            for cp in range(lo, hi + 1):
                if cp in cjk.cmap and cp not in chosen:
                    chosen[cp] = cjk
    else:
        for lo, hi in ranges:
            for cp in range(lo, hi + 1):
                if cp in cjk.cmap and cp not in chosen:
                    chosen[cp] = cjk
    return chosen


def render_glyph(face: FontFace, codepoint: int):
    """返回 (bitmap_bytes, width, height, left, top, advance)。"""
    advance = round(face.advance_px(codepoint))
    ch = chr(codepoint)
    canvas = Image.new("L", (96, 96), 0)
    draw = ImageDraw.Draw(canvas)
    origin_x, baseline_y = 32, 64
    draw.text((origin_x, baseline_y), ch, font=face.pil, fill=255,
              anchor="ls")
    alpha = np.asarray(canvas, dtype=np.float64)
    ink = alpha >= 128
    if not ink.any():
        # 空格等无墨迹字形：只保留 advance（fontnik 同口径）
        return b"", 0, 0, 0, 0, advance
    rows = np.where(ink.any(axis=1))[0]
    cols = np.where(ink.any(axis=0))[0]
    y0, y1 = rows[0], rows[-1] + 1
    x0, x1 = cols[0], cols[-1] + 1
    width, height = x1 - x0, y1 - y0
    left = (x0 - origin_x) - BUFFER
    top = (baseline_y - y0) + BUFFER
    # SDF：在墨迹包围盒四周扩 BUFFER 计算有符号距离
    pad_y0, pad_y1 = max(0, y0 - BUFFER), min(96, y1 + BUFFER)
    pad_x0, pad_x1 = max(0, x0 - BUFFER), min(96, x1 + BUFFER)
    region_ink = ink[pad_y0:pad_y1, pad_x0:pad_x1]
    region_alpha = alpha[pad_y0:pad_y1, pad_x0:pad_x1]
    dist_outside = distance_transform_edt(~region_ink)
    dist_inside = distance_transform_edt(region_ink)
    signed = dist_outside - dist_inside
    # 用抗锯齿 alpha 修正边缘亚像素位置
    signed = signed - (region_alpha / 255.0 - 0.5)
    sdf = np.clip(255.0 * (1.0 - (signed / RADIUS + CUTOFF)), 0, 255)
    # 裁回标准 bitmap 尺寸 (width+2B) x (height+2B)
    full = np.zeros((height + 2 * BUFFER, width + 2 * BUFFER), dtype=np.uint8)
    oy = pad_y0 - (y0 - BUFFER)
    ox = pad_x0 - (x0 - BUFFER)
    full[oy:oy + sdf.shape[0], ox:ox + sdf.shape[1]] = sdf.astype(np.uint8)
    return full.tobytes(), width, height, left, top, advance


# ---- protobuf 手工编码（glyphs.proto） ----
def varint(value: int) -> bytes:
    if value < 0:
        value += 1 << 64  # int32 负数按 int64 符号扩展
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        if value:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return bytes(out)


def field_varint(number: int, value: int) -> bytes:
    return varint((number << 3) | 0) + varint(value)


def field_sint32(number: int, value: int) -> bytes:
    # glyphs.proto 的 left/top 是 sint32，须 zigzag 编码；
    # 曾按 int64 符号扩展写负数，MapLibre 解出天文偏移，
    # left<0 的 Latin/数字字形全部不渲染（2027-01-02 测量标签实测）
    return varint((number << 3) | 0) + varint((value << 1) ^ (value >> 31))


def field_bytes(number: int, data: bytes) -> bytes:
    return varint((number << 3) | 2) + varint(len(data)) + data


def encode_range_pbf(fontstack: str, range_start: int, glyphs: list) -> bytes:
    stack = field_bytes(1, fontstack.encode())
    stack += field_bytes(2, f"{range_start}-{range_start + 255}".encode())
    for cp, bitmap, width, height, left, top, advance in glyphs:
        glyph = field_varint(1, cp)
        if bitmap:
            glyph += field_bytes(2, bitmap)
        glyph += field_varint(3, width)
        glyph += field_varint(4, height)
        glyph += field_sint32(5, left)
        glyph += field_sint32(6, top)
        glyph += field_varint(7, advance)
        stack += field_bytes(3, glyph)
    return field_bytes(1, stack)


LICENSE_TEXT = """Noto Sans and Noto Sans CJK SC glyph data in this directory was
generated from the Noto fonts (https://github.com/notofonts), which are
licensed under the SIL Open Font License, Version 1.1. The full license
text follows.

Copyright 2014-2021 Adobe (http://www.adobe.com/), with Reserved Font
Name 'Source'. Noto is a trademark of Google Inc.

SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font
creation efforts of academic and linguistic communities, and to provide
a free and open framework in which fonts may be shared and improved in
partnership with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply to
any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components
as distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to,
deleting, or substituting -- in part or in whole -- any of the
components of the Original Version, by changing formats or by porting
the Font Software to a new environment.

"Author" refers to any designer, engineer, programmer, technical writer
or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining a
copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components, in
Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
plain-text files as long as those fields can be easily viewed by the
user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the
corresponding Copyright Holder. This restriction only applies to the
primary font name as presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole, must
be distributed entirely under this license, and must not be distributed
under any other license. The requirement for fonts to remain under this
license does not apply to any document created using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHTS. IN NO EVENT SHALL
THE COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
ARISING FROM, OUT OF OR IN CONNECTION WITH THE FONT SOFTWARE OR THE
USE OR OTHER DEALINGS IN THE FONT SOFTWARE.
"""


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--coverage", default="full",
                        choices=["full", "full+hangul", "gb2312"])
    parser.add_argument("--out", default=None,
                        help="输出目录（缺省 <repo>/deploy/data/basemap/glyphs）")
    args = parser.parse_args()
    repo = Path(__file__).resolve().parent.parent
    out = Path(args.out) if args.out else (
        repo / "deploy" / "data" / "basemap" / "glyphs")
    out.mkdir(parents=True, exist_ok=True)
    (out / "LICENSE.txt").write_text(LICENSE_TEXT)

    grand_total = grand_gzip = 0
    for fontstack in ("Noto Sans Regular", "Noto Sans Bold"):
        latin, cjk = load_faces(fontstack)
        chosen = coverage_codepoints(args.coverage, latin, cjk)
        stack_dir = out / fontstack
        stack_dir.mkdir(parents=True, exist_ok=True)
        total = total_gzip = populated = 0
        for start in range(0, 65536, 256):
            glyphs = []
            for cp in range(start, start + 256):
                face = chosen.get(cp)
                if face is None:
                    continue
                bitmap, w, h, left, top, advance = render_glyph(face, cp)
                glyphs.append((cp, bitmap, w, h, left, top, advance))
            pbf = encode_range_pbf(fontstack, start, glyphs)
            (stack_dir / f"{start}-{start + 255}.pbf").write_bytes(pbf)
            total += len(pbf)
            total_gzip += len(gzip.compress(pbf, compresslevel=6))
            if glyphs:
                populated += 1
        print(f"{fontstack}: glyphs={len(chosen)} populatedRanges={populated}/256 "
              f"bytes={total} gzipBytes={total_gzip}")
        grand_total += total
        grand_gzip += total_gzip
    print(f"TOTAL coverage={args.coverage} bytes={grand_total} "
          f"gzipBytes={grand_gzip} -> {out}")


if __name__ == "__main__":
    main()
