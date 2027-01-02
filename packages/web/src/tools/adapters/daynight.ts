/**
 * 2 昼夜时间滑杆：拖动 0–24 时切换浅/深底图与玻璃卡深浅主题，
 * 状态明示当前时段。与时间轴插件协调：时间轴管数据帧播放，
 * 本工具只管昼夜光影，两者可同时启用互不改对方状态；与样式
 * 切换同时启用时以最后操作为准（界面明示）。停用恢复原样式
 * 与浅色玻璃主题。
 */
import { uxIcon } from "../../ux.js";
import type { ToolContext, ToolHandle } from "../registry.js";
import { glassTitle, mountGlassCard } from "./glass-poi.js";

export function phaseForHour(hour: number): {
  id: "dawn" | "day" | "dusk" | "night"; label: string; dark: boolean;
} {
  if (hour >= 5 && hour < 8) return { id: "dawn", label: "清晨", dark: false };
  if (hour >= 8 && hour < 17.5) return { id: "day", label: "白天", dark: false };
  if (hour >= 17.5 && hour < 20) return { id: "dusk", label: "黄昏", dark: true };
  return { id: "night", label: "夜晚", dark: true };
}

export default function createDayNightTool(ctx: ToolContext): ToolHandle {
  const lightStyle = String(ctx.options.lightStyle ?? "/basemap/style.json");
  const darkStyle = String(ctx.options.darkStyle ?? "/basemap/style-dark.json");
  const originalStyle = ctx.style;
  const card = mountGlassCard(ctx, "daynight", "bottom-left", "daynight-card");
  card.el.style.minWidth = "260px";
  card.el.innerHTML =
    glassTitle("sun-moon", "昼夜时间") +
    `<div class="ux-glass-note" data-testid="daynight-state"></div>` +
    `<input type="range" min="0" max="24" step="0.25" value="14.5" ` +
    `data-testid="daynight-slider" aria-label="一天中的时间">` +
    `<p class="ux-glass-note">拖动切换白天/黄昏/夜晚底图与卡片深浅；与「时间轴」同时开时，时间轴管数据播放、本滑杆管昼夜光影。</p>`;
  const slider = card.el.querySelector<HTMLInputElement>(
    "[data-testid='daynight-slider']")!;
  const stateEl = card.el.querySelector<HTMLElement>(
    "[data-testid='daynight-state']")!;
  let currentDark: boolean | null = null;
  const apply = (hour: number) => {
    const phase = phaseForHour(hour);
    const hh = String(Math.floor(hour)).padStart(2, "0");
    const mm = String(Math.round((hour % 1) * 60)).padStart(2, "0");
    stateEl.innerHTML =
      `${uxIcon(phase.dark ? "moon" : "sun")} ${hh}:${mm} · ${phase.label}` +
      `（${phase.dark ? "深色" : "浅色"}底图）`;
    document.documentElement.dataset.uxTheme = phase.dark ? "dark" : "light";
    if (currentDark !== phase.dark) {
      currentDark = phase.dark;
      ctx.map.setStyle(phase.dark ? darkStyle : lightStyle);
    }
    ctx.emit("daynight:change", { hour, phase: phase.id, dark: phase.dark });
  };
  slider.addEventListener("input", () => apply(Number(slider.value)));
  apply(Number(slider.value));
  return {
    dispose: () => {
      card.remove();
      delete document.documentElement.dataset.uxTheme;
      if (typeof originalStyle === "string" && currentDark) {
        ctx.map.setStyle(originalStyle);
      }
    },
    api: {
      setHour: (hour: number) => {
        slider.value = String(hour); apply(hour);
      },
    } as ToolHandle["api"],
  };
}
