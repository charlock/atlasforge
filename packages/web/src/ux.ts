/**
 * 共享 UX 基础（demo/editor 共用同一套，避免两页漂移）：
 * - 设计令牌 CSS 变量（颜色/边框/圆角/间距/字号层级），两页与
 *   插件清单都引用同一组变量，整齐对齐；
 * - 一套内联 SVG 图标（同线宽 1.8、同圆角端点，16/20 两档），
 *   替换 ☰/▾/→ 等字符图标与 emoji；
 * - 「下一步」引导条样式 + 状态机纯函数（可单测）：页面顶部一句话
 *   说明 + 随状态变化的下一步，按钮可点击直达对应区域。
 * 技术细节不删：收进 title / 高级折叠 / 日志详情，日常标签只说人话。
 */

/** 设计令牌 + 通用组件（按钮/输入/徽章/卡片/引导条/日志折叠）。 */
export const ATLAS_UX_CSS = `
:root{
  --ux-ink:#1f2937; --ux-ink-strong:#111827; --ux-muted:#6b7280;
  --ux-border:#d8dee6; --ux-border-soft:#e6eaf0;
  --ux-surface:#ffffff; --ux-surface-muted:#f7f9fb; --ux-surface-hover:#f1f5f9;
  --ux-accent:#2563eb; --ux-accent-soft:#eff6ff; --ux-on-accent:#ffffff;
  --ux-ok:#166534; --ux-ok-soft:#dcfce7;
  --ux-warn:#92400e; --ux-warn-soft:#fef3c7;
  --ux-err:#991b1b; --ux-err-soft:#fee2e2; --ux-danger:#b91c1c;
  --ux-radius:8px; --ux-radius-sm:6px; --ux-radius-pill:999px;
  --ux-gap:8px; --ux-pad:14px;
  --ux-fs-title:17px; --ux-fs-section:14px; --ux-fs-body:13px;
  --ux-fs-note:12px; --ux-fs-badge:11px;
  --ux-touch:40px;
}
.ux-icon{flex:none;display:inline-block;vertical-align:-3px}
button .ux-icon, a .ux-icon{margin-right:5px}
button.ux-icon-only .ux-icon, a.ux-icon-only .ux-icon{margin-right:0}
.ux-nextbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;
  padding:8px 16px;background:var(--ux-accent-soft);
  border-bottom:1px solid var(--ux-border);font-size:var(--ux-fs-body);
  color:var(--ux-ink)}
.ux-nextbar .ux-next-step{font-weight:700;color:var(--ux-accent);
  white-space:nowrap;display:inline-flex;align-items:center;gap:5px}
.ux-nextbar .ux-next-text{flex:1;min-width:180px;line-height:1.45}
.ux-nextbar .ux-next-actions{display:flex;gap:8px;flex-wrap:wrap}
.ux-nextbar button{min-height:var(--ux-touch);padding:6px 14px;
  border:1px solid var(--ux-accent);border-radius:var(--ux-radius);
  background:var(--ux-surface);color:var(--ux-accent);cursor:pointer;
  font-size:var(--ux-fs-body);font-weight:600;
  display:inline-flex;align-items:center}
.ux-nextbar button.ux-next-primary{background:var(--ux-accent);
  color:var(--ux-on-accent)}
.ux-nextbar button:hover{filter:brightness(.97)}
.ux-nextbar button:disabled{opacity:.45;cursor:not-allowed}
.ux-nextbar button:focus-visible{outline:2px solid var(--ux-accent);
  outline-offset:2px}
details.ux-log{margin-top:8px}
details.ux-log>summary{font-size:var(--ux-fs-note);color:var(--ux-muted);
  cursor:pointer;min-height:32px;display:flex;align-items:center;gap:5px}
details.ux-log>summary:focus-visible{outline:2px solid var(--ux-accent);
  outline-offset:2px}
.ux-log-body{max-height:150px;overflow-y:auto;
  font-family:ui-monospace,monospace;font-size:11.5px;line-height:1.6;
  padding:8px 10px;background:var(--ux-surface-muted);
  border:1px solid var(--ux-border-soft);border-radius:var(--ux-radius);
  white-space:pre-wrap;word-break:break-all;margin-top:4px}
.ux-adv{margin-top:8px}
.ux-adv>summary{font-size:var(--ux-fs-note);color:var(--ux-muted);
  cursor:pointer;min-height:32px;display:flex;align-items:center;gap:5px}
.ux-adv>summary:focus-visible{outline:2px solid var(--ux-accent);
  outline-offset:2px}
`;

/**
 * 统一图标集：24 网格、线宽 1.8、圆角端点/连接，currentColor。
 * 只放路径内层，icon() 包成完整 svg（16/20 两档）。
 */
export const UX_ICON_PATHS: Record<string, string> = {
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  "chevron-down": '<path d="m6 9 6 6 6-6"/>',
  home: '<path d="M4 11.5 12 4l8 7.5"/><path d="M6.5 9.5V20h11V9.5"/>',
  play: '<path d="M7 5.5v13l11-6.5z"/>',
  pen: '<path d="M4 20l1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L8 19z"/><path d="m14.5 6.5 3 3"/>',
  layers: '<path d="m12 4 8.5 4.5L12 13 3.5 8.5z"/><path d="m4.5 13 7.5 4 7.5-4"/>',
  cursor: '<path d="M6 4l13 8-7.5 1.5L8 21z"/>',
  point: '<circle cx="12" cy="12" r="3.2"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/>',
  line: '<circle cx="5" cy="18" r="2"/><circle cx="12" cy="8" r="2"/><circle cx="19" cy="14" r="2"/><path d="m6.5 16 4-6M13.8 9.3l3.4 3"/>',
  polygon: '<path d="M12 4 20 9l-3 10H7L4 9z"/><circle cx="12" cy="4" r="1.4"/><circle cx="20" cy="9" r="1.4"/><circle cx="4" cy="9" r="1.4"/>',
  undo: '<path d="M8.5 6 4.5 10l4 4"/><path d="M4.5 10H15a5 5 0 0 1 0 10h-3"/>',
  redo: '<path d="m15.5 6 4 4-4 4"/><path d="M19.5 10H9a5 5 0 0 0 0 10h3"/>',
  save: '<path d="M5 4h11l3 3v13H5z"/><path d="M8 4v5h8V4M8 20v-6h8v6"/>',
  publish: '<path d="M12 16V4"/><path d="m6.5 9.5 5.5-5.5 5.5 5.5"/><path d="M4 20h16"/>',
  key: '<circle cx="8" cy="15" r="4.5"/><path d="m11.2 11.8 8.3-8.3M16 7l3 3M13.5 9.5l2.5 2.5"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  alert: '<path d="M12 4 21 20H3z"/><path d="M12 10v4.5"/><circle cx="12" cy="17.2" r=".4" fill="currentColor"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5"/><circle cx="12" cy="8" r=".4" fill="currentColor"/>',
  "box-select": '<rect x="4" y="4" width="16" height="16" rx="2" stroke-dasharray="4 3"/><circle cx="12" cy="12" r="2"/>',
  trash: '<path d="M4.5 6.5h15M9.5 6V4h5v2M6.5 6.5l1 13h9l1-13M10 10.5v6M14 10.5v6"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 3.5V8h-4.5"/>',
  download: '<path d="M12 4v11"/><path d="m6.5 10.5 5.5 5.5 5.5-5.5"/><path d="M4 20h16"/>',
  upload: '<path d="M12 15V4"/><path d="m6.5 9.5 5.5-5.5 5.5 5.5"/><path d="M4 20h16"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
  "eye-off": '<path d="M4 4l16 16"/><path d="M9.9 6.2A9.6 9.6 0 0 1 12 6c6 0 9.5 6 9.5 6a17.6 17.6 0 0 1-3.3 3.7M6 8.5A16.9 16.9 0 0 0 2.5 12S6 18 12 18c1.2 0 2.3-.2 3.3-.6"/>',
  cube: '<path d="m12 3.5 8 4.5v8l-8 4.5-8-4.5V8z"/><path d="m4 8 8 4.5L20 8M12 12.5v8"/>',
  mountain: '<path d="m3 19 6-10 4 5.5L16 10l5 9z"/><circle cx="17.5" cy="5.5" r="1.8"/>',
  map: '<path d="M9 4 3.5 6v14L9 18l6 2 5.5-2V4L15 6z"/><path d="M9 4v14M15 6v14"/>',
  puzzle: '<path d="M9.5 4.5a2.3 2.3 0 1 1 4.6.6c.1.9.8 1.4 1.9 1.4h3v5h-3a2.3 2.3 0 1 0 0 4.6h3v3.4h-5a2.3 2.3 0 1 0-4.6 0h-4.5v-5h3a2.3 2.3 0 1 0 0-4.6h-3V6.5h3c1.1 0 1.8-.5 1.6-2z"/>',
  sliders: '<path d="M5 7h9M18 7h1M5 12h3M12 12h7M5 17h11M20 17h-1"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="17" r="2"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  route: '<circle cx="6" cy="18" r="2.4"/><circle cx="18" cy="6" r="2.4"/><path d="M6 15.6V12a3 3 0 0 1 3-3h6a3 3 0 0 0 3-3"/>',
  fence: '<path d="M5 20V7l2-2 2 2v13M15 20V7l2-2 2 2v13M3.5 10.5h17M3.5 15.5h17"/>',
  image: '<rect x="3.5" y="5" width="17" height="14" rx="2"/><circle cx="9" cy="10" r="1.8"/><path d="m4.5 17 5-4.5 3.5 3 3-2.5 3.5 3"/>',
  database: '<ellipse cx="12" cy="5.5" rx="7.5" ry="2.8"/><path d="M4.5 5.5v13c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8v-13"/><path d="M4.5 12c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8"/>',
  grid: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 9.3h16M4 14.7h16M9.3 4v16M14.7 4v16"/>',
  camera: '<path d="M4 8h3l2-2.5h6L17 8h3v11H4z"/><circle cx="12" cy="13" r="3.4"/>',
  "arrow-right": '<path d="M4 12h15"/><path d="m13.5 6 6 6-6 6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
  gauge: '<path d="M4.5 19a9 9 0 1 1 15 0"/><path d="m12 14 4-5"/><circle cx="12" cy="14" r="1.3"/>',
  ruler: '<rect x="3" y="9" width="18" height="6.5" rx="1.5" transform="rotate(-18 12 12)"/><path d="m8 8.2 1 2M12 6.9l1 2M16 5.6l1 2"/>',
  compass: '<circle cx="12" cy="12" r="8.5"/><path d="m15.5 8.5-2 5-5 2 2-5z"/>',
  building: '<path d="M5 20V5.5h9V20M14 10h5v10M3.5 20h17"/><path d="M8 9h3M8 13h3M8 17h3"/>',
  template: '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="5" cy="6" r=".6" fill="currentColor"/><circle cx="5" cy="12" r=".6" fill="currentColor"/><circle cx="5" cy="18" r=".6" fill="currentColor"/>',
  columns: '<rect x="4" y="5" width="7" height="14" rx="1.5"/><rect x="13" y="5" width="7" height="14" rx="1.5"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',
};

/** 生成一个统一风格图标（size 只用 16/20 两档）。 */
export function uxIcon(name: string, size: 16 | 20 = 16): string {
  const inner = UX_ICON_PATHS[name] ?? UX_ICON_PATHS.info;
  return `<svg class="ux-icon" width="${size}" height="${size}" ` +
    `viewBox="0 0 24 24" fill="none" stroke="currentColor" ` +
    `stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" ` +
    `aria-hidden="true" focusable="false">${inner}</svg>`;
}

/**
 * 给静态 HTML 里带 data-icon 的元素注入图标（幂等：已注入不重复）。
 * data-icon-size="20" 用大档，缺省 16。
 */
export function hydrateUxIcons(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>("[data-icon]").forEach((el) => {
    if (el.dataset.iconDone) return;
    const size = el.dataset.iconSize === "20" ? 20 : 16;
    el.insertAdjacentHTML("afterbegin", uxIcon(el.dataset.icon!, size));
    el.dataset.iconDone = "1";
  });
}

// ---------- 「下一步」引导状态机（纯函数，页面负责渲染与点击直达） ----------

export interface NextStep {
  /** 阶段 id（页面据此决定点击动作）。 */
  id: string;
  /** 引导文案（日常语言）。 */
  text: string;
  /** 主按钮文案。 */
  actionLabel: string;
  /** 主按钮图标名。 */
  icon: string;
}

export interface EditorGuideState {
  /** 是否已填访问密钥。 */
  hasKey: boolean;
  /** 连接确认结果：idle 未确认 / ok 已连接 / err 失败。 */
  conn: "idle" | "ok" | "err";
  /** 是否已选择图层。 */
  hasLayer: boolean;
  /** 未保存修改数。 */
  dirtyCount: number;
  /** 刚保存成功、尚未发布。 */
  savedAwaitingPublish: boolean;
  /** 正在绘制（线/面落点中或已进入绘制模式）。 */
  drawing: boolean;
}

/**
 * 编辑器下一步：未连接→填密钥；已连接未选图层→新建/选择；
 * 已选→开始绘制；有未保存→保存；已保存→发布。
 */
export function editorNextStep(state: EditorGuideState): NextStep {
  if (!state.hasKey || state.conn === "err") {
    return {
      id: "connect", icon: "key", actionLabel: "填写访问密钥",
      text: state.conn === "err" && state.hasKey
        ? "密钥没通过验证，检查后重新保存即可继续。"
        : "先填入访问密钥连接服务，之后就能新建图层、在地图上绘制。",
    };
  }
  if (state.conn !== "ok") {
    return {
      id: "connecting", icon: "refresh", actionLabel: "查看连接状态",
      text: "正在确认密钥是否可用，稍等一下。",
    };
  }
  if (!state.hasLayer) {
    return {
      id: "layer", icon: "layers", actionLabel: "新建或选择图层",
      text: "已连接。新建一个图层（或从列表选已有的），然后就能开始绘制。",
    };
  }
  if (state.dirtyCount > 0) {
    return {
      id: "save", icon: "save", actionLabel: "保存到服务器",
      text: `有 ${state.dirtyCount} 处修改还没保存，保存后其他人刷新就能看到。`,
    };
  }
  if (state.savedAwaitingPublish) {
    return {
      id: "publish", icon: "publish", actionLabel: "发布这一版",
      text: "已保存。发布后会生成一个固定版本，之后可以随时回到这一版。",
    };
  }
  if (state.drawing) {
    return {
      id: "drawing", icon: "pen", actionLabel: "回到绘制区",
      text: "在地图上点击落点；线和面双击或点「完成绘制」收尾。",
    };
  }
  return {
    id: "draw", icon: "pen", actionLabel: "开始绘制",
    text: "图层已就绪，选画点、画线或画面，在地图上添加内容。",
  };
}

export interface DemoGuideState {
  /** 已启用工具数。 */
  enabledTools: number;
  /** 当前视图：2d / 3d。 */
  viewMode: "2d" | "3d";
}

/** 演示页下一步：勾选工具试用 → 切三维 → 去编辑器自己画。 */
export function demoNextStep(state: DemoGuideState): NextStep {
  if (state.viewMode === "3d") {
    return {
      id: "terrain", icon: "mountain", actionLabel: "飞到黄山看地形",
      text: "正在三维视图。可以飞到黄山看真实地形，或去编辑器自己绘制图层。",
    };
  }
  if (state.enabledTools > 0) {
    return {
      id: "3d", icon: "cube", actionLabel: "切到三维看看",
      text: `已启用 ${state.enabledTools} 个工具，在地图上试试效果；下一步可以切三维，或去编辑器自己画。`,
    };
  }
  return {
    id: "tools", icon: "puzzle", actionLabel: "勾选一个工具试用",
    text: "先在右侧勾选一个工具（比如测量、鹰眼）看看效果，也可以直接切三维或去编辑器。",
  };
}
