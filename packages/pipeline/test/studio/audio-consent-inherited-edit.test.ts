import { describe, expect, test } from "bun:test";
import type { ArtifactRef } from "../../../core/src/studio/common.ts";
import type { StudioRevision } from "../../../core/src/studio/revision.ts";
import { seedAudioDocuments } from "../../../../apps/studio/proof/fixtures/l-ij-audio.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent, studioProviderInputHasRecording, type StudioAudioConsentScope } from "../../src/hosted/studio/audio/consent.ts";
import { readStudioAudioPlanProvenance, studioAudioPlanProvenancePath } from "../../src/hosted/studio/audio/plan-provenance.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioArtifactRevisionPath, studioDigest } from "../../src/hosted/studio/contract.ts";
import { recompileStudioPlan } from "../../src/hosted/studio/controller.ts";
import { readStudioLayerArtifact, studioLayerArtifactRevisionPath, writeStudioLayerArtifacts } from "../../src/hosted/studio/scope-store.ts";
import { AUDIO_CLOCK, AUDIO_NOW, audioRecordingFixture } from "./fixtures/audio-recording.ts";
import { inheritedRecordingPlan } from "./fixtures/audio-plan-lineage.ts";
import type { AudioWorld } from "./fixtures/audio-world.ts";

const projectLayer = { kind: "project" as const, projectId: "own" };
const at = new Date(AUDIO_NOW).toISOString();
const otherCast = { schemaVersion: 1, members: [{ role: "known_person", id: "other", name: "Other Guest", personId: "other-person", rightsRequired: { likeness: false, voice: true } }] };
const editedCast = { schemaVersion: 1, members: [{ role: "known_person", id: "other", name: "Other Guest, edited", personId: "other-person", rightsRequired: { likeness: false, voice: true } }] };

/** Consent for these refs as an owner's page or a worker would read it now. */
async function consentOf(w: AudioWorld, scope: StudioAudioConsentScope) {
 return studioAudioReviewConsent(w.db, w.address, at, await captureStudioAudioConsent(w.db, w.address), scope);
}

async function projectRevision(w: AudioWorld, revision: number): Promise<StudioRevision> {
 const record = await w.db.get<StudioRevision>(studioLayerArtifactRevisionPath(w.address.accountId, projectLayer, "cast", revision));
 if (record === null) throw new Error(`project cast revision ${revision} missing`);
 return record;
}

async function compilePlan(w: AudioWorld): Promise<ArtifactRef> {
 const compiled = await recompileStudioPlan(w.db, w.address, { clock: AUDIO_CLOCK });
 if (compiled.failures.length > 0 || !compiled.pointer) throw new Error(`plan compile failed: ${JSON.stringify(compiled.failures)}`);
 return { artifactId: "production-plan", revision: compiled.pointer.revision, digest: compiled.pointer.digest };
}

/**
 * A production cast that cites no recording, inherited by its project as a copy, then edited by an ordinary project write. The edit cites its
 * project base, as the shared change writer does for an edit of an existing asset (proposedLineage). Returns the recompiled plan.
 */
async function inheritedCastEdit(w: AudioWorld): Promise<ArtifactRef> {
 await seedAudioDocuments(w.db, w.address);
 const source = await readStudioArtifact(w.db, { ...w.address, artifactId: "cast" });
 if (source === null) throw new Error("production cast missing");
 await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
  lineage: { from: "human_input" }, layer: projectLayer, artifactId: "cast", type: "cast", baseRevision: null, content: otherCast,
  author: w.person, origin: "human_edit", summary: "Project cast",
 }], { clock: AUDIO_CLOCK });
 const created = await readStudioLayerArtifact(w.db, w.address.accountId, projectLayer, "cast");
 if (created === null) throw new Error("project cast missing");
 const copy = { productionId: w.address.productionId, artifactId: "cast", revision: source.revision.revision, digest: source.revision.digest };
 await w.db.transaction(async (tx) => tx.set(studioLayerArtifactRevisionPath(w.address.accountId, projectLayer, "cast", created.revision.revision), {
  ...created.revision, origin: "change_request", proposalId: "share-test", inputs: [{ artifactId: copy.artifactId, revision: copy.revision, digest: copy.digest }], copiedFrom: copy,
 }));
 await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
  lineage: { from: "sources", refs: [{ artifactId: "cast", revision: created.revision.revision, digest: created.revision.digest }] },
  layer: projectLayer, artifactId: "cast", type: "cast", baseRevision: created.revision.revision, content: editedCast,
  author: w.person, origin: "human_edit", summary: "Edit the inherited cast",
 }], { clock: AUDIO_CLOCK });
 return compilePlan(w);
}

describe("an inherited cast edit with no recording content", () => {
 test("holds neither the Listening rough nor its narration", async () => {
  const w: AudioWorld = await audioRecordingFixture({ locked: false });
  try {
   const plan = await inheritedCastEdit(w);
   const planRecord = await readStudioArtifact(w.db, { ...w.address, artifactId: "production-plan", revision: plan.revision });
   if (planRecord === null) throw new Error("compiled plan missing");
   const provenance = readStudioAudioPlanProvenance(await w.db.get(studioAudioPlanProvenancePath(w.address, plan.revision, plan.digest)), plan, planRecord.revision.inputs);
   const castSources = provenance?.inputs.find((input) => input.ref.artifactId === "cast")?.sources ?? [];
   expect(castSources.some((source) => source.layer.kind === "project" && source.revision === 2)).toBe(true);

   const rough = { artifactId: "animatic", revision: 1, digest: studioDigest("inherited-listening-rough") };
   const narration = { artifactId: "scratch-narration/line-1", revision: 1, digest: studioDigest("inherited-narration") };
   await w.db.transaction(async (tx) => {
    tx.create(studioArtifactRevisionPath(w.address.accountId, w.address.productionId, rough.artifactId, 1), {
     ...rough, type: "animatic", parentRevision: null, baseDigest: null, schemaVersion: null, createdAt: at,
     author: w.person, origin: "human_edit", summary: "Listening rough", inputs: [plan],
    });
    tx.create(studioArtifactRevisionPath(w.address.accountId, w.address.productionId, narration.artifactId, 1), {
     ...narration, type: "scratch-narration", parentRevision: null, baseDigest: null, schemaVersion: null, createdAt: at,
     author: { kind: "system", component: "audio-test" }, origin: "transform", summary: "Narration", inputs: [plan], inputDigest: plan.digest,
    });
   });
   expect(await consentOf(w, { refs: [rough], digests: [] })).toEqual({ covered: true });
   expect(await consentOf(w, { refs: [narration], digests: [] })).toEqual({ covered: true });
   expect(await studioProviderInputHasRecording(w.db, w.address, { refs: [narration], digests: [] })).toBe(false);
  } finally { await w.close(); }
 });

 test("a project base is followed only as the revision it replaced, and anything else fails closed", async () => {
  const w: AudioWorld = await audioRecordingFixture({ locked: false });
  try {
   const plan = await inheritedCastEdit(w);
   const scope = { refs: [plan], digests: [] };
   expect(await consentOf(w, scope)).toEqual({ covered: true });
   const first = await projectRevision(w, 1);
   const second = await projectRevision(w, 2);
   const path = studioLayerArtifactRevisionPath(w.address.accountId, projectLayer, "cast", 2);
   const cases: readonly { readonly name: string; readonly fields: Partial<StudioRevision> }[] = [
    { name: "cites itself as its base", fields: { parentRevision: 2, baseDigest: second.digest, inputs: [{ artifactId: "cast", revision: 2, digest: second.digest }] } },
    { name: "cites a digest the replaced revision does not have", fields: { inputs: [{ artifactId: "cast", revision: 1, digest: studioDigest("not-the-base") }] } },
    { name: "cites a revision that does not exist", fields: { parentRevision: 9, baseDigest: studioDigest("missing"), inputs: [{ artifactId: "cast", revision: 9, digest: studioDigest("missing") }] } },
    { name: "cites another artifact's revision", fields: { inputs: [{ artifactId: "script", revision: 1, digest: first.digest }] } },
   ];
   for (const item of cases) {
    await w.db.transaction(async (tx) => tx.set(path, { ...second, ...item.fields }));
    expect({ name: item.name, consent: await consentOf(w, scope) }).toEqual({ name: item.name, consent: { covered: false, reason: "rights_missing", withdrawnAt: null } });
   }
   // A revision retyped so that it disagrees with its pointer does not load at all: the layer loader refuses it before any consent is read.
   await w.db.transaction(async (tx) => tx.set(path, { ...second, type: "recording" }));
   await expect(consentOf(w, scope)).rejects.toThrow("shared artifact revision is missing or mismatched");
   await w.db.transaction(async (tx) => tx.set(path, second));
   expect(await consentOf(w, scope)).toEqual({ covered: true });
  } finally { await w.close(); }
 });

 test("a project edit whose base copy cites a withdrawn take is held", async () => {
  const w: AudioWorld = await audioRecordingFixture();
  try {
   await inheritedRecordingPlan(w);
   const base = await readStudioLayerArtifact(w.db, w.address.accountId, projectLayer, "cast");
   if (base === null) throw new Error("project cast missing");
   await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
    lineage: { from: "sources", refs: [{ artifactId: "cast", revision: base.revision.revision, digest: base.revision.digest }] },
    layer: projectLayer, artifactId: "cast", type: "cast", baseRevision: base.revision.revision, content: editedCast,
    author: w.person, origin: "human_edit", summary: "Edit the inherited cast",
   }], { clock: AUDIO_CLOCK });
   const plan = await compilePlan(w);
   expect(await consentOf(w, { refs: [plan], digests: [] })).toEqual({ covered: true });
   await w.withdraw("ana-ruiz");
   expect(await consentOf(w, { refs: [plan], digests: [] })).toEqual({
    covered: false, reason: "rights_withdrawn", withdrawnAt: new Date(AUDIO_NOW - 1000).toISOString(),
   });
  } finally { await w.close(); }
 });
});
