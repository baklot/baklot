import { PAID_ENDPOINTS } from "./spend-authority.ts";

/**
 * Credential probe destinations (studio-application phase E, L53). A probe reads one account-level status route with the
 * provider's own key. This table is the only place a probe may send a request: anything else is refused before the
 * network. Each destination takes its host from the paid endpoint row it names. The documented fal and Oxen reads
 * do not establish that the requests are free, so neither provider is probed.
 */

/** What one probe found. The same four classes as the stored probe record. */
export type ProbeOutcomeClass = "ok" | "unauthorized" | "forbidden" | "unreachable";

export type ProbeAuthStyle = "bearer" | "xi-api-key" | "x-goog-api-key";

export interface ProbeDestination {
 readonly provider: string;
 readonly endpointId: string;
 /** The exact URL of the probe. */
 readonly url: string;
 readonly auth: ProbeAuthStyle;
}

interface ProbeRow {
 readonly provider: string;
 readonly endpointId: string;
 readonly path: string;
 readonly auth: ProbeAuthStyle;
}

const ROWS: readonly ProbeRow[] = [
 { provider: "kie", endpointId: "kie.chat", path: "/api/v1/chat/credit", auth: "bearer" },
 { provider: "atlasCloud", endpointId: "atlas.balance", path: "/public/v1/balance", auth: "bearer" },
 { provider: "elevenLabs", endpointId: "elevenlabs.user", path: "/v1/user/subscription", auth: "xi-api-key" },
 { provider: "openai", endpointId: "openai.models", path: "/v1/models", auth: "bearer" },
 { provider: "gemini", endpointId: "gemini.models", path: "/v1beta/models?pageSize=1", auth: "x-goog-api-key" },
];

/** The probe destination of a provider, or null when the provider is never probed. */
export function probeDestinationOf(provider: string): ProbeDestination | null {
 const row = ROWS.find((item) => item.provider === provider);
 if (row === undefined) return null;
 const endpoint = PAID_ENDPOINTS.find((item) => item.id === row.endpointId);
 if (endpoint === undefined || !row.path.startsWith(endpoint.pathPrefix)) throw new Error(`the ${provider} probe is outside its paid endpoint ${row.endpointId}`);
 return { provider, endpointId: row.endpointId, url: `https://${endpoint.host}${row.path}`, auth: row.auth };
}

/** The request headers of a probe that carries `key`. */
export function probeHeaders(destination: ProbeDestination, key: string): Record<string, string> {
 if (destination.auth === "xi-api-key") return { "xi-api-key": key };
 if (destination.auth === "x-goog-api-key") return { "x-goog-api-key": key };
 return { Authorization: `Bearer ${key}` };
}

/** True only for a GET of the destination's exact URL. */
export function isProbeRequest(destination: ProbeDestination, url: string, method: string): boolean {
 if (method.toUpperCase() !== "GET") return false;
 try {
  return new URL(url).href === destination.url;
 } catch {
  return false;
 }
}

/** An HTTP answer to a probe. The body is undefined when it is not JSON. */
export interface ProbeAnswer {
 readonly status: number;
 readonly body: unknown;
}

export interface ProbeClassification {
 readonly result: ProbeOutcomeClass;
 readonly httpStatus: number | null;
}

/**
 * 2xx is ok. KIE also answers HTTP 200 with a body code, and that code decides when it is not 200. 401 is unauthorized
 * and 403 forbidden. Gemini refuses a wrong key with HTTP 400 and a google.rpc.ErrorInfo detail whose reason is
 * API_KEY_INVALID, which is unauthorized; any other Gemini 400 is not a refusal of the key. Every other status, a
 * timeout and a network fault are unreachable, which excludes nothing: a key is judged only by a refusal of the key itself.
 */
export function classifyProbe(provider: string, answer: ProbeAnswer | null): ProbeClassification {
 if (answer === null) return { result: "unreachable", httpStatus: null };
 const code = provider === "kie" ? kieBodyCode(answer.body) : undefined;
 if (code !== undefined && code !== 200) return { result: statusOutcome(code), httpStatus: answer.status };
 if (answer.status >= 200 && answer.status < 300) return { result: "ok", httpStatus: answer.status };
 if (provider === "gemini" && answer.status === 400 && geminiRefusesKey(answer.body)) return { result: "unauthorized", httpStatus: answer.status };
 return { result: statusOutcome(answer.status), httpStatus: answer.status };
}

/**
 * True when a Gemini error body carries an ErrorInfo detail (google.rpc.ErrorInfo, https://cloud.google.com/apis/design/errors)
 * with reason API_KEY_INVALID. The reason value was observed from the vendor on 2026-12-01 for this probe route; the
 * Gemini API pages do not list it.
 */
function geminiRefusesKey(body: unknown): boolean {
 if (typeof body !== "object" || body === null || !("error" in body)) return false;
 const error = body.error;
 if (typeof error !== "object" || error === null || !("details" in error) || !Array.isArray(error.details)) return false;
 return error.details.some((detail: unknown) => typeof detail === "object" && detail !== null && "reason" in detail && detail.reason === "API_KEY_INVALID");
}

function statusOutcome(status: number): ProbeOutcomeClass {
 if (status === 401) return "unauthorized";
 if (status === 403) return "forbidden";
 return "unreachable";
}

function kieBodyCode(body: unknown): number | undefined {
 if (typeof body !== "object" || body === null || !("code" in body)) return undefined;
 const code = body.code;
 return typeof code === "number" && Number.isInteger(code) ? code : undefined;
}
