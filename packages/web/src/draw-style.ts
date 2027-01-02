/**
 * 绘制样式共享令牌（2027-01-02 主人要求统一）。
 * 基准 = 「测量」插件（maplibre-gl-measures）现行数值，实测：
 * 绘制中虚线宽 2、完成线宽 3、面积描边宽 2 / 填充透明度 0.1；
 * 顶点内圈半径 3（活动/选中 5）+ 白色光晕外圈半径 5（活动 7），
 * 即内圈半径 + 2px 白描边；中点半径 3。
 * 绘制编辑（Terra Draw）、编辑器自研绘制、画圈、沿路吸附、
 * 路线线统一引用此处，颜色可各异、大小粗细不得各自漂移。
 */
export const DRAW_STYLE = {
  /** 绘制中线宽（测量虚线 / 草稿线 / 面描边 / 画圈线）。 */
  lineWidth: 2,
  /** 完成/选中线宽（测量完成线）。 */
  completedLineWidth: 3,
  /** 面填充透明度（测量面积填充）。 */
  fillOpacity: 0.1,
  /** 顶点内圈半径（测量非活动顶点）。 */
  vertexRadius: 3,
  /** 活动/选中/吸附/闭合顶点内圈半径（测量活动顶点）。 */
  vertexActiveRadius: 5,
  /** 顶点白色描边宽（测量光晕外圈与内圈之差）。 */
  vertexStrokeWidth: 2,
  /** 中点半径（测量 midPointRadius）。 */
  midPointRadius: 3,
} as const;
