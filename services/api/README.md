# @atlasforge/api — 第 2 期后端（数据服务 + 拓扑/路网/围栏轨迹/富资源）

Node 24 ESM，核心零依赖；`pg` 与 AWS S3 SDK 动态加载（真实路径用，
单测与内存冒烟不需要装）。无状态：状态在 PostGIS / RustFS。
完整契约与错误码表见仓库根 `docs/API.md`。

## 运行

```bash
# 内存模式（无 DATABASE_URL）：鉴权/配额/审计与第 1/2 期服务照常，
# 但不落盘，/health 明示 mode=dev-memory + status=degraded，绝不假报 ok。
ATLASFORGE_BOOTSTRAP_KEY=dev-admin-key node src/server.mjs

# 真实模式（Compose 里自动注入，见 deploy/）
npm install
DATABASE_URL=<redacted>
S3_ACCESS_KEY_ID=... S3_SECRET_ACCESS_KEY=... \
ATLASFORGE_BOOTSTRAP_KEY=... node src/server.mjs
```

引导管理员：`ATLASFORGE_BOOTSTRAP_KEY` 明文只从环境读、启动时哈希入库/内存，
代码里没有写死密钥。未设置时所有 `/api` 请求被拒并在日志明示。
请求体上限默认 16 MiB（`BODY_LIMIT_BYTES`），供 GeoJSON 批量导入。

## 接口（全部经 access_key 鉴权，默认拒绝未映射端点）

| 方法与路径 | scope | 说明 |
|---|---|---|
| `GET /health` / `/health/ready` / `/health/live` | 公开 | DB/RustFS 连通性；degraded 明示原因 |
| `GET /api/v1/basemap/packages`（别名 `/api/v1/basemaps`） | `basemap:read` | 底图包清单：DB → 清单文件 → pmtiles 目录 → 空+明示 |
| `POST /api/v1/assets/presign-upload` | `asset:write` | RustFS S3 预签名 PUT，租户前缀键 |
| `GET/POST /api/v1/assets/presign-download` | `asset:read` | 预签名 GET，跨租户 404 |
| `POST/GET/DELETE /api/v1/admin/access-keys[/:id]` | `admin:keys` | 签发（明文只回一次）/列表/吊销 |
| `GET /api/v1/admin/audit-logs` | `admin:audit` | 审计查询 |
| `POST/GET /api/v1/layers`、`GET/PATCH/DELETE /api/v1/layers/:id` | `layer:write/read` | 图层 CRUD，`expectedVersion` 乐观锁冲突 409 |
| `GET/POST /api/v1/layers/:id/features`、`PATCH/DELETE .../features/:featureId` | `layer:read/write` | 要素 CRUD，bbox 查询，几何/schema 校验 422 指明 index，`_version` 乐观锁 |
| `POST /api/v1/layers/:id/import`、`GET /api/v1/layers/:id/export` | `layer:write/read` | GeoJSON 导入导出 |
| `POST /api/v1/layers/:id/publish`、`GET /api/v1/layers/:id/snapshots`、`POST /api/v1/layers/:id/rollback` | `layer:write/read` | 不可变快照发布/清单/指针回滚（无更新/删除路径） |
| `GET /api/v1/snapshots/:id` | `snapshot:read` | 快照全文：content + style/schema + 预计算 aggregate |
| `POST /api/v1/aggregate` | `aggregate:run` | 后端统计聚合 grid/dbscan（PostGIS 口径，note 明示；supercluster 仅展示） |
| `GET/POST /api/v1/assets`、`GET /api/v1/assets/:id`、`POST /api/v1/assets/:id/validate`、`GET /api/v1/assets/:id/download` | `asset:read/write` | 资产清单/登记（icon/gltf）/内容校验（魔数、SVG 脚本、glTF 外部 URI）/预签名下载 |
| `POST/GET /api/v1/icon-groups`、`GET /api/v1/icon-groups/:id`、`POST /api/v1/icon-groups/:id/icons` | `asset:write/read` | 图标组真实落库 |
| `GET/PUT /api/v1/scenes/:id` | `scene:read/write` | Scene 文档存取，sceneVersion 校验 + 乐观锁 |
| `POST /api/v1/topology/:operation` | `topology:run` | contains/intersects/within/dwithin/buffer/union/intersection/difference/nearest/route/isochrone；生产 PostGIS `ST_*` 真算，dev-memory JS 近似，响应 engine/note 明示 |
| `POST/GET /api/v1/topology/road-networks`、`GET/DELETE .../:id` | `topology:run` | 路网整包版本上传（端点吸附建图、连通性统计）/清单/详情含 geojson/删除；无 pgRouting，route/isochrone 为后端 Dijkstra，静态速度估算不冒充实时导航 |
| `POST/GET /api/v1/geofences`、`GET/PATCH/DELETE .../:id`、`GET .../:id/events` | `geofence:write/read` | 围栏 CRUD + 乐观锁；滞回/最短停留状态机落表，重启不重发 |
| `POST/GET /api/v1/tracks`、`GET .../:id`、`POST /api/v1/tracks/positions`、`GET .../:id/positions`、`GET .../:id/events` | `track:write/read` | 轨迹与真实采样上报（不插值、gap 明示、跨围栏长间隔记 uncertain） |
| `GET /api/v1/events`、`GET /api/v1/events/stream?since=` | `track:read` | 事件查询；SSE 实时推 geofence:enter/exit/uncertain + track:update，心跳，since 补发 |
| `GET /api/v1/resource-categories/templates`、`POST/GET /api/v1/resource-categories`、`GET/PATCH/DELETE .../:id` | `resource:read/write` | 富资源类别：内置 hotel/scenic/restaurant/parking 模板、字段 schema、detailCard/filters |
| `POST/GET /api/v1/resources`、`GET/PATCH/DELETE .../:id` | `resource:write/read` | 资源 CRUD，schema 校验 422 指明字段，category/bbox/q/prop.* 过滤 |

鉴权语义：`Authorization: Bearer <key>`，库中只存 sha256 哈希；
无/错/过期/吊销 key → 401；scope 不足或端点未映射 → 403；
每 key 日配额（UTC 日，原子扣减）与分钟限流超限 → 429 + `Retry-After`。
跨租户一律 404。错误结构统一 `{code, message, requestId, details}`，
成功统一 `{data: ...}`。所有 `/api` 请求（含拒绝）落审计，不记明文 key 与请求体。

存储双实现同接口：`PgStore`（PostGIS，`ST_GeomFromGeoJSON/ST_AsGeoJSON`、
`ST_Intersects` bbox、`ST_ClusterDBSCAN/ST_SnapToGrid` 聚合、`ST_IsValid`
校验、第 2 期 `ST_Contains/ST_Buffer/ST_Union/ST_DWithin` 拓扑与
`ST_Covers` 围栏分类、事务内 `SET LOCAL atlasforge.tenant_id` 配合
迁移 002/003 的 RLS 兜底——ENABLE 不 FORCE，应用层租户过滤为主，
见迁移文件头）与 `MemoryStore`（dev 模式，几何校验/聚合/拓扑纯 JS
等价实现并在响应中明示近似，差异见 docs/API.md）。第 2 期方法在
`src/store-phase2.mjs`（双 store 同语义），拓扑/路网/状态机纯计算在
`src/topology.mjs`，handlers 在 `src/phase2.mjs`。路网 Dijkstra 与
围栏状态机双模式同一份代码。SSE 为进程内订阅（单实例口径），
断线靠 `?since=` 补发落库事件。

资产校验：对象存储未配置/不可用时返回 503 明示、状态不变，绝不假报通过；
校验不通过标 `rejected` 并 422，`rejected` 资产不可下载。

## 测试

```bash
node --test   # 不依赖 DB / Docker / 已装依赖
```

覆盖：第 0 期 health degraded 明示、401/403 默认拒绝、scope、底图清单、
预签名租户隔离、日配额 429、审计无明文、吊销；第 1 期图层/要素
CRUD、乐观锁冲突、几何与 schema 校验、导入导出、快照不可变+回滚、网格/
DBSCAN 聚合、跨租户 404、资产登记/魔数/glTF 外部引用校验、图标组、Scene
往返；第 2 期（`test/phase2.test.mjs`）拓扑谓词/叠加/nearest、路网建图
统计/吸附/oneway/route 无路/isochrone、围栏 CRUD 与滞回/停留/uncertain/
gap/重启不重发、SSE since 补发+实时+心跳、富资源模板/类别/schema 校验/
过滤、跨租户 404 与 scope。真实 PostGIS/RustFS 路径（迁移 002/003、RLS、
ST_* 拓扑与围栏分类）未在本机验证（无 Docker/PostgreSQL），须在
Compose 环境复验。
