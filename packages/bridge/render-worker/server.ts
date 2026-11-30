import type { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, constants, type Http2Stream, type IncomingHttpHeaders, type ServerHttp2Stream } from "node:http2";
import { finished } from "node:stream/promises";
import { loadStudioToolRegistry } from "../../pipeline/src/hosted/studio/tools.ts";
import { confinedSandboxSession } from "../src/sandbox-launch.ts";
import { launcherSucceeded, SandboxRun } from "../src/sandbox-session.ts";
import { validateRenderRequest } from "./execute.ts";
import { RENDER_DIGEST_HEADER, RENDER_JOB_HEADER, RENDER_METADATA_LIMIT } from "./framing.ts";

type SpawnChild = typeof spawn;
export interface RenderServerOptions {
  /** Test seam for a local launcher; deployed instances use the Cloud Run sandbox. */
  readonly spawnChild?: SpawnChild;
  readonly onRemovalFailure?: () => void;
}

export function isRenderHttp2Stream(stream: Http2Stream): stream is ServerHttp2Stream {
  return "respond" in stream && typeof stream.respond === "function";
}

async function handleRender(stream: ServerHttp2Stream, headers: IncomingHttpHeaders, options: RenderServerOptions): Promise<void> {
  if (headers[":method"] !== "POST" || headers[":path"] !== "/render") { stream.respond({ ":status": 404 }); stream.end(); return; }
  const header = headers[RENDER_JOB_HEADER];
  let deadlineMs: number;
  if (typeof header !== "string" || header.length < 1 || header.length > RENDER_METADATA_LIMIT || !/^[A-Za-z0-9_-]+$/.test(header)) { stream.respond({ ":status": 400 }); stream.end("Invalid render job"); return; }
  try {
    const value: unknown = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
    deadlineMs = validateRenderRequest(value, loadStudioToolRegistry()).deadlineMs;
  } catch { stream.respond({ ":status": 400 }); stream.end("Invalid render job"); return; }
  stream.pause();
  const requestDigest = `sha256:${createHash("sha256").update(header).digest("hex")}`;
  const session = confinedSandboxSession("decoder", ["/usr/local/bin/bun", "run", "/app/packages/bridge/render-worker/worker.ts", header], { timeoutMs: deadlineMs, writeOverlay: true });
  const run = new SandboxRun(session, options.spawnChild);
  let timedOut = false;
  let removed = false;
  let failureHandled = false;
  const remove = async () => {
    if (removed) return;
    try { await run.close(); removed = true; }
    catch (error) {
      if (!failureHandled) { failureHandled = true; (options.onRemovalFailure ?? (() => process.exit(1)))(); }
      throw error;
    }
  };
  const answer = (status: number, text: string) => {
    if (!stream.closed && !stream.destroyed && !stream.headersSent) { stream.respond({ ":status": status, "cache-control": "no-store" }); stream.end(text); }
    else if (!stream.closed && !stream.destroyed && stream.headersSent) stream.close(constants.NGHTTP2_INTERNAL_ERROR);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    void remove().then(() => answer(504, "Render deadline expired"), () => answer(500, "Render failed"));
  }, deadlineMs);
  stream.on("aborted", () => { void remove().catch(() => { }); });
  stream.on("error", () => { void remove().catch(() => { }); });
  try {
    await run.start();
    if (timedOut || stream.closed || stream.destroyed) return;
    const child = run.exec();
    child.stdin.on("error", () => { });
    child.stdout.pause();
    const status = Promise.withResolvers<string>();
    const exit = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 65_536) { status.resolve("failed"); return; }
      const match = /(?:^|\n)RENDER_STATUS (ok|refused|timeout|failed)\r?\n/.exec(stderr);
      if (match) status.resolve(match[1]!);
    });
    child.once("error", () => { status.resolve("failed"); exit.resolve({ code: null, signal: null }); });
    child.once("close", (code, signal) => { status.resolve("failed"); exit.resolve({ code, signal }); });
    stream.pipe(child.stdin);
    const result = await status.promise;
    if (timedOut) return;
    if (result !== "ok") {
      stream.unpipe(child.stdin); stream.resume();
      await remove();
      answer(result === "refused" ? 400 : result === "timeout" ? 504 : 500, result === "refused" ? "Invalid render job" : result === "timeout" ? "Render deadline expired" : "Render failed");
      return;
    }
    if (stream.closed || stream.destroyed) return;
    stream.respond({ ":status": 200, "content-type": "application/octet-stream", "cache-control": "no-store", [RENDER_DIGEST_HEADER]: requestDigest }, { waitForTrailers: true });
    child.stdout.pipe(stream, { end: false });
    const [, closed] = await Promise.all([finished(child.stdout), exit.promise]);
    if (timedOut) return;
    if (!launcherSucceeded(closed.code, closed.signal)) { answer(500, "Render failed"); return; }
    await remove();
    if (!stream.closed && !stream.destroyed) {
      stream.once("wantTrailers", () => { try { stream.sendTrailers({ "x-backlot-status": "ok" }); } catch { } });
      stream.end();
    }
  } catch { if (!timedOut) answer(500, "Render failed"); }
  finally {
    clearTimeout(timer);
    await remove().catch(() => { });
  }
}

export function createRenderServer(options: RenderServerOptions = {}) {
  const server = createServer();
  server.on("stream", (stream: Http2Stream, headers: IncomingHttpHeaders) => {
    if (!isRenderHttp2Stream(stream)) { stream.close(constants.NGHTTP2_INTERNAL_ERROR); return; }
    void handleRender(stream, headers, options).catch(() => { if (!stream.closed && !stream.destroyed) { if (stream.headersSent) stream.close(constants.NGHTTP2_INTERNAL_ERROR); else { stream.respond({ ":status": 500 }); stream.end("Render failed"); } } });
  });
  return server;
}

export function startRenderServer(port = Number(process.env.PORT ?? "8080"), host = "0.0.0.0", options: RenderServerOptions = {}) {
  const server = createRenderServer(options);
  const { promise, resolve, reject } = Promise.withResolvers<{ port: number; close: () => Promise<void> }>();
  server.once("error", reject);
  server.listen(port, host, () => {
    const address = server.address();
    resolve({ port: typeof address === "object" && address ? address.port : port, close: () => new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done())) });
  });
  return promise;
}
if (import.meta.main) await startRenderServer();
