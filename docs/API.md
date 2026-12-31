# AtlasForge API 契约（第 1 期后端数据服务）

版本 `0.2.0-phase1`，根路径 `GET /` 返回 `phase: 1` 与全部已映射端点。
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

快照**没有更新/删除路径**：`PATCH/DELETE /api/v1/snapshots/:id` 未映射，
按默认拒绝返回 `403 ENDPOINT_NOT_MAPPED`；数据库层另有 UPDATE 触发器拒绝改写。
删图层会级联删其快照（图层级操作，不是快照级删除路径）。

## 聚合 Aggregate

`POST /api/v1/aggregate`（`aggregate:run`）：

```json
{ "layerId": "uuid", "method": "grid | dbscan",
  "cellSizeMeters": 1000, "epsMeters": 500, "minPoints": 3 }
```

→ `{data: {method, layerId, totalFeatures, clusters: [{id, count, center: [lng,lat], bbox}],
noiseCount, cellSizeMeters | epsMeters+minPoints, note}}`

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

第 2 期桩（鉴权+scope 后 `501 NOT_IMPLEMENTED`，`details.phase=2`）：
`POST /api/v1/topology/:operation`、`GET|POST /api/v1/geofences`、
`POST /api/v1/tracks/positions`。

## 数据与隔离实现口径

- 迁移 `002_layers.sql`：`layers/features/snapshots/feature_history/scenes/
  icon_groups/icon_group_items`，`geometry(Geometry,4326)` + GiST、
  JSONB GIN、唯一约束（快照 `(layer_id, version)`、图标组 `(tenant_id, name)`、
  Scene `(tenant_id, id)`）；`assets` 加 `name` 列与 `validated` 状态。
- 租户隔离以**应用层查询过滤为主**（每条查询带 `tenant_id`，跨租户 404）；
  RLS 为兜底：新表 `ENABLE ROW LEVEL SECURITY` + `tenant_isolation` 策略
  （`tenant_id = atlasforge.tenant_id` 设置），PgStore 每事务 `SET LOCAL`
  该变量。**不 `FORCE`**：Compose 中 API 以表 owner 连接，owner 默认绕过
  RLS，强制会自锁；切到非 owner 角色后策略即在数据库层生效，无需改代码。
- 快照不可变：应用无更新/删除路径 + DB UPDATE 触发器拒绝改写；
  删除仅随图层/租户级联。
- MemoryStore（无 `DATABASE_URL` 的 dev 模式）与 PgStore 同接口同语义，
  几何校验/聚合为纯 JS 等价实现；`/health` 明示 `dev-memory` 降级，
  数据不落盘。差异：bbox 为 bbox-相交近似、质心为顶点平均、
  超 600 点的环自交检查跳过（生产由 `ST_IsValid` 兜底）。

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
| 409 | `LAYER_VERSION_CONFLICT` / `FEATURE_VERSION_CONFLICT` / `SCENE_VERSION_CONFLICT` | 乐观锁冲突，`details.currentVersion` |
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
| 501 | `NOT_IMPLEMENTED` | 第 2 期桩，`details: {phase, feature}` |
| 503 | `OBJECT_STORAGE_NOT_CONFIGURED` / `OBJECT_STORAGE_SDK_MISSING` / `OBJECT_STORAGE_UNAVAILABLE` | 对象存储不可用（校验/预签名不假报） |
