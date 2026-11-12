/**
 * Oxen.ai async-queue client (studio-application phase E, slice E6). Each route used here is documented at
 * docs.oxen.ai/inference-api/reference/async_queue.md: POST, GET and DELETE under https://hub.oxen.ai/api/ai/queue with
 * a bearer key. The client never retries. A caller whose enqueue outcome is unknown reconciles by listing the operation
 * folder (see oxen-video.ts); it never enqueues again.
 */
import { paidFetch } from "../../core/src/spend-authority.ts";

export const OXEN_API_BASE_URL = "https://hub.oxen.ai";
export const OXEN_QUEUE_PATH = "/api/ai/queue";
/** Spend endpoint for enqueue and cancel. */
export const OXEN_VIDEO_ENDPOINT = "oxen.video";
/** Spend endpoint for reads: one generation, and the folder listing used for reconciliation. */
export const OXEN_POLL_ENDPOINT = "oxen.video.poll";

export const OXEN_GENERATION_STATUSES = ["queued", "processing", "succeeded", "failed", "cancelled"] as const;
export type OxenGenerationStatus = (typeof OXEN_GENERATION_STATUSES)[number];

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class OxenError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly responseBody: string = "",
  ) {
    super(`Oxen API error (${status}, code: ${code}): ${message}`);
    this.name = "OxenError";
  }
}

export interface OxenGeneration {
  readonly generationId: string;
  readonly status: OxenGenerationStatus;
  /** Signed link, present when succeeded. Oxen re-signs it on every read; it expires after one hour. */
  readonly resultUrl: string | null;
  readonly errorMessage: string | null;
  readonly targetRepo: string | null;
  readonly targetDirectory: string | null;
}

export interface OxenListFilter {
  readonly repo: string;
  readonly folder: string;
  readonly status: OxenGenerationStatus;
  readonly namespace?: string | undefined;
}

export interface OxenClientConfig {
  /** Explicit key. When omitted, OXEN_API_KEY from the environment is used. An explicit empty key is no key. */
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly fetchFn?: FetchFn | undefined;
}

const GENERATION_ID = /^[A-Za-z0-9-]{1,64}$/;

export function resolveOxenApiKey(explicit?: string | undefined): string | undefined {
  const value = explicit !== undefined ? explicit.trim() : (process.env["OXEN_API_KEY"] ?? "").trim();
  return value.length > 0 ? value : undefined;
}

export function assertOxenGenerationId(generationId: string): string {
  if (!GENERATION_ID.test(generationId)) throw new OxenError(400, "INVALID_GENERATION_ID", "Invalid Oxen generation id");
  return generationId;
}

export class OxenClient {
  readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly fetchFn: FetchFn;

  constructor(config: OxenClientConfig = {}) {
    this.baseUrl = (config.baseUrl ?? OXEN_API_BASE_URL).replace(/\/+$/, "");
    this.apiKey = resolveOxenApiKey(config.apiKey);
    this.fetchFn = config.fetchFn ?? globalThis.fetch;
  }

  queueUrl(): string {
    return `${this.baseUrl}${OXEN_QUEUE_PATH}`;
  }

  /** Enqueues one generation. The caller sends num_generations 1 in body and the response must hold exactly one. */
  async enqueue(body: Record<string, unknown>): Promise<{ generationId: string; rawResponse: unknown }> {
    const raw = await this.send(OXEN_VIDEO_ENDPOINT, "POST", this.queueUrl(), body);
    const list = objectOf(raw)?.["generations"];
    if (!Array.isArray(list) || list.length !== 1) {
      throw new OxenError(502, "INVALID_ENQUEUE_RESPONSE", "Oxen enqueue must return exactly one generation", JSON.stringify(raw));
    }
    const item = objectOf(list[0]);
    const id = item?.["generation_id"];
    if (typeof id !== "string" || !isGenerationStatus(item?.["status"])) {
      throw new OxenError(502, "INVALID_ENQUEUE_RESPONSE", "Oxen enqueue response lacks a generation_id or a known status", JSON.stringify(raw));
    }
    return { generationId: assertOxenGenerationId(id), rawResponse: raw };
  }

  async getGeneration(generationId: string): Promise<OxenGeneration> {
    const id = assertOxenGenerationId(generationId);
    return parseGeneration(await this.send(OXEN_POLL_ENDPOINT, "GET", `${this.queueUrl()}/${id}`));
  }

  /** Lists one status in one repository folder. Oxen returns only active generations unless a status is given. */
  async listGenerations(filter: OxenListFilter): Promise<readonly OxenGeneration[]> {
    const query = new URLSearchParams({ repo: filter.repo, folder: filter.folder, status: filter.status });
    if (filter.namespace !== undefined) query.set("namespace", filter.namespace);
    const raw = await this.send(OXEN_POLL_ENDPOINT, "GET", `${this.queueUrl()}?${query.toString()}`);
    const list = objectOf(raw)?.["generations"];
    if (!Array.isArray(list)) throw new OxenError(502, "INVALID_LIST_RESPONSE", "Oxen list response has no generations array", JSON.stringify(raw));
    return list.map(parseGeneration);
  }

  async cancelGeneration(generationId: string): Promise<void> {
    const id = assertOxenGenerationId(generationId);
    const raw = await this.send(OXEN_VIDEO_ENDPOINT, "DELETE", `${this.queueUrl()}/${id}`);
    const body = objectOf(raw);
    if (body?.["status"] !== "success" || body["generation_id"] !== id) {
      throw new OxenError(502, "INVALID_CANCEL_RESPONSE", "Oxen cancel did not confirm the generation", JSON.stringify(raw));
    }
  }

  private async send(endpointId: string, method: "GET" | "POST" | "DELETE", url: string, body?: unknown): Promise<unknown> {
    if (this.apiKey === undefined) {
      throw new OxenError(401, "OXEN_CREDENTIAL_MISSING", "Oxen API key is required (set OXEN_API_KEY)");
    }
    const headers: Record<string, string> = { Authorization: `Bearer ${this.apiKey}`, "User-Agent": "backlot" };
    const init: RequestInit = body === undefined ? { method, headers } : { method, headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) };
    const response = await paidFetch(endpointId, url, init, this.fetchFn);
    const text = await response.text();
    if (!response.ok) throw oxenHttpError(response.status, text);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new OxenError(response.status, "INVALID_JSON", "Oxen returned invalid JSON", text);
    }
  }
}

/** The documented error body is { error: { type, title?, detail?, message? }, status, status_message }. */
function oxenHttpError(status: number, text: string): OxenError {
  const parsed = safeParse(text);
  const error = objectOf(objectOf(parsed)?.["error"]);
  const rawType = error?.["type"];
  const type = typeof rawType === "string" ? rawType : undefined;
  if (status === 401 || type === "unauthenticated") {
    return new OxenError(status, "OXEN_AUTHENTICATION_FAILED", "Oxen rejected the API key", text);
  }
  const statusMessage = objectOf(parsed)?.["status_message"];
  const code = type ?? (typeof statusMessage === "string" ? statusMessage : String(status));
  const detail = error?.["message"] ?? error?.["detail"] ?? error?.["title"];
  return new OxenError(status, code, typeof detail === "string" ? detail : "Oxen request failed", text);
}

function parseGeneration(raw: unknown): OxenGeneration {
  const body = objectOf(raw);
  const id = body?.["generation_id"];
  const status = body?.["status"];
  if (typeof id !== "string" || !isGenerationStatus(status)) {
    throw new OxenError(502, "INVALID_GENERATION", "Oxen generation lacks a generation_id or a known status", JSON.stringify(raw));
  }
  return {
    generationId: assertOxenGenerationId(id),
    status,
    resultUrl: stringOrNull(body?.["result_url"]),
    errorMessage: stringOrNull(body?.["error_message"]),
    targetRepo: stringOrNull(body?.["target_repo"]),
    targetDirectory: stringOrNull(body?.["target_directory"]),
  };
}

export function isGenerationStatus(value: unknown): value is OxenGenerationStatus {
  return typeof value === "string" && (OXEN_GENERATION_STATUSES as readonly string[]).includes(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
