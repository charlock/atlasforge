/**
 * 数据客户端：底图/图层/快照/Scene 接口的统一 fetch 封装（设计第 7/10 章）。
 * - access_key 经请求头发送（默认 X-Access-Key，可配置头名与后端对齐）；
 *   客户端 key 只授予只读低配额 scope，不作秘密对待（设计第 15 章）。
 * - 超时（AbortController）、幂等请求自动重试（指数退避+抖动，尊重 Retry-After）。
 * - 错误类型化：AtlasApiError / AtlasTimeoutError / AtlasNetworkError，不吞错。
 */
import type { Scene } from "./scene.js";

export class AtlasApiError extends Error {
  readonly status: number;
  /** 稳定机器码，如 SNAPSHOT_NOT_FOUND / QUOTA_EXCEEDED（设计 7.1） */
  readonly code: string;
  readonly requestId?: string;
  readonly details?: unknown;
  constructor(status: number, code: string, message: string,
              requestId?: string, details?: unknown) {
    super(message);
    this.name = "AtlasApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.details = details;
  }
}

export class AtlasTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(timeoutMs: number, url: string) {
    super(`请求超时（${timeoutMs}ms）：${url}`);
    this.name = "AtlasTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export class AtlasNetworkError extends Error {
  readonly cause: unknown;
  constructor(url: string, cause: unknown) {
    super(`网络请求失败：${url}（${cause instanceof Error ? cause.message : String(cause)}）`);
    this.name = "AtlasNetworkError";
    this.cause = cause;
  }
}

export interface AtlasClientOptions {
  /** API 基址，如 ""（同源）或 "https://host"；路径以 /api/v1/... 拼接。 */
  baseUrl?: string;
  accessKey?: string;
  /** access_key 请求头名，默认 "Authorization"（Bearer 方案，与 API 约定一致）。 */
  accessKeyHeader?: string;
  timeoutMs?: number;
  /** 幂等请求（GET/HEAD）最大重试次数（不含首次），默认 2。 */
  retries?: number;
  retryBaseDelayMs?: number;
  fetchFn?: typeof fetch;
  /** 可注入以便单测；默认 setTimeout。 */
  sleepFn?: (ms: number) => Promise<void>;
  randomFn?: () => number;
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  retries?: number;
}

export interface BasemapInfo {
  id: string;
  name?: string;
  version: string;
  styleUrl?: string;
  bounds?: [number, number, number, number];
  [key: string]: unknown;
}

const IDEMPOTENT = new Set(["GET", "HEAD", "OPTIONS"]);

export class AtlasClient {
  private readonly baseUrl: string;
  private readonly accessKey?: string;
  private readonly accessKeyHeader: string;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly retryBaseDelayMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly randomFn: () => number;

  constructor(options: AtlasClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? "").replace(/\/$/, "");
    this.accessKey = options.accessKey;
    this.accessKeyHeader = options.accessKeyHeader ?? "Authorization";
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.retries = options.retries ?? 2;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 300;
    this.fetchFn = options.fetchFn ?? ((...args) => fetch(...args));
    this.sleepFn = options.sleepFn ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.randomFn = options.randomFn ?? Math.random;
  }

  async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const method = (options.method ?? "GET").toUpperCase();
    const url = path.startsWith("http://") || path.startsWith("https://")
      ? path
      : this.baseUrl + (path.startsWith("/") ? path : `/${path}`);
    const maxRetries = options.retries ??
      (IDEMPOTENT.has(method) ? this.retries : 0);
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;

    let lastError: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        const retryAfter = lastError instanceof AtlasApiError
          ? (lastError.details as { retryAfterMs?: number } | undefined)?.retryAfterMs
          : undefined;
        const backoff = this.retryBaseDelayMs * 2 ** (attempt - 1);
        const jitter = backoff * 0.25 * this.randomFn();
        await this.sleepFn(Math.min(retryAfter ?? backoff + jitter, 30000));
      }
      try {
        return await this.requestOnce<T>(url, method, options, timeoutMs);
      } catch (error) {
        lastError = error;
        if (attempt >= maxRetries || !this.isRetryable(error)) throw error;
      }
    }
    throw lastError;
  }

  private isRetryable(error: unknown): boolean {
    if (error instanceof AtlasNetworkError || error instanceof AtlasTimeoutError) {
      return true;
    }
    if (error instanceof AtlasApiError) {
      return error.status === 429 || error.status >= 500;
    }
    return false;
  }

  private async requestOnce<T>(
    url: string, method: string, options: RequestOptions, timeoutMs: number,
  ): Promise<T> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onExternalAbort = () => controller.abort(options.signal?.reason);
    if (options.signal) {
      if (options.signal.aborted) controller.abort(options.signal.reason);
      else options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const headers: Record<string, string> = {
      Accept: "application/json",
      ...options.headers,
    };
    if (this.accessKey) headers[this.accessKeyHeader] = this.accessKeyHeader === "Authorization" ? `Bearer ${this.accessKey}` : this.accessKey;
    let body: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
    }

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method, headers, body, signal: controller.signal,
      });
    } catch (error) {
      if (timedOut) throw new AtlasTimeoutError(timeoutMs, url);
      if (options.signal?.aborted) throw error; // 调用方主动取消，原样抛出
      throw new AtlasNetworkError(url, error);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onExternalAbort);
    }

    const text = await response.text().catch(() => "");
    let data: unknown;
    if (text) {
      try { data = JSON.parse(text); } catch { data = text; }
    }

    if (!response.ok) {
      const errBody = (typeof data === "object" && data !== null)
        ? data as Record<string, unknown> : {};
      const retryAfterSec = Number(response.headers.get("Retry-After"));
      const details = Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? { ...(errBody.details as object | undefined), retryAfterMs: retryAfterSec * 1000 }
        : errBody.details;
      throw new AtlasApiError(
        response.status,
        typeof errBody.code === "string" ? errBody.code : `HTTP_${response.status}`,
        typeof errBody.message === "string"
          ? errBody.message
          : `请求失败 HTTP ${response.status}：${url}`,
        typeof errBody.requestId === "string" ? errBody.requestId : undefined,
        details,
      );
    }
    return data as T;
  }

  /** GET /api/v1/basemaps 底图清单（设计第 7 章） */
  getBasemaps(): Promise<BasemapInfo[]> {
    return this.request<BasemapInfo[]>("/api/v1/basemaps");
  }

  /** GET /api/v1/scenes/{id} Scene 协议文档 */
  getScene(id: string): Promise<Scene> {
    return this.request<Scene>(`/api/v1/scenes/${encodeURIComponent(id)}`);
  }

  /** GET /api/v1/layers 自定义图层清单（第 1 期数据服务） */
  getLayers(): Promise<unknown[]> {
    return this.request<unknown[]>("/api/v1/layers");
  }

  /** GET /api/v1/snapshots/{id} 快照元数据与内容（第 1 期） */
  getSnapshot(id: string): Promise<unknown> {
    return this.request<unknown>(`/api/v1/snapshots/${encodeURIComponent(id)}`);
  }
}
