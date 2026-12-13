import { studioEditorialRenderId } from "../../../../core/src/studio/editorial-render.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../../src/hosted/artifact-grants.ts";
import { writeStudioArtifact } from "../../../src/hosted/studio/artifact-store.ts";
import { CUT_UNIT, studioDigest } from "../../../src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, finishStudioGateAction, readStudioProductionView } from "../../../src/hosted/studio/controller.ts";
import { rederiveStudioEditDecision } from "../../../src/hosted/studio/edit-decision.ts";
import { editorialRenderIndexPath, editorialRenderPath } from "../../../src/hosted/studio/editorial/renders.ts";
import { studioArtifactInputDigest } from "../../../src/hosted/studio/graph.ts";
import { readStudioResumeHold, studioResumeActPath } from "../../../src/hosted/studio/resume-hold.ts";
import { spend } from "./l-prod-spend-setup.ts";
import { movedPins } from "./moved-pins.ts";
import { pauseProduction, resumedHold } from "./hold.ts";
import { F3_PRODUCTION_ID, F3_SHOT_IDS, f3SoundEdit, f3Timeline, seedF3 } from "./produce-production.ts";
import { claimAction, clock, FLOW_TAKE_FRAMES, lockIntent, OPTIONS, passAllShots, passAudio, person, runtimeOf, takeRefs } from "./produce-flow.ts";
import type { MemoryStateDatabase } from "../../../src/hosted/memory-state.ts";

/** Creates a current cut and a prior free check, entirely in the supplied local test database. */
export async function seedRecheckableCut(db: MemoryStateDatabase, options: { readonly ownerAccountId?: string; readonly hold: "resumed" | "held" | "none"; readonly prior: boolean }) {
  const accountId = options.ownerAccountId ?? "f3-account";
  const address = { accountId, productionId: F3_PRODUCTION_ID };
  const owner = person(accountId);
  const { release: releaseA } = await seedF3(db, { clock, address, ownerAccountId: accountId, generatedTakeFrames: FLOW_TAKE_FRAMES });
  await lockIntent(db, releaseA, owner, address);
  await passAllShots(db, runtimeOf(releaseA, spend, undefined, accountId), releaseA, { address });
  await passAudio(db, releaseA, address);
  const takes = await takeRefs(db, F3_SHOT_IDS, address);
  for (const [artifactId, content] of [["timeline", f3Timeline(takes, FLOW_TAKE_FRAMES)], ["sound-edit", f3SoundEdit(FLOW_TAKE_FRAMES)]] as const) {
    await writeStudioArtifact(db, { ...address, artifactId, type: artifactId, baseRevision: null, content, author: owner, origin: "human_edit", lineage: { from: "human_input" }, summary: `Fixture ${artifactId}` }, { clock });
  }
  await rederiveStudioEditDecision(db, address, { clock });
  const before = await readStudioProductionView(db, address, releaseA);
  const decision = before.state.artifacts.get("edit-decision");
  if (!decision) throw new Error("fixture has no edit decision");
  const ref = { artifactId: "edit-decision", revision: decision.revision, digest: decision.digest };
  const proxyBinding = studioArtifactInputDigest(before.state, "cut-proxy");
  if (!proxyBinding.ok) throw new Error(`fixture proxy is not derivable: ${proxyBinding.reasons.join("; ")}`);
  const proxyDigest = studioDigest({ fixture: "cut-proxy", input: proxyBinding.digest });
  await db.transaction(async (tx) => {
    tx.create(hostedArtifactPath(accountId, proxyDigest), { digest: proxyDigest, mediaType: "video/mp4", bytes: 4096, verifiedAtMs: clock() });
    tx.create(hostedArtifactProductionGrantPath(accountId, proxyDigest, address.productionId), { digest: proxyDigest, productionId: address.productionId });
  });
  await writeStudioArtifact(db, { ...address, artifactId: "cut-proxy", type: "cut-proxy", baseRevision: null, content: null, digest: proxyDigest, author: { kind: "system", component: "cut-recheck-fixture" }, origin: "transform", lineage: { from: "sources", refs: [ref] }, inputs: [ref], inputDigest: proxyBinding.digest, summary: "Fixture cut proxy" }, { clock });
  const planDigest = studioDigest("cut-recheck-render");
  const subject = { stageId: "cut" as const, version: decision.revision, candidateId: null };
  const renderId = studioEditorialRenderId("cut", planDigest, subject);
  const at = new Date(clock()).toISOString();
  await db.transaction(async (tx) => {
    tx.set(editorialRenderIndexPath(address), { format: "studio-editorial-render-index-v1", schemaVersion: 1, bySubject: { [`cut/${decision.revision}`]: renderId }, open: [] });
    tx.set(editorialRenderPath(address, renderId), { format: "studio-editorial-render-v1", schemaVersion: 1, identityVersion: 2, renderId, productionId: address.productionId, kind: "cut", profile: "cut-v1", planDigest, subject, inputs: [ref], writes: null, state: "finished", attempt: 1, lease: null, timeline: null, failure: null, workEpoch: null, outcome: { schemaVersion: 1, status: "ok", reason: null, detail: "", outputs: [{ name: "program", digest: proxyDigest, bytes: 4096, mediaType: "video/mp4" }], facts: null, measurements: [], probes: [], silences: [], tool: { name: "ffmpeg", version: "fixture" }, wallMs: 1 }, worker: { service: "studio-assembly", vcpu: 8, memoryGib: 16 }, createdAt: at, updatedAt: at });
  });
  let priorEvidenceId: string | null = null;
  if (options.prior) {
    const queued = await enqueueStudioGateAction(db, address, { unit: CUT_UNIT, gate: "cut_lock", authority: "instrument", cost: "free" }, { ...OPTIONS, release: releaseA });
    const lease = await claimAction(db, queued.action.id, queued.production.revision, address);
    priorEvidenceId = queued.action.id;
    await finishStudioGateAction(db, address, { lease, expectedRevision: queued.production.revision, outcome: { result: "pass", evidenceId: priorEvidenceId, instrumentAvailable: true, detail: "fixture check passed" } }, OPTIONS);
  }
  if (options.hold === "resumed") {
    const holdId = await resumedHold(db, address);
    const hold = await readStudioResumeHold(db, address);
    if (!hold || hold.state !== "released") throw new Error("fixture resume hold is missing");
    await db.transaction(async (tx) => tx.create(studioResumeActPath(address, holdId), {
      format: "studio-resume-act-v2", act: "resume", holdId, previewDigest: hold.release.previewDigest, at: hold.release.at,
      by: hold.release.by, approvedHeadroomMicros: 0, journal: [], afterWork: [], rendererWaits: [], agentWork: [], instrumentGates: [],
    }));
  }
  if (options.hold === "held") await pauseProduction(db, address);
  return { address, releaseA, releaseB: movedPins(releaseA, "cut", ["cut_lock"], "release-b"), priorEvidenceId };
}
