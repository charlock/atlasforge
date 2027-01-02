/**
 * 玻璃卡片 + 演示 POI 共享层（借鉴 X 帖视频的弹出层样式语言）。
 * POI 为陆家嘴真实地标/场所名 + 近似坐标的演示数据，界面明示
 * 来源；无评分/营业状态等字段时明示暂无，不造假。接入方可用
 * options.pois 换成自有富资源数据（同结构）。
 */
import { uxIcon } from "../../ux.js";
import type { ToolContext } from "../registry.js";

export interface DemoPoi {
  id: string;
  name: string;
  category: string;
  position: [number, number];
  note?: string;
}

export const POI_CATEGORIES: { id: string; label: string; icon: string }[] = [
  { id: "scenic", label: "景点", icon: "point" },
  { id: "hotel", label: "酒店", icon: "bed" },
  { id: "restaurant", label: "餐饮", icon: "utensils" },
  { id: "coffee", label: "咖啡", icon: "coffee" },
  { id: "parking", label: "停车", icon: "parking" },
  { id: "charging", label: "充电", icon: "charging" },
];

export const DEMO_POIS: DemoPoi[] = [
  { id: "pearl", name: "东方明珠广播电视塔", category: "scenic", position: [121.4998, 31.2397] },
  { id: "tower", name: "上海中心大厦", category: "scenic", position: [121.5016, 31.2335] },
  { id: "jinmao", name: "金茂大厦", category: "scenic", position: [121.5007, 31.2353] },
  { id: "swfc", name: "上海环球金融中心", category: "scenic", position: [121.5012, 31.2344] },
  { id: "aquarium", name: "上海海洋水族馆", category: "scenic", position: [121.4992, 31.2410] },
  { id: "greenland", name: "陆家嘴中心绿地", category: "scenic", position: [121.4995, 31.2375] },
  { id: "park-hyatt", name: "上海柏悦酒店", category: "hotel", position: [121.5012, 31.2344] },
  { id: "ritz", name: "上海浦东丽思卡尔顿酒店", category: "hotel", position: [121.4990, 31.2378] },
  { id: "shangrila", name: "浦东香格里拉大酒店", category: "hotel", position: [121.4978, 31.2400] },
  { id: "superbrand", name: "正大广场", category: "restaurant", position: [121.4985, 31.2388] },
  { id: "ifc", name: "上海国金中心商场", category: "restaurant", position: [121.4988, 31.2370] },
  { id: "disney", name: "迪士尼旗舰店（陆家嘴）", category: "coffee", position: [121.4980, 31.2358] },
  { id: "binjiang", name: "滨江大道观景平台", category: "coffee", position: [121.4958, 31.2395] },
  { id: "metro", name: "陆家嘴地铁站", category: "parking", position: [121.5000, 31.2380], note: "地铁 2 号线" },
  { id: "ferry", name: "东昌路渡口", category: "parking", position: [121.5028, 31.2308] },
  { id: "charge-1", name: "环球金融中心停车场充电桩", category: "charging", position: [121.5018, 31.2338], note: "演示点位" },
  { id: "charge-2", name: "国金中心停车场充电桩", category: "charging", position: [121.4982, 31.2365], note: "演示点位" },
  { id: "park-1", name: "上海中心大厦停车场", category: "parking", position: [121.5022, 31.2330], note: "演示点位" },
];

export function poisFromOptions(ctx: ToolContext): DemoPoi[] {
  const custom = ctx.options.pois as DemoPoi[] | undefined;
  return Array.isArray(custom) && custom.length ? custom : DEMO_POIS;
}

export function haversineMeters(a: [number, number], b: [number, number]): number {
  const R = 6371000;
  const dLat = ((b[1] - a[1]) * Math.PI) / 180;
  const dLng = ((b[0] - a[0]) * Math.PI) / 180;
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos((a[1] * Math.PI) / 180) * Math.cos((b[1] * Math.PI) / 180) *
    Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

export function formatDistance(m: number): string {
  return m < 1000 ? `${Math.round(m)} 米` : `${(m / 1000).toFixed(1)} 公里`;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

/** 建一张玻璃浮动卡片并挂为地图控件；返回元素与移除函数。 */
export function mountGlassCard(
  ctx: ToolContext,
  toolId: string,
  position: "top-left" | "top-right" | "bottom-left" | "bottom-right",
  testId: string,
): { el: HTMLDivElement; remove: () => void } {
  const el = document.createElement("div");
  el.className = "maplibregl-ctrl ux-glass";
  el.dataset.atlasTool = toolId;
  el.dataset.testid = testId;
  const control = {
    onAdd: () => el,
    onRemove: () => el.remove(),
    getDefaultPosition: () => position,
  };
  ctx.map.addControl(control, position);
  return {
    el,
    remove: () => {
      try { ctx.map.removeControl(control); } catch { el.remove(); }
    },
  };
}

export function glassTitle(icon: string, text: string): string {
  return `<h3>${uxIcon(icon, 20)}${escapeHtml(text)}</h3>`;
}

export function categoryIcon(category: string): string {
  return POI_CATEGORIES.find((c) => c.id === category)?.icon ?? "point";
}
export function categoryLabel(category: string): string {
  return POI_CATEGORIES.find((c) => c.id === category)?.label ?? category;
}
