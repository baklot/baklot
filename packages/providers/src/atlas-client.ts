import { readFileSync } from "node:fs";
import {
  calculateAtlasUpperBoundCents,
  type AtlasBalanceInfo,
  type AtlasQuoteResult,
  ATLAS_SETTLE_BASIS,
} from "./atlas-calculate.ts";
import {
  requireCredential,
  resolveCredential,
  type ResolveCredentialOptions,
} from "./credentials.ts";
import { paidFetch } from "../../core/src/spend-authority.ts";

export const ATLAS_API_BASE_URL = "https://api.atlascloud.ai";

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class AtlasError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | number,
    message: string,
    readonly responseBody: string = "",
  ) {
    super(`Atlas Cloud API error (${status}, code: ${code}): ${message}`);
    this.name = "AtlasError";
  }
}

export interface AtlasClientConfig {
  readonly apiKey?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly pollTimeoutMs?: number | undefined;
  readonly disableKeychain?: boolean | undefined;
  readonly fetchFn?: FetchFn | undefined;
}

export function resolveAtlasApiKey(
  apiKey?: string | undefined,
  options: { readonly disableKeychain?: boolean | undefined } = {},
): string | undefined {
  return resolveCredential("atlascloud", {
    explicitKey: apiKey,
    disableKeychain: options.disableKeychain,
  });
}

export function requireAtlasApiKey(
  apiKey?: string | undefined,
  options: { readonly disableKeychain?: boolean | undefined } = {},
): string {
  try {
    return requireCredential("atlascloud", {
      explicitKey: apiKey,
      disableKeychain: options.disableKeychain,
    });
  } catch {
    throw new AtlasError(
      401,
      "ATLAS_CREDENTIAL_MISSING",
      "Atlas Cloud API key is required (set ATLASCLOUD_API_KEY or store in macOS Keychain under service 'backlot.atlascloud', account 'api-key')",
    );
  }
}

export interface AtlasUploadMediaOptions {
  readonly filename?: string | undefined;
  readonly mimeType?: string | undefined;
}

export interface AtlasUploadMediaResult {
  readonly url: string;
  readonly filename?: string | undefined;
  readonly size?: number | undefined;
  readonly rawResponse: unknown;
}

export interface AtlasCalculateInput {
  readonly model: string;
  readonly duration?: number | undefined;
  readonly resolution?: string | undefined;
  readonly ratio?: string | undefined;
  readonly draft?: boolean | undefined;
  readonly [key: string]: unknown;
}

export interface AtlasCalculateQuote extends AtlasQuoteResult {
  readonly originPriceDollars?: number | undefined;
  readonly priceDollars?: number | undefined;
  readonly discount?: string | undefined;
  readonly estimatedTokens?: number | undefined;
  readonly rawResponse: unknown;
}

export interface AtlasSubmitOptions {
  readonly idempotencyKey?: string | undefined;
  readonly endpointId?: string | undefined;
}

export interface AtlasSubmitResult {
  readonly predictionId: string;
  readonly rawResponse: unknown;
}

export type AtlasTaskStatus = "created" | "processing" | "completed" | "failed" | "pending";

export interface AtlasPollStatus {
  readonly status: AtlasTaskStatus;
  readonly outputs?: readonly string[] | undefined;
  readonly videoUrl?: string | undefined;
  readonly error?: string | undefined;
  readonly price?: string | number | undefined;
  readonly completionTokens?: number | undefined;
  readonly totalTokens?: number | undefined;
  readonly rawResponse: unknown;
}

export interface AtlasPollUntilDoneOptions {
  readonly pollIntervalMs?: number | undefined;
  readonly pollTimeoutMs?: number | undefined;
  readonly endpointId?: string | undefined;
}

export interface AtlasPollDoneResult {
  readonly predictionId: string;
  readonly resultUrl: string;
  readonly outputs: readonly string[];
  readonly rawResponse: unknown;
}

/** Where to poll a submitted prediction: the URL its response names under `urls.get`, else its id. */
export function atlasPollTarget(rawResponse: unknown, predictionId: string): string {
  if (rawResponse && typeof rawResponse === "object") {
    if ("data" in rawResponse && rawResponse.data && typeof rawResponse.data === "object") {
      const dataObj = rawResponse.data;
      if ("urls" in dataObj && dataObj.urls && typeof dataObj.urls === "object") {
        const urlsObj = dataObj.urls;
        if ("get" in urlsObj && typeof urlsObj.get === "string" && urlsObj.get.length > 0) {
          return urlsObj.get;
        }
      }
    }
    if ("urls" in rawResponse && rawResponse.urls && typeof rawResponse.urls === "object") {
      const urlsObj = rawResponse.urls;
      if ("get" in urlsObj && typeof urlsObj.get === "string" && urlsObj.get.length > 0) {
        return urlsObj.get;
      }
    }
  }
  return predictionId;
}

/** The price a completed prediction reports it settled at, in dollars, or undefined when it reports none. */
export function atlasSettledPriceDollars(rawResponse: unknown): number | undefined {
  if (rawResponse && typeof rawResponse === "object") {
    if ("data" in rawResponse && rawResponse.data && typeof rawResponse.data === "object") {
      const dataObj = rawResponse.data as Record<string, unknown>;
      if ("price" in dataObj && dataObj.price !== undefined && dataObj.price !== null) {
        const p =
          typeof dataObj.price === "string"
            ? parseFloat(dataObj.price)
            : typeof dataObj.price === "number"
              ? dataObj.price
              : NaN;
        if (Number.isFinite(p) && p >= 0) {
          return p;
        }
      }
    }
    if ("price" in rawResponse && (rawResponse as Record<string, unknown>).price !== undefined) {
      const rawPrice = (rawResponse as Record<string, unknown>).price;
      const p =
        typeof rawPrice === "string"
          ? parseFloat(rawPrice)
          : typeof rawPrice === "number"
            ? rawPrice
            : NaN;
      if (Number.isFinite(p) && p >= 0) {
        return p;
      }
    }
  }
  return undefined;
}

export class AtlasClient {
  readonly baseUrl: string;
  private readonly apiKeyOverride?: string | undefined;
  private readonly disableKeychain: boolean;
  private readonly pollIntervalMs: number;
  private readonly pollTimeoutMs: number;
  private readonly fetchFn: FetchFn;

  constructor(config: AtlasClientConfig = {}) {
    this.apiKeyOverride = config.apiKey;
    this.baseUrl = (config.baseUrl ?? ATLAS_API_BASE_URL).replace(/\/+$/, "");
    this.disableKeychain = config.disableKeychain ?? false;
    this.pollIntervalMs = config.pollIntervalMs ?? 2000;
    this.pollTimeoutMs = config.pollTimeoutMs ?? 600000;
    this.fetchFn = config.fetchFn ?? globalThis.fetch;
  }

  getApiKey(): string {
    return requireAtlasApiKey(this.apiKeyOverride, {
      disableKeychain: this.disableKeychain,
    });
  }

  tryGetApiKey(): string | undefined {
    return resolveAtlasApiKey(this.apiKeyOverride, {
      disableKeychain: this.disableKeychain,
    });
  }

  async uploadMedia(
    input: Uint8Array | Blob | Buffer | string,
    options: AtlasUploadMediaOptions = {},
  ): Promise<AtlasUploadMediaResult> {
    const apiKey = this.getApiKey();

    let blob: Blob;
    let filename = options.filename;

    if (typeof input === "string") {
      // Input is a local file path
      const bytes = readFileSync(input);
      blob = new Blob([bytes], { type: options.mimeType ?? "application/octet-stream" });
      if (!filename) {
        const lastSlash = input.lastIndexOf("/");
        filename = lastSlash !== -1 ? input.slice(lastSlash + 1) : input;
      }
    } else if (input instanceof Uint8Array || (typeof Buffer !== "undefined" && Buffer.isBuffer(input))) {
      const copy = new Uint8Array(input.byteLength);
      copy.set(input);
      blob = new Blob([copy.buffer as ArrayBuffer], { type: options.mimeType ?? "application/octet-stream" });
    } else if (input instanceof Blob) {
      blob = input;
    } else {
      throw new AtlasError(400, "INVALID_INPUT", "Atlas uploadMedia input must be a Blob, Uint8Array, Buffer, or file path");
    }

    if (!filename) {
      filename = "media.bin";
    }

    if (blob.size === 0) {
      throw new AtlasError(400, "MISSING_FILE", "Atlas uploadMedia requires a non-empty media file");
    }

    const formData = new FormData();
    formData.append("file", blob, filename);

    const res = await paidFetch(
      "atlas.upload",
      `${this.baseUrl}/api/v1/model/uploadMedia`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "User-Agent": "backlot",
        },
        body: formData,
      },
      this.fetchFn
    );

    const text = await res.text();
    if (!res.ok) {
      let parsed: Record<string, unknown> | undefined;
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch { }
      const code = (parsed?.code as number | string | undefined) ?? res.status;
      const msg = (parsed?.msg as string | undefined) ?? (parsed?.message as string | undefined) ?? text;
      throw new AtlasError(res.status, code, msg, text);
    }

    let parsed: {
      code?: number;
      message?: string;
      msg?: string;
      url?: string;
      data?: {
        download_url?: string;
        url?: string;
        filename?: string;
        size?: number;
      };
    };
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new AtlasError(res.status, "INVALID_JSON", `Atlas uploadMedia returned invalid JSON: ${text}`, text);
    }

    const url = parsed.data?.download_url ?? parsed.data?.url ?? parsed.url;
    if (!url) {
      throw new AtlasError(res.status, "UPLOAD_FAILED", "Atlas uploadMedia response missing media URL", text);
    }

    return {
      url,
      filename: parsed.data?.filename ?? filename,
      size: parsed.data?.size ?? blob.size,
      rawResponse: parsed,
    };
  }

  async calculate(
    input: AtlasCalculateInput,
    options: { readonly endpointId?: string | undefined } = {},
  ): Promise<AtlasCalculateQuote> {
    const apiKey = this.getApiKey();

    const res = await paidFetch(
      options.endpointId ?? "atlas.image",
      `${this.baseUrl}/api/v1/model/calculate`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "User-Agent": "backlot",
        },
        body: JSON.stringify(input),
      },
      this.fetchFn
    );

    const text = await res.text();
    if (!res.ok) {
      let parsed: Record<string, unknown> | undefined;
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch { }
      const code = (parsed?.code as number | string | undefined) ?? res.status;
      const msg = (parsed?.msg as string | undefined) ?? (parsed?.message as string | undefined) ?? text;
      throw new AtlasError(res.status, code, msg, text);
    }

    let parsed: {
      code?: number;
      msg?: string;
      message?: string;
      data?: {
        price?: string | number;
        origin_price?: string | number;
        discount?: string;
        estimated?: boolean;
        estimated_tokens?: number;
        cost_credits?: number;
        estimated_cost_cents?: number;
        token_billed?: boolean;
      };
    };
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new AtlasError(res.status, "INVALID_JSON", `Atlas calculate returned invalid JSON: ${text}`, text);
    }

    const data = parsed.data;
    let estimatedCents = 0;
    let priceDollars: number | undefined;
    let originPriceDollars: number | undefined;

    if (data?.estimated_cost_cents !== undefined && Number.isFinite(data.estimated_cost_cents)) {
      estimatedCents = data.estimated_cost_cents;
    } else if (data?.price !== undefined) {
      priceDollars = typeof data.price === "string" ? parseFloat(data.price) : data.price;
      if (Number.isFinite(priceDollars)) {
        estimatedCents = Math.round(priceDollars * 100 * 1000) / 1000;
      }
    }

    if (data?.origin_price !== undefined) {
      originPriceDollars = typeof data.origin_price === "string" ? parseFloat(data.origin_price) : data.origin_price;
    }

    const isTokenBilled = data?.token_billed !== false;
    const upperBoundCents = calculateAtlasUpperBoundCents(estimatedCents, isTokenBilled);

    return {
      model: input.model,
      estimatedCents,
      upperBoundCents,
      settleBasis: ATLAS_SETTLE_BASIS,
      priceDollars,
      originPriceDollars,
      discount: data?.discount,
      estimatedTokens: data?.estimated_tokens,
      rawResponse: parsed,
    };
  }

  async submit(
    endpoint: string,
    body: Record<string, unknown> | string,
    options: AtlasSubmitOptions = {},
  ): Promise<AtlasSubmitResult> {
    const apiKey = this.getApiKey();

    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "User-Agent": "backlot",
    };
    if (options.idempotencyKey) {
      headers["Idempotency-Key"] = options.idempotencyKey;
    }

    const targetUrl = endpoint.startsWith("http")
      ? endpoint
      : `${this.baseUrl}${endpoint.startsWith("/") ? "" : "/"}${endpoint}`;

    const res = await paidFetch(
      options.endpointId ?? "atlas.image",
      targetUrl,
      {
        method: "POST",
        headers,
        body: typeof body === "string" ? body : JSON.stringify(body),
      },
      this.fetchFn
    );

    const text = await res.text();
    if (!res.ok) {
      let parsed: Record<string, unknown> | undefined;
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch { }
      const code = (parsed?.code as number | string | undefined) ?? res.status;
      const msg = (parsed?.msg as string | undefined) ?? (parsed?.message as string | undefined) ?? text;
      throw new AtlasError(res.status, code, msg, text);
    }

    let parsed: {
      code?: number | string;
      msg?: string;
      message?: string;
      data?: { id?: string };
      id?: string;
    };
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new AtlasError(res.status, "INVALID_JSON", `Atlas submit returned invalid JSON: ${text}`, text);
    }

    const envelopeCode = parsed.code;
    if (
      (envelopeCode !== undefined && envelopeCode !== 200 && envelopeCode !== "200") ||
      (!parsed.data?.id && !parsed.id)
    ) {
      const code = parsed.code ?? "SUBMIT_FAILED";
      const msg = parsed.msg ?? parsed.message ?? "Atlas submission failed";
      throw new AtlasError(res.status, code, msg, text);
    }

    const predictionId = parsed.data?.id ?? parsed.id!;
    return {
      predictionId,
      rawResponse: parsed,
    };
  }

  async poll(
    predictionIdOrUrl: string,
    options: { readonly endpointId?: string | undefined } = {},
  ): Promise<AtlasPollStatus> {
    const apiKey = this.getApiKey();

    const targetUrl = predictionIdOrUrl.startsWith("http")
      ? predictionIdOrUrl
      : `${this.baseUrl}/api/v1/model/prediction/${encodeURIComponent(predictionIdOrUrl)}`;

    const res = await paidFetch(
      options.endpointId ?? "atlas.image",
      targetUrl,
      {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "User-Agent": "backlot",
        },
      },
      this.fetchFn
    );

    const text = await res.text();
    if (!res.ok) {
      let parsed: Record<string, unknown> | undefined;
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch { }
      const code = (parsed?.code as number | string | undefined) ?? res.status;
      const msg = (parsed?.msg as string | undefined) ?? (parsed?.message as string | undefined) ?? text;
      throw new AtlasError(res.status, code, msg, text);
    }

    let parsed: {
      code?: number | string;
      msg?: string;
      message?: string;
      data?: {
        id?: string;
        status?: string;
        outputs?: readonly string[] | null;
        video_url?: string;
        url?: string;
        error?: string;
        price?: string | number;
        completion_tokens?: number;
        total_tokens?: number;
      };
    };
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new AtlasError(res.status, "INVALID_JSON", `Atlas poll returned invalid JSON: ${text}`, text);
    }

    if (
      parsed.code !== undefined &&
      parsed.code !== 200 &&
      parsed.code !== "200"
    ) {
      const code = parsed.code;
      const msg = parsed.msg ?? parsed.message ?? text;
      throw new AtlasError(res.status, code, msg, text);
    }

    const data = parsed.data;
    const rawStatus = (data?.status ?? "").toLowerCase();

    if (rawStatus === "completed" || rawStatus === "succeeded" || rawStatus === "success") {
      const outputs = data?.outputs && data.outputs.length > 0
        ? data.outputs
        : data?.video_url
          ? [data.video_url]
          : data?.url
            ? [data.url]
            : undefined;

      const price = data?.price;
      const completionTokens = typeof data?.completion_tokens === "number"
        ? data.completion_tokens
        : (typeof data?.total_tokens === "number" ? data.total_tokens : undefined);
      const totalTokens = typeof data?.total_tokens === "number" ? data.total_tokens : undefined;

      return {
        status: "completed",
        outputs,
        videoUrl: outputs?.[0],
        price,
        completionTokens,
        totalTokens,
        rawResponse: parsed,
      };
    }

    if (rawStatus === "failed") {
      const error = data?.error ?? parsed.msg ?? parsed.message ?? "Atlas task failed";
      return {
        status: "failed",
        error,
        rawResponse: parsed,
      };
    }

    if (rawStatus === "processing" || rawStatus === "running") {
      return {
        status: "processing",
        rawResponse: parsed,
      };
    }

    return {
      status: rawStatus === "created" ? "created" : "pending",
      rawResponse: parsed,
    };
  }

  async pollUntilDone(
    predictionIdOrUrl: string,
    options: AtlasPollUntilDoneOptions = {},
  ): Promise<AtlasPollDoneResult> {
    const pollIntervalMs = options.pollIntervalMs ?? this.pollIntervalMs;
    const pollTimeoutMs = options.pollTimeoutMs ?? this.pollTimeoutMs;
    const pollStart = Date.now();

    const predictionId = predictionIdOrUrl.startsWith("http")
      ? predictionIdOrUrl.split("/").pop() ?? predictionIdOrUrl
      : predictionIdOrUrl;

    while (Date.now() - pollStart < pollTimeoutMs) {
      if (pollIntervalMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, pollIntervalMs));
      }

      const status = await this.poll(
        predictionIdOrUrl,
        options.endpointId !== undefined ? { endpointId: options.endpointId } : {},
      );

      if (status.status === "failed") {
        throw new AtlasError(200, "GENERATION_FAILED", status.error ?? "Atlas generation failed");
      }

      if (status.status === "completed") {
        const outputs = status.outputs;
        if (!outputs || outputs.length === 0 || !outputs[0]) {
          throw new AtlasError(
            200,
            "EMPTY_OUTPUTS",
            `Task ${predictionId} completed but returned no outputs`,
          );
        }
        return {
          predictionId,
          resultUrl: outputs[0],
          outputs,
          rawResponse: status.rawResponse,
        };
      }
    }

    throw new AtlasError(
      408,
      "TIMEOUT",
      `Atlas task ${predictionId} timed out after ${pollTimeoutMs}ms`,
    );
  }

  async getBalance(): Promise<AtlasBalanceInfo> {
    const apiKey = this.getApiKey();

    const res = await paidFetch(
      "atlas.balance",
      `${this.baseUrl}/public/v1/balance`,
      {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "User-Agent": "backlot",
        },
      },
      this.fetchFn
    );

    const text = await res.text();
    if (!res.ok) {
      throw new AtlasError(res.status, "BALANCE_FETCH_FAILED", `Failed to fetch balance: ${text}`, text);
    }

    const parsed = JSON.parse(text) as {
      available?: { value: string };
      cash?: { value: string };
      frozen?: { value: string };
    };

    const availableDollars = parseFloat(parsed.available?.value ?? "0");
    const cashDollars = parseFloat(parsed.cash?.value ?? "0");
    const frozenDollars = parseFloat(parsed.frozen?.value ?? "0");

    return {
      availableCents: Math.round(availableDollars * 100),
      cashCents: Math.round(cashDollars * 100),
      frozenCents: Math.round(frozenDollars * 100),
    };
  }
}
