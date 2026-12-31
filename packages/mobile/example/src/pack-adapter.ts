/**
 * 离线包文件适配器骨架（示例）：把 PackFileAdapter 接到真机文件系统。
 * 本文件只定义注入点与实现要求，不冒充已接通——真机集成时二选一：
 * - expo-file-system：File/Directory API 读文件，expo-crypto 做 sha256
 *   （大文件须分块读后增量哈希，不得整包进内存）；
 * - react-native-fs + react-native-quick-crypto：流式读 + 增量哈希。
 * 两者 API 以安装版本文档为准，接入后用 validatePackImport 走通导入校验，
 * 再把结果记入 docs/MOBILE-D3.md 真机清单。
 */
import type { PackFileAdapter } from "@atlasforge/mobile";

export interface PackAdapterDeps {
  /** 包根目录绝对路径（不带 file://），如 DocumentDirectory + "/atlasforge/packs/<name>"。 */
  packRootPath: string;
  readText: (absPath: string) => Promise<string>;
  readBinary: (absPath: string, maxBytes?: number) => Promise<Uint8Array>;
  stat: (absPath: string) => Promise<{ bytes: number } | null>;
  /** 流式 sha256（小写 hex）；实现方保证大文件不整文件进内存。 */
  hash: (absPath: string) => Promise<string>;
  list: (absRootPath: string) => Promise<string[]>;
}

/** 用注入的平台 IO 组装 PackFileAdapter（相对路径拼接与穿越防护在此收口）。 */
export function createPackAdapter(deps: PackAdapterDeps): PackFileAdapter {
  const root = deps.packRootPath.replace(/\/+$/, "");
  const abs = (relPath: string): string => {
    if (relPath.startsWith("/") || relPath.split("/").includes("..")) {
      throw new Error(`离线包相对路径非法：${relPath}`);
    }
    return `${root}/${relPath}`;
  };
  return {
    readTextFile: (relPath) => deps.readText(abs(relPath)),
    readBinaryFile: (relPath, maxBytes) => deps.readBinary(abs(relPath), maxBytes),
    statFile: (relPath) => deps.stat(abs(relPath)),
    hashFile: (relPath) => deps.hash(abs(relPath)),
    listFiles: () => deps.list(root),
  };
}
