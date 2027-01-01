/**
 * B4 底图/样式切换：map-gl-style-switcher@0.11.0（MIT）适配层。
 * 只用 vanilla StyleSwitcherControl 与自备同源样式清单；包内预设
 * 底图均为境外服务（CARTO/OpenFreeMap 等），一律不用。
 */
import { StyleSwitcherControl } from "map-gl-style-switcher";
import "map-gl-style-switcher/dist/map-gl-style-switcher.css";
import type { ToolContext, ToolHandle } from "../registry.js";

export interface StyleSwitchItem {
  id: string;
  name: string;
  styleUrl: string;
}

const THUMB = "data:image/svg+xml;utf8," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96">' +
  '<rect width="96" height="96" fill="#dbeafe"/>' +
  '<path d="M0 64 L32 32 L56 52 L96 20 L96 96 L0 96 Z" fill="#93c5fd"/></svg>');

export default function createStyleSwitcherTool(ctx: ToolContext): ToolHandle {
  const styles = (ctx.options.styles as StyleSwitchItem[] | undefined) ?? [];
  if (styles.length === 0) {
    throw new Error("样式切换工具需要 styles 配置（同源样式清单）");
  }
  const originalStyle = ctx.style;
  const control = new StyleSwitcherControl({
    styles: styles.map((s) => ({ ...s, image: THUMB })),
    activeStyleId: styles[0].id,
    showLabels: true,
    // 控件本身不调 setStyle（只更新选中态+回调），适配层负责真切换；
    // 场景/图层由 AtlasMap styledata 重挂
    onAfterStyleChange: (_from, to) => {
      ctx.map.setStyle(to.styleUrl);
      ctx.emit("style:change", { id: to.id, name: to.name });
    },
  });
  ctx.map.addControl(control, "top-left");
  return {
    dispose: () => {
      try { ctx.map.removeControl(control); } catch { /* 已移除 */ }
      // 停用恢复宿主原样式（场景/图层由 AtlasMap styledata 重挂）
      if (typeof originalStyle === "string") {
        ctx.map.setStyle(originalStyle);
      }
    },
  };
}
