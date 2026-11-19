import type { GenerationOutcome, Submission } from "../../core/src/ports.ts";
import { KieError, type KieConfig } from "./kie.ts";
import { paidFetch } from "../../core/src/spend-authority.ts";
import { responseContainsCredential } from "../../core/src/secret-scan.ts";

interface KieCreateTaskResponse {
 readonly code?: number;
 readonly msg?: string;
 readonly data?: {
  readonly taskId?: string;
 };
}

interface KieRecordInfoData {
 readonly taskId?: string;
 readonly state?: string;
 readonly resultJson?: string;
 readonly failCode?: string;
 readonly failMsg?: string;
 readonly creditsConsumed?: number;
}

interface KieRecordInfoResponse {
 readonly code?: number;
 readonly msg?: string;
 readonly data?: KieRecordInfoData;
}

interface KieResultJson {
 readonly resultUrls?: readonly string[];
 readonly video_url?: string;
 readonly url?: string;
 readonly download_url?: string;
}

/**
 * Shared KIE.ai job client.
 *
 * Owns authenticated createTask submission, recordInfo polling, and immediate
 * result download. Expiring vendor URLs are never storage: output bytes are
 * downloaded immediately upon task success.
 */
export class KieJobClient {
 readonly apiKey: string | undefined;
 readonly baseUrl: string;
 readonly centsPerCredit: number;

 constructor(config: KieConfig = {}) {
  this.apiKey = config.apiKey ?? process.env.KIE_API_KEY;
  this.baseUrl = config.baseUrl ?? "https://api.kie.ai";
  this.centsPerCredit = config.centsPerCredit ?? 0.5;
 }

 async createTask(
  model: string,
  input: Readonly<Record<string, unknown>>,
  idempotencyKey: string,
  maxCents: number | null = null
 ): Promise<Submission> {
  const key = this.apiKey;
  if (!key) {
   throw new KieError(401, "UNAUTHORIZED", "KIE_API_KEY is not configured", "");
  }

  const endpoint = `${this.baseUrl}/api/v1/jobs/createTask`;

  let res: Response;
  let responseText: string;
  try {
   res = await paidFetch("kie.video", endpoint, {
    method: "POST",
    headers: {
     Authorization: `Bearer ${key}`,
     "Content-Type": "application/json",
     "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify({ model, input }),
   });
   responseText = await res.text();
  } catch (error) {
   const message = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
   if (responseContainsCredential(message, key) || (error instanceof KieError && responseContainsCredential(error.responseBody, key))) throw new KieError(502, "UNSAFE_RESPONSE", "KIE response cannot be retained safely", "");
   throw error;
  }
  if (responseContainsCredential(responseText, key) || responseContainsCredential(res.statusText, key)) throw new KieError(502, "UNSAFE_RESPONSE", "KIE response cannot be retained safely", "");
  if (!res.ok) {
   throw new KieError(res.status, res.status, res.statusText, responseText);
  }

  let parsed: KieCreateTaskResponse;
  try {
   parsed = JSON.parse(responseText);
  } catch {
   throw new KieError(500, "INVALID_JSON", "KIE returned non-JSON response", responseText);
  }

  if (parsed.code !== 200 || !parsed.data?.taskId) {
   throw new KieError(res.status, parsed.code ?? 500, parsed.msg || "Failed to create task", responseText);
  }

  return {
   providerJobId: parsed.data.taskId,
   maxCents,
  };
 }

 async poll(providerJobId: string): Promise<GenerationOutcome> {
  const key = this.apiKey;
  if (!key) {
   return {
    kind: "failed",
    reason: "KIE_API_KEY is not configured",
    retryable: false,
   };
  }

  if (responseContainsCredential(providerJobId, key)) return { kind: "failed", reason: "KIE poll response cannot be retained safely", retryable: true };
  const endpoint = `${this.baseUrl}/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(providerJobId)}`;
  let res: Response;
  try {
   res = await paidFetch("kie.video", endpoint, {
    headers: {
     Authorization: `Bearer ${key}`,
    },
   });
  } catch (err) {
   return {
    kind: "failed",
    reason: responseContainsCredential(err instanceof Error ? err.message : String(err), key) ? "Network error polling KIE task" : `Network error polling KIE task: ${err instanceof Error ? err.message : String(err)}`,
    retryable: true,
   };
  }
  if (responseContainsCredential(res.statusText, key)) return { kind: "failed", reason: "KIE poll response cannot be retained safely", retryable: true };

  if (res.status === 429) {
   return { kind: "pending" };
  }

  if (res.status >= 500) {
   return {
    kind: "failed",
    reason: `KIE server error (${res.status}): ${res.statusText}`,
    retryable: true,
   };
  }

  let responseText: string;
  try { responseText = await res.text(); }
  catch { return { kind: "failed", reason: "KIE poll response could not be read", retryable: true }; }
  if (responseContainsCredential(responseText, key)) return { kind: "failed", reason: "KIE poll response cannot be retained safely", retryable: true };
  if (!res.ok) {
   return {
    kind: "failed",
    reason: `KIE polling error (${res.status}): ${responseText}`,
    retryable: res.status === 408 || res.status === 503 || res.status === 504,
   };
  }

  let parsed: KieRecordInfoResponse;
  try {
   parsed = JSON.parse(responseText);
  } catch {
   return {
    kind: "failed",
    reason: `KIE returned invalid JSON while polling: ${responseText}`,
    retryable: true,
   };
  }

  // KIE can tunnel rate limits inside HTTP 200 JSON. Treat API-body 429
  // exactly like HTTP 429: the provider job still exists, so keep polling and
  // never resubmit it.
  if (parsed.code === 429) return { kind: "pending" };

  const data = parsed.data;
  if (!data) {
   return {
    kind: "failed",
    reason: `KIE recordInfo returned no data: ${responseText}`,
    retryable: true,
   };
  }

  const state = (data.state || "").toLowerCase();

  if (state === "waiting" || state === "queuing" || state === "generating") {
   return { kind: "pending" };
  }

  if (state === "success") {
   if (!data.resultJson) {
    return {
     kind: "failed",
     reason: "KIE task succeeded but resultJson was empty",
     retryable: false,
    };
   }

   let resultParsed: KieResultJson;
   try {
    resultParsed = JSON.parse(data.resultJson);
   } catch {
    return {
     kind: "failed",
     reason: `KIE resultJson failed to parse: ${data.resultJson}`,
     retryable: false,
    };
   }

   const fileUrl =
    resultParsed.resultUrls?.[0] ||
    resultParsed.video_url ||
    resultParsed.url ||
    resultParsed.download_url;

   if (!fileUrl) {
    return {
     kind: "failed",
     reason: "KIE resultJson did not contain any media URL",
     retryable: false,
    };
   }
   if (responseContainsCredential(fileUrl, key)) return { kind: "failed", reason: "KIE media URL cannot be retained safely", retryable: true };

   // Download bytes immediately: expiring vendor URLs are not storage
   try {
    const fileRes = await fetch(fileUrl);
    if (!fileRes.ok) {
     return {
      kind: "failed",
      reason: `Failed to download media from KIE URL (${fileRes.status}): ${fileUrl}`,
      retryable: true,
     };
    }
    const buffer = await fileRes.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const mediaType = fileRes.headers.get("content-type") || "video/mp4";
    if (responseContainsCredential(bytes, key) || responseContainsCredential(mediaType, key)) return { kind: "failed", reason: "KIE media cannot be retained safely", retryable: true };

    const credits = typeof data.creditsConsumed === "number" ? data.creditsConsumed : 50;
    const costCents = Math.max(1, Math.round(credits * this.centsPerCredit));

    return {
     kind: "ready",
     bytes,
     mediaType,
     costCents,
    };
   } catch (err) {
    return {
     kind: "failed",
     reason: responseContainsCredential(err instanceof Error ? err.message : String(err), key) ? "Network error downloading media bytes from KIE" : `Network error downloading media bytes from KIE: ${err instanceof Error ? err.message : String(err)}`,
     retryable: true,
    };
   }
  }

  if (state === "fail") {
   const failMsg = data.failMsg || "Task failed";
   const failCode = data.failCode || "";
   const lower = `${failCode} ${failMsg}`.toLowerCase();

   const isTransient =
    lower.includes("timeout") ||
    lower.includes("busy") ||
    lower.includes("queue full") ||
    lower.includes("rate limit") ||
    lower.includes("server error") ||
    lower.includes("try again");

   return {
    kind: "failed",
    reason: `KIE task failed: [${failCode}] ${failMsg}`,
    retryable: isTransient,
   };
  }

  return {
   kind: "failed",
   reason: `Unknown KIE task state: '${state}'`,
   retryable: false,
  };
 }

 async cancel(_providerJobId: string): Promise<void> {
  // KIE.ai does not offer a cancellation endpoint.
  // Calling cancel records caller-side abandonment.
 }
}
