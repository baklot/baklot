import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import control from "../../../../manifests/studio-controls/fixtures/audio-cohesion-subject.json";
import { soundMeasureOperations } from "../../../bridge/inspection-worker/measure-sound-ops.ts";
import type { MeasureContext, MeasureTool } from "../../../bridge/inspection-worker/measure-kit.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import type { StudioArtifactSnapshot, StudioBindingState } from "../../src/hosted/studio/contract.ts";
import { STUDIO_INSTRUMENTS } from "../../src/hosted/studio/instruments/index.ts";
import { mixCohesionInputSchema, SOUND_OPERATIONS } from "../../src/hosted/studio/instruments/media/sound-input.ts";
import type { StudioMediaInstrumentEntry } from "../../src/hosted/studio/instruments/index.ts";
import type { StudioMeasured, StudioMeasurePort } from "../../src/hosted/studio/instruments/media/port.ts";

const digest = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}`;
const doc = (artifactId: string, type: StudioArtifactSnapshot["type"], content: unknown): StudioArtifactSnapshot => ({
 artifactId, type, revision: 1, digest: digest(100), content: JSON.parse(JSON.stringify(content)), inputDigest: null,
});
const media = (id: string, n: number): StudioArtifactSnapshot => ({ artifactId: id, type: id === "program-mix" ? "program-mix" : "recording", revision: 1, digest: digest(n), content: null, inputDigest: null });

function binding(relation: "j_cut" | "l_cut") {
 const files = control.recordings.map((recording, index) => media(`recording/${recording.id}/1`, index + 1));
 const placements = control.recordings.map((recording, index) => ({
  kind: "voice", digest: files[index]!.digest,
  startFrame: recording.startFrame, durationInFrames: recording.durationInFrames, sourceInFrame: recording.sourceInFrame,
  volume: 1, duckTo: 1, fadeInFrames: 0, fadeOutFrames: 0
 }));
 const captionInput = placements.map(({ digest: value, startFrame, durationInFrames }) => ({ digest: value, durationInFrames, startFrame }));
 const captionDigest = `sha256:${createHash("sha256").update(JSON.stringify(captionInput)).digest("hex")}`;
 const transition = { from: "R01", to: "R02", method: "dissolve", frames: 30, audioRelation: relation };
 const timeline = { schemaVersion: 1, fps: control.fps, items: files.map((file, index) => ({ kind: "passage", passageId: control.recordings[index]!.id, digest: file.digest, durationInFrames: 180 })), transitions: [transition] };
 const decision = {
  schemaVersion: 2, takes: files.map((file) => ({ digest: file.digest, inFrame: 0, outFrame: 180 })),
  transitions: [{ ...transition, from: files[0]!.digest, to: files[1]!.digest }], placements, intentionalSilences: [], duckRampFrames: 1,
  captionTimingSource: { source: "narration_cues", digest: captionDigest }
 };
 const transcripts = control.recordings.map((recording, index) => doc(`transcript/${recording.id}`, "transcript", {
  schemaVersion: 1, recordingId: recording.id, recording: { artifactId: files[index]!.artifactId, revision: 1, digest: files[index]!.digest },
  text: recording.words.map((word) => word.text).join(" "), words: recording.words,
 }));
 const artifacts = [media("program-mix", 51), ...files, ...transcripts, doc("timeline", "timeline", timeline), doc("edit-decision", "edit-decision", decision)];
 return {
  medium: "audio", plan: { ok: false, failures: [] }, audioPlan: { ok: true, plan: { recordings: control.recordings.map((recording) => ({ id: recording.id, speakerIds: [recording.speakerId] })) } },
  artifacts: new Map(artifacts.map((artifact) => [artifact.artifactId, artifact]))
 } as unknown as StudioBindingState;
}

/** Eleven seconds of 16-bit mono PCM; the fake decoder supplies it, while the real worker scores fake recognizer words. */
function wav(): Buffer {
 const rate = 8000, size = rate * 11 * 2, data = Buffer.alloc(44 + size);
 data.write("RIFF", 0); data.writeUInt32LE(36 + size, 4); data.write("WAVEfmt ", 8);
 data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
 data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 2, 28); data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
 data.write("data", 36); data.writeUInt32LE(size, 40);
 return data;
}

describe("sound-only cohesion subjects", () => {
 for (const relation of ["j_cut", "l_cut"] as const) {
  test(`${relation} scores exactly the retained transcript words through the worker`, async () => {
   const instrument = STUDIO_INSTRUMENTS["audio-cohesion-rendered-mix"] as StudioMediaInstrumentEntry;
   const built = instrument.subject(binding(relation), { kind: "audio", id: "audio", params: {} });
   if ("unavailable" in built) throw new Error(built.unavailable);
   const subject = built.subjects[0]!;
   const input = mixCohesionInputSchema.parse(subject.input);
   expect(input.totalFrames).toBe(330);
   const directory = mkdtempSync(join(tmpdir(), "audio-subject-"));
   try {
    const path = join(directory, "mix.wav");
    writeFileSync(path, wav());
    for (const sample of control.controls) {
     const heard = sample.heard.map((word) => ({ ...word, probability: 1, voiced: true }));
     const operation = soundMeasureOperations({ transcribe: async () => ({ words: heard, version: "fixture" }) })[SOUND_OPERATIONS.mixCohesion]!;
     const port: StudioMeasurePort = {
      async measure(request): Promise<StudioMeasured> {
       expect(request.operation).toBe(SOUND_OPERATIONS.mixCohesion);
       const file = { ...request.subject.files[0]!, path, name: "mix.wav", bytes: 1, mediaType: "audio/wav" };
       const tool = Object.assign(async () => ({ tool: { id: "ffmpeg", version: "fixture" }, argv: [], stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0, outputs: { output: path }, line: "fixture decode" }), { bind() { } }) as MeasureTool;
       const context: MeasureContext = {
        operation: request.operation, input: request.subject.input, checks: request.checks, documents: request.subject.documents,
        files: [file], file: () => file, directory, tool, ranAt: "2026-11-24T12:00:00Z", models: "local"
       };
       return { checks: await operation(context) } as StudioMeasured;
      }
     };
     const outcome = await instrument.operation(subject, { measure: port, checks: ["lines"], judge: null });
     if ("unavailable" in outcome) throw new Error(outcome.unavailable);
     expect(outcome.checks[0]).toMatchObject(sample.expect === "pass" ? { check: "lines", result: "pass", reasons: [] } : { check: "lines", result: "fail", reasons: ["reason" in sample ? sample.reason : undefined] });
    }
    expect(input.speech).toEqual(control.expectedSpeech);
   } finally { rmSync(directory, { recursive: true, force: true }); }
  });
 }
});

test("cohesion holds for untimed transcript text but accepts a genuinely silent recording", () => {
 const instrument = STUDIO_INSTRUMENTS["audio-cohesion-rendered-mix"] as StudioMediaInstrumentEntry;
 const state = binding("j_cut"), transcript = state.artifacts.get("transcript/R01")!;
 const input = transcript.content as Record<string, Json>;
 const artifacts = new Map(state.artifacts);
 artifacts.set(transcript.artifactId, { ...transcript, content: { ...input, words: [] } } as StudioArtifactSnapshot);
 const unit = { kind: "audio", id: "audio", params: {} } as const;
 expect(instrument.subject({ ...state, artifacts }, unit)).toEqual({ unavailable: "the words of recording R01 have no timings" });
 artifacts.set(transcript.artifactId, { ...transcript, content: { ...input, words: [], text: "" } } as StudioArtifactSnapshot);
 const silent = instrument.subject({ ...state, artifacts }, unit);
 if ("unavailable" in silent) throw new Error(silent.unavailable);
 expect(mixCohesionInputSchema.parse(silent.subjects[0]!.input).speech).toEqual(control.expectedSpeech.slice(1));
});

test("the authored hand-over is excused from talk-over only: the first speaker is still required to be heard through it", async () => {
 const instrument = STUDIO_INSTRUMENTS["audio-cohesion-rendered-mix"] as StudioMediaInstrumentEntry;
 const built = instrument.subject(binding("j_cut"), { kind: "audio", id: "audio", params: {} });
 if ("unavailable" in built) throw new Error(built.unavailable);
 const subject = built.subjects[0]!;
 const input = mixCohesionInputSchema.parse(subject.input);
 // The first line is audible through its whole span, and stands excused from the next voice from where it begins.
 expect(input.speech[0]).toMatchObject({ id: "R01", startFrame: 0, endFrame: 180, handoverFrame: 150 });
 expect(input.speech[1]).toMatchObject({ id: "R02", startFrame: 150 });
 const directory = mkdtempSync(join(tmpdir(), "audio-subject-"));
 try {
  const path = join(directory, "mix.wav");
  writeFileSync(path, wav());
  const talkOver = async (value: unknown) => {
   const operation = soundMeasureOperations({ transcribe: async () => ({ words: [], version: "fixture" }) })[SOUND_OPERATIONS.mixCohesion]!;
   const file = { ...subject.files[0]!, path, name: "mix.wav", bytes: 1, mediaType: "audio/wav" };
   const tool = Object.assign(async () => ({ tool: { id: "ffmpeg", version: "fixture" }, argv: [], stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0, outputs: { output: path }, line: "fixture decode" }), { bind() { } }) as MeasureTool;
   const context: MeasureContext = { operation: SOUND_OPERATIONS.mixCohesion, input: value, checks: ["talk_over"], documents: subject.documents, files: [file], file: () => file, directory, tool, ranAt: "2026-11-24T12:00:00Z", models: "local" };
   return (await operation(context) as readonly object[])[0]!;
  };
  expect(await talkOver(subject.input)).toMatchObject({ check: "talk_over", result: "pass" });
  // Without the stated hand-over the same audible overlap is two voices talking at once.
  const unexcused = { ...input, speech: input.speech.map(({ handoverFrame: _handover, ...line }) => line) };
  expect(await talkOver(unexcused)).toMatchObject({ check: "talk_over", result: "fail", reasons: ["talk_over"] });
 } finally { rmSync(directory, { recursive: true, force: true }); }
});
