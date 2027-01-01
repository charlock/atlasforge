/**
 * B1 真实尺寸摆放：maplibre-gl-footprint@1.0.0（MIT，git 钉 tag，
 * npm 未发布）适配层。零依赖、零境外、支持 MapLibre 4/5/6。
 */
import { Footprint } from "maplibre-gl-footprint";
import type { ToolContext, ToolHandle } from "../registry.js";

export interface FootprintItem {
  name: string;
  width: number;
  depth: number;
  bearing?: number;
  center?: [number, number];
}

export default function createFootprintTool(ctx: ToolContext): ToolHandle {
  const center = ctx.map.getCenter();
  const items = (ctx.options.items as FootprintItem[] | undefined) ?? [
    { name: "舞台 12×8m", width: 12, depth: 8 },
    { name: "货车 7.5×2.5m", width: 7.5, depth: 2.5, bearing: 30 },
  ];
  const prints = items.map((item, i) => {
    const print = new Footprint(
      item.center ?? [center.lng + i * 0.0004, center.lat - i * 0.0003],
      {
        name: item.name, width: item.width, depth: item.depth,
        bearing: item.bearing ?? 0,
        help: "方向键移动，R 旋转",
      },
    ).addTo(ctx.map);
    print.addEventListener("change", () =>
      ctx.emit("footprint:change", print.toGeoJSON()));
    print.addEventListener("select", () =>
      ctx.emit("footprint:select", { name: item.name }));
    return print;
  });
  return {
    dispose: () => { for (const p of prints) p.remove(); },
    api: {
      getFeatures: () => prints.map((p) => p.toGeoJSON()),
    } as ToolHandle["api"],
  };
}
