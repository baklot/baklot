import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

export type SpendClass = "generation" | "analysis";

export interface PaidEndpoint {
 readonly id: string;
 readonly host: string;
 readonly pathPrefix: string;
 readonly class: SpendClass;
 readonly sketchModel?: true;
}

export interface VerifiedIntentLock {
 readonly kind: "essay-film";
 readonly productionId: string;
 readonly relicId: string;
 readonly version: number;
 readonly versionDigest: string;
 readonly decisionId: string;
 readonly approver: string;
 readonly verifiedAt: string;
}

export type SpendGrant =
 | { readonly kind: "sketch" }
 | { readonly kind: "analysis" }
 | { readonly kind: "animatic-narration"; readonly lock: VerifiedIntentLock; readonly capCents: number }
 | { readonly kind: "animatic-score"; readonly lock: VerifiedIntentLock; readonly capCents: number }
 | { readonly kind: "production"; readonly lock: VerifiedIntentLock }
 | { readonly kind: "test" };

export class SpendRefused extends Error {
 constructor(
  readonly endpointId: string,
  readonly grantKind: string | undefined,
  readonly reason: string,
 ) {
  super(reason);
  this.name = "SpendRefused";
 }
}

export class IntentRequired extends SpendRefused {
 constructor(
  endpointId: string,
  grantKind: string | undefined,
  reason: string = `Paid call to ${endpointId} refused: no spend grant.`,
 ) {
  super(endpointId, grantKind, reason);
  this.name = "IntentRequired";
 }
}

export const DETERMINISTIC_FETCH_GUARD_KEY = "__BACKLOT_DETERMINISTIC_FETCH_GUARD__";
export const DETERMINISTIC_FETCH_GUARD_SYMBOL = Symbol.for("backlot.deterministic-fetch-guard");

export const FREE_HOSTS: readonly string[] = [
 "api.pexels.com",
 "pexels.com",
 "www.pexels.com",
 "docs.kie.ai",
 "elevenlabs.io",
 "docs.twelvelabs.io",
 "twelvelabs.io",
 "developers.openai.com",
 "ai.google.dev",
 "github.com",
];

export const PAID_ENDPOINTS: readonly PaidEndpoint[] = [
 // fal
 { id: "fal.flux", host: "fal.run", pathPrefix: "/fal-ai/flux", class: "generation", sketchModel: true },
 { id: "fal.image", host: "fal.run", pathPrefix: "/fal-ai/flux", class: "generation", sketchModel: true },
 { id: "fal.video", host: "queue.fal.run", pathPrefix: "", class: "generation" },
 { id: "fal.queue", host: "queue.fal.run", pathPrefix: "", class: "generation" },
 { id: "fal.any-llm.vision", host: "fal.run", pathPrefix: "/fal-ai/any-llm/vision", class: "analysis" },

 // KIE
 { id: "kie.video", host: "api.kie.ai", pathPrefix: "/api/v1/jobs", class: "generation" },
 { id: "kie.music", host: "api.kie.ai", pathPrefix: "/api/v1/generate", class: "generation" },
 { id: "kie.upload", host: "kieai.redpandaai.co", pathPrefix: "/api/file-stream-upload", class: "generation" },
 { id: "kie.job", host: "api.kie.ai", pathPrefix: "/api/v1/jobs", class: "generation" },
 { id: "kie.chat", host: "api.kie.ai", pathPrefix: "/api/v1/chat", class: "generation" },

 // Replicate
 { id: "replicate.flux", host: "api.replicate.com", pathPrefix: "/v1", class: "generation", sketchModel: true },
 { id: "replicate.speech", host: "api.replicate.com", pathPrefix: "/v1", class: "generation" },
 { id: "replicate.music", host: "api.replicate.com", pathPrefix: "/v1", class: "generation" },
 { id: "replicate.video", host: "api.replicate.com", pathPrefix: "/v1", class: "generation" },
 { id: "replicate.account", host: "api.replicate.com", pathPrefix: "/v1", class: "analysis" },
 { id: "replicate.models", host: "api.replicate.com", pathPrefix: "/v1", class: "analysis" },

 // Atlas
 { id: "atlas.image", host: "api.atlascloud.ai", pathPrefix: "/api/v1/model", class: "generation", sketchModel: true },
 { id: "atlas.audio", host: "api.atlascloud.ai", pathPrefix: "/api/v1/model", class: "generation" },
 { id: "atlas.video", host: "api.atlascloud.ai", pathPrefix: "/api/v1/model", class: "generation" },
 { id: "atlas.3d", host: "api.atlascloud.ai", pathPrefix: "/api/v1/model", class: "generation" },
 { id: "atlas.upload", host: "api.atlascloud.ai", pathPrefix: "/api/v1/model/uploadMedia", class: "generation" },
 { id: "atlas.balance", host: "api.atlascloud.ai", pathPrefix: "/public/v1/balance", class: "generation" },
 { id: "atlas.models", host: "api.atlascloud.ai", pathPrefix: "/api/v1/models", class: "analysis" },
 // Oxen (queue enqueue and cancel are spend; reads of one generation or a folder listing are reconciliation, documented at docs.oxen.ai/inference-api/reference/async_queue.md)
 { id: "oxen.video", host: "hub.oxen.ai", pathPrefix: "/api/ai/queue", class: "generation" },
 { id: "oxen.video.poll", host: "hub.oxen.ai", pathPrefix: "/api/ai/queue", class: "generation" },
 { id: "oxen.models", host: "hub.oxen.ai", pathPrefix: "/api/ai/models", class: "analysis" },
 // ElevenLabs
 // Sand Ark creation and task retrieval are distinct operations.
 { id: "sand.video", host: "api.sand.ai", pathPrefix: "/compatible/ark/api/v3/contents/generations/tasks", class: "generation" },
 { id: "sand.video.poll", host: "api.sand.ai", pathPrefix: "/compatible/ark/api/v3/contents/generations/tasks", class: "generation" },
 { id: "elevenlabs.tts", host: "api.elevenlabs.io", pathPrefix: "/v1/text-to-speech", class: "generation" },
 { id: "elevenlabs.music", host: "api.elevenlabs.io", pathPrefix: "/v1/music", class: "generation" },
 { id: "elevenlabs.sfx", host: "api.elevenlabs.io", pathPrefix: "/v1/sound-generation", class: "generation" },
 { id: "elevenlabs.user", host: "api.elevenlabs.io", pathPrefix: "/v1/user/subscription", class: "analysis" },

 // OpenAI
 { id: "openai.tts", host: "api.openai.com", pathPrefix: "/v1/audio/speech", class: "generation" },
 { id: "openai.speech", host: "api.openai.com", pathPrefix: "/v1/audio/speech", class: "generation" },
 { id: "openai.image", host: "api.openai.com", pathPrefix: "/v1/images", class: "generation", sketchModel: true },
 { id: "openai.vision", host: "api.openai.com", pathPrefix: "/v1/chat/completions", class: "analysis" },
 { id: "openai.chat", host: "api.openai.com", pathPrefix: "/v1/chat/completions", class: "analysis" },
 { id: "openai.responses", host: "api.openai.com", pathPrefix: "/v1/responses", class: "analysis" },
 { id: "openai.models", host: "api.openai.com", pathPrefix: "/v1/models", class: "analysis" },

 // Google Veo & Gemini
 { id: "google.veo", host: "generativelanguage.googleapis.com", pathPrefix: "/v1beta", class: "generation" },
 { id: "gemini.video", host: "generativelanguage.googleapis.com", pathPrefix: "/v1beta", class: "generation" },
 { id: "gemini.generate-content", host: "generativelanguage.googleapis.com", pathPrefix: "/v1beta", class: "analysis" },
 { id: "gemini.generateContent", host: "generativelanguage.googleapis.com", pathPrefix: "/v1beta", class: "analysis" },
 { id: "gemini.files", host: "generativelanguage.googleapis.com", pathPrefix: "/upload/v1beta/files", class: "analysis" },
 { id: "gemini.models", host: "generativelanguage.googleapis.com", pathPrefix: "/v1beta/models", class: "analysis" },

 // Runway
 { id: "runway.video", host: "api.dev.runwayml.com", pathPrefix: "/v1", class: "generation" },
 { id: "runway.video.prod", host: "api.runwayml.com", pathPrefix: "/v1", class: "generation" },

 // Luma
 { id: "luma.video", host: "api.lumalabs.ai", pathPrefix: "/dream-machine/v1", class: "generation" },

 // MiniMax
 { id: "minimax.video", host: "api.minimax.chat", pathPrefix: "/v1", class: "generation" },

 // Twelve Labs
 { id: "twelvelabs.analysis", host: "api.twelvelabs.io", pathPrefix: "/v1.3", class: "analysis" },
 { id: "twelvelabs", host: "api.twelvelabs.io", pathPrefix: "/v1.3", class: "analysis" },
];

const spendStorage = new AsyncLocalStorage<SpendGrant>();

/** An isolated hosted scope always takes precedence over legacy/ambient grants.
 * The authorizer must verify the observed transport against the durable operation
 * and its current verified intent. It runs before network access. */
export interface HostedTransport {
 readonly endpointId: string;
 readonly url: string;
 readonly method: string;
 readonly bodyDigest: string;
}
type HostedTransportAuthority = (transport: HostedTransport) => Promise<void>;
const hostedSpendStorage = new AsyncLocalStorage<{ authorize: HostedTransportAuthority | null; used: boolean }>();

/** All hosted worker execution runs inside this fail-closed scope, including
 * code which happens to inherit a legacy or process-wide spend grant. */
export function withHostedExecution<T>(fn: () => T): T {
 if (hostedSpendStorage.getStore()) throw new Error("nested hosted execution refused");
 return hostedSpendStorage.run({ authorize: null, used: true }, fn);
}

/** Server-only integration point. One scope authorizes at most one HTTP request. */
export function withHostedSpendAuthority<T>(authorize: HostedTransportAuthority, fn: () => T): T {
 const parent = hostedSpendStorage.getStore();
 if (!parent || parent.authorize) throw new Error("hosted execution scope required");
 if (typeof authorize !== "function") throw new Error("missing hosted transport authority");
 return hostedSpendStorage.run({ authorize, used: false }, fn);
}

function hostedTransport(endpointId: string, input: RequestInfo | URL, init?: RequestInit): HostedTransport {
 if (typeof Request !== "undefined" && input instanceof Request) throw new SpendRefused(endpointId, "hosted", "hosted requests must supply an explicit URL and request body");
 const body = init?.body;
 if (body !== undefined && body !== null && typeof body !== "string") throw new SpendRefused(endpointId, "hosted", "hosted requests require a string body");
 return {
  endpointId, url: extractUrl(input), method: (init?.method ?? "GET").toUpperCase(),
  bodyDigest: createHash("sha256").update(body ?? "").digest("hex"),
 };
}

export function grantSketchSpend(): SpendGrant {
 return { kind: "sketch" };
}

export function grantAnalysisSpend(): SpendGrant {
 return { kind: "analysis" };
}

export function grantProductionSpend(lock: VerifiedIntentLock): SpendGrant {
 const rawKind = lock && typeof lock === "object" && "kind" in lock ? String(lock.kind) : "undefined";
 if (!lock || lock.kind !== "essay-film") {
  throw new SpendRefused(
   "production",
   undefined,
   `grantProductionSpend refused: invalid lock kind '${rawKind}' (expected 'essay-film')`,
  );
 }
 return { kind: "production", lock };
}

/** SpendRefused("animatic-score", …) for a lock whose kind is not "essay-film" or a cap that is not a positive safe integer. */
export function grantAnimaticScoreSpend(lock: VerifiedIntentLock, capCents: number): SpendGrant {
 const rawKind = lock && typeof lock === "object" && "kind" in lock ? String(lock.kind) : "undefined";
 if (!lock || lock.kind !== "essay-film") {
  throw new SpendRefused(
   "animatic-score",
   undefined,
   `grantAnimaticScoreSpend refused: invalid lock kind '${rawKind}' (expected 'essay-film')`,
  );
 }
 if (!Number.isSafeInteger(capCents) || capCents <= 0) {
  throw new SpendRefused(
   "animatic-score",
   undefined,
   `grantAnimaticScoreSpend refused: capCents must be a positive safe integer, got ${capCents}`,
  );
 }
 return { kind: "animatic-score", lock, capCents };
}

/** SpendRefused("animatic-narration", …) for a lock whose kind is not "essay-film" or a cap that is not a positive safe integer. */
export function grantAnimaticNarrationSpend(lock: VerifiedIntentLock, capCents: number): SpendGrant {
 const rawKind = lock && typeof lock === "object" && "kind" in lock ? String(lock.kind) : "undefined";
 if (!lock || lock.kind !== "essay-film") {
  throw new SpendRefused(
   "animatic-narration",
   undefined,
   `grantAnimaticNarrationSpend refused: invalid lock kind '${rawKind}' (expected 'essay-film')`,
  );
 }
 if (!Number.isSafeInteger(capCents) || capCents <= 0) {
  throw new SpendRefused(
   "animatic-narration",
   undefined,
   `grantAnimaticNarrationSpend refused: capCents must be a positive safe integer, got ${capCents}`,
  );
 }
 return { kind: "animatic-narration", lock, capCents };
}
const LIVE_TEST_DEFAULT_LOCK: VerifiedIntentLock = {
 kind: "essay-film",
 productionId: "example-film-episode-01",
 relicId: "relic-live-test",
 version: 1,
 versionDigest: "digest-live-test",
 decisionId: "dec-live-test",
 approver: "reviewer@example.com",
 verifiedAt: "2024-01-01T00:00:00.000Z",
};

export function grantLiveTestSpend(
 kind: "animatic-score" | "animatic-narration",
 capCents: number,
 lock: VerifiedIntentLock = LIVE_TEST_DEFAULT_LOCK,
): SpendGrant {
 if (!process.env["BACKLOT_TEST_LIVE"]) {
  throw new SpendRefused(
   kind,
   undefined,
   "grantLiveTestSpend refused: BACKLOT_TEST_LIVE is not set",
  );
 }
 if (!Number.isSafeInteger(capCents) || capCents <= 0 || capCents > 20) {
  throw new SpendRefused(
   kind,
   undefined,
   `grantLiveTestSpend refused: capCents must be a positive integer <= 20, got ${capCents}`,
  );
 }
 if (!lock || lock.kind !== "essay-film") {
  throw new SpendRefused(
   kind,
   undefined,
   `grantLiveTestSpend refused: invalid lock kind '${String(lock?.kind)}' (expected 'essay-film')`,
  );
 }
 if (kind === "animatic-score") {
  return { kind: "animatic-score", lock, capCents };
 }
 if (kind === "animatic-narration") {
  return { kind: "animatic-narration", lock, capCents };
 }
 throw new SpendRefused(
  kind,
  undefined,
  `grantLiveTestSpend refused: unsupported kind '${kind}'`,
 );
}

export function isDeterministicFetchGuardActive(): boolean {
 return Boolean(
  (globalThis as Record<string, unknown>)[DETERMINISTIC_FETCH_GUARD_KEY] ??
  (globalThis as Record<symbol, unknown>)[DETERMINISTIC_FETCH_GUARD_SYMBOL]
 );
}

export function grantTestSpend(): SpendGrant {
 if (process.env["BACKLOT_TEST_LIVE"]) {
  throw new SpendRefused(
   "test",
   undefined,
   "grantTestSpend refused: BACKLOT_TEST_LIVE is set",
  );
 }
 if (!isDeterministicFetchGuardActive()) {
  throw new SpendRefused(
   "test",
   undefined,
   "grantTestSpend refused: deterministic fetch-guard marker is absent",
  );
 }
 return { kind: "test" };
}

export function withSpendGrant<T>(grant: SpendGrant, fn: () => T): T {
 return spendStorage.run(grant, fn);
}

let ambientGrant: SpendGrant | undefined = undefined;

export function currentSpendGrant(): SpendGrant | undefined {
 return spendStorage.getStore() ?? ambientGrant;
}
export function enterSpendGrant(grant: SpendGrant | undefined): void {
 ambientGrant = grant;
}


function extractUrl(input: RequestInfo | URL): string {
 if (typeof input === "string") return input;
 if (input instanceof URL) return input.toString();
 if (typeof (input as Request).url === "string") return (input as Request).url;
 return String(input);
}

export type FetchImpl = (input: RequestInfo | URL | string, init?: RequestInit) => Promise<Response>;

/** Identity of an exact free wire request, without a credential or upload URL in state. */
export interface FreeSendSubject {
 readonly operation: string;
 readonly method: string;
 readonly urlDigest: string;
 readonly headersDigest: string;
 readonly bodyDigest: string;
}
export interface BoundedFreeSend {
 authorize(): Promise<void>;
 /** Samples the sender's clock at the wire edge and aborts at its absolute safe cutoff. */
 signal(): AbortSignal;
 /** Remove this permit only after the response body is closed and authority remains valid. */
 complete(): Promise<void>;
}
export type ArmFreeSend = (subject: FreeSendSubject) => Promise<BoundedFreeSend>;

/** Constructed from the very bytes and non-secret headers passed to fetch. */
export function freeSendSubject(operation: string, url: string, init: RequestInit): FreeSendSubject {
 const headers = new Headers(init.headers);
 headers.delete("authorization");
 headers.delete("x-goog-api-key");
 const orderedHeaders: [string, string][] = [];
 headers.forEach((value, name) => { orderedHeaders.push([name, value]); });
 orderedHeaders.sort(([a], [b]) => a.localeCompare(b));
 const body = init.body;
 if (body !== undefined && body !== null && typeof body !== "string" && !(body instanceof Uint8Array)) throw new Error("unsupported free request body");
 const digest = (value: string | Uint8Array) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
 return {
  operation, method: init.method ?? "GET", urlDigest: digest(url),
  headersDigest: digest(JSON.stringify(orderedHeaders)), bodyDigest: digest(body ?? ""),
 };
}

/** Drain and close the wire body before releasing its bounded send obligation. */
export async function finishBoundedFreeResponse(response: Response, signal: AbortSignal, permit: BoundedFreeSend, authorize: () => Promise<void>, limit: number): Promise<Response> {
 const reader = response.body?.getReader();
 const chunks: Uint8Array[] = [];
 let size = 0;
 if (reader) for (; ;) {
  const part = await reader.read();
  if (part.done) break;
  size += part.value.byteLength;
  if (size > limit) {
   await reader.cancel();
   throw new Error("free provider response too large");
  }
  chunks.push(part.value);
 }
 const body = Buffer.concat(chunks);
 const closed = new Response(body.byteLength === 0 ? null : body, { status: response.status, statusText: response.statusText, headers: response.headers });
 await authorize();
 if (signal.aborted) throw new Error("bounded free request expired");
 await permit.complete();
 return closed;
}

/** Studio counts need a durable permit. The older non-Studio review path retains its own authorization. */
export type ResponsesCountAuthority =
 | { readonly kind: "studio"; readonly arm: ArmFreeSend; readonly authorize: () => Promise<void> }
 | { readonly kind: "non-studio"; readonly authorize: () => Promise<void> };
export async function openAIResponsesInputCount(body: string, apiKey: string, authority: ResponsesCountAuthority, fetchImpl: FetchImpl = fetch): Promise<Response> {
 if (!hostedSpendStorage.getStore() || typeof body !== "string" || Buffer.byteLength(body, "utf8") < 1 || Buffer.byteLength(body, "utf8") > 16 * 1024 * 1024 || typeof apiKey !== "string" || !apiKey || apiKey.length > 4096 || !authority || typeof authority.authorize !== "function" || (authority.kind !== "studio" && authority.kind !== "non-studio") || (authority.kind === "studio" && typeof authority.arm !== "function")) throw new SpendRefused("openai.responses.input_tokens", "hosted", "invalid Responses count authority");
 const url = "https://api.openai.com/v1/responses/input_tokens";
 const init: RequestInit = { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` }, body, redirect: "error" };
 if (authority.kind === "non-studio") {
  await authority.authorize();
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 30_000);
  try {
   const response = await fetchImpl(url, { ...init, signal: controller.signal });
   await authority.authorize();
   return response;
  } finally { clearTimeout(timer); }
 }
 const permit = await authority.arm(freeSendSubject("openai.count", url, init));
 await permit.authorize();
 const signal = AbortSignal.any([permit.signal(), AbortSignal.timeout(30_000)]);
 const response = await fetchImpl(url, { ...init, signal });
 return finishBoundedFreeResponse(response, signal, permit, authority.authorize, 64 * 1024);
}

export type GeminiFilesOperation =
 | { readonly kind: "start"; readonly mediaType: string; readonly bytes: number }
 | { readonly kind: "upload"; readonly uploadUrl: string; readonly bytes: Uint8Array }
 | { readonly kind: "get" | "delete"; readonly name: string };

/**
 * Only documented Gemini Files operations are free. Every wire request gets its
 * own bounded permit, including cleanup after a partially successful upload.
 */
export async function geminiFilesRequest(operation: GeminiFilesOperation, apiKey: string, arm: ArmFreeSend, authorize: () => Promise<void>, fetchImpl: FetchImpl = fetch): Promise<Response> {
 const refuse = () => { throw new SpendRefused("gemini.files", "hosted", "invalid Gemini Files request"); };
 if (!hostedSpendStorage.getStore() || typeof apiKey !== "string" || !apiKey || apiKey.length > 4096 || typeof arm !== "function" || typeof authorize !== "function" || typeof operation !== "object" || operation === null) refuse();
 const origin = "https://generativelanguage.googleapis.com";
 let url: string;
 let init: RequestInit;
 if (operation.kind === "start") {
  if (!Number.isSafeInteger(operation.bytes) || operation.bytes < 1 || operation.bytes > 2_000_000_000 || typeof operation.mediaType !== "string" || !/^(audio|video)\/[a-z0-9.+-]+$/i.test(operation.mediaType)) return refuse();
  url = `${origin}/upload/v1beta/files`;
  init = { method: "POST", headers: { "x-goog-api-key": apiKey, "content-type": "application/json", "x-goog-upload-protocol": "resumable", "x-goog-upload-command": "start", "x-goog-upload-header-content-length": String(operation.bytes), "x-goog-upload-header-content-type": operation.mediaType }, body: JSON.stringify({ file: { display_name: "studio input" } }) };
 } else if (operation.kind === "upload") {
  if (!(operation.bytes instanceof Uint8Array) || operation.bytes.byteLength < 1 || operation.bytes.byteLength > 2_000_000_000) return refuse();
  let parsed: URL;
  try { parsed = new URL(operation.uploadUrl); } catch { return refuse(); }
  if (parsed.origin !== origin || parsed.username || parsed.password || parsed.hash || !/^\/upload\/v1beta\/files(?:\/[A-Za-z0-9_-]+)?$/.test(parsed.pathname)) return refuse();
  const seen = new Set<string>();
  for (const [name, value] of parsed.searchParams) {
   if (seen.has(name) || !["upload_id", "upload_protocol"].includes(name) || value.length < 1 || value.length > 4096 || !/^[\x21-\x7e]+$/.test(value) || (name === "upload_protocol" && value !== "resumable")) return refuse();
   seen.add(name);
  }
  url = parsed.toString();
  // The caller's bytes are mutable while authorization awaits; send the snapshot that was hashed.
  const bytes = Uint8Array.from(operation.bytes);
  init = { method: "POST", headers: { "x-goog-api-key": apiKey, "content-length": String(bytes.byteLength), "x-goog-upload-offset": "0", "x-goog-upload-command": "upload, finalize" }, body: bytes as BodyInit };
 } else if (operation.kind === "get" || operation.kind === "delete") {
  if (typeof operation.name !== "string" || !/^files\/[A-Za-z0-9_-]+$/.test(operation.name)) return refuse();
  url = `${origin}/v1beta/${operation.name}`;
  init = { method: operation.kind === "get" ? "GET" : "DELETE", headers: { "x-goog-api-key": apiKey } };
 } else return refuse();
 const permit = await arm(freeSendSubject(`gemini.files.${operation.kind}`, url, init));
 await permit.authorize();
 const signal = AbortSignal.any([permit.signal(), AbortSignal.timeout(30_000)]);
 const response = await fetchImpl(url, { ...init, signal, redirect: "error" });
 return finishBoundedFreeResponse(response, signal, permit, authorize, 128 * 1024);
}

export async function paidFetch(
 endpointId: string,
 input: RequestInfo | URL,
 init?: RequestInit,
 fetchImpl?: FetchImpl,
): Promise<Response> {
 const endpoint = PAID_ENDPOINTS.find((e) => e.id === endpointId);
 if (!endpoint) {
  throw new SpendRefused(endpointId, undefined, `Paid call refused: unknown endpoint '${endpointId}'`);
 }

 const urlStr = extractUrl(input);
 let parsedUrl: URL;
 try {
  parsedUrl = new URL(urlStr);
 } catch {
  throw new SpendRefused(endpointId, undefined, `Paid call to ${endpointId} refused: invalid URL '${urlStr}'`);
 }

 const normalizedHost = parsedUrl.host.toLowerCase();
 const endpointHost = endpoint.host.toLowerCase();
 const hostMatches = normalizedHost === endpointHost || normalizedHost.endsWith(`.${endpointHost}`);

 let pathMatches = false;
 if (!endpoint.pathPrefix || endpoint.pathPrefix === "/") {
  pathMatches = true;
 } else {
  pathMatches = parsedUrl.pathname.startsWith(endpoint.pathPrefix);
 }
 // KIE's current music API shares these two job routes with video. Keep the
 // legacy music prefix for local compatibility without permitting other jobs.
 if (endpointId === "kie.music" && (parsedUrl.pathname === "/api/v1/jobs/createTask" || parsedUrl.pathname === "/api/v1/jobs/recordInfo")) pathMatches = true;
 if (endpointId === "sand.video" || endpointId === "sand.video.poll") {
  const root = "/compatible/ark/api/v3/contents/generations/tasks";
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  pathMatches = parsedUrl.protocol === "https:" && !parsedUrl.username && !parsedUrl.password && !parsedUrl.search &&
   (endpointId === "sand.video"
    ? method === "POST" && parsedUrl.pathname === root
    : method === "GET" && parsedUrl.pathname.startsWith(`${root}/`) && parsedUrl.pathname.slice(root.length + 1).length > 0 && !parsedUrl.pathname.slice(root.length + 1).includes("/"));
 }
 if (endpointId === "openai.responses") pathMatches = parsedUrl.pathname === "/v1/responses" && parsedUrl.search === "" && !parsedUrl.username && !parsedUrl.password;

 if (!hostMatches || !pathMatches) {
  throw new SpendRefused(
   endpointId,
   undefined,
   `Paid call to ${endpointId} refused: URL '${urlStr}' does not match endpoint host '${endpoint.host}' or pathPrefix '${endpoint.pathPrefix}'`,
  );
 }

 const hosted = hostedSpendStorage.getStore();
 if (hosted) {
  if (hosted.used || !hosted.authorize) throw new SpendRefused(endpointId, "hosted", "hosted operation permit missing or already consumed");
  hosted.used = true;
  await hosted.authorize(hostedTransport(endpointId, input, init));
  return (fetchImpl ?? globalThis.fetch)(input, init);
 }

 const grant = currentSpendGrant();
 if (!grant) {
  throw new IntentRequired(endpointId, undefined);
 }

 if (grant.kind === "sketch") {
  if (!endpoint.sketchModel) {
   throw new SpendRefused(
    endpointId,
    grant.kind,
    `Paid call to ${endpointId} refused under sketch grant: endpoint is not a sketch model.`,
   );
  }
 } else if (grant.kind === "analysis") {
  if (endpoint.class !== "analysis") {
   throw new SpendRefused(
    endpointId,
    grant.kind,
    `Paid call to ${endpointId} refused under analysis grant: endpoint is class '${endpoint.class}', expected 'analysis'.`,
   );
  }
 } else if (grant.kind === "animatic-narration") {
  if (endpointId !== "atlas.audio") {
   throw new SpendRefused(
    endpointId,
    grant.kind,
    `Paid call to ${endpointId} refused under animatic-narration grant: only atlas.audio is permitted.`,
   );
  }
 } else if (grant.kind === "animatic-score") {
  if (endpointId !== "atlas.audio") {
   throw new SpendRefused(
    endpointId,
    grant.kind,
    `Paid call to ${endpointId} refused under animatic-score grant: only atlas.audio is permitted.`,
   );
  }
 }

 const doFetch = fetchImpl ?? globalThis.fetch;
 return doFetch(input, init);
}