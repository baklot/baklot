import { StateConflict, type StateDatabase } from "../../production-state.ts";
import { nowOf, type StudioAddress, type StudioReader } from "../controller-core.ts";
import { openStudioPackageReview, readStudioProductionView } from "../controller.ts";
import { studioDigest, studioReviewConsumedPath, studioSubjectKey, type StudioPerson, type StudioRuntime } from "../contract.ts";
import { studioDecisionBinding } from "../graph.ts";
import { readStudioRightsHold } from "../production-rights.ts";
import { readStudioPlacement } from "../projects.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import type { StudioGateRelease } from "../../../../../core/src/studio/gate-release.ts";
import { readStudioReviewChallenge, StudioDecisionRefused, type StudioDecisionWritePreparation } from "../review.ts";
import { HUMAN_CURRENCY_KEYS } from "../human-currency.ts";
import { studioRightsHoldDetail } from "../rights-ledger.ts";
import { prepareStudioRoundCall, recordStudioRoundCall, studioRoundView, type StudioRoundStage } from "../rounds.ts";
import { prepareStudioSharedFreeze, writeStudioSharedFreeze } from "../shared-freeze.ts";
import { loadStageBindingSource, readStageCallsHead, readStageNotesHead, readStageSourceFence, StudioStageCallRefused, type StudioStageDecisionHandler, type StudioStageSourceFence } from "../stage-calls.ts";
import { loadStudioStageRegistry } from "../stage-registry.ts";
import { readStudioProductionFrame, type StageId, type StageStamp } from "../stage-view.ts";
import type { StudioReads } from "../views.ts";
import { studioPackageCheckPassed } from "./package-check.ts";

/** The release is the package review: one version over the production, opened at the call. */
export const RELEASE_ROUND: StudioRoundStage = { stageId: "release", humanStage: "package", subject: { kind: "production" }, open: openStudioPackageReview, opensAtCall: true, reviewMedia: { stageId: "package", artifactId: "delivery-manifest" } };

/** What the production must have before Release can be decided: the stages it depends on, then Master format. */
const RELEASE_STAGE_NAMES: Readonly<Partial<Record<StageId, string>>> = { "cut-review": "picture lock", mix: "the mix", qc: "the final checks", package: "the handoff", "master-spec": "the master format" };

export interface StudioReleaseReadiness { readonly ready: boolean; readonly why: string | null; readonly stamps: readonly { readonly id: StageId; readonly stamp: StageStamp }[] }

function joined(words: readonly string[]): string {
 return words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/** The first unmet condition of a release, in the order the person reads it, and the stamps it was read from. */
export async function studioReleaseReadiness(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, reads: StudioReads): Promise<StudioReleaseReadiness> {
 const registry = loadStudioStageRegistry();
 const depends = [...(registry.byId.release.flow.gate ?? []), "master-spec" as const] as readonly StageId[];
 const frame = await readStudioProductionFrame(rt, address, person, { reads, hasPasskey: true, timeZone: "UTC" });
 const stamps = new Map(frame.phases.flatMap((phase) => phase.stages.map((stage) => [stage.id as StageId, stage.stamp] as const)));
 const stamped = depends.map((id) => ({ id, stamp: stamps.get(id) ?? ("pending" as StageStamp) }));
 const waiting = stamped.filter((item) => item.stamp !== "passed").map((item) => RELEASE_STAGE_NAMES[item.id] ?? registry.byId[item.id]?.label ?? item.id);
 if (waiting.length > 0) return { ready: false, why: `Release waits for ${joined(waiting)}.`, stamps: stamped };
 const hold = await readStudioRightsHold(rt.db, address, new Date(nowOf(rt)).toISOString());
 if (hold !== null) return { ready: false, why: `${hold.use.subject}: ${studioRightsHoldDetail(hold)}`, stamps: stamped };
 if (await readStudioPlacement(rt.db, address) === null) return { ready: false, why: "This production is being moved into its project. Reload the page to see it.", stamps: stamped };
 const view = await readStudioProductionView(rt.db, address, reads.release);
 if (!studioPackageCheckPassed(view)) return { ready: false, why: "Release waits for the package check. See Measured by tools on the handoff.", stamps: stamped };
 return { ready: true, why: null, stamps: stamped };
}

export interface StudioReleaseRead {
 readonly decisionId: string;
 readonly version: number;
 readonly manifest: { readonly revision: number; readonly digest: string };
 readonly by: { readonly kind: "person"; readonly accountId: string } | { readonly kind: string; readonly accountId?: string };
 readonly at: string;
}

/**
 * The release now in force: the current approve decision on the production's package review whose binding is still the live
 * one, with the delivery manifest it was made on. A new manifest or master revision, or a change of the gate's rubric or
 * configuration, voids it, and nothing is ever edited or deleted.
 */
export async function readStudioRelease(db: StateDatabase, address: StudioAddress, release: StudioGateRelease = STUDIO_GATE_RELEASE): Promise<StudioReleaseRead | null> {
 const production = await (await loadStageBindingSource(db, address, release)).productionView();
 if (production.review.head === null || !studioPackageCheckPassed(production)) return null;
 const manifest = production.state.artifacts.get("delivery-manifest");
 if (manifest === undefined) return null;
 const key = studioSubjectKey("package", { kind: "production" });
 const candidates = production.review.versions.flatMap((record) => record.decisions).filter((decision) => {
  if (decision.stage !== "package" || decision.decision === undefined) return false;
  if (production.review.head?.current[studioSubjectKey(decision.stage, decision.subject)] !== decision.version || studioSubjectKey(decision.stage, decision.subject) !== key) return false;
  const live = studioDecisionBinding(production.state, "package", decision.subject);
  return live.ok && HUMAN_CURRENCY_KEYS.every((digest) => live.binding[digest] === decision.digests[digest]);
 });
 candidates.sort((a, b) => b.committedSequence - a.committedSequence);
 const current = candidates[0];
 if (current === undefined || current.decision !== "approve") return null;
 return { decisionId: current.id, version: current.version, manifest: { revision: manifest.revision, digest: manifest.digest }, by: current.actor, at: current.createdAt };
}

const ALREADY_RELEASED = "This version is already released.";

function assertReady(readiness: StudioReleaseReadiness): void {
 if (!readiness.ready) throw new StudioStageCallRefused("not_ready", readiness.why ?? "Release is not ready.", readiness.why ?? undefined);
}

const RELEASE_INPUTS = ["cut-review", "mix", "qc", "package", "master-spec"] as const;
interface ReleaseFence {
 readonly source: StudioStageSourceFence;
 readonly heads: string;
}
function releaseSourceDigest(source: StudioStageSourceFence): string {
 return studioDigest({ ...source, reviewSequence: null });
}
async function releaseHeads(reader: StudioReader, address: StudioAddress): Promise<string> {
 return studioDigest(await Promise.all(RELEASE_INPUTS.map(async (id) => ({
  id, calls: await readStageCallsHead(reader, address, id), notes: await readStageNotesHead(reader, address, id),
 }))));
}
async function assertReleaseFence(reader: StudioReader, address: StudioAddress, fence: ReleaseFence): Promise<void> {
 const source = await readStageSourceFence(reader, address, fence.source.series?.id ?? null);
 if (releaseSourceDigest(source) !== releaseSourceDigest(fence.source) || await releaseHeads(reader, address) !== fence.heads)
  throw new StudioStageCallRefused("view_changed", "The release prerequisites changed before the decision was recorded.");
}
function fencedReleaseRuntime(rt: StudioRuntime, address: StudioAddress, fence: ReleaseFence): StudioRuntime {
 const db: StateDatabase = {
  get: rt.db.get.bind(rt.db), listActions: rt.db.listActions.bind(rt.db),
  transaction: (body) => rt.db.transaction(async (tx) => {
   await assertReleaseFence(tx, address, fence);
   return body(tx);
  }),
 };
 return { ...rt, db };
}

export const releaseDecision: StudioStageDecisionHandler = {
 id: "release",
 async view(rt, address, person, reads) {
  const readiness = await studioReleaseReadiness(rt, address, person, reads);
  if (!readiness.ready) return { ready: false, why: readiness.why, viewDigest: studioDigest({ person, why: readiness.why, stamps: readiness.stamps }), current: null };
  const round = await studioRoundView(rt, address, person, RELEASE_ROUND, reads);
  return { ready: round.ready, why: round.why, viewDigest: studioDigest({ round: round.viewDigest, stamps: readiness.stamps }), current: round.current };
 },
 async prepare(rt, address, input) {
  const reads: StudioReads = { release: rt.release ?? STUDIO_GATE_RELEASE, agentGrants: [] };
  const readiness = await studioReleaseReadiness(rt, address, input.person, reads);
  assertReady(readiness);
  if (await readStudioRelease(rt.db, address, reads.release) !== null) throw new StudioStageCallRefused("not_ready", ALREADY_RELEASED, ALREADY_RELEASED);
  const round = await studioRoundView(rt, address, input.person, RELEASE_ROUND, reads);
  if (studioDigest({ round: round.viewDigest, stamps: readiness.stamps }) !== input.viewDigest) throw new StudioStageCallRefused("view_changed", "the release changed while the decision was prepared");
  if (!round.ready) throw new StudioStageCallRefused("not_ready", round.why ?? "Release is not ready.", round.why ?? undefined);
  return prepareStudioRoundCall(rt, address, RELEASE_ROUND, { person: input.person, viewDigest: round.viewDigest, call: input.call, reason: input.reason });
 },
 async prepared(rt, address, challengeId) {
  const challenge = await readStudioReviewChallenge(rt.db, address, challengeId);
  const expires = challenge === null ? NaN : Date.parse(challenge.expiresAt);
  if (challenge === null || challenge.challenge.stage !== "package"
   || (challenge.challenge.decision !== "approve" && challenge.challenge.decision !== "reject")
   || !Number.isFinite(expires) || nowOf(rt) >= expires
   || await rt.db.get(studioReviewConsumedPath(address.accountId, address.productionId, challengeId)) !== null) return null;
  return { call: challenge.challenge.decision === "approve" ? "accept" : "send_back" };
 },
 async record(rt, address, input, options) {
  if (await rt.db.get(studioReviewConsumedPath(address.accountId, address.productionId, input.challengeId)) !== null) {
   throw new StudioDecisionRefused("challenge_consumed", "the challenge was already consumed");
  }
  const reads: StudioReads = { release: rt.release ?? STUDIO_GATE_RELEASE, agentGrants: [] };
  const challenge = await readStudioReviewChallenge(rt.db, address, input.challengeId);
  const approving = challenge?.challenge.decision === "approve";
  let fence: ReleaseFence | null = null;
  if (approving) {
   // Capture both sides of the readiness read so the transaction fences exactly what was accepted.
   const source = (await loadStageBindingSource(rt.db, address, reads.release)).source;
   const heads = await releaseHeads(rt.db, address);
   assertReady(await studioReleaseReadiness(rt, address, input.person, reads));
   if (await readStudioRelease(rt.db, address, reads.release) !== null) throw new StudioStageCallRefused("not_ready", ALREADY_RELEASED, ALREADY_RELEASED);
   fence = { source, heads };
   await assertReleaseFence(rt.db, address, fence);
  }
  const prepareWrites: StudioDecisionWritePreparation | undefined = options.prepareWrites;
  try {
   const prepared = approving ? await prepareStudioSharedFreeze(rt.db, address) : null;
   return await recordStudioRoundCall(fence === null ? rt : fencedReleaseRuntime(rt, address, fence), address, RELEASE_ROUND, { person: input.person, challengeId: input.challengeId, response: input.response }, {
    verifier: options.verifier, ...(prepareWrites === undefined ? {} : { prepareWrites }),
    ...(prepared === null ? {} : {
     alongside: async (tx, decisions) => {
      // Inside the decision's own transaction: a use whose grant was withdrawn since the page was read refuses the whole decision.
      const hold = await readStudioRightsHold(tx, address, decisions[0]?.createdAt ?? new Date(nowOf(rt)).toISOString());
      if (hold !== null) throw new StudioStageCallRefused("not_ready", `${hold.use.subject}: ${studioRightsHoldDetail(hold)}`);
      const decision = decisions.find((item) => item.decision === "approve");
      if (decision === undefined) throw new StateConflict("a release records an approval");
      // Defence in depth: the round's source fence also catches shared index changes before this transaction writes.
      await writeStudioSharedFreeze(tx, prepared, decision.id, decision.createdAt);
     },
    }),
   });
  } catch (error) {
   if (error instanceof StateConflict && /before the release|while preparing the freeze/.test(error.message)) throw new StudioStageCallRefused("view_changed", "the shared assets moved before the release was recorded");
   throw error;
  }
 },
};
