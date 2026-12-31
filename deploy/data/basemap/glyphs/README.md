# glyphs（字体）— 样例包未包含，降级明示

`style.json` 的标注图层引用同源相对路径 `./glyphs/{fontstack}/{range}.pbf`
（fontstack：`Noto Sans Regular`、`Noto Sans Bold`），与瓦片包、样式同仓版本化
发布（设计文档第 3 章）。

**当前样例包没有真实 glyph PBF。** 影响与降级：

- 背景 / 水系 / 道路 / 建筑等几何图层不受影响，照常渲染；
- 道路名、地名、POI 等文字标注不显示（MapLibre 请求 glyph 404 后跳过文字）；
- SDK 须把「字体缺失、标注降级」在界面明示，不得静默吞错（设计原则：降级明示）。

生产包生成方式（构建期联网或预置字体文件，运行时断网）：

1. 取得可再分发字体（如 Noto Sans CJK，SIL OFL 1.1，随包附许可证原文）；
2. 用 fontnik（`build-glyphs`）或等价工具按 unicode 区间切 PBF，
   目录结构 `glyphs/<fontstack>/<start>-<end>.pbf`；
3. 中文全字库数十 MB 级（设计文档 3.1 节）：按区间分片供给、只拉用到的区间；
   可做常用字 + 地名字子集化，但生僻地名缺字须回退全量分片，两套策略明示；
4. 生成后把 glyphs 版本与 style 版本、瓦片 schema 版本绑定写入 manifest，
   避免新样式配旧字体缺字。
