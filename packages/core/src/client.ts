/**
 * 数据客户端：底图/图层/快照/Scene 接口的统一 fetch 封装（设计第 7/10 章）。
 * - access_key 经请求头发送（默认 X-Access-Key，可配置头名与后端对齐）；
 *   客户端 key 只授予只读低配额 scope，不作秘密对待（设计第 15 章）。
 * - 超时（AbortController）、幂等请求自动重试（指数退避+抖动，尊重 Retry-After）。
 * - 错误类型化：AtlasApiError / AtlasTimeoutError / AtlasNetworkError，不吞错。
 */
import type { Scene } from "./scene.js";
import type {
  AggregateRequest, AggregateResult, AssetRecord, AtlasFeature,
  AtlasFeatureCollection, CreateAssetInput, CreateLayerInput, Layer,
  LayerFeaturesResult, ListFeaturesQuery, PresignUploadInput,
  PresignUploadResult, SnapshotDetail, SnapshotMeta, UpdateFeatureInput,
  UpdateLayerInput,
} from "./data.js";
import {
  SseParser, normalizeServerEvent, sseFrameToEvent,
  type CreateGeofenceInput, type CreateResourceCategoryInput,
  type CreateResourceInput, type CreateRoadNetworkInput,
  type CreateTrackInput, type Geofence, type IsochroneInput,
  type IsochroneResult, type ListEventsQuery, type ListResourcesQuery,
  type ReportPositionsInput, type ReportPositionsResult, type Resource,
  type ResourceCategory, type ResourceCategoryTemplate, type RoadNetwork,
  type RouteInput, type RouteResult, type ServerEvent, type TopologyBufferInput,
  type TopologyGeometryResult, type TopologyNearestInput,
  type TopologyNearestResult, type TopologyOperation,
  type TopologyPredicateInput, type TopologyPredicateResult, type Track,
  type TrackPositionsResult, type UpdateGeofenceInput,
  type UpdateResourceCategoryInput, type UpdateResourceInput,
} from "./phase2.js";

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

  /**
   * 解包统一响应信封 {data, meta?}。后端全部端点（含既有
   * /basemaps、presign）都以 {data: ...} 返回；第 0 期 getBasemaps
   * 未解包与实际响应不一致，本期统一解包，调用方拿到即业务数据。
   * 无信封的响应（如 204 空体、直接 FC）原样返回，不臆造。
   */
  private unwrap<T>(payload: unknown): T {
    if (payload && typeof payload === "object" && !Array.isArray(payload) &&
        "data" in (payload as Record<string, unknown>)) {
      return (payload as { data: T }).data;
    }
    return payload as T;
  }

  private async requestData<T>(
    path: string, options: RequestOptions = {},
  ): Promise<T> {
    return this.unwrap<T>(await this.request<unknown>(path, options));
  }

  /** GET /api/v1/basemaps 底图清单（设计第 7 章；解包 {data}） */
  getBasemaps(): Promise<BasemapInfo[]> {
    return this.requestData<BasemapInfo[]>("/api/v1/basemaps");
  }

  /**
   * GET /api/v1/scenes/{id} Scene 协议文档。
   * 后端返回 {id, version, document, ...} 记录形态，这里解出 document；
   * 若后端直接返回文档本身亦兼容。
   */
  async getScene(id: string): Promise<Scene> {
    const data = await this.requestData<unknown>(
      `/api/v1/scenes/${encodeURIComponent(id)}`);
    return unwrapSceneDocument(data);
  }

  /** PUT /api/v1/scenes/{id} 保存 Scene 文档（可带 expectedVersion 乐观锁）。 */
  async putScene(
    id: string, scene: Scene, expectedVersion?: number,
  ): Promise<Scene> {
    const data = await this.requestData<unknown>(
      `/api/v1/scenes/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: expectedVersion === undefined
          ? scene
          : { document: scene, expectedVersion },
      });
    return unwrapSceneDocument(data);
  }

  // ---------- 图层（第 1 期） ----------
  /** GET /api/v1/layers 图层清单 */
  async listLayers(): Promise<Layer[]> {
    const data = await this.requestData<unknown>("/api/v1/layers");
    return normalizeList<Layer>(data);
  }

  /** 兼容旧名（第 0 期桩签名 getLayers），同 listLayers。 */
  getLayers(): Promise<Layer[]> {
    return this.listLayers();
  }

  /** POST /api/v1/layers 新建图层 */
  createLayer(input: CreateLayerInput): Promise<Layer> {
    return this.requestData<Layer>("/api/v1/layers", {
      method: "POST", body: input,
    });
  }

  /** GET /api/v1/layers/:id */
  getLayer(layerId: string): Promise<Layer> {
    return this.requestData<Layer>(
      `/api/v1/layers/${encodeURIComponent(layerId)}`);
  }

  /** PATCH /api/v1/layers/:id（expectedVersion 乐观锁，冲突 409） */
  updateLayer(layerId: string, input: UpdateLayerInput): Promise<Layer> {
    return this.requestData<Layer>(
      `/api/v1/layers/${encodeURIComponent(layerId)}`,
      { method: "PATCH", body: input });
  }

  /** DELETE /api/v1/layers/:id */
  async deleteLayer(layerId: string): Promise<void> {
    await this.requestData<unknown>(
      `/api/v1/layers/${encodeURIComponent(layerId)}`, { method: "DELETE" });
  }

  // ---------- 要素 ----------
  /** GET /api/v1/layers/:id/features?bbox&limit&offset -> {data:FC, meta} */
  async listFeatures(
    layerId: string, query: ListFeaturesQuery = {},
  ): Promise<LayerFeaturesResult> {
    const params = new URLSearchParams();
    if (query.bbox) params.set("bbox", query.bbox.join(","));
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    if (query.offset !== undefined) params.set("offset", String(query.offset));
    const qs = params.toString();
    const payload = await this.request<unknown>(
      `/api/v1/layers/${encodeURIComponent(layerId)}/features${qs ? `?${qs}` : ""}`);
    const collection = normalizeFeatureCollection(this.unwrap<unknown>(payload));
    const meta = (payload && typeof payload === "object")
      ? (payload as { meta?: LayerFeaturesResult["meta"] }).meta
      : undefined;
    return { collection, features: collection.features, meta };
  }

  /** POST /api/v1/layers/:id/features {features:[...]} 批量新建要素 */
  async createFeatures(
    layerId: string, features: AtlasFeature[],
  ): Promise<AtlasFeature[]> {
    const data = await this.requestData<unknown>(
      `/api/v1/layers/${encodeURIComponent(layerId)}/features`,
      { method: "POST", body: { features } });
    return normalizeFeatureList(data);
  }

  /** PATCH /api/v1/layers/:id/features/:featureId（expectedVersion，冲突 409） */
  updateFeature(
    layerId: string, featureId: string, input: UpdateFeatureInput,
  ): Promise<AtlasFeature> {
    return this.requestData<AtlasFeature>(
      `/api/v1/layers/${encodeURIComponent(layerId)}/features/${encodeURIComponent(featureId)}`,
      { method: "PATCH", body: input });
  }

  /** DELETE /api/v1/layers/:id/features/:featureId（可带 expectedVersion） */
  async deleteFeature(
    layerId: string, featureId: string, expectedVersion?: number,
  ): Promise<void> {
    await this.requestData<unknown>(
      `/api/v1/layers/${encodeURIComponent(layerId)}/features/${encodeURIComponent(featureId)}`,
      {
        method: "DELETE",
        body: expectedVersion === undefined ? undefined : { expectedVersion },
      });
  }

  /** POST /api/v1/layers/:id/import {geojson} 导入 GeoJSON */
  importLayerGeoJSON(
    layerId: string, geojson: AtlasFeatureCollection,
  ): Promise<unknown> {
    return this.requestData<unknown>(
      `/api/v1/layers/${encodeURIComponent(layerId)}/import`,
      { method: "POST", body: { geojson } });
  }

  /** GET /api/v1/layers/:id/export 导出 GeoJSON FeatureCollection */
  async exportLayerGeoJSON(layerId: string): Promise<AtlasFeatureCollection> {
    const data = await this.requestData<unknown>(
      `/api/v1/layers/${encodeURIComponent(layerId)}/export`);
    const inner = (data && typeof data === "object" &&
      "geojson" in (data as Record<string, unknown>))
      ? (data as { geojson: unknown }).geojson
      : data;
    return normalizeFeatureCollection(inner);
  }

  // ---------- 快照 ----------
  /** POST /api/v1/layers/:id/publish {note?} 发布不可变快照 */
  publishLayer(layerId: string, note?: string): Promise<SnapshotMeta> {
    return this.requestData<SnapshotMeta>(
      `/api/v1/layers/${encodeURIComponent(layerId)}/publish`,
      { method: "POST", body: note === undefined ? {} : { note } });
  }

  /** GET /api/v1/layers/:id/snapshots 快照清单 */
  async listSnapshots(layerId: string): Promise<SnapshotMeta[]> {
    const data = await this.requestData<unknown>(
      `/api/v1/layers/${encodeURIComponent(layerId)}/snapshots`);
    return normalizeList<SnapshotMeta>(data);
  }

  /**
   * GET /api/v1/snapshots/:id 快照详情。
   * 契约形态 {meta,style,schema,content,aggregate} 与后端实际扁平形态
   * {id,layerId,version,...,style,schema,content,aggregate} 都归一化为
   * SnapshotDetail，调用方只认一种形状。
   */
  async getSnapshot(snapshotId: string): Promise<SnapshotDetail> {
    const data = await this.requestData<Record<string, unknown>>(
      `/api/v1/snapshots/${encodeURIComponent(snapshotId)}`);
    if (data && typeof data === "object" &&
        data.meta && typeof data.meta === "object") {
      return data as unknown as SnapshotDetail;
    }
    const { style, schema, content, aggregate, ...meta } = data ?? {};
    return {
      meta: meta as unknown as SnapshotMeta,
      style: style as SnapshotDetail["style"],
      schema: schema as SnapshotDetail["schema"],
      content: normalizeFeatureCollection(content),
      aggregate: (aggregate ?? null) as SnapshotDetail["aggregate"],
    };
  }

  /** POST /api/v1/layers/:id/rollback {version} 回滚到指定快照版本 */
  rollbackLayer(layerId: string, version: number): Promise<unknown> {
    return this.requestData<unknown>(
      `/api/v1/layers/${encodeURIComponent(layerId)}/rollback`,
      { method: "POST", body: { version } });
  }

  // ---------- 聚合 ----------
  /** POST /api/v1/aggregate 后端聚合（grid / dbscan） */
  aggregate(request: AggregateRequest): Promise<AggregateResult> {
    return this.requestData<AggregateResult>("/api/v1/aggregate", {
      method: "POST", body: request,
    });
  }

  // ---------- 资产 ----------
  /** GET /api/v1/assets 资产清单（icon/gltf，metadata.group 分组） */
  async listAssets(): Promise<AssetRecord[]> {
    const data = await this.requestData<unknown>("/api/v1/assets");
    return normalizeList<AssetRecord>(data);
  }

  /** POST /api/v1/assets 登记资产（presign 上传完成后调用） */
  createAsset(input: CreateAssetInput): Promise<AssetRecord> {
    return this.requestData<AssetRecord>("/api/v1/assets", {
      method: "POST", body: input,
    });
  }

  /** POST /api/v1/assets/presign-upload 预签名直传（第 0 期已有） */
  presignUpload(input: PresignUploadInput): Promise<PresignUploadResult> {
    return this.requestData<PresignUploadResult>(
      "/api/v1/assets/presign-upload", { method: "POST", body: input });
  }

  // ---------- 拓扑（第 2 期，scope topology:run） ----------
  /** POST /api/v1/topology/:operation 通用入口，结果含 engine/note 口径。 */
  topology<T = unknown>(
    operation: TopologyOperation, body: Record<string, unknown>,
  ): Promise<T> {
    const norm = (v: unknown) => Array.isArray(v) && v.length === 2 &&
      v.every((n) => typeof n === "number")
      ? { type: "Point", coordinates: v } : v;
    const normalized = { ...body };
    if ("a" in normalized) normalized.a = norm(normalized.a);
    if ("b" in normalized) normalized.b = norm(normalized.b);
    return this.requestData<T>(
      `/api/v1/topology/${encodeURIComponent(operation)}`,
      { method: "POST", body: normalized });
  }

  topologyContains(input: TopologyPredicateInput): Promise<TopologyPredicateResult> {
    return this.topology("contains", { ...input });
  }
  topologyIntersects(input: TopologyPredicateInput): Promise<TopologyPredicateResult> {
    return this.topology("intersects", { ...input });
  }
  topologyWithin(input: TopologyPredicateInput): Promise<TopologyPredicateResult> {
    return this.topology("within", { ...input });
  }
  topologyDwithin(input: TopologyPredicateInput): Promise<TopologyPredicateResult> {
    return this.topology("dwithin", { ...input });
  }
  topologyBuffer(input: TopologyBufferInput): Promise<TopologyGeometryResult> {
    return this.topology("buffer", { ...input });
  }
  topologyUnion(input: TopologyPredicateInput): Promise<TopologyGeometryResult> {
    return this.topology("union", { ...input });
  }
  topologyIntersection(input: TopologyPredicateInput): Promise<TopologyGeometryResult> {
    return this.topology("intersection", { ...input });
  }
  topologyDifference(input: TopologyPredicateInput): Promise<TopologyGeometryResult> {
    return this.topology("difference", { ...input });
  }
  topologyNearest(input: TopologyNearestInput): Promise<TopologyNearestResult> {
    return this.topology("nearest", { ...input });
  }
  /** POST /api/v1/topology/route 路径规划（路网口径见 note）。 */
  planRoute(input: RouteInput): Promise<RouteResult> {
    return this.topology("route", { ...input });
  }
  /** POST /api/v1/topology/isochrone 等时圈。 */
  isochrone(input: IsochroneInput): Promise<IsochroneResult> {
    return this.topology("isochrone", { ...input });
  }

  // ---------- 路网 ----------
  /** POST /api/v1/topology/road-networks 导入路网 GeoJSON。 */
  createRoadNetwork(input: CreateRoadNetworkInput): Promise<RoadNetwork> {
    return this.requestData<RoadNetwork>("/api/v1/topology/road-networks", {
      method: "POST", body: input,
    });
  }
  /** GET /api/v1/topology/road-networks 路网清单。 */
  async listRoadNetworks(): Promise<RoadNetwork[]> {
    const data = await this.requestData<unknown>(
      "/api/v1/topology/road-networks");
    return normalizeList<RoadNetwork>(data);
  }
  getRoadNetwork(networkId: string): Promise<RoadNetwork> {
    return this.requestData<RoadNetwork>(
      `/api/v1/topology/road-networks/${encodeURIComponent(networkId)}`);
  }

  // ---------- 围栏 ----------
  async listGeofences(): Promise<Geofence[]> {
    const data = await this.requestData<unknown>("/api/v1/geofences");
    return normalizeList<Geofence>(data);
  }
  createGeofence(input: CreateGeofenceInput): Promise<Geofence> {
    return this.requestData<Geofence>("/api/v1/geofences", {
      method: "POST", body: input,
    });
  }
  getGeofence(geofenceId: string): Promise<Geofence> {
    return this.requestData<Geofence>(
      `/api/v1/geofences/${encodeURIComponent(geofenceId)}`);
  }
  updateGeofence(
    geofenceId: string, input: UpdateGeofenceInput,
  ): Promise<Geofence> {
    return this.requestData<Geofence>(
      `/api/v1/geofences/${encodeURIComponent(geofenceId)}`,
      { method: "PATCH", body: input });
  }
  async deleteGeofence(geofenceId: string): Promise<void> {
    await this.requestData<unknown>(
      `/api/v1/geofences/${encodeURIComponent(geofenceId)}`,
      { method: "DELETE" });
  }

  // ---------- 事件 ----------
  /** GET /api/v1/events?trackId=&geofenceId= 历史事件。 */
  async listEvents(query: ListEventsQuery = {}): Promise<ServerEvent[]> {
    const params = new URLSearchParams();
    if (query.trackId) params.set("trackId", query.trackId);
    if (query.geofenceId) params.set("geofenceId", query.geofenceId);
    if (query.since) params.set("since", query.since);
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const qs = params.toString();
    const data = await this.requestData<unknown>(
      `/api/v1/events${qs ? `?${qs}` : ""}`);
    return normalizeList<unknown>(data).map(normalizeServerEvent);
  }

  /**
   * GET /api/v1/events/stream?since= SSE 实时事件（Bearer 头，fetch 流式读）。
   * 每帧回调 onEvent（已归一化）；流正常结束 resolve，HTTP 错误抛
   * AtlasApiError，调用方 abort 时以 AbortError reject（不吞）。
   */
  async streamEvents(options: {
    since?: string;
    signal?: AbortSignal;
    onEvent: (event: ServerEvent) => void;
  }): Promise<void> {
    const params = new URLSearchParams();
    if (options.since) params.set("since", options.since);
    const qs = params.toString();
    const path = `/api/v1/events/stream${qs ? `?${qs}` : ""}`;
    const url = this.baseUrl + path;
    const headers: Record<string, string> = { Accept: "text/event-stream" };
    if (this.accessKey) {
      headers[this.accessKeyHeader] = this.accessKeyHeader === "Authorization"
        ? `Bearer ${this.accessKey}` : this.accessKey;
    }
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: "GET", headers, signal: options.signal,
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw new AtlasNetworkError(url, error);
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let code = `HTTP_${response.status}`;
      let message = `事件流请求失败 HTTP ${response.status}：${url}`;
      try {
        const body = JSON.parse(text) as Record<string, unknown>;
        if (typeof body.code === "string") code = body.code;
        if (typeof body.message === "string") message = body.message;
      } catch { /* 非 JSON 错误体，保留 HTTP 口径 */ }
      throw new AtlasApiError(response.status, code, message);
    }
    if (!response.body) {
      throw new AtlasNetworkError(url, new Error("响应无流式 body"));
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const frame of parser.feed(decoder.decode(value, { stream: true }))) {
          options.onEvent(sseFrameToEvent(frame));
        }
      }
      for (const frame of parser.feed(decoder.decode())) {
        options.onEvent(sseFrameToEvent(frame));
      }
      for (const frame of parser.flush()) {
        options.onEvent(sseFrameToEvent(frame));
      }
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw new AtlasNetworkError(url, error);
    } finally {
      reader.releaseLock();
    }
  }

  // ---------- 轨迹 ----------
  createTrack(input: CreateTrackInput = {}): Promise<Track> {
    return this.requestData<Track>("/api/v1/tracks", {
      method: "POST", body: input,
    });
  }
  async listTracks(): Promise<Track[]> {
    const data = await this.requestData<unknown>("/api/v1/tracks");
    return normalizeList<Track>(data);
  }
  getTrack(trackId: string): Promise<Track> {
    return this.requestData<Track>(
      `/api/v1/tracks/${encodeURIComponent(trackId)}`);
  }
  /** POST /api/v1/tracks/positions 上报真实采样点，返回围栏事件与 gap。 */
  async reportPositions(
    input: ReportPositionsInput,
  ): Promise<ReportPositionsResult> {
    const data = await this.requestData<ReportPositionsResult>(
      "/api/v1/tracks/positions", { method: "POST", body: input });
    return {
      ...data,
      accepted: data?.accepted ?? 0,
      events: (data?.events ?? []).map(normalizeServerEvent),
      gaps: data?.gaps ?? [],
    };
  }
  /** GET /api/v1/tracks/:id/positions?gapSeconds= 采样点与 gap 分段依据。 */
  async getTrackPositions(
    trackId: string, options: { gapSeconds?: number } = {},
  ): Promise<TrackPositionsResult> {
    const params = new URLSearchParams();
    if (options.gapSeconds !== undefined) {
      params.set("gapSeconds", String(options.gapSeconds));
    }
    const qs = params.toString();
    const data = await this.requestData<TrackPositionsResult>(
      `/api/v1/tracks/${encodeURIComponent(trackId)}/positions${qs ? `?${qs}` : ""}`);
    return { ...data, points: data?.points ?? [], gaps: data?.gaps ?? [] };
  }
  async getTrackEvents(trackId: string): Promise<ServerEvent[]> {
    const data = await this.requestData<unknown>(
      `/api/v1/tracks/${encodeURIComponent(trackId)}/events`);
    return normalizeList<unknown>(data).map(normalizeServerEvent);
  }

  // ---------- 富资源类别 ----------
  /** GET /api/v1/resource-categories/templates 内置类别模板。 */
  async listResourceCategoryTemplates(): Promise<ResourceCategoryTemplate[]> {
    const data = await this.requestData<unknown>(
      "/api/v1/resource-categories/templates");
    return normalizeList<ResourceCategoryTemplate>(data);
  }
  async listResourceCategories(): Promise<ResourceCategory[]> {
    const data = await this.requestData<unknown>("/api/v1/resource-categories");
    return normalizeList<ResourceCategory>(data);
  }
  createResourceCategory(
    input: CreateResourceCategoryInput,
  ): Promise<ResourceCategory> {
    return this.requestData<ResourceCategory>("/api/v1/resource-categories", {
      method: "POST", body: input,
    });
  }
  /** registerResourceCategory：createResourceCategory 的业务别名。 */
  registerResourceCategory(
    input: CreateResourceCategoryInput,
  ): Promise<ResourceCategory> {
    return this.createResourceCategory(input);
  }
  getResourceCategory(categoryId: string): Promise<ResourceCategory> {
    return this.requestData<ResourceCategory>(
      `/api/v1/resource-categories/${encodeURIComponent(categoryId)}`);
  }
  updateResourceCategory(
    categoryId: string, input: UpdateResourceCategoryInput,
  ): Promise<ResourceCategory> {
    return this.requestData<ResourceCategory>(
      `/api/v1/resource-categories/${encodeURIComponent(categoryId)}`,
      { method: "PATCH", body: input });
  }
  async deleteResourceCategory(categoryId: string): Promise<void> {
    await this.requestData<unknown>(
      `/api/v1/resource-categories/${encodeURIComponent(categoryId)}`,
      { method: "DELETE" });
  }

  // ---------- 富资源 ----------
  /** GET /api/v1/resources?category=&bbox=&q=&prop.<field>= */
  async listResources(query: ListResourcesQuery = {}): Promise<Resource[]> {
    const params = new URLSearchParams();
    if (query.category) params.set("category", query.category);
    if (query.bbox) params.set("bbox", query.bbox.join(","));
    if (query.q) params.set("q", query.q);
    for (const [field, value] of Object.entries(query.props ?? {})) {
      params.set(`prop.${field}`, String(value));
    }
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    if (query.offset !== undefined) params.set("offset", String(query.offset));
    const qs = params.toString();
    const data = await this.requestData<unknown>(
      `/api/v1/resources${qs ? `?${qs}` : ""}`);
    return normalizeList<Resource>(data);
  }
  createResource(input: CreateResourceInput): Promise<Resource> {
    return this.requestData<Resource>("/api/v1/resources", {
      method: "POST", body: input,
    });
  }
  getResource(resourceId: string): Promise<Resource> {
    return this.requestData<Resource>(
      `/api/v1/resources/${encodeURIComponent(resourceId)}`);
  }
  updateResource(
    resourceId: string, input: UpdateResourceInput,
  ): Promise<Resource> {
    return this.requestData<Resource>(
      `/api/v1/resources/${encodeURIComponent(resourceId)}`,
      { method: "PATCH", body: input });
  }
  async deleteResource(resourceId: string): Promise<void> {
    await this.requestData<unknown>(
      `/api/v1/resources/${encodeURIComponent(resourceId)}`,
      { method: "DELETE" });
  }
}

/** 列表响应容错：数组本身，或 {items|layers|snapshots|assets:[...]}。 */
function normalizeList<T>(data: unknown): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === "object") {
    for (const key of [
      "items", "layers", "snapshots", "assets", "features",
      "geofences", "events", "tracks", "categories", "templates",
      "resources", "roadNetworks", "networks",
    ]) {
      const value = (data as Record<string, unknown>)[key];
      if (Array.isArray(value)) return value as T[];
    }
  }
  return [];
}

function normalizeFeatureList(data: unknown): AtlasFeature[] {
  if (Array.isArray(data)) return data as AtlasFeature[];
  if (data && typeof data === "object") {
    const record = data as Record<string, unknown>;
    if (Array.isArray(record.features)) return record.features as AtlasFeature[];
    // 后端批量建要素响应 {created:[ids], features: FeatureCollection}
    if (record.features && typeof record.features === "object" &&
        Array.isArray((record.features as Record<string, unknown>).features)) {
      return (record.features as { features: AtlasFeature[] }).features;
    }
    if (record.type === "Feature") return [data as AtlasFeature];
  }
  return [];
}

function unwrapSceneDocument(data: unknown): Scene {
  if (data && typeof data === "object" &&
      "document" in (data as Record<string, unknown>) &&
      (data as { document: unknown }).document &&
      typeof (data as { document: unknown }).document === "object") {
    return (data as { document: Scene }).document;
  }
  return data as Scene;
}

function normalizeFeatureCollection(data: unknown): AtlasFeatureCollection {
  if (data && typeof data === "object") {
    const record = data as Record<string, unknown>;
    if (record.type === "FeatureCollection" && Array.isArray(record.features)) {
      return data as AtlasFeatureCollection;
    }
    if (Array.isArray(record.features)) {
      return { type: "FeatureCollection", features: record.features as AtlasFeature[] };
    }
    if (Array.isArray(data)) {
      return { type: "FeatureCollection", features: data as AtlasFeature[] };
    }
  }
  return { type: "FeatureCollection", features: [] };
}
