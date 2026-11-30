import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { connect, constants } from "node:http2";
import { GoogleAuth } from "google-auth-library";
import { validateStudioRenderOutcome } from "../../core/src/studio/render-job.ts";
import { RENDER_DIGEST_HEADER, RENDER_OUTCOME_LIMIT, renderRequestHeaders } from "./framing.ts";

// The studio-render-canary job. It sends one fixed ffprobe/streams job, over fixtures/canary.mp4,
// to the render worker, and passes only when the worker probes a 64 by 64 video stream. It writes
// nothing: the input comes from the image and the answer goes to stdout.
const INPUT_NAME = "canary.mp4";
const EXPECTED_WIDTH = 64;
const EXPECTED_HEIGHT = 64;
const DEADLINE_MS = 60_000;
// The worker answers within its own deadline; a request still open well past it counts as unreachable.
const REQUEST_TIMEOUT_MS = DEADLINE_MS + 30_000;

export interface RenderCanaryOptions {
  /** The render worker's URL. Only https, or loopback http for a local run. */
  readonly serviceUrl: string;
  /** A Google ID token whose audience is the worker's origin. */
  readonly idToken: string;
  /** The bytes of fixtures/canary.mp4. */
  readonly input: Uint8Array;
  /** The POST. Production runs `postHttp2`, the transport RenderWorkerClient uses, because only it reads the response trailer. */
  readonly post: RenderPost;
}

/** What one POST to the worker answered: the status, headers, body and the trailer the worker sends once it has verified its own exit. */
export interface RenderReply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly trailers: Readonly<Record<string, unknown>>;
  readonly body: Buffer;
}

/** `init.headers` is the whole request head, pseudo-headers included, exactly as renderRequestHeaders builds it. */
export type RenderPost = (origin: string, init: { readonly headers: Record<string, string>; readonly body: Buffer; readonly timeoutMs: number; readonly bodyLimit: number }) => Promise<RenderReply>;

/** HTTP/2, as RenderWorkerClient sends it: the one transport on which the worker's `x-backlot-status` trailer is visible. */
export const postHttp2: RenderPost = (origin, init) => new Promise<RenderReply>((resolve, reject) => {
  const session = connect(origin);
  let settled = false;
  const finish = (error: Error | null, reply?: RenderReply): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    try { session.close(); } catch { /* already closed */ }
    if (error) reject(error); else resolve(reply!);
  };
  const timer = setTimeout(() => { session.destroy(); finish(new Error(`no answer in ${init.timeoutMs} ms`)); }, init.timeoutMs);
  session.on("error", (error) => finish(error));
  const stream = session.request(init.headers);
  let status = 0;
  let headers: Record<string, string | string[] | undefined> = {};
  let trailers: Record<string, unknown> = {};
  const chunks: Buffer[] = [];
  let total = 0;
  stream.on("response", (received) => {
    status = Number(received[":status"]);
    headers = Object.fromEntries(Object.entries(received).map(([name, value]) => [name, value as string | string[] | undefined]));
  });
  stream.on("trailers", (received) => { trailers = { ...received }; });
  stream.on("data", (chunk: Buffer) => {
    total += chunk.byteLength;
    if (total > init.bodyLimit) { stream.close(constants.NGHTTP2_CANCEL); finish(new Error("render response is larger than one outcome")); return; }
    chunks.push(chunk);
  });
  stream.on("end", () => finish(null, { status, headers, trailers, body: Buffer.concat(chunks) }));
  stream.on("error", (error) => finish(error));
  stream.on("close", () => finish(new Error("render response did not complete cleanly")));
  stream.end(init.body);
});

export interface RenderCanaryResult {
  readonly ok: boolean;
  readonly detail: string;
  /** On a failure after the worker answered: what arrived (status, header names, trailers, body length). Never the body or a token. */
  readonly saw?: string;
}

const SAW_VALUE_LIMIT = 80;

/** One line naming what a reply carried, so a failed deploy can be read from the job's log alone. */
export function describeReply(reply: RenderReply): string {
  const trailers = Object.entries(reply.trailers).map(([name, value]) => `${name}=${JSON.stringify(String(value).slice(0, SAW_VALUE_LIMIT))}`);
  return `status ${reply.status}; headers [${Object.keys(reply.headers).join(", ")}]; trailers [${trailers.join(", ")}]; body ${reply.body.byteLength} bytes`;
}

function sha256(value: Uint8Array | string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The origin rule RenderWorkerClient applies: https, or loopback http, with no credentials, query or fragment. */
export function renderOrigin(serviceUrl: string): string {
  const url = new URL(serviceUrl);
  const loopback = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== "https:" && !loopback)) {
    throw new Error("invalid render service URL");
  }
  return url.origin;
}

/** The one job the canary sends. The worker accepts it only if its command, input and digest agree. */
export function canaryJob(input: Uint8Array) {
  return {
    schemaVersion: 1,
    jobId: "render-canary",
    command: "ffprobe/streams",
    params: { input: INPUT_NAME },
    inputs: [{ name: INPUT_NAME, digest: sha256(input), bytes: input.byteLength, mediaType: "video/mp4" }],
    deadlineMs: DEADLINE_MS,
  };
}

/** The input framed as the worker reads it: a 4-byte digest length, the digest, an 8-byte byte length, then the bytes. */
function frameInput(bytes: Uint8Array): Buffer {
  const digest = Buffer.from(sha256(bytes), "utf8");
  const head = Buffer.alloc(4 + digest.length + 8);
  head.writeUInt32BE(digest.length, 0);
  digest.copy(head, 4);
  head.writeBigUInt64BE(BigInt(bytes.byteLength), 4 + digest.length);
  return Buffer.concat([head, bytes]);
}

/** The body is exactly one framed outcome: a 4-byte big-endian length, then its JSON. ffprobe/streams declares no output files, so nothing may follow it. */
function parseOutcome(body: Buffer): unknown {
  const length = body.length >= 4 ? body.readUInt32BE(0) : 0;
  if (length < 1 || length > RENDER_OUTCOME_LIMIT || body.length !== 4 + length) {
    throw new Error("render response is not exactly one outcome");
  }
  return JSON.parse(body.subarray(4).toString("utf8")) as unknown;
}

/** The width and height of the first video stream in ffprobe's JSON. */
function videoSize(values: Record<string, unknown>): { width: unknown; height: unknown } | undefined {
  const streams: unknown = values.streams;
  if (!Array.isArray(streams)) return undefined;
  for (const stream of streams as Record<string, unknown>[]) {
    if (stream?.codec_type === "video") return { width: stream.width, height: stream.height };
  }
  return undefined;
}

/** Sends the probe and reports whether the worker answered it correctly. A worker failure is a result, never a throw. */
export async function runRenderCanary(options: RenderCanaryOptions): Promise<RenderCanaryResult> {
  const fail = (detail: string): RenderCanaryResult => ({ ok: false, detail });
  let origin: string;
  try {
    origin = renderOrigin(options.serviceUrl);
  } catch {
    return fail("RENDER_URL is not a valid render service URL");
  }
  if (!options.idToken || /[\r\n]/.test(options.idToken)) return fail("no usable ID token for the render worker");

  const job = canaryJob(options.input);
  const header = Buffer.from(JSON.stringify(job)).toString("base64url");
  let response: RenderReply;
  try {
    response = await options.post(origin, {
      timeoutMs: REQUEST_TIMEOUT_MS,
      bodyLimit: 4 + RENDER_OUTCOME_LIMIT,
      headers: renderRequestHeaders(options.idToken, header),
      body: frameInput(options.input),
    });
  } catch (error) {
    return { ok: false, detail: `render worker unreachable: ${errorText(error)}` };
  }

  const failed = (detail: string): RenderCanaryResult => ({ ok: false, detail, saw: describeReply(response) });
  try {
    if (response.status !== 200) return failed(`render worker answered ${response.status}`);
    if (response.headers[RENDER_DIGEST_HEADER] !== sha256(header)) {
      return failed("render response does not answer the canary request");
    }
    // The worker sends its headers and starts the body before it has verified the launcher's exit and the sandbox's teardown;
    // only the trailer says both held. RenderWorkerClient refuses a response without it, and so does the canary.
    if (response.trailers["x-backlot-status"] !== "ok") return failed("render response did not complete cleanly");
    const outcome = validateStudioRenderOutcome(parseOutcome(response.body));
    if (!outcome.valid) return failed("render outcome is malformed");
    const { value } = outcome;
    if (value.jobId !== job.jobId) return failed("render outcome answers another job");
    if (value.status !== "ok") return failed(`render status ${value.status}: ${value.reason ?? "no reason given"}`);
    if (value.outputs.length !== 0) return failed("ffprobe/streams produced output files");
    const size = videoSize(value.values);
    if (!size) return failed("ffprobe reported no video stream");
    if (size.width !== EXPECTED_WIDTH || size.height !== EXPECTED_HEIGHT) {
      return failed(`ffprobe reported ${String(size.width)}x${String(size.height)}, expected ${EXPECTED_WIDTH}x${EXPECTED_HEIGHT}`);
    }
    return { ok: true, detail: `render worker probed ${EXPECTED_WIDTH}x${EXPECTED_HEIGHT} for ${INPUT_NAME}` };
  } catch (error) {
    return failed(`render response could not be read: ${errorText(error)}`);
  }
}

if (import.meta.main) {
  try {
    const serviceUrl = process.env.RENDER_URL;
    if (!serviceUrl) throw new Error("RENDER_URL is not set");
    const audience = renderOrigin(serviceUrl);
    const client = await new GoogleAuth().getIdTokenClient(audience);
    const idToken = await client.idTokenProvider.fetchIdToken(audience);
    const input = new Uint8Array(await readFile(new URL("./fixtures/canary.mp4", import.meta.url)));
    const result = await runRenderCanary({ serviceUrl, idToken, input, post: postHttp2 });
    process.stdout.write(`${result.ok ? "PASS" : "FAIL"} render canary: ${result.detail}${result.saw ? ` (saw ${result.saw})` : ""}\n`);
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`FAIL render canary: ${errorText(error)}\n`);
    process.exitCode = 1;
  }
}
