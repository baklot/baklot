import { describe, expect, test } from "bun:test";
import type { ArtifactRef } from "../../../core/src/studio/common.ts";
import type { StudioRevision } from "../../../core/src/studio/revision.ts";
import { seedAudioDocuments } from "../../../../apps/studio/proof/fixtures/l-ij-audio.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent, studioProviderInputHasRecording, type StudioAudioConsentScope } from "../../src/hosted/studio/audio/consent.ts";
import { readStudioAudioPlanProvenance, studioAudioPlanProvenancePath } from "../../src/hosted/studio/audio/plan-provenance.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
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
 for (const [baseRevision, content] of [[created.revision.revision, editedCast], [created.revision.revision + 1, otherCast]] as const) {
  const base = await projectRevision(w, baseRevision);
  await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
   lineage: { from: "sources", refs: [{ artifactId: "cast", revision: base.revision, digest: base.digest }] },
   layer: projectLayer, artifactId: "cast", type: "cast", baseRevision, content,
   author: w.person, origin: "human_edit", summary: "Edit the inherited cast",
  }], { clock: AUDIO_CLOCK });
 }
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
   expect(castSources.some((source) => source.layer.kind === "project" && source.revision === 3)).toBe(true);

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
   const production = await readStudioArtifact(w.db, { ...w.address, artifactId: "cast" });
   if (production === null) throw new Error("production cast missing");
   const path = studioLayerArtifactRevisionPath(w.address.accountId, projectLayer, "cast", 2);
   const cases: readonly { readonly name: string; readonly fields: Partial<StudioRevision> }[] = [
    { name: "cites itself as its base", fields: { parentRevision: 2, baseDigest: second.digest, inputs: [{ artifactId: "cast", revision: 2, digest: second.digest }] } },
    { name: "cites a digest the replaced revision does not have", fields: { inputs: [{ artifactId: "cast", revision: 1, digest: studioDigest("not-the-base") }] } },
    { name: "cites a revision that does not exist", fields: { parentRevision: 9, baseDigest: studioDigest("missing"), inputs: [{ artifactId: "cast", revision: 9, digest: studioDigest("missing") }] } },
    { name: "records the wrong base digest", fields: { baseDigest: studioDigest("not-the-base") } },
    { name: "cites another artifact's revision", fields: { inputs: [{ artifactId: "script", revision: 1, digest: first.digest }] } },
    { name: "cites the same base twice", fields: { inputs: [{ artifactId: "cast", revision: 1, digest: first.digest }, { artifactId: "cast", revision: 1, digest: first.digest }] } },
    { name: "cites a second non-copy input", fields: { inputs: [{ artifactId: "cast", revision: 1, digest: first.digest }, { artifactId: "script", revision: 1, digest: first.digest }] } },
    { name: "cites a production-layer revision as its only input", fields: { inputs: [{ artifactId: "cast", revision: production.revision.revision, digest: production.revision.digest }] } },
   ];
   for (const item of cases) {
    await w.db.transaction(async (tx) => tx.set(path, { ...second, ...item.fields }));
    expect({ name: item.name, consent: await consentOf(w, scope) }).toEqual({ name: item.name, consent: { covered: false, reason: "rights_missing", withdrawnAt: null } });
    expect({ name: item.name, prohibited: await studioProviderInputHasRecording(w.db, w.address, scope) }).toEqual({ name: item.name, prohibited: true });
   }
   // A historical project revision retyped as a recording is held by the walk and the provider prohibition.
   await w.db.transaction(async (tx) => tx.set(path, { ...second, type: "recording" }));
   expect(await consentOf(w, scope)).toEqual({ covered: false, reason: "rights_missing", withdrawnAt: null });
   expect(await studioProviderInputHasRecording(w.db, w.address, scope)).toBe(true);
   await w.db.transaction(async (tx) => tx.set(path, second));
   expect(await consentOf(w, scope)).toEqual({ covered: true });
  } finally { await w.close(); }
 });

 test("a project recording cannot disguise a non-recording copy as its source", async () => {
  const w: AudioWorld = await audioRecordingFixture({ locked: false });
  try {
   await inheritedCastEdit(w);
   const first = await projectRevision(w, 1);
   if (!first.copiedFrom) throw new Error("copied cast source missing");
   const copy = first.copiedFrom;
   const path = studioLayerArtifactRevisionPath(w.address.accountId, projectLayer, "cast", 1);
   await w.db.transaction(async (tx) => tx.set(path, { ...first, type: "recording" }));
   const source = { layer: projectLayer, artifactId: "cast", revision: first.revision, digest: first.digest, copies: [copy], complete: true };
   const scope = { refs: [], digests: [], sources: [source] };
   expect(await consentOf(w, scope)).toEqual({ covered: false, reason: "rights_missing", withdrawnAt: null });
   expect(await studioProviderInputHasRecording(w.db, w.address, scope)).toBe(true);
  } finally { await w.close(); }
 });

 test("a project recording copied from the real take follows that take's consent", async () => {
  const w: AudioWorld = await audioRecordingFixture();
  try {
   const { recording } = await inheritedRecordingPlan(w);
   const sourcePath = studioArtifactRevisionPath(w.address.accountId, w.address.productionId, recording.artifactId, recording.revision);
   const original = await w.db.get<StudioRevision>(sourcePath);
   if (!original) throw new Error("recording revision missing");
   const copy = { productionId: w.address.productionId, ...recording };
   const path = studioLayerArtifactRevisionPath(w.address.accountId, projectLayer, recording.artifactId, recording.revision);
   await w.db.transaction(async (tx) => tx.set(path, {
    ...original, author: w.person, origin: "change_request", proposalId: "share-test", inputs: [recording], copiedFrom: copy,
   }));
   const scope = { refs: [], digests: [], sources: [{ layer: projectLayer, ...recording, copies: [copy], complete: true }] };
   expect(await consentOf(w, scope)).toEqual({ covered: true });
   expect(await studioProviderInputHasRecording(w.db, w.address, scope)).toBe(true);
   await w.withdraw("ana-ruiz");
   expect(await consentOf(w, scope)).toEqual({ covered: false, reason: "rights_withdrawn", withdrawnAt: new Date(AUDIO_NOW - 1000).toISOString() });
  } finally { await w.close(); }
 });

 test("a base whose declared digest differs from its actual predecessor is refused", async () => {
  const w: AudioWorld = await audioRecordingFixture({ locked: false });
  try {
   const plan = await inheritedCastEdit(w);
   const scope = { refs: [plan], digests: [] };
   const base = await projectRevision(w, 2);
   const path = studioLayerArtifactRevisionPath(w.address.accountId, projectLayer, "cast", 2);
   await w.db.transaction(async (tx) => tx.set(path, { ...base, baseDigest: studioDigest("wrong declared base") }));
   expect(await consentOf(w, scope)).toEqual({ covered: false, reason: "rights_missing", withdrawnAt: null });
   expect(await studioProviderInputHasRecording(w.db, w.address, scope)).toBe(true);
  } finally { await w.close(); }
 });

 test("seventy same-layer revisions without takes remain covered", async () => {
  const w: AudioWorld = await audioRecordingFixture({ locked: false });
  try {
   await inheritedCastEdit(w);
   for (let revision = 3; revision < 70; revision++) {
    const base = await projectRevision(w, revision);
    await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
     lineage: { from: "sources", refs: [{ artifactId: "cast", revision, digest: base.digest }] },
     layer: projectLayer, artifactId: "cast", type: "cast", baseRevision: revision,
     content: revision % 2 ? editedCast : otherCast, author: w.person, origin: "human_edit", summary: "Edit inherited cast",
    }], { clock: AUDIO_CLOCK });
   }
   const plan = await compilePlan(w);
   const scope = { refs: [plan], digests: [] };
   expect(await consentOf(w, scope)).toEqual({ covered: true });
   expect(await studioProviderInputHasRecording(w.db, w.address, scope)).toBe(false);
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

 test("a cross-production copy reached only through edited bases captures its source consent", async () => {
  const original = await audioRecordingFixture();
  const series = await readStudioArtifact(original.db, { ...original.address, artifactId: "series-state" });
  if (!series || !series.content || typeof series.content !== "object" || Array.isArray(series.content)) throw new Error("original series missing");
  await writeStudioArtifact(original.db, {
   lineage: { from: "human_input" }, ...original.address, artifactId: "series-state", type: "series-state", baseRevision: series.revision.revision,
   content: { ...series.content, episodeNumber: 2, inheritance: { kind: "locked", digest: `sha256:${"a".repeat(64)}` } },
   author: original.person, origin: "human_edit", summary: "Distinct episode",
  }, { clock: AUDIO_CLOCK });
  const target = await audioRecordingFixture({ db: original.db, accountId: original.address.accountId, productionId: "edited-cross-production", locked: false });
  try {
   await seedAudioDocuments(original.db, original.address);
   await seedAudioDocuments(target.db, target.address);
   await original.grant("ana-ruiz");
   const take = await addStudioRecording(original.rt, original.address, { ...original.input, recordingId: "R01" });
   const source = await readStudioArtifact(original.db, { ...original.address, artifactId: "cast" });
   if (!source) throw new Error("original cast missing");
   await original.db.transaction(async (tx) => tx.set(studioArtifactRevisionPath(original.address.accountId, original.address.productionId, "cast", source.revision.revision), {
    ...source.revision, inputs: [{ artifactId: take.artifactId, revision: take.revision, digest: `sha256:${original.input.hex}` }],
   }));
   await writeStudioLayerArtifacts(target.db, target.address.accountId, [{
    lineage: { from: "human_input" }, layer: projectLayer, artifactId: "cast", type: "cast", baseRevision: null, content: otherCast,
    author: target.person, origin: "human_edit", summary: "Copied cast",
   }], { clock: AUDIO_CLOCK });
   const first = await projectRevision(target, 1);
   const copy = { productionId: original.address.productionId, artifactId: "cast", revision: source.revision.revision, digest: source.revision.digest };
   await target.db.transaction(async (tx) => tx.set(studioLayerArtifactRevisionPath(target.address.accountId, projectLayer, "cast", 1), {
    ...first, origin: "change_request", proposalId: "share-test", inputs: [{ artifactId: copy.artifactId, revision: copy.revision, digest: copy.digest }], copiedFrom: copy,
   }));
   for (const [baseRevision, content] of [[1, editedCast], [2, otherCast]] as const) {
    const base = await projectRevision(target, baseRevision);
    await writeStudioLayerArtifacts(target.db, target.address.accountId, [{
     lineage: { from: "sources", refs: [{ artifactId: "cast", revision: baseRevision, digest: base.digest }] },
     layer: projectLayer, artifactId: "cast", type: "cast", baseRevision, content, author: target.person, origin: "human_edit", summary: "Edit copied cast",
    }], { clock: AUDIO_CLOCK });
   }
   const plan = await compilePlan(target);
   const scope = { refs: [plan], digests: [] };
   const snapshot = await captureStudioAudioConsent(target.db, target.address, scope);
   expect(snapshot.medium === "audio" && snapshot.linked.some((item) => item.productionId === original.address.productionId)).toBe(true);
   expect(await studioAudioReviewConsent(target.db, target.address, at, snapshot, scope)).toEqual({ covered: true });
   expect(await studioProviderInputHasRecording(target.db, target.address, scope)).toBe(true);
   await original.withdraw("ana-ruiz");
   expect(await studioAudioReviewConsent(target.db, target.address, at, snapshot, scope)).toEqual({
    covered: false, reason: "rights_withdrawn", withdrawnAt: new Date(AUDIO_NOW - 1000).toISOString(),
   });
  } finally { await target.close(); await original.close(); }
 });
});
