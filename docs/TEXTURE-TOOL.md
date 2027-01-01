# 纹理贴图离线部署工具（工具2）

影像 / DEM 高度栅格离线切包：构建期把源栅格切成 Web Mercator XYZ
瓦片包（MBTiles 或 z/x/y PNG 目录）+ manifest，发布到
`deploy/data/textures/` 并登记清单，运行时同源供给 MapLibre
raster / raster-dem 与 Cesium 影像。断网可全功能打开，不直连境外
瓦片源。

实现：`pipeline/texture_tool.py`（CLI）、`services/api/src/texture.mjs`
（API 模块，已接线）、`packages/web/src/raster.ts`（SDK）。

## 硬规则（D1 / D2）

- **坐标系只认 WGS84（EPSG:4326）**。声明 GCJ-02 / BD-09 直接拒绝
  （`CRS_REJECTED_GCJ02`）并明示：偏移坐标须在构建期变换回 WGS84，
  工具不在供给层逐瓦片偏移。投影坐标系（EPSG:3857 / UTM 等）拒绝
  （`CRS_NOT_WGS84`）：本工具不做重投影，先
  `gdalwarp -t_srs EPSG:4326` 转好。文件无内嵌坐标系时须显式
  `--crs EPSG:4326` 声明（声明即担责），不猜。
- **授权登记必填，无授权不进包**。`--source`（来源）、`--license`
  （许可文本）、`--expires`（到期日 `YYYY-MM-DD`，开放数据无到期写
  `perpetual`）缺一拒绝（`LICENSE_REQUIRED`），已过期拒绝
  （`LICENSE_EXPIRED`）。publish 时复核，API 导入任务同样校验
  （422）。授权信息随 manifest 与登记清单走，署名 `--attribution`
  进瓦片源 attribution。
- **真实优先**：合成样例 `synthetic: true` 贯穿 manifest/清单/API，
  不冒充真实 DEM；降级（PIL 解码兜底、16bit 缩放、nodata 透明、
  hillshade 邻域替代）在 `warnings` 明示，不静默。

## 依赖与降级口径

核心为 python3 标准库：PNG 编解码、GeoTIFF 基础解析（尺寸/波段/
ModelPixelScale+ModelTiepoint/ModelTransformation/GeoKey 坐标系/
GDAL_NODATA）、MBTiles（sqlite 标准格式，TMS 行翻转）、hillshade
Horn 梯度算法，全部自研。

- PIL 若可用，仅作 JPEG/WebP/隔行 PNG 的解码兜底（manifest
  warnings 记 `decoder=PIL(...)`）；无 PIL 时非标准库 PNG 明确拒绝。
- **GDAL 缺失明示**：压缩 GeoTIFF（LZW/DEFLATE/JPEG-in-TIFF）、
  BigTIFF、旋转栅格、重投影不在能力内，逐项明确拒绝并给出预处理
  命令，不假装支持。支持无压缩 / PackBits、条带 / 分块、chunky。
- 输入格式：GeoTIFF（影像 1/3/4 波段、DEM 单波段数值）、图片 +
  世界文件（`.png/.jpg` + `.pgw/.jgw/.tfw`，旋转项非零拒绝）、
  DEM `.asc`（ESRI ASCII grid）、`.hgt`（SRTM，文件名给左下角）。
- 包格式：MBTiles（默认）或 png-dir。**栅格 PMTiles 未实现**，
  明示不冒充（矢量 PMTiles 走既有 pipeline）。
- DEM 编码选型：默认 **terrarium**（MapLibre raster-dem 原生支持，
  与 AWS Terrain Tiles 同编码便于对照；`elev=(R*256+G+B/256)-32768`），
  可选 **terrain-rgb**（Mapbox 生态，
  `elev=-10000+((R*65536+G*256+B)*0.1)`）。编码写进 manifest，
  SDK 须传一致编码，传错高度全错。
- 切片为真实重采样：源 WGS84 等距网格 → 每瓦片像元经 Mercator
  逆变换回经纬度双线性采样；范围外/nodata 为透明，全透明瓦片
  跳过并计数（`skippedTransparentTiles`），不产空包。
- 纯 python 渲染量级：黄山样例 z10–13 共 22 片计划约 12 秒；
  计划瓦片超 `--max-tiles`（默认 20000）明确拒绝，缩小范围或
  显式上调。大区域/高 zoom 正式切包建议构建机装 GDAL 后另行
  评估（未验证）。

## CLI 用法

```bash
# 只读元数据：尺寸/波段/bbox/内嵌坐标系/GDAL 可用性
python3 pipeline/texture_tool.py inspect <file>

# 校验授权+坐标系并登记到工作目录（source.json + 源文件副本）
python3 pipeline/texture_tool.py import <file> --name park-imagery \
  --kind imagery --crs EPSG:4326 \
  --source "测绘供应商 2026 航飞" --license "内部使用，禁外发" \
  --expires 2028-12-31 --attribution "© 测绘供应商" \
  --workdir texture-work

# 切瓦片（--from-import 用登记，或直接给文件+授权一站式 build）
python3 pipeline/texture_tool.py tile --from-import texture-work/park-imagery \
  --minzoom 12 --maxzoom 16 --format mbtiles
python3 pipeline/texture_tool.py build <dem.tif> --name huangshan-dem \
  --kind dem --crs EPSG:4326 --source ... --license ... --expires ... \
  --minzoom 10 --maxzoom 13 --encoding terrarium --hillshade \
  --publish deploy/data/textures

# DEM -> hillshade 包（方位角/高度角/夸张可调）
python3 pipeline/texture_tool.py hillshade <dem.asc> --name hs \
  --azimuth 315 --altitude 45 --exaggeration 1.0 <授权参数>

# 发布到 deploy/data/textures 并登记 textures.json 清单
python3 pipeline/texture_tool.py publish <pkg.mbtiles> \
  --manifest <pkg.mbtiles.manifest.json> --dest deploy/data/textures

# 校验包可读：计数/PNG 解码/sha256 与 manifest 核对
python3 pipeline/texture_tool.py verify deploy/data/textures/<name>.mbtiles \
  --manifest deploy/data/textures/<name>.manifest.json

# manifest 校验打印（授权复核）
python3 pipeline/texture_tool.py manifest <name>.manifest.json
```

错误以 JSON 输出到 stderr 并 exit 2，`error.code` 稳定
（`LICENSE_REQUIRED` / `LICENSE_EXPIRED` / `CRS_REJECTED_GCJ02` /
`CRS_NOT_WGS84` / `CRS_UNDECLARED` / `GEOREFERENCE_MISSING` /
`TIFF_COMPRESSION_UNSUPPORTED` / `TOO_MANY_TILES` 等）。

## 真实样例（已端到端跑通）

```bash
# 构建期联网下载公开 DEM：AWS Terrain Tiles terrarium 瓦片
# （开放数据，复合源含 SRTM，须署名；默认黄山 118.17,30.13 z12）
python3 pipeline/texture_tool.py sample-dem --name huangshan-dem \
  --workdir texture-work
# -> huangshan-dem.asc + huangshan-dem.provenance.json（来源/许可/bbox/高程统计）

python3 pipeline/texture_tool.py build texture-work/huangshan-dem.asc \
  --name huangshan-dem --kind dem --crs EPSG:4326 \
  --source "AWS Terrain Tiles (Mapzen) terrarium" \
  --license "Open data, attribution required; composite incl. SRTM (NASA/USGS)" \
  --expires perpetual --attribution "Terrain: AWS Terrain Tiles / SRTM" \
  --minzoom 10 --maxzoom 13 --hillshade --publish deploy/data/textures
```

2027-01-01 实测：源瓦片 `12/3392/1688`，bbox
`[118.125, 30.069, 118.213, 30.145]`，高程 285–1818 m（黄山真实
地形量级）；DEM 包 7 片 + hillshade 包 7 片（z10–13，全透明跳过
15 片），verify 三项检查（PNG 解码/sha256/计数）全过，瓦片解码
读回高程与 hillshade 灰度层级（219 级）正常。

网络不可达时 `--allow-synthetic-fallback` 降级为程序生成高程函数
栅格，`synthetic: true` 明示；`--synthetic` 直接生成合成样例。
合成样例不得作为真实地形交付。

## manifest 与登记清单

`<name>.manifest.json`（`atlasforge-texture-manifest/1`）：name /
kind（imagery|dem|hillshade）/ crs / tileScheme / format / file /
bbox / minzoom / maxzoom / tileCount / skippedTransparentTiles /
encoding（DEM）/ license{source,license,expires} / attribution /
synthetic / source 元数据 / warnings / sha256 / sizeBytes /
generatedAt。hillshade 包另带 hillshade{azimuth,altitude,
exaggeration,algorithm,derivedFrom}。

`deploy/data/textures/textures.json`
（`atlasforge-texture-registry/1`）：packages 数组，每项含 id /
enabled / manifest 文件名及 manifest 关键字段，API 清单以此为源。

## API（services/api/src/texture.mjs，已接线）

scope 不新增：读映射既有 `asset:read`、写映射 `asset:write`，常驻
owner-editor key（16 scope）直接可用（见 docs/OFFLINE-TOOLS.md）。
`TEXTURE_ROUTES` 已 spread 进 app.mjs `ROUTES`（jobs 在 `:id` 之前）。

| 方法与路径 | scope | 说明 |
|---|---|---|
| `GET /api/v1/textures?kind=&enabled=` | asset:read | 包清单（读登记清单；无清单 `source:"none"` 明示不造包） |
| `GET /api/v1/textures/:id` | asset:read | 包详情 + manifest 全文 |
| `PATCH /api/v1/textures/:id` | asset:write | `{enabled}` 开关（内存覆盖，响应 note 明示重启重置，重启重置） |
| `POST /api/v1/textures/jobs` | asset:write | 导入任务：校验授权（缺失 422 `LICENSE_REQUIRED`、过期 422）与坐标系（GCJ-02 422）后入队 |
| `GET /api/v1/textures/jobs` / `GET /api/v1/textures/jobs/:id` | asset:read | 本租户任务清单/详情，跨租户 404 |

任务形状与工具1 共用：`{id, type:"texture", status, progress, log,
params, result}`。导入任务由 API 真 spawn 本 CLI 串行执行并发布到
`config.textureDir`（仓内 `deploy/data/textures`，Compose
`/app/deploy-data/textures`）；progress 只报 stage、percent 未知为
null，失败记录 CLI 错误。`input` 须在 textures/work/deploy 或
`/tmp` 目录下，目录外 422。

瓦片供给：png-dir 包由 nginx 同源静态供给
`/textures/<id>/{z}/{x}/{y}.png`，清单给 `tileUrlTemplate`；MBTiles
包 `tileUrlTemplate:null` + `tileNote` 明示（无读瓦片端点，未验证）。

## SDK（packages/web/src/raster.ts）

结构化地图接口，不 import maplibre/cesium 本体，可单测；
AtlasMap 整合时传真实 map/viewer。

```ts
import { loadRasterLayer, loadTerrainLayer, removeRasterLayer,
         applyCesiumImagery, applyCesiumTerrain,
         texturePackageToOptions } from "@atlasforge/web";

// 影像 / hillshade 栅格
loadRasterLayer(map, { id: "park-imagery", kind: "imagery",
  tileUrlTemplate: "/textures/park-imagery/{z}/{x}/{y}.png",
  bbox, minzoom: 12, maxzoom: 16, attribution, opacity: 0.9 });

// DEM 地形：raster-dem + setTerrain，可选 hillshade 复用同一源
loadTerrainLayer(map, { id: "huangshan-dem",
  tileUrlTemplate: "/textures/huangshan-dem/{z}/{x}/{y}.png",
  encoding: "terrarium", exaggeration: 1.5, hillshade: true,
  bbox, minzoom: 10, maxzoom: 13 });

removeRasterLayer(map, "huangshan-dem"); // 地形先 setTerrain(null)

// Cesium 影像真加载；地形须 quantized-mesh terrainUrl，
// 只有 DEM 瓦片时明示降级椭球（Cesium 不原生消费 terrarium）
applyCesiumImagery(Cesium, viewer, { id, tileUrlTemplate, bbox });
await applyCesiumTerrain(Cesium, viewer, { terrainUrl: "/terrain/" });
```

重复加载同 id 先移除旧源/层不叠加；`kind:"dem"` 误用
loadRasterLayer、非法 encoding、引擎无 setTerrain 均抛错明示。
包信息转选项用 `texturePackageToOptions(pkg, tileUrlTemplate)`，
manifest 为编码/范围事实源。

## 未验证 / 后续

- 开关状态未持久化（内存覆盖，重启重置，响应明示）；任务记录内存态。
- Cesium quantized-mesh 真地形已供给（pipeline/make_terrain.py 由
  黄山 terrarium DEM 反解生成，/terrain/huangshan/ 同源供给，见
  docs/MARTIN-TERRAIN.md；真实浏览器渲染留部署批次验证）；
  demo 地形/hillshade 已真实浏览器验证（见 OFFLINE-TOOLS 整合批次）。
- 大区域/高 zoom 切包性能、GeoTIFF 分块/PackBits 真实文件、
  JPEG 影像（PIL 兜底）未以真实大文件验证；栅格 PMTiles 未实现。
- 黄山样例已以 png-dir 发布进仓 `deploy/data/textures/`（DEM +
  hillshade 各 7 片，授权登记在 textures.json）。
