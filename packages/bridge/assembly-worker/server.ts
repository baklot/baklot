import { spawn } from "node:child_process";
import { createServer, constants, type IncomingHttpHeaders, type Http2Stream, type ServerHttp2Stream } from "node:http2";
import type { AssemblyRequest } from "../../core/src/ports.ts";
import { ASSEMBLY_METADATA_LIMIT, ASSEMBLY_TIMEOUT_MS, confinedSandboxSession } from "../src/sandbox-launch.ts";
import { launcherSucceeded, SandboxRun } from "../src/sandbox-session.ts";
import { loadStudioToolRegistry } from "../../pipeline/src/hosted/studio/tools.ts";
import { decodeProgramHeader, ffmpegVersionOf, PROGRAM_INPUT_COUNT, PROGRAM_RENDER_MS, PROGRAM_RESPONSE_BYTES, programOutcome, programOutcomeFrame } from "../src/program-framing.ts";

// Deploy as a dedicated IAM-authenticated second-generation Cloud Run service
// with HTTP/2 end-to-end and sandboxLauncher. Runs untrusted execution inside
// a detached sandbox session (start with verified root/nonce, exec, delete)
// rather than one-shot sandbox do. Children get no credentials, mounts, or network.
const MAX_OUTPUT = 2 * 1024 * 1024 * 1024;

function validAssemblyHeader(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > ASSEMBLY_METADATA_LIMIT || !/^[A-Za-z0-9_-]+$/.test(value)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as {
      request?: AssemblyRequest;
      constituentCount?: number;
    };
    return Boolean(parsed.request) && Number.isSafeInteger(parsed.constituentCount) && parsed.constituentCount! >= 0;
  } catch {
    return false;
  }
}

export function isServerHttp2Stream(stream: Http2Stream): stream is ServerHttp2Stream {
  return "respond" in stream && typeof stream.respond === "function";
}

async function handleAssemble(
  stream: ServerHttp2Stream,
  headers: IncomingHttpHeaders,
  spawnChild: typeof spawn,
  onRemovalFailure: () => void,
): Promise<void> {
  if (headers[":method"] !== "POST" || headers[":path"] !== "/assemble") {
    stream.respond({ ":status": 404 });
    stream.end();
    return;
  }
  const metaHeader = headers["x-backlot-assembly"];
  if (!validAssemblyHeader(metaHeader)) {
    stream.respond({ ":status": 400 });
    stream.end("Invalid x-backlot-assembly header");
    return;
  }

  stream.pause();
  const session = confinedSandboxSession(
    "assembler",
    [
      "/usr/local/bin/bun",
      "run",
      "/app/packages/bridge/assembly-worker/assemble.ts",
      metaHeader,
    ],
    { timeoutMs: ASSEMBLY_TIMEOUT_MS, writeOverlay: true },
  );

  const run = new SandboxRun(session, spawnChild);
  let removalFailureHandled = false;
  const triggerRemovalFailure = () => {
    if (!removalFailureHandled) {
      removalFailureHandled = true;
      onRemovalFailure();
    }
  };

  const { promise: exitPromise, resolve: resolveExit } = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  const { promise: stdoutEnded, resolve: resolveStdout } = Promise.withResolvers<void>();
  const { promise: inputEnded, resolve: resolveInput } = Promise.withResolvers<void>();
  let failed = false;
  let headersSent = false;
  let outSize = 0;
  const errChunks: Buffer[] = [];
  let errLen = 0;

  const fail = () => {
    if (failed) return;
    failed = true;
    resolveInput();
    resolveStdout();
    resolveExit({ code: null, signal: "SIGKILL" });
    void run.close().catch(() => { });
    let drainedBytes = 0;
    stream.on("data", (chunk: Buffer) => {
      drainedBytes += chunk.length;
      if (drainedBytes > 1024 * 1024) stream.destroy();
    });
    stream.resume();
    if (!headersSent && !stream.headersSent && !stream.closed && !stream.destroyed) {
      headersSent = true;
      stream.respond({ ":status": 500 });
      stream.end(`Assembly process failed: ${Buffer.concat(errChunks).toString("utf8").slice(-1024)}`);
    } else if (!stream.closed && !stream.destroyed) {
      stream.close(constants.NGHTTP2_INTERNAL_ERROR);
    }
  };

  const timer = setTimeout(fail, ASSEMBLY_TIMEOUT_MS);
  stream.on("aborted", fail);
  stream.on("error", fail);
  if (stream.closed || stream.destroyed) {
    fail();
  }

  try {
    let startSucceeded = false;
    let startError: Error | undefined;
    try {
      await run.start();
      startSucceeded = true;
    } catch (err) {
      startError = err instanceof Error ? err : new Error(String(err));
    }

    if (!startSucceeded) {
      clearTimeout(timer);
      let removalSucceeded = true;
      try {
        await run.close();
      } catch {
        removalSucceeded = false;
      }
      if (!headersSent && !stream.headersSent && !stream.closed && !stream.destroyed) {
        headersSent = true;
        stream.respond({ ":status": 500 });
        stream.end(`Assembly process failed: ${startError?.message ?? "start failed"}`);
      } else if (!stream.closed && !stream.destroyed) {
        stream.close(constants.NGHTTP2_INTERNAL_ERROR);
      }
      if (!removalSucceeded) {
        triggerRemovalFailure();
      }
      return;
    }

    const child = run.exec();
    child.on("error", fail);
    child.stdin.on("error", () => { });

    child.stderr.on("data", (chunk: Buffer) => {
      if (errLen < 65536) { errChunks.push(chunk); errLen += chunk.length; }
    });

    child.stdout.on("data", (chunk: Buffer) => {
      outSize += chunk.length;
      if (outSize > MAX_OUTPUT) { fail(); return; }
      if (!headersSent && !stream.closed && !stream.destroyed) {
        headersSent = true;
        stream.respond(
          { ":status": 200, "content-type": "application/octet-stream", "cache-control": "no-store" },
          { waitForTrailers: true },
        );
      }
      if (!stream.closed && !stream.destroyed) {
        if (!stream.write(chunk)) {
          child.stdout.pause();
        }
      }
    });

    stream.on("drain", () => {
      child.stdout.resume();
    });

    child.on("close", (code, signal) => {
      resolveExit({ code, signal });
      resolveInput();
      resolveStdout();
      stream.unpipe(child.stdin);
      let drainedBytes = 0;
      stream.on("data", (chunk: Buffer) => {
        drainedBytes += chunk.length;
        if (drainedBytes > 1024 * 1024) stream.destroy();
      });
      stream.resume();
    });
    child.stdout.on("end", () => resolveStdout());
    child.stdout.on("close", () => resolveStdout());
    child.stdout.on("error", () => { fail(); resolveStdout(); });
    if (stream.readableEnded || stream.closed || stream.destroyed) {
      resolveInput();
    } else {
      stream.on("end", () => resolveInput());
    }
    if (child.exitCode === null && child.stdin && !child.stdin.destroyed) {
      stream.pipe(child.stdin);
    }
    try {
      const [, , exit] = await Promise.all([inputEnded, stdoutEnded, exitPromise]);
      if (failed || !launcherSucceeded(exit.code, exit.signal)) {
        fail();
      } else if (!headersSent && !stream.closed && !stream.destroyed) {
        headersSent = true;
        stream.respond({ ":status": 500 });
        stream.end("Child exited without producing output");
      }
    } catch {
      fail();
    }
    let removalSucceeded = true;
    try {
      await run.close();
    } catch {
      removalSucceeded = false;
    }

    if (!removalSucceeded) {
      if (headersSent && !stream.closed && !stream.destroyed) {
        stream.close(constants.NGHTTP2_INTERNAL_ERROR);
      } else if (!headersSent && !stream.headersSent && !stream.closed && !stream.destroyed) {
        headersSent = true;
        stream.respond({ ":status": 500 });
        stream.end("Assembly process failed");
      }
      triggerRemovalFailure();
      return;
    }

    if (!failed && headersSent && !stream.closed && !stream.destroyed) {
      stream.on("wantTrailers", () => {
        try { stream.sendTrailers({ "x-backlot-status": "ok" }); } catch { }
      });
      stream.end();
    }
  } catch {
    let removalSucceeded = true;
    try {
      await run.close();
    } catch {
      removalSucceeded = false;
    }
    if (!headersSent && !stream.headersSent && !stream.closed && !stream.destroyed) {
      headersSent = true;
      stream.respond({ ":status": 500 });
      stream.end("Assembly process failed");
    } else if (!stream.closed && !stream.destroyed) {
      stream.close(constants.NGHTTP2_INTERNAL_ERROR);
    }
    if (!removalSucceeded) {
      triggerRemovalFailure();
    }
  } finally {
    clearTimeout(timer);
  }
}

const PROGRAM_CHILD = "/app/packages/bridge/assembly-worker/program.ts";
const MAX_DISCARD = 1024 * 1024;

/** Timing for POST /program. The child stops its own render at `renderMs`; the worker ends the whole request at `requestMs`. */
export interface ProgramTiming {
  readonly renderMs?: number;
  readonly requestMs?: number;
}

function answerFramed(stream: ServerHttp2Stream, frame: Buffer): void {
  stream.respond({ ":status": 200, "content-type": "application/octet-stream", "cache-control": "no-store" });
  stream.end(frame);
}

/** Drops an unread request body. Past MAX_DISCARD bytes the request is cut off rather than read to its end. */
function discardRequest(stream: ServerHttp2Stream): void {
  let dropped = 0;
  stream.on("data", (chunk: Buffer) => {
    dropped += chunk.length;
    if (dropped > MAX_DISCARD) stream.destroy();
  });
  stream.resume();
}

async function handleProgram(
  stream: ServerHttp2Stream,
  headers: IncomingHttpHeaders,
  spawnChild: typeof spawn,
  onRemovalFailure: () => void,
  timing: ProgramTiming,
): Promise<void> {
  if (headers[":method"] !== "POST" || headers[":path"] !== "/program") {
    stream.respond({ ":status": 404 });
    stream.end();
    return;
  }
  const encoded = headers["x-backlot-program"];
  const header = decodeProgramHeader(encoded);
  if (!header || typeof encoded !== "string") {
    stream.respond({ ":status": 400 });
    stream.end("Invalid x-backlot-program header");
    return;
  }
  if (header.inputCount > PROGRAM_INPUT_COUNT) {
    // Refused on its header alone: no child starts, and the upload is dropped.
    const ffmpegVersion = ffmpegVersionOf(loadStudioToolRegistry());
    const detail = `the request names ${header.inputCount} inputs, and at most ${PROGRAM_INPUT_COUNT} are allowed`;
    answerFramed(stream, programOutcomeFrame(programOutcome({ status: "refused", reason: "too_large", detail, ffmpegVersion, wallMs: 0 })));
    discardRequest(stream);
    return;
  }
  stream.pause();
  const renderMs = timing.renderMs ?? PROGRAM_RENDER_MS;
  const requestMs = timing.requestMs ?? ASSEMBLY_TIMEOUT_MS;
  const session = confinedSandboxSession(
    "assembler",
    ["/usr/local/bin/bun", "run", PROGRAM_CHILD, encoded, String(renderMs)],
    { timeoutMs: requestMs, writeOverlay: true },
  );
  const run = new SandboxRun(session, spawnChild);
  let removed = false;
  let removalFailed = false;
  const remove = async (): Promise<void> => {
    if (removed) return;
    try {
      await run.close();
      removed = true;
    } catch (error) {
      if (!removalFailed) {
        removalFailed = true;
        onRemovalFailure();
      }
      throw error;
    }
  };
  let settled = false;
  const answer = (status: number, text: string): void => {
    if (settled || stream.closed || stream.destroyed) return;
    settled = true;
    if (stream.headersSent) stream.close(constants.NGHTTP2_INTERNAL_ERROR);
    else {
      stream.respond({ ":status": status, "cache-control": "no-store" });
      stream.end(text);
    }
  };
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void remove().then(() => answer(504, "Program deadline expired"), () => answer(500, "Program failed"));
  }, requestMs);
  stream.on("aborted", () => { void remove().catch(() => { }); });
  stream.on("error", () => { void remove().catch(() => { }); });
  let responded = false;
  let output = 0;
  try {
    await run.start();
    if (timedOut || stream.closed || stream.destroyed) return;
    const child = run.exec();
    child.stdin.on("error", () => { });
    child.stderr.on("data", () => { });
    const exited = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
    child.once("error", () => exited.resolve({ code: null, signal: "SIGKILL" }));
    child.once("close", (code, signal) => exited.resolve({ code, signal }));
    const stdoutEnded = Promise.withResolvers<void>();
    child.stdout.once("end", () => stdoutEnded.resolve());
    child.stdout.once("close", () => stdoutEnded.resolve());
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled || stream.closed || stream.destroyed) return;
      output += chunk.length;
      if (output > PROGRAM_RESPONSE_BYTES) {
        answer(500, "Program output exceeds its limit");
        void remove().catch(() => { });
        return;
      }
      if (!responded) {
        responded = true;
        stream.respond({ ":status": 200, "content-type": "application/octet-stream", "cache-control": "no-store" }, { waitForTrailers: true });
      }
      if (!stream.write(chunk)) child.stdout.pause();
    });
    stream.on("drain", () => child.stdout.resume());
    stream.pipe(child.stdin);
    const [status] = await Promise.all([exited.promise, stdoutEnded.promise]);
    stream.unpipe(child.stdin);
    stream.resume();
    if (timedOut) return;
    if (!launcherSucceeded(status.code, status.signal)) {
      await remove().catch(() => { });
      answer(500, "Program failed");
      return;
    }
    if (!responded) {
      await remove();
      answer(500, "Program produced no output");
      return;
    }
    await remove();
    if (!settled && !stream.closed && !stream.destroyed) {
      settled = true;
      stream.once("wantTrailers", () => {
        try { stream.sendTrailers({ "x-backlot-status": "ok" }); } catch { }
      });
      stream.end();
    }
  } catch {
    if (!timedOut) answer(500, "Program failed");
  } finally {
    clearTimeout(timer);
    await remove().catch(() => { });
  }
}

export function createAssemblyServer(
  spawnChild: typeof spawn = spawn,
  onRemovalFailure: () => void = () => process.exit(1),
  timing: ProgramTiming = {},
) {
  const server = createServer();
  server.on("stream", (stream: Http2Stream, headers: IncomingHttpHeaders) => {
    if (!isServerHttp2Stream(stream)) {
      stream.close(constants.NGHTTP2_INTERNAL_ERROR);
      return;
    }
    const handled = headers[":path"] === "/program"
      ? handleProgram(stream, headers, spawnChild, onRemovalFailure, timing)
      : handleAssemble(stream, headers, spawnChild, onRemovalFailure);
    handled.catch(() => {
      if (!stream.closed && !stream.destroyed) {
        if (stream.headersSent) stream.close(constants.NGHTTP2_INTERNAL_ERROR);
        else {
          stream.respond({ ":status": 500 });
          stream.end("Assembly process failed");
        }
      }
    });
  });
  return server;
}

export function startAssemblyServer(
  port = Number(process.env.PORT ?? "8080"),
  host = "0.0.0.0",
  spawnChild: typeof spawn = spawn,
  onRemovalFailure: () => void = () => process.exit(1),
) {
  const server = createAssemblyServer(spawnChild, onRemovalFailure);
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
  await startAssemblyServer();
}
