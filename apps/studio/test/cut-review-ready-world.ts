import { generateKeyPairSync, sign } from "node:crypto";
import { costAttestationSigningBytes, type VerifiedCostAttestationStatement } from "../../../packages/pipeline/src/hosted/cost-attestation.ts";
import { readOperationLedger } from "../../../packages/pipeline/src/hosted/operation-ledger.ts";
import { hostedOperationPath, type ProviderOperation } from "../../../packages/pipeline/src/hosted/operation-state.ts";
import { settleStudioOperation } from "../../../packages/pipeline/src/hosted/studio/settlement.ts";
import { writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { rederiveStudioEditDecision } from "../../../packages/pipeline/src/hosted/studio/edit-decision.ts";
import { F3_SHOT_IDS, f3SoundEdit, f3Timeline, seedF3 } from "../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { ADDRESS, claimAction, clock, FLOW_TAKE_FRAMES, lockIntent, OPTIONS, passAllShots, passAudio, person, runtimeOf, takeRefs } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { spend } from "../../../packages/pipeline/test/studio/fixtures/l-prod-spend-setup.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { studioEditorialRenderId } from "../../../packages/core/src/studio/editorial-render.ts";
import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { CUT_UNIT, studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, finishStudioGateAction, readStudioProductionView } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { studioArtifactInputDigest } from "../../../packages/pipeline/src/hosted/studio/graph.ts";
import { editorialRenderIndexPath, editorialRenderPath } from "../../../packages/pipeline/src/hosted/studio/editorial/renders.ts";
import { editorialReviewSource } from "../../../packages/pipeline/src/hosted/studio/stages/cut.ts";
import { requestStudioReviewMedia, studioReviewMediaFor } from "../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { readStageBinding, studioStageCallPath, studioStageCallsHeadPath } from "../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { loadStudioStageRegistry } from "../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import type { MemberWorld } from "./member-support.ts";

/** Seed the real editorial inputs with the existing fake provider transports. */
export async function cutReviewInputs() {
  const db = new MemoryStateDatabase();
  const address = ADDRESS;
  const { accountId } = address;
  const owner = person(accountId);
  const { release } = await seedF3(db, { clock, ownerAccountId: accountId, generatedTakeFrames: FLOW_TAKE_FRAMES });
  await lockIntent(db, release, owner, address);
  const worker = runtimeOf(release, spend, undefined, accountId);
  await passAllShots(db, worker, release, { address });
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  for (const entry of await readOperationLedger(db, accountId, address.productionId)) {
    const operation = await db.get<ProviderOperation>(hostedOperationPath(accountId, entry.operationId));
    if (operation?.state !== "result_ready" || !operation.dispatchNonce) throw new Error(`fixture operation is not ready: ${entry.operationId}`);
    const statement: VerifiedCostAttestationStatement = {
      schema: 1, accountId, operationId: operation.id, dispatchNonce: operation.dispatchNonce,
      providerJobId: operation.providerJobId, provider: operation.provider, model: operation.model,
      credentialRevision: operation.credentialRevision, actualMicros: 0, invoiceReference: `local-fake-${operation.id}`,
      invoiceDate: "2026-11-12", signerId: "cut-fixture",
    };
    const outcome = await settleStudioOperation(db, address, operation.id, {
      store: worker.artifacts, readBytes: async (digest) => worker.artifacts.bytesOf(digest).bytes,
      resolveCredential: async () => null, clock, trustedCostSignerKeys: { "cut-fixture": publicKey },
      attestations: [{ statement, signature: sign(null, costAttestationSigningBytes(statement), privateKey).toString("base64") }],
    });
    if (outcome.status !== "settled") throw new Error(`fixture settlement: ${JSON.stringify(outcome)}`);
  }
  await passAudio(db, release, address);
  const takes = await takeRefs(db, F3_SHOT_IDS, address);
  for (const [artifactId, content] of [["timeline", f3Timeline(takes, FLOW_TAKE_FRAMES)], ["sound-edit", f3SoundEdit(FLOW_TAKE_FRAMES)]] as const) {
    await writeStudioArtifact(db, {
      ...address, artifactId, type: artifactId, baseRevision: null, content, author: owner,
      origin: "human_edit", lineage: { from: "human_input" }, summary: `Fixture ${artifactId}`
    }, { clock });
  }
  await rederiveStudioEditDecision(db, address, { clock });
  return { db, address, release, owner };
}

/** Create a real playable local review copy and bind human inputs and instrument evidence. */
export async function finishCutReview(world: MemberWorld): Promise<void> {
  const { db, address, release } = world;
  const runtime = world.stack.composition().runtime;
  if (!runtime.media) throw new Error("local media runtime missing");
  const rt = { ...runtime, media: runtime.media, release };
  const before = await readStudioProductionView(db, address, release);
  const decision = before.state.artifacts.get("edit-decision");
  if (!decision) throw new Error("no edit decision");
  const ref = { artifactId: "edit-decision", revision: decision.revision, digest: decision.digest };
  const binding = studioArtifactInputDigest(before.state, "cut-proxy");
  if (!binding.ok) throw new Error(`cut proxy: ${binding.reasons.join("; ")}`);
  const rendered = Bun.spawnSync(["ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=24",
    "-frames:v", String(48 + 3 * FLOW_TAKE_FRAMES), "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"],
    { stdout: "pipe", stderr: "pipe" });
  if (rendered.exitCode !== 0) throw new Error(`fixture video: ${rendered.stderr.toString()}`);
  const clip = rendered.stdout;
  const stored = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () =>
    rt.media.store.put({ ...address, unitId: "cut-fixture", operation: "program" }, clip, "video/mp4"));
  await writeStudioArtifact(db, {
    ...address, artifactId: "cut-proxy", type: "cut-proxy", baseRevision: null,
    content: null, digest: stored.digest, author: { kind: "system", component: "cut-fixture" }, origin: "transform",
    lineage: { from: "sources", refs: [ref] }, inputs: [ref], inputDigest: binding.digest, summary: "Fixture cut proxy"
  }, { clock });
  const planDigest = studioDigest("cut-fixture-render");
  const subject = { stageId: "cut" as const, version: decision.revision, candidateId: null };
  const renderId = studioEditorialRenderId("cut", planDigest, subject);
  const at = new Date(clock()).toISOString();
  await db.transaction(async (tx) => {
    tx.set(editorialRenderIndexPath(address), { format: "studio-editorial-render-index-v1", schemaVersion: 1, bySubject: { [`cut/${decision.revision}`]: renderId }, open: [] });
    tx.set(editorialRenderPath(address, renderId), {
      format: "studio-editorial-render-v1", schemaVersion: 1, identityVersion: 2, renderId,
      productionId: address.productionId, kind: "cut", profile: "cut-v1", planDigest, subject, inputs: [ref], writes: null,
      state: "finished", attempt: 1, lease: null, timeline: null, failure: null, workEpoch: null,
      outcome: { schemaVersion: 1, status: "ok", reason: null, detail: "", outputs: [{ name: "program", digest: stored.digest, bytes: stored.bytes, mediaType: "video/mp4" }], facts: null, measurements: [], probes: [], silences: [], tool: { name: "ffmpeg", version: "fixture" }, wallMs: 1 },
      worker: { service: "studio-assembly", vcpu: 8, memoryGib: 16 }, createdAt: at, updatedAt: at
    });
  });
  const source = await editorialReviewSource(rt, address, decision.revision, "cut-review");
  if (!source) throw new Error("cut source missing");
  await withArtifactScope({ untilMs: Date.now() + 60_000 }, () => requestStudioReviewMedia(rt, address, source, null));
  const deadline = Date.now() + 50_000;
  for (; ;) {
    const result = await studioReviewMediaFor(db, address, "cut-review", decision.revision);
    if (result?.state.state === "finished") break;
    if (result?.state.state === "failed" || Date.now() >= deadline) throw new Error(`review worker: ${JSON.stringify(result?.state)}`);
    await Bun.sleep(100);
  }
  for (const stageId of ["cut", "continuity", "sound-edit"] as const) {
    const { binding: stageBinding } = await readStageBinding(db, address, loadStudioStageRegistry().byId[stageId], release);
    const id = `call_fixture_${stageId.replaceAll("-", "_")}`;
    await db.transaction(async (tx) => {
      tx.set(studioStageCallPath(address, stageId, id), { schemaVersion: 1, id, productionId: address.productionId, stageId, call: "accept", binding: stageBinding, version: decision.revision, noteIds: [], actor: { kind: "person", accountId: address.accountId }, createdAt: at });
      tx.set(studioStageCallsHeadPath(address, stageId), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: address.productionId, stageId, callIds: [id] });
    });
  }
  const queued = await enqueueStudioGateAction(db, address, { unit: CUT_UNIT, gate: "cut_lock", authority: "instrument", cost: "free" }, { ...OPTIONS, release });
  const lease = await claimAction(db, queued.action.id, queued.production.revision, address);
  await finishStudioGateAction(db, address, {
    lease, expectedRevision: queued.production.revision,
    outcome: {
      result: "pass", evidenceId: queued.action.id, instrumentAvailable: true, detail: "fixture checks",
      checks: ["builds", "handles", "placed"].map((check) => ({ instrument: "edit-validity-buildtimeline", check, result: "pass", reasons: [] })),
    },
  }, OPTIONS);
}
