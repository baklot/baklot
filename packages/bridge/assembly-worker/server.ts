import { spawn } from "node:child_process";
import { createServer, constants, type IncomingHttpHeaders, type Http2Stream, type ServerHttp2Stream } from "node:http2";
import type { AssemblyRequest } from "../../core/src/ports.ts";
import { ASSEMBLY_METADATA_LIMIT, confinedSandboxLaunch } from "../src/sandbox-launch.ts";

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

async function handleAssemble(stream: ServerHttp2Stream, headers: IncomingHttpHeaders, spawnChild: typeof spawn): Promise<void> {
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

  const launch = confinedSandboxLaunch("assembler", [
    "/usr/local/bin/bun",
    "run",
    "/app/packages/bridge/assembly-worker/assemble.ts",
    metaHeader,
  ], { writeOverlay: true });
  const child = spawnChild(launch.command, launch.args as string[], { stdio: ["pipe", "pipe", "pipe"], env: launch.env });
  let failed = false;
  let headersSent = false;
  let outSize = 0;
  const errChunks: Buffer[] = [];
  let errLen = 0;
  const fail = () => {
    if (failed) return;
    failed = true;
    try { child.kill("SIGKILL"); } catch { }
    if (!headersSent && !stream.closed && !stream.destroyed) {
      headersSent = true;
      stream.respond({ ":status": 500 });
      stream.end(`Assembly process failed: ${Buffer.concat(errChunks).toString("utf8").slice(-1024)}`);
    } else if (!stream.closed && !stream.destroyed) {
      stream.close(constants.NGHTTP2_INTERNAL_ERROR);
    }
  };
  child.stderr.on("data", (chunk: Buffer) => {
    if (errLen < 65536) { errChunks.push(chunk); errLen += chunk.length; }
  });
  child.stdout.on("data", (chunk: Buffer) => {
    outSize += chunk.length;
    if (outSize > MAX_OUTPUT) { fail(); return; }
    if (!headersSent && !stream.closed && !stream.destroyed) {
      headersSent = true;
      stream.respond({ ":status": 200, "content-type": "application/octet-stream", "cache-control": "no-store" });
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
  const timer = setTimeout(fail, 1_800_000);
  stream.on("aborted", fail);
  stream.on("error", fail);
  child.on("error", fail);
  child.stdin.on("error", () => { });
  const { promise: exitPromise, resolve: resolveExit } = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  const { promise: stdoutEnded, resolve: resolveStdout } = Promise.withResolvers<void>();
  const { promise: inputEnded, resolve: resolveInput } = Promise.withResolvers<void>();
  child.on("close", (code, signal) => { clearTimeout(timer); resolveExit({ code, signal }); });
  child.stdout.on("end", () => resolveStdout());
  child.stdout.on("error", () => { fail(); resolveStdout(); });
  stream.on("end", () => resolveInput());
  stream.pipe(child.stdin);
  try {
    const [, , exit] = await Promise.all([inputEnded, stdoutEnded, exitPromise]);
    if (failed || exit.code !== 0 || exit.signal !== null) fail();
    else if (!headersSent && !stream.closed && !stream.destroyed) {
      headersSent = true;
      stream.respond({ ":status": 500 });
      stream.end("Child exited without producing output");
    } else if (!stream.closed && !stream.destroyed) stream.end();
  } catch { fail(); }
}

export function createAssemblyServer(spawnChild: typeof spawn = spawn) {
  const server = createServer();
  server.on("stream", (stream: Http2Stream, headers: IncomingHttpHeaders) => {
    if (!isServerHttp2Stream(stream)) {
      stream.close(constants.NGHTTP2_INTERNAL_ERROR);
      return;
    }
    handleAssemble(stream, headers, spawnChild).catch(() => {
      if (!stream.closed && !stream.destroyed) {
        stream.respond({ ":status": 500 });
        stream.end("Assembly process failed");
      }
    });
  });
  return server;
}

export function startAssemblyServer(port = Number(process.env.PORT ?? "8080"), host = "0.0.0.0") {
  const server = createAssemblyServer();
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
