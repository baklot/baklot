import { paidFetch, type FetchImpl, PAID_ENDPOINTS } from "../../core/src/spend-authority.ts";
import { responseContainsCredential } from "../../core/src/secret-scan.ts";

/** fal queue submit and authentication: raw/fal/provider-docs/fal-queue.md:90-111,149-151,272-274. */
export const FAL_QUEUE_ENDPOINT = "fal.queue";
const FAL_QUEUE_HOST = PAID_ENDPOINTS.find((endpoint) => endpoint.id === FAL_QUEUE_ENDPOINT)?.host;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL = /^[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/;

export interface FalQueueResponse {
  readonly httpStatus: number;
  readonly responseBytes: Uint8Array;
  readonly value: Record<string, unknown>;
}

export interface FalQueueOptions {
  readonly apiKey: string;
  readonly fetch?: FetchImpl | undefined;
}

/** Does not include a provider response or a credential in its message. */
export class FalQueueError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "FalQueueError";
  }
}

/** Poll URLs use the first two model segments, not a provider-supplied URL: fal-queue.md:97-111. */
export function falQueueUrl(model: string, requestId?: string, status = false): string {
  if (!FAL_QUEUE_HOST || !MODEL.test(model)) throw new FalQueueError(0, "Invalid fal queue model");
  if (requestId === undefined) return `https://${FAL_QUEUE_HOST}/${model}`;
  if (!REQUEST_ID.test(requestId)) throw new FalQueueError(0, "Invalid fal queue request id");
  const [owner, app] = model.split("/");
  return `https://${FAL_QUEUE_HOST}/${owner}/${app}/requests/${requestId}${status ? "/status" : ""}`;
}

/** One network request per method; submit is never retried. */
export class FalQueueClient {
  constructor(private readonly options: FalQueueOptions) {
    if (!options.apiKey.trim()) throw new FalQueueError(0, "A fal key is required");
  }

  async submit(model: string, input: Readonly<Record<string, unknown>>): Promise<{ readonly requestId: string }> {
    const response = await this.request(falQueueUrl(model), "POST", JSON.stringify(input));
    const requestId = response.value["request_id"];
    if (typeof requestId !== "string" || !REQUEST_ID.test(requestId)) throw new FalQueueError(response.httpStatus, "fal did not return a valid request id");
    return { requestId };
  }

  async status(model: string, requestId: string): Promise<FalQueueResponse> {
    return this.request(falQueueUrl(model, requestId, true), "GET");
  }

  async result(model: string, requestId: string): Promise<FalQueueResponse> {
    return this.request(falQueueUrl(model, requestId), "GET");
  }

  private async request(url: string, method: "POST" | "GET", body?: string): Promise<FalQueueResponse> {
    let response: Response;
    try {
      response = await paidFetch(FAL_QUEUE_ENDPOINT, url, {
        method,
        headers: { authorization: `Key ${this.options.apiKey}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body }),
        redirect: "error",
      }, this.options.fetch);
    } catch {
      throw new FalQueueError(0, "fal queue request did not complete");
    }
    let bytes: Uint8Array;
    try { bytes = new Uint8Array(await response.arrayBuffer()); }
    catch { throw new FalQueueError(response.status, "fal queue response could not be read"); }
    const text = new TextDecoder().decode(bytes);
    if (responseContainsCredential(text, this.options.apiKey)) throw new FalQueueError(response.status, "fal queue response contained a credential");
    if (!response.ok) throw new FalQueueError(response.status, `fal queue returned HTTP ${response.status}`);
    let value: unknown;
    try { value = JSON.parse(text); } catch { throw new FalQueueError(response.status, "fal queue returned invalid JSON"); }
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new FalQueueError(response.status, "fal queue returned an invalid response");
    return { httpStatus: response.status, responseBytes: bytes, value: value as Record<string, unknown> };
  }
}
