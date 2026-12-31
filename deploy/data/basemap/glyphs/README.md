# glyphs（字体）— 样例包未包含，降级明示

标注图层字体为 `Noto Sans Regular` / `Noto Sans Bold`。样例包无真实 glyph
PBF，故 `style.json` **不含 glyphs 字段**（不得指向不存在文件）；生产包生成
字体后恢复 `glyphs: "./glyphs/{fontstack}/{range}.pbf"`，SDK 以 transformStyle
按样式地址绝对化（MapLibre v6 拒绝相对 sprite/glyphs URL）。

**当前样例包没有真实 glyph PBF。** 影响与降级：

- 背景 / 水系 / 道路 / 建筑等几何图层不受影响，照常渲染；
- 道路名、地名、POI 等文字标注不显示（无 glyphs 字段，引擎跳过文字）；
- SDK 须把「字体缺失、标注降级」在界面明示，不得静默吞错（设计原则：降级明示）。

生产包生成方式（构建期联网或预置字体文件，运行时断网）：

1. 取得可再分发字体（如 Noto Sans CJK，SIL OFL 1.1，随包附许可证原文）；
2. 用 fontnik（`build-glyphs`）或等价工具按 unicode 区间切 PBF，
   目录结构 `glyphs/<fontstack>/<start>-<end>.pbf`；
3. 中文全字库数十 MB 级（设计文档 3.1 节）：按区间分片供给、只拉用到的区间；
   可做常用字 + 地名字子集化，但生僻地名缺字须回退全量分片，两套策略明示；
4. 生成后把 glyphs 版本与 style 版本、瓦片 schema 版本绑定写入 manifest，
   避免新样式配旧字体缺字。
