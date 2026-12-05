import { generateKeyPairSync, sign } from "node:crypto";
import { costAttestationSigningBytes, type VerifiedCostAttestationStatement } from "../../../../packages/pipeline/src/hosted/cost-attestation.ts";
import { readOperationLedger } from "../../../../packages/pipeline/src/hosted/operation-ledger.ts";
import { hostedOperationPath, type ProviderOperation } from "../../../../packages/pipeline/src/hosted/operation-state.ts";
import { settleStudioOperation } from "../../../../packages/pipeline/src/hosted/studio/settlement.ts";
import { validateCaptions } from "../../../../packages/core/src/studio/documents/captions.ts";
import { cutModelOfVersion } from "../../../../packages/pipeline/src/hosted/studio/editorial/cut-model.ts";
import { finishedReviewSource } from "../../../../packages/pipeline/src/hosted/studio/editorial/review-sources-finishing.ts";
import { requestStudioReviewMedia } from "../../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { studioRuntimeOf } from "../../server/app.ts";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { withArtifactScope } from "../../../../packages/core/src/gcs-store.ts";
import { validateTimeline } from "../../../../packages/core/src/studio/documents/timeline.ts";
import { MemoryStateDatabase } from "../../../../packages/pipeline/src/hosted/memory-state.ts";
import type { Json } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../../../packages/pipeline/src/hosted/studio/commission.ts";
import { openStudioCutReview, readStudioProductionView } from "../../../../packages/pipeline/src/hosted/studio/controller.ts";
import { CUT_UNIT, shotUnit, studioDigest } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { resolveStudioUnits } from "../../../../packages/pipeline/src/hosted/studio/lock.ts";
import { studioArtifactInputDigest } from "../../../../packages/pipeline/src/hosted/studio/graph.ts";
import { rederiveStudioEditDecision } from "../../../../packages/pipeline/src/hosted/studio/edit-decision.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../../../packages/pipeline/src/hosted/studio/kind.ts";
import { readStageBinding, studioStageCallPath, studioStageCallsHeadPath, type StageId } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import { F3_SHOT_IDS, f3Documents, f3SoundEdit, f3Timeline, seedF3 } from "../../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { spend } from "../../../../packages/pipeline/test/studio/fixtures/l-prod-world.ts";
import { ACCOUNT, ADDRESS, APPROVER, OPTIONS, clock, committedFixture, decide, lockIntent, opening, ownMedia, passAudio, person, requireGenerated, reviewStills, runGate, runtimeOf, takeRefs, writeNamedDocument, type Seeded } from "../../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { fixtureCheckRun } from "../../../../packages/pipeline/test/studio/fixtures/check-run.ts";
import { seedCheckCalls } from "../../../../packages/pipeline/test/studio/fixtures/synthetic-production.ts";
import type { StudioLocalStack } from "../../server/local-stack.ts";

const exec = promisify(execFile);
export async function seedDeliveryCut(db: MemoryStateDatabase = new MemoryStateDatabase(), outputs: "both" | "picture" | "sound" = "both"): Promise<Seeded> {
  const documents = f3Documents({ generatedTakeFrames: 120, resolution: { width: 1280, height: 720 } }).map((doc) => {
    if (!doc.content || typeof doc.content !== "object" || Array.isArray(doc.content)) return doc;
    if (doc.artifactId === "constraints") {
      const timebase = doc.content.timebase as Record<string, Json>;
      return { ...doc, content: { ...doc.content, timebase: { ...timebase, fps: 30 } } };
    }
    if (doc.artifactId === "deliverables") return { ...doc, content: { schemaVersion: 1, outputs: {
      ...(outputs === "sound" ? {} : { "master/16x9": { kind: "picture", aspect: "16:9", resolution: { width: 1280, height: 720 }, fps: 30 } }),
      ...(outputs === "picture" ? {} : { "master/soundtrack": { kind: "sound", mixTarget: "-20 LUFS stereo" } }),
    } } };
    if (doc.artifactId === "script" && outputs === "sound") return { ...doc, content: { ...doc.content, lines: [...(doc.content.lines as Json[]), { id: "l2", beatId: "b3", text: "The light crosses the floor." }] } };
    return doc;
  });
  const seeded = await seedF3(db, { clock, ownerAccountId: ACCOUNT, generatedTakeFrames: 120,
    custom: { address: ADDRESS, documents, shotIds: F3_SHOT_IDS, cueIds: ["l1"], mediaDigest: async () => null } });
  // Arm package-inspection (document medium, check "spec") with a fixture confirmation, as confirmedProduceRelease arms the other required instruments.
  const PACKAGE_CHECK = "package-inspection";
  const packageEntry = seeded.release.instruments[PACKAGE_CHECK];
  const manifestDigest = packageEntry?.controls["document"];
  if (packageEntry === undefined || manifestDigest === undefined) throw new Error("the release has no package-inspection document control");
  const checks = ["spec"];
  const runId = "delivery-package-inspection";
  const run = fixtureCheckRun(PACKAGE_CHECK, "document", manifestDigest, runId, checks, null);
  const recordDigest = studioDigest({ schema: "studio-check-confirmation-v1", instrument: PACKAGE_CHECK, medium: "document", manifestDigest, runId, runDigest: run.head.runDigest, checks, judge: null });
  const callId = `check-call-${studioDigest({ instrument: PACKAGE_CHECK, medium: "document", manifestDigest })}`;
  const call = { format: "studio-check-call-v1", callId, call: "accept", instrument: PACKAGE_CHECK, medium: "document", manifestDigest, runId, runDigest: run.head.runDigest, checks, judge: null, recordDigest, actor: { kind: "person", accountId: ACCOUNT }, credentialId: "fixture", challengeId: "fixture", at: "2026-11-16T00:00:00.000Z" };
  await seedCheckCalls(db, [{ path: `studioChecks/${PACKAGE_CHECK}~document/calls/${Buffer.from(callId).toString("base64url")}`, value: call }, ...run.withCall(callId)]);
  const release = { ...seeded.release, instruments: { ...seeded.release.instruments, [PACKAGE_CHECK]: { ...packageEntry, armed: { ...packageEntry.armed, document: { confirmation: { callId, recordDigest }, checks, judge: null } } } } };
  const world: Seeded = { db, seeded: { ...seeded, release }, release };
  await ensureStudioTitle(db, ADDRESS, "Delivery fixture");
  await ensureStudioIndexEntry(db, ACCOUNT, ADDRESS.productionId, new Date(clock()).toISOString());
  await lockIntent(world.db, world.release, person(ACCOUNT));
  // F3 generates synthetic take bytes in its own MemoryArtifacts, not the local media store; its cut proxy below
  // likewise has only an ownership grant. Background editorial renders may therefore report source_missing.
  // This delivery lane does not prove editorial rendering: writeDeliveryFixturePrograms supplies actual finished
  // picture and mix bytes, bound to the editorial inputs, for the real masters and package work.
  const worker = runtimeOf(world.release, spend);
  for (const id of F3_SHOT_IDS) {
    await requireGenerated(db, worker, id, "shot-still");
    await runGate(db, world.release, shotUnit(id), "still", "instrument");
  }
  await reviewStills(db, world.release, F3_SHOT_IDS, Object.fromEntries(F3_SHOT_IDS.map((id) => [id, "approve"])));
  for (const id of F3_SHOT_IDS) {
    await requireGenerated(db, worker, id, "take");
    await runGate(db, world.release, shotUnit(id), "technical", "instrument");
    await runGate(db, world.release, shotUnit(id), "review", "agent");
  }
  await resolveStudioUnits(db, ADDRESS, { ...OPTIONS, release: world.release });
  await passAudio(world.db, world.release);
  const takes = await takeRefs(world.db, F3_SHOT_IDS);
  const cutShots = ["SH01", "SH02", "SH03"] as const;
  const timeline = { schemaVersion: 1, fps: 30,
    items: cutShots.map((shotId) => ({ kind: "take", shotId, take: { artifactId: takes[shotId]!.artifactId, revision: takes[shotId]!.revision, digest: takes[shotId]!.digest }, inFrame: 0, outFrame: 30 })),
    transitions: [
      { from: "SH01", to: "SH02", method: "cut", frames: 0, audioRelation: "none" },
      { from: "SH02", to: "SH03", method: "cut", frames: 0, audioRelation: "none" },
    ] };
  await writeNamedDocument(db, "timeline", timeline);
  await writeNamedDocument(db, "sound-edit", f3SoundEdit(30));
  await rederiveStudioEditDecision(db, ADDRESS, { clock });
  const edit = await readStudioArtifact(db, { ...ADDRESS, artifactId: "edit-decision" });
  if (!edit) throw new Error("delivery fixture has no edit decision");
  const state = (await readStudioProductionView(db, ADDRESS, world.release)).state;
  const binding = studioArtifactInputDigest(state, "cut-proxy");
  if (!binding.ok) throw new Error(`cut proxy: ${binding.reasons.join("; ")}`);
  const digest = studioDigest({ fixture: "delivery-cut-proxy" });
  await ownMedia(db, digest, "video/mp4");
  await writeStudioArtifact(db, { lineage: { from: "no_recording_content" }, ...ADDRESS, artifactId: "cut-proxy", type: "cut-proxy", baseRevision: null,
    content: null, digest, author: { kind: "system", component: "delivery-fixture" }, origin: "transform",
    inputs: [{ artifactId: "edit-decision", revision: edit.revision.revision, digest: edit.revision.digest }],
    inputDigest: binding.digest, summary: "Fixture cut proxy" }, { clock });
  await runGate(db, world.release, CUT_UNIT, "cut_lock", "instrument");
  const review = await openStudioCutReview(db, ADDRESS, opening(world.release), OPTIONS);
  await decide(db, world.release, APPROVER, review.version, { decision: { value: "approve" } });
  for (const id of ["picture-treatment", "mix", "titles"] as const) await writeNamedDocument(world.db, id, committedFixture(id));
  // The committed captions span the whole episode; this program is 90 frames, so its cues are fitted to it.
  const cues = [["l1", "The room opens in the morning light.", 0, 30], ["l2", "The light crosses the floor.", 30, 60], ["l3", "The room holds the last of the light.", 60, 90]] as const;
  await writeNamedDocument(world.db, "captions", { schemaVersion: 1, timingSource: "narration_cues",
    cues: cues.map(([cueId, text, fromFrame, toFrame]) => ({ cueId, text, fromFrame, toFrame })) });
  // The provider calls above are wire fakes. Settle their zero-cost fixture invoices through the real accounting path.
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  for (const entry of await readOperationLedger(db, ACCOUNT, ADDRESS.productionId)) {
    const operation = await db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, entry.operationId));
    if (operation?.state !== "result_ready") continue;
    if (!operation.dispatchNonce) throw new Error("fixture operation has no dispatch nonce");
    const statement: VerifiedCostAttestationStatement = {
      schema: 1, accountId: ACCOUNT, operationId: operation.id, dispatchNonce: operation.dispatchNonce,
      providerJobId: operation.providerJobId, provider: operation.provider, model: operation.model,
      credentialRevision: operation.credentialRevision, actualMicros: 0, invoiceReference: `local-fake-${operation.id}`,
      invoiceDate: "2026-11-12", signerId: "delivery-fixture",
    };
    const outcome = await settleStudioOperation(db, ADDRESS, operation.id, {
      store: worker.artifacts, readBytes: async (digest) => worker.artifacts.bytesOf(digest).bytes,
      resolveCredential: async () => null, clock, trustedCostSignerKeys: { "delivery-fixture": publicKey },
      attestations: [{ statement, signature: sign(null, costAttestationSigningBytes(statement), privateKey).toString("base64") }],
    });
    if (outcome.status !== "settled") throw new Error(`fixture settlement did not complete: ${JSON.stringify(outcome)}`);
  }
  return world;
}

/** Stand in for editorial stage calls already covered by the editorial lane. */
export async function acceptDeliveryFixtureStage(world: Seeded, stageId: StageId): Promise<void> {
  const { binding } = await readStageBinding(world.db, ADDRESS, loadStudioStageRegistry().byId[stageId], world.release);
  const id = `call_delivery_fixture_${stageId}`;
  await world.db.transaction(async (tx) => {
    tx.set(studioStageCallPath(ADDRESS, stageId, id), { schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId, call: "accept", binding, version: 1, noteIds: [], actor: person(ACCOUNT), createdAt: new Date(clock()).toISOString() });
    tx.set(studioStageCallsHeadPath(ADDRESS, stageId), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId, callIds: [id] });
  });
}

/** The two formats are authored fixture documents, with current graph inputs. */
export async function writeDeliveryFixtureSpecifications(world: Seeded, override?: readonly { id: string; content: Json }[]): Promise<void> {
  const loudness = { targetLufs: -20, toleranceLu: 1.5, maxLoudnessRangeLu: 6, maxTruePeakDbfs: -3 };
  const specs: readonly { id: string; content: Json }[] = override ?? [
    { id: "16x9", content: { schemaVersion: 1, deliverableId: "16x9", kind: "picture", container: "mp4", codec: "h264", colour: "bt709", raster: { width: 1280, height: 720 }, fps: 30, audio: { codec: "aac", sampleRate: 48000, channels: 2 }, captionFormat: "webvtt", loudness } },
    { id: "soundtrack", content: { schemaVersion: 1, deliverableId: "soundtrack", kind: "sound", container: "m4a", codec: "aac", sampleRate: 48000, channels: 2, transcript: "none", chapters: "none", loudness } },
  ];
  for (const spec of specs) {
    const artifactId = `master-spec/${spec.id}`;
    const state = (await readStudioProductionView(world.db, ADDRESS, world.release)).state;
    const binding = studioArtifactInputDigest(state, artifactId);
    if (!binding.ok) throw new Error(`${artifactId}: ${binding.reasons.join("; ")}`);
    const deliverables = state.artifacts.get("deliverables");
    if (!deliverables) throw new Error("delivery fixture has no deliverables");
    await writeStudioArtifact(world.db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId, type: "master-spec", baseRevision: null,
      content: spec.content, author: person(ACCOUNT), origin: "human_edit", inputDigest: binding.digest,
      inputs: [{ artifactId: "deliverables", revision: deliverables.revision, digest: deliverables.digest }], summary: `Fixture ${spec.id} format` }, { clock });
  }
}

/** Writes the next revision of one master specification with a changed content, under the current inputs (as the stage's change writes it). */
export async function reviseDeliveryMasterSpec(world: Seeded, id: "16x9" | "soundtrack", change: (content: Json) => Json): Promise<number> {
  const artifactId = `master-spec/${id}`;
  const current = await readStudioArtifact(world.db, { ...ADDRESS, artifactId });
  if (!current) throw new Error(`${artifactId} is missing`);
  const state = (await readStudioProductionView(world.db, ADDRESS, world.release)).state;
  const binding = studioArtifactInputDigest(state, artifactId);
  if (!binding.ok) throw new Error(`${artifactId}: ${binding.reasons.join("; ")}`);
  const deliverables = state.artifacts.get("deliverables");
  if (!deliverables) throw new Error("delivery fixture has no deliverables");
  await writeStudioArtifact(world.db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId, type: "master-spec", baseRevision: current.revision.revision,
    content: change(current.content as Json), author: person(ACCOUNT), origin: "human_edit", inputDigest: binding.digest,
    inputs: [{ artifactId: "deliverables", revision: deliverables.revision, digest: deliverables.digest }], summary: `Fixture ${id} revised` }, { clock });
  return current.revision.revision + 1;
}

/** Store genuine picture and sound bytes and bind their revisions to the current editorial inputs. */
export async function writeDeliveryFixturePrograms(world: Seeded, local: StudioLocalStack): Promise<{ frames: number; fps: number }> {
  const media = local.deps.media;
  if (!media) throw new Error("delivery fixture needs the local media store");
  const timeline = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "timeline" });
  const parsed = validateTimeline(timeline?.content);
  if (!parsed.valid) throw new Error("delivery fixture has no valid timeline");
  const frames = parsed.value.items.reduce((sum, item) => sum + (item.kind === "take" ? item.outFrame - item.inFrame : item.durationInFrames), 0)
    - parsed.value.transitions.filter((item) => item.method === "dissolve").reduce((sum, item) => sum + item.frames, 0);
  const fps = parsed.value.fps;
  if (frames !== 90 || fps !== 30) throw new Error(`delivery fixture expected 90 frames at 30 fps, got ${frames} at ${fps}`);
  const directory = await mkdtemp(join(tmpdir(), "delivery-fixture-"));
  try {
    const picture = join(directory, "finished.mp4"), sound = join(directory, "mix.wav");
    // The sound is an exact sample budget: 134,400 samples (2.8 s at 48 kHz), 0.2 s short of the picture's 3 s and clear of the 3.0 to 3.4 s band in
    // which a loudness range of a steady tone is unreliable (its AAC length differs by a few milliseconds between ffmpeg builds). The picture is
    // bounded by its frame count and the mix is written first, so no muxer or -shortest decides either extent.
    await exec("ffmpeg", ["-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-af", "atrim=end_sample=134400", "-c:a", "pcm_s16le", sound]);
    await exec("ffmpeg", ["-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", `testsrc=size=1280x720:rate=${fps}`, "-i", sound, "-frames:v", String(frames), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "2", picture]);
    for (const [artifactId, file, mime, sources] of [
      ["program-mix", sound, "audio/wav", ["edit-decision", "mix"]],
      ["finished-cut", picture, "video/mp4", ["edit-decision", "picture-treatment", "titles", "program-mix"]],
    ] as const) {
      const state = (await readStudioProductionView(world.db, ADDRESS, world.release)).state;
      const binding = studioArtifactInputDigest(state, artifactId);
      if (!binding.ok) throw new Error(`${artifactId}: ${binding.reasons.join("; ")}`);
      const inputs = sources.map((id) => {
        const item = state.artifacts.get(id);
        if (!item) throw new Error(`${artifactId} needs ${id}`);
        return { artifactId: id, revision: item.revision, digest: item.digest };
      });
      const bytes = new Uint8Array(await readFile(file));
      const actual = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () => media.store.put({ ...ADDRESS, unitId: "cut", operation: "delivery-fixture" }, bytes, mime));
      const previous = await readStudioArtifact(world.db, { ...ADDRESS, artifactId });
      await writeStudioArtifact(world.db, { lineage: { from: "no_recording_content" }, ...ADDRESS, artifactId, type: artifactId, baseRevision: previous?.revision.revision ?? null, content: null, digest: actual.digest, author: { kind: "system", component: "delivery-fixture" }, origin: "transform", inputs, inputDigest: binding.digest, summary: `Fixture ${artifactId}` }, { clock });
    }
    return { frames, fps };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** The fixture's real finished program supplies the Final checks review copy without rendering its synthetic source takes. */
export async function requestDeliveryFixtureQcCopy(world: Seeded, local: StudioLocalStack): Promise<number> {
  const media = local.deps.media;
  if (!media) throw new Error("delivery fixture needs the local media store");
  const [finished, edit, captions] = await Promise.all([
    readStudioArtifact(world.db, { ...ADDRESS, artifactId: "finished-cut" }),
    readStudioArtifact(world.db, { ...ADDRESS, artifactId: "edit-decision" }),
    readStudioArtifact(world.db, { ...ADDRESS, artifactId: "captions" }),
  ]);
  if (!finished || !edit) throw new Error("delivery fixture has no finished cut or edit decision");
  const model = await cutModelOfVersion(world.db, ADDRESS, edit.revision.revision);
  const parsedCaptions = validateCaptions(captions?.content);
  if (!model || !parsedCaptions.valid) throw new Error("delivery fixture has no cut model or captions");
  const version = finished.revision.revision;
  // This short fixture needs a playable program, not duplicate full-length transition windows.
  const source = { ...finishedReviewSource(model, { productionId: ADDRESS.productionId, digest: finished.revision.digest }, "qc", version, parsedCaptions.value), joins: [] };
  await withArtifactScope({ untilMs: Date.now() + 60_000 }, () =>
    requestStudioReviewMedia({ ...studioRuntimeOf(local.deps), media }, ADDRESS, source, null));
  return version;
}
