import { describe, expect, test } from "bun:test";
import { IsolatedMediaClient } from "../../../bridge/src/isolated-media.ts";
import type { ArtifactDigest } from "../../../core/src/domain.ts";
import type { ArtifactRef } from "../../../core/src/studio/common.ts";
import type { ArtifactStore } from "../../../core/src/ports.ts";
import { seedAudioDocuments } from "../../../../apps/studio/proof/fixtures/l-ij-audio.ts";
import { studioMeasurePortOf } from "../../../../apps/studio/server/measure-port.ts";
import { studioModelPortOf } from "../../../../apps/studio/server/model-port.ts";
import { captureStudioAudioConsent, captureStudioCopiedConsent, studioAudioConsentHold, studioAudioReviewConsent, studioCopiedConsent, studioProviderInputHasRecording, type StudioAudioConsentScope } from "../../src/hosted/studio/audio/consent.ts";
import { readStudioAudioPlanProvenance, studioAudioPlanProvenancePath } from "../../src/hosted/studio/audio/plan-provenance.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioArtifactRevisionPath, studioDigest } from "../../src/hosted/studio/contract.ts";
import { compileStudioPlanFromState, loadStudioBindingState, recompileStudioPlan } from "../../src/hosted/studio/controller.ts";
import { readStudioLayerArtifact, studioLayerArtifactRevisionPath, writeStudioLayerArtifacts } from "../../src/hosted/studio/scope-store.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { assertAgentWorkFenceInTransaction, type AgentWorkLease, type StudioAgentInputFence } from "../../src/hosted/studio/agent-work.ts";
import { readStageSourceFence } from "../../src/hosted/studio/stage-calls.ts";
import { hostedProductionPath, type StateDatabase } from "../../src/hosted/production-state.ts";
import type { StudioPerson } from "../../src/hosted/studio/contract.ts";
import type { StudioAddress } from "../../src/hosted/studio/controller-core.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { audioRecordingFixture, AUDIO_CLOCK, AUDIO_NOW } from "./fixtures/audio-recording.ts";
import { inheritedRecordingPlan } from "./fixtures/audio-plan-lineage.ts";
import { seedStarterFixture } from "./fixtures/starter-production.ts";

const projectLayer = { kind: "project" as const, projectId: "own" };
const otherCast = { schemaVersion: 1, members: [{ role: "known_person", id: "other", name: "Other Guest", personId: "other-person", rightsRequired: { likeness: false, voice: true } }] };
type ConsentFixture = { readonly db: StateDatabase; readonly address: StudioAddress; readonly person: StudioPerson };

async function projectCopy(w: ConsentFixture) {
 const source = await readStudioArtifact(w.db, { ...w.address, artifactId: "cast" });
 if (!source) throw new Error("copy source missing");
 await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
  lineage: { from: "human_input" },
  layer: projectLayer, artifactId: "cast", type: "cast", baseRevision: null, content: otherCast,
  author: w.person, origin: "human_edit", summary: "Project cast",
 }], { clock: AUDIO_CLOCK });
 const shared = await readStudioLayerArtifact(w.db, w.address.accountId, projectLayer, "cast");
 if (!shared) throw new Error("project cast missing");
 const copy = { productionId: w.address.productionId, artifactId: "cast", revision: source.revision.revision, digest: source.revision.digest };
 await w.db.transaction(async (tx) => tx.set(studioLayerArtifactRevisionPath(w.address.accountId, projectLayer, "cast", shared.revision.revision), {
  ...shared.revision, origin: "change_request", proposalId: "share-test", inputs: [{ artifactId: copy.artifactId, revision: copy.revision, digest: copy.digest }], copiedFrom: copy,
 }));
 return { source, shared, copy };
}

async function compiledPlanScope(w: ConsentFixture): Promise<StudioAudioConsentScope> {
 const compiled = await recompileStudioPlan(w.db, w.address, { clock: AUDIO_CLOCK });
 expect(compiled.failures).toEqual([]);
 const plan = await readStudioArtifact(w.db, { ...w.address, artifactId: "production-plan" });
 if (!plan) throw new Error("compiled plan missing");
 return { refs: [{ artifactId: "production-plan", revision: plan.revision.revision, digest: plan.revision.digest }], digests: [] };
}

async function checkConsent(w: ConsentFixture, scope: StudioAudioConsentScope) {
 return studioAudioReviewConsent(w.db, w.address, new Date(AUDIO_NOW).toISOString(), await captureStudioAudioConsent(w.db, w.address), scope);
}

describe("recording consent at worker boundaries", () => {
 test("compiled provenance does not switch holders after an inherited cast changes and returns", async () => {
  const w = await audioRecordingFixture({ locked: false });
  try {
   await seedAudioDocuments(w.db, w.address);
   const { source, shared, copy } = await projectCopy(w);
   const foreign = { ...copy, productionId: "another-production" };
   const sourcePath = studioArtifactRevisionPath(w.address.accountId, foreign.productionId, "cast", source.revision.revision);
   const projectPath = studioLayerArtifactRevisionPath(w.address.accountId, projectLayer, "cast", shared.revision.revision);
   await w.db.transaction(async (tx) => {
    tx.create(sourcePath, { ...source.revision, inputs: [{ artifactId: "recording/missing/1", revision: 1, digest: `sha256:${"b".repeat(64)}` }] });
    tx.set(projectPath, {
     ...shared.revision, origin: "change_request", proposalId: "share-test",
     inputs: [{ artifactId: foreign.artifactId, revision: foreign.revision, digest: foreign.digest }], copiedFrom: foreign,
    });
   });
   const scope = await compiledPlanScope(w);
   const write = async (baseRevision: number, name: string) => writeStudioLayerArtifacts(w.db, w.address.accountId, [{
    lineage: { from: "human_input" },
    layer: projectLayer, artifactId: "cast", type: "cast", baseRevision,
    content: { ...otherCast, members: [{ ...otherCast.members[0]!, name }] },
    author: w.person, origin: "human_edit", summary: "Revise project cast",
   }], { clock: AUDIO_CLOCK });
   await write(1, "Temporary");
   await write(2, "Other Guest");
   const plan = await readStudioArtifact(w.db, { ...w.address, artifactId: "production-plan", revision: scope.refs[0]!.revision });
   if (!plan) throw new Error("original plan missing");
   const provenance = readStudioAudioPlanProvenance(await w.db.get(studioAudioPlanProvenancePath(w.address, plan.revision.revision, plan.revision.digest)), scope.refs[0]!, plan.revision.inputs);
   const originalProject = provenance?.inputs.find((input) => input.ref.artifactId === "cast")?.sources.find((row) => row.layer.kind === "project");
   expect(originalProject?.revision).toBe(1);
   expect(originalProject?.copies).toEqual([foreign]);
   expect(originalProject?.complete).toBe(true);
   const current = await recompileStudioPlan(w.db, w.address, { clock: AUDIO_CLOCK });
   expect(current.changed).toBe(true);
   expect(current.pointer?.digest).toBe(plan.revision.digest);
   expect(current.pointer?.revision).toBe(plan.revision.revision + 1);
   expect(await checkConsent(w, { refs: [{ artifactId: "production-plan", ...current.pointer! }], digests: [] })).toEqual({ covered: true });
   expect(await checkConsent(w, scope)).toEqual({ covered: false, reason: "rights_missing", withdrawnAt: null });
  } finally { await w.close(); }
 });
 test("legacy audio plans without provenance remain held until recompiled", async () => {
  const w = await audioRecordingFixture({ locked: false });
  try {
   await seedAudioDocuments(w.db, w.address);
   const scope = await compiledPlanScope(w);
   const ref = scope.refs[0]!;
   await w.db.transaction(async (tx) => tx.delete(studioAudioPlanProvenancePath(w.address, ref.revision, ref.digest)));
   expect(await checkConsent(w, scope)).toEqual({ covered: false, reason: "rights_missing", withdrawnAt: null });
   const recompiled = await recompileStudioPlan(w.db, w.address, { clock: AUDIO_CLOCK });
   expect(recompiled.changed).toBe(true);
   expect(recompiled.pointer?.digest).toBe(ref.digest);
   expect(recompiled.pointer?.revision).toBe(ref.revision + 1);
   expect(await checkConsent(w, scope)).toEqual({ covered: false, reason: "rights_missing", withdrawnAt: null });
   expect(await checkConsent(w, { refs: [{ artifactId: "production-plan", ...recompiled.pointer! }], digests: [] })).toEqual({ covered: true });
  } finally { await w.close(); }
 });

 test("nested plan provenance holds every derived audio revision after copied-cast consent is withdrawn", async () => {
  const w = await audioRecordingFixture();
  try {
   const { plan, recording } = await inheritedRecordingPlan(w);
   const refs: ArtifactRef[] = [];
   let input = plan;
   for (const artifactId of ["scratch-narration/line-1", "temp-score", "audio-relation/interview~outro", "animatic", "program-mix", "edit-decision", "master/audio"]) {
    const ref = { artifactId, revision: 1, digest: studioDigest(artifactId) };
    await w.db.transaction(async (tx) => tx.create(studioArtifactRevisionPath(w.address.accountId, w.address.productionId, artifactId, 1), {
     ...ref, type: artifactId.split("/")[0], parentRevision: null, baseDigest: null, schemaVersion: null,
     createdAt: new Date(AUDIO_NOW).toISOString(), author: w.person, origin: "human_edit", summary: "Derived audio", inputs: [input],
    }));
    refs.push(ref);
    input = ref;
   }
   const transcript = { artifactId: "transcript/R01/1", revision: 1, digest: studioDigest("transcript") };
   await w.db.transaction(async (tx) => tx.create(studioArtifactRevisionPath(w.address.accountId, w.address.productionId, transcript.artifactId, 1), {
    ...transcript, type: "transcript", parentRevision: null, baseDigest: null, schemaVersion: null,
    createdAt: new Date(AUDIO_NOW).toISOString(), author: w.person, origin: "human_edit", summary: "Transcript", inputs: [recording, plan],
   }));
   refs.push(transcript);
   for (const ref of refs) expect(await checkConsent(w, { refs: [ref], digests: [] })).toEqual({ covered: true });
   await w.withdraw("ana-ruiz");
   const outcomes = [];
   for (const ref of refs) outcomes.push({ artifactId: ref.artifactId, consent: await checkConsent(w, { refs: [ref], digests: [] }) });
   expect(outcomes).toEqual(refs.map(({ artifactId }) => ({
    artifactId, consent: { covered: false, reason: "rights_withdrawn", withdrawnAt: new Date(AUDIO_NOW - 1000).toISOString() },
   })));
  } finally { await w.close(); }
 });

 test("audio voice aliases follow their nested plan and copied-cast consent", async () => {
  const w = await audioRecordingFixture();
  try {
   const { plan } = await inheritedRecordingPlan(w);
   const voice = { artifactId: "voice/generated/1", revision: 1, digest: studioDigest("aliased-voice") };
   await w.db.transaction(async (tx) => tx.create(studioArtifactRevisionPath(w.address.accountId, w.address.productionId, voice.artifactId, voice.revision), {
    ...voice, type: "voice-take", parentRevision: null, baseDigest: null, schemaVersion: null,
    createdAt: new Date(AUDIO_NOW).toISOString(), author: { kind: "system", component: "audio-test" },
    origin: "transform", summary: "Voice", inputs: [plan], inputDigest: plan.digest,
   }));
   expect(await checkConsent(w, { refs: [voice], digests: [] })).toEqual({ covered: true });
   expect(await studioProviderInputHasRecording(w.db, w.address, { refs: [voice], digests: [] })).toBe(true);
   await w.withdraw("ana-ruiz");
   expect(await checkConsent(w, { refs: [voice], digests: [] })).toEqual({
    covered: false, reason: "rights_withdrawn", withdrawnAt: new Date(AUDIO_NOW - 1000).toISOString(),
   });
  } finally { await w.close(); }
 });

 test("reserved audio lineage identifiers cannot be disguised as another artifact type", async () => {
  const w = await audioRecordingFixture();
  try {
   const refs = ["production-plan", "recording/hidden/1", "transcript/hidden/1", "scratch-narration/hidden", "temp-score"].map((artifactId) => ({
    artifactId, revision: 1, digest: studioDigest(artifactId),
   }));
   for (const ref of refs) await w.db.transaction(async (tx) => tx.create(studioArtifactRevisionPath(w.address.accountId, w.address.productionId, ref.artifactId, ref.revision), {
    ...ref, type: "voice-take", parentRevision: null, baseDigest: null, schemaVersion: null,
    createdAt: new Date(AUDIO_NOW).toISOString(), author: w.person, origin: "human_edit", summary: "Mismatched artifact", inputs: [],
   }));
   const outcomes = [];
   for (const ref of refs) outcomes.push({
    artifactId: ref.artifactId,
    consent: await checkConsent(w, { refs: [ref], digests: [] }),
    providerHeld: await studioProviderInputHasRecording(w.db, w.address, { refs: [ref], digests: [] }),
   });
   expect(outcomes).toEqual(refs.map(({ artifactId }) => ({
    artifactId, consent: { covered: false, reason: "rights_missing", withdrawnAt: null }, providerHeld: true,
   })));
  } finally { await w.close(); }
 });

 test("nested plan without its provenance holds derived audio even with live consent", async () => {
  const w = await audioRecordingFixture();
  try {
   const { plan } = await inheritedRecordingPlan(w);
   const ref = { artifactId: "animatic", revision: 1, digest: studioDigest("missing-sidecar-rough") };
   await w.db.transaction(async (tx) => tx.create(studioArtifactRevisionPath(w.address.accountId, w.address.productionId, ref.artifactId, ref.revision), {
    ...ref, type: "animatic", parentRevision: null, baseDigest: null, schemaVersion: null,
    createdAt: new Date(AUDIO_NOW).toISOString(), author: w.person, origin: "human_edit", summary: "Listening rough", inputs: [plan],
   }));
   expect(await checkConsent(w, { refs: [ref], digests: [] })).toEqual({ covered: true });
   await w.db.transaction(async (tx) => tx.delete(studioAudioPlanProvenancePath(w.address, plan.revision, plan.digest)));
   expect(await checkConsent(w, { refs: [ref], digests: [] })).toEqual({ covered: false, reason: "rights_missing", withdrawnAt: null });
   await w.db.transaction(async (tx) => tx.set(studioAudioPlanProvenancePath(w.address, plan.revision, plan.digest), { format: "invalid" }));
   expect(await checkConsent(w, { refs: [ref], digests: [] })).toEqual({ covered: false, reason: "rights_missing", withdrawnAt: null });
  } finally { await w.close(); }
 });

 test("generated audio and listening rough transforms without a plan are held", async () => {
  const w = await audioRecordingFixture();
  try {
   await inheritedRecordingPlan(w);
   const script = await readStudioArtifact(w.db, { ...w.address, artifactId: "script" });
   if (!script) throw new Error("script missing");
   const scriptRef = { artifactId: "script", revision: script.revision.revision, digest: script.revision.digest };
   const refs = [];
   for (const { artifactId, origin } of [
    { artifactId: "scratch-narration/legacy", origin: "transform" }, { artifactId: "temp-score", origin: "transform" },
    { artifactId: "voice-take/line-1/1", origin: "generation" }, { artifactId: "score-take/1", origin: "generation" },
    { artifactId: "sound/scene-1/1", origin: "generation" },
   ] as const) {
    const ref = { artifactId, revision: 1, digest: studioDigest(artifactId) };
    await w.db.transaction(async (tx) => tx.create(studioArtifactRevisionPath(w.address.accountId, w.address.productionId, artifactId, 1), {
     ...ref, type: artifactId.split("/")[0], parentRevision: null, baseDigest: null, schemaVersion: null,
     createdAt: new Date(AUDIO_NOW).toISOString(), author: { kind: "system", component: "audio-test" },
     origin, summary: "Unproven audio", inputs: [scriptRef], inputDigest: scriptRef.digest,
     ...(origin === "generation" ? {
      operationId: `operation-${"a".repeat(64)}`,
      generator: { provider: "fal", model: "audio-fixture", parametersDigest: scriptRef.digest, promptDigest: scriptRef.digest, catalogRevision: scriptRef.digest },
     } : {}),
    }));
    refs.push(ref);
   }
   const outcomes = [];
   for (const ref of refs) {
    const scope = { refs: [ref], digests: [] };
    outcomes.push({ artifactId: ref.artifactId, consent: await checkConsent(w, scope) });
    expect(await studioProviderInputHasRecording(w.db, w.address, scope)).toBe(true);
   }
   expect(outcomes).toEqual(refs.map(({ artifactId }) => ({
    artifactId, consent: { covered: false, reason: "rights_missing", withdrawnAt: null },
   })));
  } finally { await w.close(); }
 });

 test("unbound generated scratch is held only in sound-only productions", async () => {
  const picture = await audioRecordingFixture({ picture: true });
  const audio = await audioRecordingFixture();
  try {
   for (const w of [picture, audio]) {
    const ref = { artifactId: "scratch-narration/unbound", revision: 1, digest: studioDigest("unbound") };
    await w.db.transaction(async (tx) => tx.create(studioArtifactRevisionPath(w.address.accountId, w.address.productionId, ref.artifactId, ref.revision), {
     ...ref, type: "scratch-narration", parentRevision: null, baseDigest: null, schemaVersion: null,
     createdAt: new Date(AUDIO_NOW).toISOString(), author: { kind: "system", component: "audio-test" },
     origin: "transform", summary: "Unbound scratch", inputs: [], inputDigest: ref.digest,
    }));
    const consent = await studioAudioConsentHold(w.db, w.address, new Date(AUDIO_NOW).toISOString(), null, { refs: [ref], digests: [] });
    expect(consent).toEqual(w === picture ? { covered: true } : { covered: false, reason: "rights_missing", withdrawnAt: null });
   }
  } finally { await picture.close(); await audio.close(); }
 });

 test("one traceable source cannot clear a different untraceable generated branch", async () => {
  const w = await audioRecordingFixture();
  try {
   const { plan } = await inheritedRecordingPlan(w);
   const script = await readStudioArtifact(w.db, { ...w.address, artifactId: "script" });
   if (!script) throw new Error("script missing");
   const scriptRef = { artifactId: "script", revision: script.revision.revision, digest: script.revision.digest };
   const good = { artifactId: "temp-score", revision: 1, digest: studioDigest("traceable-score") };
   const bad = { artifactId: "scratch-narration/legacy", revision: 1, digest: studioDigest("untraceable-voice") };
   const master = { artifactId: "master/audio", revision: 1, digest: studioDigest("mixed-master") };
   for (const [ref, inputs] of [[good, [plan]], [bad, [scriptRef]], [master, [good, bad]]] as const) {
    await w.db.transaction(async (tx) => tx.create(studioArtifactRevisionPath(w.address.accountId, w.address.productionId, ref.artifactId, ref.revision), {
     ...ref, type: ref.artifactId.split("/")[0], parentRevision: null, baseDigest: null, schemaVersion: null,
     createdAt: new Date(AUDIO_NOW).toISOString(), author: { kind: "system", component: "audio-test" },
     origin: "transform", summary: "Generated audio", inputs, inputDigest: studioDigest(inputs),
    }));
   }
   expect(await checkConsent(w, { refs: [good], digests: [] })).toEqual({ covered: true });
   expect(await checkConsent(w, { refs: [master], digests: [] })).toEqual({ covered: false, reason: "rights_missing", withdrawnAt: null });
  } finally { await w.close(); }
 });

 test("provider input scan resolves layered plan holders and fails closed when the sidecar is missing", async () => {
  const w = await audioRecordingFixture({ locked: false });
  try {
   await seedAudioDocuments(w.db, w.address);
   await projectCopy(w);
   const scope = await compiledPlanScope(w);
   expect(await studioProviderInputHasRecording(w.db, w.address, scope)).toBe(false);
   const plan = scope.refs[0]!;
   await w.db.transaction(async (tx) => tx.delete(studioAudioPlanProvenancePath(w.address, plan.revision, plan.digest)));
   expect(await studioProviderInputHasRecording(w.db, w.address, scope)).toBe(true);
  } finally { await w.close(); }
 });

 test("provider input scan detects recording lineage behind a live layered plan", async () => {
  const w = await audioRecordingFixture();
  try {
   const { plan } = await inheritedRecordingPlan(w);
   expect(await studioProviderInputHasRecording(w.db, w.address, { refs: [plan], digests: [] })).toBe(true);
  } finally { await w.close(); }
 });

 test("a failed provenance create cannot publish the audio plan revision", async () => {
  const w = await audioRecordingFixture({ locked: false });
  try {
   await seedAudioDocuments(w.db, w.address);
   const compiled = compileStudioPlanFromState(await loadStudioBindingState(w.db, w.address));
   if (!compiled.ok) throw new Error("audio fixture did not compile");
   const sidecar = studioAudioPlanProvenancePath(w.address, 1, compiled.digest);
   await w.db.transaction(async (tx) => tx.create(sidecar, { occupied: true }));
   await expect(recompileStudioPlan(w.db, w.address, { clock: AUDIO_CLOCK })).rejects.toThrow("document already exists");
   expect(await readStudioArtifact(w.db, { ...w.address, artifactId: "production-plan" })).toBeNull();
   expect(await w.db.get(studioArtifactRevisionPath(w.address.accountId, w.address.productionId, "production-plan", 1))).toBeNull();
  } finally { await w.close(); }
 });

 test("a copy cycle fails closed", async () => {
  const w = await audioRecordingFixture({ locked: false });
  try {
   await seedAudioDocuments(w.db, w.address);
   const { source } = await projectCopy(w);
   const copy = { productionId: w.address.productionId, artifactId: "cast", revision: source.revision.revision, digest: source.revision.digest };
   await w.db.transaction(async (tx) => tx.set(studioArtifactRevisionPath(w.address.accountId, w.address.productionId, "cast", copy.revision), {
    ...source.revision, origin: "transform", author: { kind: "system", component: "test" }, inputDigest: copy.digest,
    inputs: [{ artifactId: copy.artifactId, revision: copy.revision, digest: copy.digest }], copiedFrom: copy,
   }));
   const scope = await compiledPlanScope(w);
   expect(await checkConsent(w, scope)).toEqual({ covered: false, reason: "rights_missing", withdrawnAt: null });
  } finally { await w.close(); }
 });

 test("a copied cast checks the original production's plan and recording consent", async () => {
  const original = await audioRecordingFixture();
  const series = await readStudioArtifact(original.db, { ...original.address, artifactId: "series-state" });
  if (!series || !series.content || typeof series.content !== "object" || Array.isArray(series.content)) throw new Error("original series state missing");
  await writeStudioArtifact(original.db, {
   lineage: { from: "human_input" },
   ...original.address, artifactId: "series-state", type: "series-state", baseRevision: series.revision.revision,
   content: { ...series.content, episodeNumber: 2, inheritance: { kind: "locked", digest: `sha256:${"a".repeat(64)}` } }, author: original.person, origin: "human_edit", summary: "Distinct episode",
  }, { clock: AUDIO_CLOCK });
  const target = await audioRecordingFixture({ db: original.db, accountId: original.address.accountId, productionId: "audio-target", locked: false });
  try {
   await seedAudioDocuments(original.db, original.address);
   await seedAudioDocuments(target.db, target.address);
   await original.grant("ana-ruiz");
   const recording = await addStudioRecording(original.rt, original.address, { ...original.input, recordingId: "R01" });
   const source = await readStudioArtifact(original.db, { ...original.address, artifactId: "cast" });
   if (!source) throw new Error("original cast missing");
   await original.db.transaction(async (tx) => tx.set(studioArtifactRevisionPath(original.address.accountId, original.address.productionId, "cast", source.revision.revision), {
    ...source.revision, inputs: [{ artifactId: recording.artifactId, revision: recording.revision, digest: `sha256:${original.input.hex}` }],
   }));
   const { shared } = await projectCopy(target);
   const copy = { productionId: original.address.productionId, artifactId: "cast", revision: source.revision.revision, digest: source.revision.digest };
   await target.db.transaction(async (tx) => tx.set(studioLayerArtifactRevisionPath(target.address.accountId, projectLayer, "cast", shared.revision.revision), {
    ...shared.revision, origin: "change_request", proposalId: "share-test",
    inputs: [{ artifactId: copy.artifactId, revision: copy.revision, digest: copy.digest }], copiedFrom: copy,
   }));
   const scope = await compiledPlanScope(target);
   const rough = { artifactId: "animatic", revision: 1, digest: studioDigest("cross-production-rough") };
   await target.db.transaction(async (tx) => tx.create(studioArtifactRevisionPath(target.address.accountId, target.address.productionId, rough.artifactId, rough.revision), {
    ...rough, type: "animatic", parentRevision: null, baseDigest: null, schemaVersion: null,
    createdAt: new Date(AUDIO_NOW).toISOString(), author: target.person, origin: "human_edit", summary: "Listening rough", inputs: scope.refs,
   }));
   const roughScope = { refs: [rough], digests: [] };
   expect(await checkConsent(target, scope)).toEqual({ covered: true });
   expect(await checkConsent(target, roughScope)).toEqual({ covered: true });
   await original.withdraw("ana-ruiz");
   expect(await checkConsent(target, scope)).toEqual({ covered: false, reason: "rights_withdrawn", withdrawnAt: new Date(AUDIO_NOW - 1000).toISOString() });
   expect(await checkConsent(target, roughScope)).toEqual({ covered: false, reason: "rights_withdrawn", withdrawnAt: new Date(AUDIO_NOW - 1000).toISOString() });
   for (const [baseRevision, name] of [[1, "Temporary"], [2, "Other Guest"]] as const) {
    const base = await readStudioLayerArtifact(target.db, target.address.accountId, projectLayer, "cast", baseRevision);
    if (!base) throw new Error("project cast base missing");
    await writeStudioLayerArtifacts(target.db, target.address.accountId, [{
     lineage: { from: "sources", refs: [{ artifactId: "cast", revision: baseRevision, digest: base.revision.digest }] },
     layer: projectLayer, artifactId: "cast", type: "cast", baseRevision,
     content: { ...otherCast, members: [{ ...otherCast.members[0]!, name }] },
     author: target.person, origin: "human_edit", summary: "Revise project cast",
    }], { clock: AUDIO_CLOCK });
   }
   expect(await checkConsent(target, scope)).toEqual({ covered: false, reason: "rights_withdrawn", withdrawnAt: new Date(AUDIO_NOW - 1000).toISOString() });
   expect(await checkConsent(target, roughScope)).toEqual({ covered: false, reason: "rights_withdrawn", withdrawnAt: new Date(AUDIO_NOW - 1000).toISOString() });
   const next = await recompileStudioPlan(target.db, target.address, { clock: AUDIO_CLOCK });
   expect(next.changed).toBe(true);
   expect(next.pointer?.digest).toBe(scope.refs[0]!.digest);
   expect(await checkConsent(target, { refs: [{ artifactId: "production-plan", ...next.pointer! }], digests: [] })).toEqual({ covered: false, reason: "rights_withdrawn", withdrawnAt: new Date(AUDIO_NOW - 1000).toISOString() });
  } finally { await target.close(); await original.close(); }
 });

 for (const intermediate of [false, true]) test(`picture People holds inherited recording lineage${intermediate ? " through a picture copy" : ""}`, async () => {
  const original = await audioRecordingFixture();
  const cleanups: (() => Promise<void>)[] = [];
  try {
   const series = await readStudioArtifact(original.db, { ...original.address, artifactId: "series-state" });
   if (!series || !series.content || typeof series.content !== "object" || Array.isArray(series.content)) throw new Error("series state missing");
   await writeStudioArtifact(original.db, {
    lineage: { from: "human_input" },
    ...original.address, artifactId: "series-state", type: "series-state", baseRevision: series.revision.revision,
    content: { ...series.content, episodeNumber: 2, inheritance: { kind: "locked", digest: `sha256:${"a".repeat(64)}` } },
    author: original.person, origin: "human_edit", summary: "Distinct episode",
   }, { clock: AUDIO_CLOCK });
   await inheritedRecordingPlan(original);
   const middle = intermediate ? await audioRecordingFixture({ db: original.db, accountId: original.address.accountId, productionId: "picture-consent-middle", picture: true, locked: false }) : null;
   if (middle !== null) {
    cleanups.push(middle.close);
    const middleSeries = await readStudioArtifact(middle.db, { ...middle.address, artifactId: "series-state" });
    if (!middleSeries || !middleSeries.content || typeof middleSeries.content !== "object" || Array.isArray(middleSeries.content)) throw new Error("middle series state missing");
    await writeStudioArtifact(middle.db, {
     lineage: { from: "human_input" },
     ...middle.address, artifactId: "series-state", type: "series-state", baseRevision: middleSeries.revision.revision,
     content: { ...middleSeries.content, episodeNumber: 3, inheritance: { kind: "locked", digest: `sha256:${"b".repeat(64)}` } },
     author: middle.person, origin: "human_edit", summary: "Distinct episode",
    }, { clock: AUDIO_CLOCK });
   }
   const productionId = await seedStarterFixture(original.rt, original.address.accountId, "Picture", "picture-consent-target");
   const picture = { ...original, address: { ...original.address, productionId } };
   const source = await readStudioArtifact(original.db, { ...original.address, artifactId: "cast" });
   const shared = await readStudioLayerArtifact(original.db, original.address.accountId, projectLayer, "cast");
   const middleCast = middle === null ? null : await readStudioArtifact(middle.db, { ...middle.address, artifactId: "cast" });
   if (!source || !shared || (middle !== null && !middleCast)) throw new Error("cast missing");
   const sourceCopy = { productionId: original.address.productionId, artifactId: "cast", revision: source.revision.revision, digest: source.revision.digest };
   if (middle !== null && middleCast !== null) {
    const pictureCopy = { productionId: middle.address.productionId, artifactId: "cast", revision: middleCast.revision.revision, digest: middleCast.revision.digest };
    await picture.db.transaction(async (tx) => {
     tx.set(studioArtifactRevisionPath(middle.address.accountId, middle.address.productionId, "cast", pictureCopy.revision), {
      ...middleCast.revision, origin: "transform", author: { kind: "system", component: "test" }, inputDigest: sourceCopy.digest,
      inputs: [{ artifactId: sourceCopy.artifactId, revision: sourceCopy.revision, digest: sourceCopy.digest }], copiedFrom: sourceCopy,
     });
     tx.set(studioLayerArtifactRevisionPath(picture.address.accountId, projectLayer, "cast", shared.revision.revision), {
      ...shared.revision, origin: "change_request", proposalId: "share-test",
      inputs: [{ artifactId: pictureCopy.artifactId, revision: pictureCopy.revision, digest: pictureCopy.digest }], copiedFrom: pictureCopy,
     });
    });
   }
   const options = { hasPasskey: false, timeZone: "UTC", reads: { release: STUDIO_GATE_RELEASE, agentGrants: [] } };
   const readPeople = () => readStudioStageView(picture.rt, picture.address, picture.person, "people", options);
   const fences: ((reader: Pick<StateDatabase, "get">) => Promise<void>)[] = [];
   const allowed = await readStudioStageView(picture.rt, picture.address, picture.person, "people", options, undefined, (fence) => fences.push(fence));
   expect(allowed.status.stamp).not.toBe("held");
   expect(JSON.stringify(allowed.made)).toContain("Other Guest");
   await original.withdraw("ana-ruiz");
   const held = await readPeople();
   expect(held.status).toMatchObject({ stamp: "held", line: "Words withheld because consent is not on record." });
   expect(JSON.stringify(held)).not.toContain("Other Guest");
   expect(JSON.stringify(held)).not.toContain("Ana Ruiz");
   expect(fences).toHaveLength(1);
   await expect(fences[0]!(picture.db)).rejects.toMatchObject({ code: "view_changed" });
   await writeStudioLayerArtifacts(original.db, original.address.accountId, [{
    lineage: { from: "human_input" },
    layer: projectLayer, artifactId: "cast", type: "cast", baseRevision: shared.revision.revision,
    content: { schemaVersion: 1, members: [{ role: "known_person", id: "clean", name: "Clean Guest", personId: "clean-person", rightsRequired: { likeness: false, voice: true } }] },
    author: original.person, origin: "human_edit", summary: "Cast without recording lineage",
   }], { clock: AUDIO_CLOCK });
   const clean = await readPeople();
   expect(clean.status.stamp).not.toBe("held");
   expect(JSON.stringify(clean.made)).toContain("Clean Guest");
  } finally { for (const close of cleanups) await close(); await original.close(); }
 });

 test("a picture production copy cycle fails closed", async () => {
  const w = await audioRecordingFixture({ picture: true });
  try {
   const cast = await readStudioArtifact(w.db, { ...w.address, artifactId: "cast" });
   if (!cast) throw new Error("picture cast missing");
   const self = { productionId: w.address.productionId, artifactId: "cast", revision: cast.revision.revision, digest: cast.revision.digest };
   await w.db.transaction(async (tx) => tx.set(studioArtifactRevisionPath(w.address.accountId, w.address.productionId, "cast", self.revision), {
    ...cast.revision, origin: "transform", author: { kind: "system", component: "test" },
    inputDigest: self.digest, inputs: [{ artifactId: self.artifactId, revision: self.revision, digest: self.digest }], copiedFrom: self,
   }));
   const captured = await captureStudioCopiedConsent(w.db, w.address.accountId, { ...cast.revision, copiedFrom: self });
   expect(await studioCopiedConsent(w.db, captured, new Date(AUDIO_NOW).toISOString())).toEqual({ covered: false, reason: "rights_missing", withdrawnAt: null });
  } finally { await w.close(); }
 });

 test("a historical copy follows its original even after the current source changed", async () => {
  const original = await audioRecordingFixture({ locked: false });
  const series = await readStudioArtifact(original.db, { ...original.address, artifactId: "series-state" });
  if (!series || !series.content || typeof series.content !== "object" || Array.isArray(series.content)) throw new Error("series state missing");
  await writeStudioArtifact(original.db, {
   lineage: { from: "human_input" },
   ...original.address, artifactId: "series-state", type: "series-state", baseRevision: series.revision.revision,
   content: { ...series.content, episodeNumber: 2, inheritance: { kind: "locked", digest: `sha256:${"a".repeat(64)}` } },
   author: original.person, origin: "human_edit", summary: "Distinct episode",
  }, { clock: AUDIO_CLOCK });
  const target = await audioRecordingFixture({ db: original.db, accountId: original.address.accountId, productionId: "historic-target", locked: false });
  try {
   const source = await readStudioArtifact(original.db, { ...original.address, artifactId: "cast" });
   const current = await readStudioArtifact(target.db, { ...target.address, artifactId: "cast" });
   if (!source || !current || current.content === null) throw new Error("cast missing");
   const copy = { productionId: original.address.productionId, artifactId: "cast", revision: source.revision.revision, digest: source.revision.digest };
   await target.db.transaction(async (tx) => tx.set(studioArtifactRevisionPath(target.address.accountId, target.address.productionId, "cast", current.revision.revision), {
    ...current.revision, origin: "transform", author: { kind: "system", component: "test" }, inputDigest: copy.digest,
    inputs: [{ artifactId: copy.artifactId, revision: copy.revision, digest: copy.digest }], copiedFrom: copy,
   }));
   await writeStudioArtifact(target.db, {
    lineage: { from: "human_input" },
    ...target.address, artifactId: "cast", type: "cast", baseRevision: current.revision.revision, content: current.content,
    author: target.person, origin: "human_edit", summary: "Newer cast",
   }, { clock: AUDIO_CLOCK });
   const sourceRef = { productionId: target.address.productionId, artifactId: "cast", revision: current.revision.revision, digest: current.revision.digest };
   const snapshot = await captureStudioCopiedConsent(target.db, target.address.accountId, { ...current.revision, copiedFrom: sourceRef });
   expect(await target.db.transaction((tx) => studioCopiedConsent(tx, snapshot, new Date(AUDIO_NOW).toISOString()))).toEqual({ covered: true });
   await target.db.transaction(async (tx) => tx.delete(hostedProductionPath(original.address.accountId, original.address.productionId)));
   expect(await target.db.transaction((tx) => studioCopiedConsent(tx, snapshot, new Date(AUDIO_NOW).toISOString()))).toEqual({ covered: false, reason: "rights_missing", withdrawnAt: null });
  } finally { await target.close(); await original.close(); }
 });


 test("a copied project cast with no recording lineage clears, but a missing copy source holds", async () => {
  const w = await audioRecordingFixture({ locked: false });
  try {
   await seedAudioDocuments(w.db, w.address);
   const { source, shared, copy } = await projectCopy(w);
   const prior = source.revision.parentRevision === null ? null : await readStudioArtifact(w.db, { ...w.address, artifactId: "cast", revision: source.revision.parentRevision });
   if (!prior) throw new Error("prior cast missing");
   const priorCopy = { productionId: w.address.productionId, artifactId: "cast", revision: prior.revision.revision, digest: prior.revision.digest };
   await w.db.transaction(async (tx) => tx.set(studioArtifactRevisionPath(w.address.accountId, w.address.productionId, "cast", source.revision.revision), {
    ...source.revision, origin: "transform", author: { kind: "system", component: "test" }, inputDigest: priorCopy.digest,
    inputs: [{ artifactId: priorCopy.artifactId, revision: priorCopy.revision, digest: priorCopy.digest }], copiedFrom: priorCopy,
   }));
   const scope = await compiledPlanScope(w);
   const plan = await readStudioArtifact(w.db, { ...w.address, artifactId: "production-plan" });
   if (!plan) throw new Error("compiled plan missing");
   const captured = readStudioAudioPlanProvenance(await w.db.get(studioAudioPlanProvenancePath(w.address, plan.revision.revision, plan.revision.digest)), scope.refs[0]!, plan.revision.inputs);
   expect(captured?.inputs.find((input) => input.ref.artifactId === "cast")?.sources.find((row) => row.layer.kind === "project")?.copies).toEqual([copy, priorCopy]);
   expect(await checkConsent(w, scope)).toEqual({ covered: true });
   const path = studioLayerArtifactRevisionPath(w.address.accountId, projectLayer, "cast", shared.revision.revision);
   const missing = { ...copy, revision: copy.revision + 100 };
   await w.db.transaction(async (tx) => tx.set(path, {
    ...shared.revision, origin: "change_request", proposalId: "share-test",
    inputs: [{ artifactId: missing.artifactId, revision: missing.revision, digest: missing.digest }], copiedFrom: missing,
   }));
   expect(await checkConsent(w, scope)).toEqual({ covered: false, reason: "rights_missing", withdrawnAt: null });
   const orphan = { ...copy, productionId: "missing-production" };
   await w.db.transaction(async (tx) => {
    tx.create(studioArtifactRevisionPath(w.address.accountId, orphan.productionId, orphan.artifactId, orphan.revision), source.revision);
    tx.set(path, {
     ...shared.revision, origin: "change_request", proposalId: "share-test",
     inputs: [{ artifactId: orphan.artifactId, revision: orphan.revision, digest: orphan.digest }], copiedFrom: orphan,
    });
   });
   expect(await checkConsent(w, scope)).toEqual({ covered: false, reason: "rights_missing", withdrawnAt: null });
  } finally { await w.close(); }
 });

 test("a copied project cast follows its source to a withdrawn recording", async () => {
  const w = await audioRecordingFixture();
  try {
   await seedAudioDocuments(w.db, w.address);
   await w.grant("ana-ruiz");
   const recording = await addStudioRecording(w.rt, w.address, { ...w.input, recordingId: "R01" });
   const { source } = await projectCopy(w);
   const path = studioArtifactRevisionPath(w.address.accountId, w.address.productionId, "cast", source.revision.revision);
   await w.db.transaction(async (tx) => tx.set(path, {
    ...source.revision, inputs: [{ artifactId: recording.artifactId, revision: recording.revision, digest: `sha256:${w.input.hex}` }],
   }));
   const scope = await compiledPlanScope(w);
   expect(await checkConsent(w, scope)).toEqual({ covered: true });
   await w.withdraw("ana-ruiz");
   expect(await checkConsent(w, scope)).toEqual({ covered: false, reason: "rights_withdrawn", withdrawnAt: new Date(AUDIO_NOW - 1000).toISOString() });
  } finally { await w.close(); }
 });

 test("effective layered cast resolves to its recorded sources without permitting unknown lineage", async () => {
  const w = await audioRecordingFixture({ locked: false });
  try {
   await seedAudioDocuments(w.db, w.address);
   await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
    lineage: { from: "human_input" },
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
   await expect(w.db.transaction((tx) => assertAgentWorkFenceInTransaction(tx, w.rt, w.address, fence, lease))).rejects.toMatchObject({
    name: "StudioConsentHeld", reason: "rights_withdrawn", withdrawnAt: new Date(AUDIO_NOW - 1000).toISOString(),
   });
  } finally { await w.close(); }
 });

 test("measurement does not dispatch a recording to its worker after withdrawal", async () => {
  const w = await audioRecordingFixture();
  try {
   await w.grant();
   const added = await addStudioRecording(w.rt, w.address, w.input);
   const file = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
   let calls = 0;
   const port = studioMeasurePortOf({
    db: w.db, media: w.store, clock: AUDIO_CLOCK, maxClockSkewMs: 1000,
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
