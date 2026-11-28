import { describe, expect, test } from "bun:test";
import { validateProductionPlanAudioV1 } from "../../../core/src/production-plan-audio-v1.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { studioDigest, type StudioBindingState } from "../../src/hosted/studio/contract.ts";
import { compileStudioAudioPlan } from "../../src/hosted/studio/plan-compile-audio.ts";
import type { StudioCompileDocument } from "../../src/hosted/studio/plan-compile.ts";
import { recordingOf, studioAudioLinesOf, studioAudioPlanOf, studioAudioRecordingsInOrder, studioAudioSpeakersOf } from "../../src/hosted/studio/audio/plan.ts";
import { f1Documents, f1Policy, F1_PRODUCTION_ID } from "./fixtures/synthetic-production.ts";

function documents(): StudioCompileDocument[] {
  const originals = f1Documents().filter((doc) => doc.type === "brief" || doc.type === "canon");
  const extra: { artifactId: string; type: StudioCompileDocument["type"]; content: Json }[] = [
    { artifactId: "constraints", type: "constraints", content: { schemaVersion: 1, timebase: { kind: "audio", sampleRate: 48000, envelope: { minSamples: 48000, maxSamples: 3000000 } }, prohibitions: [{ kind: "text", detail: "No advertising." }], rightsRequirements: [] } },
    { artifactId: "cast", type: "cast", content: { schemaVersion: 1, members: [
      { id: "narrator", name: "Narrator", role: "narrator", voiceId: "narrator-voice" },
      { id: "host", name: "Host", role: "known_person", personId: "host-person", rightsRequired: { likeness: false, voice: true } },
      { id: "guest", name: "Guest", role: "known_person", personId: "guest-person", rightsRequired: { likeness: false, voice: true } }
    ] } },
    { artifactId: "script", type: "script", content: { schemaVersion: 1, scenes: [
      { id: "s1", heading: "Opening", argumentPurpose: "Open the conversation.", beatIds: ["b1"] },
      { id: "s2", heading: "Discussion", argumentPurpose: "Continue the conversation.", beatIds: ["b2"] }
    ], lines: [{ id: "l1", beatId: "b1", text: "First line." }, { id: "l2", beatId: "b2", text: "Second line." }] } },
    { artifactId: "voice-direction", type: "voice-direction", content: { schemaVersion: 1, lines: [{ lineId: "l1", speakerId: "host" }, { lineId: "l2", speakerId: "guest" }] } },
    { artifactId: "recording-plan", type: "recording-plan", content: { schemaVersion: 1, recordings: [
      { id: "r2", order: 2, segmentId: "s2", where: "Remote", speakerIds: ["guest"], lineIds: ["l2"], targetSeconds: 20.25 },
      { id: "r1", order: 1, segmentId: "s1", where: "Studio", speakerIds: ["host"], lineIds: ["l1"], targetSeconds: 10 }
    ] } },
    { artifactId: "deliverables", type: "deliverables", content: { schemaVersion: 1, outputs: { "audio/master": { kind: "sound", mixTarget: "stereo" } } } },
  ];
  return [...originals, ...extra.map((doc) => ({ ...doc, revision: 1, digest: studioDigest(doc.content) }))];
}

function mutate(id: string, change: (doc: Record<string, unknown>) => void): StudioCompileDocument[] {
  return documents().map((doc) => {
    if (doc.artifactId !== id) return doc;
    const content = structuredClone(doc.content) as Record<string, unknown>;
    change(content);
    return { ...doc, content: content as Json, digest: studioDigest(content) };
  });
}
function recordings(doc: Record<string, unknown>): Record<string, unknown>[] { return doc.recordings as Record<string, unknown>[]; }
function refusal(input: StudioCompileDocument[], artifactId: string, field: string, reason: string): void {
  const before = JSON.stringify(input);
  const result = compileStudioAudioPlan(input);
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("expected a refused compile");
  expect(result.failures).toContainEqual({ artifactId, field, reason });
  expect(JSON.stringify(input)).toBe(before);
}
function withGuestId(docs: StudioCompileDocument[], id: string): StudioCompileDocument[] {
  return docs.map((doc) => {
    if (!["cast", "voice-direction", "recording-plan"].includes(doc.artifactId)) return doc;
    const content = structuredClone(doc.content) as Record<string, unknown>;
    if (doc.artifactId === "cast") (content.members as Record<string, unknown>[])[2]!.id = id;
    if (doc.artifactId === "voice-direction") (content.lines as Record<string, unknown>[])[1]!.speakerId = id;
    if (doc.artifactId === "recording-plan") recordings(content)[0]!.speakerIds = [id];
    return { ...doc, content: content as Json, digest: studioDigest(content) };
  });
}

describe("sound-only plan compile", () => {
  test("compiles a deterministic audio plan in recording and script order", () => {
    const docs = documents();
    const result = compileStudioAudioPlan(docs);
    if (!result.ok) throw new Error(JSON.stringify(result.failures));
    expect(validateProductionPlanAudioV1(result.plan).valid).toBe(true);
    expect(result.plan.recordings.map(({ id, targetSamples }) => [id, targetSamples])).toEqual([["r1", 480000], ["r2", 972000]]);
    expect(result.plan.lines.map(({ id, recordingId, speakerId }) => [id, recordingId, speakerId])).toEqual([["l1", "r1", "host"], ["l2", "r2", "guest"]]);
    expect(result.plan.prohibitions).toEqual([{ kind: "text", scope: "production", detail: "No advertising." }]);
    expect(result.plan.cast.find((member) => member.id === "host")).toEqual({ id: "host", name: "Host", role: "known_person", personId: "host-person" });
    expect(result.plan.contractDocuments.map((doc) => doc.artifactId)).toEqual(result.inputs.map((doc) => doc.artifactId));
    expect(result.digest).toBe(studioDigest(result.plan));
    const reversed = compileStudioAudioPlan([...docs].reverse());
    expect(reversed).toEqual(result);
  });
  test("plan helpers preserve script order and refuse to drop an unknown speaker", () => {
    const result = compileStudioAudioPlan(documents());
    if (!result.ok) throw new Error(JSON.stringify(result.failures));
    const state: StudioBindingState = {
      productionId: F1_PRODUCTION_ID, artifacts: new Map(), policy: f1Policy(), release: null,
      plan: { ok: false, failures: [] }, shotContracts: new Map(),
      audioPlan: { ok: true, plan: result.plan, digest: result.digest },
    };
    expect(studioAudioPlanOf(state)).toEqual(result.plan);
    expect(studioAudioPlanOf({ ...state, audioPlan: { ok: false, failures: [] } })).toBeNull();
    expect(studioAudioRecordingsInOrder(result.plan).map((recording) => recording.id)).toEqual(["r1", "r2"]);
    const first = recordingOf(result.plan, "r1");
    if (first === null) throw new Error("missing recording");
    expect(recordingOf(result.plan, "missing")).toBeNull();
    expect(studioAudioLinesOf(result.plan, "r1").map((line) => line.id)).toEqual(["l1"]);
    expect(studioAudioSpeakersOf(result.plan, first)).toEqual([{ id: "host", name: "Host", role: "known_person", personId: "host-person" }]);
    expect(() => studioAudioSpeakersOf(result.plan, { ...first, speakerIds: ["missing"] })).toThrow();
  });
  test("a missing deliverables document compiles and leaves an empty list for preflight", () => {
    const result = compileStudioAudioPlan(documents().filter((doc) => doc.type !== "deliverables"));
    if (!result.ok) throw new Error(JSON.stringify(result.failures));
    expect(result.plan.deliverables).toEqual([]);
  });
  test("requires every mandatory document and detects a changed digest", () => {
    const missing = compileStudioAudioPlan(documents().filter((doc) => doc.type !== "recording-plan"));
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.failures).toContainEqual({ field: "recording-plan", reason: "the compile requires a recording-plan document" });
    const broken = documents().map((doc) => doc.artifactId === "script" ? { ...doc, digest: studioDigest("wrong") } : doc);
    refusal(broken, "script", "digest", "does not match the document content");
  });
  test("refuses a picture timebase", () => {
    const picture = f1Documents().find((doc) => doc.type === "constraints")!.content;
    refusal(mutate("constraints", (doc) => { doc.timebase = (picture as Record<string, Json>).timebase; }), "constraints", "timebase.kind", "the audio plan needs a sound timebase: its sample rate places every recording");
  });
  test("refuses an unknown segment", () => {
    refusal(mutate("recording-plan", (doc) => { recordings(doc)[0]!.segmentId = "unknown"; }), "recording-plan", "recordings[0].segmentId", "names no scene of the script");
  });
  test("refuses duplicate recording order with compile wording", () => {
    refusal(mutate("recording-plan", (doc) => { recordings(doc)[1]!.order = 2; }), "recording-plan", "recordings[1].order", "order 2 is used twice");
  });
  test("refuses an unknown recording speaker", () => {
    refusal(mutate("recording-plan", (doc) => { recordings(doc)[0]!.speakerIds = ["unknown"]; }), "recording-plan", "recordings[0].speakerIds[0]", "names no cast member");
  });
  test("refuses recording a narrator instead of a real person", () => {
    refusal(mutate("recording-plan", (doc) => { recordings(doc)[0]!.speakerIds = ["narrator"]; }), "recording-plan", "recordings[0].speakerIds[0]", "is recorded, so it must be a real person whose voice needs consent");
  });
  test("refuses a real person without a voice-rights requirement", () => {
    refusal(mutate("cast", (doc) => { ((doc.members as Record<string, unknown>[])[2]!.rightsRequired as Record<string, unknown>).voice = false; }), "recording-plan", "recordings[0].speakerIds[0]", "is recorded, so it must be a real person whose voice needs consent");
  });
  test("refuses recording identifiers that cannot be written as consent use ids", () => {
    const message = "cannot be used in a consent record: use letters, digits, hyphens and underscores, and keep the id short";
    refusal(mutate("recording-plan", (doc) => { recordings(doc)[0]!.id = "r.2"; }), "recording-plan", "recordings[0].id", message);
    refusal(withGuestId(documents(), "guest.1"), "cast", "cast.members[2].id", message);
  });
  test("refuses a recording and speaker whose combined consent id exceeds the ledger limit", () => {
    const message = "cannot be used in a consent record: use letters, digits, hyphens and underscores, and keep the id short";
    const longRecording = mutate("recording-plan", (doc) => { recordings(doc)[0]!.id = "r".repeat(65); });
    const docs = withGuestId(longRecording, "g".repeat(65));
    refusal(docs, "recording-plan", "recordings[0].id", message);
    refusal(docs, "cast", "cast.members[2].id", message);
  });
  test("refuses a line missing from all recordings", () => {
    refusal(mutate("recording-plan", (doc) => { recordings(doc)[1]!.lineIds = []; }), "script", "lines[0]", "is in no recording of the recording plan");
  });
  test("refuses a line in more than one recording", () => {
    refusal(mutate("recording-plan", (doc) => { recordings(doc)[0]!.lineIds = ["l1", "l2"]; }), "script", "lines[0]", "is in 2 recordings; a line is in exactly one");
  });
  test("refuses a line whose speaker is not in its recording", () => {
    refusal(mutate("voice-direction", (doc) => { (doc.lines as Record<string, unknown>[])[0]!.speakerId = "guest"; }), "voice-direction", "lines[0]", "is spoken by guest, who is not heard in recording r1");
  });
  test("refuses a picture output", () => {
    refusal(mutate("deliverables", (doc) => { doc.outputs = { "video/master": { kind: "picture", aspect: "16:9", resolution: { width: 1920, height: 1080 }, fps: 30 } }; }), "deliverables", "outputs.video/master.kind", "a sound-only production delivers sound only");
  });
  test("refuses a missing narrator", () => {
    refusal(mutate("cast", (doc) => { doc.members = (doc.members as unknown[]).slice(1); }), "cast", "members", "the listening rough needs a narrator's voice to read the plan");
  });
  test("refuses an unvoiced line and an unknown recorded line", () => {
    refusal(mutate("voice-direction", (doc) => { doc.lines = [(doc.lines as unknown[])[1]]; }), "script", "lines[0]", "has no voice direction");
    refusal(mutate("recording-plan", (doc) => { recordings(doc)[0]!.lineIds = ["unknown"]; }), "recording-plan", "recordings[0].lineIds[0]", "names no line of the script");
  });
});
