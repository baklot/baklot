import { renderFrames, selectComposition } from "@remotion/renderer";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ShotId } from "../../core/src/domain.ts";
import type { AssemblyRequest } from "../../core/src/ports.ts";
import {
  COMPOSITION_ID,
  RemotionAssembler,
  buildCompositionProps,
  buildTimeline,
  getRemotionRootPath,
  probeFrameCount,
} from "../src/index.ts";
import { bundleInSubprocess } from "../src/bundle-subprocess.ts";
import { TestArtifactStore } from "./test-store.ts";

const props = (background: string, label: string) => ({ background, foreground: "#ffffff", label });

async function renderPngFrames(
  serveUrl: string,
  inputProps: Record<string, unknown>,
  frameRange: readonly [number, number],
): Promise<Buffer[]> {
  const composition = await selectComposition({
    serveUrl,
    id: COMPOSITION_ID,
    inputProps,
    timeoutInMilliseconds: 120000,
  });
  const frames: Buffer[] = [];
  await renderFrames({
    composition,
    serveUrl,
    inputProps,
    frameRange: [...frameRange],
    imageFormat: "png",
    outputDir: null,
    onFrameBuffer: (buffer) => { frames.push(buffer); },
    onStart: () => { },
    onFrameUpdate: () => { },
    concurrency: 1,
    timeoutInMilliseconds: 120000,
  });
  return frames;
}

async function decodedPngFrameHashes(
  directory: string,
  frames: readonly Buffer[],
): Promise<string[]> {
  await fs.mkdir(directory, { recursive: true });
  await Promise.all(frames.map((frame, index) =>
    fs.writeFile(path.join(directory, `frame-${String(index).padStart(3, "0")}.png`), frame),
  ));
  const process = Bun.spawn(
    [
      "ffmpeg", "-v", "error", "-framerate", "30", "-start_number", "0",
      "-i", path.join(directory, "frame-%03d.png"), "-pix_fmt", "rgba", "-f", "framemd5", "-",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const output = await new Response(process.stdout).text();
  const errors = await new Response(process.stderr).text();
  if ((await process.exited) !== 0) throw new Error(`PNG decode failed: ${errors}`);
  return output.split("\n").filter((line) => line.startsWith("0,")).map((line) => line.split(",").at(-1)!);
}

describe("composed Remotion shots", () => {
  let tmpDir: string;
  let store: TestArtifactStore;

  beforeEach(async () => {
    tmpDir = path.join(process.cwd(), "node_modules", `.tmp-composed-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await fs.mkdir(tmpDir, { recursive: true });
    store = new TestArtifactStore(path.join(tmpDir, "store"));
  });
  afterEach(async () => fs.rm(tmpDir, { recursive: true, force: true }));

  it("renders composed-only and mixed timelines frame-exactly through a dissolve", async () => {
    const composedTimeline = buildTimeline({
      fps: 30,
      shots: [
        { renderKind: "composed", id: "red" as ShotId, targetFrames: 45, handleFrames: 10, compositionId: "color-field", props: props("#b91c1c", "COMPOSED") },
        { renderKind: "composed", id: "blue" as ShotId, targetFrames: 45, handleFrames: 10, compositionId: "color-field", props: props("#1d4ed8", "SHOT") },
      ], defaultTransition: { kind: "dissolve", frames: 10 },
    });
    expect(composedTimeline.ok).toBe(true);
    if (!composedTimeline.ok) return;
    const only = await new RemotionAssembler(store, { timeline: composedTimeline.timeline, maxFramesPerChunk: 30, workDir: path.join(tmpDir, "only"), bundleRoot: path.join(tmpDir, "bundles") }).assemble({
      productionId: "composed-only",
      shots: [
        { renderKind: "composed", shotId: "red" as ShotId, compositionId: "color-field", props: props("#b91c1c", "COMPOSED"), durationInFrames: 45 },
        { renderKind: "composed", shotId: "blue" as ShotId, compositionId: "color-field", props: props("#1d4ed8", "SHOT"), durationInFrames: 45 },
      ], narration: [], music: null, captionsDigest: null, fps: 30, width: 160, height: 120,
    });
    expect(only.kind).toBe("rendered");
    if (only.kind !== "rendered") return;
    expect(only.frames).toBe(composedTimeline.timeline.totalFrames);
    expect(await probeFrameCount((await store.get(only.digest))!.path)).toBe(composedTimeline.timeline.totalFrames);

    const clip = path.join(tmpDir, "clip.mp4");
    await Bun.spawn(["ffmpeg", "-y", "-f", "lavfi", "-i", "color=c=#16a34a:duration=2:size=160x120:rate=30", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip]).exited;
    const video = await store.put(clip, "video/mp4");
    const mixedTimeline = buildTimeline({
      fps: 30,
      shots: [
        { id: "video" as ShotId, targetFrames: 40, handleFrames: 10, digest: video.digest },
        { renderKind: "composed", id: "diagram" as ShotId, targetFrames: 40, handleFrames: 10, compositionId: "color-field", props: props("#7c3aed", "DIAGRAM") },
      ], defaultTransition: { kind: "dissolve", frames: 10 },
    });
    expect(mixedTimeline.ok).toBe(true);
    if (!mixedTimeline.ok) return;
    const mixed = await new RemotionAssembler(store, { timeline: mixedTimeline.timeline, maxFramesPerChunk: 30, workDir: path.join(tmpDir, "mixed"), bundleRoot: path.join(tmpDir, "mixed-bundles") }).assemble({
      productionId: "mixed-composed",
      shots: [
        { shotId: "video" as ShotId, digest: video.digest, inFrame: 0, outFrame: 50 },
        { renderKind: "composed", shotId: "diagram" as ShotId, compositionId: "color-field", props: props("#7c3aed", "DIAGRAM"), durationInFrames: 40 },
      ], narration: [], music: null, captionsDigest: null, fps: 30, width: 160, height: 120,
    });
    expect(mixed.kind).toBe("rendered");
    if (mixed.kind !== "rendered") return;
    expect(mixed.frames).toBe(mixedTimeline.timeline.totalFrames);
    expect(await probeFrameCount((await store.get(mixed.digest))!.path)).toBe(mixedTimeline.timeline.totalFrames);
  }, 180000);

  it("refuses unknown composition ids and malformed props before rendering", () => {
    const unknown = buildTimeline({ fps: 30, shots: [{ renderKind: "composed", id: "unknown" as ShotId, targetFrames: 30, handleFrames: 0, compositionId: "missing", props: props("black", "x") }] });
    expect(unknown.ok).toBe(true);
    if (!unknown.ok) return;
    expect(() => buildCompositionProps({ timeline: unknown.timeline, width: 160, height: 120, shotMediaMap: {} })).toThrow("unknown");
    expect(() => buildCompositionProps({ timeline: unknown.timeline, width: 160, height: 120, shotMediaMap: {} })).toThrow("missing");
    const malformed = buildTimeline({ fps: 30, shots: [{ renderKind: "composed", id: "malformed" as ShotId, targetFrames: 30, handleFrames: 0, compositionId: "color-field", props: { background: "black" } }] });
    expect(malformed.ok).toBe(true);
    if (!malformed.ok) return;
    expect(() => buildCompositionProps({ timeline: malformed.timeline, width: 160, height: 120, shotMediaMap: {} })).toThrow("malformed");
  });

  it("renders identical composition frames whole or across chunk boundaries", async () => {
    const timeline = buildTimeline({ fps: 30, shots: [{ renderKind: "composed", id: "repeat" as ShotId, targetFrames: 90, handleFrames: 0, compositionId: "color-field", props: props("#0f172a", "DETERMINISTIC") }] });
    expect(timeline.ok).toBe(true);
    if (!timeline.ok) return;
    const inputProps = buildCompositionProps({ timeline: timeline.timeline, width: 160, height: 120, shotMediaMap: {}, seed: "composition-frame-proof" });
    const bundle = await bundleInSubprocess({ entryPoint: getRemotionRootPath(), outDir: path.join(tmpDir, "frame-proof-bundle") });
    const whole = await renderPngFrames(bundle.bundleLocation, inputProps as unknown as Record<string, unknown>, [0, 89]);
    const chunked: Buffer[] = [];
    for (const frameRange of [[0, 29], [30, 59], [60, 89]] as const) {
      chunked.push(...await renderPngFrames(
        bundle.bundleLocation,
        inputProps as unknown as Record<string, unknown>,
        frameRange,
      ));
    }
    const wholeHashes = await decodedPngFrameHashes(path.join(tmpDir, "whole-png"), whole);
    const chunkedHashes = await decodedPngFrameHashes(path.join(tmpDir, "chunked-png"), chunked);
    expect(wholeHashes).toHaveLength(timeline.timeline.totalFrames);
    expect(chunkedHashes).toHaveLength(timeline.timeline.totalFrames);
    for (const frame of [29, 30, 31, 59, 60, 61]) expect(chunkedHashes[frame]).toBe(wholeHashes[frame]);
    expect(chunkedHashes).toEqual(wholeHashes);
  }, 180000);
});
