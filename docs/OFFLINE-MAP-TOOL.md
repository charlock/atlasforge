# 工具1 · 离线地图获取工具（Offline Map Tool）

把「选区域 → 下载 OSM 数据 → Planetiler 切 PMTiles → 打离线包 →
发布到 `deploy/data`」做成一条可重复、可核查的流水线：CLI
`pipeline/offline_map.py`（构建期，标准库）+ API 任务模块
`services/api/src/offline.mjs`（spawn CLI 子进程，进度只来自 CLI 输出）。

真实性口径（与全仓一致）：不造假数据/假进度；估算是区间并明示假设；
缺 Java/Planetiler 时真实失败并给出安装指引；样例包兜底必须显式开启，
且在 manifest / 任务结果 / 发布条目里都盖 `cutPerformed=false` /
`sample=true` 戳，绝不冒充真实切包。

## 1. CLI 用法

```bash
# 估算：bbox+zoom → 网格瓦片数（精确）+ 体积区间（假设明示，未标定）
python3 pipeline/offline_map.py estimate \
  --bbox 121.47,31.22,121.53,31.26 --minzoom 0 --maxzoom 14

# 下载：Geofabrik 抽取（断点续传 Range、重试退避、sha256 登记；
# 无 --sha256 时自动用 Geofabrik 的 .md5 侧车校验）
python3 pipeline/offline_map.py fetch --area shanghai \
  --out pipeline/.work/shanghai.osm.pbf
python3 pipeline/offline_map.py fetch --geofabrik asia/china/jiangsu --out jiangsu.osm.pbf
python3 pipeline/offline_map.py fetch --url https://…/x.osm.pbf --out x.osm.pbf --sha256 <hex>

# 切包：Planetiler 真实调用（需 JDK + planetiler.jar，见 §3）
python3 pipeline/offline_map.py build --pbf pipeline/.work/shanghai.osm.pbf \
  --out pipeline/.work/lujiazui-2027.01.01.pmtiles \
  --bbox 121.47,31.22,121.53,31.26 --minzoom 0 --maxzoom 14 \
  --download-sources            # 或预下载辅助源后传 --*-path（见 §3）
# 无 Java 时只走打包路径（显式兜底，不是真切）：
python3 pipeline/offline_map.py build --out /tmp/x.pmtiles \
  --sample-fallback deploy/data/pmtiles/lujiazui-sample.pmtiles

# 打包：PMTiles + style/glyphs/sprites 清单 → 离线包目录 + manifest.json
# （每文件 sha256/字节、覆盖 bbox/zoom、来源/授权/署名/生成时间、验证结果）
python3 pipeline/offline_map.py package \
  --pmtiles pipeline/.work/lujiazui-2027.01.01.pmtiles \
  --name lujiazui --version 2027.01.01 --out-dir pipeline/.work/packages \
  --style deploy/data/basemap/style.json \
  --glyphs-dir deploy/data/basemap/glyphs \
  --sprites-dir deploy/data/basemap/sprites \
  --provenance-json pipeline/.work/lujiazui-2027.01.01.pmtiles.build.json

# 校验：PMTiles 头/目录/瓦片抽查（复用 verify_pmtiles）+ manifest 对账
python3 pipeline/offline_map.py verify \
  pipeline/.work/packages/lujiazui-2027.01.01/lujiazui-2027.01.01.pmtiles \
  --manifest pipeline/.work/packages/lujiazui-2027.01.01/manifest.json

# 发布：拷贝到 deploy/data/pmtiles 并更新 basemap-packages.json
# （条目字段对齐 basemap.mjs normalize()；同 id 替换、旧包保留回滚；
#   --with-assets 才覆盖共享的 basemap/ 资产，默认不动）
python3 pipeline/offline_map.py publish \
  --package-dir pipeline/.work/packages/lujiazui-2027.01.01
```

每条命令 stdout 末行是 `RESULT {json}`，过程中有
`PROGRESS stage=<stage> [percent=…] [bytes=…] [total=…]` 行——这是 API
模块解析进度的协议；percent 只在真实可知时出现（下载字节数 /
Planetiler 自报百分比），未知就是未知，不合成假百分比。
退出码：0 成功、1 失败、2 参数/校验、3 缺外部工具。

产物侧车：`fetch` 写 `<pbf>.source.json`（来源 URL、sha256、md5 校验、
授权 ODbL、署名、下载时间、续传字节数）；`build` 写
`<pmtiles>.build.json`（`cutPerformed`、Java/Planetiler jar sha256、
PBF sha256、请求 bbox/zoom、耗时）。`package --provenance-json` 把它们
原样嵌进包 manifest 的 `provenance`。

## 2. API 任务模块（已接线）

`services/api/src/offline.mjs` 导出 `offlineRoutes`（静态路由表）、
`createOfflineModule(deps)`（可注入 runner/jobStore/settings 供测试）、
`OFFLINE_SCOPES`、`MemoryJobStore` / `FileJobStore`。

| 方法与路径 | scope | 说明 |
|---|---|---|
| `POST /api/v1/offline/estimate` | `basemap:read` | `{bbox,minZoom,maxZoom}` → CLI 估算 + 是否在配额内 |
| `POST /api/v1/offline/jobs` | `asset:write` | 创建任务（见下），201 |
| `GET /api/v1/offline/jobs` | `basemap:read` | 本租户任务列表 |
| `GET /api/v1/offline/jobs/:id` | `basemap:read` | 任务详情（跨租户 404） |
| `GET /api/v1/offline/jobs/:id/log?after=N` | `basemap:read` | 日志增量 + 进度 |
| `POST /api/v1/offline/jobs/:id/cancel` | `asset:write` | 取消 queued/running |
| `GET /api/v1/offline/packages` | `basemap:read` | 离线包清单（复用 `listBasemapPackages`） |

创建任务体：

```json
{ "name": "lujiazui", "version": "2027.01.01",
  "bbox": [121.47, 31.22, 121.53, 31.26], "minZoom": 0, "maxZoom": 14,
  "source": { "kind": "geofabrik", "area": "shanghai" },
  "publish": false, "includeGlyphs": true, "downloadSources": false }
```

`source.kind`：`geofabrik`（area）/ `url`（https PBF，私网/回环默认拒）/
`pbf`（服务器本地路径）/ `sample`（必须同时 `allowSampleFallback:true`，
不切包、结果盖戳）。

任务模型：`{id, type:"offline-map", status: queued|running|succeeded|
failed|cancelled, progress:{stage,percent|null,updatedAt}, log[],
logDropped, params, estimate, diskCheck, result, error, tenantSlug,
createdAt, startedAt, finishedAt}`。单进程串行队列（切包吃内存，不并行）；
每步 spawn `python3 pipeline/offline_map.py <step>`，`PROGRESS` 行更新
进度、`RESULT` 行记步结果；任一步非零退出 → `failed` 且 `error`
带 `{code, stage, exitCode, message}`（CLI 原文，如缺 Java 的指引）。
日志上限 1000 行，超出计 `logDropped` 明示。

护栏（创建时，超限 422 不建任务）：估算 high 区间 >
`maxEstimatedBytes`（默认 2 GiB）→ `OFFLINE_QUOTA_EXCEEDED`；
工作目录文件系统可用空间 < high×3（PBF+PMTiles+打包副本的假设，
写在 details 里）→ `OFFLINE_DISK_QUOTA_EXCEEDED`。

持久化：默认内存；设 `OFFLINE_JOB_STORE_PATH` 用 `FileJobStore`
（JSON 原子写；重启时 queued/running 标记 `failed/INTERRUPTED_BY_RESTART`，
不留假活任务）。DB 化只需实现同接口 `create/get/list/update`，
建议 DDL（**未应用**，迁移归协调者）：

```sql
CREATE TABLE offline_jobs (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, type text NOT NULL DEFAULT 'offline-map',
  status text NOT NULL, params jsonb NOT NULL, estimate jsonb, progress jsonb,
  log jsonb NOT NULL DEFAULT '[]', result jsonb, error jsonb,
  created_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz, finished_at timestamptz);
```

### 接线状态（已整合，见 docs/OFFLINE-TOOLS.md）

1. scope 不新增：读映射 `basemap:read`、写映射 `asset:write`，常驻
   owner-editor key（16 scope）直接可用；未来细拆 `offline:*` 需重签。
2. `app.mjs` 已 spread `offlineRoutes`；`config.offline` 透传
   （env `OFFLINE_*` 仍可覆盖）。
3. API 镜像已补 python3 + 本 CLI（estimate/fetch/package/verify 容器内
   可用）；无 JDK/Planetiler，build 步真实失败 `MISSING_TOOL`，真切包
   在构建机跑。`deploy-data` 只读挂载，publish 写步容器内失败明示。
4. 编辑器「离线工具」区：包清单、estimate 表单、任务列表/日志。

## 3. Planetiler / Java 现实（2027-01-01 实测）

- Planetiler **v0.12.0 要求 Java 25+**（21 直接报错退出）；旧版 21+。
  `pipeline/build-basemap.sh` 与 README 里「JDK 21+」口径对新版已过时，
  已同步修正。pin 版本：`--planetiler-version <tag>` 或
  `PLANETILER_JAR` 预置 jar。
- 辅助数据源（water polygons / lake centerlines / Natural Earth）
  `--download-sources` 时由 JVM 下载；**JVM 不走 `http(s)_proxy` 环境
  变量**，本工具已把 env 代理翻译成 `-Dhttps.proxyHost/Port`（只传
  host/port，代理凭据不进 argv/日志）。代理若要求认证或为 socks，
  JVM 仍会失败——此时预下载辅助源并传本地路径：
  `water_polygons.parquet`（793 MB）、`lake_centerline.parquet`
  （68 MB，planetiler.onthegomap.com）、Natural Earth **shapefiles**
  （`natural_earth_vector.zip`，或 22 个单表 zip 放一目录共 39 MB；
  注意 `.gpkg.zip` 不被接受，实测报错），对应 `--water-polygons-path`
  等三个参数（API 侧 `settings.waterPolygonsPath` 等）。构建机备好后
  可断网复用。JVM 还会把 zstd 原生库解到 `java.io.tmpdir`，本工具已
  指向 work-dir，小 tmpfs 的 `/tmp` 不再卡切包。
- 内存：`--java-mem` 默认 4g（城市包量级）；小 bbox 实测 512m 可跑
  （见 §4）。大包按 README 容量量级上调。
- 坐标系 WGS84 单包（D1）；GCJ-02 另切一套，不在供给层偏移。
- 署名不可省：manifest / 发布条目 / 包清单都带
  `© OpenStreetMap contributors` 与 ODbL 说明。

## 4. 真实跑通记录（2027-01-01，本机）

- `estimate` 陆家嘴 bbox z0–14：网格 29 瓦片，区间
  low 252,000 / typical 1,137,000 / high 3,975,000 字节（未标定假设）。
- `fetch --area shanghai`：Geofabrik 上海抽取 26,408,748 字节，
  sha256 `8c83682a…`，Geofabrik `.md5` 侧车校验通过。
- `build` 真切成功：Temurin JRE 25.0.5.1 + Planetiler v0.12.0 jar +
  预下载辅助源，上海 PBF 裁陆家嘴 bbox z0–14、`-Xmx512m`，55.7 秒，
  产物 1,978,566 字节（sha256 `a9f9eead…`），29 瓦片与估算网格数
  一致，实际体积落在估算区间（252 KB–3.98 MB）内、约为 typical 的
  1.7 倍——估算假设仍未标定，仅此一个样本。切包产物不进仓。
  途中真实失败并已根治：Java 21 被 v0.12 拒绝、JVM 不走 env 代理、
  NE gpkg 包不被接受、`/tmp` tmpfs 满卡 zstd 解包。
- `package/verify/publish`：对上述真切 PMTiles 全程走通
  （verify OK 29 瓦片、manifest `cutPerformed=true`、发布条目入索引）；
  样例兜底路径另行走通且全程盖戳。单测覆盖 manifest 资产 sha256、
  发布条目对齐、损坏包拒发、同 id 替换。
- 单测：`python3 pipeline/test_offline_map.py` 11 项；
  `node --test test/offline.test.mjs`（services/api）9 项，含真实
  CLI estimate 一例。其余 API 测试未跑（本模块未接线，不影响既有面）。

未验证：全国/省级大包切包耗时与内存、Planetiler 辅助源在主人网络
直连下载、登录态全路径（整合批次以临时 key 验证，见 OFFLINE-TOOLS）、Martin 对新发布包的热加载已由容器内监督进程实现（原子 rename 后
原地 reload、无需重启容器，见 docs/MARTIN-TERRAIN.md），真实容器
实测留部署批次。
