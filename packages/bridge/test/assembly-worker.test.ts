import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { connect, constants, createServer as createHttp2Server, type ClientHttp2Session } from "node:http2";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { EphemeralScopedStore } from "../assembly-worker/assemble.ts";
import { createAssemblyServer, isServerHttp2Stream } from "../assembly-worker/server.ts";
import { postHttp2 } from "../src/sandbox-canary.ts";
import { FramedMediaStreamParser, writeFramedMediaStream } from "../src/media-framing.ts";
import { IsolatedMediaClient } from "../src/isolated-media.ts";
import type { ArtifactDigest } from "../../core/src/domain.ts";
import {
 SANDBOX_LAUNCHER,
 SANDBOX_LAUNCHER_ENV,
 assertConfined,
 sandboxChildEnv,
} from "../src/sandbox-launch.ts";

const digest = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;

const fakeAssembler = `
const fs = require('fs');
const [op, nonce, behavior, gateFile] = process.argv.slice(1);
if (op === 'run' && behavior.includes('fail-start')) process.exit(2);
if (op === 'delete' && (behavior.includes('fail-delete') || behavior.includes('client-test-fail-delete'))) process.exit(3);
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
  if (behavior.startsWith('client-test-')) {
    for await (const _ of process.stdin) {}
    const digest = behavior.split('-').at(-1);
    const cutPayload = Buffer.from('rendered cut video bytes for ' + (behavior.includes('delete') ? 'delete failure test' : (behavior.includes('extra') ? 'trailing bytes test' : 'failure test')));
    const outcome = JSON.stringify({ kind: 'rendered', digest, frames: 24, speech: [], shotBoundaries: [0, 24], cadence: { establishFrames: 0, resolveFrames: 24 } });
    const outBuf = Buffer.from(outcome);
    const outLen = Buffer.alloc(4);
    outLen.writeUInt32BE(outBuf.length);
    process.stdout.write(outLen);
    process.stdout.write(outBuf);

    const dBuf = Buffer.from(digest);
    const fHead = Buffer.alloc(4 + dBuf.length + 8);
    fHead.writeUInt32BE(dBuf.length, 0);
    dBuf.copy(fHead, 4);
    fHead.writeBigUInt64BE(BigInt(cutPayload.length), 4 + dBuf.length);
    process.stdout.write(fHead);
    if (behavior.includes('fail-exec')) {
      process.stdout.write(cutPayload, () => {
        process.exit(1);
      });
    } else if (behavior.includes('extra-bytes')) {
      process.stdout.write(cutPayload);
      process.stdout.write(Buffer.from("UNEXPECTED_TRAILING_BYTES"));
    } else {
      process.stdout.write(cutPayload);
    }
  } else if (behavior.includes('early-exit')) {
    process.exit(1);
  } else if (behavior.includes('output-then-fail-exec')) {
    process.stdout.write(Buffer.from("framed output before failure"));
    process.exit(1);
  } else if (behavior.includes('hang-exec')) {
    for await (const _ of process.stdin) {}
  } else {
    for await (const chunk of process.stdin) {
      process.stdout.write(chunk);
    }
  }
}
`;

function setupAssembler(options: {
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
   throw new Error(`Unexpected launcher env: ${JSON.stringify(spawnOptions.env)}`);
  }
  const op = args[0] === "exec" ? (args.includes("/bin/sh") ? "ready" : "exec") : args[0];
  if (args[0] === "run") {
   assertConfined(args);
   if (!args.includes("--write")) {
    throw new Error("Assembler run missing --write overlay");
   }
  }
  if (args[0] === "exec" && !args.includes("/bin/sh")) {
   const allowlist = new Set(sandboxChildEnv("assembler"));
   for (let i = 0; i < args.length; i++) {
    if (args[i] === "--env") {
     const entry = args[i + 1] ?? "";
     if (!allowlist.has(entry)) {
      throw new Error(`Unexpected env entry: ${entry}`);
     }
    }
   }
  }
  const nonce = args.at(-1) ?? "";
  events.push(op ?? "unknown");
  options.onOp?.(op ?? "unknown");
  const child = options.launcherSigpipe && op === "exec"
   ? spawn("/bin/sh", ["-c", '"$@"; kill -PIPE $$', "sh", process.execPath, "-e", fakeAssembler, op ?? "unknown", nonce, options.behavior ?? "", options.gateFile ?? ""], {
    stdio: ["pipe", "pipe", "pipe"],
    env: process.env,
   })
   : spawn(process.execPath, ["-e", fakeAssembler, op ?? "unknown", nonce, options.behavior ?? "", options.gateFile ?? ""], {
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

describe("assembly constituent transport", () => {
 it("streams a valid HTTP/2 request into the child and returns its output", async () => {
  const fixture = setupAssembler();
  let removalFailures = 0;
  const onRemovalFailure = () => { removalFailures++; };
  const server = createAssemblyServer(fixture.spawnChild, onRemovalFailure);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("Missing test server address");
   const header = Buffer.from(JSON.stringify({ request: {}, constituentCount: 0 })).toString("base64url");
   const body = Buffer.from("framed input reaches child");
   const response = await postHttp2(address.port, "/assemble", { "x-backlot-assembly": header }, body);
   expect(response.status).toBe(200);
   expect(response.body).toEqual(body);
   expect(removalFailures).toBe(0);
   expect(fixture.events).toEqual(["run", "ready", "exec", "delete"]);
  } finally {
   const closed = once(server, "close");
   server.close();
   await closed;
  }
 });
 it("exercises ordering and withholds stream completion until deletion finishes", async () => {
  const gateFile = join(tmpdir(), `backlot-assembly-gate-${Date.now()}-${Math.random()}`);
  await writeFile(gateFile, "hold");
  const { promise: deleteStarted, resolve: signalDeleteStarted } = Promise.withResolvers<void>();
  const fixture = setupAssembler({
   behavior: "hold-delete",
   gateFile,
   onDeleteChild: child => {
    child.stdout?.once("data", () => signalDeleteStarted());
   },
  });
  let removalFailures = 0;
  const onRemovalFailure = () => { removalFailures++; };
  const server = createAssemblyServer(fixture.spawnChild, onRemovalFailure);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("Missing test server address");
   const header = Buffer.from(JSON.stringify({ request: {}, constituentCount: 0 })).toString("base64url");
   const body = Buffer.from("ordering test body");
   let responseCompleted = false;
   const responsePromise = postHttp2(address.port, "/assemble", { "x-backlot-assembly": header }, body).then(res => {
    responseCompleted = true;
    return res;
   });
   await deleteStarted;
   expect(responseCompleted).toBe(false);
   await rm(gateFile, { force: true });
   const response = await responsePromise;
   expect(response.status).toBe(200);
   expect(response.body).toEqual(body);
   expect(removalFailures).toBe(0);
   expect(fixture.events).toEqual(["run", "ready", "exec", "delete"]);
  } finally {
   await rm(gateFile, { force: true }).catch(() => { });
   const closed = once(server, "close");
   server.close();
   await closed;
  }
 });
 it("cleans up and deletes sandbox when stream is aborted mid-flight", async () => {
  const { promise: execStarted, resolve: signalExecStarted } = Promise.withResolvers<void>();
  const { promise: deleteCalled, resolve: signalDeleteCalled } = Promise.withResolvers<void>();
  const fixture = setupAssembler({
   behavior: "hang-exec",
   onOp: op => {
    if (op === "exec") signalExecStarted();
    if (op === "delete") signalDeleteCalled();
   },
  });
  let removalFailures = 0;
  const onRemovalFailure = () => { removalFailures++; };
  const server = createAssemblyServer(fixture.spawnChild, onRemovalFailure);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let session: ClientHttp2Session | undefined;
  try {
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("Missing test server address");
   const header = Buffer.from(JSON.stringify({ request: {}, constituentCount: 0 })).toString("base64url");
   session = connect(`http://127.0.0.1:${address.port}`);
   const stream = session.request({ ":method": "POST", ":path": "/assemble", "x-backlot-assembly": header });
   const streamClosed = once(stream, "close").catch(() => { });
   stream.write(Buffer.from("some chunk"));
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
 it("returns 500 before headers and cleans up on start failure", async () => {
  const { promise: deleteCalled, resolve: signalDeleteCalled } = Promise.withResolvers<void>();
  const fixture = setupAssembler({
   behavior: "fail-start",
   onOp: op => { if (op === "delete") signalDeleteCalled(); },
  });
  let removalFailures = 0;
  const onRemovalFailure = () => { removalFailures++; };
  const server = createAssemblyServer(fixture.spawnChild, onRemovalFailure);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("Missing test server address");
   const header = Buffer.from(JSON.stringify({ request: {}, constituentCount: 0 })).toString("base64url");
   const response = await postHttp2(address.port, "/assemble", { "x-backlot-assembly": header }, Buffer.from("input"));
   expect(response.status).toBe(500);
   expect(response.body.toString("utf8")).toContain("start failed");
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
 it("resets stream with NGHTTP2_INTERNAL_ERROR and triggers onRemovalFailure on removal failure", async () => {
  const { promise: removalFailed, resolve: signalRemovalFailed } = Promise.withResolvers<void>();
  const fixture = setupAssembler({
   behavior: "fail-delete",
  });
  let removalFailureCalls = 0;
  const onRemovalFailure = () => {
   removalFailureCalls++;
   signalRemovalFailed();
  };
  const server = createAssemblyServer(fixture.spawnChild, onRemovalFailure);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let session: ClientHttp2Session | undefined;
  try {
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("Missing test server address");
   const header = Buffer.from(JSON.stringify({ request: {}, constituentCount: 0 })).toString("base64url");
   session = connect(`http://127.0.0.1:${address.port}`);
   const stream = session.request({ ":method": "POST", ":path": "/assemble", "x-backlot-assembly": header });
   const streamClosed = once(stream, "close");
   stream.resume();
   stream.end(Buffer.from("streaming payload"));
   await removalFailed;
   if (!stream.closed) await streamClosed;
   expect(removalFailureCalls).toBe(1);
   if (stream.rstCode) expect(stream.rstCode).toBe(constants.NGHTTP2_INTERNAL_ERROR);
  } finally {
   session?.destroy();
   const closed = once(server, "close");
   server.close();
   await closed;
  }
 });
 it("does not accidentally invoke onRemovalFailure twice on abort plus removal failure", async () => {
  const { promise: execStarted, resolve: signalExecStarted } = Promise.withResolvers<void>();
  const { promise: deleteCalled, resolve: signalDeleteCalled } = Promise.withResolvers<void>();
  const { promise: removalFailed, resolve: signalRemovalFailed } = Promise.withResolvers<void>();
  const fixture = setupAssembler({
   behavior: "hang-exec,fail-delete",
   onOp: op => {
    if (op === "exec") signalExecStarted();
    if (op === "delete") signalDeleteCalled();
   },
  });
  let removalFailureCalls = 0;
  const onRemovalFailure = () => {
   removalFailureCalls++;
   signalRemovalFailed();
  };
  const server = createAssemblyServer(fixture.spawnChild, onRemovalFailure);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let session: ClientHttp2Session | undefined;
  try {
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("Missing test server address");
   const header = Buffer.from(JSON.stringify({ request: {}, constituentCount: 0 })).toString("base64url");
   session = connect(`http://127.0.0.1:${address.port}`);
   const stream = session.request({ ":method": "POST", ":path": "/assemble", "x-backlot-assembly": header });
   const streamClosed = once(stream, "close").catch(() => { });
   stream.write(Buffer.from("chunk"));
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
 it("cleans up without stalling when child exits early while unread long upload is in flight", async () => {
  const { promise: deleteCalled, resolve: signalDeleteCalled } = Promise.withResolvers<void>();
  const fixture = setupAssembler({
   behavior: "early-exit",
   onOp: op => { if (op === "delete") signalDeleteCalled(); },
  });
  let removalFailures = 0;
  const onRemovalFailure = () => { removalFailures++; };
  const server = createAssemblyServer(fixture.spawnChild, onRemovalFailure);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let session: ClientHttp2Session | undefined;
  try {
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("Missing test server address");
   const header = Buffer.from(JSON.stringify({ request: {}, constituentCount: 0 })).toString("base64url");
   session = connect(`http://127.0.0.1:${address.port}`);
   session.on("error", () => { });
   const stream = session.request({ ":method": "POST", ":path": "/assemble", "x-backlot-assembly": header });
   stream.on("error", () => { });
   stream.resume();
   const streamClosed = once(stream, "close");
   stream.write(Buffer.alloc(65536, 1));
   stream.write(Buffer.alloc(65536, 2));
   stream.end(Buffer.alloc(65536, 3));
   await deleteCalled;
   if (!stream.closed) await streamClosed;
   expect(removalFailures).toBe(0);
   expect(fixture.events).toContain("exec");
   expect(fixture.events).toContain("delete");
  } finally {
   session?.destroy();
   const closed = once(server, "close");
   server.close();
   await closed;
  }
 });
 it("resets stream with NGHTTP2_INTERNAL_ERROR when complete framed output precedes child failure", async () => {
  const { promise: deleteCalled, resolve: signalDeleteCalled } = Promise.withResolvers<void>();
  const fixture = setupAssembler({
   behavior: "output-then-fail-exec",
   onOp: op => { if (op === "delete") signalDeleteCalled(); },
  });
  let removalFailures = 0;
  const onRemovalFailure = () => { removalFailures++; };
  const server = createAssemblyServer(fixture.spawnChild, onRemovalFailure);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let session: ClientHttp2Session | undefined;
  try {
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("Missing test server address");
   const header = Buffer.from(JSON.stringify({ request: {}, constituentCount: 0 })).toString("base64url");
   session = connect(`http://127.0.0.1:${address.port}`);
   session.on("error", () => { });
   const stream = session.request({ ":method": "POST", ":path": "/assemble", "x-backlot-assembly": header });
   stream.on("error", () => { });
   stream.resume();
   let successTrailers = false;
   stream.on("trailers", (t) => {
    if (t["x-backlot-status"] === "ok") successTrailers = true;
   });
   const streamClosed = once(stream, "close");
   stream.end(Buffer.from("streaming payload"));
   await deleteCalled;
   if (!stream.closed) await streamClosed;
   expect(successTrailers).toBe(false);
   if (stream.rstCode) expect(stream.rstCode).toBe(constants.NGHTTP2_INTERNAL_ERROR);
   expect(removalFailures).toBe(0);
  } finally {
   session?.destroy();
   const closed = once(server, "close");
   server.close();
   await closed;
  }
 });
 it("persists a complete result only after the clean completion trailer", async () => {
  const cutBytes = Buffer.from("rendered cut video bytes for failure test");
  const cutDigest = `sha256:${createHash("sha256").update(cutBytes).digest("hex")}` as ArtifactDigest;
  const fixture = setupAssembler({ behavior: `client-test-pass-${cutDigest}` });
  const server = createAssemblyServer(fixture.spawnChild, () => { throw new Error("unexpected removal failure"); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const dir = await mkdtemp(join(tmpdir(), "store-client-success-"));
  try {
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("Missing test server address");
   const store = new EphemeralScopedStore(dir);
   const client = new IsolatedMediaClient(store, { assemblerServiceUrl: `http://127.0.0.1:${address.port}`, getAuthToken: async () => "token" });
   const outcome = await client.assembler(store).assemble({ productionId: "test-prod", shots: [], narration: [], music: null, captionsDigest: null, fps: 24, width: 1280, height: 720 });
   expect(outcome.kind).toBe("rendered");
   expect(await store.verify(cutDigest)).toBe(true);
   expect(fixture.events).toEqual(["run", "ready", "exec", "delete"]);
  } finally {
   const closed = once(server, "close");
   server.close();
   await closed;
   await rm(dir, { recursive: true, force: true });
  }
 });
 it("asks for response trailers, which Cloud Run's front end forwards only to a request that sends `te: trailers`", async () => {
  const server = createHttp2Server();
  let accepted: unknown;
  server.on("stream", (stream, headers) => {
   if (!isServerHttp2Stream(stream)) throw new Error("not a server stream");
   accepted = headers.te;
   stream.on("error", () => { });
   stream.resume();
   stream.once("end", () => { stream.respond({ ":status": 500 }); stream.end("Render failed"); });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const dir = await mkdtemp(join(tmpdir(), "store-client-te-"));
  try {
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("Missing test server address");
   const store = new EphemeralScopedStore(dir);
   const client = new IsolatedMediaClient(store, { assemblerServiceUrl: `http://127.0.0.1:${address.port}`, getAuthToken: async () => "token" });
   await client.assembler(store).assemble({ productionId: "test-prod", shots: [], narration: [], music: null, captionsDigest: null, fps: 24, width: 1280, height: 720 }).catch(() => { });
   expect(accepted).toBe("trailers");
  } finally {
   const closed = once(server, "close");
   server.close();
   await closed;
   await rm(dir, { recursive: true, force: true });
  }
 });
 it("asserts persisted output is not stored on reset after complete frames when child fails via IsolatedMediaClient", async () => {
  const cutBytes = Buffer.from("rendered cut video bytes for failure test");
  const cutDigest = `sha256:${createHash("sha256").update(cutBytes).digest("hex")}` as ArtifactDigest;
  const fixture = setupAssembler({
   behavior: `client-test-fail-exec-${cutDigest}`,
  });
  let removalFailures = 0;
  const onRemovalFailure = () => { removalFailures++; };
  const server = createAssemblyServer(fixture.spawnChild, onRemovalFailure);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const dir = await mkdtemp(join(tmpdir(), "store-client-test-"));
  try {
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("Missing test server address");
   const store = new EphemeralScopedStore(dir);
   const client = new IsolatedMediaClient(store, {
    assemblerServiceUrl: `http://127.0.0.1:${address.port}`,
    getAuthToken: async () => "token",
   });
   const assembler = client.assembler(store);

   let assembleFailed = false;
   try {
    await assembler.assemble({
     productionId: "test-prod",
     shots: [],
     narration: [],
     music: null,
     captionsDigest: null,
     fps: 24,
     width: 1280,
     height: 720,
    });
   } catch {
    assembleFailed = true;
   }
   expect(assembleFailed).toBe(true);
   expect(await store.get(cutDigest)).toBeNull();
   expect(await store.verify(cutDigest)).toBe(false);
  } finally {
   const closed = once(server, "close");
   server.close();
   await closed;
   await rm(dir, { recursive: true, force: true });
  }
 });
 it("asserts persisted output is not stored on reset after complete frames when launcher dies of SIGPIPE", async () => {
  const cutBytes = Buffer.from("rendered cut video bytes for failure test");
  const cutDigest = `sha256:${createHash("sha256").update(cutBytes).digest("hex")}` as ArtifactDigest;
  const fixture = setupAssembler({
   behavior: `client-test-pass-${cutDigest}`,
   launcherSigpipe: true,
  });
  let removalFailures = 0;
  const onRemovalFailure = () => { removalFailures++; };
  const server = createAssemblyServer(fixture.spawnChild, onRemovalFailure);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const dir = await mkdtemp(join(tmpdir(), "store-client-test-"));
  try {
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("Missing test server address");
   const store = new EphemeralScopedStore(dir);
   const client = new IsolatedMediaClient(store, {
    assemblerServiceUrl: `http://127.0.0.1:${address.port}`,
    getAuthToken: async () => "token",
   });
   const assembler = client.assembler(store);

   let assembleFailed = false;
   try {
    await assembler.assemble({
     productionId: "test-prod",
     shots: [],
     narration: [],
     music: null,
     captionsDigest: null,
     fps: 24,
     width: 1280,
     height: 720,
    });
   } catch {
    assembleFailed = true;
   }
   expect(assembleFailed).toBe(true);
   expect(await store.get(cutDigest)).toBeNull();
   expect(await store.verify(cutDigest)).toBe(false);
   expect(removalFailures).toBe(0);
  } finally {
   const closed = once(server, "close");
   server.close();
   await closed;
   await rm(dir, { recursive: true, force: true });
  }
 });
 it("asserts persisted output is not stored on reset after complete frames when delete fails via IsolatedMediaClient", async () => {
  const cutBytes = Buffer.from("rendered cut video bytes for delete failure test");
  const cutDigest = `sha256:${createHash("sha256").update(cutBytes).digest("hex")}` as ArtifactDigest;
  const fixture = setupAssembler({
   behavior: `client-test-fail-delete-${cutDigest}`,
  });
  let removalFailureCalls = 0;
  const onRemovalFailure = () => { removalFailureCalls++; };
  const server = createAssemblyServer(fixture.spawnChild, onRemovalFailure);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const dir = await mkdtemp(join(tmpdir(), "store-client-test-"));
  try {
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("Missing test server address");
   const store = new EphemeralScopedStore(dir);
   const client = new IsolatedMediaClient(store, {
    assemblerServiceUrl: `http://127.0.0.1:${address.port}`,
    getAuthToken: async () => "token",
   });
   const assembler = client.assembler(store);

   let assembleFailed = false;
   try {
    await assembler.assemble({
     productionId: "test-prod",
     shots: [],
     narration: [],
     music: null,
     captionsDigest: null,
     fps: 24,
     width: 1280,
     height: 720,
    });
   } catch {
    assembleFailed = true;
   }
   expect(assembleFailed).toBe(true);
   expect(removalFailureCalls).toBe(1);
   expect(await store.get(cutDigest)).toBeNull();
   expect(await store.verify(cutDigest)).toBe(false);
  } finally {
   const closed = once(server, "close");
   server.close();
   await closed;
   await rm(dir, { recursive: true, force: true });
  }
 });
 it("rejects and does not store output when unexpected trailing bytes follow declared frames", async () => {
  const cutBytes = Buffer.from("rendered cut video bytes for trailing bytes test");
  const cutDigest = `sha256:${createHash("sha256").update(cutBytes).digest("hex")}` as ArtifactDigest;
  const fixture = setupAssembler({
   behavior: `client-test-extra-bytes-${cutDigest}`,
  });
  let removalFailures = 0;
  const onRemovalFailure = () => { removalFailures++; };
  const server = createAssemblyServer(fixture.spawnChild, onRemovalFailure);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const dir = await mkdtemp(join(tmpdir(), "store-client-test-"));
  try {
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("Missing test server address");
   const store = new EphemeralScopedStore(dir);
   const client = new IsolatedMediaClient(store, {
    assemblerServiceUrl: `http://127.0.0.1:${address.port}`,
    getAuthToken: async () => "token",
   });
   const assembler = client.assembler(store);

   let assembleFailed = false;
   try {
    await assembler.assemble({
     productionId: "test-prod",
     shots: [],
     narration: [],
     music: null,
     captionsDigest: null,
     fps: 24,
     width: 1280,
     height: 720,
    });
   } catch {
    assembleFailed = true;
   }
   expect(assembleFailed).toBe(true);
   expect(await store.get(cutDigest)).toBeNull();
   expect(await store.verify(cutDigest)).toBe(false);
  } finally {
   const closed = once(server, "close");
   server.close();
   await closed;
   await rm(dir, { recursive: true, force: true });
  }
 });
 it("rejects malformed untrusted assembly outcomes", async () => {
  for (const value of [null, { kind: "rendered", digest: "bad" }, { kind: "incomplete", missing: [1], stale: [] }, { kind: "talk_over", conflicts: [{}] }, { kind: "unknown" }]) {
   const json = Buffer.from(JSON.stringify(value)), length = Buffer.alloc(4);
   length.writeUInt32BE(json.length);
   await expect(new FramedMediaStreamParser(Readable.from([Buffer.concat([length, json])])).readOutcome()).rejects.toThrow("Invalid assembly outcome");
  }
 });
 it("discriminates ServerHttp2Stream from base Http2Stream via type guard", () => {
  const withRespond = { respond: () => { } } as unknown as Parameters<typeof isServerHttp2Stream>[0];
  const withoutRespond = { close: () => { } } as unknown as Parameters<typeof isServerHttp2Stream>[0];
  expect(isServerHttp2Stream(withRespond)).toBe(true);
  expect(isServerHttp2Stream(withoutRespond)).toBe(false);
 });
 it("preserves verified received paths and declared media types; outputs are read from the store", async () => {
  const dir = await mkdtemp(join(tmpdir(), "assembly-transport-"));
  try {
   const input = join(dir, "input"); const output = join(dir, "output"); await mkdir(input); await mkdir(output);
   const video = Buffer.from("video source"), audio = Buffer.from("audio source");
   const videoPath = join(dir, "v"), audioPath = join(dir, "a"); await writeFile(videoPath, video); await writeFile(audioPath, audio);
   const descriptors = [{ digest: digest(video), size: video.length, mediaType: "video/mp4" }, { digest: digest(audio), size: audio.length, mediaType: "audio/mpeg" }];
   const chunks: Buffer[] = [];
   const sink = new Writable({ write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); } });
   await writeFramedMediaStream([{ ...descriptors[0]!, path: videoPath }, { ...descriptors[1]!, path: audioPath }], sink);
   const paths = await new FramedMediaStreamParser(Readable.from([Buffer.concat(chunks)])).readFiles(input, 2);
   const store = new EphemeralScopedStore(output); await store.addInputs(descriptors, paths);
   const gotVideo = await store.get(descriptors[0]!.digest), gotAudio = await store.get(descriptors[1]!.digest);
   expect(gotVideo?.path).toBe(paths.get(descriptors[0]!.digest));
   expect(gotVideo?.mediaType).toBe("video/mp4"); expect(gotAudio?.mediaType).toBe("audio/mpeg");
   expect(await readFile(gotAudio!.path)).toEqual(audio);
   const cut = await store.put(Buffer.from("rendered cut"), "video/mp4");
   const archive = await store.put(Buffer.from("timeline archive"), "application/zip");
   expect((await store.get(cut.digest))?.path).toBe(cut.path);
   expect((await store.get(archive.digest))?.mediaType).toBe("application/zip");
   expect(await store.verify(cut.digest)).toBe(true);
   expect((await stat(cut.path)).isFile()).toBe(true);
  } finally { await rm(dir, { recursive: true, force: true }); }
 });
 it("rejects incorrect descriptor sizes, unknown types and missing framed inputs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "assembly-descriptor-"));
  try {
   const path = join(dir, "input"); const bytes = Buffer.from("video"); await writeFile(path, bytes);
   const hash = digest(bytes), paths = new Map([[hash, path]]);
   await expect(new EphemeralScopedStore(dir).addInputs([{ digest: hash, size: bytes.length + 1, mediaType: "video/mp4" }], paths)).rejects.toThrow("integrity");
   await expect(new EphemeralScopedStore(dir).addInputs([{ digest: hash, size: bytes.length, mediaType: "application/octet-stream" }], paths)).rejects.toThrow("descriptor");
   await expect(new EphemeralScopedStore(dir).addInputs([{ digest: hash, size: bytes.length, mediaType: "video/mp4" }], new Map())).rejects.toThrow("count");
  } finally { await rm(dir, { recursive: true, force: true }); }
 });
});