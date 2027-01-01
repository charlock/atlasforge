# pipeline — 底图构建流水线（构建期联网，运行时断网）

设计依据：设计文档第 3 章（底图服务）、第 14 章（部署）、第 16 章（第 0 期验收）。
核心原则：**重活全在构建期，运行时只做静态供给**。切包机器可以联网，
部署机器断网也能全功能打开（第 0 期验收标准）。

| 脚本 | 用途 | 联网 | 依赖 |
|---|---|---|---|
| `build-basemap.sh` | OSM PBF → Planetiler → PMTiles + manifest，正式区域包 | 是（下载 jar / PBF；`--pbf` 本地文件可离线） | Java 25+ (Planetiler v0.12; older Planetiler 21+)、python3、curl |
| `make_sample_pmtiles.py` | 抓取少量真实 OSM 矢量瓦片打包成样例 PMTiles（陆家嘴 z10–14） | 是（构建期抓取） | python3 标准库 |
| `verify_pmtiles.py` | 校验 PMTiles v3：header / 目录 / 计数 / 解压抽样验 MVT | 否 | python3 标准库 |
| `make_manifest.py` | 由 PMTiles header + sha256 生成 manifest.json | 否 | python3 标准库 |
| `pmtiles_codec.py` | PMTiles v3 编解码（header / 目录 / Hilbert tile-id / MVT 解析） | 否 | python3 标准库 |
| `offline_map.py` | 工具1 离线地图获取：estimate/fetch/build/package/verify/publish 一条龙（见 `docs/OFFLINE-MAP-TOOL.md`） | fetch/build 是；其余否 | python3 标准库；build 需 JDK（Planetiler v0.12 需 Java 25+）+ planetiler.jar |
| `test_offline_map.py` | offline_map 单测（回环 HTTP 续传/重试、打包/发布/损坏拒发、缺工具明示） | 否 | python3 标准库 |
| `texture_tool.py` | 工具2 纹理贴图：影像/DEM/hillshade 切 png-dir/MBTiles 包+授权登记+发布（见 `docs/TEXTURE-TOOL.md`） | sample-dem 是；其余否 | python3 标准库（PIL 可选解码兜底） |
| `test_texture_tool.py` | texture_tool 单测（授权/坐标系拒绝、切片、hillshade、发布校验） | 否 | python3 标准库 |

## 正式切包（Planetiler）

```bash
# 城市包（Planetiler 按 area 下载 Geofabrik 抽取）
pipeline/build-basemap.sh --name shanghai --area shanghai --maxzoom 16

# 指定 PBF 地址（省级包常用）
pipeline/build-basemap.sh --name jiangsu \
  --pbf-url https://download.geofabrik.de/asia/china/jiangsu-latest.osm.pbf

# 本地 PBF + 裁剪范围（园区 / 景区包，构建机也可断网）
pipeline/build-basemap.sh --name park --pbf ./park.osm.pbf \
  --bounds 121.47,31.22,121.53,31.26 --maxzoom 16

pipeline/build-basemap.sh --name shanghai --area shanghai --dry-run  # 只看计划
```

产物落 `deploy/data/pmtiles/<name>-<version>.pmtiles` 与同名
`<name>-<version>.manifest.json`（版本 / 范围 / zoom / 坐标系 / sha256 /
署名）。脚本切完自动跑 `verify_pmtiles.py`，校验不过不算交付。

要点（与设计文档对应）：

- **坐标系 WGS84 单包（D1 已锁定）**：内部统一 EPSG:4326。GCJ-02 若被触发，
  是构建期对源数据变换后**另切一套包**（双包，成本约翻倍），
  绝不在供给层逐瓦片偏移（接缝与标注错位，第 3 章）。
- **整包重切、无增量**：Planetiler 无真增量更新，区域包更新 = 整包重切 +
  版本替换；旧包保留可回滚，切换只改版本指针（manifest / 底图清单）。
- **样式 / 字体 / 图标与瓦片同仓版本化**：`deploy/data/basemap/style.json`、
  `glyphs/`、`sprites/` 与瓦片 schema（OpenMapTiles）版本绑定发布，
  避免新样式配旧瓦片缺图层。
- **容量量级**（第 3.1 章估算，待实测校准）：单城市 z0–16 数百 MB 级；
  省级 z0–14 + 重点城市 z15–16 数 GB 级；全国数十 GB 级。
  构建机内存用 `JAVA_MEM` 调（默认 4g，大包按量级上调）。
- **版本锁定**：CI / 正式构建用 `PLANETILER_VERSION=<tag>` 锁定 jar 版本，
  或预置 `PLANETILER_JAR=/path/planetiler.jar` 跳过下载；
  升级 Planetiler 须复核许可证与 schema 变化（见 `LICENSES/README.md`）。

## 样例包（无 Java 时的真实数据通路）

```bash
python3 pipeline/make_sample_pmtiles.py   # 构建期抓取，生成样例 + manifest
python3 pipeline/verify_pmtiles.py deploy/data/pmtiles/lujiazui-sample.pmtiles
```

样例是陆家嘴周边真实 OSM 矢量瓦片（OpenFreeMap planet 瓦片集，
OpenMapTiles schema，z10–14 共 16 片，约 1.5 MB），用来在正式切包前
打通 Martin 供给 → style.json → SDK → 断网验收全链路。
**它不是生产底图**：覆盖只有陆家嘴一小块，低 zoom 瓦片也只含中心一片，
平移出范围即无瓦片（SDK 应明示无数据，不拿空白冒充）。

## 署名与许可证（不可省略）

OSM 数据遵循 ODbL：地图界面与交付文档须署名
**© OpenStreetMap contributors**（style.json 的 source attribution 与
manifest 已带）；基于 OSM 修正的衍生数据库对外分发触发 share-alike。
内网私有化先行，对外公开 / 分发触发时另行法务确认（D1）。
全组件清单见 `LICENSES/README.md`。

## 离线地图获取工具（工具1）

`offline_map.py` 把选区域→下载→切包→打包→发布串成一条命令链，
API 侧任务模块 `services/api/src/offline.mjs` spawn 它并解析
`PROGRESS`/`RESULT` 行报真实进度。用法、配额护栏、协调者接线点与
Planetiler v0.12 需 Java 25+、辅助源预下载等现实约束见
`docs/OFFLINE-MAP-TOOL.md`。样例兜底（`--sample-fallback`）必须显式
开启且全程盖 `cutPerformed=false` 戳，不冒充真实切包。
