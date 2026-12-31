# db — 数据库迁移

迁移 SQL 的单一事实源在 `services/api/migrations/`（API 镜像内随包发布，
`AUTO_MIGRATE=true` 时启动自动按文件名顺序执行，已执行的记录在
`schema_migrations` 表、重复启动跳过）。

第 0 期迁移 `001_init.sql` 建：

- `tenants` — 租户（隔离根）
- `access_keys` — 只存 sha256 哈希、scope 集、日配额、有效期、启停
- `access_key_usage` — 每 key 每日配额计数（原子扣减，防并发超额）
- `audit_logs` — key/租户、方法、路径、scope、状态码、耗时；不记明文与请求体
- `basemap_packages` — 底图包清单（WGS84 约束、extent GiST 索引）
- `assets` — 资产元数据（本体在 RustFS；`presigned` 状态表示未确认上传/未校验）

手动执行迁移（`DATABASE_URL` 指向 PostGIS）：

```bash
cd services/api && DATABASE_URL=postgres://... npm run migrate
```

约定：迁移只做向前兼容变更（加表/加列先行），破坏性变更分两版并单独评审；
几何列统一 EPSG:4326。行级安全（RLS）第 0 期未启用——租户隔离在应用查询层
强制（跨租户返回不存在），RLS 随第 1 期图层表一并上并做隔离实测，见迁移文件头注释。
