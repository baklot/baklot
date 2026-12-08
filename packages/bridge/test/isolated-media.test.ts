import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { discardSource, frameTimelineInspection, IsolatedMediaClient } from "../src/isolated-media.ts";
import type { ArtifactDigest, ShotId } from "../../core/src/domain.ts";
import type { ArtifactStore, AssemblyRequest, StoredArtifact, TechnicalExpectation } from "../../core/src/ports.ts";
import { hostedContentDigest } from "../../pipeline/src/hosted/intent.ts";
import { loadStudioPack } from "../../pipeline/src/hosted/studio/pack/load.ts";
import { TimelineInspectionUnavailableError } from "../src/isolated-media.ts";

const digest = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;
function fixturePng(width: number, height: number, options?: { colorType?: number; emptyIdat?: boolean }): Buffer {
 const chunk = (type: string, body: Buffer) => {
  const name = Buffer.from(type), data = Buffer.concat([name, body]), length = Buffer.alloc(4), checksum = Buffer.alloc(4);
  let crc = 0xffffffff;
  for (const byte of data) { crc ^= byte; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (-(crc & 1) & 0xedb88320); }
  length.writeUInt32BE(body.length); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, data, checksum]);
 };
 const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = options?.colorType ?? 2;
 return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", options?.emptyIdat ? Buffer.alloc(0) : deflateSync(Buffer.alloc((width * 3 + 1) * height))), chunk("IEND", Buffer.alloc(0))]);
}

class MemoryTestStore implements ArtifactStore {
 private readonly items = new Map<string, { bytes: Buffer; mediaType: string; path: string }>();

 constructor(private readonly dir: string) { }

 async put(source: Uint8Array | string, mediaType: string): Promise<StoredArtifact> {
  const bytes = typeof source === "string" ? await readFile(source) : Buffer.from(source);
  const d = digest(bytes);
  const p = join(this.dir, d.replace("sha256:", ""));
  await writeFile(p, bytes);
  this.items.set(d, { bytes, mediaType, path: p });
  return { digest: d, path: p, bytes: bytes.length, mediaType };
 }

 async get(d: ArtifactDigest): Promise<StoredArtifact | null> {
  const item = this.items.get(d);
  if (!item) return null;
  return { digest: d, path: item.path, bytes: item.bytes.length, mediaType: item.mediaType };
 }

 async verify(d: ArtifactDigest): Promise<boolean> {
  return this.items.has(d);
 }
}

describe("IsolatedMediaClient", () => {
 it("routes audio probing to isolated runner and checks digest", async () => {
  const dir = await mkdtemp(join(tmpdir(), "test-store-"));
  try {
   const store = new MemoryTestStore(dir);
   const audioBytes = Buffer.from("fake-audio-bytes");
   const stored = await store.put(audioBytes, "audio/mp3");

   let receivedOp = "";
   const client = new IsolatedMediaClient(store, {
    localRunner: async (op, metadata, bytes) => {
     receivedOp = op;
     expect(bytes).toEqual(audioBytes);
     return Buffer.from(JSON.stringify({ sourceDigest: stored.digest, durationSeconds: 42.5 }));
    },
   });

   const duration = await client.probeAudio(stored.digest);
   expect(duration).toBe(42.5);
   expect(receivedOp).toBe("probe_audio");
  } finally {
   await rm(dir, { recursive: true, force: true });
  }
 });

 it("routes technical inspection to isolated runner and preserves report", async () => {
  const dir = await mkdtemp(join(tmpdir(), "test-store-"));
  try {
   const store = new MemoryTestStore(dir);
   const videoBytes = Buffer.from("fake-video-bytes");
   const stored = await store.put(videoBytes, "video/mp4");

   const client = new IsolatedMediaClient(store, {
    localRunner: async (op, metadata, bytes) => {
     expect(op).toBe("technical_gate");
     expect(bytes).toEqual(videoBytes);
     return Buffer.from(
      JSON.stringify({
       ok: true,
       digest: stored.digest,
       durationFrames: 24,
       fps: 24,
       width: 1280,
       height: 720,
       hasAudio: false,
       meanLuma: 0.5,
       loudness: null,
       failures: [],
      })
     );
    },
   });

   const gate = client.technicalGate(store);
   const report = await gate.inspect(stored.digest, {
    frames: 24,
    fps: 24,
    width: 1280,
    height: 720,
    requireAudio: false,
    allowStatic: false,
    allowDark: false,
   });

   expect(report.ok).toBe(true);
   expect(report.digest).toBe(stored.digest);
   expect(report.durationFrames).toBe(24);
   expect(report.width).toBe(1280);
   expect(report.failures).toEqual([]);
  } finally {
   await rm(dir, { recursive: true, force: true });
  }
 });

 it("converts image to video in isolated runner and verifies returned digest", async () => {
  const dir = await mkdtemp(join(tmpdir(), "test-store-"));
  try {
   const store = new MemoryTestStore(dir);
   const imgBytes = Buffer.from("fake-image-bytes");
   const stored = await store.put(imgBytes, "image/png");

   const generatedVideoBytes = Buffer.from("fake-generated-video-mp4");
   const expectedDigest = digest(generatedVideoBytes);

   const client = new IsolatedMediaClient(store, {
    localRunner: async (op, metadata, bytes) => {
     expect(op).toBe("image_to_video");
     return Buffer.from(
      JSON.stringify({
       sourceDigest: stored.digest,
       digest: expectedDigest,
       contentType: "video/mp4",
       bytes: generatedVideoBytes.toString("base64"),
      })
     );
    },
   });

   const outDigest = await client.imageToVideo({
    sourceDigest: stored.digest,
    frames: 24,
    fps: 24,
    width: 1280,
    height: 720,
   });

   expect(outDigest).toBe(expectedDigest);
   const storedVideo = await store.get(outDigest);
   expect(storedVideo).not.toBeNull();
   expect(storedVideo?.digest).toBe(expectedDigest);
  } finally {
   await rm(dir, { recursive: true, force: true });
  }
 });

 it("generates contact sheet PNG and index via isolated runner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "test-store-"));
  try {
   const store = new MemoryTestStore(dir);
   const img1 = await store.put(Buffer.from("shot1-pixels"), "image/png");
   const img2 = await store.put(Buffer.from("shot2-pixels"), "image/png");

   const fakeSheetPng = Buffer.from("fake-contact-sheet-png");
   const expectedSheetDigest = digest(fakeSheetPng);

   const client = new IsolatedMediaClient(store, {
    localRunner: async (op, metadata, bytes) => {
     expect(op).toBe("contact_sheet");
     const parsed = JSON.parse(bytes.toString("utf8")) as { images: Array<{ digest: string }> };
     expect(parsed.images.length).toBe(2);
     const meta = metadata as { sourceDigest: string; items: Array<{ shotId: string }> };
     return Buffer.from(
      JSON.stringify({
       sourceDigest: meta.sourceDigest,
       digest: expectedSheetDigest,
       contentType: "image/png",
       bytes: fakeSheetPng.toString("base64"),
       index: [
        { shotId: "shot_1", sceneId: "scene_1", ordinal: 0, digest: img1.digest, tileIndex: 0 },
        { shotId: "shot_2", sceneId: "scene_1", ordinal: 1, digest: img2.digest, tileIndex: 1 },
       ],
      })
     );
    },
   });

   const result = await client.contactSheet({
    items: [
     { shotId: "shot_1", sceneId: "scene_1", ordinal: 0, digest: img1.digest },
     { shotId: "shot_2", sceneId: "scene_1", ordinal: 1, digest: img2.digest },
    ],
   });

   expect(result.pngDigest).toBe(expectedSheetDigest);
   expect(result.index.length).toBe(2);
   const storedSheet = await store.get(result.pngDigest);
   expect(storedSheet).not.toBeNull();
   const storedIndex = await store.get(result.indexDigest);
   expect(storedIndex).not.toBeNull();
  } finally {
   await rm(dir, { recursive: true, force: true });
  }
 });

 it("rejects altered contact-sheet index bindings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "test-store-"));
  try {
   const store = new MemoryTestStore(dir);
   const image = await store.put(Buffer.from("study"), "image/png");
   const item = { shotId: "shot_1", sceneId: "scene_1", ordinal: 0, digest: image.digest };
   for (const [field, value] of [["tileIndex", 1], ["shotId", "other"], ["sceneId", "other"], ["ordinal", 1], ["digest", digest(Buffer.from("other"))]] as const) {
    const client = new IsolatedMediaClient(store, {
     localRunner: async (_op, metadata) => {
      const { sourceDigest } = metadata as { sourceDigest: string };
      const bytes = Buffer.from("sheet");
      return Buffer.from(JSON.stringify({
       sourceDigest,
       digest: digest(bytes),
       contentType: "image/png",
       bytes: bytes.toString("base64"),
       index: [{ ...item, tileIndex: 0, [field]: value }],
      }));
     },
    });
    await expect(client.contactSheet({ items: [item] })).rejects.toThrow(`${field} mismatch`);
   }
  } finally {
   await rm(dir, { recursive: true, force: true });
  }
 });

 it("sends package bytes to the isolated decoder and refuses a forged or unbound result", async () => {
  const dir = await mkdtemp(join(tmpdir(), "package-client-"));
  try {
   const store = new MemoryTestStore(dir);
   const bytes = Buffer.from("package-bytes");
   const stored = await store.put(bytes, "application/zip");
   const plan = digest(Buffer.from("plan"));
   const request = { packageDigest: stored.digest, expectedCutDigest: digest(Buffer.from("cut")), productionId: "film", planDigest: plan, fps: 24, frames: 24, width: 1280, height: 720, aspectRatio: "16:9" };
   let seen = false;
   const child = { kind: "delivery-archive-structure-v1", archiveStructureValid: true, requiresIndependentTechnicalMeasurement: true, packageDigest: stored.digest, expectedCutDigest: request.expectedCutDigest, actualCutDigest: request.expectedCutDigest, entries: ["film.mp4", "manifest.json"], manifest: { productionId: "film", planDigest: plan, assemblyDigest: request.expectedCutDigest, fps: 24, frames: 24, aspectRatio: "16:9", approval: "separate-native-review", technicalReport: { digest: request.expectedCutDigest, ok: true, width: 1280, height: 720, durationFrames: 24, fps: 24, hasAudio: true } } };
   const client = new IsolatedMediaClient(store, {
    localRunner: async (operation, metadata, body) => {
     seen = true;
     expect(operation).toBe("inspect_package");
     expect(body).toEqual(bytes);
     expect(metadata).toMatchObject({ sourceDigest: stored.digest, packageExpectation: { productionId: "film", planDigest: plan, expectedCutDigest: request.expectedCutDigest } });
     return Buffer.from(JSON.stringify(child));
    },
   });
   const result = await client.inspectPackage(request);
   expect(seen).toBe(true);
   expect(result.ok).toBe(true);
   expect(result.failures).toEqual([]);
   expect(result.entries).toEqual(["film.mp4", "manifest.json"]);
   const forged = new IsolatedMediaClient(store, { localRunner: async () => Buffer.from(JSON.stringify({ ...child, packageDigest: plan })) });
   await expect(forged.inspectPackage(request)).rejects.toThrow("binding mismatch");
   const otherOwner = new IsolatedMediaClient(store, { localRunner: async () => Buffer.from(JSON.stringify({ ...child, manifest: { ...child.manifest, productionId: "other" } })) });
   await expect(otherOwner.inspectPackage(request)).rejects.toThrow("ownership mismatch");
   const unconfigured = new IsolatedMediaClient(store);
   await expect(unconfigured.inspectPackage(request)).rejects.toThrow("Isolated decoder service URL is not configured");
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 it("a discarded source stream whose file cannot be opened reports no uncaught error", async () => {
  // A destroyed stream reports a failed open as an 'error' event, and with no listener that is an uncaught exception in whatever test
  // or request is running at the time. The file here never exists, so the open fails every time and the failure does not depend on timing.
  const dir = await mkdtemp(join(tmpdir(), "package-discard-"));
  const uncaught: unknown[] = [];
  const record = (error: unknown): void => { uncaught.push(error); };
  process.on("uncaughtException", record);
  try {
   const source = createReadStream(join(dir, "missing"));
   const closed = Promise.withResolvers<void>();
   source.once("close", () => closed.resolve());
   discardSource(source);
   await closed.promise;
  } finally {
   process.off("uncaughtException", record);
   await rm(dir, { recursive: true, force: true });
  }
  expect(uncaught).toEqual([]);
 });

 it("every early exit of the decoder call discards the source it was given, with a listener for a failed open", async () => {
  interface DecoderCalls { callDecoderStream(operation: string, metadata: object, source: Readable, length: number, timeoutMs?: number, boundary?: unknown): Promise<unknown> }
  const store = new MemoryTestStore(tmpdir());
  const decoder = { decoderServiceUrl: "http://127.0.0.1:1" };
  const refusing = { authorize: async () => { throw new Error("send refused"); }, signal: () => undefined };
  const exits: ReadonlyArray<{ readonly name: string; readonly client: IsolatedMediaClient; readonly metadata?: object; readonly boundary?: unknown; readonly refusal: string }> = [
   { name: "decoder not configured", client: new IsolatedMediaClient(store), refusal: "not configured" },
   { name: "token provider failed", client: new IsolatedMediaClient(store, { ...decoder, getAuthToken: async () => { throw new Error("no credentials"); } }), refusal: "no credentials" },
   { name: "token unusable", client: new IsolatedMediaClient(store, { ...decoder, getAuthToken: async () => "two\nlines" }), refusal: "token issuance failed" },
   { name: "metadata too large", client: new IsolatedMediaClient(store, { ...decoder, getAuthToken: async () => "token" }), metadata: { padding: "x".repeat(5000) }, refusal: "metadata exceeds maximum size" },
   { name: "send refused at the boundary", client: new IsolatedMediaClient(store, { ...decoder, getAuthToken: async () => "token" }), boundary: refusing, refusal: "send refused" },
  ];
  for (const exit of exits) {
   const source = new Readable({ read() { } });
   // callDecoderStream is private: it is driven directly so the source it is given can be inspected afterwards.
   const calls: DecoderCalls = exit.client as unknown as DecoderCalls;
   await expect(calls.callDecoderStream("probe_media", exit.metadata ?? {}, source, 1, undefined, exit.boundary)).rejects.toThrow(exit.refusal);
   expect([exit.name, source.destroyed]).toEqual([exit.name, true]);
   expect([exit.name, source.listenerCount("error") > 0]).toEqual([exit.name, true]);
  }
 });

 it("refuses in-process Remotion assembly when unconfigured", async () => {
  const dir = await mkdtemp(join(tmpdir(), "test-store-"));
  try {
   const store = new MemoryTestStore(dir);
   const client = new IsolatedMediaClient(store);
   const assembler = client.assembler(store);

   expect(
    assembler.assemble({
     productionId: "test-prod",
     shots: [],
     narration: [],
     music: null,
     captionsDigest: null,
     fps: 24,
     width: 1280,
     height: 720,
    })
   ).rejects.toThrow("In-process Remotion assembly is strictly refused");
  } finally {
   await rm(dir, { recursive: true, force: true });
  }
 });

 it("delegates to assembleRunner when configured", async () => {
  const dir = await mkdtemp(join(tmpdir(), "test-store-"));
  try {
   const store = new MemoryTestStore(dir);
   const client = new IsolatedMediaClient(store, {
    assembleRunner: async (req, st) => {
     return {
      kind: "rendered",
      digest: "sha256:1111111111111111111111111111111111111111111111111111111111111111" as ArtifactDigest,
      frames: 24,
      speech: [],
      shotBoundaries: [0, 24],
      cadence: { establishFrames: 0, resolveFrames: 24 },
     };
    },
   });
   const assembler = client.assembler(store);

   const outcome = await assembler.assemble({
    productionId: "test-prod",
    shots: [],
    narration: [],
    music: null,
    captionsDigest: null,
    fps: 24,
    width: 1280,
    height: 720,
   });

   expect(outcome.kind).toBe("rendered");
  } finally {
   await rm(dir, { recursive: true, force: true });
  }
 });
 it("binds isolated shot reports to exact source, controls and canonical evidence bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shot-gates-"));
  try {
   const store = new MemoryTestStore(dir), source = await store.put(Buffer.from("shot bytes"), "video/mp4");
   const controlDigest = `sha256:${"a".repeat(64)}`, medium = "cel_animation";
   const expectation: TechnicalExpectation = { frames: 24, fps: 24, width: 1280, height: 720, requireAudio: false, allowStatic: false, allowDark: false };
   const gates = ["technical", "motion_presence", "shot_continuity", "camera_stability"] as const;
   const reports = { technical: { ok: true, digest: source.digest, durationFrames: 24, fps: 24, width: 1280, height: 720, hasAudio: false, meanLuma: 0.5, loudness: null, failures: [] }, motion_presence: { ok: true, failures: [], metrics: {} }, shot_continuity: { ok: true, failures: [], metrics: {} }, camera_stability: { ok: true, failures: [], exemptions: [] } };
   const controlResults = gates.flatMap(gate => ["pass", "fail"].map(expected => ({ gate, controlId: `${gate}-${expected}`, clipDigest: `sha256:${"b".repeat(64)}`, expected, report: { ok: expected === "pass", failures: expected === "pass" ? [] : ["measured"], metrics: {} } })));
   const canonical = (value: unknown): string => {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().map(key => `${JSON.stringify(key)}:${canonical(obj[key])}`).join(",")}}`;
   };
   const evidence = gates.map(gate => {
    const bytes = canonical({ gate, sourceDigest: source.digest, controlDigest, medium, expectation, report: reports[gate], controls: controlResults.filter(item => item.gate === gate) });
    return { gate, bytes, digest: digest(Buffer.from(bytes)) };
   });
   const png = fixturePng(1280, 108);
   const reviewStrip = { sourceDigest: source.digest, digest: digest(png), contentType: "image/png", bytes: png.toString("base64"), frames: [0, 5, 10, 15, 20, 23], columns: 8, rows: 1, cellWidth: 160, cellHeight: 108 };
   const response = { sourceDigest: source.digest, controlDigest, expectation, ...reports, controlResults, evidence, reviewStrip };
   let next: unknown = response;
   const client = new IsolatedMediaClient(store, { localRunner: async (op, _, bytes) => { expect(op).toBe("shot_gates"); expect(bytes.toString()).toBe("shot bytes"); return Buffer.from(JSON.stringify(next)); } });
   const request = { sourceDigest: source.digest, controlDigest, medium, expectation };
   const result = await client.shotGates(request);
   expect(result.evidence).toHaveLength(4);
   expect(result.technical.ok).toBe(true);
   expect(result.reviewStrip.digest).toBe(reviewStrip.digest);
   expect(await store.verify(result.reviewStrip.digest)).toBe(true);
   next = { ...response, sourceDigest: `sha256:${"c".repeat(64)}` };
   await expect(client.shotGates(request)).rejects.toThrow("binding mismatch");
   next = { ...response, evidence: evidence.slice(1) };
   await expect(client.shotGates(request)).rejects.toThrow("incomplete");
   next = { ...response, evidence: evidence.map((item, i) => i ? item : { ...item, bytes: `${item.bytes} ` }) };
   await expect(client.shotGates(request)).rejects.toThrow("Invalid shot measurement evidence");
   const rebound = canonical({ gate: "technical", sourceDigest: source.digest, controlDigest, medium: "different", expectation, report: reports.technical, controls: controlResults.filter(item => item.gate === "technical") });
   next = { ...response, evidence: evidence.map((item, i) => i ? item : { ...item, bytes: rebound, digest: digest(Buffer.from(rebound)) }) };
   await expect(client.shotGates(request)).rejects.toThrow("evidence binding mismatch");
   next = { ...response, controlResults: controlResults.filter(item => item.expected === "pass") };
   await expect(client.shotGates(request)).rejects.toThrow("control coverage");
   next = { ...response, reviewStrip: { ...reviewStrip, frames: [0, 5, 10, 15, 20] } };
   await expect(client.shotGates(request)).rejects.toThrow("frame mismatch");
   const corruptedPng = Buffer.from(png); corruptedPng[30] = corruptedPng[30]! ^ 1;
   next = { ...response, reviewStrip: { ...reviewStrip, bytes: corruptedPng.toString("base64"), digest: digest(corruptedPng) } };
   await expect(client.shotGates(request)).rejects.toThrow("PNG CRC mismatch");
   const emptyPng = fixturePng(1280, 108, { emptyIdat: true });
   next = { ...response, reviewStrip: { ...reviewStrip, bytes: emptyPng.toString("base64"), digest: digest(emptyPng) } };
   await expect(client.shotGates(request)).rejects.toThrow("Invalid shot strip PNG end");
   const invalidHeaderPng = fixturePng(1280, 108, { colorType: 6 });
   next = { ...response, reviewStrip: { ...reviewStrip, bytes: invalidHeaderPng.toString("base64"), digest: digest(invalidHeaderPng) } };
   await expect(client.shotGates(request)).rejects.toThrow("PNG geometry mismatch");
   next = { ...response, reviewStrip: { ...reviewStrip, sourceDigest: `sha256:${"d".repeat(64)}` } };
   await expect(client.shotGates(request)).rejects.toThrow("Invalid shot review strip");
  } finally { await rm(dir, { recursive: true, force: true }); }
 });
 it("requires exact isolated timeline archive and approved source-set bindings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "timeline-bindings-"));
  const decoder = loadStudioPack().code.decoder as Record<string, (path: string, request: Readonly<Record<string, unknown>>, dir: string) => Promise<unknown>>;
  try {
   const store = new MemoryTestStore(dir), archive = await store.put(Buffer.from("timeline archive"), "application/zip");
   const contentDigest = digest(Buffer.from("content")), source = digest(Buffer.from("source"));
   const expectedRequest: AssemblyRequest = { productionId: "film", shots: [{ shotId: "s1" as ShotId, digest: source, inFrame: 0, outFrame: 24 }], narration: [], music: null, captionsDigest: null, fps: 24, width: 1280, height: 720 };
   const expectedOutcome = { kind: "rendered" as const, digest: source, frames: 24, speech: [], shotBoundaries: [], cadence: { establishFrames: 0, resolveFrames: 0 }, timelineBundle: { archiveDigest: archive.digest, contentDigest } };
   const measurements = { narrationMeasurements: [], effectMeasurements: [], bedMeasurements: [], scoreMeasurement: null };
   const request = { archiveDigest: archive.digest, contentDigest, expectedSourceDigests: [source], expectedRequest, expectedOutcome, ...measurements };
   let read = false, sent = false;
   const unavailable = new IsolatedMediaClient({ put: store.put.bind(store), verify: store.verify.bind(store), get: async () => { read = true; return null; } }, { localRunner: async () => { sent = true; return Buffer.from("{}"); } });
   await expect(unavailable.inspectTimelineArchive(request)).rejects.toBeInstanceOf(TimelineInspectionUnavailableError);
   expect(read).toBe(false);
   expect(sent).toBe(false);
   decoder.inspect_timeline_archive = async () => null;
   const authority = { requestDigest: hostedContentDigest(expectedRequest), outcomeDigest: hostedContentDigest(expectedOutcome), measurementDigest: hostedContentDigest(measurements) };
   let response: unknown = { sourceDigest: archive.digest, archiveDigest: archive.digest, contentDigest, expectedSourceDigests: [source], verified: true, ...authority };
   const client = new IsolatedMediaClient(store, { localRunner: async (operation, metadata, bytes) => { expect(operation).toBe("inspect_timeline_archive"); expect(bytes.toString()).toBe("timeline archive"); expect(metadata).toMatchObject({ sourceDigest: archive.digest, contentDigest, expectedSourceDigests: [source] }); return Buffer.from(JSON.stringify(response)); } });
   expect((await client.inspectTimelineArchive(request)).verified).toBe(true);
   response = { sourceDigest: archive.digest, archiveDigest: archive.digest, contentDigest, expectedSourceDigests: [digest(Buffer.from("other"))], verified: true, ...authority };
   await expect(client.inspectTimelineArchive(request)).rejects.toThrow("binding mismatch");
   response = { sourceDigest: archive.digest, archiveDigest: archive.digest, contentDigest, expectedSourceDigests: [source], verified: false, ...authority };
   await expect(client.inspectTimelineArchive(request)).rejects.toThrow("binding mismatch");
   response = { sourceDigest: archive.digest, archiveDigest: archive.digest, contentDigest, expectedSourceDigests: [source], verified: true, ...authority, requestDigest: digest(Buffer.from("reordered request")) };
   await expect(client.inspectTimelineArchive(request)).rejects.toThrow("binding mismatch");
   response = { sourceDigest: archive.digest, archiveDigest: archive.digest, contentDigest, expectedSourceDigests: [source], verified: true, ...authority, outcomeDigest: digest(Buffer.from("changed outcome")) };
   await expect(client.inspectTimelineArchive(request)).rejects.toThrow("binding mismatch");
   response = { sourceDigest: archive.digest, archiveDigest: archive.digest, contentDigest, expectedSourceDigests: [source], verified: true, ...authority, measurementDigest: digest(Buffer.from("changed measurements")) };
   await expect(client.inspectTimelineArchive(request)).rejects.toThrow("binding mismatch");
   await expect(client.inspectTimelineArchive({ ...request, expectedSourceDigests: [source, source] })).rejects.toThrow("Invalid timeline archive binding");
   await expect(client.inspectTimelineArchive({ ...request, expectedSourceDigests: [digest(Buffer.from("different source"))] })).rejects.toThrow("source set does not match");
  } finally { delete decoder.inspect_timeline_archive; await rm(dir, { recursive: true, force: true }); }
 });
 it("dispatches framed archives to a linked decoder extension in a subprocess", async () => {
  const dir = await mkdtemp(join(tmpdir(), "timeline-worker-"));
  try {
   await writeFile(join(dir, "timeline.otio"), "timeline fixture");
   const zipped = Bun.spawnSync(["zip", "-q", "archive.zip", "timeline.otio"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
   expect(zipped.exitCode).toBe(0);
   const bytes = await readFile(join(dir, "archive.zip")), archiveDigest = digest(bytes);
   const starter = new URL("../../../packs/starter/index.ts", import.meta.url).pathname;
   const preload = join(dir, "preload.ts");
   const extension = `import { pack } from ${JSON.stringify(starter)};
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
export { default as packManifest } from ${JSON.stringify(new URL("../../../packs/starter/pack.json", import.meta.url).pathname)};
export { default as packRelease } from ${JSON.stringify(new URL("../../../packs/starter/release.json", import.meta.url).pathname)};
export { default as packEvidence } from ${JSON.stringify(new URL("../../../packs/starter/content/evidence.json", import.meta.url).pathname)};
export function packRoot() { return ${JSON.stringify(new URL("../../../packs/starter/", import.meta.url).pathname)}; }
export const packCode = { ...pack, decoder: { ...pack.decoder, inspect_timeline_archive: async (path, request) => {
 const bytes = await readFile(path);
 const hash = "sha256:" + createHash("sha256").update(bytes).digest("hex");
 if (bytes.subarray(0, 4).toString("hex") !== "504b0304" || request.contentDigest !== hash) throw new Error("archive binding mismatch");
 return { verified: true, sourceDigest: request.sourceDigest, contentDigest: hash };
} } };`;
   await writeFile(preload, `Bun.plugin({ name: "test-pack", setup(build) { build.onLoad({ filter: /pack-link\\.ts$/ }, () => ({ contents: ${JSON.stringify(extension)}, loader: "ts" })); } });`);
   const worker = new URL("../inspection-worker/decode.ts", import.meta.url).pathname;
   const run = async (payload: Buffer, contentDigest: string) => {
    const metadata = { operation: "inspect_timeline_archive", sourceDigest: archiveDigest, contentDigest };
    const framed = frameTimelineInspection(metadata, Readable.from([payload]));
    const chunks: Buffer[] = []; for await (const chunk of framed.stream) chunks.push(Buffer.from(chunk));
    return Bun.spawnSync([process.execPath, "--preload", preload, worker, "timeline-v1"], { stdin: Buffer.concat(chunks), stdout: "pipe", stderr: "pipe" });
   };
   const accepted = await run(bytes, archiveDigest);
   expect(accepted.exitCode).toBe(0);
   expect(JSON.parse(accepted.stdout.toString())).toEqual({ verified: true, sourceDigest: archiveDigest, contentDigest: archiveDigest });
   expect((await run(bytes, digest(Buffer.from("changed binding")))).exitCode).not.toBe(0);
   const changed = Buffer.from(bytes); changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
   expect((await run(changed, archiveDigest)).exitCode).not.toBe(0);
  } finally { await rm(dir, { recursive: true, force: true }); }
 });
 it("frames large timeline metadata without mixing it into source bytes", async () => {
  const metadata = { operation: "inspect_timeline_archive", text: "x".repeat(12_000) }, source = Buffer.from("archive bytes");
  const framed = frameTimelineInspection(metadata, Readable.from([source.subarray(0, 3), source.subarray(3)]));
  const parts: Buffer[] = []; for await (const chunk of framed.stream) parts.push(Buffer.from(chunk));
  const wire = Buffer.concat(parts), length = wire.readUInt32BE(0);
  expect(length).toBe(framed.metadataBytes);
  expect(length).toBeGreaterThan(4096);
  expect(JSON.parse(wire.subarray(4, 4 + length).toString("utf8"))).toEqual(metadata);
  expect(wire.subarray(4 + length)).toEqual(source);
  expect(() => frameTimelineInspection({ value: "x".repeat(1024 * 1024) }, Readable.from([]))).toThrow("metadata exceeds");
 });
});
