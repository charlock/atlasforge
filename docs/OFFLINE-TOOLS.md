# 离线工具（工具1 离线地图 + 工具2 纹理贴图）整合说明

两工具已整合进 API / demo / 编辑器并部署。细节分册：
`docs/OFFLINE-MAP-TOOL.md`（选区域→下载 OSM→Planetiler 切 PMTiles→打包发布）、
`docs/TEXTURE-TOOL.md`（影像/DEM/hillshade 切 png-dir/MBTiles 包、授权登记、SDK）。
本文件记录整合口径：scope 映射、供给路径、容器能力边界、样例包与授权合规。

## Scope 决策（不新增 scope）

为使常驻 owner-editor key（签发时固定 16 scope）直接可用，两工具**不新增
scope**，映射到既有 scope：

| 工具 | 读 | 写 |
|---|---|---|
| 工具1 离线地图 | `basemap:read`（estimate/packages/jobs 查询/日志） | `asset:write`（建任务/取消） |
| 工具2 纹理 | `asset:read`（包清单/详情/任务查询） | `asset:write`（导入任务/启停开关） |

代价明示：持有 `asset:write` 的 key 都能建离线/纹理任务（任务有配额/磁盘
护栏与租户隔离，见分册）。未来如需细粒度控制，再拆 `offline:*` / `texture:*`
scope 并重签 key；拆分前不发新 scope，避免主人 key 失效。

## API 路由（已挂 app.mjs ROUTES，默认拒绝不变）

- 工具1：`POST /api/v1/offline/estimate`、`POST|GET /api/v1/offline/jobs`、
  `GET /api/v1/offline/jobs/:id`、`GET …/:id/log`、`POST …/:id/cancel`、
  `GET /api/v1/offline/packages`。
- 工具2：`GET /api/v1/textures`、`GET|PATCH /api/v1/textures/:id`、
  `POST|GET /api/v1/textures/jobs`、`GET /api/v1/textures/jobs/:id`。
  纹理导入任务由 API 真 spawn `texture_tool.py` 串行执行（进度只报 stage，
  percent 未知为 null；失败记录 CLI 错误 JSON 与退出码）。`input` 须为服务器
  上 textures/work/deploy 目录或 `/tmp` 下的路径，目录外 422 明示。
  纹理启停开关按租户落库 PostGIS（`texture_package_states`，迁移 004，
  响应 `stateNote` 明示），重启后恢复且不影响其他租户。

## 配置与供给

- `config.textureDir`（env `TEXTURE_DIR`，Compose `/app/deploy-data/textures`）、
  `config.offline`（env `OFFLINE_*`：CLI 路径/工作目录/deploy 目录/Java/
  Planetiler jar/配额/任务存储），见 `services/api/src/config.mjs`。
- 纹理瓦片供给：png-dir 包由网关 nginx 同源静态供给
  `/textures/<包id>/{z}/{x}/{y}.png`（`deploy/nginx/demo.conf`，1 天缓存）；
  稀疏包缺片/MapLibre 地形邻片请求回退瓦片而非 404：包 id 以 `dem` 结尾
  回 terrarium 高程 0 瓦片（透明片会解码成 -32768m 深坑），影像/
  hillshade 回全透明瓦片；登记/清单 JSON 缺失仍 404。
  API 清单对 png-dir 包给同源 `/textures/` 模板，MBTiles 包给 Martin
  模板 `<MARTIN_PUBLIC_URL>/<file-stem>/{z}/{x}/{y}`（textures 为 Martin
  mbtiles 路径，监督进程热加载，见 docs/MARTIN-TERRAIN.md）。demo 地形/hillshade/影像开关与编辑器
  「离线工具」区均走真实 API/同源瓦片，失败明示。
- 离线底图供给：PMTiles 放 `deploy/data/pmtiles/`、MBTiles 放
  `deploy/data/mbtiles/`，Martin 只读供给
  `/martin/<包id>/{z}/{x}/{y}`，登记 `deploy/data/basemap-packages.json`；
  发布（临时名+原子 rename）后监督进程原地 reload Martin，无需重启
  容器（CLI note 明示，见 docs/MARTIN-TERRAIN.md）。

## 容器能力边界（真实失败，不假成功）

API 镜像（`services/api/Dockerfile`，构建上下文为仓根）已补 `python3` 并
打包 `pipeline/offline_map.py`、`texture_tool.py` 及依赖模块（均标准库）；
**不含 JDK/Planetiler**（体积与用途决定）：

- 容器内可用：offline estimate / fetch / package / verify、纹理切包
  （输入文件须先放到容器可见路径）。
- 容器内真实失败：offline build 步缺 Java/Planetiler → 任务 `failed`、
  `MISSING_TOOL` 带安装指引；publish 步写 `deploy-data`（只读挂载）会失败
  明示。真切包与发布在构建机跑 CLI（Planetiler v0.12 需 **Java 25+**，
  旧版 21+；`pipeline/build-basemap.sh` 口径已同步），产物同步到 VPS
  数据目录后由监督进程热加载（原子 rename，无需重启容器）。
- 任务工作目录在容器 `/tmp`（`OFFLINE_WORK_DIR`/`TEXTURE_WORK_DIR`）；
  任务记录落 PostGIS `offline_jobs`（迁移 004，含日志/进度/结果），
  重启后历史可见，queued/running 标 `interrupted` 明示未恢复执行。
  无数据库的 dev-memory 模式只存进程内存，响应明示不持久；
  `OFFLINE_JOB_STORE_PATH` 文件镜像保留为旧路径兼容。

## 已发布样例（真实数据，入仓）

| 包 | 内容 | 来源/授权 |
|---|---|---|
| `lujiazui-2027.01.01.pmtiles`（1.98 MB，29 瓦片 z0–14） | Planetiler v0.12.0 / Java 25 真切陆家嘴 bbox，`cutPerformed=true`，manifest 在 `deploy/data/pmtiles/lujiazui-2027.01.01.manifest.json` | Geofabrik 上海抽取（26,408,748 B，sha256 `8c83682a…`，.md5 侧车校验通过）；© OpenStreetMap contributors，ODbL-1.0，署名不可省 |
| `lujiazui-sample.pmtiles`（1.55 MB） | 旧样例包，保留回滚，登记 `sample:true` | OpenFreeMap planet 切片，© OSM contributors（ODbL） |
| `huangshan-dem`（png-dir，7 片 z10–13，terrarium） | 黄山真实 DEM（285–1818 m） | AWS Terrain Tiles（Mapzen）开放数据，复合源含 SRTM（NASA/USGS），须署名 `Terrain: AWS Terrain Tiles / SRTM`，登记 `deploy/data/textures/textures.json` |
| `huangshan-dem-hillshade`（png-dir，7 片） | 上述 DEM 派生 hillshade | 同上 |

底图 style（`deploy/data/basemap/style.json`）已指向真切包
`lujiazui-2027.01.01`；两包体积合理（约 2 MB / 1.5 MB）故入仓，
大区域包不入仓、部署时同步到 VPS 数据目录并在登记清单明示。

## 授权与合规边界

- OSM 数据 ODbL：界面/交付须署名 `© OpenStreetMap contributors`；
  衍生数据库对外分发触发 share-alike，对外公开前另行法务确认（D1）。
  Geofabrik 抽取同 ODbL。Planetiler/OpenMapTiles schema 归属见 LICENSES。
- 影像/DEM（D2）：无授权登记不进包——`source/license/expires` 必填、
  过期拒绝，随 manifest 与登记清单走；署名进瓦片源 attribution。
  合成样例 `synthetic:true` 贯穿 manifest/清单/API，不冒充真实数据。
- 坐标系（D1）：只认 WGS84（EPSG:4326）；GCJ-02/BD-09 声明直接拒绝，
  偏移数据须构建期变换回 WGS84，不在供给层逐瓦片偏移。投影坐标系先
  `gdalwarp -t_srs EPSG:4326`。大陆合规/测绘资质与地图数据授权另行处理，
  与引擎开源无关。
- 运行时零境外请求：瓦片/style/glyph/纹理全部同源供给；下载 OSM/DEM
  只发生在构建期 CLI。

## 未验证 / 后续

- 全国/省级大包切包耗时与内存、辅助源在主人网络直连下载（JVM 代理限制
  见 OFFLINE-MAP-TOOL §3）；Martin 对新发布包的热加载（现靠重启）。
- MBTiles 瓦片供给端点、栅格 PMTiles、Cesium quantized-mesh 真地形
  （DEM 瓦片 Cesium 不原生消费，明示降级椭球）。
- 纹理开关持久化、任务 DB 化、scope 细粒度拆分（需重签 key）。
- 大区域/高 zoom 纹理切包性能（纯 python，超 `--max-tiles` 明示拒绝）。
