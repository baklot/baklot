import { describe, expect, test } from "bun:test";
import type { StudioBindingState } from "../../src/hosted/studio/contract.ts";
import { checkEditorialCandidate } from "../../src/hosted/studio/editorial/candidate-check.ts";
import { studioAudioCutRelations, studioAudioFirstCut, type StudioAudioCutRecording } from "../../src/hosted/studio/editorial/audio-cut.ts";
import { checkEditValidityInstrument, editValidityControlInput, editValidityInputOf } from "../../src/hosted/studio/instruments/edit-validity.ts";
import committed from "../../../../manifests/studio-controls/edit-validity-buildtimeline.json";

const digest = (c: string) => `sha256:${c.repeat(64)}`;
const recordings: StudioAudioCutRecording[] = [
 { recordingId: "R01", order: 1, file: { artifactId: "recording/R01/1", revision: 1, digest: digest("a") }, frames: 180 },
 { recordingId: "R02", order: 2, file: { artifactId: "recording/R02/1", revision: 1, digest: digest("b") }, frames: 180 },
];
type Relation = "none" | "continuous_bed" | "j_cut" | "l_cut";

function fixture(relation: Relation) {
 const audioRelation = {
  schemaVersion: 1, id: "R01~R02", from: "R01", to: "R02", intent: "The hand-over.", relation,
  ...(relation === "j_cut" || relation === "l_cut" ? { overlapSamples: 72_000 } : {})
 };
 const artifacts = new Map<string, unknown>([
  ...recordings.map(({ file }) => [file.artifactId, { ...file, type: "recording", content: null }] as const),
  ["recording-set", { content: { schemaVersion: 1, items: recordings.map(({ recordingId, file }) => ({ recordingId, file })) } }],
  ["audio-relation/R01~R02", { content: audioRelation }],
 ]);
 const state = { medium: "audio", audioPlan: { ok: true, plan: { sampleRate: 48_000, recordings: recordings.map(({ recordingId, order }) => ({ id: recordingId, order })) } }, artifacts } as unknown as StudioBindingState;
 const cut = studioAudioFirstCut(recordings, studioAudioCutRelations(state), 30)!;
 return { state, cut };
}

async function candidate(state: StudioBindingState, timeline: unknown, sound: unknown): Promise<readonly string[]> {
 const facts = new Map(recordings.map(({ file }) => [file.digest, { frames: 180, rate: 30, durationSeconds: 6 }] as const));
 return checkEditorialCandidate({ db: {} } as never, { accountId: "account", productionId: "production" }, {
  work: { stageId: "cut", kind: "make", noteIds: [], notesStageId: null }, base: [], answers: [],
  documents: [{ artifactId: "timeline", content: timeline }, { artifactId: "sound-edit", content: sound }],
 } as never, { production: async () => ({ state }), artifact: async () => null, facts: async () => facts } as never);
}

describe("authored sound-only hand-overs", () => {
 for (const relation of ["none", "continuous_bed", "j_cut", "l_cut"] as const) {
  test(`candidate and deciding instrument accept the authored ${relation} transition`, async () => {
   const { state, cut } = fixture(relation);
   expect(await candidate(state, cut.timeline, cut.soundEdit)).toEqual([]);
   const artifacts = new Map(state.artifacts);
   artifacts.set("timeline", { content: cut.timeline } as never);
   artifacts.set("sound-edit", { content: cut.soundEdit } as never);
   const input = editValidityInputOf({ ...state, artifacts });
   expect(input.relations?.[0]).toMatchObject({ relation, overlapFrames: relation === "j_cut" || relation === "l_cut" ? 45 : 0 });
   expect(checkEditValidityInstrument(input, undefined).result).toBe("pass");
  });
 }
 for (const item of [
  { name: "dissolve on none", authored: "none", method: "dissolve", frames: 15, label: "none" },
  { name: "dissolve on continuous bed", authored: "continuous_bed", method: "dissolve", frames: 15, label: "continuous_bed" },
  { name: "zero-frame J-cut", authored: "j_cut", method: "cut", frames: 0, label: "j_cut" },
  { name: "short J-cut", authored: "j_cut", method: "dissolve", frames: 15, label: "j_cut" },
  { name: "long J-cut", authored: "j_cut", method: "dissolve", frames: 60, label: "j_cut" },
  { name: "J-cut labelled as L-cut", authored: "j_cut", method: "dissolve", frames: 45, label: "l_cut" },
  { name: "short L-cut", authored: "l_cut", method: "dissolve", frames: 15, label: "l_cut" },
 ] as const) {
  test(`candidate and deciding instrument refuse ${item.name}`, async () => {
   const { state, cut } = fixture(item.authored);
   const timeline = { ...cut.timeline, transitions: [{ ...cut.timeline.transitions[0]!, method: item.method, frames: item.frames, audioRelation: item.label }] };
   expect(await candidate(state, timeline, cut.soundEdit)).toContain("relation_mismatch");
   const artifacts = new Map(state.artifacts);
   artifacts.set("timeline", { content: timeline } as never);
   artifacts.set("sound-edit", { content: cut.soundEdit } as never);
   const result = checkEditValidityInstrument(editValidityInputOf({ ...state, artifacts }), undefined);
   expect(result.checks.find((check) => check.check === "builds")?.reasons).toContain("gate_failed: builds: Hand-over R01~R02 does not match its authored relation");
  });
 }
});

test("committed sound hand-over controls pass and refuse the named defects", () => {
 const ids = ["sound-cut-valid", "authored-l-cut", "straight-cut-overlaps", "j-cut-with-no-overlap", "j-cut-too-short", "j-cut-wrong-relation"];
 const controls = committed.controls.filter((control) => ids.includes(control.id));
 expect(controls.map((control) => control.id)).toEqual(ids);
 for (const control of controls) {
  const result = checkEditValidityInstrument(editValidityControlInput(control.input), undefined);
  if (control.expect === "pass") expect({ id: control.id, result: result.result }).toEqual({ id: control.id, result: "pass" });
  else expect({ id: control.id, reasons: result.checks.flatMap((check) => check.reasons) }).toEqual({ id: control.id, reasons: expect.arrayContaining(["reason" in control ? control.reason : undefined]) });
 }
});
