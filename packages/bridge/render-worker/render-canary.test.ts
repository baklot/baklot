import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Http2Server } from "node:http2";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "bun:test";
import { loadStudioToolRegistry } from "../../pipeline/src/hosted/studio/tools.ts";
import { validateRenderRequest } from "./execute.ts";
import { RENDER_DIGEST_HEADER, RENDER_JOB_HEADER } from "./framing.ts";
import { canaryJob, describeReply, postHttp2, renderOrigin, runRenderCanary, type RenderPost, type RenderReply } from "./render-canary.ts";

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
function worker(probe: { width: number; height: number } | "refused" = { width: 64, height: 64 }, trailers: Record<string, unknown> = { "x-backlot-status": "ok" }) {
  const sent: Sent[] = [];
  const post: RenderPost = async (origin, init) => {
    const headers = init.headers;
    const header = headers[RENDER_JOB_HEADER];
    if (typeof header !== "string" || header.length < 1 || !/^[A-Za-z0-9_-]+$/.test(header)) return { status: 400, headers: {}, trailers: {}, body: Buffer.from("Invalid render job") };
    const { jobId } = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as { jobId: string };
    sent.push({ url: `${origin}/render`, method: "POST", headers, body: init.body });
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
    return { status: 200, headers: { "content-type": "application/octet-stream", [RENDER_DIGEST_HEADER]: digest(header) }, trailers, body: Buffer.concat([length, json]) } satisfies RenderReply;
  };
  return { post, sent };
}

describe("render canary", () => {
  it("passes when the worker probes the canary input at 64 by 64", async () => {
    const { post, sent } = worker();
    const result = await runRenderCanary({ serviceUrl: SERVICE_URL, idToken: TOKEN, input, post });
    expect(result).toEqual({ ok: true, detail: "render worker probed 64x64 for canary.mp4" });
    expect(sent).toHaveLength(1);
    const request = sent[0]!;
    expect(request.url).toBe(`${SERVICE_URL}/render`);
    expect(request.method).toBe("POST");
    expect(request.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(request.headers["content-type"]).toBe("application/octet-stream");
    expect(request.headers.te).toBe("trailers");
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
    const post: RenderPost = async () => {
      throw new TypeError("fetch failed");
    };
    const result = await runRenderCanary({ serviceUrl: SERVICE_URL, idToken: TOKEN, input, post });
    expect(result.ok).toBe(false);
    expect(result.detail).toBe("render worker unreachable: fetch failed");
  });

  it("fails when the probed size is not 64 by 64", async () => {
    const { post } = worker({ width: 32, height: 64 });
    expect(await runRenderCanary({ serviceUrl: SERVICE_URL, idToken: TOKEN, input, post })).toMatchObject({
      ok: false,
      detail: "ffprobe reported 32x64, expected 64x64",
    });
  });

  it("fails when the worker refuses the caller, as a missing invoker grant would", async () => {
    const post: RenderPost = async () => ({ status: 403, headers: {}, trailers: {}, body: Buffer.from("Forbidden") });
    expect(await runRenderCanary({ serviceUrl: SERVICE_URL, idToken: TOKEN, input, post })).toMatchObject({
      ok: false,
      detail: "render worker answered 403",
    });
  });

  it("fails when the worker answers with a refused outcome", async () => {
    const { post } = worker("refused");
    expect(await runRenderCanary({ serviceUrl: SERVICE_URL, idToken: TOKEN, input, post })).toMatchObject({
      ok: false,
      detail: "render status refused: invalid job",
    });
  });

  it("builds a job that the render worker's own request validation accepts", () => {
    expect(() => validateRenderRequest(canaryJob(input), loadStudioToolRegistry())).not.toThrow();
  });

  it("refuses a service URL that is not https before sending the token", async () => {
    const { post, sent } = worker();
    expect(await runRenderCanary({ serviceUrl: "http://studio-render.example.run.app", idToken: TOKEN, input, post })).toEqual({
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

  it("fails a 200 with a matching digest and a valid outcome when the completion trailer is missing or not ok, and says what arrived", async () => {
    for (const trailers of [{}, { "x-backlot-status": "failed" }]) {
      const { post } = worker({ width: 64, height: 64 }, trailers);
      const result = await runRenderCanary({ serviceUrl: SERVICE_URL, idToken: TOKEN, input, post });
      expect(result).toMatchObject({ ok: false, detail: "render response did not complete cleanly" });
      expect(result.saw).toBe(`status 200; headers [content-type, ${RENDER_DIGEST_HEADER}]; trailers [${Object.entries(trailers).map(([name, value]) => `${name}=${JSON.stringify(value)}`).join(", ")}]; body ${result.saw!.match(/body (\d+) bytes/)![1]} bytes`);
      expect(result.saw).not.toContain(TOKEN);
    }
  });

  it("describes a reply by status, header names, trailer names and values, and body length only", () => {
    const line = describeReply({ status: 200, headers: { "content-type": "application/octet-stream", authorization: undefined }, trailers: { "x-backlot-status": "ok" }, body: Buffer.from("secret body") });
    expect(line).toBe('status 200; headers [content-type, authorization]; trailers [x-backlot-status="ok"]; body 11 bytes');
    expect(line).not.toContain("secret body");
  });

  describe("over a real HTTP/2 connection", () => {
    // `trailer` true or false sends or withholds the trailer outright. "te-only" is Cloud Run's front end: it forwards the worker's trailer
    // only to a caller whose request says `te: trailers`, and drops it otherwise.
    async function serve(trailer: boolean | "te-only"): Promise<{ readonly server: Http2Server; readonly url: string }> {
      const server = createServer();
      server.on("stream", (stream, requestHeaders) => {
        const header = String(requestHeaders[RENDER_JOB_HEADER]);
        const { jobId } = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as { jobId: string };
        const json = Buffer.from(JSON.stringify({ schemaVersion: 1, jobId, status: "ok", reason: null, outputs: [], values: { streams: [{ codec_type: "video", width: 64, height: 64 }] }, tool: TOOL, argv: ["ffprobe"], wallMs: 1 }));
        const length = Buffer.alloc(4);
        length.writeUInt32BE(json.length);
        const forwarded = trailer === "te-only" ? requestHeaders.te === "trailers" : trailer;
        stream.respond({ ":status": 200, [RENDER_DIGEST_HEADER]: digest(header) }, { waitForTrailers: true });
        stream.once("wantTrailers", () => stream.sendTrailers(forwarded ? { "x-backlot-status": "ok" } : {}));
        stream.end(Buffer.concat([length, json]));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
    }

    it("passes against a front end that forwards the trailer only to a request that sent `te: trailers`", async () => {
      const { server, url } = await serve("te-only");
      try {
        expect(await runRenderCanary({ serviceUrl: url, idToken: TOKEN, input, post: postHttp2 })).toEqual({ ok: true, detail: "render worker probed 64x64 for canary.mp4" });
      } finally { server.close(); }
    });

    it("passes when the worker ends its reply with the clean trailer", async () => {
      const { server, url } = await serve(true);
      try {
        expect(await runRenderCanary({ serviceUrl: url, idToken: TOKEN, input, post: postHttp2 })).toEqual({ ok: true, detail: "render worker probed 64x64 for canary.mp4" });
      } finally { server.close(); }
    });

    it("fails when the worker's reply ends without the clean trailer", async () => {
      const { server, url } = await serve(false);
      try {
        expect(await runRenderCanary({ serviceUrl: url, idToken: TOKEN, input, post: postHttp2 })).toMatchObject({ ok: false, detail: "render response did not complete cleanly" });
      } finally { server.close(); }
    });
  });
});
