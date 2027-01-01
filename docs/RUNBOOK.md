# RUNBOOK — 起服、切包、断网验收、故障排查

适用：第 0 期单机 Compose 私有化部署（D4）。服务名与设计文档第 14 章一致：
`gateway`、`tile-service`（Martin）、`asset-service`、`data-service`、
`topology`、`realtime`、`postgis`、`rustfs`、`queue`（NATS JetStream）、
`editor` / demo。端口、镜像 tag、环境变量以仓库根 Compose 文件为准
（由协调者整合），本文命令中的端口用占位符 `<gateway-port>` 表示，
执行前先 `docker compose config` 核对实际值，不要凭本文猜端口。

## 1. 起服（离线交付包导入）

离线交付包应含：全部镜像（`docker load` 导入）、底图包 + manifest、
style/glyphs/sprites、演示数据、`.env` 模板。**包内不含任何生产密钥**，
密钥在部署机本地生成填入。

```bash
# 1) 导入镜像（断网机器；联网机器可跳过、由 compose 拉取）
docker load -i atlasforge-images.tar

# 2) 准备配置：复制模板，填本机密钥与端口；access_key 只存哈希
cp .env.example .env   # 逐项核对，勿用示例密钥上线

# 3) 校验底图包完整性（与 manifest 的 sha256 对照）
python3 pipeline/verify_pmtiles.py deploy/data/pmtiles/lujiazui-sample.pmtiles
sha256sum deploy/data/pmtiles/*.pmtiles   # 与对应 manifest.json 的 sha256 比对

# 4) 起服并看健康状态
docker compose up -d
docker compose ps            # 全部 healthy / running 才算起服
docker compose logs -f gateway tile-service   # 看启动报错，不要只看 ps
```

起服后冒烟（把 `<gateway-port>` 换成 Compose 实际端口）：

```bash
curl -s http://localhost:<gateway-port>/health
curl -s http://localhost:<gateway-port>/api/v1/basemaps          # 底图清单/版本
curl -sI http://localhost:<gateway-port>/tiles/lujiazui-sample/14/13721/6694
# 期望：瓦片 200 且 Content-Type 为矢量瓦片；未带授权访问受保护接口应被默认拒绝
```

## 2. 切包与换包（构建期联网，运行时断网）

正式区域包在构建机切（需 Java 25+ (Planetiler v0.12; older Planetiler 21+) 与网络，或本地 PBF 离线切），
详见 `pipeline/README.md`：

```bash
pipeline/build-basemap.sh --name shanghai --area shanghai --maxzoom 16
# 产物：deploy/data/pmtiles/shanghai-<version>.pmtiles + .manifest.json
```

换包上线（版本替换、旧包保留可回滚）：

1. 把新包 + manifest 拷入部署机 `deploy/data/pmtiles/`，先
   `verify_pmtiles.py` 校验并核对 sha256 与 manifest 一致；
2. 更新底图版本指针（底图清单 / manifest 指向新版本），
   样式版本须与瓦片 schema 匹配（style 与包同仓版本化）；
3. 重启或重载 `tile-service` 使 Martin 读到新包：
   `docker compose restart tile-service`，再跑第 1 节冒烟；
4. 回滚 = 指针切回旧版本 + 重启 `tile-service`；旧包确认无场景引用前不删。

注意：Planetiler 无增量更新，更新即整包重切；坐标系 WGS84 单包（D1），
不要拿 GCJ-02 数据源直接切包混用。

## 3. 断网验收（第 0 期验收标准）

目标：断网环境全功能打开（成功率 100%）、供给与重试在沙箱 + 慢网下成立、
未授权默认拒绝。验收走完整用户路径，接口通、单测过不算验完。

1. **断外网**：部署机断开外网（或防火墙封出站），只保留内网访问；
   确认无任何请求指向境外主机（浏览器网络面板 / 网关日志核查，
   底图、字体、图标、样式全部同源）。
2. **冷启动打开**：清浏览器缓存后打开 demo / SDK 页面，
   底图（背景/水系/道路/建筑）正常渲染，署名
   © OpenStreetMap contributors 可见；
   样例包字体未生成时标注降级须有界面明示（不是静默空白）。
3. **平移缩放**：在样例覆盖范围（陆家嘴，z10–14）内平移缩放，
   瓦片逐片加载；移出覆盖范围时明示无数据，不白屏无提示。
4. **慢网与失败重试**：浏览器限速（如 Slow 3G）重开，
   单片失败应退避重试且只补失败片，其余瓦片先渲染；
   沙箱 iframe（无 allow-same-origin）下同样打开
   （Worker 被拦截时降级主线程并明示，沿用原型已验证路径）。
5. **鉴权默认拒绝**：无 access_key / 未启用 key 访问受保护接口应被拒绝
   并落审计；瓦片令牌过期后应拒绝且可重新换取。
6. **重启恢复**：`docker compose restart` 后重复 2–3，
   已发布底图版本不漂移；记录验收结果与未过项，不报成已通过。

量化指标（城市包到位后测）：首屏瓦片 P95 ≤ 300 ms（内网）；
RustFS 大文件 Range 压测单独留报告。样例包只验链路，不测容量。

## 4. 备份与恢复（口径见 D4）

- PostGIS：每日全备 + WAL 归档，RPO ≤ 1 小时目标；
- RustFS：资产与快照增量同步到第二存储，RPO ≤ 24 小时；
- RTO：单机重建恢复 ≤ 4 小时目标；
- **必须做恢复演练并记录实际 RPO/RTO，演练不过不算有备份。**
- 升级三件套独立：镜像版本、数据库迁移、底图包版本各自可回滚；
  迁移只做向前兼容变更，破坏性迁移单独评审并附恢复预案。

## 5. 故障排查

| 症状 | 先查 | 处理 |
|---|---|---|
| 底图空白、瓦片 404 | `tile-service` 日志；包是否在 `deploy/data/pmtiles/`；style 里 source 模板与包名是否一致 | 补包或改模板；`verify_pmtiles.py` 校验包；重启 `tile-service` |
| 瓦片 200 但地图空白 | 浏览器控制台；style 图层 source-layer 是否与包 schema（OpenMapTiles）一致；zoom 是否超出包 min/max | 对齐样式与 schema 版本；样例包仅 z10–14，超出即无瓦片属预期并应明示 |
| 有几何无标注文字 | glyphs 请求是否 404 | 样例包未含字体属已知降级（见 glyphs/README）；生产包按 pipeline 说明生成 glyphs 并同源供给 |
| 标注乱码/缺字 | fontstack 名与 glyphs 目录名是否一致；子集化是否缺生僻字 | 对齐命名；缺字回退全量分片 |
| 接口 401/403 | access_key 是否启用、scope 是否映射、全局/账号/key 三级开关 | 默认拒绝是设计行为；按最小 scope 显式启用，不要为图省事全开 |
| 瓦片被限流 429 | 网关配额（瓦片单独配额池）；异常全域遍历抓取 | 查审计定位 key；正常浏览调配额，抓取行为封禁并轮换 key |
| RustFS 不可用 | `rustfs` 健康与磁盘；资产/底图同时受影响（单点明示） | SDK 用已缓存瓦片降级并明示；恢复后核对对象完整性（sha256） |
| PostGIS 不可用 | `postgis` 健康、连接池、慢查询 | 已发布快照/底图仍可由对象存储供给；草稿编辑与发布暂停并明示 |
| 起服后某服务反复重启 | `docker compose logs <service>` 首个报错；`.env` 缺项；端口冲突 | 按首个报错修，不要反复 `up` 碰运气；端口以 `docker compose config` 为准 |
| 换包后样式缺图层 | 新包 schema 与 style 版本是否绑定发布 | 回滚指针到旧包，样式与包成套再发 |

排查原则：先看日志首个报错与审计记录，再动手；降级状态必须界面明示，
修好后复跑第 3 节对应验收项并记录。
