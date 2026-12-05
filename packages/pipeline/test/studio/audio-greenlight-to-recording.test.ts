import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { describe, expect, test } from "bun:test";
import { GcsArtifactStore } from "../../../core/src/gcs-store.ts";
import { IsolatedMediaClient } from "../../../bridge/src/isolated-media.ts";
import { localInspectionRunner } from "../../../bridge/src/local-inspection.ts";
import { isolatedReviewMediaTool } from "../../../../apps/studio/server/media-tool.ts";
import { fakeSpeech } from "../../../../apps/studio/test/fake-speech.ts";
import { seedAudioDocuments } from "../../../../apps/studio/proof/fixtures/l-ij-audio.ts";
import { studioSharedRoutes } from "../../../../apps/studio/server/routes/shared.ts";
import { signIn, withServer } from "../../../../apps/studio/test/agent-support.ts";
import { recordAudioConsent } from "../../../../apps/studio/test/audio-consent-support.ts";
import { testDeps } from "../../../../apps/studio/test/support.ts";
import { ProductionRepository, hostedProductionPath, type Json, type Production } from "../../src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioCommissionPolicy } from "../../src/hosted/studio/commission.ts";
import { INTENT_UNIT, studioDigest, studioHeadPath, studioPolicyPath, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, finishStudioGateAction, loadStudioBindingState, openStudioIntentReview, readStudioLiveReviewBindings, readStudioProductionView, recompileStudioPlan, startStudioIntent } from "../../src/hosted/studio/controller.ts";
import { loadStudioRun, readStudioHead, type StudioAddress } from "../../src/hosted/studio/controller-core.ts";
import { studioArtifactCurrency, studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { advanceStudioProduction } from "../../src/hosted/studio/production-work.ts";
import { STUDIO_MEDIA_PREFIX } from "../../src/hosted/studio/media-store.ts";
import { ledgerRights } from "../../src/hosted/studio/production-rights.ts";
import { prepareStudioDecision, recordStudioDecision } from "../../src/hosted/studio/review.ts";
import { prepareStudioConsentFence } from "../../src/hosted/studio/audio/consent-fence.ts";
import { readStageBinding, studioStageCallPath, studioStageCallsHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { makeStudioListeningRough } from "../../src/hosted/studio/audio/listening-rough.ts";
import { readStudioTranscripts, transcribeStudioRecording } from "../../src/hosted/studio/audio/transcripts.ts";
import { advanceEditorial } from "../../src/hosted/studio/editorial/advance.ts";
import { studioAudioFirstCut } from "../../src/hosted/studio/editorial/audio-cut.ts";
import { rederiveStudioEditDecision } from "../../src/hosted/studio/edit-decision.ts";
import { lockStudioProduce } from "../../src/hosted/studio/lock.ts";
import { studioRightsHistoryPath, studioRightsPath } from "../../src/hosted/studio/rights-ledger.ts";
import type { RightsRecord } from "../../../core/src/studio/rights.ts";
import { canMakeFinal } from "../../src/hosted/studio/editorial/finishing-candidates.ts";
import { AUDIO_CLOCK, audioRecordingFixture } from "./fixtures/audio-recording.ts";
import { passkeyResponse, testPasskeyVerifier } from "./fixtures/greenlight-passkey.ts";
import { f1Release } from "./fixtures/synthetic-production.ts";

/**
 * Pipeline test only: the local provider route for music is unverified. We seed voice/music clips and the accepted
 * Pages/Transitions calls, render the actual rough with the inspection worker, and use synthetic gate outcomes as the
 * established engine fixture does. The review decisions, intent lock, recording intake and transcription are real functions.
 * The seeded outcomes do not prove the released checks or the provider route.
 */
const release = f1Release();
const screener = { kind: "person" as const, accountId: "audio_screener" };
const leaseOptions = { clock: AUDIO_CLOCK, leaseMs: 60_000, maxClockSkewMs: 1_000, release };

function tone(frequency: number): Uint8Array {
  const result = spawnSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", `sine=frequency=${frequency}:sample_rate=48000:duration=2`, "-c:a", "pcm_s16le", "-f", "wav", "pipe:1"]);
  if (result.status !== 0) throw new Error(result.stderr.toString("utf8"));
  return result.stdout;
}

async function passFixtureGate(db: StudioRuntime["db"], address: StudioAddress, gate: "plan" | "animatic" | "screening", authority: "instrument" | "agent"): Promise<void> {
  const enqueued = await enqueueStudioGateAction(db, address, { unit: INTENT_UNIT, gate, authority }, leaseOptions);
  const lease = await new ProductionRepository(db, address.accountId, { maxClockSkewMs: 1_000, clock: AUDIO_CLOCK })
    .claim(address.productionId, enqueued.action.id, enqueued.production.revision, "audio-fixture", `claim-${enqueued.action.id}`, 60_000);
  if (lease === null) throw new Error("gate action could not be claimed");
  await finishStudioGateAction(db, address, {
    lease, expectedRevision: enqueued.production.revision,
    outcome: { result: "pass", evidenceId: enqueued.action.id, instrumentAvailable: true, detail: "Seeded fixture outcome, not a measured check." }
  }, leaseOptions);
}

async function approve(db: StudioRuntime["db"], address: StudioAddress, stage: "plan" | "screening", actor: typeof screener) {
  const version = await openStudioIntentReview(db, address, stage, {
    release, eligibleReviewersByRole: stage === "plan" ? { owner: [actor] } : { screener: [actor] },
    viewingDigests: [studioDigest(`fixture-${stage}`)], workingDocumentsShown: [],
  }, leaseOptions);
  const prepared = await prepareStudioDecision(db, address, { actor, version: version.version, decision: { value: "approve" } }, { clock: AUDIO_CLOCK });
  const live = await readStudioLiveReviewBindings(db, address, release, prepared.challengeId);
  // The plan and screening approvals accept no recording lineage, so the audio fence covers none: the production greenlight and round paths pass the same.
  const consent = await prepareStudioConsentFence({ db }, address, { refs: [], digests: [] });
  const decisions = await recordStudioDecision(db, address, { challengeId: prepared.challengeId, actor, response: passkeyResponse(prepared) }, { verifier: testPasskeyVerifier, clock: AUDIO_CLOCK, live, consent });
  return decisions[0]!;
}

describe("sound intent through recording with a worker-rendered seeded rough", () => {
  test("screening approves, the engine locks audio and cut, and consent gates a transcribed recording", async () => {
    const w = await audioRecordingFixture({ locked: false, recordingId: "R01" });
    const speech = await fakeSpeech();
    const source = new GcsArtifactStore({ bucket: w.bucket, storageDriver: w.driver, localCacheDir: w.dir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true });
    try {
      await seedAudioDocuments(w.db, w.address);
      const production = await w.db.get<Production>(hostedProductionPath(w.address.accountId, w.address.productionId));
      if (!production || !production.state || typeof production.state !== "object" || Array.isArray(production.state)) throw new Error("production missing");
      const policy = studioCommissionPolicy(w.address.productionId, w.person, new Date(AUDIO_CLOCK()).toISOString(), { medium: "audio", release, confirmed: {} });
      policy.memberships.push({ schemaVersion: 1, scope: "production", scopeId: w.address.productionId, principal: screener, role: "screener", grantedBy: w.person, grantedAt: new Date(AUDIO_CLOCK()).toISOString() });
      await w.db.transaction(async (tx) => {
        tx.delete(studioHeadPath(w.address.accountId, w.address.productionId));
        tx.set(hostedProductionPath(w.address.accountId, w.address.productionId), { ...production, state: { ...production.state as Record<string, Json>, engine: null } });
        tx.set(studioPolicyPath(w.address.accountId, w.address.productionId, 1), policy);
      });
      const compiled = await recompileStudioPlan(w.db, w.address, { clock: AUDIO_CLOCK });
      expect(compiled.failures).toEqual([]);
      if (!compiled.pointer) throw new Error("compiled audio plan missing");
      await startStudioIntent(w.db, w.address, { clock: AUDIO_CLOCK });
      await passFixtureGate(w.db, w.address, "plan", "instrument");
      await passFixtureGate(w.db, w.address, "plan", "agent");
      const planDecision = await approve(w.db, w.address, "plan", w.person);

      const owner = { ...w.address, unitId: "animatic", operation: "audio-fixture" };
      for (const [id, type, frequency] of [
        ["scratch-narration/L01", "scratch-narration", 440], ["scratch-narration/L02", "scratch-narration", 450],
        ["scratch-narration/R01-place", "scratch-narration", 510], ["scratch-narration/R02-place", "scratch-narration", 520],
        ["temp-score", "temp-score", 220],
      ] as const) {
        const media = await w.store.put(owner, tone(frequency), "audio/wav");
        const state = await loadStudioBindingState(w.db, w.address, release);
        const binding = studioArtifactInputDigest(state, id);
        if (!binding.ok) throw new Error(binding.reasons.join("; "));
        await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [{ artifactId: "production-plan", revision: compiled.pointer.revision, digest: compiled.pointer.digest }] },
          ...w.address, artifactId: id, type, baseRevision: null, content: null, digest: media.digest,
          author: { kind: "system", component: "audio-proof-fixture" }, origin: "transform", summary: "Seeded local audio", inputs: [{ artifactId: "production-plan", revision: compiled.pointer.revision, digest: compiled.pointer.digest }], inputDigest: binding.digest
        }, { clock: AUDIO_CLOCK });
      }
      for (const id of ["pages", "bridges"] as const) {
        const { binding } = await readStageBinding(w.db, w.address, loadStudioStageRegistry().byId[id], release);
        const callId = `call_${id}`;
        await w.db.transaction(async (tx) => {
          tx.set(studioStageCallsHeadPath(w.address, id), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: w.address.productionId, stageId: id, callIds: [callId] });
          tx.set(studioStageCallPath(w.address, id, callId), {
            schemaVersion: 1, id: callId, productionId: w.address.productionId, stageId: id,
            call: "accept", binding, version: null, noteIds: [], actor: w.person, createdAt: new Date(AUDIO_CLOCK()).toISOString()
          });
        });
      }
      const client = new IsolatedMediaClient(source, { localRunner: localInspectionRunner({ spawnChild: speech.spawn }) });
      const tool = isolatedReviewMediaTool(client, w.store);
      const rt: StudioRuntime = { ...w.rt, release, media: { ...w.media, tool } };
      const rough = await makeStudioListeningRough(rt, w.address, { startedBy: { kind: "decision", stageId: "shot-plan", id: planDecision.id, at: planDecision.createdAt, person: planDecision.actor } });
      expect(rough.kind).toBe("recorded");
      expect((await readStudioArtifact(w.db, { ...w.address, artifactId: "animatic" }))?.revision.origin).toBe("transform");

      await passFixtureGate(w.db, w.address, "animatic", "instrument");
      await passFixtureGate(w.db, w.address, "screening", "instrument");
      const screening = await approve(w.db, w.address, "screening", screener);
      expect(screening.decision).toBe("approve");
      // Regression (on main since #333): a human decision is recorded on the gate binding, so the stage view must judge it against that binding.
      await w.db.transaction(async (tx) => tx.set(studioTitlePath(w.address.accountId, w.address.productionId), { format: STUDIO_TITLE_FORMAT, title: "A recorded conversation" }));
      const accepted = { hasPasskey: true, timeZone: "UTC", reads: { release, agentGrants: [] } };
      for (const stageId of ["shot-plan", "screening"] as const) {
        expect((await readStudioStageView({ ...w.rt, release, media: w.media }, w.address, w.person, stageId, accepted)).status.stamp).toBe("passed");
      }
      const step = await advanceStudioProduction(rt, w.address, { kind: "work_finished" });
      expect(step.held).toEqual([]);
      const head = await readStudioHead(w.db, w.address);
      if (!head) throw new Error("intent head missing");
      const run = await loadStudioRun(w.db, w.address, head);
      expect(run.run.stations.find((station) => station.slug === "intent")?.status).toBe("locked");
      expect(run.run.stations.find((station) => station.slug === "produce")?.units.map((unit) => unit.id).sort()).toEqual(["audio", "cut"]);

      const bytes = tone(440), hex = createHash("sha256").update(bytes).digest("hex");
      await expect(addStudioRecording(rt, w.address, { person: w.person, recordingId: "R01", bytes, hex, mediaType: "audio/wav" }))
        .rejects.toMatchObject({ code: "consent_missing", line: "Ana Ruiz has no consent on record for this recording. Add their consent in the shared library first." });
      const deps = testDeps({ db: w.db, clock: { now: AUDIO_CLOCK } });
      const session = await signIn(deps, w.address.accountId);
      const grant = await withServer(deps, [studioSharedRoutes(w.rt)], (port) => recordAudioConsent(port, session, deps, w.address.productionId, "ana-ruiz"));
      const added = await addStudioRecording(rt, w.address, { person: w.person, recordingId: "R01", bytes, hex, mediaType: "audio/wav" });
      expect(added).toMatchObject({ artifactId: "recording/R01/1", revision: 1, setRevision: 1 });
      const transcript = await transcribeStudioRecording(rt, w.address, "R01");
      if (transcript === null) throw new Error("the fake recognizer returned no transcript");
      expect(transcript).toMatchObject({ recordingId: "R01", text: "Hello, world!", recording: { digest: `sha256:${hex}` } });
      expect(await readStudioTranscripts(w.db, w.address)).toEqual([transcript]);
      // Regression (fixed from main): the transcript carries the graph's own digest of its inputs, so it reads as current while its recording is.
      const afterTranscript = await loadStudioBindingState(w.db, w.address, release);
      const transcriptBinding = studioArtifactInputDigest(afterTranscript, "transcript/R01/1");
      const storedTranscript = await readStudioArtifact(w.db, { ...w.address, artifactId: "transcript/R01/1" });
      expect(transcriptBinding.ok && storedTranscript?.revision.inputDigest === transcriptBinding.digest).toBe(true);
      expect(studioArtifactCurrency(afterTranscript, "transcript/R01/1").current).toBe(true);
      expect((await ledgerRights(w.db, w.address)).some((use) => use.kind === "consent" && use.scopeId === "R01" && use.cites === grant.useId)).toBe(true);
      const view = await readStudioProductionView(w.db, w.address, release);
      expect(view.state.medium).toBe("audio");
      expect(view.state.audioPlan?.ok).toBe(true);
      expect(view.state.plan).toEqual({ ok: false, failures: [{ field: "medium", reason: "a sound-only production has no picture plan" }] });
      const editorial = { ...rt, editorial: { worker: null, jobs: { start: async () => false } } };
      expect(await advanceEditorial(editorial, w.address)).toEqual({ renderIds: [], started: false });
      expect(await canMakeFinal(editorial, w.address)).toMatchObject({ ok: false, line: "This stage waits for the picture lock: the picture has to stop changing first." });
      expect((await loadStudioRun(w.db, w.address, (await readStudioHead(w.db, w.address))!)).run.stations.find((station) => station.slug === "produce")?.status).not.toBe("locked");

      // A recording outside the edit is not the lock's subject. Once the take is cut in, its withdrawal must hold the lock.
      await expect(lockStudioProduce(w.db, w.address, leaseOptions)).rejects.toMatchObject({ message: "produce is not locked: a unit has not passed" });
      const file = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${hex}` };
      const cut = studioAudioFirstCut([{ recordingId: "R01", order: 1, file, frames: 60 }], new Map(), 30);
      if (!cut) throw new Error("audio cut missing");
      for (const [artifactId, content] of [["timeline", cut.timeline], ["sound-edit", cut.soundEdit]] as const) {
        await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [file] },
          ...w.address, artifactId, type: artifactId, baseRevision: null,
          content: content as unknown as Json, author: w.person, origin: "human_edit", summary: `Fixture ${artifactId}`
        }, { clock: AUDIO_CLOCK });
      }
      await rederiveStudioEditDecision(w.db, w.address, { clock: AUDIO_CLOCK });
      await expect(lockStudioProduce(w.db, w.address, leaseOptions)).rejects.toMatchObject({ message: "produce is not locked: a unit has not passed" });
      const layer = { kind: "project" as const, projectId: "own" };
      await w.db.transaction(async (tx) => {
        const path = studioRightsPath(w.address.accountId, layer, grant.useId);
        const original = await tx.get<RightsRecord>(path);
        if (!original) throw new Error("the consent grant is missing");
        tx.create(studioRightsHistoryPath(w.address.accountId, layer, original.useId, 1), original);
        tx.set(path, { ...original, status: "withdrawn", withdrawnAt: new Date(AUDIO_CLOCK() - 1000).toISOString(), withdrawnBy: w.person });
      });
      await expect(lockStudioProduce(w.db, w.address, leaseOptions)).rejects.toMatchObject({
        message: "produce is not locked: a recording has no consent on record", reasons: ["recording consent is rights_withdrawn"],
      });
    } finally { await source.dispose(); await speech.dispose(); await w.close(); }
  }, 180_000);
});
