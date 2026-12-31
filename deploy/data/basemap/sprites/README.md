# sprites（图标图集）— 样例包为空图集占位

`style.json` 引用同源相对路径 `./sprites/sprite`（MapLibre 约定加载
`sprite.json` + `sprite.png`，高清屏加载 `sprite@2x.json/png`）。

当前为**空图集占位**（`sprite.json` 为 `{}`，png 为 1×1 透明图）：
样例样式没有任何图层依赖 sprite 图标，POI 只出文字标注。

生产包：图标组 SVG/PNG 入资产服务后生成图集 + 索引 JSON 并版本化
（设计文档第 4 章），与 style 版本绑定发布；新增图标走新图集版本，
不原地改旧版本。
