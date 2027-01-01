#!/usr/bin/env python3
"""texture_tool 单测：python3 -m unittest pipeline.test_texture_tool
或 python3 pipeline/test_texture_tool.py。样例全部自造（GeoTIFF/PNG/
ASC/HGT 字节级构造），不联网。"""
import json
import os
import struct
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import texture_tool as tt

LICENSE = {"source": "test source", "license": "CC-BY-4.0",
           "expires": "2099-12-31"}


def make_geotiff(path, width, height, bands, pixels, bits=16,
                 sample_format=2, bbox=(118.0, 30.0, 118.1, 30.1),
                 epsg=4326, compression=1):
    """构造最小未压缩 GeoTIFF（条带 + scale/tiepoint + geokey）。"""
    fmt = {8: "B", 16: "H" if sample_format == 1 else "h",
           32: "f" if sample_format == 3 else "i"}[bits]
    pixel_bytes = struct.pack("<" + fmt * len(pixels), *pixels)
    sx = (bbox[2] - bbox[0]) / width
    sy = (bbox[3] - bbox[1]) / height
    # tag: (tag, type, values) type 3=SHORT 4=LONG 12=DOUBLE
    entries = [
        (256, 4, [width]), (257, 4, [height]),
        (258, 3, [bits] * bands), (259, 3, [compression]),
        (262, 3, [1]), (273, 4, [0]),  # StripOffsets 占位后填
        (277, 3, [bands]), (278, 4, [height]),
        (279, 4, [len(pixel_bytes)]), (284, 3, [1]),
        (339, 3, [sample_format] * bands),
        (33550, 12, [sx, sy, 0.0]),
        (33922, 12, [0.0, 0.0, 0.0, bbox[0], bbox[3], 0.0]),
        (34735, 3, [1, 1, 0, 2, 1024, 0, 1, 2,
                    2048 if epsg == 4326 else 3072, 0, 1, epsg]),
    ]
    entries.sort(key=lambda e: e[0])
    type_size = {3: 2, 4: 4, 12: 8}
    type_fmt = {3: "H", 4: "I", 12: "d"}
    header_len = 8
    ifd_len = 2 + len(entries) * 12 + 4
    extra_off = header_len + ifd_len
    extra = bytearray()
    ifd = bytearray(struct.pack("<H", len(entries)))
    strip_off_placeholder = None
    for tag, typ, values in entries:
        raw = struct.pack("<" + type_fmt[typ] * len(values), *values)
        if tag == 273:
            strip_off_placeholder = len(ifd) + 8
        if len(raw) <= 4:
            ifd += struct.pack("<HHI", tag, typ, len(values)) + raw.ljust(4, b"\x00")
        else:
            ifd += struct.pack("<HHII", tag, typ, len(values),
                               extra_off + len(extra))
            extra += raw
    ifd += struct.pack("<I", 0)
    strip_off = extra_off + len(extra)
    ifd[strip_off_placeholder:strip_off_placeholder + 4] = \
        struct.pack("<I", strip_off)
    with open(path, "wb") as fh:
        fh.write(b"II" + struct.pack("<HI", 42, 8) + bytes(ifd) +
                 bytes(extra) + pixel_bytes)


class LicenseCrsTest(unittest.TestCase):
    def test_license_missing_rejected(self):
        with self.assertRaises(tt.TextureError) as ctx:
            tt.validate_license("src", "", None)
        self.assertEqual(ctx.exception.code, "LICENSE_REQUIRED")
        self.assertEqual(ctx.exception.details["missing"],
                         ["license", "expires"])

    def test_license_expired_rejected(self):
        with self.assertRaises(tt.TextureError) as ctx:
            tt.validate_license("s", "l", "2000-01-01")
        self.assertEqual(ctx.exception.code, "LICENSE_EXPIRED")

    def test_license_perpetual_ok(self):
        block = tt.validate_license("s", "open data", "perpetual")
        self.assertEqual(block["expires"], "perpetual")

    def test_gcj02_declared_rejected(self):
        with self.assertRaises(tt.TextureError) as ctx:
            tt.validate_crs("GCJ-02")
        self.assertEqual(ctx.exception.code, "CRS_REJECTED_GCJ02")

    def test_projected_rejected(self):
        with self.assertRaises(tt.TextureError) as ctx:
            tt.validate_crs(None, "EPSG:3857")
        self.assertEqual(ctx.exception.code, "CRS_NOT_WGS84")

    def test_undeclared_rejected(self):
        with self.assertRaises(tt.TextureError) as ctx:
            tt.validate_crs(None, None)
        self.assertEqual(ctx.exception.code, "CRS_UNDECLARED")

    def test_wgs84_ok(self):
        self.assertEqual(tt.validate_crs("EPSG:4326"), "EPSG:4326")


class EncodingTest(unittest.TestCase):
    def test_terrarium_roundtrip(self):
        for elev in (-500.0, 0.0, 8848.86, 1817.64):
            r, g, b = tt.encode_elev_pixel(elev, "terrarium")
            self.assertAlmostEqual(
                tt.decode_elev_pixel(r, g, b, "terrarium"), elev, delta=0.01)

    def test_terrain_rgb_roundtrip(self):
        for elev in (-500.0, 0.0, 8848.9):
            r, g, b = tt.encode_elev_pixel(elev, "terrain-rgb")
            self.assertAlmostEqual(
                tt.decode_elev_pixel(r, g, b, "terrain-rgb"), elev, delta=0.05)


class RasterLoadTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def test_geotiff_dem(self):
        path = os.path.join(self.tmp, "dem.tif")
        make_geotiff(path, 4, 3, 1, list(range(100, 112)))
        meta = tt.inspect_source(path)
        self.assertEqual((meta["width"], meta["height"], meta["bands"]),
                         (4, 3, 1))
        self.assertEqual(meta["detectedCrs"], "EPSG:4326")
        raster = tt.load_raster(path, "dem")
        self.assertAlmostEqual(raster.bbox[0], 118.0)
        self.assertEqual(raster.elev_stats()["max"], 111.0)

    def test_geotiff_projected_detected(self):
        path = os.path.join(self.tmp, "web.tif")
        make_geotiff(path, 2, 2, 1, [1, 2, 3, 4], epsg=3857)
        meta = tt.inspect_source(path)
        self.assertEqual(meta["detectedCrs"], "EPSG:3857")
        with self.assertRaises(tt.TextureError):
            tt.validate_crs(None, meta["detectedCrs"])

    def test_geotiff_compression_rejected(self):
        path = os.path.join(self.tmp, "lzw.tif")
        make_geotiff(path, 2, 2, 1, [1, 2, 3, 4], compression=5)
        with self.assertRaises(tt.TextureError) as ctx:
            tt.inspect_source(path)
        self.assertEqual(ctx.exception.code, "TIFF_COMPRESSION_UNSUPPORTED")

    def test_png_world_file(self):
        path = os.path.join(self.tmp, "img.png")
        rgba = bytes([255, 0, 0, 255] * 16)
        with open(path, "wb") as fh:
            fh.write(tt.png_encode_rgba(4, 4, rgba))
        with open(os.path.join(self.tmp, "img.pgw"), "w") as fh:
            fh.write("0.01\n0\n0\n-0.01\n118.005\n30.035\n")
        raster = tt.load_raster(path, "imagery")
        self.assertAlmostEqual(raster.bbox[0], 118.0)
        self.assertAlmostEqual(raster.bbox[3], 30.04)
        self.assertEqual(raster.sample_rgba(118.02, 30.02), (255, 0, 0, 255))
        self.assertEqual(raster.sample_rgba(119.0, 30.02), (0, 0, 0, 0))

    def test_png_no_georeference_rejected(self):
        path = os.path.join(self.tmp, "bare.png")
        with open(path, "wb") as fh:
            fh.write(tt.png_encode_rgba(2, 2, bytes([0, 0, 0, 255] * 4)))
        with self.assertRaises(tt.TextureError) as ctx:
            tt.load_raster(path, "imagery")
        self.assertEqual(ctx.exception.code, "GEOREFERENCE_MISSING")

    def test_ascii_grid_and_hgt(self):
        asc = os.path.join(self.tmp, "d.asc")
        with open(asc, "w") as fh:
            fh.write("ncols 2\nnrows 2\nxllcorner 118\nyllcorner 30\n"
                     "cellsize 0.5\nNODATA_value -9999\n100 -9999\n300 400\n")
        raster = tt.load_raster(asc, "dem")
        self.assertEqual(raster.elev_stats()["nodataCount"], 1)
        hgt = os.path.join(self.tmp, "N30E118.hgt")
        with open(hgt, "wb") as fh:
            fh.write(struct.pack(">4h", 10, 20, 30, -32768))
        raster = tt.load_raster(hgt, "dem")
        self.assertEqual(raster.bbox, [118.0, 30.0, 119.0, 31.0])


class TilePublishTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def test_synthetic_dem_tile_hillshade_publish_verify(self):
        dem = tt.synthetic_dem(grid=64)
        out = os.path.join(self.tmp, "synth.mbtiles")
        manifest = tt.tile_raster(
            dem, name="synth", kind="dem", out_path=out,
            package_format="mbtiles", minzoom=10, maxzoom=11,
            encoding="terrarium", license_block=LICENSE, synthetic=True,
            attribution="synthetic")
        self.assertTrue(manifest["synthetic"])
        self.assertTrue(any("SYNTHETIC" in w for w in manifest["warnings"]))
        self.assertGreater(manifest["tileCount"], 0)
        result = tt.verify_package(out, manifest)
        self.assertTrue(result["ok"])
        # 瓦片可解码且高程可读回
        _meta, tiles = tt.read_mbtiles(out)
        w, h, rgba, _ = tt.png_decode(next(iter(tiles.values())))
        self.assertEqual((w, h), (256, 256))
        elevs = [tt.decode_elev_pixel(rgba[i * 4], rgba[i * 4 + 1],
                                      rgba[i * 4 + 2], "terrarium")
                 for i in range(w * h) if rgba[i * 4 + 3]]
        self.assertTrue(elevs and max(elevs) > 500)
        # hillshade
        hs = tt.hillshade_raster(dem)
        grays = {hs.rgba[i * 4] for i in range(hs.width * hs.height)
                 if hs.rgba[i * 4 + 3]}
        self.assertGreater(len(grays), 10)
        # publish 登记清单
        dest = os.path.join(self.tmp, "published")
        pub = tt.publish_package(manifest, out, dest)
        self.assertEqual(pub["published"], "synth")
        with open(os.path.join(dest, "textures.json")) as fh:
            registry = json.load(fh)
        self.assertEqual(registry["packages"][0]["id"], "synth")
        self.assertTrue(registry["packages"][0]["enabled"])
        self.assertTrue(registry["packages"][0]["synthetic"])

    def test_publish_expired_license_refused(self):
        dem = tt.synthetic_dem(grid=16)
        out = os.path.join(self.tmp, "x.mbtiles")
        manifest = tt.tile_raster(
            dem, name="x", kind="dem", out_path=out,
            package_format="mbtiles", minzoom=10, maxzoom=10,
            encoding="terrarium",
            license_block={"source": "s", "license": "l",
                           "expires": "2000-01-01"},
            synthetic=True, attribution=None)
        with self.assertRaises(tt.TextureError) as ctx:
            tt.publish_package(manifest, out, os.path.join(self.tmp, "pub"))
        self.assertEqual(ctx.exception.code, "LICENSE_EXPIRED")

    def test_png_dir_format(self):
        dem = tt.synthetic_dem(grid=32)
        out = os.path.join(self.tmp, "tiles")
        manifest = tt.tile_raster(
            dem, name="d", kind="dem", out_path=out,
            package_format="png-dir", minzoom=11, maxzoom=11,
            encoding="terrain-rgb", license_block=LICENSE, synthetic=True,
            attribution=None)
        self.assertEqual(manifest["encoding"], "terrain-rgb")
        self.assertTrue(tt.verify_package(out, manifest)["ok"])

    def test_too_many_tiles_refused(self):
        dem = tt.synthetic_dem(grid=16)
        with self.assertRaises(tt.TextureError) as ctx:
            tt.tile_raster(dem, name="d", kind="dem",
                           out_path=os.path.join(self.tmp, "d.mbtiles"),
                           package_format="mbtiles", minzoom=0, maxzoom=18,
                           encoding="terrarium", license_block=LICENSE,
                           synthetic=True, attribution=None, max_tiles=10)
        self.assertEqual(ctx.exception.code, "TOO_MANY_TILES")


class CliTest(unittest.TestCase):
    def test_cli_license_missing_exit2(self):
        with tempfile.TemporaryDirectory() as tmp:
            asc = os.path.join(tmp, "d.asc")
            with open(asc, "w") as fh:
                fh.write("ncols 2\nnrows 2\nxllcorner 118\nyllcorner 30\n"
                         "cellsize 0.5\n1 2\n3 4\n")
            code = tt.main(["build", asc, "--name", "d", "--kind", "dem",
                            "--crs", "EPSG:4326", "--workdir", tmp])
            self.assertEqual(code, 2)

    def test_cli_gcj02_exit2(self):
        with tempfile.TemporaryDirectory() as tmp:
            asc = os.path.join(tmp, "d.asc")
            with open(asc, "w") as fh:
                fh.write("ncols 2\nnrows 2\nxllcorner 118\nyllcorner 30\n"
                         "cellsize 0.5\n1 2\n3 4\n")
            code = tt.main(["build", asc, "--name", "d", "--kind", "dem",
                            "--crs", "GCJ-02", "--source", "s",
                            "--license", "l", "--expires", "2099-01-01",
                            "--workdir", tmp])
            self.assertEqual(code, 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
