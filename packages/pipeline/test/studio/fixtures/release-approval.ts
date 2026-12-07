import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../../src/hosted/artifact-grants.ts";
import { hostedProductionPath, type Json, type StateDatabase } from "../../../src/hosted/production-state.ts";
import { writeStudioArtifact } from "../../../src/hosted/studio/artifact-store.ts";
import { studioDigest, studioPolicyPath, studioReviewDecisionPath, studioReviewHeadPath, studioReviewVersionPath, studioReviewVersionStatePath, studioSubjectKey, type StudioPerson } from "../../../src/hosted/studio/contract.ts";
import { loadStudioBindingState } from "../../../src/hosted/studio/controller.ts";
import { studioDecisionBinding } from "../../../src/hosted/studio/graph.ts";
import { STUDIO_REVIEW_HEAD_FORMAT, STUDIO_REVIEW_VERSION_STATE_FORMAT } from "../../../src/hosted/studio/kind.ts";
import { commissionStudioProduction, readStudioPolicy } from "../../../src/hosted/studio/production.ts";
import { STUDIO_GATE_RELEASE } from "../../../src/hosted/studio/release-data.ts";
import { prepareStudioSharedFreeze, writeStudioSharedFreeze } from "../../../src/hosted/studio/shared-freeze.ts";
import { studioStarterPolicy } from "../../../src/hosted/studio/starter.ts";
import { f1Policy } from "./synthetic-production.ts";

export async function approveReleaseFreeze(db: StateDatabase, address: { accountId: string; productionId: string }, person: StudioPerson, clock: () => number, options: { readonly manifest?: Json } = {}) {
 const { accountId, productionId } = address;
 const at = new Date(clock()).toISOString();
 if (await db.get(hostedProductionPath(accountId, productionId)) === null) {
  await commissionStudioProduction(db, { ...address, budgetLimitMicros: 0, policy: studioStarterPolicy(productionId, person, at) }, { clock });
 }
 const masterDigest = studioDigest("fixture-master");
 await db.transaction(async (tx) => {
  tx.create(hostedArtifactPath(accountId, masterDigest), { digest: masterDigest, mediaType: "video/mp4", bytes: 4096, verifiedAtMs: clock() });
  tx.create(hostedArtifactProductionGrantPath(accountId, masterDigest, productionId), { digest: masterDigest, productionId });
 });
 await writeStudioArtifact(db, { lineage: { from: "no_recording_content" }, ...address, artifactId: "master/16x9", type: "master", baseRevision: null, content: null, digest: masterDigest, author: { kind: "system", component: "test" }, origin: "transform", inputs: [], inputDigest: studioDigest("input"), summary: "A master" }, { clock });
 const manifest: Json = options.manifest ?? {
  schemaVersion: 1,
  editDecision: { revision: 1, digest: studioDigest("fixture-edit") },
  handoff: { digest: studioDigest("fixture-handoff"), byteCount: 100, contentDigest: studioDigest("fixture-content"), name: "sample.otioz", deliverableId: "16x9" },
  outputs: {
   "16x9": {
    deliverableId: "16x9", kind: "picture",
    master: { artifactId: "master/16x9", digest: masterDigest, byteCount: 4096 },
    raster: { width: 1920, height: 1080 }, fps: 30, frameCount: 300,
    measuredLoudness: { integratedLufs: -20, loudnessRangeLu: 3, truePeakDbfs: -4 },
    specification: { artifactId: "master-spec/16x9", revision: 1, digest: studioDigest("fixture-spec") }, captions: null,
   },
  },
 };
 await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...address, artifactId: "delivery-manifest", type: "delivery-manifest", baseRevision: null, content: manifest, author: person, origin: "human_edit", summary: "Delivery manifest" }, { clock });
 const policy = await readStudioPolicy(db, address);
 const packageGate = f1Policy().gates.find((gate) => gate.unitKind === "deliver" && gate.gate === "package");
 if (!packageGate) throw new Error("missing package gate");
 await db.transaction(async (tx) => tx.set(studioPolicyPath(accountId, productionId, policy.version), { ...policy, gates: [...policy.gates.filter((gate) => !(gate.unitKind === "deliver" && gate.gate === "package")), packageGate] }));
 const result = studioDecisionBinding(await loadStudioBindingState(db, address, STUDIO_GATE_RELEASE()), "package", { kind: "production" });
 if (!result.ok) throw new Error(result.reasons.join("; "));
 const binding = result.binding;
 const prepared = await prepareStudioSharedFreeze(db, address);
 const subject = { kind: "production" } as const;
 await db.transaction(async (tx) => {
  await writeStudioSharedFreeze(tx, prepared, "release_1", at);
  tx.set(studioReviewHeadPath(accountId, productionId), { format: STUDIO_REVIEW_HEAD_FORMAT, productionId, sequence: 1, nextVersion: 2, current: { [studioSubjectKey("package", subject)]: 1 } });
  tx.set(studioReviewVersionPath(accountId, productionId, 1), { schemaVersion: 1, productionId, stage: "package", subject, version: 1, binding, eligibleReviewersByRole: { approver: [person] }, viewingDigests: [], workingDocumentsShown: [], policySnapshotVersion: 1, createdAt: at });
  tx.set(studioReviewVersionStatePath(accountId, productionId, 1), { format: STUDIO_REVIEW_VERSION_STATE_FORMAT, version: 1, openedAtProductionRevision: 0, decisionIds: ["release_1"] });
  tx.set(studioReviewDecisionPath(accountId, productionId, "release_1"), { schemaVersion: 1, id: "release_1", version: 1, digests: binding, actor: person, createdAt: at, committedSequence: 1, subject, stage: "package", policySnapshotVersion: 1, eligibilityAtDecision: { role: "approver", scope: "production", grantedAt: at }, credentialId: "test-key", challengeId: "challenge_1", decision: "approve" });
 });
 return binding;
}
