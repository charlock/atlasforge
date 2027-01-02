# LICENSES — 全组件许可证清单

私有化套件要再分发，许可证是地基不是附录（设计文档 2.1 节）。
实施时**锁定各组件版本**，随交付包附 LICENSE 原文与 SBOM；
版本升级须复核许可证变更（MinIO 社区版停维转 AGPLv3 即前车之鉴，
已换型 RustFS）。下表为选型口径，交付时以锁定版本的 LICENSE 原文为准，
本表不替代法务审查。

| 组件 | 用途 | 许可证 | 再分发注意 |
|---|---|---|---|
| MapLibre GL JS | Web 渲染引擎 | BSD-3-Clause | 保留版权声明即可 |
| MapLibre Native | 移动渲染引擎 | BSD-2-Clause | 保留版权声明即可（2026-12-31 D3 核查更正：此前误记 BSD-3） |
| @maplibre/maplibre-react-native | 移动 RN 绑定（暂定线，D3 未定案） | MIT | 保留声明；真机定案后锁定版本复核 |
| CesiumJS 1.148.1 | 真三维插件（懒加载，第 3 期已集成） | Apache-2.0 | 保留声明；Cesium ion 在线服务不进私有化包，token 显式清空 |
| PostgreSQL | 数据底座 | PostgreSQL License | 保留声明 |
| PostGIS | 空间扩展 | GPL-2.0+ | 以独立进程/扩展方式使用与分发，不静态链接进自研代码；交付附源码获取说明 |
| pgRouting | 路径规划/等时圈 | GPL-2.0+ | 同 PostGIS：独立扩展分发，附源码获取说明 |
| h3-pg（H3 扩展） | 六边形聚合 | Apache-2.0 | 非 PostGIS 内置，镜像须自带编译好的扩展并锁定版本 |
| Martin | 瓦片供给（读 PMTiles） | Apache-2.0 / MIT（双许可） | 保留声明 |
| Planetiler | 构建期切矢量瓦片 | Apache-2.0 | 保留声明；仅构建期使用，不进运行时镜像 |
| PMTiles（格式与库） | 瓦片单文件格式 | BSD-3-Clause（Protomaps） | 保留声明 |
| RustFS | 对象存储（S3 兼容） | Apache-2.0 | 可商用再分发、无 AGPL 传染；只用标准 S3 API 隔离换型成本 |
| NATS JetStream | 消息队列/事件通道 | Apache-2.0 | 保留声明 |
| Shapely / GeoPandas / GDAL | 复杂几何运算（Python 服务） | BSD / MIT-X11（GDAL 驱动个别组件另核） | 只打包用到的 GDAL 驱动并逐项核对 |
| supercluster / turf | 前端聚合/轻量预览 | ISC / MIT | 保留声明 |
| 3d-tiles-tools / py3dtiles | 3D Tiles 转换（第 3 期） | Apache-2.0 / BSD（以锁定版本为准） | 引入时复核并登记 |
| gltf-transform / KTX-Software | glTF 压缩与纹理编码 | MIT / Apache-2.0（以锁定版本为准） | 引入时复核并登记 |
| fontnik / 字体（如 Noto Sans CJK） | glyphs 生成与字体本体 | BSD-3-Clause（工具）/ SIL OFL 1.1（字体） | 字体随包附 OFL 原文；子集化须遵守 OFL 条款 |
| @maplibre/maplibre-gl-compare 0.5.0 | 双图对比工具（懒加载） | ISC | 保留声明；2022 后停更，适配层隔离可替换 |
| maplibre-gl-measures 0.0.21 | 测量工具（懒加载） | MIT | 保留声明；内含 @mapbox/mapbox-gl-draw（ISC）与 turf（MIT） |
| @watergis/maplibre-gl-export 6.1.0 | 地图导出工具（懒加载） | MIT | 保留声明；依赖 jspdf/svg2pdf.js/html-to-image 均 MIT |
| @watergis/maplibre-gl-legend 4.2.1 | 图例工具（懒加载） | MIT | 保留声明 |
| maplibre-gl-temporal-control 1.2.0 | 时间轴工具（懒加载） | MIT | 保留声明；2024 后停更，适配层隔离可替换 |
| terra-draw 1.42.1 + terra-draw-maplibre-gl-adapter 1.5.0 | 绘制编辑工具（懒加载） | MIT | 保留声明；marker 默认境外图已覆盖 data URI |
| events 3.3.0 | compare 的 Node events 浏览器 polyfill | MIT | 保留声明 |
| maplibre-gl-footprint 1.0.0（git tag） | 真实尺寸摆放工具（懒加载） | MIT | 保留声明；npm 未发布，git 钉 tag |
| map-gl-style-switcher 0.11.0 | 样式切换工具（懒加载，只用 vanilla 入口） | MIT | 保留声明；包内境外预设底图不用 |
| Tabler Icons 3.65.0（outline，只取用到的图标内联 SVG） | demo/editor 插件与工具栏图标（map 分类优先） | MIT（Copyright (c) 2020-2026 Paweł Kuna） | 保留版权与许可声明；图标内联同源供给，零境外请求 |
| deck.gl 9.3.12（@deck.gl/mapbox/layers/aggregation-layers，懒加载） | 大数据可视化工具（热力柱/弧线/散点） | MIT | 保留声明；只在勾选工具时加载独立 chunk |
| h3-js 4.5.0（懒加载 + API 服务端） | H3 六边形聚合（前端工具与后端 aggregate method=h3） | Apache-2.0 | 保留声明；后端为应用层分格，非 h3-pg 扩展 |
| Overture Maps 数据（release 2026-12-16.0，曼哈顿演示场景） | places 演示数据 + OSM 建筑/道路等价数据，同源供给 | places: CDLA-Permissive-2.0；建筑/道路 OSM ODbL-1.0（见场景 manifest） | 署名 Overture Maps Foundation 与各数据源；ODbL 部分 share-alike 义务同 OSM 节 |
| **OpenStreetMap 数据** | **底图与路网数据源** | **ODbL 1.0** | **见下节，署名不可省略** |
| OpenMapTiles schema | 瓦片图层结构 | BSD-3-Clause（schema）/ CC-BY（文档，以上游为准） | 样例瓦片经 OpenFreeMap 瓦片集抓取，署名含 OpenMapTiles 与 OSM |

## OSM 数据：ODbL 署名与 share-alike 义务（不可省略）

- **署名**：地图界面与交付文档须署名 **© OpenStreetMap contributors**
  （建议链接 https://www.openstreetmap.org/copyright）。
  本仓库落地：`deploy/data/basemap/style.json` 的 source attribution、
  `manifest.json` 的 attribution 字段、PMTiles 内嵌 metadata 均已带署名；
  SDK 界面须实际显示，不得只藏在元数据里。
- **share-alike**：基于 OSM 修正的衍生数据库（如修正路网、POI 库）
  对外分发时触发 share-alike，须以 ODbL 同许可证开放。
- **口径（D1 已锁定）**：内网私有化先行；对外公开服务或分发衍生数据库为
  触发条件，触发时另行法务与审图确认。触发前不对外提供服务、
  不承诺公开服务形态。
- 影像数据按 D2 单独登记授权（来源/范围/分辨率/商用条款/有效期），
  无授权影像不进包；影像授权与 OSM 的 ODbL 是两套义务，不混为一谈。

## 交付包许可证动作清单

1. 锁定版本清单 + SBOM 随包交付，`LICENSES/` 附各组件 LICENSE 原文；
2. GPL 组件（PostGIS / pgRouting）附源码获取说明，确认未静态链接进自研代码；
3. 升级任一组件前复核许可证变更，变更记录回写本表；
4. 底图包 manifest 记录数据来源与署名，换包时同步更新；
5. 密钥不进交付包（与许可证无关但同属交付红线，见 RUNBOOK）。
