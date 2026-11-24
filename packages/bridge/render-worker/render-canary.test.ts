import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "bun:test";
import { loadStudioToolRegistry } from "../../pipeline/src/hosted/studio/tools.ts";
import { validateRenderRequest } from "./execute.ts";
import { RENDER_DIGEST_HEADER, RENDER_JOB_HEADER } from "./framing.ts";
import { canaryJob, renderOrigin, runRenderCanary } from "./render-canary.ts";

const SERVICE_URL = "https://studio-render.example.run.app";
const TOKEN = "test-id-token";
const TOOL = { id: "ffprobe", version: "7:7.1.5-0+deb13u1" };
const input = new Uint8Array(await readFile(new URL("./fixtures/canary.mp4", import.meta.url)));
const digest = (bytes: Uint8Array | string) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: Buffer;
}

/**
 * A render worker that answers the way server.ts does: it reads the job from the one header the server reads (RENDER_JOB_HEADER, the
 * name server.ts, the client and the canary all import) and answers 400 without it, then replies with a framed outcome after a
 * 4-byte length, status 200, and the digest of the job header. The probe is the stream size it reports, or "refused" for a refused outcome.
 */
function worker(probe: { width: number; height: number } | "refused" = { width: 64, height: 64 }) {
  const sent: Sent[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string>;
    const header = headers[RENDER_JOB_HEADER];
    if (typeof header !== "string" || header.length < 1 || !/^[A-Za-z0-9_-]+$/.test(header)) return new Response("Invalid render job", { status: 400 });
    const { jobId } = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as { jobId: string };
    sent.push({ url: String(url), method: String(init?.method), headers, body: Buffer.from(init?.body as Uint8Array) });
    const outcome = probe === "refused"
      ? { schemaVersion: 1, jobId, status: "refused", reason: "invalid job", outputs: [], values: {}, tool: TOOL, argv: ["ffprobe"], wallMs: 1 }
      : {
          schemaVersion: 1,
          jobId,
          status: "ok",
          reason: null,
          outputs: [],
          values: { streams: [{ codec_type: "video", ...probe }], format: { duration: "1.000000" } },
          tool: TOOL,
          argv: ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", "canary.mp4"],
          wallMs: 12,
        };
    const json = Buffer.from(JSON.stringify(outcome));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(json.length);
    return new Response(Buffer.concat([length, json]), {
      status: 200,
      headers: { "content-type": "application/octet-stream", [RENDER_DIGEST_HEADER]: digest(header) },
    });
  }) as unknown as typeof fetch;
  return { fetch, sent };
}

describe("render canary", () => {
  it("passes when the worker probes the canary input at 64 by 64", async () => {
    const { fetch, sent } = worker();
    const result = await runRenderCanary({ serviceUrl: SERVICE_URL, idToken: TOKEN, input, fetch });
    expect(result).toEqual({ ok: true, detail: "render worker probed 64x64 for canary.mp4" });
    expect(sent).toHaveLength(1);
    const request = sent[0]!;
    expect(request.url).toBe(`${SERVICE_URL}/render`);
    expect(request.method).toBe("POST");
    expect(request.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(request.headers["content-type"]).toBe("application/octet-stream");
    const job = JSON.parse(Buffer.from(request.headers[RENDER_JOB_HEADER]!, "base64url").toString("utf8"));
    expect(job.command).toBe("ffprobe/streams");
    expect(job.params).toEqual({ input: "canary.mp4" });
    expect(job.inputs).toEqual([{ name: "canary.mp4", digest: digest(input), bytes: input.byteLength, mediaType: "video/mp4" }]);
    expect(request.body.readUInt32BE(0)).toBe(71);
    expect(request.body.subarray(4, 75).toString("utf8")).toBe(digest(input));
    expect(request.body.readBigUInt64BE(75)).toBe(BigInt(input.byteLength));
    expect(request.body.subarray(83).equals(Buffer.from(input))).toBe(true);
  });

  it("fails when the worker cannot be reached", async () => {
    const fetch = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const result = await runRenderCanary({ serviceUrl: SERVICE_URL, idToken: TOKEN, input, fetch });
    expect(result.ok).toBe(false);
    expect(result.detail).toBe("render worker unreachable: fetch failed");
  });

  it("fails when the probed size is not 64 by 64", async () => {
    const { fetch } = worker({ width: 32, height: 64 });
    expect(await runRenderCanary({ serviceUrl: SERVICE_URL, idToken: TOKEN, input, fetch })).toEqual({
      ok: false,
      detail: "ffprobe reported 32x64, expected 64x64",
    });
  });

  it("fails when the worker refuses the caller, as a missing invoker grant would", async () => {
    const fetch = (async () => new Response("Forbidden", { status: 403 })) as unknown as typeof fetch;
    expect(await runRenderCanary({ serviceUrl: SERVICE_URL, idToken: TOKEN, input, fetch })).toEqual({
      ok: false,
      detail: "render worker answered 403",
    });
  });

  it("fails when the worker answers with a refused outcome", async () => {
    const { fetch } = worker("refused");
    expect(await runRenderCanary({ serviceUrl: SERVICE_URL, idToken: TOKEN, input, fetch })).toEqual({
      ok: false,
      detail: "render status refused: invalid job",
    });
  });

  it("builds a job that the render worker's own request validation accepts", () => {
    expect(() => validateRenderRequest(canaryJob(input), loadStudioToolRegistry())).not.toThrow();
  });

  it("refuses a service URL that is not https before sending the token", async () => {
    const { fetch, sent } = worker();
    expect(await runRenderCanary({ serviceUrl: "http://studio-render.example.run.app", idToken: TOKEN, input, fetch })).toEqual({
      ok: false,
      detail: "RENDER_URL is not a valid render service URL",
    });
    expect(sent).toHaveLength(0);
  });

  it("accepts https and loopback origins and refuses credentials, queries and remote plain http", () => {
    expect(renderOrigin("https://studio-render.example.run.app/")).toBe(SERVICE_URL);
    expect(renderOrigin("http://localhost:8080/")).toBe("http://localhost:8080");
    expect(() => renderOrigin("https://user:secret@studio-render.example.run.app")).toThrow("invalid render service URL");
    expect(() => renderOrigin("https://studio-render.example.run.app/?x=1")).toThrow("invalid render service URL");
    expect(() => renderOrigin("http://studio-render.example.run.app")).toThrow("invalid render service URL");
  });
});
