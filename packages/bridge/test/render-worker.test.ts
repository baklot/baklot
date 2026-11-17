import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { connect, constants, createServer, type ClientHttp2Session, type ClientHttp2Stream } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { deflateSync } from "node:zlib";
import type { ArtifactDigest } from "../../core/src/domain.ts";
import type { ArtifactStore, StoredArtifact } from "../../core/src/ports.ts";
import type { StudioRenderJob } from "../../core/src/studio/render-job.ts";
import { loadStudioToolRegistry } from "../../pipeline/src/hosted/studio/tools.ts";
import { executeRenderJob, isMeasuredNormalizeRefusal, readMeasuredNormalizeRefusal, RenderRefusal, RenderTimeout } from "../render-worker/execute.ts";
import { createRenderServer, isRenderHttp2Stream } from "../render-worker/server.ts";
import { writeRenderOutcome } from "../render-worker/framing.ts";
import { SANDBOX_LAUNCHER, assertConfined } from "../src/sandbox-launch.ts";
import { RenderWorkerClient } from "../src/render-client.ts";
import { buildToolCommand, runToolCommand } from "../src/tool-command.ts";

const digest = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;
function png(): Buffer {
  const chunk = (type: string, body: Buffer) => {
    const data = Buffer.concat([Buffer.from(type), body]);
    let crc = 0xffffffff;
    for (const byte of data) { crc ^= byte; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (-(crc & 1) & 0xedb88320); }
    const size = Buffer.alloc(4), checksum = Buffer.alloc(4);
    size.writeUInt32BE(body.length); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([size, data, checksum]);
  };
  const head = Buffer.alloc(13); head.writeUInt32BE(8); head.writeUInt32BE(8, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(Buffer.alloc(8 * (8 * 3 + 1)))), chunk("IEND", Buffer.alloc(0))]);
}
function frame(bytes: Buffer, declared = digest(bytes), size = bytes.length): Buffer {
  const d = Buffer.from(declared), header = Buffer.alloc(4 + d.length + 8);
  header.writeUInt32BE(d.length); d.copy(header, 4); header.writeBigUInt64BE(BigInt(size), 4 + d.length);
  return Buffer.concat([header, bytes]);
}
function job(bytes: Buffer, overrides: Partial<StudioRenderJob> = {}): StudioRenderJob {
  return { schemaVersion: 1, jobId: "job_render", command: "ffmpeg/image-to-video", params: { input: "source.png", output: "result.mp4", fps: 24, frames: 1, filter: "scale=16:16:force_original_aspect_ratio=decrease,pad=16:16:(ow-iw)/2:(oh-ih)/2" }, inputs: [{ name: "source.png", digest: digest(bytes), bytes: bytes.length, mediaType: "image/png" }], deadlineMs: 20_000, ...overrides };
}
class Store implements ArtifactStore {
  private readonly items = new Map<string, StoredArtifact>();
  constructor(private readonly directory: string) { }
  async put(source: Uint8Array | string, mediaType: string): Promise<StoredArtifact> {
    const bytes = typeof source === "string" ? await readFile(source) : Buffer.from(source);
    const hash = digest(bytes), path = join(this.directory, hash.slice(7));
    await writeFile(path, bytes);
    const item = { digest: hash, path, bytes: bytes.length, mediaType };
    this.items.set(hash, item);
    return item;
  }
  async get(hash: ArtifactDigest): Promise<StoredArtifact | null> { return this.items.get(hash) ?? null; }
  async verify(hash: ArtifactDigest): Promise<boolean> { const item = this.items.get(hash); return !!item && digest(await readFile(item.path)) === hash; }
}

const shim = `const [op, nonce] = process.argv.slice(1); if (op === 'ready') process.stdout.write(nonce); if (op === 'stall') { for await (const _ of process.stdin) {} await new Promise(() => {}); }`;
function launcher(stall = false) {
  const events: string[] = [];
  const child = ((command: string, args: readonly string[]) => {
    if (command !== SANDBOX_LAUNCHER) throw new Error("unexpected launcher");
    const op = args[0] === "exec" ? (args.includes("/bin/sh") ? "ready" : "exec") : args[0]!;
    events.push(op);
    if (op === "run") assertConfined(args);
    if (op === "exec" && !stall) return spawn(process.execPath, ["run", join(import.meta.dir, "../render-worker/worker.ts"), args.at(-1)!], { stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir(), TMPDIR: tmpdir() } });
    const control = spawn(process.execPath, ["-e", shim, op === "exec" ? "stall" : op, args.at(-1)!], { stdio: ["pipe", "pipe", "pipe"] });
    if (op === "delete") control.once("close", () => events.push("delete-complete"));
    return control;
  }) as typeof spawn;
  return { child, events };
}
async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); if (!address || typeof address === "string") throw new Error("missing address");
  return address.port;
}
async function close(server: ReturnType<typeof createServer>): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.close(error => error ? reject(error) : resolve());
  await promise;
}

async function rawPost(port: number, request: StudioRenderJob, body: Buffer): Promise<number> {
  const session = connect(`http://127.0.0.1:${port}`);
  const stream = session.request({ ":method": "POST", ":path": "/render", "x-backlot-render": Buffer.from(JSON.stringify(request)).toString("base64url") });
  const response = Promise.withResolvers<number>();
  const ended = once(stream, "end");
  stream.once("response", headers => response.resolve(Number(headers[":status"])));
  stream.on("error", response.reject);
  stream.resume();
  stream.end(body);
  try { const status = await response.promise; await ended; return status; }
  finally { session.close(); }
}

async function bounded<T>(operation: Promise<T>): Promise<T> {
  const guard = Promise.withResolvers<never>();
  // A real watchdog bounds the regression where the operation never settles.
  const timer = setTimeout(() => guard.reject(new Error("render test timed out")), 5_000);
  try { return await Promise.race([operation, guard.promise]); }
  finally { clearTimeout(timer); }
}

const registry = loadStudioToolRegistry();
describe("render worker boundary", () => {
  it("recognizes only a rejected normalize report bound to every job digest", () => {
    const manifest = { inputDigests: { "model.glb": `sha256:${"1".repeat(64)}` }, productRecordDigest: `sha256:${"2".repeat(64)}`, scriptDigests: { "blender/build_scene.py": `sha256:${"3".repeat(64)}` } };
    const report = { kind: "normalize-model", outputDigest: null, measurement: { status: "rejected" }, ...manifest };
    expect(isMeasuredNormalizeRefusal(report, manifest)).toBe(true);
    expect(isMeasuredNormalizeRefusal({ ...report, measurement: { status: "verified" } }, manifest)).toBe(false);
    expect(isMeasuredNormalizeRefusal({ ...report, outputDigest: `sha256:${"4".repeat(64)}` }, manifest)).toBe(false);
    expect(isMeasuredNormalizeRefusal({ ...report, inputDigests: {} }, manifest)).toBe(false);
    expect(isMeasuredNormalizeRefusal({ ...report, productRecordDigest: `sha256:${"5".repeat(64)}` }, manifest)).toBe(false);
    expect(isMeasuredNormalizeRefusal({ ...report, scriptDigests: {} }, manifest)).toBe(false);
    expect(isMeasuredNormalizeRefusal({ ...report, kind: "turntable" }, manifest)).toBe(false);
    expect(isMeasuredNormalizeRefusal(null, manifest)).toBe(false);
  });
  it("returns only the bound rejected report and refuses a missing report or a produced model", async () => {
    const directory = await mkdtemp(join(tmpdir(), "render-report-"));
    const output = join(directory, "normalized.glb"), reportPath = join(directory, "report.json");
    const manifest = { inputDigests: { "model.glb": `sha256:${"1".repeat(64)}` }, productRecordDigest: `sha256:${"2".repeat(64)}`, scriptDigests: { "blender/build_scene.py": `sha256:${"3".repeat(64)}` } };
    const report = { kind: "normalize-model", outputDigest: null, measurement: { status: "rejected" }, ...manifest };
    try {
      await expect(readMeasuredNormalizeRefusal(output, reportPath, directory, manifest)).rejects.toThrow();
      const bytes = Buffer.from(JSON.stringify(report));
      await writeFile(reportPath, bytes);
      const accepted = await readMeasuredNormalizeRefusal(output, reportPath, directory, manifest);
      expect(accepted.text).toBe(bytes.toString("utf8"));
      expect(accepted.digest).toBe(digest(bytes));
      await writeFile(output, "unexpected model");
      await expect(readMeasuredNormalizeRefusal(output, reportPath, directory, manifest)).rejects.toThrow("tool failed");
      await rm(output);
      await writeFile(reportPath, JSON.stringify({ ...report, measurement: { status: "verified" } }));
      await expect(readMeasuredNormalizeRefusal(output, reportPath, directory, manifest)).rejects.toThrow("tool failed");
      await writeFile(reportPath, JSON.stringify({ ...report, outputDigest: `sha256:${"4".repeat(64)}` }));
      await expect(readMeasuredNormalizeRefusal(output, reportPath, directory, manifest)).rejects.toThrow("tool failed");
      await writeFile(reportPath, Buffer.alloc(256 * 1024 + 1, 0x20));
      await expect(readMeasuredNormalizeRefusal(output, reportPath, directory, manifest)).rejects.toThrow("invalid Blender report");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  it("transports and stores a measured refusal, and rejects tampered report bytes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "render-report-client-"));
    const server = createServer();
    const model = Buffer.from("test model"), modelDigest = digest(model);
    const product = {
      schemaVersion: 1, scope: "production", id: "lamp", name: "Lamp",
      size: { widthMm: 120, depthMm: 160, heightMm: 400, tolerancePercent: 5, source: "Measured" },
      model: { digest: modelDigest, format: "glb", origin: "client_file", measured: { widthMm: 120, depthMm: 160, heightMm: 400 } },
      photos: [], finishes: [], mustShow: [], neverShow: []
    };
    const command = registry.commandsById["blender/normalize-model"]!;
    const pin = /^\^(sha256:[a-f0-9]{64})\$$/.exec(command.params.code!.pattern!);
    if (!pin) throw new Error("missing normalize pin");
    const request: StudioRenderJob = {
      schemaVersion: 1, jobId: "report_test", command: "blender/normalize-model", deadlineMs: 30000,
      params: { model: "model.glb", record: Buffer.from(JSON.stringify(product)).toString("base64url"), assembly: "none", code: pin[1]!, output: "normalized.glb", report: "report.json" },
      inputs: [{ name: "model.glb", digest: modelDigest, bytes: model.length, mediaType: "model/gltf-binary" }]
    };
    const bytes = Buffer.from(JSON.stringify({ kind: "normalize-model", measurement: { status: "rejected" }, outputDigest: null }));
    let tampered = false;
    server.on("stream", (stream, headers) => {
      if (!isRenderHttp2Stream(stream)) throw new Error("not a server stream");
      stream.on("error", () => { });
      const header = String(headers["x-backlot-render"]);
      stream.resume();
      stream.once("end", () => {
        stream.respond({ ":status": 200, "content-type": "application/octet-stream", "x-backlot-render-request-digest": `sha256:${createHash("sha256").update(header).digest("hex")}` }, { waitForTrailers: true });
        const argv = command.argv.map((part) => { if (typeof part !== "string") throw new Error("unexpected dynamic Blender argv"); return part; });
        writeRenderOutcome({
          schemaVersion: 1, jobId: request.jobId, status: "refused", reason: "measured_out_of_tolerance",
          outputs: [{ name: "report.json", digest: digest(bytes), bytes: bytes.length, mediaType: "application/json" }],
          values: { reportJson: tampered ? `${bytes.toString("utf8")} ` : bytes.toString("utf8") },
          tool: { id: "blender", version: registry.byId.blender!.version }, argv, wallMs: 1
        }, stream);
        stream.write(frame(bytes));
        stream.once("wantTrailers", () => stream.sendTrailers({ "x-backlot-status": "ok" }));
        stream.end();
      });
    });
    try {
      const port = await listen(server), store = new Store(directory);
      await store.put(model, "model/gltf-binary");
      const client = new RenderWorkerClient(store, { serviceUrl: `http://127.0.0.1:${port}`, getAuthToken: async () => "loopback" });
      const outcome = await client.render(request);
      expect(outcome.status).toBe("refused");
      expect(outcome.outputs.map((item) => item.name)).toEqual(["report.json"]);
      const stored = await store.get(digest(bytes));
      expect(stored).not.toBeNull();
      expect(await readFile(stored!.path)).toEqual(bytes);
      tampered = true;
      await expect(client.render(request)).rejects.toThrow("report does not match");
    } finally { await close(server); await rm(directory, { recursive: true, force: true }); }
  });
  it("uses closed, declared version commands for the image check", async () => {
    const directory = await mkdtemp(join(tmpdir(), "render-version-test-"));
    const workspace = { directory, resolveInput: async () => null };
    const commands = [
      ["ffmpeg", ["ffmpeg", "-version"]],
      ["ffprobe", ["ffprobe", "-version"]],
      ["blender", ["blender", "--background", "--factory-startup", "--disable-autoexec", "-noaudio", "--version"]],
      ["imagemagick", ["magick", "-version"]],
      ["potrace", ["potrace", "--version"]],
    ] as const;
    try {
      for (const [tool, argv] of commands) {
        expect((await buildToolCommand(registry, tool, "version", {}, workspace)).argv).toEqual(argv);
        await expect(buildToolCommand(registry, tool, "version", { option: "--help" }, workspace)).rejects.toThrow("undeclared");
      }
      for (const tool of ["ffmpeg", "ffprobe"]) expect((await runToolCommand(registry, tool, "version", {}, workspace)).exitCode).toBe(0);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("executes a verified framed job in its private directory", async () => {
    const image = png(); let starts = 0;
    const result = await executeRenderJob(job(image), Readable.from([frame(image)]), registry, () => { starts++; });
    try { expect(starts).toBe(1); expect(result.outcome.outputs[0]?.name).toBe("result.mp4"); }
    finally { await result.dispose(); }
  });

  it("runs a declared command through the loopback service and returns its verified output", async () => {
    const directory = await mkdtemp(join(tmpdir(), "render-test-"));
    const shim = launcher();
    const server = createRenderServer({ spawnChild: shim.child, onRemovalFailure: () => { throw new Error("sandbox removal failed"); } });
    try {
      const port = await listen(server), store = new Store(directory), image = png();
      await store.put(image, "image/png");
      const client = new RenderWorkerClient(store, { serviceUrl: `http://127.0.0.1:${port}`, getAuthToken: async () => "loopback" });
      const result = await client.render(job(image));
      expect(result.status).toBe("ok");
      expect(result.tool.id).toBe("ffmpeg");
      expect(result.outputs).toHaveLength(1);
      const output = result.outputs[0]!;
      expect(output.name).toBe("result.mp4");
      expect(await store.verify(output.digest as ArtifactDigest)).toBe(true);
      expect((await readFile((await store.get(output.digest as ArtifactDigest))!.path)).subarray(4, 8).toString()).toBe("ftyp");
      expect(shim.events).toEqual(["run", "ready", "exec", "delete", "delete-complete"]);
    } finally { await close(server); await rm(directory, { recursive: true, force: true }); }
  }, 45_000);

  it("refuses scene files, bad GLBs, changed digests and unbound names before a tool starts", async () => {
    const input = Buffer.from("not a glb!  ");
    const glbJob = job(input, { command: "ffprobe/streams", params: { input: "model.glb" }, inputs: [{ name: "model.glb", digest: digest(input), bytes: input.length, mediaType: "model/gltf-binary" }] });
    const image = png(); let starts = 0;
    const started = () => { starts++; };
    const badDigest = job(image, { inputs: [{ name: "source.png", digest: digest(Buffer.alloc(image.length)), bytes: image.length, mediaType: "image/png" }] });
    const wrongName = job(image, { inputs: [{ name: "different.png", digest: digest(image), bytes: image.length, mediaType: "image/png" }] });
    const blend = job(image, { command: "ffprobe/streams", params: { input: "scene.blend" }, inputs: [{ name: "scene.blend", digest: digest(image), bytes: image.length, mediaType: "image/png" }] });
    for (const [candidate, body] of [[glbJob, frame(input)], [badDigest, frame(image, badDigest.inputs[0]!.digest as ArtifactDigest)], [wrongName, frame(image)], [blend, frame(image)], [job(image), Buffer.concat([frame(image), Buffer.from("extra")])]] as const) {
      await expect(executeRenderJob(candidate, Readable.from([body]), registry, started)).rejects.toBeInstanceOf(RenderRefusal);
    }
    expect(starts).toBe(0);
  });

  it("returns 400 on loopback for every unsafe input", async () => {
    const shim = launcher(), server = createRenderServer({ spawnChild: shim.child, onRemovalFailure: () => { throw new Error("sandbox removal failed"); } });
    try {
      const port = await listen(server), image = png(), invalidGlb = Buffer.from("not a glb!  ");
      const badGlb = job(invalidGlb, { command: "ffprobe/streams", params: { input: "model.glb" }, inputs: [{ name: "model.glb", digest: digest(invalidGlb), bytes: invalidGlb.length, mediaType: "model/gltf-binary" }] });
      const badDigest = job(image, { inputs: [{ name: "source.png", digest: digest(Buffer.alloc(image.length)), bytes: image.length, mediaType: "image/png" }] });
      const wrongName = job(image, { inputs: [{ name: "other.png", digest: digest(image), bytes: image.length, mediaType: "image/png" }] });
      const blend = job(image, { command: "ffprobe/streams", params: { input: "scene.blend" }, inputs: [{ name: "scene.blend", digest: digest(image), bytes: image.length, mediaType: "image/png" }] });
      for (const [candidate, body] of [[badGlb, frame(invalidGlb)], [badDigest, frame(image, badDigest.inputs[0]!.digest as ArtifactDigest)], [wrongName, frame(image)], [blend, frame(image)], [job(image), Buffer.concat([frame(image), Buffer.from("extra")])]] as const) expect(await rawPost(port, candidate, body)).toBe(400);
    } finally { await close(server); }
  }, 45_000);

  it("kills a long command at its deadline", async () => {
    const image = png(); let starts = 0;
    const candidate = job(image, { params: { ...job(image).params, frames: 1_000_000 }, deadlineMs: 1000 });
    await expect(executeRenderJob(candidate, Readable.from([frame(image)]), registry, () => { starts++; })).rejects.toBeInstanceOf(RenderTimeout);
    expect(starts).toBe(1);
  }, 20_000);

  it("answers 504 and deletes the sandbox when the deadline expires", async () => {
    const directory = await mkdtemp(join(tmpdir(), "render-deadline-"));
    const shim = launcher(true), server = createRenderServer({ spawnChild: shim.child, onRemovalFailure: () => { throw new Error("sandbox removal failed"); } });
    try {
      const port = await listen(server), store = new Store(directory), image = png(); await store.put(image, "image/png");
      const client = new RenderWorkerClient(store, { serviceUrl: `http://127.0.0.1:${port}`, getAuthToken: async () => "loopback" });
      await expect(client.render(job(image, { deadlineMs: 300 }))).rejects.toThrow("504");
      expect(shim.events).toContain("delete-complete");
    } finally { await close(server); await rm(directory, { recursive: true, force: true }); }
  }, 20_000);

  it("rejects a clean HTTP2 reset after upload before response headers and releases its resources", async () => {
    const directory = await mkdtemp(join(tmpdir(), "render-closed-"));
    const scratch = join(directory, "scratch");
    await mkdir(scratch);
    const previousTmp = process.env.TMPDIR;
    process.env.TMPDIR = scratch;
    const uploadReceived = Promise.withResolvers<void>();
    const observed: { session?: ClientHttp2Session } = {};
    let cancelled = 0;
    const server = createServer();
    server.on("stream", stream => {
      if (!isRenderHttp2Stream(stream)) throw new Error("not a server stream");
      stream.on("error", () => {});
      stream.once("end", () => { uploadReceived.resolve(); stream.close(constants.NGHTTP2_NO_ERROR); });
      stream.resume();
    });
    try {
      const port = await listen(server), store = new Store(directory), image = png();
      await store.put(image, "image/png");
      const client = new RenderWorkerClient(store, {
        serviceUrl: `http://127.0.0.1:${port}`,
        getAuthToken: async () => "loopback",
        dialSession: origin => { const session = connect(origin); observed.session = session; return session; },
        scheduleTimeout: () => () => { cancelled++; },
      });
      const operation = client.render(job(image));
      operation.catch(() => {});
      await bounded(uploadReceived.promise);
      await expect(bounded(operation)).rejects.toThrow(/render response closed/);
      expect(cancelled).toBe(1);
      expect(observed.session?.closed || observed.session?.destroyed).toBe(true);
      expect(await readdir(scratch)).toEqual([]);
    } finally {
      observed.session?.destroy();
      if (previousTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previousTmp;
      await close(server);
      await rm(directory, { recursive: true, force: true });
    }
  }, 15_000);

  it("settles timed-out headers, response bodies and uploads and releases their resources", async () => {
    for (const phase of ["headers", "body", "upload"] as const) {
      const directory = await mkdtemp(join(tmpdir(), `render-timeout-${phase}-`));
      const scratch = join(directory, "scratch");
      await mkdir(scratch);
      const previousTmp = process.env.TMPDIR;
      process.env.TMPDIR = scratch;
      const opened = Promise.withResolvers<void>();
      const uploadReceived = Promise.withResolvers<void>();
      const responseSeen = Promise.withResolvers<void>();
      const responseBodySeen = Promise.withResolvers<void>();
      const serverClosed = Promise.withResolvers<void>();
      const scheduled = Promise.withResolvers<void>();
      const observed: { session?: ClientHttp2Session; stream?: ClientHttp2Stream; timeout?: () => void } = {};
      let cancelled = 0;
      const server = createServer();
      server.on("stream", (stream, headers) => {
        if (!isRenderHttp2Stream(stream)) throw new Error("not a server stream");
        stream.on("error", () => {});
        stream.once("close", () => serverClosed.resolve());
        opened.resolve();
        if (phase === "upload") { stream.pause(); return; }
        stream.once("end", () => {
          uploadReceived.resolve();
          if (phase === "body") {
            const header = String(headers["x-backlot-render"]);
            stream.respond({ ":status": 200, "content-type": "application/octet-stream", "x-backlot-render-request-digest": `sha256:${createHash("sha256").update(header).digest("hex")}` });
            const partial = Buffer.alloc(5);
            partial.writeUInt32BE(100);
            partial[4] = 123;
            stream.write(partial);
          }
        });
        stream.resume();
      });
      try {
        const port = await listen(server), store = new Store(directory);
        const image = phase === "upload" ? Buffer.alloc(8 * 1024 * 1024) : png();
        await store.put(image, "image/png");
        const input = job(image);
        const client = new RenderWorkerClient(store, {
          serviceUrl: `http://127.0.0.1:${port}`,
          getAuthToken: async () => "loopback",
          dialSession: origin => {
            const session = connect(origin);
            const request = session.request.bind(session);
            session.request = (headers, options) => {
              const stream = request(headers, options);
              observed.stream = stream;
              stream.once("response", () => responseSeen.resolve());
              if (phase === "body") stream.once("readable", () => responseBodySeen.resolve());
              return stream;
            };
            observed.session = session;
            return session;
          },
          scheduleTimeout: (callback, timeoutMs) => {
            expect(timeoutMs).toBe(input.deadlineMs + 30_000);
            observed.timeout = callback;
            scheduled.resolve();
            return () => { cancelled++; };
          },
        });
        const operation = client.render(input);
        operation.catch(() => {});
        await bounded(scheduled.promise);
        await bounded(opened.promise);
        if (phase !== "upload") await bounded(uploadReceived.promise);
        if (phase === "body") { await bounded(responseSeen.promise); await bounded(responseBodySeen.promise); }
        if (phase === "upload") expect(observed.stream?.writableFinished).toBe(false);
        expect((await readdir(scratch)).filter(name => name.startsWith("backlot-render-client-"))).toHaveLength(1);
        observed.timeout!();
        await expect(bounded(operation)).rejects.toThrow("render worker request timed out");
        await bounded(serverClosed.promise);
        expect(observed.stream?.destroyed).toBe(true);
        expect(observed.session?.closed || observed.session?.destroyed).toBe(true);
        expect(cancelled).toBe(1);
        expect(await readdir(scratch)).toEqual([]);
      } finally {
        observed.session?.destroy();
        if (previousTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previousTmp;
        await close(server);
        await rm(directory, { recursive: true, force: true });
      }
    }
  }, 30_000);

  it("refuses an output whose frame bytes differ from its claimed digest", async () => {
    const directory = await mkdtemp(join(tmpdir(), "render-response-"));
    const server = createServer();
    server.on("stream", (stream, headers) => {
      if (!isRenderHttp2Stream(stream)) throw new Error("not a server stream");
      const header = String(headers["x-backlot-render"]), request = JSON.parse(Buffer.from(header, "base64url").toString()) as StudioRenderJob;
      stream.resume();
      stream.once("end", () => {
        stream.respond({ ":status": 200, "content-type": "application/octet-stream", "x-backlot-render-request-digest": `sha256:${createHash("sha256").update(header).digest("hex")}` }, { waitForTrailers: true });
        const expected = Buffer.from("expected");
        const command = registry.commandsById[request.command]!;
        const argv = command.argv.map(part => {
          if (typeof part === "string") return part;
          const kind = command.params[part.param]!.kind;
          const value = String(request.params[part.param]);
          return kind === "input" || kind === "output" ? join(tmpdir(), value) : value;
        });
        writeRenderOutcome({ schemaVersion: 1, jobId: request.jobId, status: "ok", reason: null, outputs: [{ name: "result.mp4", digest: digest(expected), bytes: expected.length, mediaType: "video/mp4" }], values: {}, tool: { id: "ffmpeg", version: registry.byId.ffmpeg!.version }, argv, wallMs: 1 }, stream);
        stream.write(frame(Buffer.from("tampered"), digest(expected)));
        stream.once("wantTrailers", () => stream.sendTrailers({ "x-backlot-status": "ok" }));
        stream.end();
      });
    });
    try {
      const port = await listen(server), store = new Store(directory), image = png(); await store.put(image, "image/png");
      const client = new RenderWorkerClient(store, { serviceUrl: `http://127.0.0.1:${port}`, getAuthToken: async () => "loopback" });
      await expect(client.render(job(image))).rejects.toThrow("digest mismatch");
    } finally { await close(server); await rm(directory, { recursive: true, force: true }); }
  });
});
