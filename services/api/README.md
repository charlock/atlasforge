# @atlasforge/api — 第 0 期 API

Node 24 ESM，核心零依赖；`pg` 与 AWS S3 SDK 动态加载（真实路径用，
单测与内存冒烟不需要装）。无状态：状态在 PostGIS / RustFS。

## 运行

```bash
# 内存模式（无 DATABASE_URL）：鉴权/配额/审计照常，但不落盘，
# /health 明示 mode=dev-memory + status=degraded，绝不假报 ok。
ATLASFORGE_BOOTSTRAP_KEY=dev-admin-key node src/server.mjs

# 真实模式（Compose 里自动注入，见 deploy/）
npm install
DATABASE_URL=postgres://... S3_ENDPOINT=http://rustfs:9000 \
S3_ACCESS_KEY_ID=... S3_SECRET_ACCESS_KEY=... \
ATLASFORGE_BOOTSTRAP_KEY=... node src/server.mjs
```

引导管理员：`ATLASFORGE_BOOTSTRAP_KEY` 明文只从环境读、启动时哈希入库/内存，
代码里没有写死密钥。未设置时所有 `/api` 请求被拒并在日志明示。

## 接口（全部经 access_key 鉴权，默认拒绝未映射端点）

| 方法与路径 | scope | 说明 |
|---|---|---|
| `GET /health` / `/health/ready` / `/health/live` | 公开 | DB/RustFS 连通性；degraded 明示原因 |
| `GET /api/v1/basemap/packages`（别名 `/api/v1/basemaps`） | `basemap:read` | 底图包清单：DB → 清单文件 → pmtiles 目录 → 空+明示 |
| `POST /api/v1/assets/presign-upload` | `asset:write` | RustFS S3 预签名 PUT，租户前缀键 |
| `GET/POST /api/v1/assets/presign-download` | `asset:read` | 预签名 GET，跨租户 404 |
| `POST/GET/DELETE /api/v1/admin/access-keys[/:id]` | `admin:keys` | 签发（明文只回一次）/列表/吊销 |
| `GET /api/v1/admin/audit-logs` | `admin:audit` | 审计查询 |
| `/api/v1/layers...`、`/snapshots/:id`、`/aggregate`、`/topology/*`、`/geofences`、`/tracks/positions`、`/scenes/:id`、资产列表/登记 | 各自 scope | 第 1/2 期桩：鉴权后返回 501 `NOT_IMPLEMENTED` 明示期次 |

鉴权语义：`Authorization: Bearer <key>`，库中只存 sha256 哈希；
无/错/过期/吊销 key → 401；scope 不足或端点未映射 → 403；
每 key 日配额（UTC 日，原子扣减）与分钟限流超限 → 429 + `Retry-After`。
错误结构统一 `{code, message, requestId, details}`。
所有 `/api` 请求（含拒绝）落审计，不记明文 key 与请求体。

预签名：对象存储未配置或 SDK 未装时返回 503 明示，不造假 URL。
`S3_PUBLIC_ENDPOINT` 是客户端打开预签名 URL 的主机名，与 API 内部访问的
`S3_ENDPOINT` 分开配置（Compose 内网 vs 浏览器可达地址）。

## 测试

```bash
node --test   # 不依赖 DB / Docker / 已装依赖
```

覆盖：health degraded 明示、401/403 默认拒绝、scope、底图清单、
预签名租户隔离（假存储注入）、501 桩、日配额 429、审计落表且无明文、吊销。
真实 PostGIS/RustFS/Martin 路径未在本机验证（无 Docker），见 `deploy/README.md` 未验证项。
