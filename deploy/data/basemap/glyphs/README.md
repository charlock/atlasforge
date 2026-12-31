# glyphs（字体）— 生产字体已供给（第 3 期）

标注图层字体 `Noto Sans Regular` / `Noto Sans Bold` 的 glyph SDF PBF
已真实生成并同源供给，`style.json` 含
`glyphs: "./glyphs/{fontstack}/{range}.pbf"`，SDK 以 transformStyle
按样式地址绝对化（MapLibre v6 拒绝相对 sprite/glyphs URL）。
道路名/地名/POI 文字标注正常渲染，demo 不再显示字体降级横幅。

## 生成方式（可复现）

```sh
python3 pipeline/build_glyphs.py            # 缺省 --coverage full
```

- 字体源：Noto Sans Regular/Bold + Noto Sans CJK SC Regular/Bold，
  SIL OFL 1.1，许可证原文见同目录 `LICENSE.txt`。
- SDF 参数与 fontnik 一致：24px、buffer 3、radius 8、cutoff 0.25；
  每 fontstack 内拉丁码位用 Noto Sans、中文码位用 CJK SC 渲染。
- 构建期依赖 Pillow/fontTools/scipy 与系统 Noto 字体，运行时零依赖、
  断网可开；字体路径可用 `ATLAS_FONT_*` 环境变量覆盖。

## 覆盖范围与体积（取舍明示）

- 覆盖：ASCII/Latin/Greek/Cyrillic/标点（Noto Sans 全码位）+
  CJK 标点/假名（U+3000–30FF）+ CJK 扩展 A（U+3400–4DBF）+
  CJK 统一汉字（U+4E00–9FFF）+ 兼容汉字（U+F900–FAFF）+
  全角（U+FF00–FFEF），每 fontstack 31,242 个字形。
- 未覆盖：韩文音节（U+AC00–D7AF）等——中文标注不需要；
  需要时 `--coverage full+hangul` 重生成（体积另计）。
  轻量备选 `--coverage gb2312`（汉字仅 GB2312 集，生僻地名缺字）。
- 体积：两 fontstack 合计约 49.5MB 原始 / gzip 约 18.2MB；
  按 256 码位区间分片，浏览器只拉用到的区间（单区间约 70KB 量级）。
  全部 256 个 BMP 区间文件都存在（无字形区间为合法空 PBF），
  任意区间请求不 404、无 console 错误；区间内缺字只跳过该字。
- 供给建议：glyph PBF 内容不变，nginx 宜给
  `/basemap/glyphs/` 长缓存 + gzip（application/x-protobuf 或
  octet-stream 均可压缩），与 style/sprite 的 no-cache 分开。

glyphs 版本应与 style 版本、瓦片 schema 版本绑定（manifest），
避免新样式配旧字体缺字。
