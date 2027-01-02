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

/* 浮动控件（.maplibregl-ctrl）统一 shadcn toolbar 风格：原生
   缩放/罗盘/定位/全屏与 12 插件弹出的控件组同一套边框圆角、
   分隔线、ghost 按钮、按下态与 focus 环；按钮图标由
   decorateMapControls() 全部换成 Tabler outline SVG，第三方
   自带背景图/图标字体在此清零，零境外请求。 */
.maplibregl-ctrl-group{
  border:1px solid var(--ux-border);border-radius:var(--ux-radius);
  background:var(--ux-surface);box-shadow:0 1px 2px rgba(16,24,40,.08);
  overflow:hidden}
.maplibregl-ctrl-group button{
  display:inline-flex;align-items:center;justify-content:center;gap:4px;
  min-width:36px;min-height:36px;padding:4px 6px;white-space:nowrap;
  flex:none;
  border:0;background:transparent;color:var(--ux-ink);cursor:pointer;
  font-size:var(--ux-fs-note)}
.maplibregl-ctrl-group button+button{
  border-top:1px solid var(--ux-border-soft)}
.maplibregl-ctrl-group button:hover{background:var(--ux-surface-hover)}
.maplibregl-ctrl-group button:focus-visible{
  outline:2px solid var(--ux-accent);outline-offset:-2px}
.maplibregl-ctrl-group button.active,
.maplibregl-ctrl-group button[aria-pressed="true"]{
  background:var(--ux-accent);color:var(--ux-on-accent)}
.maplibregl-ctrl-group button:disabled{opacity:.45;cursor:not-allowed}
.maplibregl-ctrl button .maplibregl-ctrl-icon{
  background-image:none!important;display:inline-flex;
  align-items:center;justify-content:center;width:auto;height:auto}
.maplibregl-ctrl button .ux-icon{margin-right:0}
.maplibregl-ctrl-scale{
  border:1px solid var(--ux-border);border-top:0;
  border-radius:0 0 var(--ux-radius-sm) var(--ux-radius-sm);
  background:rgba(255,255,255,.85);color:var(--ux-ink);
  font-size:var(--ux-fs-badge);padding:1px 5px}
.maplibregl-ctrl-attrib{
  border-radius:var(--ux-radius-sm);background:rgba(255,255,255,.85);
  color:var(--ux-muted);font-size:var(--ux-fs-badge)}
.maplibregl-ctrl-attrib-button{background-image:none!important;
  display:inline-flex;align-items:center;justify-content:center;
  color:var(--ux-muted);cursor:pointer}
.maplibregl-ctrl-attrib-button:focus-visible{
  outline:2px solid var(--ux-accent);outline-offset:1px}
/* 对比滑杆手柄：清第三方背景图，Tabler 图标居中 */
.maplibregl-compare .compare-swiper-vertical,
.maplibregl-compare .compare-swiper-horizontal{
  background-image:none!important;background-color:var(--ux-accent);
  display:flex;align-items:center;justify-content:center;color:#fff;
  width:44px;height:44px;left:-22px;margin:-22px 1px 0;
  border:2px solid #fff;box-shadow:0 1px 4px rgba(16,24,40,.35)}
.maplibregl-compare .compare-swiper-horizontal{left:50%}
/* 样式切换条目：选中态用边框/底色，不用字符对勾 */
.style-switcher-item{border-radius:var(--ux-radius-sm)!important}
.style-switcher-item.selected{
  border-color:var(--ux-accent)!important;background:var(--ux-accent-soft)}
.style-switcher-item.selected::after{display:none!important}
.style-switcher-item:focus-visible{
  outline:2px solid var(--ux-accent);outline-offset:1px}
/* 导出弹窗图标按钮与图例关闭/折叠：同令牌 */
.gl-export-dialog button:focus-visible,
.maplibregl-legend-close-button:focus-visible,
.maplibregl-legend-group-collapse:focus-visible{
  outline:2px solid var(--ux-accent);outline-offset:1px}
.gl-export-icon{display:inline-flex;align-items:center;
  justify-content:center;color:var(--ux-ink)}
.maplibregl-legend-close-button,.maplibregl-legend-group-collapse{
  display:inline-flex;align-items:center;justify-content:center;
  background-image:none!important;color:var(--ux-ink);cursor:pointer}
/* 图例弹出层单框单关闭（主人实测双关闭/双边框修复）：库自带
   ::before mask 图标与 decorateMapControls 注入的 Tabler 图标
   并存成两个 X，关掉 mask 只留 Tabler；面板本体 .maplibregl-
   legend-list 是玻璃卡，外层 .maplibregl-ctrl-group 又带一层
   边框/阴影/圆角，展开时剥掉外层只留玻璃卡一层（收起时只剩
   开关按钮，外层边框保留）。同类 style-switcher 容器同处理。 */
.maplibregl-legend-close-button::before,
.maplibregl-legend-group-collapse::before,
.maplibregl-legend-style-button::before{
  content:none!important;display:none!important}
.maplibregl-ctrl-group:has(> .maplibregl-legend-list[style*="block"]){
  border:0;background:transparent;box-shadow:none;border-radius:0;
  overflow:visible}
.maplibregl-legend-list{margin:0!important;padding:10px 12px 12px;
  min-width:190px;box-sizing:border-box}
.maplibregl-legend-title-label{margin:0 44px 6px 0!important;
  padding-right:0!important;font-size:var(--ux-fs-section)!important;
  color:var(--ux-glass-ink)!important;line-height:40px}
.maplibregl-legend-list .maplibregl-legend-close-button{
  top:4px;right:4px;width:40px;height:40px;min-width:40px;
  min-height:40px;border-radius:999px}
.maplibregl-legend-list .maplibregl-legend-close-button:hover{
  background:rgba(37,99,235,.12)}
.maplibregl-legend-group-collapse,.maplibregl-legend-style-button{
  width:32px;height:32px;min-width:32px;min-height:32px;
  border-radius:8px}
.maplibregl-legend-switcher{background-image:none!important}
/* 图例显隐眼睛换 Tabler eye/eye-off（库 mask 变量覆盖） */
.maplibregl-legend-list{
  --maplibregl-legend-icon-visible:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M10 12a2 2 0 1 0 4 0a2 2 0 1 0 -4 0'/%3E%3Cpath d='M21 12c-2.4 4 -5.4 6 -9 6c-3.6 0 -6.6 -2 -9 -6c2.4 -4 5.4 -6 9 -6c3.6 0 6.6 2 9 6'/%3E%3C/svg%3E");
  --maplibregl-legend-icon-hidden:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M10.585 10.587a2 2 0 0 0 2.829 2.828'/%3E%3Cpath d='M16.681 16.673a8.717 8.717 0 0 1 -4.681 1.327c-3.6 0 -6.6 -2 -9 -6c1.272 -2.12 2.712 -3.678 4.32 -4.674m2.86 -1.146a9.055 9.055 0 0 1 1.82 -.18c3.6 0 6.6 2 9 6c-.666 1.11 -1.379 2.067 -2.138 2.87'/%3E%3Cpath d='M3 3l18 18'/%3E%3C/svg%3E")}
.maplibregl-legend-onlyRendered{display:flex;align-items:center;gap:6px;
  min-height:32px;font-size:var(--ux-fs-note);color:var(--ux-glass-muted)}
.maplibregl-legend-tree{margin:2px 0 0;padding:0;list-style:none}
.maplibregl-legend-row{display:flex;align-items:center;gap:6px;
  min-height:32px;font-size:var(--ux-fs-body)}
.maplibregl-footprint-handle{
  display:flex;align-items:center;justify-content:center;
  color:var(--ux-accent)}

/* 玻璃拟态浮动卡片（借鉴帖子视频的弹出层样式语言）：半透明玻璃底
   + backdrop 模糊、16px 圆角、柔和阴影、浮于地图之上；出现/切换
   平滑动效，reduced-motion 全降级；深色由 [data-ux-theme="dark"]
   （昼夜滑杆夜间档）切换。新增 POI/路线/图层卡与既有弹出层
   （popup/图例/导出弹窗/面板型控件）同一套。 */
:root{--ux-glass-bg:rgba(255,255,255,.78);--ux-glass-border:rgba(255,255,255,.65);
  --ux-glass-ink:#111827;--ux-glass-muted:#5b6472;
  --ux-glass-shadow:0 12px 32px rgba(15,23,42,.18),0 2px 8px rgba(15,23,42,.10);
  --ux-glass-radius:16px}
[data-ux-theme="dark"]{--ux-glass-bg:rgba(15,23,42,.72);
  --ux-glass-border:rgba(148,163,184,.35);--ux-glass-ink:#f1f5f9;
  --ux-glass-muted:#a8b3c2;
  --ux-glass-shadow:0 12px 32px rgba(0,0,0,.45),0 2px 8px rgba(0,0,0,.35)}
@keyframes ux-glass-in{from{opacity:0;transform:translateY(8px) scale(.98)}
  to{opacity:1;transform:none}}
.ux-glass,.maplibregl-popup-content,.gl-export-dialog,
.maplibregl-legend-list,[data-atlas-tool].maplibregl-ctrl-group,
.style-switcher-container,
.maplibregl-ctrl-group:has(> .style-switcher-list){
  background:var(--ux-glass-bg)!important;color:var(--ux-glass-ink);
  border:1px solid var(--ux-glass-border)!important;
  border-radius:var(--ux-glass-radius)!important;
  box-shadow:var(--ux-glass-shadow)!important;
  backdrop-filter:blur(14px) saturate(1.4);
  -webkit-backdrop-filter:blur(14px) saturate(1.4);
  animation:ux-glass-in .28s cubic-bezier(.22,.9,.3,1)}
.ux-glass{padding:12px 14px;font-size:var(--ux-fs-body);max-width:min(340px,86vw)}
.ux-glass h3{margin:0 0 4px;font-size:var(--ux-fs-section);
  display:flex;align-items:center;gap:6px}
.ux-glass .ux-glass-note{color:var(--ux-glass-muted);
  font-size:var(--ux-fs-note);line-height:1.5;margin:4px 0}
.ux-glass button{min-height:40px;padding:6px 12px;border-radius:10px;
  border:1px solid var(--ux-glass-border);background:rgba(255,255,255,.35);
  color:var(--ux-glass-ink);cursor:pointer;font-size:var(--ux-fs-body);
  display:inline-flex;align-items:center;gap:5px;
  transition:background .18s,transform .18s}
[data-ux-theme="dark"] .ux-glass button{background:rgba(255,255,255,.08)}
.ux-glass button:hover{transform:translateY(-1px)}
.ux-glass button.active,.ux-glass button[aria-pressed="true"]{
  background:var(--ux-accent);color:var(--ux-on-accent);border-color:var(--ux-accent)}
.ux-glass button:focus-visible,.ux-glass input:focus-visible{
  outline:2px solid var(--ux-accent);outline-offset:2px}
.ux-glass button:disabled{opacity:.45;cursor:not-allowed}
.ux-chip-row{display:flex;gap:6px;flex-wrap:wrap;margin:8px 0}
.ux-chip{min-height:40px;padding:6px 12px;border-radius:var(--ux-radius-pill)!important}
.ux-glass input[type="text"],.ux-glass input[type="search"]{
  min-height:40px;width:100%;padding:6px 12px;border-radius:10px;
  border:1px solid var(--ux-glass-border);background:rgba(255,255,255,.55);
  color:var(--ux-glass-ink);font-size:var(--ux-fs-body)}
[data-ux-theme="dark"] .ux-glass input[type="text"],
[data-ux-theme="dark"] .ux-glass input[type="search"]{
  background:rgba(255,255,255,.08)}
.ux-glass input[type="range"]{width:100%;min-height:40px;accent-color:var(--ux-accent)}
.ux-poi-list{max-height:38vh;overflow-y:auto;display:flex;
  flex-direction:column;gap:6px;margin-top:8px}
.ux-poi-item{display:flex;align-items:center;gap:8px;width:100%;
  text-align:left;justify-content:flex-start}
.ux-poi-item .ux-poi-meta{margin-left:auto;color:var(--ux-glass-muted);
  font-size:var(--ux-fs-note);white-space:nowrap}
.ux-glass .ux-switch-row{display:flex;align-items:center;gap:8px;
  min-height:40px;cursor:pointer}
.ux-glass .ux-switch-row input{width:18px;height:18px;accent-color:var(--ux-accent)}
.maplibregl-popup-tip{border-top-color:var(--ux-glass-bg)!important;
  border-bottom-color:var(--ux-glass-bg)!important}
@media (prefers-reduced-motion:reduce){
  .ux-glass,.maplibregl-popup-content,.gl-export-dialog,
  .maplibregl-legend-list,[data-atlas-tool].maplibregl-ctrl-group,
  .style-switcher-container,
  .maplibregl-ctrl-group:has(> .style-switcher-list){animation:none}
  .ux-glass button{transition:none}
  .ux-glass button:hover{transform:none}}

/* 弹出层交互范式：地图底部浮动 dock（shadcn toolbar 分组/分隔线）
   点工具弹出玻璃卡片在卡内操作，关闭回地图；侧栏退为可收起的
   次要入口。移动端 dock 横滚、卡片近全宽底部抽屉式。 */
.maplibregl-canvas-container{z-index:0}
.deck-widget-container{z-index:0!important}
.maplibregl-control-container{position:absolute;inset:0;z-index:3;pointer-events:none}
.maplibregl-control-container>*{pointer-events:auto}
.ux-dock{position:absolute;left:50%;transform:translateX(-50%);
  bottom:14px;z-index:6;display:flex;align-items:center;gap:2px;
  max-width:calc(100% - 16px);overflow-x:auto;padding:5px;
  border-radius:999px;background:var(--ux-glass-bg);
  border:1px solid var(--ux-glass-border);box-shadow:var(--ux-glass-shadow);
  backdrop-filter:blur(14px) saturate(1.4);
  -webkit-backdrop-filter:blur(14px) saturate(1.4);
  animation:ux-glass-in .28s cubic-bezier(.22,.9,.3,1)}
.ux-dock button{min-height:44px;padding:7px 13px;border:0;border-radius:999px;
  background:transparent;color:var(--ux-glass-ink);cursor:pointer;
  font-size:var(--ux-fs-body);display:inline-flex;align-items:center;gap:5px;
  white-space:nowrap;transition:background .18s}
.ux-dock button:hover{background:rgba(37,99,235,.12)}
.ux-dock button.active,.ux-dock button[aria-pressed="true"]{
  background:var(--ux-accent);color:var(--ux-on-accent)}
.ux-dock button:focus-visible{outline:2px solid var(--ux-accent);outline-offset:1px}
.ux-dock .ux-dock-sep{width:1px;align-self:stretch;margin:5px 3px;
  background:var(--ux-glass-border);flex:none}
.ux-card-close{position:absolute;top:6px;right:6px;width:40px;height:40px;
  min-height:40px!important;padding:0!important;border-radius:999px!important;
  display:inline-flex;align-items:center;justify-content:center}
/* 纯图标按钮（绘制编辑等工具栏，主人要求图标文字不叠加）：
   只显示 Tabler 图标，文字进 tooltip——悬停/键盘聚焦/长按
   （:active）显示，aria-label/title 同步保留无障碍与原生提示
   （hydrateIconButtons 悬停时临时摘 title 防双 tooltip）。 */
.ux-icon-btn{position:relative;display:inline-flex;align-items:center;
  justify-content:center;width:40px;height:40px;min-width:40px;
  min-height:40px;padding:0!important;flex:none}
.ux-icon-btn .ux-icon{margin-right:0}
.maplibregl-ctrl-group button.ux-icon-btn{width:40px;height:40px;
  min-width:40px;min-height:40px;padding:0}
.ux-icon-btn .ux-tip{position:absolute;left:50%;top:calc(100% + 8px);
  transform:translate(-50%,-4px);padding:4px 9px;border-radius:8px;
  background:rgba(17,24,39,.92);color:#fff;font-size:var(--ux-fs-note);
  line-height:1.4;white-space:nowrap;pointer-events:none;opacity:0;
  visibility:hidden;transition:opacity .15s,transform .15s;z-index:30}
.ux-icon-btn:hover .ux-tip,.ux-icon-btn:focus-visible .ux-tip,
.ux-icon-btn:active .ux-tip{opacity:1;visibility:visible;
  transform:translate(-50%,0)}
[data-atlas-tool="draw"].maplibregl-ctrl-group,
[data-atlas-tool="route-snapper"].maplibregl-ctrl-group{overflow:visible}
[data-atlas-tool="minimap"] .ux-tip{left:auto;right:0;
  transform:translate(0,-4px)}
[data-atlas-tool="minimap"] .ux-icon-btn:hover .ux-tip,
[data-atlas-tool="minimap"] .ux-icon-btn:focus-visible .ux-tip,
[data-atlas-tool="minimap"] .ux-icon-btn:active .ux-tip{
  transform:translate(0,0)}
@media (prefers-reduced-motion:reduce){
  .ux-icon-btn .ux-tip{transition:none}}
.ux-glass{position:relative}
.ux-popup-card{position:absolute;z-index:6;left:12px;bottom:74px;
  animation:ux-glass-in .28s cubic-bezier(.22,.9,.3,1)}
@media (max-width:760px){
  .ux-dock{bottom:8px;left:8px;right:8px;transform:none}
  .ux-popup-card{left:8px;right:8px;bottom:66px;max-width:none}
  .maplibregl-ctrl-top-left .ux-glass,.maplibregl-ctrl-top-right .ux-glass{
    max-width:calc(100vw - 70px)}}
@media (prefers-reduced-motion:reduce){
  .ux-dock,.ux-popup-card{animation:none}.ux-dock button{transition:none}}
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
  "zoom-in": '<path d="M3 10a7 7 0 1 0 14 0a7 7 0 1 0 -14 0" /><path d="M7 10l6 0" /><path d="M10 7l0 6" /><path d="M21 21l-6 -6" />', // tabler:zoom-in
  "zoom-out": '<path d="M3 10a7 7 0 1 0 14 0a7 7 0 1 0 -14 0" /><path d="M7 10l6 0" /><path d="M21 21l-6 -6" />', // tabler:zoom-out
  "current-location": '<path d="M9 12a3 3 0 1 0 6 0a3 3 0 1 0 -6 0" /><path d="M4 12a8 8 0 1 0 16 0a8 8 0 1 0 -16 0" /><path d="M12 2l0 2" /><path d="M12 20l0 2" /><path d="M20 12l2 0" /><path d="M2 12l2 0" />', // tabler:current-location
  maximize: '<path d="M4 8v-2a2 2 0 0 1 2 -2h2" /><path d="M4 16v2a2 2 0 0 0 2 2h2" /><path d="M16 4h2a2 2 0 0 1 2 2v2" /><path d="M16 20h2a2 2 0 0 0 2 -2v-2" />', // tabler:maximize
  minimize: '<path d="M15 19v-2a2 2 0 0 1 2 -2h2" /><path d="M15 5v2a2 2 0 0 0 2 2h2" /><path d="M5 15h2a2 2 0 0 1 2 2v2" /><path d="M5 9h2a2 2 0 0 0 2 -2v-2" />', // tabler:minimize
  shape: '<path d="M3 5a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M17 5a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M3 19a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M17 19a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M5 7l0 10" /><path d="M7 5l10 0" /><path d="M7 19l10 0" /><path d="M19 7l0 10" />', // tabler:shape
  "skip-back": '<path d="M20 5v14l-12 -7l12 -7" /><path d="M4 5l0 14" />', // tabler:player-skip-back
  "skip-forward": '<path d="M4 5v14l12 -7l-12 -7" /><path d="M20 5l0 14" />', // tabler:player-skip-forward
  sun: '<path d="M8 12a4 4 0 1 0 8 0a4 4 0 1 0 -8 0" /><path d="M3 12h1m8 -9v1m8 8h1m-9 8v1m-6.4 -15.4l.7 .7m12.1 -.7l-.7 .7m0 11.4l.7 .7m-12.1 -.7l-.7 .7" />', // tabler:sun
  moon: '<path d="M12 3c.132 0 .263 0 .393 0a7.5 7.5 0 0 0 7.92 12.446a9 9 0 1 1 -8.313 -12.454l0 .008" />', // tabler:moon
  eraser: '<path d="M19 20h-10.5l-4.21 -4.3a1 1 0 0 1 0 -1.41l10 -10a1 1 0 0 1 1.41 0l5 5a1 1 0 0 1 0 1.41l-9.2 9.3" /><path d="M18 13.3l-6.3 -6.3" />', // tabler:eraser
  "arrows-horizontal": '<path d="M7 8l-4 4l4 4" /><path d="M17 8l4 4l-4 4" /><path d="M3 12l18 0" />', // tabler:arrows-horizontal
  rotate: '<path d="M4.05 11a8 8 0 1 1 .5 4m-.5 5v-5h5" />', // tabler:rotate-clockwise
  crop: '<path d="M8 5v10a1 1 0 0 0 1 1h10" /><path d="M5 8h10a1 1 0 0 1 1 1v10" />', // tabler:crop
  file: '<path d="M14 3v4a1 1 0 0 0 1 1h4" /><path d="M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2" />', // tabler:file
  "autofit-width": '<path d="M4 12v-6a2 2 0 0 1 2 -2h12a2 2 0 0 1 2 2v6" /><path d="M10 18h-7" /><path d="M21 18h-7" /><path d="M6 15l-3 3l3 3" /><path d="M18 15l3 3l-3 3" />', // tabler:arrow-autofit-width
  "autofit-height": '<path d="M12 20h-6a2 2 0 0 1 -2 -2v-12a2 2 0 0 1 2 -2h6" /><path d="M18 14v7" /><path d="M18 3v7" /><path d="M15 18l3 3l3 -3" /><path d="M15 6l3 -3l3 3" />', // tabler:arrow-autofit-height
  rectangle: '<path d="M3 7a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v10a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-10" />', // tabler:rectangle
  "rectangle-vertical": '<path d="M5 5a2 2 0 0 1 2 -2h10a2 2 0 0 1 2 2v14a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2l0 -14" />', // tabler:rectangle-vertical
  vector: '<path d="M3 4a1 1 0 0 1 1 -1h2a1 1 0 0 1 1 1v2a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1l0 -2" /><path d="M17 4a1 1 0 0 1 1 -1h2a1 1 0 0 1 1 1v2a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1l0 -2" /><path d="M17 18a1 1 0 0 1 1 -1h2a1 1 0 0 1 1 1v2a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1l0 -2" /><path d="M3 18a1 1 0 0 1 1 -1h2a1 1 0 0 1 1 1v2a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1l0 -2" /><path d="M5 7l0 10" /><path d="M19 7l0 10" /><path d="M7 5l10 0" /><path d="M7 19l10 0" />', // tabler:vector
  typography: '<path d="M4 20l3 0" /><path d="M14 20l7 0" /><path d="M6.9 15l6.9 0" /><path d="M10.2 6.3l5.8 13.7" /><path d="M5 20l6 -16l2 0l7 16" />', // tabler:typography
  palette: '<path d="M12 21a9 9 0 0 1 0 -18c4.97 0 9 3.582 9 8c0 1.06 -.474 2.078 -1.318 2.828c-.844 .75 -1.989 1.172 -3.182 1.172h-2.5a2 2 0 0 0 -1 3.75a1.3 1.3 0 0 1 -1 2.25" /><path d="M7.5 10.5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" /><path d="M11.5 7.5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" /><path d="M15.5 10.5a1 1 0 1 0 2 0a1 1 0 1 0 -2 0" />', // tabler:palette
  resize: '<path d="M4 11v8a1 1 0 0 0 1 1h8m-9 -14v-1a1 1 0 0 1 1 -1h1m5 0h2m5 0h1a1 1 0 0 1 1 1v1m0 5v2m0 5v1a1 1 0 0 1 -1 1h-1" /><path d="M4 12h7a1 1 0 0 1 1 1v7" />', // tabler:resize
  copyright: '<path d="M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0" /><path d="M14 9.75a3.016 3.016 0 0 0 -4.163 .173a2.993 2.993 0 0 0 0 4.154a3.016 3.016 0 0 0 4.163 .173" />', // tabler:copyright
  "file-text": '<path d="M14 3v4a1 1 0 0 0 1 1h4" /><path d="M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2" /><path d="M9 9l1 0" /><path d="M9 13l6 0" /><path d="M9 17l6 0" />', // tabler:file-text
  "file-upload": '<path d="M14 3v4a1 1 0 0 0 1 1h4" /><path d="M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2" /><path d="M12 11v6" /><path d="M9.5 13.5l2.5 -2.5l2.5 2.5" />', // tabler:file-upload
  "ruler-measure": '<path d="M19.875 12c.621 0 1.125 .512 1.125 1.143v5.714c0 .631 -.504 1.143 -1.125 1.143h-15.875a1 1 0 0 1 -1 -1v-5.857c0 -.631 .504 -1.143 1.125 -1.143h15.75" /><path d="M9 12v2" /><path d="M6 12v3" /><path d="M12 12v3" /><path d="M18 12v3" /><path d="M15 12v2" /><path d="M3 3v4" /><path d="M3 5h18" /><path d="M21 3v4" />', // tabler:ruler-measure
  hexagon: '<path d="M19.875 6.27a2.225 2.225 0 0 1 1.125 1.948v7.284c0 .809 -.443 1.555 -1.158 1.948l-6.75 4.27a2.269 2.269 0 0 1 -2.184 0l-6.75 -4.27a2.225 2.225 0 0 1 -1.158 -1.948v-7.285c0 -.809 .443 -1.554 1.158 -1.947l6.75 -3.98a2.33 2.33 0 0 1 2.25 0l6.75 3.98h-.033" />', // tabler:hexagon
  "chart-bar": '<path d="M3 13a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v6a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -6" /><path d="M15 9a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v10a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -10" /><path d="M9 5a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v14a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -14" /><path d="M4 20h14" />', // tabler:chart-bar
  coffee: '<path d="M3 14c.83 .642 2.077 1.017 3.5 1c1.423 .017 2.67 -.358 3.5 -1c.83 -.642 2.077 -1.017 3.5 -1c1.423 -.017 2.67 .358 3.5 1" /><path d="M8 3a2.4 2.4 0 0 0 -1 2a2.4 2.4 0 0 0 1 2" /><path d="M12 3a2.4 2.4 0 0 0 -1 2a2.4 2.4 0 0 0 1 2" /><path d="M3 10h14v5a6 6 0 0 1 -6 6h-2a6 6 0 0 1 -6 -6v-5" /><path d="M16.746 16.726a3 3 0 1 0 .252 -5.555" />', // tabler:coffee
  bed: '<path d="M5 9a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M22 17v-3h-20" /><path d="M2 8v9" /><path d="M12 14h10v-2a3 3 0 0 0 -3 -3h-7v5" />', // tabler:bed
  utensils: '<path d="M19 3v12h-5c-.023 -3.681 .184 -7.406 5 -12m0 12v6h-1v-3m-10 -14v17m-3 -17v3a3 3 0 1 0 6 0v-3" />', // tabler:tools-kitchen-2
  parking: '<path d="M3 5a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v14a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-14" /><path d="M10 16v-8h2.667c.736 0 1.333 .895 1.333 2s-.597 2 -1.333 2h-2.667" />', // tabler:parking
  charging: '<path d="M18 7l-1 1" /><path d="M14 11h1a2 2 0 0 1 2 2v3a1.5 1.5 0 0 0 3 0v-7l-3 -3" /><path d="M4 20v-14a2 2 0 0 1 2 -2h6a2 2 0 0 1 2 2v14" /><path d="M9 11.5l-1.5 2.5h3l-1.5 2.5" /><path d="M3 20l12 0" /><path d="M4 8l10 0" />', // tabler:charging-pile
  trees: '<path d="M16 5l3 3l-2 1l4 4l-3 1l4 4h-9" /><path d="M15 21l0 -3" /><path d="M8 13l-2 -2" /><path d="M8 12l2 -2" /><path d="M8 21v-13" /><path d="M5.824 16a3 3 0 0 1 -2.743 -3.69a3 3 0 0 1 .304 -4.833a3 3 0 0 1 4.615 -3.707a3 3 0 0 1 4.614 3.707a3 3 0 0 1 .305 4.833a3 3 0 0 1 -2.919 3.695h-4l-.176 -.005" />', // tabler:trees
  walk: '<path d="M11 5a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M7 21l3 -4" /><path d="M16 21l-2 -4l-3 -3l1 -6" /><path d="M6 12l2 -3l4 -1l3 3l3 1" />', // tabler:walk
  car: '<path d="M5 17a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M15 17a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M5 17h-2v-6l2 -5h9l4 5h1a2 2 0 0 1 2 2v4h-2m-4 0h-6m-6 -6h15m-6 0v-5" />', // tabler:car
  bike: '<path d="M2 18a3 3 0 1 0 6 0a3 3 0 0 0 -6 0" /><path d="M16 18a3 3 0 1 0 6 0a3 3 0 0 0 -6 0" /><path d="M12 19v-4l-3 -3l5 -4l2 3h3" /><path d="M13.007 5a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" />', // tabler:bike
  "sun-moon": '<path d="M9.173 14.83a4 4 0 1 1 5.657 -5.657" /><path d="M11.294 12.707l.174 .247a7.5 7.5 0 0 0 8.845 2.492a9 9 0 0 1 -14.671 2.914" /><path d="M3 12h1" /><path d="M12 3v1" /><path d="M5.6 5.6l.7 .7" /><path d="M3 21l18 -18" />', // tabler:sun-moon
  "circle-dashed": '<path d="M8.56 3.69a9 9 0 0 0 -2.92 1.95" /><path d="M3.69 8.56a9 9 0 0 0 -.69 3.44" /><path d="M3.69 15.44a9 9 0 0 0 1.95 2.92" /><path d="M8.56 20.31a9 9 0 0 0 3.44 .69" /><path d="M15.44 20.31a9 9 0 0 0 2.92 -1.95" /><path d="M20.31 15.44a9 9 0 0 0 .69 -3.44" /><path d="M20.31 8.56a9 9 0 0 0 -1.95 -2.92" /><path d="M15.44 3.69a9 9 0 0 0 -3.44 -.69" />', // tabler:circle-dashed
  "map-pin-search": '<path d="M14.916 11.707a3 3 0 1 0 -2.916 2.293" /><path d="M11.991 21.485a1.994 1.994 0 0 1 -1.404 -.585l-4.244 -4.243a8 8 0 1 1 13.651 -5.351" /><path d="M15 18a3 3 0 1 0 6 0a3 3 0 1 0 -6 0" /><path d="M20.2 20.2l1.8 1.8" />', // tabler:map-pin-search
  "north-star": '<path d="M3 12h18" /><path d="M12 21v-18" /><path d="M7.5 7.5l9 9" /><path d="M7.5 16.5l9 -9" />', // tabler:north-star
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

/**
 * 纯图标按钮注入：带 data-ux-tip 的按钮只留图标，文字移入
 * tooltip span（悬停/聚焦/长按显示）并同步 aria-label/title。
 * 幂等；悬停/聚焦期间临时摘掉 title，避免原生与自定义双 tooltip。
 */
export function hydrateIconButtons(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>("[data-ux-tip]").forEach((el) => {
    const tip = el.dataset.uxTip!;
    el.classList.add("ux-icon-btn");
    if (!el.getAttribute("aria-label")) el.setAttribute("aria-label", tip);
    if (!el.title) el.title = tip;
    if (el.dataset.uxTipDone) return;
    el.dataset.uxTipDone = "1";
    // 去掉可见文字节点（图标 svg 与 tooltip span 保留）
    [...el.childNodes].forEach((n) => {
      if (n.nodeType === 3) n.remove();
    });
    const span = document.createElement("span");
    span.className = "ux-tip";
    span.setAttribute("aria-hidden", "true");
    span.textContent = tip;
    el.appendChild(span);
    const stash = (): void => {
      if (el.title) { el.dataset.uxTitle = el.title; el.title = ""; }
    };
    const restore = (): void => {
      if (el.dataset.uxTitle) el.title = el.dataset.uxTitle;
    };
    el.addEventListener("mouseenter", stash);
    el.addEventListener("mouseleave", restore);
    el.addEventListener("focus", stash);
    el.addEventListener("blur", restore);
  });
}

// ---------- 浮动控件图标统一（Tabler） ----------

/** 原生/第三方控件按钮类名 → Tabler 图标名。 */
const CTRL_CLASS_ICONS: [string, string][] = [
  [".maplibregl-ctrl-zoom-in", "zoom-in"],
  [".maplibregl-ctrl-zoom-out", "zoom-out"],
  [".maplibregl-ctrl-compass", "compass"],
  [".maplibregl-ctrl-geolocate", "current-location"],
  [".maplibregl-ctrl-fullscreen", "maximize"],
  [".maplibregl-ctrl-shrink", "minimize"],
  [".maplibregl-ctrl-globe", "map"],
  [".maplibregl-ctrl-terrain", "mountain"],
  [".maplibregl-ctrl-attrib-button", "info"],
  [".gl-export-control", "download"],
  [".maplibregl-legend-switcher", "list"],
  [".maplibregl-legend-close-button", "close"],
  [".maplibregl-legend-group-collapse", "chevron-down"],
  [".maplibregl-legend-style-button", "pen"],
  [".maplibregl-popup-close-button", "close"],
];

/** 按按钮 title 识别（测量三键、导出弹窗缩放等无稳定类名者）。 */
const CTRL_TITLE_ICONS: [RegExp, string][] = [
  [/距离测量|length/i, "ruler-measure"],
  [/面积测量|area/i, "shape"],
  [/清除测量|clear.*measure/i, "eraser"],
  [/^放大$|zoom in/i, "zoom-in"],
  [/^缩小$|zoom out/i, "zoom-out"],
  [/重置|reset/i, "refresh"],
  [/^关闭$|close/i, "close"],
];

/** 导出弹窗字段图标（gl-export-icon--*）→ Tabler。 */
const EXPORT_ICON_MAP: Record<string, string> = {
  title: "download", close: "close", zoomOut: "zoom-out",
  zoomIn: "zoom-in", adjustArea: "crop", pageSize: "file",
  customWidth: "autofit-width", customHeight: "autofit-height",
  landscape: "rectangle", portrait: "rectangle-vertical",
  format: "image", vector: "vector", vectorLabels: "typography",
  dpi: "gauge", scalebar: "ruler", northIcon: "compass",
  northIconSymbol: "north-star", chooseSvgFile: "file-upload",
  northIconColor: "palette", northIconSize: "resize",
  attribution: "copyright", fileName: "file-text", save: "save",
};

/** 绘制工具栏模式 → Tabler（map 分类优先）。 */
const DRAW_MODE_ICONS: Record<string, string> = {
  select: "cursor", point: "point", linestring: "line",
  polygon: "polygon", undo: "undo", redo: "redo", clear: "eraser",
};

/** 时间轴按钮内嵌 img 的 svg title → Tabler。 */
const TEMPORAL_ICONS: Record<string, [string, string]> = {
  reload: ["refresh", "重新播放"],
  "skip-backward": ["skip-back", "上一帧"],
  pause: ["pause", "暂停"],
  play: ["play", "播放"],
  "skip-forward": ["skip-forward", "下一帧"],
};

function setButtonIcon(btn: HTMLElement, icon: string): void {
  if (btn.dataset.uxCtrlIcon === icon &&
      btn.querySelector(":scope > .ux-icon, :scope > .maplibregl-ctrl-icon > .ux-icon")) {
    return;
  }
  btn.dataset.uxCtrlIcon = icon;
  // 罗盘的旋转 transform 在 span.maplibregl-ctrl-icon 上，保留 span
  const span = btn.querySelector<HTMLElement>(
    ":scope > .maplibregl-ctrl-icon");
  if (span) {
    span.innerHTML = uxIcon(icon, 20);
    return;
  }
  // 保留按钮文字标签（绘制/清除等），只换掉旧 svg/img 图标
  btn.querySelectorAll(":scope > svg, :scope > img").forEach((n) => n.remove());
  btn.insertAdjacentHTML("afterbegin", uxIcon(icon, 20));
}

/**
 * 把地图浮动控件（原生 + 12 插件弹出控件 + 导出弹窗）的按钮图标
 * 全部换成 Tabler outline SVG。幂等，可重复调用；配合
 * observeMapControls() 覆盖异步弹出的控件/弹窗。功能、文字标签
 * 与按下态（active/aria-pressed）不触碰。
 */
export function decorateMapControls(root: ParentNode = document): void {
  for (const [selector, icon] of CTRL_CLASS_ICONS) {
    root.querySelectorAll<HTMLElement>(selector).forEach((btn) =>
      setButtonIcon(btn, icon));
  }
  // 关闭键只留一个 Tabler x：清残留字符（如 popup 的 ×），
  // 图例关闭提示中文化；库自带 mask 图标已由 CSS 关掉。
  root.querySelectorAll<HTMLElement>(
    ".maplibregl-legend-close-button, .maplibregl-popup-close-button",
  ).forEach((btn) => {
    [...btn.childNodes].forEach((n) => {
      if (n.nodeType === 3) n.remove();
    });
    const label = btn.classList.contains("maplibregl-legend-close-button")
      ? "关闭图例" : "关闭";
    btn.title = label;
    btn.setAttribute("aria-label", label);
  });
  // 测量/导出弹窗等按 title 识别的图标按钮（无文字或仅图标）
  root.querySelectorAll<HTMLElement>(
    ".maplibregl-measures button, .gl-export-zoom__button",
  ).forEach((btn) => {
    const hit = CTRL_TITLE_ICONS.find(([re]) => re.test(btn.title));
    if (hit) setButtonIcon(btn, hit[1]);
  });
  // 导出弹窗字段图标与指北针选项
  root.querySelectorAll<HTMLElement>("[class*='gl-export-icon--']")
    .forEach((el) => {
      const name = [...el.classList]
        .find((c) => c.startsWith("gl-export-icon--"))
        ?.slice("gl-export-icon--".length);
      const icon = name ? EXPORT_ICON_MAP[name] : undefined;
      if (icon && el.dataset.uxCtrlIcon !== icon) {
        el.dataset.uxCtrlIcon = icon;
        el.innerHTML = uxIcon(icon, 16);
      }
    });
  root.querySelectorAll<HTMLElement>(".gl-export-north-icon-popup__option")
    .forEach((btn) => {
      if (btn.querySelector(".gl-export-icon")) return; // 选文件项已换
      setButtonIcon(btn, btn.title.includes("compass") ? "compass" : "north-star");
    });
  root.querySelectorAll<HTMLElement>(".gl-export-north-icon-picker")
    .forEach((btn) => setButtonIcon(btn, "compass"));
  // 时间轴：按钮内 img(data svg) 按其 svg title 换 Tabler 并补中文 title
  root.querySelectorAll<HTMLButtonElement>(".maplibregl-ctrl button")
    .forEach((btn) => {
      const img = btn.querySelector("img");
      if (!img) return;
      let key = "";
      try {
        key = decodeURIComponent(img.src).match(/<title>([^<]+)<\/title>/)?.[1] ?? "";
      } catch { /* 非 data URI 不处理 */ }
      const hit = TEMPORAL_ICONS[key];
      if (hit) {
        if (!btn.title) btn.title = hit[1];
        setButtonIcon(btn, hit[0]);
      }
    });
  // 绘制工具栏（文字保留，图标在前）与沿路吸附清除键
  root.querySelectorAll<HTMLElement>("[data-draw-mode]").forEach((btn) => {
    const icon = DRAW_MODE_ICONS[btn.dataset.drawMode ?? ""];
    if (icon) setButtonIcon(btn, icon);
  });
  root.querySelectorAll<HTMLElement>(
    "[data-atlas-tool='route-snapper'] button",
  ).forEach((btn) => setButtonIcon(btn, "eraser"));
  // 鹰眼折叠键
  root.querySelectorAll<HTMLElement>("[data-atlas-tool='minimap'] button")
    .forEach((btn) => setButtonIcon(btn, "compass"));
  // 面板型控件标题图标（图层控制/高程；高程文案更新会冲掉，观察器补回）
  const panelIcons: [string, string][] = [
    ["[data-atlas-tool='layers-control']", "layers"],
    ["[data-atlas-tool='elevation']", "mountain"],
  ];
  for (const [selector, icon] of panelIcons) {
    root.querySelectorAll<HTMLElement>(selector).forEach((panel) => {
      if (!panel.querySelector(":scope > .ux-icon")) {
        panel.insertAdjacentHTML("afterbegin", uxIcon(icon, 16) + " ");
      }
    });
  }
  // 样式切换条目：缩略图换太阳/月亮图标，标签保留
  root.querySelectorAll<HTMLElement>(".style-switcher-item").forEach((item) => {
    const icon = /深|dark/i.test(item.title) ? "moon" : "sun";
    if (item.dataset.uxCtrlIcon === icon &&
        item.querySelector(":scope > .ux-icon")) return;
    item.dataset.uxCtrlIcon = icon;
    item.querySelectorAll(":scope > img, :scope > .ux-icon")
      .forEach((n) => n.remove());
    item.insertAdjacentHTML("afterbegin", uxIcon(icon, 20));
  });
  // 对比滑杆手柄与 footprint 旋转手柄
  root.querySelectorAll<HTMLElement>(
    ".compare-swiper-vertical, .compare-swiper-horizontal",
  ).forEach((handle) => {
    if (!handle.querySelector(":scope > .ux-icon")) {
      handle.innerHTML = uxIcon("arrows-horizontal", 20);
    }
  });
  root.querySelectorAll<HTMLElement>(".maplibregl-footprint-handle")
    .forEach((handle) => {
      if (!handle.querySelector(":scope > .ux-icon")) {
        handle.innerHTML = uxIcon("rotate", 16);
      }
    });
}

/**
 * 观察地图容器：插件启用/弹窗打开等异步新增控件时自动统一图标。
 * 返回断开函数（地图销毁时调用）。装饰本身幂等，不会自激循环。
 */
export function observeMapControls(root: HTMLElement): () => void {
  decorateMapControls(root);
  let queued = false;
  const observer = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      decorateMapControls(root);
    });
  });
  observer.observe(root, { childList: true, subtree: true });
  return () => observer.disconnect();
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
