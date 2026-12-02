import { spawn } from "node:child_process";
import { expect, spyOn, test } from "bun:test";
import { localInspectionRunner } from "../../../packages/bridge/src/local-inspection.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { assertMasterMatches, runDeliveryCanary } from "../server/canary/delivery/canary.ts";
import { startStudioLocalStack } from "../server/local-stack.ts";
import { localStudioMediaStorage } from "../server/media-runtime.ts";
import { testBundleDirectory } from "./bundle.ts";

test("the delivery canary makes a picture master and a sound master from its committed seeds, each matching its specification", async () => {
  // The local stack's inspection spawn is the lane's (it lets the host decoder run its review tools).
  const stack = await startStudioLocalStack({ db: new MemoryStateDatabase(), bundleDir: await testBundleDirectory(), clock: { now: () => Date.now() }, inspectionSpawn: spawn });
  const printed: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => { printed.push(args.map(String).join(" ")); });
  try {
    const storage = localStudioMediaStorage(stack.deps.media!)!;
    expect(await runDeliveryCanary("https://inspection.local.test", { localRunner: localInspectionRunner(storage.inspectionRunner) })).toBe(0);
  } finally {
    log.mockRestore();
    await stack.close();
  }
  // Beside the two masters, the line says the audit export of each seed was built in memory and every file it names matched.
  expect(printed.filter((line) => line.includes('"event":"studio_delivery_canary"')).map((line) => JSON.parse(line))).toEqual([{ event: "studio_delivery_canary", picture: "pass", sound: "pass", export: "pass" }]);
}, 300_000);

const loudness = { targetLufs: -20, toleranceLu: 1.5, maxLoudnessRangeLu: 6, maxTruePeakDbfs: -3 };
const pictureSpec = { container: "mp4", codec: "h264", raster: { width: 1280, height: 720 }, fps: 30, audio: { codec: "aac", sampleRate: 48000, channels: 2 }, captionFormat: "webvtt", loudness };
const pictureFacts = { integratedLufs: -20, loudnessRangeLu: 2, truePeakDbfs: -5, container: "mp4", videoCodec: "h264", width: 1280, height: 720, fps: 30, audioCodec: "aac", sampleRate: 48000, channels: 2 };
const soundSpec = { container: "m4a", codec: "aac", sampleRate: 48000, channels: 2, transcript: "webvtt", chapters: "json", loudness };
const soundFacts = { integratedLufs: -19.5, loudnessRangeLu: 2, truePeakDbfs: -5, container: "m4a", audioCodec: "aac", sampleRate: 48000, channels: 2 };

test("the canary refuses a master that differs from its specification, each way a master can differ", () => {
  assertMasterMatches("picture", pictureSpec, pictureFacts, [{ kind: "captions" }]);
  assertMasterMatches("sound", soundSpec, soundFacts, [{ kind: "transcript" }, { kind: "chapters" }]);
  assertMasterMatches("sound", { ...soundSpec, transcript: "none", chapters: "none" }, soundFacts, []);
  const picture = (facts: Record<string, unknown>, files: readonly { kind: string }[] = [{ kind: "captions" }]) => () => assertMasterMatches("picture", pictureSpec, { ...pictureFacts, ...facts }, files);
  const sound = (facts: Record<string, unknown>, files: readonly { kind: string }[] = [{ kind: "transcript" }, { kind: "chapters" }]) => () => assertMasterMatches("sound", soundSpec, { ...soundFacts, ...facts }, files);
  expect(picture({ integratedLufs: -17 })).toThrow("loudness");
  expect(picture({ loudnessRangeLu: 7 })).toThrow("loudness range");
  expect(picture({ truePeakDbfs: -1 })).toThrow("true peak");
  expect(picture({ container: "mov" })).toThrow("container");
  expect(picture({ videoCodec: "hevc" })).toThrow("picture master differs");
  expect(picture({ width: 1920 })).toThrow("picture master differs");
  expect(picture({ fps: 24 })).toThrow("picture master differs");
  expect(picture({ sampleRate: 44100 })).toThrow("audio differs");
  expect(picture({}, [])).toThrow("no captions");
  expect(sound({ audioCodec: "mp3" })).toThrow("sound master differs");
  expect(sound({ sampleRate: 44100 })).toThrow("sound master differs");
  expect(sound({ channels: 1 })).toThrow("sound master differs");
  expect(sound({}, [{ kind: "chapters" }])).toThrow("no transcript");
  expect(sound({}, [{ kind: "transcript" }])).toThrow("no chapters");
});
