# AtlasForge API 契约（第 2 期：拓扑 / 路网 / 围栏轨迹 / 富资源）

版本 `0.3.0-phase2`，根路径 `GET /` 返回 `phase: 2` 与全部已映射端点。
第 1 期图层/要素/快照/聚合/资产/Scene 契约不变（见下文各节）。
坐标系一律 WGS84（EPSG:4326，`[lng, lat]`），锁定决策 D1。

## 通用约定

- 鉴权：`Authorization: Bearer <access_key>`。无/错/过期/吊销 key → `401`；
  scope 不足或端点未映射 → `403`（默认拒绝）；日配额/分钟限流 → `429` + `Retry-After`。
- 成功响应统一 `{data: ...}`；要素列表/导出另带 `meta: {total, returned, truncated}`。
- 错误响应统一 `{code, message, requestId, details?}`，见文末错误码表。
- **跨租户一律 `404`**，不泄露资源是否存在（包括 body 不合法时也先答 404）。
- **乐观锁**：写操作可带 `expectedVersion`；带了就必须等于当前版本，否则
  `409` 且 `details.currentVersion` 给出当前版本。不带则无条件写入。
- 请求体上限默认 16 MiB（`BODY_LIMIT_BYTES` 可调），超限 `413 BODY_TOO_LARGE`。
  单次要素写入/导入上限 10000 条，超限 `422 TOO_MANY_FEATURES`。
- 所有 `/api` 请求（含拒绝）落审计，不记明文 key 与请求体。

## 图层 Layers

图层对象：

```json
{
  "id": "uuid", "name": "公园", "description": "",
  "geometryType": "point | line | polygon | mixed",
  "schema": {}, "style": {}, "status": "draft",
  "version": 1, "featureCount": 0, "currentSnapshotVersion": null,
  "createdAt": "ISO8601", "updatedAt": "ISO8601"
}
```

| 方法与路径 | scope | 说明 |
|---|---|---|
| `POST /api/v1/layers` | `layer:write` | `{name, description?, geometryType?, schema?, style?}` → `201` 图层。`geometryType` 默认 `mixed` |
| `GET /api/v1/layers` | `layer:read` | 本租户图层清单 |
| `GET /api/v1/layers/:id` | `layer:read` | 单个图层 |
| `PATCH /api/v1/layers/:id` | `layer:write` | `{name?, description?, schema?, style?, expectedVersion?}`；冲突 `409 LAYER_VERSION_CONFLICT`。`geometryType` 不可改（`422 GEOMETRY_TYPE_IMMUTABLE`） |
| `DELETE /api/v1/layers/:id` | `layer:write` | 删除图层及其要素/快照/历史 → `{id, deleted: true}` |

`schema` 两种写法都接受：`{fields: [{name, type?, required?}]}`，或
JSON-Schema 子集 `{required: [...], properties: {name: {type}}}`。
`type` 支持 `string/number/integer/boolean/object/array`，未知 type 不拒绝。

## 要素 Features

要素为 GeoJSON Feature；服务端生成 `id`（客户端 id 不保留），乐观锁版本
放在 `properties._version`（服务端管理，客户端传入的 `_version` 被剥除）。

| 方法与路径 | scope | 说明 |
|---|---|---|
| `GET /api/v1/layers/:id/features?bbox=minLng,minLat,maxLng,maxLat&limit&offset` | `layer:read` | `{data: FeatureCollection, meta: {total, returned, truncated}}`。`limit` 默认 1000、上限 10000；`bbox` 为相交查询（生产 PostGIS `ST_Intersects` 精确判定；dev-memory 为几何 bbox 相交近似，结果是超集） |
| `POST /api/v1/layers/:id/features` | `layer:write` | body 三种形态：`{features: [Feature...]}`、FeatureCollection、单个 Feature → `201 {data: {created: [id...], features: FeatureCollection}}` |
| `PATCH /api/v1/layers/:id/features/:featureId` | `layer:write` | `{geometry?, properties?, expectedVersion?}`；`properties` 浅合并，合并后按 schema 校验；冲突 `409 FEATURE_VERSION_CONFLICT` → 更新后 Feature |
| `DELETE /api/v1/layers/:id/features/:featureId` | `layer:write` | `expectedVersion` 可放 query 或 body；冲突同上 |
| `POST /api/v1/layers/:id/import` | `layer:write` | `{geojson: FeatureCollection}`（也接受裸 FeatureCollection / `{features}`）→ 同创建要素的 `201` |
| `GET /api/v1/layers/:id/export` | `layer:read` | `{data: FeatureCollection, meta}`，全量导出 |

几何校验（写入时逐条，失败指明 `details.index`）：

- 类型须与图层 `geometryType` 匹配（`point→Point/MultiPoint`，
  `line→LineString/MultiLineString`，`polygon→Polygon/MultiPolygon`，
  `mixed` 任意）；`GeometryCollection` 不支持。
- 坐标为有限数，`lng ∈ [-180,180]`、`lat ∈ [-90,90]`；
  LineString ≥2 点，Polygon 环 ≥4 点且闭合、不得自交。
- 生产环境另经 PostGIS `ST_IsValid` 校验；无效 → `422 INVALID_GEOMETRY`。
- schema 必填/类型不符 → `422 SCHEMA_VALIDATION`，
  `details: {index, missing: [...], typeErrors: [{field, expected}]}`。
- 批量写入是整批校验、整批落库：任一条无效整批拒绝，不部分写入。

要素增删改落 `feature_history`（create/update/delete + 版本 + 几何/属性快照）。

## 快照 Snapshots（不可变）

| 方法与路径 | scope | 说明 |
|---|---|---|
| `POST /api/v1/layers/:id/publish` | `layer:write` | `{note?}` → `201 {id, layerId, version, hash, featureCount, note, createdAt}`。冻结当前草稿要素为新版本快照（`hash` 为内容 JSON 的 sha256），`layer.currentSnapshotVersion` 指向新版本；草稿继续可编辑，不影响快照 |
| `GET /api/v1/layers/:id/snapshots` | `layer:read` | 快照清单（元数据，按 version 升序） |
| `GET /api/v1/snapshots/:id` | `snapshot:read` | `{data: {...元数据, geometryType, schema, style, content: FeatureCollection, aggregate}}`；`aggregate` 为发布时预计算的 1000m 网格统计 |
| `POST /api/v1/layers/:id/rollback` | `layer:write` | `{version}` 只移动 `currentSnapshotVersion` 指针，快照本身不变 → 更新后图层；版本不存在 `404 SNAPSHOT_NOT_FOUND` |

快照**没有更新路径**：`PATCH/DELETE /api/v1/snapshots/:id` 未映射，
按默认拒绝返回 `403 ENDPOINT_NOT_MAPPED`；数据库层另有 UPDATE 触发器拒绝改写。
删除旧快照只有一个受控路径——保留回收（迁移 004）：

| 方法与路径 | scope | 说明 |
|---|---|---|
| `GET /api/v1/layers/:id/snapshot-retention` | `layer:read` | 当前策略（未配置 `configured:false` = 不回收）+ 最近审计 |
| `PUT /api/v1/layers/:id/snapshot-retention` | `layer:write` | `{policy:{keepLatest, maxAgeDays, protectRollbackTarget, protectedVersions}}`，null = 该条件关闭 |
| `POST /api/v1/layers/:id/snapshot-retention/dry-run` | `layer:read` | 回收预览：候选/保留清单带原因，不删任何快照；可带 `{policy}` 临时预览未保存策略；决策落审计 |
| `POST /api/v1/layers/:id/snapshot-retention/execute` | `layer:write` | 须 `{confirm:true}`；按策略回收并落审计，响应明示已回收版本 |
| `GET /api/v1/layers/:id/snapshot-retention/audits` | `layer:read` | 回收审计清单（dry-run 与 execute 均记录） |

保留语义：按数量（keepLatest）/天数（maxAgeDays）配置，两项都填时须**同时
超出**才回收（并集保留）；当前发布版永远保护，回滚目标（当前版上一版）与
钉住版本按策略保护。数据库 DELETE 守卫触发器拒绝绕过回收路径的直接删除
（图层/租户级联删除除外）；回收与审计在同一事务落库，不存在无审计删除。
删图层会级联删其快照（图层级操作，不是快照级删除路径），回收审计保留。

## 聚合 Aggregate

`POST /api/v1/aggregate`（`aggregate:run`，method 支持 `grid`/`dbscan`/`h3`；h3 带 `resolution` 0–15，返回每簇 `cell` 与六边形 `boundary`，应用层 h3-js 分格、口径见响应 note）：

```json
{ "layerId": "uuid", "method": "grid | dbscan | h3",
  "cellSizeMeters": 1000, "epsMeters": 500, "minPoints": 3, "resolution": 9 }
```

→ `{data: {method, layerId, totalFeatures, clusters: [{id, count, center: [lng,lat], bbox}],
noiseCount, cellSizeMeters | epsMeters+minPoints | resolution, note}}`（h3 的 clusters 另带 `cell` 与六边形 `boundary`）

- 统计口径：**后端统计**——生产 PostGIS `ST_ClusterDBSCAN`（dbscan）/
  `ST_SnapToGrid` 网格（grid），对象为要素质心、距离为 Web Mercator 米；
  网格以 Mercator 原点为锚、向下取整分桶。dev-memory 为同口径的 JS 等价实现，
  `note` 会明示当前是哪种。**前端 supercluster 仅作展示，不是统计来源。**
- DBSCAN 噪声点不进 `clusters`，计数在 `noiseCount`（与 PostGIS 返回 NULL 簇一致）。
- 簇按 `count` 降序、中心坐标升序排列，`id` 为 1 起的顺序号。
- 参数范围：`cellSizeMeters ∈ [10,100000]`（默认 1000）、
  `epsMeters ∈ [1,100000]`（默认 500）、`minPoints ∈ [1,1000]` 整数（默认 3）。

## 资产 Assets 与图标组

上传仍走第 0 期预签名：`POST /api/v1/assets/presign-upload`（`asset:write`）
拿 URL 直传 RustFS，再登记、校验：

| 方法与路径 | scope | 说明 |
|---|---|---|
| `GET /api/v1/assets?assetType=icon\|gltf&status=&group=` | `asset:read` | 本租户资产清单（含 `presigned` 未确认上传的，靠 `status` 区分）；`group` 按 `metadata.group` 过滤 |
| `POST /api/v1/assets` | `asset:write` | 登记已预签名上传的对象：`{assetType: 'icon'\|'gltf', name, objectKey, contentType?, metadata?}` → `201`，状态 `registered`（**尚未校验内容**，响应 note 明示）。`objectKey` 须在本租户前缀 `tenants/<slug>/` 下，否则 `404`。同 key 重复登记更新名称/元数据并回到 `registered`（须重新校验） |
| `GET /api/v1/assets/:id` | `asset:read` | 单个资产 |
| `POST /api/v1/assets/:id/validate` | `asset:write` | 下载对象做内容校验（见下）→ `200` 资产（状态 `validated`，带 `sha256/sizeBytes/validation{format,checkedAt,warnings?}`） |
| `GET /api/v1/assets/:id/download` | `asset:read` | 预签名 GET URL；`rejected` 资产 `403 ASSET_REJECTED` 不可下载 |
| `POST /api/v1/icon-groups` | `asset:write` | `{name}` 建组（同名返回已有组，`200`；新建 `201`） |
| `GET /api/v1/icon-groups` / `GET /api/v1/icon-groups/:id` | `asset:read` | 组清单/单个，含 `iconAssetIds` 与 `icons`（资产对象） |
| `POST /api/v1/icon-groups/:id/icons` | `asset:write` | `{assetId}` 把 icon 资产加入组（重复加入幂等）；非 icon `422 ASSET_NOT_ICON` |

资产对象：`{id, assetType, name, objectKey, bucket, contentType, sizeBytes,
sha256, status, metadata, createdAt, updatedAt}`，
`status ∈ presigned | uploaded | registered | validated | rejected`。

内容校验（`validate`，对象上限 64 MiB）：

- **icon**：魔数判定 PNG / JPEG / WebP / GIF；SVG 做文本检查——须含 `<svg`，
  含 `<script>` 或外链 `href/src`（http(s)/协议相对）一律拒绝。
- **gltf**：二进制 GLB 须 `glTF` magic + version 2 + 声明长度与对象一致 +
  JSON chunk 可解析；JSON 形态须含 `asset.version`。`buffers/images` 的
  `uri` 检查：`data:` 内嵌与纯相对同级文件名允许（相对文件本身不抓取校验，
  在 `validation.warnings` 明示）；`http(s)://`、协议相对、绝对路径、
  `file:` 等外部/绝对引用一律拒绝（防 SSRF/内网回调），原因写明在响应里。
- 校验不通过 → 状态标 `rejected`（原因落 `metadata.validation`）并返回
  `422 ASSET_VALIDATION_FAILED`，`details: {reason, asset}`。
- 对象尚不存在 → `422 ASSET_OBJECT_MISSING`，状态不变（先上传再校验）；
  超 64 MiB → `422 ASSET_TOO_LARGE_FOR_VALIDATION`，状态不变；
  **对象存储不可用/未配置 → `503`，状态不变，绝不假报通过。**

图标组口径：真实落库的 `icon_groups` + `icon_group_items` 表（不是仅靠
`metadata.group`）；`metadata.group` 作为轻量分组标签同时保留，清单可按
`?group=` 过滤。两者互不自动同步，前端选一为主即可。

## Scene 存取（第 1 期桩）

| 方法与路径 | scope | 说明 |
|---|---|---|
| `GET /api/v1/scenes/:id` | `scene:read` | `{data: {id, version, document, createdAt, updatedAt}}`；不存在/跨租户 `404 SCENE_NOT_FOUND` |
| `PUT /api/v1/scenes/:id` | `scene:write` | `{document, expectedVersion?}` 或裸 Scene 文档（`expectedVersion` 与文档字段并列）；新建 `201`、更新 `200`；冲突 `409 SCENE_VERSION_CONFLICT`。`id` 限 `[A-Za-z0-9._-]{1,128}` |

服务端校验（完整协议校验在 SDK `validateScene`）：`sceneVersion` 须为
`"主.次"` 且主版本为当前/前一版（现支持 `0.x`/`1.x`，更高
`422 SCENE_VERSION_UNSUPPORTED` 明示升级）；`crs` 若声明须为 `WGS84`；
`objects` 若存在须为数组。Scene 按租户隔离，同 id 不同租户互不可见。

## 底图 / 管理（第 0 期，口径不变）

`GET /api/v1/basemap/packages`（别名 `/api/v1/basemaps`，`basemap:read`）、
`POST /api/v1/assets/presign-upload` / `GET|POST /api/v1/assets/presign-download`、
`POST|GET|DELETE /api/v1/admin/access-keys[/:id]`（`admin:keys`）、
`GET /api/v1/admin/audit-logs`（`admin:audit`）、公开 `GET /health[/ready|/live]`。


## 拓扑 Topology（第 2 期，后端唯一计算）

`POST /api/v1/topology/:operation`（`topology:run`），
`operation ∈ contains, intersects, within, dwithin, buffer, union,
intersection, difference, nearest, route, isochrone`；未知操作
`422 UNKNOWN_OPERATION`。几何参数接受 GeoJSON Geometry 或 Feature。
所有结果带 `engine` 与 `note` 明示口径：生产 `postgis`（`ST_*` 真算，
距离/缓冲走 geography 米）；dev-memory `js-approx`（本地投影近似，
叠加运算为有符号距离场 marching squares，边界精度约一个网格单元，
线/点型叠加结果返回 `null`）。**拓扑只在后端算一份，前端只渲染结果。**

| operation | 请求 | `data` |
|---|---|---|
| `contains` / `intersects` / `within` | `{a, b}` | `{operation, result: boolean, engine, note}` |
| `dwithin` | `{a, b, distanceMeters}`（≥0） | 同上，`result: boolean`，另带 `distanceMeters` |
| `buffer` | `{a, distanceMeters}`（可负=收缩） | `result: Geometry \| null`（收缩到空为 null） |
| `union` / `intersection` / `difference` | `{a, b}` | `result: Geometry \| null`（空结果 null，note 明示） |
| `nearest` | `{point, layerId?, features?, limit?}` | `result: FeatureCollection`，按 `properties._distanceMeters` 升序；`point` 接受 `[lng,lat]`/Point/Feature，`features` 接受 Feature 数组或 FeatureCollection，`limit` 默认 5、上限 100；`layerId` 不存在/跨租户 `404` |
| `route` | `{networkId, from, to}` | 见路网 |
| `isochrone` | `{networkId, from, maxMinutes}` | 见路网 |

几何无效 `422 INVALID_GEOMETRY`（`details.field` 指明 `a`/`b`/条目）。

## 路网 Road Networks / route / isochrone

部署的 PostGIS 镜像**无 pgRouting/H3 扩展**（实测仅 postgis 3.4.3），
故路网整包存后端（节点+边表），route/isochrone 用**后端 Dijkstra**
（双 store 同一份实现），响应 `engine: "backend-dijkstra"` 并在 note
明示替代口径。速度为静态估算，**不冒充实时导航**（无路况/转向限制）。

| 方法与路径 | scope | 说明 |
|---|---|---|
| `POST /api/v1/topology/road-networks` | `topology:run` | `{id?, name, source?, geojson: FeatureCollection}` → `201 {id, name, source, edgeCount, nodeCount, componentCount, isolatedEdgeCount, bbox, note, createdAt, updatedAt}`；id 重复 `409 ROAD_NETWORK_EXISTS`（整包版本化：新版用新 id 上传，旧版删除） |
| `GET /api/v1/topology/road-networks` | `topology:run` | 本租户路网清单（摘要） |
| `GET /api/v1/topology/road-networks/:id` | `topology:run` | 摘要 + `geojson`（边 FeatureCollection，含 name/oneway/lengthMeters/durationSeconds） |
| `DELETE /api/v1/topology/road-networks/:id` | `topology:run` | 删除整包（节点/边级联） |
| `POST /api/v1/topology/route` | `topology:run` | `{networkId, from, to}` → `{operation, networkId, result: Feature(LineString), distanceMeters, durationSeconds, pathNodeCount, snapDistanceMeters: {from, to}, engine, note}`；无路 `422 ROUTE_NOT_FOUND`（details 带 componentCount 与吸附距离） |
| `POST /api/v1/topology/isochrone` | `topology:run` | `{networkId, from, maxMinutes}` → `{operation, networkId, result: Feature(Polygon/MultiPolygon), reachableEdgeCount, reachableNodeCount, snapDistanceMeters, engine, note}` |

建图口径（响应 note 同步明示）：

- 输入边为 LineString（MultiLineString 拆分）；`properties` 可含
  `cost` / `durationSeconds` / `speedKmh` / `oneway` / `name`。
  边权重 = `durationSeconds`，否则 `cost`（按秒等价），否则
  `length / speedKmh`（默认 30 km/h）。`oneway: true/1/"yes"` 只保留
  绘制方向，`oneway: -1` 反向。
- 端点 10 m 内吸附合并为同一节点；线在与他线端点重合的中间顶点处
  切分。**无共享顶点的交叉不连通**（不做平面化），连通性靠
  `componentCount` / `isolatedEdgeCount`（孤立单边数）明示。
- 上限：20000 个要素 / 400000 顶点，超限 422。
- route 起终点吸附到最近节点，吸附段不计入路线几何，距离在
  `snapDistanceMeters` 明示。isochrone 为「maxMinutes 内可完整走完的
  边」50 m 缓冲并集近似（生产 PostGIS `ST_Union/ST_Buffer`，
  dev-memory JS marching squares，engine 字段区分）；部分可达的长边
  被排除，边界低估可达范围，note 明示。无可达边时返回起点 50 m 缓冲圆。

## 围栏 Geofences

围栏对象：`{id, name, geometry(Polygon/MultiPolygon),
hysteresisMeters（默认 10）, minDwellSeconds（默认 0）, enabled（默认 true）,
version, createdAt, updatedAt}`。`id` 可客户端指定
（`[A-Za-z0-9._-]{1,128}`）或服务端生成；同租户重复 `409 GEOFENCE_EXISTS`。

| 方法与路径 | scope | 说明 |
|---|---|---|
| `POST /api/v1/geofences` | `geofence:write` | → `201` 围栏 |
| `GET /api/v1/geofences` / `GET /api/v1/geofences/:id` | `geofence:read` | 清单/单个 |
| `PATCH /api/v1/geofences/:id` | `geofence:write` | `{name?, geometry?, hysteresisMeters?, minDwellSeconds?, enabled?, expectedVersion?}`；冲突 `409 GEOFENCE_VERSION_CONFLICT` |
| `DELETE /api/v1/geofences/:id` | `geofence:write` | 删围栏与状态；历史事件保留（`geofenceId` 置 null、`geofenceName` 快照保留） |
| `GET /api/v1/geofences/:id/events?limit=` | `geofence:read` | 该围栏最近 limit 条事件（默认 100、上限 1000），页内按时间升序 |

状态机口径：

- **滞回**：进入须深入围栏 ≥ `hysteresisMeters`，离开须远离边界
  ≥ `hysteresisMeters`（0 关闭）；浅入/浅出不翻转，防边界抖动。
  初始状态 unknown：首次在外静默确立，首次在内（过滞回+停留）发 enter。
- **最短停留**：状态翻转须被采样连续观察 ≥ `minDwellSeconds`
  （采样时间口径，无墙钟定时器）才在确认采样时刻发 enter/exit，
  事件带 `since`（首次观察时刻）；中途返回则取消 pending。
- 状态落 `geofence_states` 表（含 pending），**重启不重发**已确认的
  enter/exit。`enabled=false` 的围栏不参与判定（状态保留）。
  改围栏几何/参数不重置状态。

## 轨迹 Tracks / 事件 Events / SSE

轨迹对象：`{id, name, subjectId, pointCount, lastPosition: [lng,lat]|null,
lastAt, createdAt, updatedAt}`。

| 方法与路径 | scope | 说明 |
|---|---|---|
| `POST /api/v1/tracks` | `track:write` | `{id?, name?, subjectId?}` → `201`；重复 `409 TRACK_EXISTS` |
| `GET /api/v1/tracks` / `GET /api/v1/tracks/:id` | `track:read` | 清单/单个（含 pointCount/lastPosition/lastAt） |
| `POST /api/v1/tracks/positions` | `track:write` | `{trackId, positions: [{lngLat, at, accuracyMeters?, source?}], gapSeconds?（默认 120）}` → `201 {trackId, trackCreated, accepted, events, gaps, ignoredOutOfOrder?, note}`；track 不存在自动创建（`trackCreated: true`，name=trackId）；单次上限 5000 点 |
| `GET /api/v1/tracks/:id/positions?from&to&limit&gapSeconds` | `track:read` | `{data: {trackId, points, gaps, meta: {total, returned, truncated, gapSeconds, note}}}`；`limit` 默认 1000、上限 10000；带 `from` 取范围内最早 limit 点，不带取最新 limit 点，均按时间升序返回 |
| `GET /api/v1/tracks/:id/events?limit=` | `track:read` | 该轨迹最近事件，页内升序 |
| `GET /api/v1/events?trackId=&geofenceId=&limit=` | `track:read` | 按轨迹/围栏过滤的最近事件，页内升序 |
| `GET /api/v1/events/stream?since=` | `track:read` | SSE，见下 |

采样口径（真实采样、不插值）：

- 位置按采样时刻 `at`（ISO8601 或 epoch 毫秒，缺省为服务端接收时刻）
  排序后逐点判定，**不在采样点之间插值**。相邻采样间隔
  > `gapSeconds` 记入 `gaps`（`{fromAt, toAt, durationSeconds}`，
  含与上一批最后一点的间隔）。
- 间隔超阈值且跨越围栏（前后状态不同）发 **`uncertain`** 事件而非
  伪造 enter/exit 时刻：`{type: "uncertain", fromStatus, toStatus,
  gapSeconds, reason: "sampling_gap_crossing", note}`，状态更新为新侧，
  后续同侧采样不重复发。同侧长间隔不发事件（期间是否进出过不可知，
  仅 gaps 明示）。
- 乱序采样（`at` ≤ 已处理时刻）照常落库但不重跑围栏判定，计数在
  `ignoredOutOfOrder` 明示。
- 事件对象：`{id（字符串）, type: enter|exit|uncertain, trackId,
  geofenceId, geofenceName, at, position, fromStatus, toStatus,
  since?, gapSeconds?, reason?, note?, createdAt}`。

SSE（`GET /api/v1/events/stream`，`text/event-stream`）：

- 鉴权/scope/限流/审计与普通请求一致；日配额在连接时扣 1 次，
  长连接本身不再逐事件扣费。需 `Authorization: Bearer` 头
  （浏览器原生 EventSource 不能带头，前端用 fetch 流式读取）。
- 事件名：`ready`（连接确认，带 replayed 计数）、
  `geofence:enter` / `geofence:exit` / `geofence:uncertain`
  （data 为事件对象，带 `id:` 行）、`track:update`
  （`{trackId, accepted, lastPosition, lastAt, gaps}`）。
  心跳注释行 `: heartbeat` 每 15 s（`SSE_HEARTBEAT_MS` 可调）。
- `?since=<事件id>` 或 `?since=<ISO8601>` 先补发已落库的围栏事件
  （上限 1000 条）再转实时；`track:update` 仅实时、不补发。
- 实时推送为进程内订阅（单实例口径）：其他 API 副本产生的事件不
  实时推送，靠断线重连 `since` 补发兜底。

## 富资源 Resource Categories / Resources

类别对象：`{id（slug）, name, fields: [{name, label, type, required,
options?}], icon, detailCard, filters, version, resourceCount,
createdAt, updatedAt}`。`type ∈ string/number/integer/boolean/enum/
array/object`，`enum` 必须带非空 `options`。资源对象：
`{id, categoryId, name, position: [lng,lat], geometry, properties,
version, createdAt, updatedAt}`（`geometry` 缺省为 position 的 Point，
可传更丰富的几何；`position` 为 bbox 查询的规范点）。

| 方法与路径 | scope | 说明 |
|---|---|---|
| `GET /api/v1/resource-categories/templates` | `resource:read` | 内置模板 `hotel`（酒店）/`scenic`（景区）/`restaurant`（餐饮）/`parking`（停车场），含 fields/detailCard/filters；模板本身不落库，POST 到类别端点才在本租户创建 |
| `POST /api/v1/resource-categories` | `resource:write` | `{id?（slug，缺省由 name 生成）, name, fields?, icon?, detailCard?, filters?}` → `201`；同租户 id 重复 `409 RESOURCE_CATEGORY_EXISTS` |
| `GET /api/v1/resource-categories` / `GET /api/v1/resource-categories/:id` | `resource:read` | 清单/单个（含 resourceCount） |
| `PATCH /api/v1/resource-categories/:id` | `resource:write` | `{name?, fields?, icon?, detailCard?, filters?, expectedVersion?}`；改 fields 不追溯校验存量资源（响应 note 明示），新/改资源按新 schema 校验 |
| `DELETE /api/v1/resource-categories/:id` | `resource:write` | 类别下有资源时 `409 RESOURCE_CATEGORY_IN_USE`（details 带 resourceCount），先删/移资源 |
| `POST /api/v1/resources` | `resource:write` | `{id?, categoryId, name, position, geometry?, properties?}` → `201`；类别不存在/跨租户 `404 RESOURCE_CATEGORY_NOT_FOUND`；id 重复 `409 RESOURCE_EXISTS` |
| `GET /api/v1/resources?category=&bbox=&q=&prop.<field>=&limit=&offset=` | `resource:read` | `{data: [...], meta: {total, returned, truncated}}`；`limit` 默认 100、上限 1000。`q` 匹配 name 与 properties 文本；`prop.<field>=值` 按字符串比较（数字/布尔按其字符串形式，数组字段含该值即命中）；多条件 AND |
| `GET /api/v1/resources/:id` | `resource:read` | 单个 |
| `PATCH /api/v1/resources/:id` | `resource:write` | `{categoryId?, name?, position?, geometry?, properties?, expectedVersion?}`；properties 浅合并后按（新）类别 schema 校验；冲突 `409 RESOURCE_VERSION_CONFLICT` |
| `DELETE /api/v1/resources/:id` | `resource:write` | 删除 |

schema 校验失败 `422 RESOURCE_SCHEMA_VALIDATION`，
`details.fields: [{field, reason}]` 逐字段指明（必填缺失/类型不符/
enum 值不在 options）。schema 之外的额外 properties 允许保留。

## 离线工具（工具1 离线地图 / 工具2 纹理）

scope 不新增：离线读 `basemap:read`、纹理读 `asset:read`、写均
`asset:write`（常驻 16-scope key 直接可用）。端点、容器能力边界与
授权合规见 `docs/OFFLINE-TOOLS.md`；分册 `OFFLINE-MAP-TOOL.md` /
`TEXTURE-TOOL.md`。纹理 png-dir 瓦片同源供给
`/textures/<id>/{z}/{x}/{y}.png`（非 API，nginx 静态）。

| 方法与路径 | scope | 说明 |
|---|---|---|
| `POST /api/v1/offline/estimate` | basemap:read | bbox+zoom 估算（区间，假设明示） |
| `POST/GET /api/v1/offline/jobs`、`GET …/:id`、`GET …/:id/log`、`POST …/:id/cancel` | asset:write / basemap:read | 离线切包任务（容器内 build 缺 JDK 真实失败明示） |
| `GET /api/v1/offline/packages` | basemap:read | 离线包清单 |
| `GET /api/v1/textures`、`GET/PATCH /api/v1/textures/:id` | asset:read / asset:write | 纹理包清单/详情/启停（按租户落库 PostGIS，重启恢复） |
| `POST/GET /api/v1/textures/jobs`、`GET …/:id` | asset:write / asset:read | 纹理导入任务（真跑 texture_tool.py） |

任务与纹理开关持久化（迁移 004）：离线/纹理任务落 `offline_jobs`、纹理
启停按租户落 `texture_package_states`，API 重启后历史与开关自动恢复；
重启时 queued/running 的任务标记 `interrupted`（子进程已随旧进程消失，
不假装继续、不自动恢复执行）。跨租户任务/策略访问一律 404。无数据库的
dev-memory 模式在响应 `meta.persistence`/`stateNote` 明示不持久。

## 数据与隔离实现口径

- 迁移 `002_layers.sql`：`layers/features/snapshots/feature_history/scenes/
  icon_groups/icon_group_items`，`geometry(Geometry,4326)` + GiST、
  JSONB GIN、唯一约束（快照 `(layer_id, version)`、图标组 `(tenant_id, name)`、
  Scene `(tenant_id, id)`）；`assets` 加 `name` 列与 `validated` 状态。
- 迁移 `003_phase2.sql`：`road_networks/road_nodes/road_edges`、
  `geofences/geofence_states`、`tracks/track_points/events`、
  `resource_categories/resources`；文本 id 按租户复合主键
  `(tenant_id, id)` + 复合外键，几何 GiST、JSONB GIN、RLS 同 002 口径，
  幂等。事件表 `geofence_id` 无外键（删围栏保留事件历史）；
  资源→类别外键 `RESTRICT`（应用层先答 409）。
- 租户隔离以**应用层查询过滤为主**（每条查询带 `tenant_id`，跨租户 404）；
  RLS 为兜底：新表 `ENABLE ROW LEVEL SECURITY` + `tenant_isolation` 策略
  （`tenant_id = atlasforge.tenant_id` 设置），PgStore 每事务 `SET LOCAL`
  该变量。**不 `FORCE`**：Compose 中 API 以表 owner 连接，owner 默认绕过
  RLS，强制会自锁；切到非 owner 角色后策略即在数据库层生效，无需改代码。
- 快照不可变：应用无更新/删除路径 + DB UPDATE 触发器拒绝改写；
  删除仅随图层/租户级联。
- MemoryStore（无 `DATABASE_URL` 的 dev 模式）与 PgStore 同接口同语义，
  几何校验/聚合/拓扑为纯 JS 等价实现；`/health` 明示 `dev-memory` 降级，
  数据不落盘。差异：bbox 为 bbox-相交近似、质心为顶点平均、
  超 600 点的环自交检查跳过（生产由 `ST_IsValid` 兜底）、
  拓扑谓词 DE-9IM 边界细节近似、叠加/等时圈为 marching squares 近似
  （响应 engine/note 明示）。路网 Dijkstra 与围栏状态机双模式同一份代码；
  围栏分类生产走 `ST_Covers` + 边界 geography 距离，dev 为 JS 等价判定。

## 错误码表

| HTTP | code | 含义 |
|---|---|---|
| 400 | `INVALID_JSON` | 请求体不是合法 JSON |
| 401 | `MISSING_ACCESS_KEY` / `INVALID_ACCESS_KEY` / `ACCESS_KEY_DISABLED` / `ACCESS_KEY_EXPIRED` / `TENANT_DISABLED` | 鉴权失败 |
| 403 | `ENDPOINT_NOT_MAPPED` | 端点未映射（含快照更新/删除），默认拒绝 |
| 403 | `INSUFFICIENT_SCOPE` | scope 不足，`details.requiredScope` |
| 403 | `ASSET_KEY_FORBIDDEN` | 预签名上传 key 不在本租户前缀下（第 0 期口径） |
| 403 | `ASSET_REJECTED` | 校验未通过的资产不可下载 |
| 404 | `LAYER_NOT_FOUND` / `FEATURE_NOT_FOUND` / `SNAPSHOT_NOT_FOUND` / `ASSET_NOT_FOUND` / `ICON_GROUP_NOT_FOUND` / `SCENE_NOT_FOUND` / `ACCESS_KEY_NOT_FOUND` / `NOT_FOUND` | 不存在或跨租户（不区分） |
| 404 | `ROAD_NETWORK_NOT_FOUND` / `GEOFENCE_NOT_FOUND` / `TRACK_NOT_FOUND` / `RESOURCE_CATEGORY_NOT_FOUND` / `RESOURCE_NOT_FOUND` | 第 2 期资源不存在或跨租户 |
| 409 | `LAYER_VERSION_CONFLICT` / `FEATURE_VERSION_CONFLICT` / `SCENE_VERSION_CONFLICT` | 乐观锁冲突，`details.currentVersion` |
| 409 | `GEOFENCE_VERSION_CONFLICT` / `RESOURCE_CATEGORY_VERSION_CONFLICT` / `RESOURCE_VERSION_CONFLICT` | 第 2 期乐观锁冲突，`details.currentVersion` |
| 409 | `ROAD_NETWORK_EXISTS` / `GEOFENCE_EXISTS` / `TRACK_EXISTS` / `RESOURCE_CATEGORY_EXISTS` / `RESOURCE_EXISTS` | 同租户 id 重复 |
| 409 | `RESOURCE_CATEGORY_IN_USE` | 类别下仍有资源，`details.resourceCount` |
| 413 | `BODY_TOO_LARGE` | 请求体超上限 |
| 422 | `INVALID_NAME` / `INVALID_FIELD` / `INVALID_EXPECTED_VERSION` | 字段不合法 |
| 422 | `INVALID_GEOMETRY_TYPE` / `GEOMETRY_TYPE_IMMUTABLE` | 图层几何类型问题 |
| 422 | `INVALID_FEATURES` / `INVALID_FEATURE` / `TOO_MANY_FEATURES` / `EMPTY_PATCH` | 要素批量形态问题 |
| 422 | `INVALID_GEOMETRY` | 几何无效，`details.index` 指明条目 |
| 422 | `SCHEMA_VALIDATION` | schema 必填/类型不符，`details: {index?, missing, typeErrors}` |
| 422 | `INVALID_BBOX` / `INVALID_PAGINATION` | 查询参数不合法 |
| 422 | `INVALID_VERSION` | rollback 版本不合法 |
| 422 | `INVALID_LAYER_ID` / `INVALID_AGGREGATE_METHOD` / `INVALID_AGGREGATE_PARAMS` | 聚合参数不合法 |
| 422 | `INVALID_ASSET_TYPE` / `INVALID_OBJECT_KEY` / `INVALID_ASSET_ID` / `ASSET_NOT_ICON` | 资产登记/图标组参数不合法 |
| 422 | `ASSET_VALIDATION_FAILED` | 内容校验不通过（已标 `rejected`），`details: {reason, asset}` |
| 422 | `ASSET_OBJECT_MISSING` / `ASSET_TOO_LARGE_FOR_VALIDATION` / `ASSET_VALIDATION_UNSUPPORTED` | 校验无法进行（状态不变） |
| 422 | `INVALID_SCENE` / `INVALID_SCENE_ID` / `INVALID_SCENE_VERSION` / `SCENE_VERSION_UNSUPPORTED` / `INVALID_SCENE_CRS` | Scene 文档/版本问题 |
| 422 | `INVALID_SCOPES` / `UNKNOWN_SCOPE` / `INVALID_QUOTA` / `INVALID_EXPIRY` / `CONTENT_TYPE_NOT_ALLOWED` / `INVALID_SIZE` / `ASSET_TOO_LARGE` / `MISSING_OBJECT_KEY` | 第 0 期管理/预签名参数问题 |
| 429 | `RATE_LIMITED` / `QUOTA_EXCEEDED` | 分钟限流 / 日配额，带 `Retry-After` |
| 422 | `UNKNOWN_OPERATION` / `INVALID_DISTANCE` / `INVALID_POINT` / `INVALID_NEAREST_PARAMS` | 拓扑参数不合法 |
| 422 | `INVALID_GEOJSON` / `INVALID_ROAD_PROPERTIES` / `TOO_MANY_VERTICES` / `INVALID_NETWORK_ID` / `INVALID_ISOCHRONE_PARAMS` | 路网上传/参数不合法 |
| 422 | `ROUTE_NOT_FOUND` | 路网内无路（断连/oneway），details 带 componentCount 与吸附距离 |
| 422 | `INVALID_ID` / `INVALID_GEOFENCE` / `INVALID_TRACK_ID` / `INVALID_POSITIONS` / `INVALID_POSITION` / `TOO_MANY_POSITIONS` / `INVALID_GAP` / `INVALID_TIME_RANGE` / `INVALID_SINCE` | 围栏/轨迹/事件参数不合法 |
| 422 | `INVALID_CATEGORY_ID` / `INVALID_CATEGORY_FIELDS` / `INVALID_POSITION` / `INVALID_PROPERTIES` / `RESOURCE_SCHEMA_VALIDATION` | 富资源参数/schema 不合法，`details.fields` 指明字段 |
| 503 | `OBJECT_STORAGE_NOT_CONFIGURED` / `OBJECT_STORAGE_SDK_MISSING` / `OBJECT_STORAGE_UNAVAILABLE` | 对象存储不可用（校验/预签名不假报） |
