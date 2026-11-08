import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { rm, writeFile } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { connect, constants, type ClientHttp2Session } from "node:http2";
import type { TechnicalExpectation } from "../../core/src/ports.ts";
import { isArtifactDigest } from "../inspection-worker/decode.ts";
import { createInspectionServer, isServerHttp2Stream } from "../inspection-worker/server.ts";
import { postHttp2 } from "../src/sandbox-canary.ts";
import {
  SANDBOX_LAUNCHER,
  SANDBOX_LAUNCHER_ENV,
  assertConfined,
  sandboxChildEnv,
} from "../src/sandbox-launch.ts";
const decoder = resolve(import.meta.dir, "../inspection-worker/decode.ts");
const digest = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

function decode(request: object, input: Buffer) {
  const metadata = Buffer.from(JSON.stringify(request)).toString("base64url");
  return Bun.spawnSync([process.execPath, "run", decoder, metadata], { stdin: input, stdout: "pipe", stderr: "pipe" });
}

describe("inspection streaming decoder protocol (not an isolation proof)", () => {
  it("rejects mismatched digest, empty source, and unknown operations", () => {
    const bytes = Buffer.from("not video");
    expect(isArtifactDigest(digest(bytes))).toBe(true);
    for (const invalid of ["sha256:short", `sha256:${"G".repeat(64)}`, `SHA256:${"0".repeat(64)}`, "", null]) {
      expect(isArtifactDigest(invalid)).toBe(false);
      expect(decode({ operation: "technical_gate", sourceDigest: invalid }, bytes).exitCode).not.toBe(0);
    }
    expect(decode({ operation: "probe", sourceDigest: `sha256:${"0".repeat(64)}` }, bytes).exitCode).not.toBe(0);
    expect(decode({ operation: "probe", sourceDigest: digest(Buffer.alloc(0)) }, Buffer.alloc(0)).exitCode).not.toBe(0);
    expect(decode({ operation: "other", sourceDigest: digest(bytes) }, bytes).exitCode).not.toBe(0);
  });

  it("inspects an actual generated video and returns its source digest", () => {
    const fixture = Bun.spawnSync(
      ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=64x64:rate=1:duration=1", "-c:v", "mpeg4", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"],
      { stdout: "pipe", stderr: "pipe" }
    );
    expect(fixture.exitCode).toBe(0);
    expect(fixture.stdout.length).toBeGreaterThan(0);

    const result = decode({ operation: "frame", sourceDigest: digest(fixture.stdout), frame: 0 }, Buffer.from(fixture.stdout));
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout.toString());
    expect(parsed.sourceDigest).toBe(digest(fixture.stdout));
    const bytes = Buffer.from(parsed.bytes, "base64");
    expect(parsed.digest).toBe(digest(bytes));
    expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  });

  it("probes audio duration for untrusted score media", () => {
    const audioFixture = Bun.spawnSync(
      ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1", "-c:a", "aac", "-f", "adts", "pipe:1"],
      { stdout: "pipe", stderr: "pipe" }
    );
    expect(audioFixture.exitCode).toBe(0);
    expect(audioFixture.stdout.length).toBeGreaterThan(0);

    const sourceDigest = digest(audioFixture.stdout);
    const result = decode({ operation: "probe_audio", sourceDigest }, Buffer.from(audioFixture.stdout));
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout.toString());
    expect(parsed.sourceDigest).toBe(sourceDigest);
    expect(typeof parsed.durationSeconds).toBe("number");
    expect(parsed.durationSeconds).toBeGreaterThan(0.8);
  });

  it("refuses video without an audio stream as an audio duration", () => {
    const video = Bun.spawnSync(
      ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=blue:size=64x64:rate=1:duration=1", "-an", "-c:v", "mpeg4", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"],
      { stdout: "pipe", stderr: "pipe" }
    );
    expect(video.exitCode).toBe(0);
    expect(video.stdout.length).toBeGreaterThan(0);
    expect(decode({ operation: "probe_audio", sourceDigest: digest(video.stdout) }, Buffer.from(video.stdout)).exitCode).not.toBe(0);
  });

  it("runs technical gate inspection on media", () => {
    const videoFixture = Bun.spawnSync(
      ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=64x64:rate=24:duration=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"],
      { stdout: "pipe", stderr: "pipe" }
    );
    expect(videoFixture.exitCode).toBe(0);
    const sourceDigest = digest(videoFixture.stdout);
    const expectation: TechnicalExpectation = {
      frames: 24,
      fps: 24,
      width: 64,
      height: 64,
      requireAudio: false,
      allowStatic: true,
      allowDark: true,
    };

    const result = decode({ operation: "technical_gate", sourceDigest, expectation }, Buffer.from(videoFixture.stdout));
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout.toString());
    expect(parsed.digest).toBe(sourceDigest);
    expect(typeof parsed.ok).toBe("boolean");
  });

  it("converts storyboard image into animatic video shot", () => {
    const imgFixture = Bun.spawnSync(
      ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=blue:size=64x64", "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "pipe:1"],
      { stdout: "pipe", stderr: "pipe" }
    );
    expect(imgFixture.exitCode).toBe(0);
    const sourceDigest = digest(imgFixture.stdout);

    const result = decode({
      operation: "image_to_video",
      sourceDigest,
      fps: 24,
      width: 64,
      height: 64,
      targetFrames: 24,
    }, Buffer.from(imgFixture.stdout));

    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout.toString());
    expect(parsed.sourceDigest).toBe(sourceDigest);
    expect(parsed.contentType).toBe("video/mp4");
    expect(typeof parsed.bytes).toBe("string");
    const outBytes = Buffer.from(parsed.bytes, "base64");
    expect(parsed.digest).toBe(digest(outBytes));
  });

  it("refuses a path-traversal package through the decoder protocol", () => {
    const movie = Buffer.from("cut");
    const name = Buffer.from("../film.mp4");
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(movie.length, 18);
    header.writeUInt32LE(movie.length, 22);
    header.writeUInt16LE(name.length, 26);
    const bytes = Buffer.concat([header, name, movie]);
    const result = decode({ operation: "inspect_package", sourceDigest: digest(bytes), packageExpectation: { productionId: "film", planDigest: `sha256:${"a".repeat(64)}`, expectedCutDigest: digest(movie), fps: 24, frames: 1, width: 16, height: 16, aspectRatio: "1:1" } }, bytes);
    expect(result.exitCode).not.toBe(0);
  });
});

const fakeDecoder = `
const fs = require('fs');
const [op, nonce, behavior, gateFile] = process.argv.slice(1);
if (op === 'run' && behavior.includes('fail-start')) process.exit(2);
if (op === 'delete' && behavior.includes('fail-delete')) process.exit(3);
if (op === 'delete' && behavior.includes('hold-delete') && gateFile) {
  process.stdout.write('delete_started\\n');
  while (fs.existsSync(gateFile)) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}
if (op === 'ready') {
  process.stdout.write(nonce);
}
if (op === 'exec') {
  if (behavior.includes('hang-exec')) {
    for await (const _ of process.stdin) {}
  } else if (behavior.includes('fail-exec')) {
    for await (const _ of process.stdin) {}
    process.stderr.write('corrupt decode payload');
    process.exit(1);
  } else {
    for await (const _ of process.stdin) {}
    process.stdout.write(JSON.stringify({ sourceDigest: 'sha256:123', digest: 'sha256:abc', bytes: '' }));
  }
}
`;

function setupDecoder(options: {
  behavior?: string;
  gateFile?: string;
  launcherSigpipe?: boolean;
  onOp?: (op: string) => void;
  onDeleteChild?: (child: ChildProcess) => void;
} = {}) {
  const events: string[] = [];
  const spawnChild = ((command: string, args: readonly string[], spawnOptions?: Parameters<typeof spawn>[2]) => {
    if (command !== SANDBOX_LAUNCHER) {
      throw new Error(`Unexpected command: ${command}`);
    }
    if (spawnOptions?.env && spawnOptions.env.PATH !== SANDBOX_LAUNCHER_ENV.PATH) {
      throw new Error(`Unexpected launcher env: ${JSON.stringify(spawnOptions.env)} `);
    }
    const op = args[0] === "exec" ? (args.includes("/bin/sh") ? "ready" : "exec") : args[0];
    if (args[0] === "run") {
      assertConfined(args);
      if (args.includes("--write")) {
        throw new Error("Decoder run must not include --write overlay");
      }
    }
    if (args[0] === "exec" && !args.includes("/bin/sh")) {
      const allowlist = new Set(sandboxChildEnv("decoder"));
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--env") {
          const entry = args[i + 1] ?? "";
          if (!allowlist.has(entry)) {
            throw new Error(`Unexpected env entry: ${entry} `);
          }
        }
      }
    }
    const nonce = args.at(-1) ?? "";
    events.push(op ?? "unknown");
    options.onOp?.(op ?? "unknown");
    const child = options.launcherSigpipe && op === "exec"
      ? spawn("/bin/sh", ["-c", '"$@"; kill -PIPE $$', "sh", process.execPath, "-e", fakeDecoder, op ?? "unknown", nonce, options.behavior ?? "", options.gateFile ?? ""], {
        stdio: ["pipe", "pipe", "pipe"],
        env: process.env,
      })
      : spawn(process.execPath, ["-e", fakeDecoder, op ?? "unknown", nonce, options.behavior ?? "", options.gateFile ?? ""], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    if (op === "delete") {
      options.onDeleteChild?.(child);
    }
    return child;
  }) as typeof spawn;
  return { events, spawnChild };
}

describe("decoder transport", () => {
  it("exercises ordering and withholds 200 response until deletion finishes", async () => {
    const gateFile = join(tmpdir(), `backlot - decoder - gate - ${Date.now()} -${Math.random()} `);
    await writeFile(gateFile, "hold");
    const { promise: deleteStarted, resolve: signalDeleteStarted } = Promise.withResolvers<void>();
    const fixture = setupDecoder({
      behavior: "hold-delete",
      gateFile,
      onDeleteChild: child => {
        child.stdout?.once("data", () => signalDeleteStarted());
      },
    });
    let removalFailures = 0;
    const onRemovalFailure = () => { removalFailures++; };
    const server = createInspectionServer(fixture.spawnChild, onRemovalFailure);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test server address");
      const metadata = Buffer.from(JSON.stringify({ operation: "probe", sourceDigest: "sha256:123" })).toString("base64url");
      let responseCompleted = false;
      const responsePromise = postHttp2(address.port, "/inspect", { "x-backlot-inspection": metadata }, Buffer.from("video bytes")).then(res => {
        responseCompleted = true;
        return res;
      });
      await deleteStarted;
      expect(responseCompleted).toBe(false);
      await rm(gateFile, { force: true });
      const response = await responsePromise;
      expect(response.status).toBe(200);
      expect(removalFailures).toBe(0);
      expect(fixture.events).toEqual(["run", "ready", "exec", "delete"]);
    } finally {
      await rm(gateFile, { force: true }).catch(() => { });
      const closed = once(server, "close");
      server.close();
      await closed;
    }
  });

  it("withholds success and responds 503 when launcher dies of SIGPIPE on exec", async () => {
    const fixture = setupDecoder({ launcherSigpipe: true });
    let removalFailures = 0;
    const onRemovalFailure = () => { removalFailures++; };
    const server = createInspectionServer(fixture.spawnChild, onRemovalFailure);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test server address");
      const metadata = Buffer.from(JSON.stringify({ operation: "probe", sourceDigest: "sha256:123" })).toString("base64url");
      const response = await postHttp2(address.port, "/inspect", { "x-backlot-inspection": metadata }, Buffer.from("video bytes"));
      expect(response.status).toBe(503);
      const body = response.body.toString("utf8");
      expect(body).toContain("inspection unavailable: decode");
      expect(body).not.toContain("sha256:abc");
      expect(removalFailures).toBe(0);
      expect(fixture.events.at(-1)).toBe("delete");
    } finally {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
  });

  it("deletes sandbox when stream is aborted mid-flight", async () => {
    const { promise: execStarted, resolve: signalExecStarted } = Promise.withResolvers<void>();
    const { promise: deleteCalled, resolve: signalDeleteCalled } = Promise.withResolvers<void>();
    const fixture = setupDecoder({
      behavior: "hang-exec",
      onOp: op => {
        if (op === "exec") signalExecStarted();
        if (op === "delete") signalDeleteCalled();
      },
    });
    let removalFailures = 0;
    const onRemovalFailure = () => { removalFailures++; };
    const server = createInspectionServer(fixture.spawnChild, onRemovalFailure);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    let session: ClientHttp2Session | undefined;
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test server address");
      const metadata = Buffer.from(JSON.stringify({ operation: "probe", sourceDigest: "sha256:123" })).toString("base64url");
      session = connect(`http://127.0.0.1:${address.port}`);
      const stream = session.request({ ":method": "POST", ":path": "/inspect", "x-backlot-inspection": metadata });
      const streamClosed = once(stream, "close").catch(() => { });
      stream.write(Buffer.from("partial video"));
      await execStarted;
      stream.close(constants.NGHTTP2_CANCEL);
      await deleteCalled;
      await streamClosed;
      expect(removalFailures).toBe(0);
      expect(fixture.events).toEqual(["run", "ready", "exec", "delete"]);
    } finally {
      session?.destroy();
      const closed = once(server, "close");
      server.close();
      await closed;
    }
  });

  it("returns 503 on start failure and performs best-effort delete without exec", async () => {
    const { promise: deleteCalled, resolve: signalDeleteCalled } = Promise.withResolvers<void>();
    const fixture = setupDecoder({
      behavior: "fail-start",
      onOp: op => { if (op === "delete") signalDeleteCalled(); },
    });
    let removalFailures = 0;
    const onRemovalFailure = () => { removalFailures++; };
    const server = createInspectionServer(fixture.spawnChild, onRemovalFailure);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test server address");
      const metadata = Buffer.from(JSON.stringify({ operation: "probe", sourceDigest: "sha256:123" })).toString("base64url");
      const response = await postHttp2(address.port, "/inspect", { "x-backlot-inspection": metadata }, Buffer.from("video bytes"));
      expect(response.status).toBe(503);
      expect(response.body.toString("utf8")).toContain("inspection unavailable: start");
      await deleteCalled;
      expect(fixture.events).toContain("run");
      expect(fixture.events).not.toContain("exec");
      expect(fixture.events).toContain("delete");
      expect(removalFailures).toBe(0);
    } finally {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
  });

  it("returns 503 on child decode failure and performs delete", async () => {
    const { promise: deleteCalled, resolve: signalDeleteCalled } = Promise.withResolvers<void>();
    const fixture = setupDecoder({
      behavior: "fail-exec",
      onOp: op => { if (op === "delete") signalDeleteCalled(); },
    });
    let removalFailures = 0;
    const onRemovalFailure = () => { removalFailures++; };
    const server = createInspectionServer(fixture.spawnChild, onRemovalFailure);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test server address");
      const metadata = Buffer.from(JSON.stringify({ operation: "probe", sourceDigest: "sha256:123" })).toString("base64url");
      const response = await postHttp2(address.port, "/inspect", { "x-backlot-inspection": metadata }, Buffer.from("video bytes"));
      expect(response.status).toBe(503);
      expect(response.body.toString("utf8")).toContain("corrupt decode payload");
      await deleteCalled;
      expect(fixture.events).toContain("delete");
      expect(removalFailures).toBe(0);
    } finally {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
  });

  it("returns 503 and triggers onRemovalFailure on removal failure", async () => {
    const { promise: removalFailed, resolve: signalRemovalFailed } = Promise.withResolvers<void>();
    let removalFailureCalls = 0;
    const onRemovalFailure = () => {
      removalFailureCalls++;
      signalRemovalFailed();
    };
    const fixture = setupDecoder({
      behavior: "fail-delete",
    });
    const server = createInspectionServer(fixture.spawnChild, onRemovalFailure);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test server address");
      const metadata = Buffer.from(JSON.stringify({ operation: "probe", sourceDigest: "sha256:123" })).toString("base64url");
      const response = await postHttp2(address.port, "/inspect", { "x-backlot-inspection": metadata }, Buffer.from("video bytes"));
      expect(response.status).toBe(503);
      expect(response.body.toString("utf8")).toContain("inspection unavailable: removal");
      await removalFailed;
      expect(removalFailureCalls).toBe(1);
    } finally {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
  });
  it("does not accidentally invoke onRemovalFailure twice on abort plus removal failure", async () => {
    const { promise: execStarted, resolve: signalExecStarted } = Promise.withResolvers<void>();
    const { promise: deleteCalled, resolve: signalDeleteCalled } = Promise.withResolvers<void>();
    const { promise: removalFailed, resolve: signalRemovalFailed } = Promise.withResolvers<void>();
    let removalFailureCalls = 0;
    const onRemovalFailure = () => {
      removalFailureCalls++;
      signalRemovalFailed();
    };
    const fixture = setupDecoder({
      behavior: "hang-exec,fail-delete",
      onOp: op => {
        if (op === "exec") signalExecStarted();
        if (op === "delete") signalDeleteCalled();
      },
    });
    const server = createInspectionServer(fixture.spawnChild, onRemovalFailure);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    let session: ClientHttp2Session | undefined;
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test server address");
      const metadata = Buffer.from(JSON.stringify({ operation: "probe", sourceDigest: "sha256:123" })).toString("base64url");
      session = connect(`http://127.0.0.1:${address.port}`);
      const stream = session.request({ ":method": "POST", ":path": "/inspect", "x-backlot-inspection": metadata });
      const streamClosed = once(stream, "close").catch(() => { });
      stream.write(Buffer.from("partial video"));
      await execStarted;
      stream.close(constants.NGHTTP2_CANCEL);
      await deleteCalled;
      await removalFailed;
      await streamClosed;
      expect(removalFailureCalls).toBe(1);
      expect(fixture.events).toEqual(["run", "ready", "exec", "delete"]);
    } finally {
      session?.destroy();
      const closed = once(server, "close");
      server.close();
      await closed;
    }
  });

  it("discriminates ServerHttp2Stream from base Http2Stream via type guard", () => {
    const withRespond = { respond: () => { } } as unknown as Parameters<typeof isServerHttp2Stream>[0];
    const withoutRespond = { close: () => { } } as unknown as Parameters<typeof isServerHttp2Stream>[0];
    expect(isServerHttp2Stream(withRespond)).toBe(true);
    expect(isServerHttp2Stream(withoutRespond)).toBe(false);
  });
});
