/** 7 时间轴动画：maplibre-gl-temporal-control（MIT）适配层。 */
import * as TemporalModule from "maplibre-gl-temporal-control";

const unwrap = (m: unknown): unknown =>
  typeof m === "function" ? m
  : unwrap((m as { default?: unknown }).default ?? m);
const TemporalControl = unwrap(TemporalModule) as typeof import("maplibre-gl-temporal-control").default;
import type { LayerSpecification } from "maplibre-gl";
import type { ToolContext, ToolHandle } from "../registry.js";

export interface TemporalFrameInput {
  title: string;
  layers: LayerSpecification[];
}

export default function createTemporalTool(ctx: ToolContext): ToolHandle {
  const frames = (ctx.options.frames as TemporalFrameInput[] | undefined) ?? [];
  if (frames.length === 0) {
    throw new Error("时间轴工具需要 frames 配置（每帧 title+layers）");
  }
  const control = new TemporalControl(frames, {
    position: "bottom-left",
    interval: Number(ctx.options.interval ?? 1200),
  });
  // 记录帧图层原透明度/显隐，停用恢复无残留
  const originals = new Map<string, { opacity: unknown; visibility: unknown; type: string }>();
  for (const frame of frames) for (const layer of frame.layers) {
    if (originals.has(layer.id) || !ctx.map.getLayer(layer.id)) continue;
    originals.set(layer.id, {
      type: layer.type,
      opacity: ctx.map.getPaintProperty(layer.id, `${layer.type}-opacity` as never),
      visibility: ctx.map.getLayoutProperty(layer.id, "visibility"),
    });
  }
  ctx.map.addControl(control);
  const emitState = () => ctx.emit("temporal:state", {
    playing: control.isPlaying(),
  });
  return {
    dispose: () => {
      try { control.pause(); } catch { /* 未播放 */ }
      try { ctx.map.removeControl(control); } catch { /* 已移除 */ }
      for (const [id, orig] of originals) {
        if (!ctx.map.getLayer(id)) continue;
        (ctx.map.setPaintProperty as (l: string, p: string, v: unknown) => void)(
          id, `${orig.type}-opacity`, orig.opacity ?? 1);
        ctx.map.setLayoutProperty(id, "visibility",
          (orig.visibility as "visible" | "none" | undefined) ?? "visible");
      }
    },
    api: {
      play: () => { control.play(); emitState(); },
      pause: () => { control.pause(); emitState(); },
      next: () => control.next(),
      prev: () => control.prev(),
      goto: (index: number) => control.goto(index),
      isPlaying: () => control.isPlaying(),
    } as ToolHandle["api"],
  };
}
