/**
 * 共享 UX 基础（demo/editor 共用同一套，避免两页漂移）：
 * - 设计令牌 CSS 变量（颜色/边框/圆角/间距/字号层级），两页与
 *   插件清单都引用同一组变量，整齐对齐；
 * - 一套内联 SVG 图标：Tabler Icons（MIT，见 LICENSES/README.md）
 *   outline 图标内联路径，地图相关优先取 map 分类（map/map-pin/
 *   route/compass/stack-2/mountain/polygon 等），统一 24 网格、
 *   线宽 2、圆角端点，16/20 两档，同源供给零境外请求；
 * - 工具栏按 shadcn toolbar 样式规范自研 CSS（分组/分隔线/
 *   toggle 按下态/hover/focus 环），不引 React/shadcn 运行时；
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

/* shadcn toolbar 风格（自研 CSS 借样式规范，不引运行时）：
   容器边框+圆角+内边距、分组、分隔线、ghost 按钮、toggle 按下态、
   hover 底色、focus-visible 环。按钮行（.row 只含按钮/标签时）与
   插件清单动作区自动成工具栏，两页同一套令牌。 */
.ux-toolbar,.atc-actions,.row:has(>button):not(:has(>input)):not(:has(>select)):not(:has(>textarea)){
  display:flex;align-items:center;gap:2px;flex-wrap:wrap;
  padding:4px;border:1px solid var(--ux-border);border-radius:var(--ux-radius);
  background:var(--ux-surface);box-shadow:0 1px 2px rgba(16,24,40,.05)}
.ux-toolbar-group{display:inline-flex;align-items:center;gap:2px}
.ux-toolbar-separator{width:1px;align-self:stretch;margin:4px 4px;
  background:var(--ux-border-soft)}
.ux-toolbar button,.atc-actions button,.row:has(>button):not(:has(>input)):not(:has(>select)):not(:has(>textarea))>button{
  border-color:transparent;background:transparent;box-shadow:none}
.ux-toolbar button:hover,.atc-actions button:hover,.row:has(>button):not(:has(>input)):not(:has(>select)):not(:has(>textarea))>button:hover{
  background:var(--ux-surface-hover)}
.ux-toolbar button.active,.ux-toolbar button[aria-pressed="true"],
.row:has(>button)>button.active,.row:has(>button)>button[aria-pressed="true"]{
  background:var(--ux-accent);color:var(--ux-on-accent);border-color:var(--ux-accent)}
.ux-toolbar button:focus-visible,.atc-actions button:focus-visible,
.row:has(>button)>button:focus-visible{
  outline:2px solid var(--ux-accent);outline-offset:1px}
.atc-row[aria-pressed="true"]{border-color:var(--ux-accent);
  background:var(--ux-accent-soft)}
`;

/**
 * 统一图标集：Tabler Icons outline（MIT，@tabler/icons 3.65.0，
 * 构建期只取用到的图标内联，运行时零境外请求；许可声明见
 * LICENSES/README.md）。24 网格、线宽 2、圆角端点/连接，
 * currentColor；只放路径内层，uxIcon() 包成完整 svg（16/20 两档）。
 * 每行注释为 Tabler 图标名，插件图标优先 map 分类。
 */
export const UX_ICON_PATHS: Record<string, string> = {
  menu: '<path d="M4 6l16 0" /><path d="M4 12l16 0" /><path d="M4 18l16 0" />', // tabler:menu-2
  close: '<path d="M18 6l-12 12" /><path d="M6 6l12 12" />', // tabler:x
  "chevron-down": '<path d="M6 9l6 6l6 -6" />', // tabler:chevron-down
  home: '<path d="M5 12l-2 0l9 -9l9 9l-2 0" /><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2 -2v-7" /><path d="M9 21v-6a2 2 0 0 1 2 -2h2a2 2 0 0 1 2 2v6" />', // tabler:home
  play: '<path d="M7 4v16l13 -8l-13 -8" />', // tabler:player-play
  pen: '<path d="M4 20h4l10.5 -10.5a2.828 2.828 0 1 0 -4 -4l-10.5 10.5v4" /><path d="M13.5 6.5l4 4" />', // tabler:pencil
  layers: '<path d="M12 4l-8 4l8 4l8 -4l-8 -4" /><path d="M4 12l8 4l8 -4" /><path d="M4 16l8 4l8 -4" />', // tabler:stack-2
  cursor: '<path d="M3 12l3 0" /><path d="M12 3l0 3" /><path d="M7.8 7.8l-2.2 -2.2" /><path d="M16.2 7.8l2.2 -2.2" /><path d="M7.8 16.2l-2.2 2.2" /><path d="M12 12l9 3l-4 2l-2 4l-3 -9" />', // tabler:click
  point: '<path d="M9 11a3 3 0 1 0 6 0a3 3 0 0 0 -6 0" /><path d="M17.657 16.657l-4.243 4.243a2 2 0 0 1 -2.827 0l-4.244 -4.243a8 8 0 1 1 11.314 0" />', // tabler:map-pin
  line: '<path d="M3 19a2 2 0 1 0 4 0a2 2 0 0 0 -4 0" /><path d="M19 7a2 2 0 1 0 0 -4a2 2 0 0 0 0 4" /><path d="M11 19h5.5a3.5 3.5 0 0 0 0 -7h-8a3.5 3.5 0 0 1 0 -7h4.5" />', // tabler:route
  polygon: '<path d="M10 5a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M17 8a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M3 11a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M13 19a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M6.5 9.5l3.5 -3" /><path d="M14 5.5l3 1.5" /><path d="M18.5 10l-2.5 7" /><path d="M13.5 17.5l-7 -5" />', // tabler:polygon
  undo: '<path d="M9 14l-4 -4l4 -4" /><path d="M5 10h11a4 4 0 1 1 0 8h-1" />', // tabler:arrow-back-up
  redo: '<path d="M15 14l4 -4l-4 -4" /><path d="M19 10h-11a4 4 0 1 0 0 8h1" />', // tabler:arrow-forward-up
  save: '<path d="M6 4h10l4 4v10a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2v-12a2 2 0 0 1 2 -2" /><path d="M10 14a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M14 4l0 4l-6 0l0 -4" />', // tabler:device-floppy
  publish: '<path d="M10 14l11 -11" /><path d="M21 3l-6.5 18a.55 .55 0 0 1 -1 0l-3.5 -7l-7 -3.5a.55 .55 0 0 1 0 -1l18 -6.5" />', // tabler:send
  key: '<path d="M16.555 3.843l3.602 3.602a2.877 2.877 0 0 1 0 4.069l-2.643 2.643a2.877 2.877 0 0 1 -4.069 0l-.301 -.301l-6.558 6.558a2 2 0 0 1 -1.239 .578l-.175 .008h-1.172a1 1 0 0 1 -.993 -.883l-.007 -.117v-1.172a2 2 0 0 1 .467 -1.284l.119 -.13l.414 -.414h2v-2h2v-2l2.144 -2.144l-.301 -.301a2.877 2.877 0 0 1 0 -4.069l2.643 -2.643a2.877 2.877 0 0 1 4.069 0" /><path d="M15 9h.01" />', // tabler:key
  check: '<path d="M5 12l5 5l10 -10" />', // tabler:check
  alert: '<path d="M12 9v4" /><path d="M10.363 3.591l-8.106 13.534a1.914 1.914 0 0 0 1.636 2.871h16.214a1.914 1.914 0 0 0 1.636 -2.87l-8.106 -13.536a1.914 1.914 0 0 0 -3.274 0" /><path d="M12 16h.01" />', // tabler:alert-triangle
  info: '<path d="M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0" /><path d="M12 9h.01" /><path d="M11 12h1v4h1" />', // tabler:info-circle
  "box-select": '<path d="M4.028 13.252l-1.028 -3.252l2 -7l7 5l8 -3l1 9l-9 3l-5.144 -1.255" /><path d="M3 15a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M5 17c0 1.42 .316 2.805 1 4" />', // tabler:lasso-polygon
  trash: '<path d="M4 7l16 0" /><path d="M10 11l0 6" /><path d="M14 11l0 6" /><path d="M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2 -2l1 -12" /><path d="M9 7v-3a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v3" />', // tabler:trash
  refresh: '<path d="M20 11a8.1 8.1 0 0 0 -15.5 -2m-.5 -4v4h4" /><path d="M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4" />', // tabler:refresh
  download: '<path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2" /><path d="M7 11l5 5l5 -5" /><path d="M12 4l0 12" />', // tabler:download
  upload: '<path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2" /><path d="M7 9l5 -5l5 5" /><path d="M12 4l0 12" />', // tabler:upload
  eye: '<path d="M10 12a2 2 0 1 0 4 0a2 2 0 0 0 -4 0" /><path d="M21 12c-2.4 4 -5.4 6 -9 6c-3.6 0 -6.6 -2 -9 -6c2.4 -4 5.4 -6 9 -6c3.6 0 6.6 2 9 6" />', // tabler:eye
  "eye-off": '<path d="M10.585 10.587a2 2 0 0 0 2.829 2.828" /><path d="M16.681 16.673a8.717 8.717 0 0 1 -4.681 1.327c-3.6 0 -6.6 -2 -9 -6c1.272 -2.12 2.712 -3.678 4.32 -4.674m2.86 -1.146a9.055 9.055 0 0 1 1.82 -.18c3.6 0 6.6 2 9 6c-.666 1.11 -1.379 2.067 -2.138 2.87" /><path d="M3 3l18 18" />', // tabler:eye-off
  cube: '<path d="M21 16.008v-8.018a1.98 1.98 0 0 0 -1 -1.717l-7 -4.008a2.016 2.016 0 0 0 -2 0l-7 4.008c-.619 .355 -1 1.01 -1 1.718v8.018c0 .709 .381 1.363 1 1.717l7 4.008a2.016 2.016 0 0 0 2 0l7 -4.008c.619 -.355 1 -1.01 1 -1.718" /><path d="M12 22v-10" /><path d="M12 12l8.73 -5.04" /><path d="M3.27 6.96l8.73 5.04" />', // tabler:cube
  mountain: '<path d="M3 20h18l-6.921 -14.612a2.3 2.3 0 0 0 -4.158 0l-6.921 14.612" /><path d="M7.5 11l2 2.5l2.5 -2.5l2 3l2.5 -2" />', // tabler:mountain
  map: '<path d="M3 7l6 -3l6 3l6 -3v13l-6 3l-6 -3l-6 3v-13" /><path d="M9 4v13" /><path d="M15 7v13" />', // tabler:map
  puzzle: '<path d="M4 7h3a1 1 0 0 0 1 -1v-1a2 2 0 0 1 4 0v1a1 1 0 0 0 1 1h3a1 1 0 0 1 1 1v3a1 1 0 0 0 1 1h1a2 2 0 0 1 0 4h-1a1 1 0 0 0 -1 1v3a1 1 0 0 1 -1 1h-3a1 1 0 0 1 -1 -1v-1a2 2 0 0 0 -4 0v1a1 1 0 0 1 -1 1h-3a1 1 0 0 1 -1 -1v-3a1 1 0 0 1 1 -1h1a2 2 0 0 0 0 -4h-1a1 1 0 0 1 -1 -1v-3a1 1 0 0 1 1 -1" />', // tabler:puzzle
  sliders: '<path d="M12 6a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M4 6l8 0" /><path d="M16 6l4 0" /><path d="M6 12a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M4 12l2 0" /><path d="M10 12l10 0" /><path d="M15 18a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M4 18l11 0" /><path d="M19 18l1 0" />', // tabler:adjustments-horizontal
  clock: '<path d="M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0" /><path d="M12 7v5l3 3" />', // tabler:clock
  route: '<path d="M3 19a2 2 0 1 0 4 0a2 2 0 0 0 -4 0" /><path d="M19 7a2 2 0 1 0 0 -4a2 2 0 0 0 0 4" /><path d="M11 19h5.5a3.5 3.5 0 0 0 0 -7h-8a3.5 3.5 0 0 1 0 -7h4.5" />', // tabler:route
  fence: '<path d="M4 12v4h16v-4l-16 0" /><path d="M6 16v4h4v-4m0 -4v-6l-2 -2l-2 2v6" /><path d="M14 16v4h4v-4m0 -4v-6l-2 -2l-2 2v6" />', // tabler:fence
  image: '<path d="M15 8h.01" /><path d="M3 6a3 3 0 0 1 3 -3h12a3 3 0 0 1 3 3v12a3 3 0 0 1 -3 3h-12a3 3 0 0 1 -3 -3v-12" /><path d="M3 16l5 -5c.928 -.893 2.072 -.893 3 0l5 5" /><path d="M14 14l1 -1c.928 -.893 2.072 -.893 3 0l3 3" />', // tabler:photo
  database: '<path d="M4 6a8 3 0 1 0 16 0a8 3 0 1 0 -16 0" /><path d="M4 6v6a8 3 0 0 0 16 0v-6" /><path d="M4 12v6a8 3 0 0 0 16 0v-6" />', // tabler:database
  grid: '<path d="M4 5a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4" /><path d="M14 5a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4" /><path d="M4 15a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4" /><path d="M14 15a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4" />', // tabler:layout-grid
  camera: '<path d="M5 7h1a2 2 0 0 0 2 -2a1 1 0 0 1 1 -1h6a1 1 0 0 1 1 1a2 2 0 0 0 2 2h1a2 2 0 0 1 2 2v9a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-9a2 2 0 0 1 2 -2" /><path d="M9 13a3 3 0 1 0 6 0a3 3 0 0 0 -6 0" />', // tabler:camera
  "arrow-right": '<path d="M5 12l14 0" /><path d="M13 18l6 -6" /><path d="M13 6l6 6" />', // tabler:arrow-right
  plus: '<path d="M12 5l0 14" /><path d="M5 12l14 0" />', // tabler:plus
  search: '<path d="M3 10a7 7 0 1 0 14 0a7 7 0 1 0 -14 0" /><path d="M21 21l-6 -6" />', // tabler:search
  gauge: '<path d="M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0" /><path d="M11 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" /><path d="M13.41 10.59l2.59 -2.59" /><path d="M7 12a5 5 0 0 1 5 -5" />', // tabler:gauge
  ruler: '<path d="M5 4h14a1 1 0 0 1 1 1v5a1 1 0 0 1 -1 1h-7a1 1 0 0 0 -1 1v7a1 1 0 0 1 -1 1h-5a1 1 0 0 1 -1 -1v-14a1 1 0 0 1 1 -1" /><path d="M4 8l2 0" /><path d="M4 12l3 0" /><path d="M4 16l2 0" /><path d="M8 4l0 2" /><path d="M12 4l0 3" /><path d="M16 4l0 2" />', // tabler:ruler
  compass: '<path d="M8 16l2 -6l6 -2l-2 6l-6 2" /><path d="M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0" /><path d="M12 3l0 2" /><path d="M12 19l0 2" /><path d="M3 12l2 0" /><path d="M19 12l2 0" />', // tabler:compass
  building: '<path d="M3 21l18 0" /><path d="M9 8l1 0" /><path d="M9 12l1 0" /><path d="M9 16l1 0" /><path d="M14 8l1 0" /><path d="M14 12l1 0" /><path d="M14 16l1 0" /><path d="M5 21v-16a2 2 0 0 1 2 -2h10a2 2 0 0 1 2 2v16" />', // tabler:building
  template: '<path d="M5 4h4a1 1 0 0 1 1 1v6a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1v-6a1 1 0 0 1 1 -1" /><path d="M5 16h4a1 1 0 0 1 1 1v2a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1v-2a1 1 0 0 1 1 -1" /><path d="M15 12h4a1 1 0 0 1 1 1v6a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1v-6a1 1 0 0 1 1 -1" /><path d="M15 4h4a1 1 0 0 1 1 1v2a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1v-2a1 1 0 0 1 1 -1" />', // tabler:layout-dashboard
  list: '<path d="M9 6l11 0" /><path d="M9 12l11 0" /><path d="M9 18l11 0" /><path d="M5 6l0 .01" /><path d="M5 12l0 .01" /><path d="M5 18l0 .01" />', // tabler:list
  columns: '<path d="M3 4a1 1 0 0 1 1 -1h16a1 1 0 0 1 1 1v16a1 1 0 0 1 -1 1h-16a1 1 0 0 1 -1 -1v-16" /><path d="M12 3v18" />', // tabler:columns-2
  pause: '<path d="M6 6a1 1 0 0 1 1 -1h2a1 1 0 0 1 1 1v12a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1l0 -12" /><path d="M14 6a1 1 0 0 1 1 -1h2a1 1 0 0 1 1 1v12a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1l0 -12" />', // tabler:player-pause
};

/** 生成一个统一风格图标（size 只用 16/20 两档）。 */
export function uxIcon(name: string, size: 16 | 20 = 16): string {
  const inner = UX_ICON_PATHS[name] ?? UX_ICON_PATHS.info;
  return `<svg class="ux-icon" width="${size}" height="${size}" ` +
    `viewBox="0 0 24 24" fill="none" stroke="currentColor" ` +
    `stroke-width="2" stroke-linecap="round" stroke-linejoin="round" ` +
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
