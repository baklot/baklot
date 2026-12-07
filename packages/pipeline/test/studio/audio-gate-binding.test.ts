import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { ProductionPlanV3 } from "../../../core/src/production-plan-v3.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { buildStudioBindingState } from "../../src/hosted/studio/binding-state.ts";
import { studioDigest, type StudioArtifactSnapshot, type StudioBindingState } from "../../src/hosted/studio/contract.ts";
import { resolveStudioSelector, studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { STUDIO_INSTRUMENTS } from "../../src/hosted/studio/instruments/index.ts";
import { studioProductionVoiceReads } from "../../src/hosted/studio/production-audio.ts";
import { AUDIO_UNIT, clock, FLOW_TAKE_FRAMES, lockIntent, runGate, stateOf, viewOf, writeDocument } from "./fixtures/produce-flow.ts";
import { F3_PRODUCTION_ID, f3Policy, f3Release, seedF3 } from "./fixtures/produce-production.ts";
import { f3Artifacts } from "./parity/perturb.ts";

/**
 * What the audio technical gate's voice check reads, the gate binds (W2-MEASURE), and no more. An instrument's evidence is reused
 * for as long as its gate's binding holds, so a change the check can see has to move the binding, or a pass recorded before the
 * change stands without the check having looked at it. And a change it cannot see must not move it, or a pass goes stale for no
 * reason (a shot added to a production whose narration is as it was). The voice check reads the voice takes and the recordings,
 * the lines the compiled plan voices (production-plan#voice-lines: which are narration, which it requires a take of, and the
 * words each take is measured against) and the recording plan (the recordings it requires).
 */

const release = f3Release();
const voiceCheck = STUDIO_INSTRUMENTS()["audio-duration-transcript-continuity"];
if (voiceCheck === undefined || voiceCheck.kind !== "media") throw new Error("the voice check is not a media instrument");

const stateOfArtifacts = (artifacts: readonly StudioArtifactSnapshot[]): StudioBindingState =>
 buildStudioBindingState({ productionId: F3_PRODUCTION_ID, artifacts, policy: f3Policy(), release });

/** The digest of the audio technical gate's binding, or the reasons it has none. */
function bindingOf(state: StudioBindingState): string {
 const result = studioGateBinding(state, AUDIO_UNIT, "technical", "instrument");
 if (!result.ok) throw new Error(result.reasons.join("; "));
 return studioDigest(result.binding);
}

/** What the voice check sees of a state: its subjects, or why it cannot be measured. */
const seenBy = (state: StudioBindingState): string => studioDigest(voiceCheck.subject(state, AUDIO_UNIT) as unknown as Json);

const F3 = f3Artifacts();
const script = F3.find((artifact) => artifact.artifactId === "script");
if (script === undefined) throw new Error("F3 has no script");

/** F3 with its one narration line saying other words. The script's digest is recomputed, as a write would. */
function withNarration(text: string): StudioArtifactSnapshot[] {
 const content = { ...(script?.content as Record<string, Json>), lines: [{ id: "l1", beatId: "b1", text }] } as Json;
 return F3.map((artifact) => artifact === script ? { ...artifact, content, digest: studioDigest(content) } : artifact);
}

/** F3 with one shot's frame count changed by a frame: the plan recompiles and every later shot starts a frame later, and no line the plan voices has changed. */
function withLongerShot(shotId: string): StudioArtifactSnapshot[] {
 return F3.map((artifact) => {
  if (artifact.artifactId !== `shot-contract/${shotId}`) return artifact;
  const was = artifact.content as Record<string, Json>;
  const content = { ...was, targetFrames: Number(was["targetFrames"]) + 1 } as Json;
  return { ...artifact, content, digest: studioDigest(content) };
 });
}

function recordingPlan(targetSeconds: number): StudioArtifactSnapshot {
 const content: Json = { schemaVersion: 1, recordings: [{ id: "r1", order: 1, segmentId: "s1", where: "The studio", speakerIds: ["narrator"], lineIds: ["l1"], targetSeconds }] };
 return { artifactId: "recording-plan", type: "recording-plan", revision: 1, digest: studioDigest(content), content, inputDigest: null };
}

const made: StudioArtifactSnapshot = { artifactId: "recording/r1/1", type: "recording", revision: 1, digest: studioDigest("recording r1"), content: null, inputDigest: null };
const still: StudioArtifactSnapshot = { artifactId: "shot-still/SH02/1", type: "shot-still", revision: 1, digest: studioDigest("still"), content: null, inputDigest: null };

describe("the audio technical gate binds what its voice check reads", () => {
 const base = stateOfArtifacts(F3);

 test("a recording plan that names a recording not yet made moves the binding, as it changes what the check does", () => {
  const planned = stateOfArtifacts([...F3, recordingPlan(60)]);
  expect(seenBy(planned)).not.toBe(seenBy(base));
  expect(bindingOf(planned)).not.toBe(bindingOf(base));
 });

 test("the narration's words move the binding, with the takes untouched", () => {
  const rewritten = stateOfArtifacts(withNarration("The room is dim."));
  expect(seenBy(rewritten)).not.toBe(seenBy(base));
  expect(bindingOf(rewritten)).not.toBe(bindingOf(base));
 });

 test("a recording's target in the recording plan moves the binding, with the recording untouched", () => {
  const before = stateOfArtifacts([...F3, recordingPlan(60), made]);
  const after = stateOfArtifacts([...F3, recordingPlan(30), made]);
  expect(seenBy(after)).not.toBe(seenBy(before));
  expect(bindingOf(after)).not.toBe(bindingOf(before));
 });

 test("a voice take removed moves the binding", () => {
  const without = stateOfArtifacts(F3.filter((artifact) => artifact.artifactId !== "voice-take/l1/1"));
  expect(seenBy(without)).not.toBe(seenBy(base));
  expect(bindingOf(without)).not.toBe(bindingOf(base));
 });

 test("a change the check cannot see leaves the binding alone: a shot's still", () => {
  const stilled = stateOfArtifacts([...F3, still]);
  expect(seenBy(stilled)).toBe(seenBy(base));
  expect(bindingOf(stilled)).toBe(bindingOf(base));
 });

 test("a change to the plan the check cannot see leaves the binding alone: a shot's frame count, though the plan recompiles", () => {
  const longer = stateOfArtifacts(withLongerShot("SH03"));
  // The compiled plan did change, so a binding to the whole plan would have moved here, and gone stale on every plan edit.
  expect(base.plan.ok && longer.plan.ok && longer.plan.digest !== base.plan.digest).toBe(true);
  expect(seenBy(longer)).toBe(seenBy(base));
  expect(bindingOf(longer)).toBe(bindingOf(base));
 });

 test("production-plan#voice-lines lists each line the plan voices by id, moves with its words, and is unavailable while the plan does not compile", () => {
  const entries = (state: StudioBindingState) => {
   const resolved = resolveStudioSelector(state, "production-plan#voice-lines", {});
   if ("unavailable" in resolved) throw new Error(resolved.unavailable);
   return resolved.entries;
  };
  expect(entries(base).map((entry) => entry.id)).toEqual(["l1"]);
  expect(entries(stateOfArtifacts(withNarration("The room is dim."))).map((entry) => entry.digest)).not.toEqual(entries(base).map((entry) => entry.digest));
  expect(entries(stateOfArtifacts(withLongerShot("SH03")))).toEqual(entries(base));
  const broken = F3.map((artifact) => artifact === script ? { ...artifact, content: { ...(script.content as Record<string, Json>), lines: [] } as Json } : artifact);
  expect(resolveStudioSelector(stateOfArtifacts(broken), "production-plan#voice-lines", {})).toHaveProperty("unavailable");
 });

 test("the gate has no binding while the plan does not compile, so no earlier pass is read as current", () => {
  const broken = F3.map((artifact) => artifact === script ? { ...artifact, content: { ...(script.content as Record<string, Json>), lines: [] } as Json } : artifact);
  const result = studioGateBinding(stateOfArtifacts(broken), AUDIO_UNIT, "technical", "instrument");
  expect(result.ok).toBe(false);
  expect(result.ok ? "" : result.reasons.join("; ")).toContain("production-plan does not compile");
 });
});

describe("what the voice check reads of a plan", () => {
 const shot = (id: string, audio: unknown) => ({ id, sceneId: "a", targetFrames: 120, performance: { audio } });
 const plan = {
  fps: 24,
  shots: [shot("one", { mode: "none" }), shot("two", { mode: "dialogue", dialogue: [{ id: "d1", speakerId: "c1", text: "Hello there.", language: "en" }] })],
  narration: [{ id: "n1", speakerId: "narrator", text: "The room is quiet.", placement: { shotId: "one", offsetFrames: 12 } }],
 } as unknown as ProductionPlanV3;

 test("narration first, then each shot's dialogue, each with its words, and only narration marked as narration", () => {
  expect(studioProductionVoiceReads(plan)).toEqual([
   { id: "n1", narrated: true, text: "The room is quiet.", speakerId: "narrator" },
   { id: "d1", narrated: false, text: "Hello there.", speakerId: "c1" },
  ]);
 });

 test("nothing else of the plan is in it: a shot's frame count, a language or a placement does not change what is read", () => {
  const changed = {
   ...plan,
   shots: [shot("one", { mode: "none" }), { ...shot("two", { mode: "dialogue", dialogue: [{ id: "d1", speakerId: "c1", text: "Hello there.", language: "fr" }] }), targetFrames: 240 }],
   narration: [{ id: "n1", speakerId: "narrator", text: "The room is quiet.", placement: { shotId: "one", offsetFrames: 30 } }],
  } as unknown as ProductionPlanV3;
  expect(studioProductionVoiceReads(changed)).toEqual(studioProductionVoiceReads(plan));
 });

 test("who says a line is in it: the voice check compares each take with its speaker's voice, so a changed speaker moves what is read", () => {
  const reassigned = {
   ...plan,
   shots: [shot("one", { mode: "none" }), shot("two", { mode: "dialogue", dialogue: [{ id: "d1", speakerId: "c2", text: "Hello there.", language: "en" }] })],
  } as unknown as ProductionPlanV3;
  expect(studioProductionVoiceReads(reassigned)).not.toEqual(studioProductionVoiceReads(plan));
  expect(studioProductionVoiceReads(reassigned).map((read) => read.speakerId)).toEqual(["narrator", "c2"]);
 });
});

const MEASURES = { medium: "photoreal", renderStyle: "natural light", forbidText: false, clauses: [], tracks: [] };

test("a pass recorded on the audio technical gate before the narration changed is stale after it, and the voice takes are as they were", async () => {
 const db = new MemoryStateDatabase();
 const seeded = await seedF3(db, { clock, generatedTakeFrames: FLOW_TAKE_FRAMES, generatedMeasures: MEASURES });
 await lockIntent(db, seeded.release);
 const status = async (): Promise<string | undefined> => {
  const view = await viewOf(db, seeded.release);
  const unit = view.graph?.stations.flatMap((station) => station.units).find((item) => item.id === AUDIO_UNIT.id);
  return unit?.gates.find((gate) => gate.id === "technical")?.status;
 };
 await runGate(db, seeded.release, AUDIO_UNIT, "technical", "instrument");
 expect(await status()).toBe("passed");
 const current = (await stateOf(db, seeded.release)).artifacts.get("script");
 await writeDocument(db, "script", "script", { ...(current?.content as Record<string, Json>), lines: [{ id: "l1", beatId: "b1", text: "The room is dim." }] }, "New narration words");
 expect(await status()).toBe("stale");
}, 120_000);
