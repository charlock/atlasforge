# AtlasForge（舆图工坊）

私有化地图服务：后端套件（底图 / 纹理资产 / 数据 / 地理拓扑）+ 前端 SDK（Web / 移动端）+ 地图编辑器。
开源引擎（MapLibre 主引擎、Cesium 真三维插件）+ 自研服务层 + SDK 抽象层，全部可离线私有化部署。

> 设计依据：《AtlasForge 地图服务设计文档》v2.1（D1–D4 已锁定：内网私有化 WGS84 单包、影像登记授权、移动框架真机实测后定、单机 Compose 无状态化；对象存储 RustFS）。

## 第 0 期

最小闭环：Compose 私有化套件（PostGIS + RustFS + Martin + API）+ PMTiles 底图流水线 + Web SDK（基础地图 / 查询 / 框选 / 事件 hook）+ demo。
验收：断网环境全功能打开；未授权请求默认拒绝。

## 第 1 期（数据服务 + 编辑器）

后端：自定义图层/要素 CRUD（几何+schema 校验、乐观锁、bbox 查询）、导入导出、不可变快照发布/回滚、后端统计聚合（PostGIS 网格/DBSCAN）、资产登记与内容校验（魔数/glTF 外部引用）、图标组、Scene 存取；契约见 docs/API.md。
前端：SDK 图层加载/显隐/样式、展示聚合（MapLibre 原生 cluster，仅展示口径）、后端聚合展示、快照切换；独立编辑器 apps/editor（/editor/：绘制点线面、属性表单、保存落库、发布/回滚、聚合、资产登记摆放、园区/景区模板、撤销重做）。编辑器写操作需 layer:write 等 scope 的 access_key。第 2 期（拓扑 / 轨迹 / 富资源分类）、第 3 期（移动 SDK / 3D Tiles）只留接口桩，见 docs/DECISIONS.md 与各模块明示。

## 快速开始

```bash
cp deploy/.env.example deploy/.env   # 改掉其中密钥占位
docker compose -f deploy/docker-compose.yml up -d
# demo: http://localhost:8080  API: http://localhost:3000/health
```

本地开发（无 Docker）：

```bash
npm install
npm test        # 各包单测
npm run build   # core / web / demo / editor 构建
npm run smoke   # API 冒烟（内存模式，明示降级）
```

底图切包（构建期联网，运行时断网）：见 pipeline/README.md。

## 结构

```
packages/core    Scene 协议 + 事件类型 + 数据客户端（引擎无关）
packages/web     MapLibre 封装：地图 / 查询 / 框选 / hook
apps/demo        演示应用（同源底图、对象层、图层演示、事件日志）
apps/editor      地图编辑器（独立应用，/editor/）
services/api     后端 API：access_key 鉴权 / 底图清单 / 图层快照 / 聚合 / 资产校验
deploy/          Compose 私有化套件 + 样例底图数据
pipeline/        Planetiler 切 PMTiles 流水线 + 校验
docs/            架构 / API 契约 / 运行手册 / 决策记录
LICENSES/        全组件许可证清单
```

## 数据与署名

底图数据 © OpenStreetMap contributors（ODbL）。样例包为陆家嘴周边真实瓦片小样例，仅供演示；生产区域包由 pipeline 切制。
