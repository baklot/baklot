import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, constants, type ServerHttp2Stream, type Http2Stream, type IncomingHttpHeaders } from "node:http2";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { confinedSandboxSession, DECODER_METADATA_LIMIT, DECODER_TIMEOUT_MS, REVIEW_MEDIA_TIMEOUT_MS, TRANSCRIBE_TIMEOUT_MS } from "../src/sandbox-launch.ts";
import { TRANSCRIBE_MAX_RESPONSE_BYTES } from "../src/inspection/transcribe.ts";
import { MEDIA_PROBE_TIMEOUT_MS } from "../src/review-profile.ts";
import { launcherSucceeded, SandboxRun } from "../src/sandbox-session.ts";

// Deploy as a dedicated IAM-authenticated second-generation Cloud Run service
// with HTTP/2 end-to-end and sandboxLauncher. Runs untrusted execution inside
// a detached sandbox session (start with verified root/nonce, exec, delete)
// rather than one-shot sandbox do. Children get no credentials, mounts, or network.
export const MAX_SOURCE = 2 * 1024 * 1024 * 1024;
export const MAX_RESPONSE = Math.ceil((16 * 1024 * 1024) / 3) * 4 + 65536;
export const MAX_REVIEW_RESPONSE = 2 * 1024 * 1024 * 1024;

function metadataOperation(metadata: string): string | null {
  if (metadata === "review-media-v1") return "review_media";
  if (metadata === "master-v1") return "master";
  if (metadata === "listening-rough-v1") return "listening_rough";
  try {
    const parsed: unknown = JSON.parse(Buffer.from(metadata, "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" && "operation" in parsed && typeof parsed.operation === "string" ? parsed.operation : null;
  } catch { return null; }
}

function validMetadata(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= DECODER_METADATA_LIMIT && /^[A-Za-z0-9_-]+$/.test(value);
}

export function isServerHttp2Stream(stream: Http2Stream): stream is ServerHttp2Stream {
  return "respond" in stream && typeof stream.respond === "function";
}

async function handleInspect(
  stream: ServerHttp2Stream,
  headers: IncomingHttpHeaders,
  spawnChild: typeof spawn,
  onRemovalFailure: () => void,
): Promise<void> {
  const metadata = headers["x-backlot-inspection"];
  if (headers[":method"] !== "POST" || headers[":path"] !== "/inspect" || !validMetadata(metadata)) {
    stream.respond({ ":status": 400 });
    stream.end();
    return;
  }

  const operation = metadataOperation(metadata);
  const reviewOperation = operation === "review_media" || operation === "listening_rough";
  const framedOperation = reviewOperation || operation === "master" || operation === "transcribe";
  const timeoutMs = reviewOperation || operation === "master" ? REVIEW_MEDIA_TIMEOUT_MS : operation === "transcribe" ? TRANSCRIBE_TIMEOUT_MS : operation === "probe_media" ? MEDIA_PROBE_TIMEOUT_MS : DECODER_TIMEOUT_MS;
  let spoolDir: string | undefined;

  const session = confinedSandboxSession(
    "decoder",
    [
      "/usr/local/bin/bun",
      "run",
      "/app/packages/bridge/inspection-worker/decode.ts",
      metadata,
    ],
    { timeoutMs },
  );

  const run = new SandboxRun(session, spawnChild);
  let removalFailureHandled = false;
  const triggerRemovalFailure = () => {
    if (!removalFailureHandled) {
      removalFailureHandled = true;
      onRemovalFailure();
    }
  };

  const { promise: exitPromise, resolve: resolveExit } = Promise.withResolvers<boolean>();
  let failed = false;
  let failPhase: string | undefined;
  const fail = (phase?: string) => {
    if (failed) return;
    failed = true;
    if (phase && !failPhase) failPhase = phase;
    resolveExit(false);
    void run.close().catch(() => { });
  };
  const timer = setTimeout(() => fail("timeout"), timeoutMs);
  stream.on("aborted", () => fail("aborted"));
  stream.on("error", () => fail("stream_error"));
  if (stream.closed || stream.destroyed) {
    fail("aborted");
  }
  try {
    let startSucceeded = false;
    let startError: Error | undefined;
    try {
      await run.start();
      startSucceeded = true;
    } catch (err) {
      startError = err instanceof Error ? err : new Error(String(err));
      fail("start");
    }

    if (!startSucceeded) {
      clearTimeout(timer);
      let removalSucceeded = true;
      try {
        await run.close();
      } catch {
        removalSucceeded = false;
      }
      if (!stream.closed && !stream.destroyed) {
        const tail = (startError?.message ?? "start failed").slice(-1024);
        stream.respond({ ":status": 503 });
        stream.end(`inspection unavailable: start: ${tail}`);
      }
      if (!removalSucceeded) {
        triggerRemovalFailure();
      }
      return;
    }

    if (framedOperation) spoolDir = await mkdtemp(join(tmpdir(), "backlot-review-response-"));
    const child = run.exec();
    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let errLen = 0;
    let outSize = 0;
    let sourceSize = 0;

    child.stderr.on("data", (chunk: Buffer) => {
      if (errLen < 65536) { errChunks.push(chunk); errLen += chunk.length; }
    });
    let captured: Promise<boolean> | undefined;
    if (spoolDir) {
      let capturedBytes = 0;
      const responseMeter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          capturedBytes += chunk.length;
          if (capturedBytes > (reviewOperation || operation === "master" ? MAX_REVIEW_RESPONSE : TRANSCRIBE_MAX_RESPONSE_BYTES)) return callback(new Error("framed output too large"));
          callback(null, chunk);
        },
      });
      captured = pipeline(child.stdout, responseMeter, createWriteStream(join(spoolDir, "response"), { mode: 0o600, flags: "wx" }))
        .then(() => true, () => { fail("output_limit"); return false; });
    } else {
      child.stdout.on("data", (chunk: Buffer) => {
        outSize += chunk.length;
        if (outSize > MAX_RESPONSE) fail("output_limit");
        else chunks.push(chunk);
      });
    }
    child.on("error", () => fail("child_error"));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolveExit(!failed && launcherSucceeded(code, signal));
    });
    child.stdin.on("error", () => { });

    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        sourceSize += chunk.length;
        const limit = metadata === "timeline-v1" || metadata === "review-media-v1" || metadata === "master-v1" || metadata === "listening-rough-v1" || operation === "measure" ? MAX_SOURCE + 1024 * 1024 + 4 : MAX_SOURCE;
        if (sourceSize > limit) return callback(new Error("source too large"));
        callback(null, chunk);
      },
    });

    try {
      await pipeline(stream, meter, child.stdin);
    } catch {
      fail("pipeline");
    }

    const exited = await exitPromise;
    const outputCaptured = captured ? await captured : true;
    const success = exited && outputCaptured;
    clearTimeout(timer);

    let removalSucceeded = true;
    let removalError: Error | undefined;
    try {
      await run.close();
    } catch (err) {
      removalSucceeded = false;
      removalError = err instanceof Error ? err : new Error(String(err));
    }

    if (stream.destroyed || stream.closed) {
      if (!removalSucceeded) {
        triggerRemovalFailure();
      }
      return;
    }

    if (startSucceeded && success && !failed && removalSucceeded) {
      if (spoolDir) {
        stream.respond({ ":status": 200, "content-type": "application/octet-stream", "cache-control": "no-store" });
        await pipeline(createReadStream(join(spoolDir, "response")), stream);
      } else {
        stream.respond({ ":status": 200, "content-type": "application/json", "cache-control": "no-store" });
        stream.end(Buffer.concat(chunks));
      }
      return;
    }

    const phase = !removalSucceeded ? "removal" : (failPhase ?? "decode");
    const tail = Buffer.concat(errChunks).toString("utf8").slice(-1024);
    const detail = tail.length > 0 ? `: ${tail}` : (removalError ? `: ${removalError.message.slice(-1024)}` : "");
    stream.respond({ ":status": 503 });
    stream.end(`inspection unavailable: ${phase}${detail}`);

    if (!removalSucceeded) {
      triggerRemovalFailure();
    }
  } catch {
    clearTimeout(timer);
    let removalSucceeded = true;
    try {
      await run.close();
    } catch {
      removalSucceeded = false;
    }
    if (!stream.closed && !stream.destroyed) {
      if (stream.headersSent) stream.close(constants.NGHTTP2_INTERNAL_ERROR);
      else {
        stream.respond({ ":status": 503 });
        stream.end("inspection unavailable");
      }
    }
    if (!removalSucceeded) {
      triggerRemovalFailure();
    }
  }
  finally {
    if (spoolDir) await rm(spoolDir, { recursive: true, force: true });
  }
}

export function createInspectionServer(
  spawnChild: typeof spawn = spawn,
  onRemovalFailure: () => void = () => process.exit(1),
) {
  const server = createServer();
  server.on("stream", (stream: Http2Stream, headers: IncomingHttpHeaders) => {
    if (!isServerHttp2Stream(stream)) {
      stream.close(constants.NGHTTP2_INTERNAL_ERROR);
      return;
    }
    handleInspect(stream, headers, spawnChild, onRemovalFailure).catch(() => {
      if (!stream.closed && !stream.destroyed) {
        stream.respond({ ":status": 503 });
        stream.end("inspection unavailable");
      }
    });
  });
  return server;
}

export function startInspectionServer(
  port = Number(process.env.PORT ?? "8080"),
  host = "0.0.0.0",
  spawnChild: typeof spawn = spawn,
  onRemovalFailure: () => void = () => process.exit(1),
) {
  const server = createInspectionServer(spawnChild, onRemovalFailure);
  const { promise, resolve, reject } = Promise.withResolvers<{ port: number; close: () => Promise<void> }>();
  server.once("error", reject);
  server.listen(port, host, () => {
    const address = server.address();
    const bound = typeof address === "object" && address ? address.port : port;
    resolve({
      port: bound,
      close: () => {
        const closed = Promise.withResolvers<void>();
        server.close(error => error ? closed.reject(error) : closed.resolve());
        return closed.promise;
      },
    });
  });
  return promise;
}

if (import.meta.main) {
  await startInspectionServer();
}
