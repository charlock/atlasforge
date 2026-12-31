#!/usr/bin/env python3
"""生成 AtlasForge 第 3 期三维样例资产（可复现，零外部依赖）。

产物：
- deploy/data/models/demo-tower.glb
    自建几何塔楼 glTF 模型（台座+三段收分塔身+尖顶，顶点色），
    供 Scene model 对象（asset "gltf/demo-tower@1"）在 Cesium 中渲染。
    原点在地面中心，+Y 向上，单位米；heading 由 SDK 按 Scene 协议旋转。
- deploy/data/3dtiles/lujiazui-sample/tileset.json + building-*.b3dm
    合法 3D Tiles 1.0 样例：陆家嘴若干地标建筑体块（近似真实坐标与
    真实高度量级，WGS84），每栋一个子 tile（region 包围体 + ENU
    transform + b3dm 内嵌 glb 体块），batch table 带 name/heightMeters。
    口径明示：体块为示意几何，非测绘建筑模型；坐标为地标近似位置。

用法：python3 pipeline/make_sample_3d.py [--out-root deploy/data]
产物确定性生成（无随机、无时间戳），可重复运行比对。
"""
import argparse
import json
import math
import struct
from pathlib import Path

# 陆家嘴地标：(名称, lng, lat, 高度米, footprint 宽, 深, 颜色 RGB)
# 坐标/高度为公开常识量级的近似值，示意体块，非测绘数据。
BUILDINGS = [
    ("上海中心大厦", 121.5016, 31.2335, 632, 60, 60, (0.35, 0.55, 0.85)),
    ("环球金融中心", 121.5012, 31.2344, 492, 55, 40, (0.55, 0.45, 0.80)),
    ("金茂大厦", 121.5007, 31.2353, 421, 45, 45, (0.30, 0.65, 0.55)),
    ("东方明珠广播电视塔", 121.4998, 31.2397, 468, 35, 35, (0.85, 0.40, 0.40)),
    ("上海国际会议中心", 121.4975, 31.2385, 45, 90, 45, (0.75, 0.65, 0.45)),
    ("正大广场", 121.4985, 31.2368, 60, 80, 60, (0.80, 0.60, 0.35)),
    ("陆家嘴中心绿地塔楼(示意)", 121.5035, 31.2380, 180, 40, 40, (0.45, 0.60, 0.70)),
    ("滨江大道塔楼(示意)", 121.4955, 31.2355, 150, 38, 38, (0.60, 0.65, 0.55)),
]


class MeshBuilder:
    """位置/法线/顶点色/索引累积器，面为四边形（两三角）。"""

    def __init__(self):
        self.positions = []
        self.normals = []
        self.colors = []
        self.indices = []

    def quad(self, corners, color, shade=1.0):
        """corners: 4 个 (x,y,z)，逆时针（外法线方向）。"""
        (ax, ay, az), (bx, by, bz), (cx, cy, cz) = corners[0], corners[1], corners[2]
        ux, uy, uz = bx - ax, by - ay, bz - az
        vx, vy, vz = cx - ax, cy - ay, cz - az
        nx, ny, nz = uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx
        length = math.sqrt(nx * nx + ny * ny + nz * nz) or 1.0
        nx, ny, nz = nx / length, ny / length, nz / length
        base = len(self.positions)
        rgb = tuple(min(1.0, c * shade) for c in color)
        for corner in corners:
            self.positions.append(corner)
            self.normals.append((nx, ny, nz))
            self.colors.append(rgb)
        self.indices.extend([base, base + 1, base + 2, base, base + 2, base + 3])

    def box(self, cx, cy, cz, sx, sy, sz, color):
        """轴对齐盒：中心 (cx,cy,cz)，尺寸 (sx,sy,sz)，y 为高。"""
        x0, x1 = cx - sx / 2, cx + sx / 2
        y0, y1 = cy - sy / 2, cy + sy / 2
        z0, z1 = cz - sz / 2, cz + sz / 2
        self.quad([(x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1)], color, 1.0)   # +Z
        self.quad([(x1, y0, z0), (x0, y0, z0), (x0, y1, z0), (x1, y1, z0)], color, 0.72)  # -Z
        self.quad([(x1, y0, z1), (x1, y0, z0), (x1, y1, z0), (x1, y1, z1)], color, 0.86)  # +X
        self.quad([(x0, y0, z0), (x0, y0, z1), (x0, y1, z1), (x0, y1, z0)], color, 0.62)  # -X
        self.quad([(x0, y1, z1), (x1, y1, z1), (x1, y1, z0), (x0, y1, z0)], color, 1.08)  # +Y 顶
        self.quad([(x0, y0, z0), (x1, y0, z0), (x1, y0, z1), (x0, y0, z1)], color, 0.5)   # -Y 底

    def frustum_box(self, cy0, cy1, half0, half1, color):
        """收分塔身段：y=cy0 半宽 half0 -> y=cy1 半宽 half1（方形截面）。"""
        def ring(cy, h):
            return [(-h, cy, h), (h, cy, h), (h, cy, -h), (-h, cy, -h)]
        lo, hi = ring(cy0, half0), ring(cy1, half1)
        shades = [1.0, 0.86, 0.72, 0.62]
        for i in range(4):
            j = (i + 1) % 4
            self.quad([lo[i], lo[j], hi[j], hi[i]], color, shades[i])
        self.quad([hi[0], hi[1], hi[2], hi[3]], color, 1.08)

    def cone(self, cy0, cy1, radius, color, sides=8):
        apex = (0.0, cy1, 0.0)
        for i in range(sides):
            a0 = 2 * math.pi * i / sides
            a1 = 2 * math.pi * (i + 1) / sides
            p0 = (radius * math.cos(a0), cy0, radius * math.sin(a0))
            p1 = (radius * math.cos(a1), cy0, radius * math.sin(a1))
            # 三角面以退化四边形表达（apex 重复）
            self.quad([p0, p1, apex, apex], color, 0.8 + 0.2 * (i % 2))


def mesh_to_glb(mesh: MeshBuilder, name: str) -> bytes:
    pos = b"".join(struct.pack("<3f", *p) for p in mesh.positions)
    nrm = b"".join(struct.pack("<3f", *n) for n in mesh.normals)
    col = b"".join(struct.pack("<3f", *c) for c in mesh.colors)
    idx = b"".join(struct.pack("<I", i) for i in mesh.indices)
    chunks = [pos, nrm, col, idx]
    offsets, cursor = [], 0
    for chunk in chunks:
        offsets.append(cursor)
        cursor += len(chunk)
        cursor = (cursor + 3) & ~3
    bin_data = bytearray(cursor)
    for offset, chunk in zip(offsets, chunks):
        bin_data[offset:offset + len(chunk)] = chunk
    mins = [min(p[i] for p in mesh.positions) for i in range(3)]
    maxs = [max(p[i] for p in mesh.positions) for i in range(3)]
    gltf = {
        "asset": {"version": "2.0", "generator": "AtlasForge pipeline/make_sample_3d.py"},
        "scene": 0,
        "scenes": [{"nodes": [0], "name": name}],
        "nodes": [{"mesh": 0, "name": name}],
        "meshes": [{"name": name, "primitives": [{
            "attributes": {"POSITION": 0, "NORMAL": 1, "COLOR_0": 2},
            "indices": 3, "material": 0, "mode": 4,
        }]}],
        # unlit 材质：示意体块以顶点色平涂呈现，不依赖场景光照/环境贴图
        "extensionsUsed": ["KHR_materials_unlit"],
        "materials": [{
            "name": "atlas-sample-vertex-color",
            "pbrMetallicRoughness": {
                "baseColorFactor": [1, 1, 1, 1],
                "metallicFactor": 0.0, "roughnessFactor": 0.85,
            },
            "extensions": {"KHR_materials_unlit": {}},
            "doubleSided": False,
        }],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": len(mesh.positions),
             "type": "VEC3", "min": mins, "max": maxs},
            {"bufferView": 1, "componentType": 5126, "count": len(mesh.normals),
             "type": "VEC3"},
            {"bufferView": 2, "componentType": 5126, "count": len(mesh.colors),
             "type": "VEC3"},
            {"bufferView": 3, "componentType": 5125, "count": len(mesh.indices),
             "type": "SCALAR"},
        ],
        "bufferViews": [
            {"buffer": 0, "byteOffset": offsets[i], "byteLength": len(chunks[i])}
            for i in range(4)
        ],
        "buffers": [{"byteLength": len(bin_data)}],
    }
    json_bytes = json.dumps(gltf, separators=(",", ":")).encode()
    json_bytes += b" " * ((4 - len(json_bytes) % 4) % 4)
    bin_bytes = bytes(bin_data)
    total = 12 + 8 + len(json_bytes) + 8 + len(bin_bytes)
    return (
        struct.pack("<III", 0x46546C67, 2, total)
        + struct.pack("<II", len(json_bytes), 0x4E4F534A) + json_bytes
        + struct.pack("<II", len(bin_bytes), 0x004E4942) + bin_bytes
    )


def make_tower_glb() -> bytes:
    mesh = MeshBuilder()
    amber = (0.85, 0.55, 0.20)
    teal = (0.15, 0.55, 0.60)
    mesh.box(0, 4, 0, 44, 8, 44, (0.55, 0.55, 0.58))          # 台座
    mesh.frustum_box(8, 70, 15, 11, teal)                      # 塔身下段
    mesh.frustum_box(70, 120, 11, 7.5, amber)                  # 塔身中段
    mesh.frustum_box(120, 155, 7.5, 4.5, teal)                 # 塔身下段上
    mesh.box(0, 158, 0, 12, 6, 12, amber)                      # 观景层
    mesh.cone(161, 205, 4.0, (0.80, 0.25, 0.20))               # 尖顶
    # 朝向指示鳍片（+X 侧），使 heading 旋转肉眼可辨
    mesh.box(16, 40, 0, 10, 64, 3, (0.85, 0.25, 0.20))
    return mesh_to_glb(mesh, "demo-tower")


def enu_transform(lng_deg: float, lat_deg: float):
    """WGS84 经纬度 -> ECEF ENU 变换矩阵（列主序 4x4，3D Tiles transform）。"""
    a, f = 6378137.0, 1 / 298.257223563
    e2 = f * (2 - f)
    lng, lat = math.radians(lng_deg), math.radians(lat_deg)
    n = a / math.sqrt(1 - e2 * math.sin(lat) ** 2)
    x = n * math.cos(lat) * math.cos(lng)
    y = n * math.cos(lat) * math.sin(lng)
    z = n * (1 - e2) * math.sin(lat)
    east = (-math.sin(lng), math.cos(lng), 0.0)
    north = (-math.sin(lat) * math.cos(lng), -math.sin(lat) * math.sin(lng),
             math.cos(lat))
    up = (math.cos(lat) * math.cos(lng), math.cos(lat) * math.sin(lng),
          math.sin(lat))
    # glTF +Y 向上、+Z 向观察者：映射 ENU 的 up->Y、north->-Z、east->X
    # 列主序：X 轴=east，Y 轴=up，Z 轴=-north，平移=ECEF 位置
    return [
        east[0], east[1], east[2], 0.0,
        up[0], up[1], up[2], 0.0,
        -north[0], -north[1], -north[2], 0.0,
        x, y, z, 1.0,
    ]


def make_b3dm(glb: bytes, properties: dict) -> bytes:
    feature_table = json.dumps({"BATCH_LENGTH": 1}, separators=(",", ":")).encode()
    batch_table = json.dumps(
        {k: [v] for k, v in properties.items()},
        separators=(",", ":"), ensure_ascii=False).encode()
    # 各段按 8 字节对齐（3D Tiles 规范要求）
    def pad(data: bytes, byte: bytes) -> bytes:
        return data + byte * ((8 - len(data) % 8) % 8)
    feature_table = pad(feature_table, b" ")
    batch_table = pad(batch_table, b" ")
    glb = pad(glb, b"\x00")
    total = 28 + len(feature_table) + len(batch_table) + len(glb)
    header = struct.pack(
        "<4sIIIIII", b"b3dm", 1, total,
        len(feature_table), 0, len(batch_table), 0)
    return header + feature_table + batch_table + glb


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out-root", default=None,
                        help="输出根目录（缺省 <repo>/deploy/data）")
    args = parser.parse_args()
    repo = Path(__file__).resolve().parent.parent
    out_root = Path(args.out_root) if args.out_root else repo / "deploy" / "data"

    models_dir = out_root / "models"
    models_dir.mkdir(parents=True, exist_ok=True)
    tower = make_tower_glb()
    (models_dir / "demo-tower.glb").write_bytes(tower)
    print(f"models/demo-tower.glb {len(tower)} bytes")

    tiles_dir = out_root / "3dtiles" / "lujiazui-sample"
    tiles_dir.mkdir(parents=True, exist_ok=True)
    children = []
    lngs = [b[1] for b in BUILDINGS]
    lats = [b[2] for b in BUILDINGS]
    max_height = max(b[3] for b in BUILDINGS)
    for i, (name, lng, lat, height, width, depth, color) in enumerate(BUILDINGS):
        mesh = MeshBuilder()
        # 体块：主体 + 收分顶部，地面起高 height 米
        mesh.box(0, height * 0.42, 0, width, height * 0.84, depth, color)
        mesh.frustum_box(height * 0.84, height, min(width, depth) / 2 * 0.92,
                         min(width, depth) / 2 * 0.45, color)
        glb = mesh_to_glb(mesh, f"building-{i}")
        b3dm = make_b3dm(glb, {"name": name, "heightMeters": height})
        file_name = f"building-{i}.b3dm"
        (tiles_dir / file_name).write_bytes(b3dm)
        d_lng = (width / 2 + 15) / (111320 * math.cos(math.radians(lat)))
        d_lat = (depth / 2 + 15) / 110540
        children.append({
            "boundingVolume": {"region": [
                math.radians(lng - d_lng), math.radians(lat - d_lat),
                math.radians(lng + d_lng), math.radians(lat + d_lat),
                0, height,
            ]},
            "geometricError": 0,
            "transform": enu_transform(lng, lat),
            "content": {"uri": file_name},
        })
        print(f"3dtiles/lujiazui-sample/{file_name} {len(b3dm)} bytes ({name})")

    margin = 0.004
    tileset = {
        "asset": {
            "version": "1.0",
            "generator": "AtlasForge pipeline/make_sample_3d.py",
            "extras": {
                "note": "Lujiazui landmark massing sample: approximate "
                        "WGS84 positions and real-world height scale, "
                        "indicative geometry, not survey data.",
            },
        },
        "geometricError": 800,
        "root": {
            "boundingVolume": {"region": [
                math.radians(min(lngs) - margin),
                math.radians(min(lats) - margin),
                math.radians(max(lngs) + margin),
                math.radians(max(lats) + margin),
                0, max_height,
            ]},
            "geometricError": 800,
            "refine": "REPLACE",
            "children": children,
        },
    }
    tileset_bytes = json.dumps(tileset, indent=2, ensure_ascii=False).encode()
    (tiles_dir / "tileset.json").write_bytes(tileset_bytes)
    print(f"3dtiles/lujiazui-sample/tileset.json {len(tileset_bytes)} bytes")


if __name__ == "__main__":
    main()
