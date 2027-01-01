# AtlasForge 第 0 期部署（单机 Compose）

锁定口径：D1 内网先行、WGS84 单包；D4 单机 Compose、服务无状态。
组件：PostGIS（唯一数据底座）+ RustFS（S3 对象存储）+ Martin（PMTiles/MBTiles 瓦片供给，监督进程热加载）
+ AtlasForge API（access_key 鉴权 / 底图包清单 / 资产预签名）+ 可选静态 demo。

## 一键起

前置：Docker Engine + Compose v2。首次启动需要拉镜像（或按下方「断网交付」预导入）。

```bash
cd deploy
cp .env.example .env
# 编辑 .env：把所有 change-me 换成部署机上生成的真实密钥
#   openssl rand -hex 32
docker compose up -d --build
docker compose ps
curl http://localhost:3000/health
```

`/health` 返回 `status: "ok"` 才算全通；`degraded` 时看 `checks` 里哪一项
`not_configured` / `error`（含原因），不要把 degraded 当 ok 用。
`/health/ready` 是严格探针（degraded 时 503），`/health/live` 只测进程存活。

带前端 demo（先构建前端产物到 `DEMO_DIST`，默认 `../apps/demo/dist`）：

```bash
docker compose --profile demo up -d
# 打开 http://localhost:8080
```

## 端口（仅 api / martin / demo 对外，均可配）

| 服务 | 宿主机端口（.env） | 说明 |
|---|---|---|
| api | `API_PORT`（3000） | REST API + `/health` |
| martin | `MARTIN_PORT`（3001） | 瓦片 `/{package}/{z}/{x}/{y}` |
| demo | `DEMO_PORT`（8080） | 静态前端（`--profile demo`） |
| postgis | 不映射 | 仅 Compose 内网 |
| rustfs | 不映射（默认） | 仅 Compose 内网；见下方预签名说明 |

改 `MARTIN_PORT` 时同步改 `MARTIN_PUBLIC_URL`（API 下发的瓦片 URL 模板用它）。

## 第一次调用：引导管理员 → 签发只读 key

`.env` 里的 `ATLASFORGE_BOOTSTRAP_KEY` 是引导管理员明文，API 启动时只把它的
sha256 哈希入库。用它签发日常用的受限 key，之后引导 key 离线保管：

```bash
# 签发只读 key（明文只返回一次，库里只有哈希）
curl -X POST http://localhost:3000/api/v1/admin/access-keys \
  -H "Authorization: Bearer <ATLASFORGE_BOOTSTRAP_KEY>" \
  -H 'Content-Type: application/json' \
  -d '{"name":"web-readonly","scopes":["basemap:read","asset:read"],"dailyQuota":10000}'

# 用新 key 查底图包清单
curl http://localhost:3000/api/v1/basemap/packages \
  -H "Authorization: Bearer <上一步返回的 accessKey>"
```

未带 key → 401；key 无对应 scope → 403；未映射端点 → 403（默认拒绝）；
日配额用尽 → 429 带 `Retry-After`。所有 `/api` 请求（含拒绝）落审计表，
不记明文 key 与请求体。审计查询：`GET /api/v1/admin/audit-logs`（`admin:audit`）。

## 资产预签名上传/下载（RustFS）

```bash
# 1) 申请上传 URL（scope: asset:write）
curl -X POST http://localhost:3000/api/v1/assets/presign-upload \
  -H "Authorization: Bearer <key>" -H 'Content-Type: application/json' \
  -d '{"filename":"truck.glb","assetType":"gltf","contentType":"model/gltf-binary","sizeBytes":123456}'
# 2) 按返回的 url/headers 直接 PUT 文件到 RustFS（不经 API 转发）
# 3) 申请下载 URL（scope: asset:read）
curl "http://localhost:3000/api/v1/assets/presign-download?key=<返回的 key>" \
  -H "Authorization: Bearer <key>"
```

对象键强制租户前缀 `tenants/<tenant>/...`，跨租户下载返回 404（不泄露存在性）。
预签名状态是 `presigned`：第 0 期不做内容校验（魔数/隔离区/SSRF 防护在第 1 期
资产流水线），不把未校验资产标成已验证。

**浏览器直传的前提**：预签名 URL 签的是 `S3_PUBLIC_ENDPOINT` 这个主机名。
默认栈不映射 RustFS 端口，`http://localhost:9000` 在浏览器侧打不开——二选一：

```bash
# 方式一：显式打开 RustFS 端口（内网使用；9001 是管理控制台，不要暴露到公网）
docker compose -f docker-compose.yml -f docker-compose.rustfs-public.yml up -d
# 方式二：自备反向代理/TLS 指向 rustfs:9000，并把 S3_PUBLIC_ENDPOINT 改成该域名
```

## 底图包

把 `.pmtiles` 放进 `data/pmtiles/`、`.mbtiles` 放进 `data/mbtiles/`
（临时名写入后原子 rename，Martin 监督进程原地 reload、无需重启容器），
并在 `data/basemap-packages.json` 登记，步骤与字段见 `data/README.md`；
Cesium quantized-mesh 地形放 `data/terrain/`（nginx `/terrain/` 同源
供给）。机制与验证见 `docs/MARTIN-TERRAIN.md`。第 0 期不自带底图数据：没装包时清单为空并明示
`source: "none"`，Martin 无瓦片可供，属预期状态不是故障。
坐标系只接受 WGS84（EPSG:4326）；GCJ-02 双包是对外公开服务触发时的事（D1）。

## 断网 / 离线交付

运行时零外网依赖：瓦片、资产、鉴权、审计全在本机。断网机器的准备动作只有
镜像与数据包导入：

```bash
# 有网机器上打包（镜像 tag 以 docker-compose.yml 为准）
docker pull postgis/postgis:16-3.4 rustfs/rustfs:1.0.6 \
  ghcr.io/maplibre/martin:latest nginx:1.27-alpine node:24-alpine
docker compose build api
docker save postgis/postgis:16-3.4 rustfs/rustfs:1.0.6 \
  ghcr.io/maplibre/martin:latest nginx:1.27-alpine atlasforge-api:0.1.0 \
  | gzip > atlasforge-images.tar.gz
# 断网机器上
docker load < atlasforge-images.tar.gz
docker compose up -d --no-build
```

底图包、字体/图标、demo 产物随 `deploy/data/` 与前端构建产物一并拷贝。
离线包不得包含生产密钥：`.env` 在目标机现场生成。

## 同步/拷贝后权限固化（防 nginx 403）

根因：构建机 umask/ACL 使产物落盘为文件 `0660`、目录 `2770`，
`rsync -a`/`scp`/打包解压原样保留；容器内 nginx worker 不是文件
属组用户，读不到静态文件 → demo/editor/底图/纹理/地形 403
（VPS 实测，见 docs/DEPLOY-VPS.md「rsync 后权限固化」）。rsync 时
带 `--chmod=Du=rwx,Dgo=rx,Fu=rw,Fgo=r` 预防，且每次同步后无条件
兜底（幂等）：

```bash
# 在部署根目录（app/ 与 data/ 的父目录；单机 Compose 则对应
# 仓根 apps/ 与 deploy/data/）
chmod -R a+rX apps/*/dist
chmod -R a+rX data/basemap data/textures data/terrain
```

只放开 other 读/目录进入，不放开写；**不要**对 `.env`（600）、
PostGIS/RustFS 数据目录执行。

> 注意：`ghcr.io/maplibre/martin:latest` 尚未锁版本。首次在目标机验证通过后，
> 把 tag 钉到实测版本并记录，避免上游更新静默改变行为。

## 数据与备份

命名卷隔离：`atlasforge-postgis-data`、`atlasforge-rustfs-data`；
`deploy/data/` 是只读挂载的底图包目录。单机 Compose 下 PostGIS 与 RustFS
均为单点（D4 明示）：至少做 PostGIS 每日 `pg_dump` + RustFS 卷/桶增量同步，
并做一次恢复演练再算有备份。`docker compose down` 不删卷；
`down -v` 会删数据，慎用。

## 未验证项（明示）

本机无 Docker，以下未实跑、待目标机验证：Compose 全栈起停与健康检查
（尤其 rustfs/martin 的端口探针与 `server /data` 启动参数）、Martin 供
PMTiles 的真实瓦片请求、RustFS 预签名直传/Range、大文件压测。
API 本体已用内存模式单测 + 冒烟验证（见 `services/api/README.md`）。
