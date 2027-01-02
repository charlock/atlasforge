/**
 * 插件清单勾选组件（demo/editor 侧边面板共用同一套，避免两处漂移）。
 *
 * - 清单行：勾选框 + 名称 + 一句话用途 + 状态徽章（未启用/加载中/
 *   已启用/错误），错误原因行内明示，不吞。
 * - 勾选即 atlas.tools.enable（带调用方按工具提供的 options），
 *   取消即 disable 清理；程序侧 enable/disable/disableAll 经
 *   tool:state 事件双向同步回勾选框与徽章。
 * - 勾选持久化 localStorage（调用方传独立键，demo/editor 不串）：
 *   已启用/加载中的集合落盘，刷新后 restore() 逐个恢复；启用失败
 *   的工具自动取消勾选并移出持久化，不在每次刷新时反复报错。
 * - 全选/全部停用快捷按钮；逐个启用失败隔离，其余继续。
 */
import type { ToolRegistry, ToolState, ToolStatus } from "./registry.js";
import { uxIcon } from "../ux.js";

export interface ToolChecklistHost {
  tools: ToolRegistry;
  on: (
    type: "tool:state",
    handler: (payload: { id: string; state: ToolState; error?: string }) => void,
  ) => unknown;
  off?: (
    type: "tool:state",
    handler: (payload: { id: string; state: ToolState; error?: string }) => void,
  ) => void;
}

export interface ToolChecklistOptions {
  /** localStorage 键（demo/editor 各自独立）。 */
  storageKey: string;
  /** 按工具 id 提供启用配置（数据接线由调用方负责）。 */
  optionsFor?: (id: string) => Record<string, unknown>;
  /** 状态变化日志出口（可选）。 */
  onLog?: (message: string) => void;
  /** 只列这些工具（缺省为挂载时已注册的全部工具）。 */
  includeIds?: string[];
}

export interface ToolChecklistHandle {
  /** 按持久化勾选逐个恢复启用（失败隔离、行内明示）。 */
  restore: () => Promise<void>;
  /** 全选激活（逐个启用，单个失败不影响其余）。 */
  enableAll: () => Promise<void>;
  /** 全部停用清理。 */
  disableAll: () => void;
  /** 当前勾选（已启用/加载中）的工具 id。 */
  checkedIds: () => string[];
  destroy: () => void;
}

const STATE_LABEL: Record<ToolState, string> = {
  registered: "未启用",
  loading: "加载中",
  enabled: "已启用",
  disabled: "未启用",
  error: "错误",
};

/** 解析持久化勾选：容忍坏 JSON/未知 id/重复，返回合法 id 集合。 */
export function parsePersistedToolIds(
  raw: string | null, validIds: readonly string[],
): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const valid = new Set(validIds);
    return [...new Set(parsed.filter(
      (v): v is string => typeof v === "string" && valid.has(v)))];
  } catch {
    return [];
  }
}

export const TOOL_CHECKLIST_CSS = `
.atlas-tool-checklist{display:flex;flex-direction:column;gap:6px}
.atlas-tool-checklist .atc-actions{display:flex;gap:8px;align-items:center;margin:0 0 2px}
.atlas-tool-checklist .atc-actions button{min-height:40px;padding:6px 14px;border:1px solid var(--ux-border,#d8dee6);border-radius:var(--ux-radius,8px);background:var(--ux-surface,#fff);cursor:pointer;font-size:13px;color:var(--ux-ink,#1f2937)}
.atlas-tool-checklist .atc-actions button:hover{background:var(--ux-surface-hover,#f1f5f9)}
.atlas-tool-checklist .atc-count{font-size:12px;color:var(--ux-muted,#6b7280);margin-left:auto;white-space:nowrap}
.atlas-tool-checklist .atc-row{display:flex;gap:9px;align-items:flex-start;padding:9px 10px;border:1px solid var(--ux-border-soft,#e6eaf0);border-radius:var(--ux-radius,8px);cursor:pointer;min-height:44px;background:var(--ux-surface,#fff)}
.atlas-tool-checklist .atc-row:hover{background:var(--ux-surface-muted,#f7f9fb)}
.atlas-tool-checklist .atc-row.atc-on{border-color:var(--ux-accent,#2563eb);background:var(--ux-accent-soft,#eff6ff)}
.atlas-tool-checklist .atc-row input[type=checkbox]{width:18px;height:18px;flex:none;margin:2px 0 0;cursor:pointer;accent-color:var(--ux-accent,#2563eb)}
.atlas-tool-checklist .atc-icon{flex:none;color:var(--ux-muted,#6b7280);margin-top:1px}
.atlas-tool-checklist .atc-row.atc-on .atc-icon{color:var(--ux-accent,#2563eb)}
.atlas-tool-checklist .atc-main{flex:1;min-width:0}
.atlas-tool-checklist .atc-name{font-size:13px;font-weight:600;color:var(--ux-ink,#1f2937);display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.atlas-tool-checklist .atc-desc{display:block;font-size:12px;color:var(--ux-muted,#6b7280);line-height:1.45;margin-top:1px}
.atlas-tool-checklist .atc-error{display:block;font-size:12px;color:var(--ux-danger,#b91c1c);line-height:1.45;margin-top:2px;word-break:break-all}
.atlas-tool-checklist .atc-badge{font-size:11px;padding:0 7px;border-radius:999px;background:#f3f4f6;color:var(--ux-muted,#6b7280);flex:none;line-height:1.7}
.atlas-tool-checklist .atc-badge.atc-badge-enabled{background:var(--ux-ok-soft,#dcfce7);color:var(--ux-ok,#166534)}
.atlas-tool-checklist .atc-badge.atc-badge-loading{background:var(--ux-warn-soft,#fef3c7);color:var(--ux-warn,#92400e)}
.atlas-tool-checklist .atc-badge.atc-badge-error{background:var(--ux-err-soft,#fee2e2);color:var(--ux-err,#991b1b)}
.atlas-tool-checklist button:focus-visible,.atlas-tool-checklist input:focus-visible{outline:2px solid var(--ux-accent,#2563eb);outline-offset:2px}
`;

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

export function mountToolChecklist(
  host: ToolChecklistHost,
  container: HTMLElement,
  options: ToolChecklistOptions,
): ToolChecklistHandle {
  const all = host.tools.list();
  const statuses = options.includeIds
    ? all.filter((s) => options.includeIds!.includes(s.manifest.id))
    : all;
  const ids = statuses.map((s) => s.manifest.id);
  const log = options.onLog ?? (() => {});
  const optionsFor = options.optionsFor ?? (() => ({}));

  container.classList.add("atlas-tool-checklist");
  container.innerHTML = `
    <div class="atc-actions ux-toolbar" role="toolbar" aria-label="插件清单工具栏">
      <button type="button" data-testid="tools-check-all-btn">全选激活</button>
      <span class="ux-toolbar-separator" aria-hidden="true"></span><button type="button" data-testid="tools-uncheck-all-btn">全部停用</button>
      <span class="atc-count" data-testid="tools-checked-count"></span>
    </div>` + statuses.map((s) => `
    <label class="atc-row" data-tool-row="${escapeHtml(s.manifest.id)}"
           title="${escapeHtml(`实现：${s.manifest.dependencies.join("、") || "自研"}${s.manifest.license ? ` · 许可证 ${s.manifest.license}` : ""}`)}">
      <input type="checkbox" data-testid="tool-${escapeHtml(s.manifest.id)}-checkbox"
             data-tool-checkbox="${escapeHtml(s.manifest.id)}"
             aria-label="启用${escapeHtml(s.manifest.name)}">
      <span class="atc-main">
        <span class="atc-name"><span class="atc-icon">${uxIcon(s.manifest.icon ?? "puzzle", 20)}</span>${escapeHtml(s.manifest.name)}
          <span class="atc-badge" data-tool-badge="${escapeHtml(s.manifest.id)}"></span>
        </span>
        <span class="atc-desc">${escapeHtml(s.manifest.description ?? "")}</span>
        <span class="atc-error" data-tool-error="${escapeHtml(s.manifest.id)}" hidden></span>
      </span>
    </label>`).join("");

  const rowOf = (id: string) =>
    container.querySelector<HTMLElement>(`[data-tool-row="${CSS.escape(id)}"]`);
  const boxOf = (id: string) =>
    container.querySelector<HTMLInputElement>(
      `[data-tool-checkbox="${CSS.escape(id)}"]`);

  const checkedIds = (): string[] => ids.filter((id) => {
    const state = host.tools.get(id)?.state;
    return state === "enabled" || state === "loading";
  });

  const persist = (): void => {
    try {
      localStorage.setItem(options.storageKey, JSON.stringify(checkedIds()));
    } catch { /* 存储不可用（沙箱等）：勾选仍可用，只是不持久化 */ }
  };

  const syncRow = (status: ToolStatus): void => {
    const id = status.manifest.id;
    const row = rowOf(id);
    const box = boxOf(id);
    if (!row || !box) return;
    const on = status.state === "enabled" || status.state === "loading";
    box.checked = on;
    row.classList.toggle("atc-on", on);
    row.setAttribute("aria-pressed", String(on));
    const badge = row.querySelector<HTMLElement>("[data-tool-badge]")!;
    badge.textContent = STATE_LABEL[status.state];
    badge.className = `atc-badge atc-badge-${status.state}`;
    const errorEl = row.querySelector<HTMLElement>("[data-tool-error]")!;
    const showError = status.state === "error" && Boolean(status.error);
    errorEl.hidden = !showError;
    errorEl.textContent = showError ? `启用失败：${status.error}` : "";
    const count = container.querySelector<HTMLElement>(
      "[data-testid='tools-checked-count']");
    if (count) count.textContent = `已激活 ${checkedIds().length}/${ids.length}`;
  };

  const syncAll = (): void => {
    for (const id of ids) {
      const status = host.tools.get(id);
      if (status) syncRow(status);
    }
  };

  // 程序侧开关（enable/disable/disableAll/故障）双向同步回清单+持久化
  const onState = (payload: { id: string }): void => {
    if (!ids.includes(payload.id)) return;
    const status = host.tools.get(payload.id);
    if (status) syncRow(status);
    persist();
  };
  host.on("tool:state", onState);

  const setTool = async (id: string, on: boolean): Promise<void> => {
    if (on) {
      const status = await host.tools.enable(id, optionsFor(id));
      log(`工具「${status.manifest.name}」${status.state === "enabled" ? "已启用" : status.state === "error" ? "启用失败" : status.state}` +
        (status.error ? `（${status.error}）` : ""));
    } else {
      const status = host.tools.disable(id);
      if (status) log(`工具「${status.manifest.name}」已停用`);
    }
    syncAll();
    persist();
  };

  container.querySelectorAll<HTMLInputElement>("[data-tool-checkbox]")
    .forEach((box) => box.addEventListener("change", () => {
      void setTool(box.dataset.toolCheckbox!, box.checked);
    }));

  const enableAll = async (): Promise<void> => {
    // 逐个启用：单插件失败隔离明示，其余继续（不并行抢样式/第二地图）
    for (const id of ids) {
      if (host.tools.isEnabled(id)) continue;
      await setTool(id, true);
    }
    log(`全选激活完成：已激活 ${checkedIds().length}/${ids.length}`);
  };
  const disableAll = (): void => {
    for (const id of ids) host.tools.disable(id);
    syncAll();
    persist();
    log("全部工具已停用清理，地图继续正常");
  };
  container.querySelector("[data-testid='tools-check-all-btn']")!
    .addEventListener("click", () => void enableAll());
  container.querySelector("[data-testid='tools-uncheck-all-btn']")!
    .addEventListener("click", disableAll);

  syncAll();

  return {
    restore: async () => {
      let raw: string | null = null;
      try { raw = localStorage.getItem(options.storageKey); } catch { /* 同上 */ }
      const wanted = parsePersistedToolIds(raw, ids);
      for (const id of wanted) {
        if (!host.tools.isEnabled(id)) await setTool(id, true);
      }
      if (wanted.length) {
        log(`已恢复上次勾选：${checkedIds().length}/${wanted.length} 个工具激活`);
      }
      syncAll();
      persist();
    },
    enableAll,
    disableAll,
    checkedIds,
    destroy: () => {
      host.off?.("tool:state", onState);
      container.innerHTML = "";
      container.classList.remove("atlas-tool-checklist");
    },
  };
}
