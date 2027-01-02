#!/usr/bin/env python3
"""构建期获取曼哈顿演示场景数据（同源供给，运行时零境外请求）。

来源核查（2027-01-02）：
- 帖子视频原始数据未公开；数据层指向 OvertureMaps + PMTiles。
- Overture places：release 2026-12-16.0，S3 匿名可读，16 个
  parquet 文件，DuckDB 按 bbox 过滤中城曼哈顿
  (-73.995,40.740,-73.970,40.770) 共 120,719 条，许可
  CDLA-Permissive-2.0（每条 sources.license 实查）。
- Overture buildings：512 个空间排序 parquet 文件，STAC 索引
  (collections.parquet) 当时返回 HTTP 410，全扫超时；改用等价
  公开数据 OpenStreetMap（Overpass，ODbL-1.0）建筑+道路，
  界面与 manifest 明示，不冒充同套。
- 全球覆盖：Overture 为全球数据集，本场景只取中城 bbox，
  体积护栏：POI 按类封顶、建筑/道路只取 bbox 内。

复现：装 duckdb 后按 places2 思路查询 places；Overpass 查询
way[building] + way[highway] 同 bbox；转换逻辑见 git 历史中
生成 deploy/data/manhattan/ 的脚本段（height 标签优先，
building:levels*3.2 次之，缺省 12m 并在 manifest 明示口径）。
产出：deploy/data/manhattan/{pois.json,buildings.geojson,
roads.geojson,manifest.json}，demo 构建拷贝到 dist/manhattan/。
"""
print(__doc__)
