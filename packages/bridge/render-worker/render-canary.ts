import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { GoogleAuth } from "google-auth-library";
import { validateStudioRenderOutcome } from "../../core/src/studio/render-job.ts";
import { RENDER_DIGEST_HEADER, RENDER_JOB_HEADER, RENDER_OUTCOME_LIMIT } from "./framing.ts";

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
  readonly fetch: typeof fetch;
}

export interface RenderCanaryResult {
  readonly ok: boolean;
  readonly detail: string;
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

/** Reads a response body, refusing anything past the limit. */
async function readBody(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) return Buffer.concat(chunks);
    total += next.value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error("render response is larger than one outcome");
    }
    chunks.push(next.value);
  }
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
  let response: Response;
  try {
    response = await options.fetch(`${origin}/render`, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        authorization: `Bearer ${options.idToken}`,
        "content-type": "application/octet-stream",
        [RENDER_JOB_HEADER]: header,
      },
      body: frameInput(options.input),
    });
  } catch (error) {
    return { ok: false, detail: `render worker unreachable: ${errorText(error)}` };
  }

  try {
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => undefined);
      return fail(`render worker answered ${response.status}`);
    }
    if (response.headers.get(RENDER_DIGEST_HEADER) !== sha256(header)) {
      return fail("render response does not answer the canary request");
    }
    const outcome = validateStudioRenderOutcome(parseOutcome(await readBody(response, 4 + RENDER_OUTCOME_LIMIT)));
    if (!outcome.valid) return fail("render outcome is malformed");
    const { value } = outcome;
    if (value.jobId !== job.jobId) return fail("render outcome answers another job");
    if (value.status !== "ok") return fail(`render status ${value.status}: ${value.reason ?? "no reason given"}`);
    if (value.outputs.length !== 0) return fail("ffprobe/streams produced output files");
    const size = videoSize(value.values);
    if (!size) return fail("ffprobe reported no video stream");
    if (size.width !== EXPECTED_WIDTH || size.height !== EXPECTED_HEIGHT) {
      return fail(`ffprobe reported ${String(size.width)}x${String(size.height)}, expected ${EXPECTED_WIDTH}x${EXPECTED_HEIGHT}`);
    }
    return { ok: true, detail: `render worker probed ${EXPECTED_WIDTH}x${EXPECTED_HEIGHT} for ${INPUT_NAME}` };
  } catch (error) {
    return fail(`render response could not be read: ${errorText(error)}`);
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
    const result = await runRenderCanary({ serviceUrl, idToken, input, fetch: globalThis.fetch });
    process.stdout.write(`${result.ok ? "PASS" : "FAIL"} render canary: ${result.detail}\n`);
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`FAIL render canary: ${errorText(error)}\n`);
    process.exitCode = 1;
  }
}
