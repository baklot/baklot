import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { connect, constants, createServer, type ClientHttp2Session, type ClientHttp2Stream } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { deflateSync } from "node:zlib";
import type { ArtifactDigest } from "../../core/src/domain.ts";
import type { ArtifactStore, StoredArtifact } from "../../core/src/ports.ts";
import type { StudioRenderJob } from "../../core/src/studio/render-job.ts";
import { loadStudioToolRegistry, studioToolArgvTemplate } from "../../pipeline/src/hosted/studio/tools.ts";
import { studioAudioSegmentGraph, studioPictureSegmentGraph } from "../../pipeline/src/hosted/studio/l-prod-graphs.ts";
import { executeRenderJob, isMeasuredNormalizeRefusal, readMeasuredNormalizeRefusal, RenderRefusal, RenderTimeout, validateRenderRequest } from "../render-worker/execute.ts";
import { createRenderServer, isRenderHttp2Stream } from "../render-worker/server.ts";
import { writeRenderOutcome } from "../render-worker/framing.ts";
import { SANDBOX_LAUNCHER, assertConfined } from "../src/sandbox-launch.ts";
import { RenderWorkerClient } from "../src/render-client.ts";
import { postHttp2, runRenderCanary } from "../render-worker/render-canary.ts";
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
    const directory = await realpath(await mkdtemp(join(tmpdir(), "render-report-")));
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
  it("matches the pinned mark coder and the requested shared-media profile in loopback receipts", async () => {
    const directory = await mkdtemp(join(tmpdir(), "render-coder-client-"));
    const server = createServer();
    const mark = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h10v10z"/></svg>');
    const image = png();
    const markJob = job(mark, {
      jobId: "mark_receipt", command: "imagemagick/shared-mark-raster", params: { input: "mark.svg", output: "mark.png" },
      inputs: [{ name: "mark.svg", digest: digest(mark), bytes: mark.length, mediaType: "image/svg+xml" }],
    });
    const dimensionJob = job(image, {
      jobId: "dimensions_receipt", command: "ffprobe/shared-picture-dimensions", params: { input: "source.png" },
      inputs: [{ name: "source.png", digest: digest(image), bytes: image.length, mediaType: "image/png" }],
    });
    let current = markJob;
    let argv = ["magick", "rsvg:/abs/mark.svg", "/abs/mark.png"];
    server.on("stream", (stream, headers) => {
      if (!isRenderHttp2Stream(stream)) throw new Error("not a server stream");
      stream.on("error", () => { });
      const header = String(headers["x-backlot-render"]);
      stream.resume();
      stream.once("end", () => {
        stream.respond({ ":status": 200, "content-type": "application/octet-stream", "x-backlot-render-request-digest": `sha256:${createHash("sha256").update(header).digest("hex")}` }, { waitForTrailers: true });
        const isMark = current.command === "imagemagick/shared-mark-raster";
        const tool = isMark ? "imagemagick" : "ffprobe";
        writeRenderOutcome({
          schemaVersion: 1, jobId: current.jobId, status: "ok", reason: null,
          outputs: isMark ? [{ name: "mark.png", digest: digest(image), bytes: image.length, mediaType: "image/png" }] : [],
          values: {}, tool: { id: tool, version: registry.byId[tool]!.version }, argv, wallMs: 1,
        }, stream);
        if (isMark) stream.write(frame(image));
        stream.once("wantTrailers", () => stream.sendTrailers({ "x-backlot-status": "ok" }));
        stream.end();
      });
    });
    try {
      const port = await listen(server), store = new Store(directory);
      await store.put(mark, "image/svg+xml"); await store.put(image, "image/png");
      const client = new RenderWorkerClient(store, { serviceUrl: `http://127.0.0.1:${port}`, getAuthToken: async () => "loopback" });
      expect((await client.render(markJob)).argv).toEqual(argv);
      for (const input of ["/abs/mark.svg", "svg:/abs/mark.svg", "msvg:/abs/mark.svg", "rsvg:mark.svg"]) {
        argv = ["magick", input, "/abs/mark.png"];
        await expect(client.render(markJob)).rejects.toThrow("render command does not match the request");
      }
      current = dimensionJob;
      const base = ["ffprobe", "-v", "error", "-protocol_whitelist", "file,pipe", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=s=x:p=0"];
      argv = [...base, "-format_whitelist", "png_pipe", "-codec_whitelist", "png", "-f", "png_pipe", "/abs/source.png"];
      expect((await client.render(dimensionJob)).argv).toEqual(argv);
      argv = [...base, "-format_whitelist", "jpeg_pipe", "-codec_whitelist", "mjpeg", "-f", "jpeg_pipe", "/abs/source.png"];
      await expect(client.render(dimensionJob)).rejects.toThrow("render command does not match the request");
      argv = [...base, "-format_whitelist", "png_pipe", "-codec_whitelist", "png", "-f", "png_pipe", "-report", "/abs/source.png"];
      await expect(client.render(dimensionJob)).rejects.toThrow("render command does not match the request");
    } finally { await close(server); await rm(directory, { recursive: true, force: true }); }
  });
  const dimensions = (image: Buffer) => job(image, { jobId: "dimensions_trailer", command: "ffprobe/shared-picture-dimensions", params: { input: "source.png" }, inputs: [{ name: "source.png", digest: digest(image), bytes: image.length, mediaType: "image/png" }] });
  const dimensionArgv = ["ffprobe", "-v", "error", "-protocol_whitelist", "file,pipe", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=s=x:p=0", "-format_whitelist", "png_pipe", "-codec_whitelist", "png", "-f", "png_pipe", "/abs/source.png"];
  it("receives the clean trailer from a front end that forwards it only to a request that sent `te: trailers`", async () => {
    // Cloud Run's front end drops a response trailer unless the request says it accepts them, as a gRPC client always does.
    const directory = await mkdtemp(join(tmpdir(), "render-trailer-client-"));
    const server = createServer();
    const image = png();
    server.on("stream", (stream, headers) => {
      if (!isRenderHttp2Stream(stream)) throw new Error("not a server stream");
      stream.on("error", () => { });
      const header = String(headers["x-backlot-render"]);
      const forwarded = headers.te === "trailers";
      stream.resume();
      stream.once("end", () => {
        stream.respond({ ":status": 200, "content-type": "application/octet-stream", "x-backlot-render-request-digest": `sha256:${createHash("sha256").update(header).digest("hex")}` }, { waitForTrailers: true });
        writeRenderOutcome({ schemaVersion: 1, jobId: "dimensions_trailer", status: "ok", reason: null, outputs: [], values: {}, tool: { id: "ffprobe", version: registry.byId.ffprobe!.version }, argv: dimensionArgv, wallMs: 1 }, stream);
        stream.once("wantTrailers", () => stream.sendTrailers(forwarded ? { "x-backlot-status": "ok" } : {}));
        stream.end();
      });
    });
    try {
      const port = await listen(server), store = new Store(directory);
      await store.put(image, "image/png");
      const client = new RenderWorkerClient(store, { serviceUrl: `http://127.0.0.1:${port}`, getAuthToken: async () => "loopback" });
      expect((await client.render(dimensions(image))).status).toBe("ok");
    } finally { await close(server); await rm(directory, { recursive: true, force: true }); }
  });
  it("sends the render worker the same request from the client and from the canary", async () => {
    const directory = await mkdtemp(join(tmpdir(), "render-parity-client-"));
    const server = createServer();
    const image = png();
    const seen: Record<string, unknown>[] = [];
    server.on("stream", (stream, headers) => {
      if (!isRenderHttp2Stream(stream)) throw new Error("not a server stream");
      stream.on("error", () => { });
      seen.push({ ...headers });
      stream.resume();
      stream.once("end", () => { stream.respond({ ":status": 500 }); stream.end("Render failed"); });
    });
    try {
      const port = await listen(server), store = new Store(directory);
      await store.put(image, "image/png");
      const origin = `http://127.0.0.1:${port}`;
      await new RenderWorkerClient(store, { serviceUrl: origin, getAuthToken: async () => "loopback" }).render(dimensions(image)).catch(() => { });
      await runRenderCanary({ serviceUrl: origin, idToken: "loopback", input: new Uint8Array(await readFile(new URL("../render-worker/fixtures/canary.mp4", import.meta.url))), post: postHttp2 });
      expect(seen).toHaveLength(2);
      // Every header but the job itself: names and values, so a header added to one sender and not the other fails here.
      const shape = (headers: Record<string, unknown>) => Object.entries(headers).filter(([name]) => name !== "x-backlot-render").sort(([a], [b]) => a.localeCompare(b));
      expect(shape(seen[0]!)).toEqual(shape(seen[1]!));
      expect(seen[0]!.te).toBe("trailers");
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

  it("refuses unsafe and incorrectly typed marks before the rasterizer starts", async () => {
    let starts = 0;
    for (const text of [
      '<svg><script>alert(1)</script></svg>',
      '<svg><image href="file:///etc/passwd"/></svg>',
      '<svg xmlns:s="http://www.w3.org/2000/svg"><s:style>@import "file:///etc/passwd";</s:style></svg>',
      '<svg><rect fill="&#117;rl(file:///etc/passwd)"/></svg>',
    ]) {
      const bytes = Buffer.from(text);
      const candidate = job(bytes, {
        command: "imagemagick/shared-mark-raster", params: { input: "mark.svg", output: "mark.png" },
        inputs: [{ name: "mark.svg", digest: digest(bytes), bytes: bytes.length, mediaType: "image/svg+xml" }],
      });
      await expect(executeRenderJob(candidate, Readable.from([frame(bytes)]), registry, () => { starts++; })).rejects.toThrow("unsafe SVG");
    }
    const valid = Buffer.from("<svg><path d='M0 0h1v1z'/></svg>");
    const mislabeled = job(valid, {
      command: "imagemagick/shared-mark-raster", params: { input: "mark.svg", output: "mark.png" },
      inputs: [{ name: "mark.svg", digest: digest(valid), bytes: valid.length, mediaType: "image/png" }],
    });
    await expect(executeRenderJob(mislabeled, Readable.from([frame(valid)]), registry, () => { starts++; })).rejects.toThrow("invalid mark");
    expect(starts).toBe(0);
  });
  it("refuses indirect, mismatched and unsupported shared media before any ffmpeg or ffprobe start", async () => {
    const box = (type: string, payload: Buffer) => {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(8 + payload.length); header.write(type, 4, "ascii");
      return Buffer.concat([header, payload]);
    };
    const ftyp = box("ftyp", Buffer.from("isom\0\0\0\0", "ascii"));
    const count = Buffer.alloc(8); count.writeUInt32BE(1, 4);
    const externalEntry = box("url ", Buffer.concat([Buffer.alloc(4), Buffer.from("file:///etc/passwd\0")]));
    const external = Buffer.concat([ftyp, box("moov", box("trak", box("mdia", box("minf", box("dinf", box("dref", Buffer.concat([count, externalEntry])))))))]);
    const playlist = Buffer.from("#EXTM3U\n#EXTINF:1,\nfile:///etc/passwd\n");
    const concat = Buffer.concat([ftyp, Buffer.from("ffconcat version 1.0\nfile '/etc/passwd'\n")]);
    const commands = [
      { command: "ffprobe/shared-picture-dimensions", params: { input: "media.bin" }, mediaType: "image/png" },
      { command: "ffmpeg/shared-mark-scale", params: { input: "media.bin", scale: "scale=320:180:flags=lanczos" }, mediaType: "image/png" },
      { command: "ffmpeg/shared-product-reference", params: { input: "media.bin" }, mediaType: "image/png" },
      { command: "ffprobe/shared-product-duration", params: { input: "media.bin" }, mediaType: "video/mp4" },
      { command: "ffmpeg/shared-picture-frame", params: { input: "media.bin", frame: "select=eq(n\\,12)" }, mediaType: "video/mp4" },
      { command: "ffmpeg/shared-product-samples", params: { input: "media.bin", sampling: "scale=160:90" }, mediaType: "video/mp4" },
    ] as const;
    let starts = 0;
    for (const item of commands) {
      for (const bytes of item.mediaType === "video/mp4" ? [playlist, concat, external] : [playlist, external]) {
        const candidate = job(bytes, {
          command: item.command, params: item.params,
          inputs: [{ name: "media.bin", digest: digest(bytes), bytes: bytes.length, mediaType: item.mediaType }],
        });
        const attempt = executeRenderJob(candidate, Readable.from([frame(bytes)]), registry, () => { starts++; });
        if (bytes === external && item.mediaType === "video/mp4") await expect(attempt).rejects.toThrow("External ISO-BMFF data references");
        else await expect(attempt).rejects.toBeInstanceOf(RenderRefusal);
      }
      const bytes = Buffer.from("<svg></svg>");
      const unsupported = job(bytes, {
        command: item.command, params: item.params,
        inputs: [{ name: "media.bin", digest: digest(bytes), bytes: bytes.length, mediaType: "image/svg+xml" }],
      });
      await expect(executeRenderJob(unsupported, Readable.from([frame(bytes)]), registry, () => { starts++; })).rejects.toThrow("unsupported media type");
    }
    const videoDimensions = job(external, {
      command: "ffprobe/shared-picture-dimensions", params: { input: "media.bin" },
      inputs: [{ name: "media.bin", digest: digest(external), bytes: external.length, mediaType: "video/mp4" }],
    });
    await expect(executeRenderJob(videoDimensions, Readable.from([frame(external)]), registry, () => { starts++; })).rejects.toThrow("External ISO-BMFF data references");
    expect(starts).toBe(0);
  });
  it("rejects forged content and format overrides across agent media readers before start", async () => {
    const playlist = Buffer.from("ffconcat version 1.0\nfile '/etc/passwd'\n");
    const box = (type: string, payload: Buffer) => {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(8 + payload.length); header.write(type, 4, "ascii");
      return Buffer.concat([header, payload]);
    };
    const count = Buffer.alloc(8); count.writeUInt32BE(1, 4);
    const entry = box("url ", Buffer.concat([Buffer.alloc(4), Buffer.from("file:///etc/passwd\0")]));
    const references = box("dref", Buffer.concat([count, entry]));
    const metadata = box("moov", box("trak", box("mdia", box("minf", box("dinf", references)))));
    const external = Buffer.concat([box("ftyp", Buffer.from("isom\0\0\0\0", "ascii")), metadata]);
    const scale = "scale=16:16:force_original_aspect_ratio=decrease,pad=16:16:(ow-iw)/2:(oh-ih)/2";
    const cases = [
      { command: "ffprobe/streams", params: { input: "source.mp4" }, mediaType: "video/mp4" },
      { command: "ffprobe/audio-duration", params: { input: "source.mp4" }, mediaType: "audio/mp4" },
      { command: "ffmpeg/transcribe-audio", params: { input: "source.mp4", output: "sound.wav", format: "mov" }, mediaType: "audio/mp4" },
      { command: "ffmpeg/image-to-video", params: { input: "source.mp4", output: "result.mp4", fps: 24, frames: 1, filter: scale }, mediaType: "image/png" },
      { command: "ffmpeg/trim", params: { input: "source.mp4", output: "result.mp4", start: "0", duration: "1" }, mediaType: "video/mp4" },
      { command: "ffmpeg/speed", params: { input: "source.mp4", output: "result.mp4", "video-filter": "setpts=PTS/1", "audio-filter": "atempo=1" }, mediaType: "video/mp4" },
      { command: "ffmpeg/crop", params: { input: "source.mp4", output: "result.mp4", filter: "crop=10:10:0:0:exact=1" }, mediaType: "video/mp4" },
      { command: "ffmpeg/reframe", params: { input: "source.mp4", output: "result.mp4", filter: "crop=10:10:0:0:exact=1,scale=16:16" }, mediaType: "video/mp4" },
      { command: "ffmpeg/colour", params: { input: "source.mp4", output: "result.mp4", filter: "eq=brightness=0:contrast=1:saturation=1" }, mediaType: "video/mp4" },
    ] as const;
    let starts = 0;
    for (const item of cases) {
      for (const bytes of item.mediaType === "image/png" ? [playlist] : [playlist, external]) {
        const candidate = job(bytes, {
          command: item.command, params: item.params,
          inputs: [{ name: "source.mp4", digest: digest(bytes), bytes: bytes.length, mediaType: item.mediaType }],
        });
        const result = executeRenderJob(candidate, Readable.from([frame(bytes)]), registry, () => { starts++; });
        if (bytes === external) await expect(result).rejects.toThrow("External ISO-BMFF data references");
        else await expect(result).rejects.toBeInstanceOf(RenderRefusal);
      }
    }
    const wrongFormat = job(playlist, {
      command: "ffmpeg/transcribe-audio", params: { input: "source.mp4", output: "sound.wav", format: "mp3" },
      inputs: [{ name: "source.mp4", digest: digest(playlist), bytes: playlist.length, mediaType: "audio/mp4" }],
    });
    await expect(executeRenderJob(wrongFormat, Readable.from([frame(playlist)]), registry, () => { starts++; })).rejects.toThrow("media format does not match its type");
    const sheet = job(playlist, {
      command: "ffmpeg/contact-sheet", params: { input: "frame_%d.png", output: "sheet.png", filter: "scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,tile=1x1" },
      inputs: [{ name: "frame_0.png", digest: digest(playlist), bytes: playlist.length, mediaType: "image/png" }],
    });
    await expect(executeRenderJob(sheet, Readable.from([frame(playlist)]), registry, () => { starts++; })).rejects.toThrow("media content does not match its type");
    const mixed = { ...sheet, inputs: [...sheet.inputs, { name: "frame_1.png", digest: digest(playlist), bytes: playlist.length, mediaType: "image/jpeg" as const }] };
    await expect(executeRenderJob(mixed, Readable.from([frame(playlist), frame(playlist)]), registry, () => { starts++; })).rejects.toThrow("input sequence media types differ");
    expect(starts).toBe(0);
  });
  it("rejects unsafe repeated media bindings, bytes and graph counts before a process starts", async () => {
    const wav = Buffer.from("RIFFxxxxWAVE"), mp3 = Buffer.from("ID3mpeg"), flac = Buffer.from("fLaCdata");
    const makeGraph = (count: number) => studioAudioSegmentGraph({
      samples: 100, clips: Array.from({ length: count }, () => ({ startSample: 0, endSample: 100, delaySamples: 0 })),
    });
    const inputs: StudioRenderJob["inputs"] = [
      { name: "clip-0.audio", digest: digest(wav), bytes: wav.length, mediaType: "audio/wav" },
      { name: "clip-1.audio", digest: digest(mp3), bytes: mp3.length, mediaType: "audio/mpeg" },
      { name: "clip-2.audio", digest: digest(flac), bytes: flac.length, mediaType: "audio/flac" },
    ];
    const request: StudioRenderJob = {
      schemaVersion: 1, jobId: "reel_boundary", command: "ffmpeg/reel-audio-segment",
      params: { input: "clip-%d.audio", graph: makeGraph(3), output: "segment.m4a" }, inputs, deadlineMs: 30000,
    };
    expect(validateRenderRequest(request, registry)).toEqual(request);
    const outOfOrder = { ...request, inputs: [inputs[2]!, inputs[0]!, inputs[1]!] };
    expect(validateRenderRequest(outOfOrder, registry)).toEqual(outOfOrder);
    const gap = { ...request, inputs: [inputs[0]!, inputs[2]!] };
    const badPath = { ...request, inputs: [{ ...inputs[0]!, name: "../clip-0.audio" }, ...inputs.slice(1)] };
    const duplicate = { ...request, inputs: [inputs[0]!, inputs[0]!, inputs[2]!] };
    const badMime = { ...request, inputs: [{ ...inputs[0]!, mediaType: "audio/ogg" }, ...inputs.slice(1)] } as unknown as StudioRenderJob;
    const disallowedMime = { ...request, inputs: [{ ...inputs[0]!, mediaType: "image/png" as const }, ...inputs.slice(1)] };
    const tooMany: StudioRenderJob = {
      ...request, command: "ffmpeg/reel-picture-segment",
      params: { input: "take-%d.mp4", graph: studioPictureSegmentGraph({ width: 16, height: 16, fps: 24, clips: [{ start: 0, frames: 1, before: 0, after: 0 }] }), output: "segment.mp4" },
      inputs: Array.from({ length: 16 }, (_, index) => ({ name: `take-${index}.mp4`, digest: digest(wav), bytes: wav.length, mediaType: "video/mp4" as const })),
    };
    for (const candidate of [gap, badPath, duplicate, badMime, disallowedMime, tooMany]) expect(() => validateRenderRequest(candidate, registry)).toThrow();
    let starts = 0;
    const started = () => { starts++; };
    const claimedMp3: StudioRenderJob = { ...request, params: { ...request.params, graph: makeGraph(1) }, inputs: [{ ...inputs[0]!, mediaType: "audio/mpeg" }] };
    await expect(executeRenderJob(claimedMp3, Readable.from([frame(wav)]), registry, started)).rejects.toThrow("media content does not match its type");
    const box = (type: string, payload: Buffer) => {
      const header = Buffer.alloc(8); header.writeUInt32BE(payload.length + 8); header.write(type, 4, "ascii");
      return Buffer.concat([header, payload]);
    };
    const count = Buffer.alloc(8); count.writeUInt32BE(1, 4);
    const entry = box("url ", Buffer.concat([Buffer.alloc(4), Buffer.from("file:///etc/passwd\0")]));
    const external = Buffer.concat([
      box("ftyp", Buffer.from("isom\0\0\0\0", "ascii")),
      box("moov", box("trak", box("mdia", box("minf", box("dinf", box("dref", Buffer.concat([count, entry]))))))),
    ]);
    const externalInput: StudioRenderJob = {
      ...request, params: { ...request.params, graph: makeGraph(2) },
      inputs: [inputs[0]!, { name: "clip-1.audio", digest: digest(external), bytes: external.length, mediaType: "audio/mp4" }],
    };
    await expect(executeRenderJob(externalInput, Readable.from([frame(wav), frame(external)]), registry, started)).rejects.toThrow("External ISO-BMFF data references");
    const wrongCount = { ...request, params: { ...request.params, graph: makeGraph(2) } };
    const badGraph = { ...request, params: { ...request.params, graph: `${makeGraph(3)},movie=x` } };
    for (const candidate of [wrongCount, badGraph]) {
      await expect(executeRenderJob(candidate, Readable.from([frame(wav), frame(mp3), frame(flac)]), registry, started)).rejects.toThrow("unsafe filter parameter: graph");
    }
    expect(starts).toBe(0);
  });

  it("accepts an exact mixed-audio transport receipt and refuses reordered files or per-file options", async () => {
    const directory = await mkdtemp(join(tmpdir(), "render-reel-client-")), server = createServer();
    const bytes = [Buffer.from("RIFFwav"), Buffer.from("ID3mpeg"), Buffer.from("fLaCflac"), Buffer.from("mp4sample")];
    const media = ["audio/wav", "audio/mpeg", "audio/flac", "audio/mp4"] as const;
    const graph = studioAudioSegmentGraph({ samples: 100, clips: media.map(() => ({ startSample: 0, endSample: 100, delaySamples: 0 })) });
    const request: StudioRenderJob = {
      schemaVersion: 1, jobId: "mixed_receipt", command: "ffmpeg/reel-audio-segment", deadlineMs: 30000,
      params: { input: "clip-%d.audio", graph, output: "segment.m4a" },
      inputs: bytes.map((data, index) => ({ name: `clip-${index}.audio`, digest: digest(data), bytes: data.length, mediaType: media[index]! })),
    };
    const output = Buffer.from("rendered segment");
    const expected = [
      "ffmpeg", "-nostdin", "-v", "error", "-xerror",
      ...["wav", "mp3", "flac", "mov"].flatMap((format, index) => [
        "-protocol_whitelist", "file,pipe", "-format_whitelist", format, "-f", format,
        ...(format === "mov" ? ["-enable_drefs", "0", "-use_absolute_path", "0"] : []), "-i", `/workspace/clip-${index}.audio`,
      ]),
      "-filter_complex", graph, "-map", "[out]", "-vn", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-y", "/workspace/segment.m4a",
    ];
    let argv = expected;
    server.on("stream", (stream, headers) => {
      if (!isRenderHttp2Stream(stream)) throw new Error("not a server stream");
      stream.on("error", () => {});
      const header = String(headers["x-backlot-render"]);
      stream.resume();
      stream.once("end", () => {
        stream.respond({ ":status": 200, "content-type": "application/octet-stream", "x-backlot-render-request-digest": `sha256:${createHash("sha256").update(header).digest("hex")}` }, { waitForTrailers: true });
        writeRenderOutcome({ schemaVersion: 1, jobId: request.jobId, status: "ok", reason: null,
          outputs: [{ name: "segment.m4a", digest: digest(output), bytes: output.length, mediaType: "audio/mp4" }],
          values: {}, tool: { id: "ffmpeg", version: registry.byId.ffmpeg!.version }, argv, wallMs: 1 }, stream);
        stream.write(frame(output));
        stream.once("wantTrailers", () => stream.sendTrailers({ "x-backlot-status": "ok" }));
        stream.end();
      });
    });
    try {
      const port = await listen(server), store = new Store(directory);
      for (const [index, data] of bytes.entries()) await store.put(data, media[index]!);
      const client = new RenderWorkerClient(store, { serviceUrl: `http://127.0.0.1:${port}`, getAuthToken: async () => "loopback" });
      expect((await client.render(request)).argv).toEqual(expected);
      const reordered = { ...request, inputs: [request.inputs[3]!, request.inputs[0]!, request.inputs[2]!, request.inputs[1]!] };
      expect((await client.render(reordered)).argv).toEqual(expected);
      const paths = [...expected], first = paths.indexOf("/workspace/clip-0.audio"), second = paths.indexOf("/workspace/clip-1.audio");
      [paths[first], paths[second]] = [paths[second]!, paths[first]!];
      const options = [...expected], wav = options.indexOf("wav"), mp3 = options.indexOf("mp3");
      [options[wav], options[mp3]] = [options[mp3]!, options[wav]!];
      const formats = [...expected]; formats[formats.indexOf("-f") + 1] = "mp3";
      for (const forged of [paths, options, formats]) {
        argv = forged;
        await expect(client.render(request)).rejects.toThrow("render command does not match the request");
      }
    } finally { await close(server); await rm(directory, { recursive: true, force: true }); }
  });
  it("retains the same external-resource refusals for Blender mark-sign", async () => {
    const pin = /^\^(sha256:[a-f0-9]{64})\$$/.exec(registry.commandsById["blender/mark-sign"]!.params.code!.pattern!);
    if (!pin) throw new Error("missing mark-sign code pin");
    const plate = png();
    let starts = 0;
    for (const text of [
      '<svg><script>alert(1)</script></svg>',
      '<svg><image href="file:///etc/passwd"/></svg>',
      '<svg xmlns:s="http://www.w3.org/2000/svg"><s:style>@import "file:///etc/passwd";</s:style></svg>',
      '<svg><path fill="&#x75;rl(file:///etc/passwd)"/></svg>',
    ]) {
      const mark = Buffer.from(text);
      const candidate: StudioRenderJob = {
        schemaVersion: 1, jobId: "mark_sign_refusal", command: "blender/mark-sign", deadlineMs: 600000,
        params: {
          mark: "mark.svg", plate: "plate.png", code: pin[1]!, output: "sign.png", report: "report.json",
          "depth-mm": 10, width: 16, height: 16, "sign-width-m": 1,
          "sign-x": 0, "sign-y": 0, "sign-z": 0, "sign-rotation-x": 0, "sign-rotation-y": 0, "sign-rotation-z": 0,
          focal: 40, sensor: 36, "camera-x": 0, "camera-y": -2, "camera-z": 1, "rotation-x": 75, "rotation-y": 0, "rotation-z": 0,
        },
        inputs: [
          { name: "mark.svg", digest: digest(mark), bytes: mark.length, mediaType: "image/svg+xml" },
          { name: "plate.png", digest: digest(plate), bytes: plate.length, mediaType: "image/png" },
        ],
      };
      await expect(executeRenderJob(candidate, Readable.from([frame(mark), frame(plate)]), registry, () => { starts++; })).rejects.toThrow("unsafe SVG");
    }
    expect(starts).toBe(0);
  });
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
      stream.on("error", () => { });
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
      operation.catch(() => { });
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
        stream.on("error", () => { });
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
        operation.catch(() => { });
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
        const argv = studioToolArgvTemplate(command, [request.inputs.find(input => input.name === request.params.input)?.mediaType]).map(part => {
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
