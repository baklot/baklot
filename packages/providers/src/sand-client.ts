import { paidFetch } from "../../core/src/spend-authority.ts";

/** Sand Ark API reference: platform.sand.ai/docs/ark-generations/ */
export const SAND_TASKS_URL = "https://api.sand.ai/compatible/ark/api/v3/contents/generations/tasks";
export type SandFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
export type SandTransport = (endpoint: string, input: RequestInfo | URL, init?: RequestInit, fetchFn?: SandFetch) => Promise<Response>;

export class SandError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "SandError";
  }
}

export interface SandCreate {
  readonly model: "magi-2";
  readonly content: readonly ({ readonly type: "text"; readonly text: string } | { readonly type: "image_url"; readonly role: "first_frame"; readonly image_url: { readonly url: string } })[];
  readonly duration: number;
  readonly ratio: string;
  readonly resolution: "1080p";
  readonly generate_audio: boolean;
  readonly seed?: number;
}

export type SandTask =
  | { readonly status: "queued" | "running" }
  | { readonly status: "succeeded"; readonly videoUrl: string }
  | { readonly status: "failed" | "expired" | "cancelled"; readonly code: string; readonly message: string };

export class SandClient {
  constructor(private readonly apiKey: string, private readonly fetchFn: SandFetch = globalThis.fetch, private readonly transport: SandTransport = paidFetch) {
    if (!apiKey.trim()) throw new SandError(401, "MISSING_KEY", "Sand API key is required");
  }

  private async request(url: string, method: "POST" | "GET", body?: string): Promise<Record<string, unknown>> {
    const response = await this.transport(method === "POST" ? "sand.video" : "sand.video.poll", url, {
      method, headers: { Authorization: `Bearer ${this.apiKey}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body }), signal: AbortSignal.timeout(30_000), redirect: "error",
    }, this.fetchFn);
    let data: unknown;
    try { data = await response.json(); } catch { throw new SandError(response.status, "INVALID_JSON", "Sand returned invalid JSON"); }
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new SandError(response.status, "INVALID_RESPONSE", "Sand returned an invalid response");
    const record = data as Record<string, unknown>;
    if (!response.ok) {
      const error = record.error;
      if (response.status === 400 && error && typeof error === "object" && !Array.isArray(error) && (error as Record<string, unknown>).code === "InsufficientBalance") {
        throw new SandError(response.status, "InsufficientBalance", "Sand reported insufficient balance");
      }
      throw new SandError(response.status, "HTTP_ERROR", `Sand request failed with HTTP ${response.status}`);
    }
    return record;
  }

  /** Creation is non-idempotent. A failed or lost response must never be retried implicitly. */
  async create(input: SandCreate): Promise<string> {
    return this.createPrepared(JSON.stringify(input));
  }

  /** Submit the exact bytes admitted by the hosted operation. */
  async createPrepared(body: string): Promise<string> {
    const result = await this.request(SAND_TASKS_URL, "POST", body);
    if (typeof result.id !== "string" || !result.id) throw new SandError(502, "INVALID_ID", "Sand create response did not contain an ID");
    return result.id;
  }

  async get(id: string): Promise<SandTask> {
    if (!id) throw new SandError(400, "INVALID_ID", "Sand task ID is required");
    const result = await this.request(`${SAND_TASKS_URL}/${encodeURIComponent(id)}`, "GET");
    if (result.id !== undefined && result.id !== id) throw new SandError(502, "INVALID_ID", "Sand returned a different task ID");
    if (result.status === "queued" || result.status === "running") return { status: result.status };
    if (result.status === "succeeded") {
      const content = result.content && typeof result.content === "object" ? result.content as Record<string, unknown> : {};
      if (typeof content.video_url !== "string" || !content.video_url) throw new SandError(502, "INVALID_RESPONSE", "Sand succeeded without a video URL");
      return { status: "succeeded", videoUrl: content.video_url };
    }
    if (result.status === "failed" || result.status === "expired" || result.status === "cancelled") {
      return { status: result.status, code: result.status, message: `Sand task ${result.status}` };
    }
    throw new SandError(502, "INVALID_STATUS", "Sand returned an unknown task status");
  }
}
