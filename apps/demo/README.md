# AtlasForge demo（第 0–3 期）

陆家嘴示例场景：同源底图 + Scene 对象层（标注/路径/区域/模型）+ 点选/框选 + 事件日志 + Cesium 真三维（2D/3D 切换、3D Tiles 样例、glTF 模型）。

## 构建与打开

```bash
npm install        # 根目录 workspace 安装（协调者整合后）
npm run build      # 本目录：esbuild 打包到 dist/（含 MapLibre CSS 与 Worker）
# 静态供给本目录（或由部署套件供给），浏览器打开 index.html
```

产物 `dist/main.js` / `dist/main.css` / `dist/maplibre-gl-worker.mjs`
全部同源本地文件，断网可开，无 CDN。

## 底图与降级

- 默认加载同源 `/basemap/style.json`（流水线供给）；可用 `?style=` 覆盖。
- 底图缺失/加载失败时横幅明示降级为空底图，对象层、点选、框选、事件仍可演示，
  不假报底图正常。
- `?access_key=` 传入只读客户端 key（只发往同源请求）；「查底图清单(API)」
  按钮走 core 数据客户端请求 `/api/v1/basemaps`，失败明示。
- glyph 生产字体已供给（Noto Sans + CJK SC，OFL）：标注文字正常渲染，
  不显示字体降级横幅；style 无 glyphs 字段时才明示降级。
- 三维：Cesium 懒加载独立 chunk（minify 后约 4.8MB/gzip 1.36MB），
  静态资源构建期拷贝到 `dist/cesium/`，样例 3D Tiles/glTF 拷贝到
  `dist/3d/`（canonical 资产在 `deploy/data/3dtiles|models`，
  `pipeline/make_sample_3d.py` 生成），全部同源、零境外请求。
  黄山 quantized-mesh 真地形同源 /terrain/huangshan/（「真地形飞黄山」
  见真实起伏，DEM 范围外椭球、加载失败降级明示）、无卫星影像底图
  （纯色地表 + hillshade 叠加 + 顶点法线光照，固定西北光）。

底图数据 © OpenStreetMap contributors（ODbL）。
