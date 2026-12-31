# AtlasForge（舆图工坊）第 0 期落地架构

本文记录第 0 期**实际落地**的形态与设计文档（`map-service-design.pdf` v2.1）
的对应关系。设计文档是目标口径，本文是落地口径；两者不一致处以本文
「落地差异」一节明示，不把设计目标报成已实现。

## 第 0 期范围（设计文档第 16 章）

底图 + 纹理套件（Compose 私有化、PMTiles 流水线、资产服务、access_key）；
Web SDK 基础地图 + 查询 + 框选。
验收：断网环境全功能打开；真实区域数据切包并在沙箱 + 慢网下验证供给与重试；
未授权请求默认拒绝。量化退出指标：断网打开成功率 100%；
城市包首屏瓦片 P95 ≤ 300 ms（内网）；RustFS 大文件 Range 压测达标并留报告。

## 落地架构

```
构建期（可联网，独立构建机）                运行时（断网，单机 Compose 起步，D4）
┌─────────────────────────────┐            ┌──────────────────────────────────────┐
│ OSM PBF (Geofabrik 抽取)     │            │ gateway        统一入口/鉴权/限流      │
│   └─ Planetiler (OpenMapTiles│  不可变     │ tile-service   Martin 读 PMTiles 供给 │
│      schema) → PMTiles 单文件 │ ──包+清单──▶│ asset-service  资产登记/签名供给       │
│ style.json + glyphs + sprites│  版本替换   │ data-service   图层/聚合/快照(第1期起) │
│   与瓦片 schema 同仓版本化    │  旧包保留   │ topology       PostGIS 判定(第2期起)  │
└─────────────────────────────┘            │ realtime       WS/SSE 事件(第2期起)   │
        pipeline/                          │ postgis        唯一数据底座           │
                                           │ rustfs         对象存储(S3 兼容)      │
                                           │ queue          NATS JetStream         │
                                           │ editor / demo  静态应用               │
                                           └──────────────────────────────────────┘
                                             deploy/data/ 底图包+样式+清单随包交付
```

五条架构原则的落地方式（设计文档第 1 章）：

1. **构建期与运行时分离** — 切瓦片只在 `pipeline/` 发生；运行时镜像不含
   Planetiler / JDK，不现场渲染、不连库查瓦片。
2. **静态优先** — 底图是不可变 PMTiles 文件 + `manifest.json`（版本 / 范围 /
   zoom / sha256）；PostGIS 只承载动态数据（图层、快照索引、拓扑）。
3. **无状态服务** — 服务层状态在 PostGIS / RustFS / NATS，单机 Compose 起步、
   扩容加副本不改架构（D4）。
4. **同源小片供给** — 瓦片经网关同源供给（Martin 瓦片 URL 模板或 PMTiles
   Range），单片小文件、失败退避重试只补失败片（原型已验证的供给方式）。
5. **降级明示** — 沙箱 Worker 拦截、缓存不可用、字体缺失、瓦片缺失一律
   界面明示并降级，不静默吞错（样例包字体缺失即按此口径，见
   `deploy/data/basemap/glyphs/README.md`）。

## 与设计文档的对应关系

| 设计文档 | 内容 | 第 0 期落地 |
|---|---|---|
| 第 1 章 总体架构 | 六层、五原则、数据流与故障域 | 本文件；故障域：RustFS 不可用则底图/资产同受影响，SDK 用已缓存瓦片降级并明示 |
| 第 2 章 选型 | MapLibre 主引擎、Cesium 懒加载、PostGIS 底座、PMTiles+Martin、Planetiler、RustFS、NATS | 选型照单落地；Cesium / Native / 3D Tiles 属后续期次，未验证项见下 |
| 2.1 许可证 | 全组件清单、RustFS 风险与备选 | `LICENSES/README.md`；RustFS 只用标准 S3 API 隔离换型成本 |
| 第 3 章 底图服务 | 构建流水线、运行时供给、版本回滚、离线包、坐标系、署名 | `pipeline/` + `deploy/data/`；WGS84 单包（D1）；OSM ODbL 署名进 style 与 manifest |
| 3.1 容量 | 城市/省级/全国包量级、中文 glyphs 体积 | 估算口径未实测校准；样例包 1.5 MB 仅陆家嘴 z10–14，不代表城市包量级 |
| 第 4 章 资产服务 | 影像/DEM/3D Tiles/glTF/图标统一入库供给 | 第 0 期先底图包与样式资产；影像按 D2 登记授权、无授权不进包 |
| 第 7 章 接口 | OGC Tiles/Features + 自有 REST + WS/SSE | 底图清单 `/api/v1/basemaps` 对应 manifest；瓦片走 Martin 标准模板 |
| 第 14 章 部署 | Compose 拓扑、离线交付、单点与 RPO/RTO、可观测性 | `docs/RUNBOOK.md`；PostGIS/RustFS 单点明示，备份恢复须演练 |
| 第 15 章 安全 | 邀请制 + access_key、默认拒绝、审计、上传安全 | 鉴权复用既有模式不新造；瓦片令牌短时效、单独配额池 |
| 第 16 章 分期 | 第 0 期范围与验收 | 断网验收步骤见 RUNBOOK；未过项在回报中明示 |
| 第 17 章 决策 | D1–D4 已锁定 | `docs/DECISIONS.md` 原样锁定，变更须重新拍板 |
| 第 18 章 风险 | 未验证项清单 | PMTiles 样例已实测（见下）；Native / 3D Tiles / RustFS 压测仍未验证 |

## 底图数据通路（第 0 期实物）

- **正式包**：`pipeline/build-basemap.sh` 以 Planetiler 切 OSM PBF 为
  PMTiles（OpenMapTiles schema），产物 + manifest 落 `deploy/data/pmtiles/`，
  Martin 读包供给，SDK 按场景声明的底图版本拉取、不自动漂移。
- **样例包**：`deploy/data/pmtiles/lujiazui-sample.pmtiles` 为真实 OSM
  矢量瓦片（陆家嘴 z10–14，16 片，约 1.5 MB）打包的 PMTiles v3，
  经 `pipeline/verify_pmtiles.py` 与官方 `pmtiles` 库双重读回验证；
  配套 `deploy/data/basemap/style.json`（背景/水系/道路/建筑/标注图层，
  glyphs/sprites 同源相对路径）与 `manifest.json`。
  样例只为打通链路与断网验收，不是生产底图。
- **供给二选一**：Martin 瓦片模板（style.json 现行写法）或静态文件
  HTTP Range 直供 PMTiles（SDK 注册 pmtiles 协议）；取舍以沙箱 + 慢网
  压测为准，接口对 SDK 透明（标准瓦片 URL 模板）。

## 落地差异与未验证（明示）

- 本机构建环境无 Java / Docker：Planetiler 正式切包与 Compose 起服
  **尚未实跑**，脚本已做参数校验与无 Java 时的明确报错；样例包由
  Python 标准库 PMTiles v3 写入器生成并经官方库读回验证，
  但「Planetiler 产物在沙箱 + 慢网下 Range 供给与重试」仍待第 0 期验收实测。
- 样例包无 glyph 字体文件：标注文字降级不显示，几何图层正常（明示降级）；
  sprites 为空图集占位，样式不依赖图标。
- Martin 与静态 Range 供给的取舍、城市包首屏 P95、RustFS Range 压测：
  待压测报告，未达标前不作容量承诺（第 14 章口径）。
- MapLibre Native、3D Tiles、glTF Draco/KTX2 链路：原型未验证，
  按第 3 / 1 期实测，不在第 0 期承诺内。
