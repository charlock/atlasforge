# AtlasForge 编辑器（第 1 期）

独立应用，线上路径 `/editor/`（nginx alias 到 `/usr/share/nginx/editor-html/`，
compose 挂载由协调者处理）。构建与 demo 同方案：esbuild 打包、资产内容哈希
指纹、MapLibre Worker 为指纹 `.js`、index.html 由 nginx no-cache 供给。

功能：access_key 输入（localStorage，明示写 key 勿分享）、图层列表/新建/删除、
园区/景区模板一键建 POI/导览路径/围栏骨架、地图绘制点/线/面（点击落点、
双击/按钮完成、选中顶点拖动）、schema 属性表单、要素保存落库（真实 API
往返后回读）、发布快照/清单/预览/回滚、后端聚合开关、图标/glTF 资产
presign 上传+登记+分组列表+摆放（引用与朝向/缩放存要素 properties，
glTF 真三维渲染第 3 期）、GeoJSON 导入导出、会话内撤销/重做。

关键控件带稳定 `data-testid`（access-key-input、create-layer-btn、
draw-point-btn、save-features-btn、publish-btn 等）便于自动化验证。
