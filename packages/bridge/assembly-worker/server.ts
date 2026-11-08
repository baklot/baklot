import { spawn } from "node:child_process";
import { createServer, constants, type IncomingHttpHeaders, type Http2Stream, type ServerHttp2Stream } from "node:http2";
import type { AssemblyRequest } from "../../core/src/ports.ts";
import { ASSEMBLY_METADATA_LIMIT, ASSEMBLY_TIMEOUT_MS, confinedSandboxSession } from "../src/sandbox-launch.ts";
import { launcherSucceeded, SandboxRun } from "../src/sandbox-session.ts";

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

export function createAssemblyServer(
  spawnChild: typeof spawn = spawn,
  onRemovalFailure: () => void = () => process.exit(1),
) {
  const server = createServer();
  server.on("stream", (stream: Http2Stream, headers: IncomingHttpHeaders) => {
    if (!isServerHttp2Stream(stream)) {
      stream.close(constants.NGHTTP2_INTERNAL_ERROR);
      return;
    }
    handleAssemble(stream, headers, spawnChild, onRemovalFailure).catch(() => {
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
