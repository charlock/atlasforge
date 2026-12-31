# AtlasForge demo（第 0 期）

陆家嘴示例场景：同源底图 + Scene 对象层（标注/路径/区域）+ 点选/框选 + 事件日志。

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
- glTF model 对象第 0 期明示跳过不渲染（第 1/3 期能力），日志可见。

底图数据 © OpenStreetMap contributors（ODbL）。
