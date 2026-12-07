import { expect, test } from "bun:test";
import { assertMasterMatches } from "../server/canary/delivery/canary.ts";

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
