import { spawn } from "node:child_process";
import { createServer, constants } from "node:http2";
import { pipeline } from "node:stream/promises";
import type { AssemblyRequest } from "../../core/src/ports.ts";

const server = createServer();
const LAUNCHER = "/usr/local/gcp/bin/sandbox";

server.on("stream", async (stream, headers) => {
  const method = headers[":method"];
  const path = headers[":path"];

  if (method !== "POST" || path !== "/assemble") {
    stream.respond({ ":status": 404 });
    stream.end();
    return;
  }

  const metaHeader = headers["x-backlot-assembly"];
  if (typeof metaHeader !== "string" || !metaHeader) {
    stream.respond({ ":status": 400 });
    stream.end("Missing x-backlot-assembly header");
    return;
  }

  try {
    const parsed = JSON.parse(Buffer.from(metaHeader, "base64url").toString("utf8")) as {
      request?: AssemblyRequest;
      constituentCount?: number;
    };
    if (!parsed.request || !Number.isSafeInteger(parsed.constituentCount) || parsed.constituentCount! < 0) {
      throw new Error();
    }
  } catch {
    stream.respond({ ":status": 400 });
    stream.end("Invalid metadata JSON in x-backlot-assembly header");
    return;
  }

  // Execute Remotion assembly inside the gVisor sandbox with no network egress,
  // empty environment, clean rootfs, and no metadata server reachability.
  const child = spawn(
    LAUNCHER,
    [
      "do",
      "--rootfs",
      "/sandbox-root",
      "--",
      "/usr/local/bin/bun",
      "run",
      "/app/packages/bridge/assembly-worker/assemble.ts",
      metaHeader,
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: {},
    }
  );

  let failed = false;
  let headersSent = false;
  const errChunks: Buffer[] = [];
  let errLen = 0;

  child.stderr.on("data", (chunk: Buffer) => {
    if (errLen < 65536) {
      errChunks.push(chunk);
      errLen += chunk.length;
    }
  });

  const fail = () => {
    failed = true;
    try {
      child.kill("SIGKILL");
    } catch { }
    if (!headersSent && !stream.closed && !stream.destroyed) {
      headersSent = true;
      stream.respond({ ":status": 500 });
      stream.end(`Assembly process failed: ${Buffer.concat(errChunks).toString("utf8").slice(-1024)}`);
    } else if (!stream.closed && !stream.destroyed) {
      stream.close(constants.NGHTTP2_INTERNAL_ERROR);
    }
  };

  const timer = setTimeout(fail, 1_800_000); // 30-minute hard execution timeout

  stream.on("aborted", fail);
  child.on("error", fail);

  const { promise: exitPromise, resolve: resolveExit } = Promise.withResolvers<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>();

  child.on("close", (code, signal) => {
    clearTimeout(timer);
    resolveExit({ code, signal });
  });

  // Pipe input with error boundary
  const inputTask = pipeline(stream, child.stdin).catch((err: unknown) => {
    fail();
  });

  // Wait for initial output from child before sending HTTP 200 headers
  const outputTask = (async () => {
    child.stdout.on("data", (chunk: Buffer) => {
      if (!headersSent && !stream.closed && !stream.destroyed) {
        headersSent = true;
        stream.respond({
          ":status": 200,
          "content-type": "application/octet-stream",
        });
      }
      if (!stream.closed && !stream.destroyed) {
        stream.write(chunk);
      }
    });

    const { promise: streamEndPromise, resolve: resolveStreamEnd } = Promise.withResolvers<void>();
    child.stdout.on("end", () => {
      resolveStreamEnd();
    });
    child.stdout.on("error", () => {
      fail();
      resolveStreamEnd();
    });

    await streamEndPromise;
  })();

  try {
    const [, , exit] = await Promise.all([inputTask, outputTask, exitPromise]);

    if (failed || exit.code !== 0 || exit.signal !== null) {
      fail();
    } else {
      if (!headersSent && !stream.closed && !stream.destroyed) {
        headersSent = true;
        stream.respond({ ":status": 500 });
        stream.end("Child exited without producing output");
      } else if (!stream.closed && !stream.destroyed) {
        stream.end();
      }
    }
  } catch (err: unknown) {
    fail();
  }
});

const port = Number(process.env.PORT ?? "8080");
server.listen(port, "0.0.0.0");
