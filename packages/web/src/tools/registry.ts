/**
 * 交互工具插件注册表（独立插拔契约，见 docs/PLUGINS.md）。
 *
 * - 每个工具独立 chunk 懒加载：定义只带 manifest + load()，load 内
 *   dynamic import 适配层，适配层再静态 import 第三方插件——注册表与
 *   首屏包不含任何插件代码，停用/未启用零成本。
 * - 单个插件可单独 enable/disable/unregister；disable 必须清理其
 *   图层/控件/监听（适配层 dispose 负责），不影响地图与其它工具。
 * - 故障隔离：load/启用抛错只把该插件置 error 并明示（事件+状态），
 *   其余插件与地图继续可用；可再次 enable 重试。
 * - 第三方插件与自研适配层分离：调用方只依赖本契约与各工具的
 *   统一 API（ToolHandle.api），替换实现不改调用方。
 */
import type { Map as MapLibreMap } from "maplibre-gl";
import { decorateMapControls } from "../ux.js";

export interface ToolManifest {
  /** 稳定 id，如 "compare" / "measures"。 */
  id: string;
  /** 中文名。 */
  name: string;
  /** 适配层版本（语义化）。 */
  version: string;
  /** 依赖声明：第三方包名@版本或 "atlasforge:builtin"。 */
  dependencies: string[];
  description?: string;
  /** 清单图标名（共享 UX 图标集，见 ux.ts）。 */
  icon?: string;
  /** 实现来源：third-party=第三方插件适配；builtin=自研等价实现。 */
  origin: "third-party" | "builtin";
  license?: string;
}

export interface ToolContext {
  map: MapLibreMap;
  /** 地图容器元素（对比/鹰眼等需要挂载兄弟节点）。 */
  container: HTMLElement;
  /** 底图样式（同源 URL 或对象），供第二地图/鹰眼复用。 */
  style: string | object;
  /** 工具事件出口（与 core 事件总线同名同义，由 AtlasMap 注入）。 */
  emit: (event: string, payload: unknown) => void;
  /** 按插件独立配置（demo/editor 各自传）。 */
  options: Record<string, unknown>;
  /**
   * 创建同源第二地图（对比/鹰眼用）：复用宿主的样式绝对化、Worker
   * 与 access_key 注入范围，插件不自行拼 URL、不直连境外。
   */
  createMap: (
    container: HTMLElement,
    opts?: { style?: string | object; interactive?: boolean; zoomOffset?: number },
  ) => MapLibreMap;
}

export interface ToolHandle {
  /** 停用清理：移除控件/图层/监听/DOM，无残留。 */
  dispose: () => void;
  /** 工具统一 API（各工具自有方法集，见 docs/PLUGINS.md）。 */
  api?: Record<string, (...args: never[]) => unknown>;
}

export type ToolFactory = (ctx: ToolContext) => ToolHandle | Promise<ToolHandle>;

export interface ToolPluginDefinition {
  manifest: ToolManifest;
  /** 懒加载适配层（独立 chunk）；抛错被隔离为 error 状态。 */
  load: () => Promise<ToolFactory>;
}

export type ToolState = "registered" | "loading" | "enabled" | "disabled" | "error";

export interface ToolStatus {
  manifest: ToolManifest;
  state: ToolState;
  error?: string;
}

interface Entry {
  definition: ToolPluginDefinition;
  state: ToolState;
  handle: ToolHandle | null;
  error?: string;
  /** 启用代次：disable/unregister 后迟到的 load 结果直接丢弃并清理。 */
  generation: number;
}

export class ToolRegistry {
  private entries = new Map<string, Entry>();
  private readonly makeContext: (
    id: string, options: Record<string, unknown>,
  ) => ToolContext;
  private readonly onState?: (status: ToolStatus) => void;

  constructor(
    makeContext: (id: string, options: Record<string, unknown>) => ToolContext,
    onState?: (status: ToolStatus) => void,
  ) {
    this.makeContext = makeContext;
    this.onState = onState;
  }

  register(definition: ToolPluginDefinition): void {
    const { id } = definition.manifest;
    if (this.entries.has(id)) throw new Error(`工具已注册：${id}`);
    this.entries.set(id, {
      definition, state: "registered", handle: null, generation: 0,
    });
    this.notify(id);
  }

  /** 卸载：先停用清理，再移除注册；未注册返回 false。 */
  unregister(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    this.disable(id);
    this.entries.delete(id);
    return true;
  }

  list(): ToolStatus[] {
    return [...this.entries.values()].map((e) => this.statusOf(e));
  }

  get(id: string): ToolStatus | null {
    const entry = this.entries.get(id);
    return entry ? this.statusOf(entry) : null;
  }

  isEnabled(id: string): boolean {
    return this.entries.get(id)?.state === "enabled";
  }

  /** 已启用工具的统一 API；未启用返回 null（不假装可用）。 */
  api<T = Record<string, (...args: never[]) => unknown>>(id: string): T | null {
    const entry = this.entries.get(id);
    if (!entry || entry.state !== "enabled") return null;
    return (entry.handle?.api ?? null) as T | null;
  }

  /**
   * 启用（懒加载独立 chunk）。故障隔离：失败置 error 并返回状态，
   * 不抛错拖垮调用方；error 后可再次 enable 重试。
   */
  async enable(
    id: string, options: Record<string, unknown> = {},
  ): Promise<ToolStatus> {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`工具未注册：${id}`);
    if (entry.state === "enabled" || entry.state === "loading") {
      return this.statusOf(entry);
    }
    const generation = ++entry.generation;
    entry.state = "loading";
    entry.error = undefined;
    this.notify(id);
    try {
      const factory = await entry.definition.load();
      const ctx = this.makeContext(id, options);
      const handle = await factory(ctx);
      if (generation !== entry.generation || !this.entries.has(id)) {
        // 加载期间被停用/卸载：清理刚建的句柄，不留残留
        try { handle.dispose(); } catch { /* 清理失败不掩盖状态 */ }
        return this.statusOf(entry);
      }
      entry.handle = handle;
      entry.state = "enabled";
      // 插件弹出的浮动控件按钮图标统一 Tabler（幂等）
      try {
        decorateMapControls(ctx.container);
      } catch { /* 装饰失败不影响工具本身 */ }
    } catch (error) {
      if (generation === entry.generation) {
        entry.state = "error";
        entry.error = error instanceof Error ? error.message : String(error);
        entry.handle = null;
      }
    }
    this.notify(id);
    return this.statusOf(entry);
  }

  /** 停用并清理；未启用返回当前状态（幂等）。 */
  disable(id: string): ToolStatus | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    entry.generation++;
    if (entry.handle) {
      try {
        entry.handle.dispose();
      } catch (error) {
        entry.error = `停用清理失败：${error instanceof Error ? error.message : String(error)}`;
      }
      entry.handle = null;
    }
    if (entry.state !== "registered") entry.state = "disabled";
    this.notify(id);
    return this.statusOf(entry);
  }

  async toggle(
    id: string, options: Record<string, unknown> = {},
  ): Promise<ToolStatus> {
    return this.isEnabled(id) ? this.disable(id)! : this.enable(id, options);
  }

  /** 全部停用（地图本身不受影响）。 */
  disableAll(): void {
    for (const id of [...this.entries.keys()]) this.disable(id);
  }

  private statusOf(entry: Entry): ToolStatus {
    return {
      manifest: entry.definition.manifest,
      state: entry.state,
      ...(entry.error ? { error: entry.error } : {}),
    };
  }

  private notify(id: string): void {
    const entry = this.entries.get(id);
    if (entry) this.onState?.(this.statusOf(entry));
  }
}
