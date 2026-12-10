/**
 * A seamless loop of a take (L-PROD 3.3, technique `make-a-loop`): the take forward then back with a crossfade at the seam, measured
 * across the seam, and published as the shot's next take only when the seam does not jump. The technique makes and measures the loop;
 * publishing it is this request's (the technique's own note). The new take is checked and judged like any other: nothing here accepts it.
 */
import { randomBytes } from "node:crypto";
import type { ArtifactRef } from "../../../../core/src/studio/common.ts";
import { hostedProductionPath, StateConflict, type StateDatabase } from "../production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "./artifact-store.ts";
import { studioArtifactPointerPath, studioDigest, type StudioArtifactSnapshot, type StudioBindingState, type StudioRuntime } from "./contract.ts";
import { assertStudioWorkActive } from "./resume-hold.ts";
import { sameStudioCommitFence, studioCommitFence, studioCommitFenceReviewLast, type StudioAddress } from "./controller-core.ts";
import { graphStateOf } from "./evaluation.ts";
import { readStudioProductionView } from "./controller.ts";
import { studioArtifactInputDigest } from "./graph.ts";
import type { StudioProductionRead } from "./production-read.ts";
import { takeNumberOf } from "./production-stage-support.ts";
import { makeStudioLoop, measureStudioLoopSeam } from "./editorial/loop.ts";

export type StudioLoopResult =
  | { readonly kind: "published"; readonly artifactId: string }
  | { readonly kind: "refused"; readonly line: string }
  /** The worker's claim was taken over (its lease ended and another delivery claimed the request): it published nothing and records nothing. */
  | { readonly kind: "lost" };

class StudioLoopClaimLost extends Error {}
class StudioLoopInputsMoved extends Error {}

/** The guarantee an agent's request names when the shot has to loop. */
export const STUDIO_LOOP_GUARANTEE = "loop-seamless";

export const STUDIO_LOOP_SEAM_JUMPS = "The loop's seam jumps, so it was not made into a take.";

/**
 * The outcome of one request's loop of one take, kept so that a second delivery of the same request does not render and measure it again.
 * It is keyed by the request and the take it was made from: a new take, or another request, is a new question. Written under the work fence.
 */
export const STUDIO_LOOP_ANSWER_FORMAT = "studio-loop-answer-v1";

export interface StudioLoopAnswer {
  readonly format: typeof STUDIO_LOOP_ANSWER_FORMAT;
  readonly candidateId: string;
  readonly shotId: string;
  readonly take: { readonly artifactId: string; readonly revision: number; readonly digest: string };
  readonly outcome: "claimed" | "published" | "refused";
  readonly line: string;
  /** The worker that holds the claim, and when its lease ends. A claim past its lease may be taken over; only its owner completes it. */
  readonly owner: string;
  readonly expiresAtMs: number;
}

/** How long a worker may hold a claim: the render and its measurement take seconds, and a Resume after a lost epoch finds the claim expired. */
export const STUDIO_LOOP_CLAIM_LEASE_MS = 120_000;

export type StudioLoopKey = Omit<StudioLoopAnswer, "outcome" | "line" | "owner" | "expiresAtMs">;

export function studioLoopAnswerPath(address: StudioAddress, candidateId: string, shotId: string, takeDigest: string): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/loopAnswers/${studioDigest({ candidateId, shotId, takeDigest }).slice("sha256:".length)}`;
}

export async function readStudioLoopAnswer(db: Pick<StateDatabase, "get">, address: StudioAddress, candidateId: string, shotId: string, takeDigest: string): Promise<StudioLoopAnswer | null> {
  const raw = await db.get<StudioLoopAnswer>(studioLoopAnswerPath(address, candidateId, shotId, takeDigest));
  if (raw === null) return null;
  if (raw.format !== STUDIO_LOOP_ANSWER_FORMAT || raw.candidateId !== candidateId || raw.shotId !== shotId || (raw.outcome !== "claimed" && raw.outcome !== "published" && raw.outcome !== "refused") || typeof raw.owner !== "string" || !Number.isSafeInteger(raw.expiresAtMs)) throw new StateConflict("invalid loop answer");
  return raw;
}

const nowOf = (rt: StudioRuntime): number => (rt.clock ?? Date.now)();

/**
 * Claims a request's loop of a take before it is rendered, under the work fence: one worker creates the record with a lease, and any other
 * delivery of the same request finds a live claim and renders nothing. A claim past its lease (its worker exited, or lost its epoch before it
 * could finish) is taken over by the next delivery. Returns the owner token to complete with, or null when the request is answered or held by a live claim.
 */
export async function claimStudioLoopRequest(rt: StudioRuntime, address: StudioAddress, epoch: string | null, key: StudioLoopKey): Promise<string | null> {
  const owner = `loop_${randomBytes(12).toString("hex")}`;
  return rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, epoch);
    const path = studioLoopAnswerPath(address, key.candidateId, key.shotId, key.take.digest);
    const stored = await tx.get<StudioLoopAnswer>(path);
    const now = nowOf(rt);
    if (stored !== null && (stored.outcome !== "claimed" || stored.expiresAtMs > now)) return null;
    const claim: StudioLoopAnswer = { ...key, outcome: "claimed", line: "", owner, expiresAtMs: now + STUDIO_LOOP_CLAIM_LEASE_MS };
    if (stored === null) tx.create(path, claim); else tx.set(path, claim);
    return owner;
  });
}

/** Records what became of a request's loop, only if the claim is still this worker's. A worker whose lease was taken over writes nothing. */
export async function recordStudioLoopAnswer(rt: StudioRuntime, address: StudioAddress, epoch: string | null, key: StudioLoopKey, owner: string, result: { readonly outcome: "published" | "refused"; readonly line: string }): Promise<boolean> {
  return rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, epoch);
    const path = studioLoopAnswerPath(address, key.candidateId, key.shotId, key.take.digest);
    const stored = await tx.get<StudioLoopAnswer>(path);
    if (stored === null || stored.outcome !== "claimed" || stored.owner !== owner) return false;
    tx.set(path, { ...key, outcome: result.outcome, line: result.line, owner, expiresAtMs: stored.expiresAtMs } satisfies StudioLoopAnswer);
    return true;
  });
}

/** Lets a later delivery try again at once after a make that failed without an answer, if the claim is still this worker's. */
export async function releaseStudioLoopClaim(rt: StudioRuntime, address: StudioAddress, epoch: string | null, key: StudioLoopKey, owner: string): Promise<void> {
  await rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, epoch);
    const path = studioLoopAnswerPath(address, key.candidateId, key.shotId, key.take.digest);
    const stored = await tx.get<StudioLoopAnswer>(path);
    if (stored?.outcome === "claimed" && stored.owner === owner) tx.delete(path);
  });
}

function approvedLoopStill(state: StudioBindingState, shotId: string): ArtifactRef | null {
  const approved = state.qualified?.get("approved")?.get(`shot/${shotId}`);
  if (approved === undefined || "unavailable" in approved || !approved.artifactId.startsWith(`shot-still/${shotId}/`)) return null;
  const still = state.artifacts.get(approved.artifactId);
  if (still === undefined || still.type !== "shot-still" || still.digest !== approved.digest) return null;
  return { artifactId: still.artifactId, revision: still.revision, digest: still.digest };
}

async function currentLoopInputs(rt: StudioRuntime, address: StudioAddress, artifactId: string, shotId: string, digest: string, still: ArtifactRef) {
  const fence = await studioCommitFence(rt.db, address);
  const view = await readStudioProductionView(rt.db, address, rt.release ?? null);
  const binding = studioArtifactInputDigest(graphStateOf(view.state), artifactId);
  if (!sameStudioCommitFence(fence, await studioCommitFenceReviewLast(rt.db, address))) throw new StateConflict("The loop's inputs moved while they were read.");
  return { fence, matches: binding.ok && binding.digest === digest && studioDigest(approvedLoopStill(view.state, shotId)) === studioDigest(still) };
}

/**
 * Makes the loop of a shot's current take and publishes it as the next take. Refuses, writing nothing, when the seam jumps. The loop's
 * media is the technique's output, owned and granted by the render port that made it, and the write holds the take it was made from.
 */
export async function publishStudioLoop(rt: StudioRuntime, address: StudioAddress, read: StudioProductionRead, shotId: string, epoch: string | null, claim: { readonly key: StudioLoopKey; readonly owner: string }): Promise<StudioLoopResult> {
  const item = read.shots.find((entry) => entry.shot.id === shotId);
  const candidate = item?.take;
  if (candidate === undefined || !candidate.ok || !candidate.current) return { kind: "refused", line: "The shot has no current take to loop." };
  const take: StudioArtifactSnapshot | undefined = read.view.state.artifacts.get(candidate.artifactId);
  const n = take === undefined ? null : takeNumberOf(take.artifactId);
  if (take === undefined || n === null) return { kind: "refused", line: "The shot has no current take to loop." };
  const takeRef = { artifactId: take.artifactId, revision: take.revision, digest: take.digest };
  const approvedStill = approvedLoopStill(read.view.state, shotId);
  if (approvedStill === null) return { kind: "refused", line: "The shot has no approved still to loop." };
  const artifactId = `take/${shotId}/${n + 1}`;
  const bound = studioArtifactInputDigest(graphStateOf(read.view.state), artifactId);
  if (!bound.ok) return { kind: "refused", line: `The loop's inputs are unavailable: ${bound.reasons.join("; ")}` };
  const runId = `run_${randomBytes(16).toString("hex")}`;
  let made;
  let seam;
  try {
    made = await makeStudioLoop(rt, address, shotId, takeRef, runId, epoch);
    seam = await measureStudioLoopSeam(rt, address, made, runId, epoch);
  } catch (error) {
    if (!(error instanceof StateConflict)) throw error;
    const currentClaim = await readStudioLoopAnswer(rt.db, address, claim.key.candidateId, claim.key.shotId, claim.key.take.digest);
    if (currentClaim === null || currentClaim.outcome !== "claimed" || currentClaim.owner !== claim.owner) return { kind: "lost" };
    if (!(await currentLoopInputs(rt, address, artifactId, shotId, bound.digest, approvedStill)).matches) return { kind: "refused", line: "The loop's inputs changed while it was made." };
    throw error;
  }
  if (seam.measurement.status === "failed") return { kind: "refused", line: STUDIO_LOOP_SEAM_JUMPS };
  const latest = await currentLoopInputs(rt, address, artifactId, shotId, bound.digest, approvedStill);
  if (!latest.matches) return { kind: "refused", line: "The loop's inputs changed while it was made." };
  const fence = latest.fence;
  const current = await readStudioArtifact(rt.db, { ...address, artifactId });
  if (current !== null) return { kind: "refused", line: `${artifactId} is already made.` };
  try {
    await writeStudioArtifact(rt.db, {
      ...address, artifactId, type: "take", baseRevision: null, content: null, digest: made.loop.digest, author: { kind: "system", component: "studio.production-loop" },
      origin: "transform", summary: `${shotId}, made into a seamless loop`, inputs: [takeRef], inputDigest: bound.digest,
    lineage: { from: "sources", refs: [takeRef] },}, { ...(rt.clock === undefined ? {} : { clock: rt.clock }), expectedEpoch: epoch }, async (tx) => {
      // The publication is fenced by the claim, in the same transaction as the take: a worker whose claim was taken over writes no take.
      const stored = await tx.get<StudioLoopAnswer>(studioLoopAnswerPath(address, claim.key.candidateId, claim.key.shotId, claim.key.take.digest));
      if (stored === null || stored.outcome !== "claimed" || stored.owner !== claim.owner) throw new StudioLoopClaimLost("the claim on this loop is no longer this worker's");
      if (!sameStudioCommitFence(fence, await studioCommitFence(tx, address))) throw new StudioLoopInputsMoved();
      const pointer = await tx.get<{ revision: number; digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, take.artifactId));
      if (pointer?.revision !== take.revision || pointer.digest !== take.digest) throw new StateConflict("The take moved while the loop was made.");
      return null;
    });
  } catch (error) {
    if (error instanceof StudioLoopClaimLost) return { kind: "lost" };
    if (error instanceof StudioLoopInputsMoved) {
      const currentClaim = await readStudioLoopAnswer(rt.db, address, claim.key.candidateId, claim.key.shotId, claim.key.take.digest);
      if (currentClaim === null || currentClaim.outcome !== "claimed" || currentClaim.owner !== claim.owner) return { kind: "lost" };
      const retryFence = await studioCommitFence(rt.db, address);
      const retryView = await readStudioProductionView(rt.db, address, rt.release ?? null);
      const retryBinding = studioArtifactInputDigest(graphStateOf(retryView.state), artifactId);
      if (!sameStudioCommitFence(retryFence, await studioCommitFenceReviewLast(rt.db, address))) throw new StateConflict("The loop's inputs moved while they were read.");
      if (!retryBinding.ok || retryBinding.digest !== bound.digest || studioDigest(approvedLoopStill(retryView.state, shotId)) !== studioDigest(approvedStill)) return { kind: "refused", line: "The loop's inputs changed while it was made." };
      throw new StateConflict("The loop's publication fence moved.");
    }
    throw error;
  }
  return { kind: "published", artifactId };
}
