import { validateReviewDecision, type StudioReviewDecision } from "../../../../../core/src/studio/review.ts";
import { validateSharedFreeze } from "../../../../../core/src/studio/shared-freeze.ts";
import { validateStudioPointer } from "../../../../../core/src/studio/revision.ts";
import { StateConflict, type StateDatabase } from "../../production-state.ts";
import { studioRecordingsThrough } from "../audio/recording-gate.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { nowOf, type StudioAddress } from "../controller-core.ts";
import { openStudioPackageReview, readStudioProductionView } from "../controller.ts";
import { studioArtifactPointerPath, studioDigest, studioReviewConsumedPath, studioReviewDecisionPath, type StudioPerson, type StudioRuntime } from "../contract.ts";
import { readStudioRightsHold } from "../production-rights.ts";
import { readStudioPlacement } from "../projects.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { recordStudioReads, recordStudioRuntime, studioReadFenceHolds, type StudioReadFence } from "../read-fence.ts";
import { readStudioReviewChallenge, StudioDecisionRefused, type StudioDecisionWritePreparation } from "../review.ts";
import { studioRightsHoldDetail } from "../rights-ledger.ts";
import { prepareStudioRoundCall, recordStudioRoundCall, studioRoundView, type StudioRoundStage } from "../rounds.ts";
import { currentStudioSharedFreezeFrom, prepareStudioSharedFreeze, writeStudioSharedFreeze } from "../shared-freeze.ts";
import { studioSharedFreezePath } from "../shared-freeze-path.ts";
import { readStageCallsHead, readStageNotesHead, StudioStageCallRefused, type StudioStageDecisionHandler } from "../stage-calls.ts";
import { loadStudioStageRegistry } from "../stage-registry.ts";
import { readStudioProductionFrame, type StageId, type StageStamp } from "../stage-view.ts";
import type { StudioReads } from "../views.ts";
import { studioPackageCheckWithStanding } from "./package-standing.ts";

/** The release is the package review: one version over the production, opened at the call. */
export const RELEASE_ROUND: StudioRoundStage = { stageId: "release", humanStage: "package", subject: { kind: "production" }, open: openStudioPackageReview, opensAtCall: true, reviewMedia: { stageId: "package", artifactId: "delivery-manifest" } };

/** What the production must have before Release can be decided: the stages it depends on, then Master format. */
const RELEASE_STAGE_NAMES: Readonly<Partial<Record<StageId, string>>> = { "cut-review": "picture lock", mix: "the mix", qc: "the final checks", package: "the handoff", "master-spec": "the master format" };

export interface StudioReleaseReadiness { readonly ready: boolean; readonly why: string | null; readonly stamps: readonly { readonly id: StageId; readonly stamp: StageStamp }[] }

function joined(words: readonly string[]): string {
 return words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/** The line for the stages Release reads that are not accepted, from their stamps (the page and the frame project the same stamps), or null when all are. */
export function studioReleaseWaitingLine(stamps: ReadonlyMap<StageId, StageStamp>): string | null {
 const registry = loadStudioStageRegistry();
 const depends = [...(registry.byId.release.flow.gate ?? []), "master-spec" as const] as readonly StageId[];
 const waiting = depends.filter((id) => (stamps.get(id) ?? "pending") !== "passed").map((id) => RELEASE_STAGE_NAMES[id] ?? registry.byId[id]?.label ?? id);
 return waiting.length > 0 ? `Release waits for ${joined(waiting)}.` : null;
}

/** The first unmet condition of a release, in the order the person reads it, and the stamps it was read from. */
export async function studioReleaseReadiness(rt: StudioRuntime, address: StudioAddress, _person: StudioPerson, reads: StudioReads): Promise<StudioReleaseReadiness> {
 const registry = loadStudioStageRegistry();
 const depends = [...(registry.byId.release.flow.gate ?? []), "master-spec" as const] as readonly StageId[];
 // The frame does not select individual stages, so capture their call and note heads for the decision fence.
 await Promise.all(depends.flatMap((id) => [readStageCallsHead(rt.db, address, id), readStageNotesHead(rt.db, address, id)]));
 const frame = await readStudioProductionFrame(rt, address, { kind: "person", accountId: address.accountId }, { reads, hasPasskey: true, timeZone: "UTC" });
 const stamps = new Map(frame.phases.flatMap((phase) => phase.stages.map((stage) => [stage.id as StageId, stage.stamp] as const)));
 const stamped = depends.map((id) => ({ id, stamp: stamps.get(id) ?? ("pending" as StageStamp) }));
 const waiting = studioReleaseWaitingLine(stamps);
 if (waiting !== null) return { ready: false, why: waiting, stamps: stamped };
 const why = await studioReleasePrerequisiteWhy(rt, address, reads);
 return why === null ? { ready: true, why: null, stamps: stamped } : { ready: false, why, stamps: stamped };
}

/**
 * What a release still needs beyond its gate stages: the rights record, the placement and the package check with current standing, as the line the person reads.
 * It does not read the stage frame, so the frame itself can ask it of a prepared review whose binding still holds.
 */
export async function studioReleasePrerequisiteWhy(rt: StudioRuntime, address: StudioAddress, reads: StudioReads): Promise<string | null> {
 const hold = await readStudioRightsHold(rt.db, address, new Date(nowOf(rt)).toISOString());
 if (hold !== null) return `${hold.use.subject}: ${studioRightsHoldDetail(hold)}`;
 if (await readStudioPlacement(rt.db, address) === null) return "This production is being moved into its project. Reload the page to see it.";
 if (!studioPackageCheckWithStanding(await readStudioProductionView(rt.db, address, reads.release))) return "Release waits for the package check.";
 return null;
}

export interface StudioReleaseRead {
 readonly decisionId: string;
 readonly version: number;
 readonly manifest: { readonly revision: number; readonly digest: string };
 readonly by: StudioReviewDecision["actor"];
 readonly at: string;
}

export type StudioReleaseState =
 | { readonly state: "none" }
 | { readonly state: "current"; readonly read: StudioReleaseRead }
 | { readonly state: "voided"; readonly decisionId: string; readonly at: string };

/** Read the same decision-binding predicate used by the shared freeze in one transaction. */
export async function readStudioReleaseState(db: StateDatabase, address: StudioAddress): Promise<StudioReleaseState> {
 return db.transaction(async (tx) => {
  const stored = await tx.get<unknown>(studioSharedFreezePath(address));
  if (stored === null) return { state: "none" };
  const freeze = await currentStudioSharedFreezeFrom(tx, address, stored, { agreement: true });
  if (freeze === null) {
   const checked = validateSharedFreeze(stored);
   if (!checked.valid) throw new StateValueIntegrityError("invalid shared freeze");
   return { state: "voided", decisionId: checked.value.decisionId, at: checked.value.frozenAt };
  }
  const raw = await tx.get<unknown>(studioReviewDecisionPath(address.accountId, address.productionId, freeze.decisionId));
  const decision = validateReviewDecision(raw);
  const pointer = await tx.get<unknown>(studioArtifactPointerPath(address.accountId, address.productionId, "delivery-manifest"));
  const manifest = validateStudioPointer(pointer);
  if (!decision.valid || decision.value.id !== freeze.decisionId || !manifest.valid
   || manifest.value.artifactId !== "delivery-manifest" || manifest.value.type !== "delivery-manifest") {
   throw new StateValueIntegrityError("released decision or manifest is invalid");
  }
  return { state: "current", read: { decisionId: decision.value.id, version: decision.value.version,
   manifest: { revision: manifest.value.revision, digest: manifest.value.digest }, by: decision.value.actor, at: decision.value.createdAt } };
 });
}

/** A release remains current while its decision binding holds, independently of later check runs. */
export async function readStudioRelease(db: StateDatabase, address: StudioAddress): Promise<StudioReleaseRead | null> {
 const state = await readStudioReleaseState(db, address);
 return state.state === "current" ? state.read : null;
}

/** Read release readiness and currency through the same recording database. */
export async function readStudioReleaseAdmission(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, reads: StudioReads): Promise<{ readonly readiness: StudioReleaseReadiness; readonly released: boolean; readonly fence: StudioReadFence }> {
 const recorded = recordStudioReads(rt.db, address);
 const readiness = await studioReleaseReadiness(recordStudioRuntime(rt, recorded), address, person, reads);
 const released = await readStudioRelease(recorded.db, address) !== null;
 return { readiness, released, fence: recorded.fence() };
}

const ALREADY_RELEASED = "This version is already released.";

function assertReady(readiness: StudioReleaseReadiness): void {
 if (!readiness.ready) throw new StudioStageCallRefused("not_ready", readiness.why ?? "Release is not ready.", readiness.why ?? undefined);
}

function fencedReleaseRuntime(rt: StudioRuntime, fence: StudioReadFence): StudioRuntime {
 const db: StateDatabase = {
  get: rt.db.get.bind(rt.db), listActions: rt.db.listActions.bind(rt.db),
  transaction: async (body) => {
   const media = rt.media;
   if (!await studioReadFenceHolds(rt.db, fence, { database: rt.db, ...(media ? { media: media.store } : {}), mediaPresence: { present: "media" in rt, defined: media !== undefined }, phase: "external" })) throw new StudioStageCallRefused("view_changed", "The release prerequisites changed before the decision was recorded.");
   return rt.db.transaction(async (tx) => {
    if (!await studioReadFenceHolds(tx, fence, { phase: "database" })) throw new StudioStageCallRefused("view_changed", "The release prerequisites changed before the decision was recorded.");
    return body(tx);
   });
  },
 };
 // The fence only forwards: a sound-only Release's consent snapshot reads recording as the store under it does.
 return { ...rt, db: studioRecordingsThrough(db, rt.db) };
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
  const reads: StudioReads = { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: [] };
  const readiness = await studioReleaseReadiness(rt, address, input.person, reads);
  assertReady(readiness);
  if (await readStudioRelease(rt.db, address) !== null) throw new StudioStageCallRefused("not_ready", ALREADY_RELEASED, ALREADY_RELEASED);
  const round = await studioRoundView(rt, address, input.person, RELEASE_ROUND, reads);
  if (studioDigest({ round: round.viewDigest, stamps: readiness.stamps }) !== input.viewDigest) throw new StudioStageCallRefused("view_changed", "the release changed while the decision was prepared");
  if (!round.ready) throw new StudioStageCallRefused("not_ready", round.why ?? "Release is not ready.", round.why ?? undefined);
  return prepareStudioRoundCall(rt, address, RELEASE_ROUND, { person: input.person, viewDigest: round.viewDigest, call: input.call, reason: input.reason, notifyOnOpen: false });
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
  const reads: StudioReads = { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: [] };
  const challenge = await readStudioReviewChallenge(rt.db, address, input.challengeId);
  const approving = challenge?.challenge.decision === "approve";
  let fence: StudioReadFence | null = null;
  if (approving) {
   const admission = await readStudioReleaseAdmission(rt, address, input.person, reads);
   if (admission.fence.unpinned) throw new StudioStageCallRefused("not_ready", "The studio could not verify a release prerequisite.");
   if (!admission.fence.consistent) throw new StudioStageCallRefused("view_changed", "The release prerequisites changed before the decision was recorded.");
   assertReady(admission.readiness);
   if (admission.released) throw new StudioStageCallRefused("not_ready", ALREADY_RELEASED, ALREADY_RELEASED);
   fence = admission.fence;
  }
  const prepareWrites: StudioDecisionWritePreparation | undefined = options.prepareWrites;
  try {
   const prepared = approving ? await prepareStudioSharedFreeze(rt.db, address) : null;
   return await recordStudioRoundCall(fence === null ? rt : fencedReleaseRuntime(rt, fence), address, RELEASE_ROUND, { person: input.person, challengeId: input.challengeId, response: input.response }, {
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
