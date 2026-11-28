import { describe, expect, test } from "bun:test";
import { IsolatedMediaClient } from "../../../bridge/src/isolated-media.ts";
import type { ArtifactDigest } from "../../../core/src/domain.ts";
import type { ArtifactStore } from "../../../core/src/ports.ts";
import { seedAudioDocuments } from "../../../../apps/studio/proof/fixtures/l-ij-audio.ts";
import { studioMeasurePortOf } from "../../../../apps/studio/server/measure-port.ts";
import { studioModelPortOf } from "../../../../apps/studio/server/model-port.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent } from "../../src/hosted/studio/audio/consent.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioArtifactRevisionPath } from "../../src/hosted/studio/contract.ts";
import { recompileStudioPlan } from "../../src/hosted/studio/controller.ts";
import { writeStudioLayerArtifacts } from "../../src/hosted/studio/scope-store.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { assertAgentWorkFenceInTransaction, type AgentWorkLease, type StudioAgentInputFence } from "../../src/hosted/studio/agent-work.ts";
import { readStageSourceFence } from "../../src/hosted/studio/stage-calls.ts";
import { audioRecordingFixture, AUDIO_CLOCK, AUDIO_NOW } from "./fixtures/audio-recording.ts";

describe("recording consent at worker boundaries", () => {
 test("effective layered cast resolves to its recorded sources without permitting unknown lineage", async () => {
  const w = await audioRecordingFixture({ locked: false });
  try {
   await seedAudioDocuments(w.db, w.address);
   await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
    layer: { kind: "project", projectId: "own" }, artifactId: "cast", type: "cast", baseRevision: null,
    content: { schemaVersion: 1, members: [{ role: "known_person", id: "other", name: "Other Guest", personId: "other-person", rightsRequired: { likeness: false, voice: true } }] },
    author: w.person, origin: "human_edit", summary: "A project cast member.",
   }], { clock: AUDIO_CLOCK });
   const compiled = await recompileStudioPlan(w.db, w.address, { clock: AUDIO_CLOCK });
   expect(compiled.failures).toEqual([]);
   const plan = await readStudioArtifact(w.db, { ...w.address, artifactId: "production-plan" });
   const cast = await readStudioArtifact(w.db, { ...w.address, artifactId: "cast" });
   if (!plan || !cast || !plan.revision.inputs) throw new Error("compiled plan or cast missing");
   const effectiveCast = plan.revision.inputs.find((input) => input.artifactId === "cast");
   expect(effectiveCast?.digest).not.toBe(cast.revision.digest);
   const scope = { refs: [{ artifactId: "production-plan", revision: plan.revision.revision, digest: plan.revision.digest }], digests: [] };
   const snapshot = await captureStudioAudioConsent(w.db, w.address);
   const at = new Date(AUDIO_NOW).toISOString();
   expect(await studioAudioReviewConsent(w.db, w.address, at, snapshot, scope)).toEqual({ covered: true });
   await w.db.transaction(async (tx) => tx.set(studioArtifactRevisionPath(w.address.accountId, w.address.productionId, "production-plan", plan.revision.revision), {
    ...plan.revision, inputs: plan.revision.inputs!.map((input) => input.artifactId === "cast" ? { ...input, digest: `sha256:${"a".repeat(64)}` } : input),
   }));
   expect(await studioAudioReviewConsent(w.db, w.address, at, snapshot, scope)).toEqual({ covered: false, reason: "rights_missing", withdrawnAt: null });
  } finally { await w.close(); }
 });

 test("a withdrawn take fails the connected and hosted agent send fence", async () => {
  const w = await audioRecordingFixture();
  try {
   await w.grant();
   const added = await addStudioRecording(w.rt, w.address, w.input);
   const file = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
   const snapshot = await captureStudioAudioConsent(w.db, w.address);
   const source = await readStageSourceFence(w.db, w.address, null);
   const fence: StudioAgentInputFence = { productionId: w.address.productionId, workId: `work_${"a".repeat(64)}`, source, heads: [], commissionDigest: null, notesHeadDigest: "unused", notesStage: "voice", candidate: null, provenance: [], consent: { snapshot, scope: { refs: [file], digests: [] } } };
   const lease: AgentWorkLease = { owner: "assistant:test", claimId: "test", epoch: 1, expiresAtMs: AUDIO_NOW + 60_000, workEpoch: null };
   await expect(w.db.transaction((tx) => assertAgentWorkFenceInTransaction(tx, w.rt, w.address, fence, lease))).rejects.toThrow("work not found");
   await w.withdraw();
   await expect(w.db.transaction((tx) => assertAgentWorkFenceInTransaction(tx, w.rt, w.address, fence, lease))).rejects.toThrow("binding_moved");
  } finally { await w.close(); }
 });

 test("measurement does not dispatch a recording to its worker after withdrawal", async () => {
  const w = await audioRecordingFixture();
  try {
   await w.grant();
   const added = await addStudioRecording(w.rt, w.address, w.input);
   const file = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
   let calls = 0;
   const port = studioMeasurePortOf({ db: w.db, media: w.store, clock: AUDIO_CLOCK, maxClockSkewMs: 1000,
    worker: { async measure(request) { calls++; return { kind: "measure", operation: request.operation, skipped: [], checks: [] }; } },
    model: { port: studioModelPortOf(() => { throw new Error("model not expected"); }), keys: async () => null },
   });
   const request = { operation: "audio_duration", subject: { medium: "audio" as const, files: [{ role: "take", label: "recording", digest: file.digest, ref: file }], input: {}, documents: [] }, checks: [], judge: null, scope: { address: w.address, step: "recording" } };
   expect(await port.measure(request)).toEqual({ checks: [] });
   expect(calls).toBe(1);
   await w.withdraw();
   expect(await port.measure(request)).toHaveProperty("unavailable");
   expect(calls).toBe(1);
  } finally { await w.close(); }
 });

 test("decoder authorization runs before a raw input is fetched", async () => {
  let reads = 0;
  const store: ArtifactStore = {
   async get() { reads++; throw new Error("raw input read"); }, async verify() { return false; }, async put() { throw new Error("unexpected output"); },
  };
  const client = new IsolatedMediaClient(store);
  const boundary = { async authorize() { throw new Error("consent withdrawn"); }, signal() { return new AbortController().signal; } };
  const digest = `sha256:${"a".repeat(64)}` as ArtifactDigest;
  await expect(client.transcribe({ sourceDigest: digest, mediaType: "audio/wav", measuredSourceDurationMs: 1000 }, store, boundary)).rejects.toThrow("consent withdrawn");
  await expect(client.reviewMedia({ sourceDigest: digest, programMediaType: "audio/wav", rate: null, windows: [] }, store, boundary)).rejects.toThrow("consent withdrawn");
  expect(reads).toBe(0);
 });
});
