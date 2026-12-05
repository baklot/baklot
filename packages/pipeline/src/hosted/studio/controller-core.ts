/**
 * The fence of the studio controller (Phase C1 S8, moved here by Phase C3 P0b): the address and clock options, the
 * refusal, the reads of the production, the controller head, the plan pointer and the outstanding actions, the lease
 * check, the run value, and commitStudioTransition, the one fenced commit that every new transition uses.
 *
 * The production document, the controller head and the outbox actions are the only state a transition moves. The run
 * value is published outside the transaction and verified inside it, as the C1 transitions do. Every refusal is decided
 * before the run value is published, so a refused commit writes nothing.
 *
 * Nothing here writes outbox-v2 state (`controllerConfig`, `mcp_readouts`, `stateFormat: "immutable-pages-v1"`).
 */
import type { StudioPointer } from "../../../../core/src/studio/revision.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, StateConflict, type Action, type Json, type Lease, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { prepareHistoryAppend, type HistoryHead } from "../state-history.ts";
import { bufferedTransaction, canonicalStateJson, loadJsonValueByDigest, publishJsonValue, verifyPublishedJsonValueByDigest, type StateScope } from "../state-values.ts";
import { studioArtifactPointerPath, studioHeadPath, studioProductionScope, studioReviewHeadPath, type StudioControllerHead, type StudioRunValue } from "./contract.ts";
import { studioArtifactFence } from "./artifact-store.ts";
import { studioRecordingsThrough } from "./audio/recording-gate.ts";
import { isStudioState, STUDIO_GATE_ACTION_KIND } from "./kind.ts";
import { readStudioProduction } from "./production.ts";
import { assertStudioWorkActive, readStudioReviewedRelease, readStudioWorkFence, type StudioReviewedResumeAct } from "./resume-hold.ts";
import { studioHeldInertGate } from "./held-gates.ts";

export interface StudioAddress {
 readonly accountId: string;
 readonly productionId: string;
}

export interface StudioClockOptions {
 readonly clock?: () => number;
 /** An asynchronous turn is bound to the epoch it started in, including null. */
 readonly expectedEpoch?: string | null;
}

export interface StudioLeaseOptions extends StudioClockOptions {
 /** The same bound the claim used. Lease checks allow for this much clock skew, as production-state.ts does. */
 readonly maxClockSkewMs: number;
}

/** The controller refuses a move the state does not allow, with the reasons. Nothing was written. */
export class StudioControllerRefused extends Error {
 constructor(
  message: string,
  readonly reasons: readonly string[],
 ) {
  super(message);
  this.name = "StudioControllerRefused";
 }
}

/** The exact artifact revision bound to a quoted change is no longer current. */
export class StudioQuotedTargetMoved extends StateConflict {
 constructor() {
  super("the quoted change target moved");
  this.name = "StudioQuotedTargetMoved";
 }
}

/** The artifact whose current revision is the production's plan pointer. */
export const PLAN_ARTIFACT = "production-plan";

/** Reads the state a controller decision depends on. Both the database and a transaction satisfy this. */
export type StudioReader = Pick<StateTransaction, "get">;

/** Fence every transaction, including content-addressed publication before a controller commit. */
export async function fenceStudioWorkDatabase(db: StateDatabase, address: StudioAddress, expectedEpoch?: string | null): Promise<{ readonly db: StateDatabase; readonly epoch: string | null }> {
 const { epoch } = await assertStudioWorkActive(db, address, expectedEpoch);
 return {
  epoch,
  db: studioRecordingsThrough<StateDatabase>({
   get: db.get.bind(db),
   listActions: db.listActions.bind(db),
   transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, epoch);
    return body(tx);
   }),
  }, db),
 };
}

export const asJson = (value: unknown): Json => JSON.parse(canonicalStateJson(value)) as Json;
export const iso = (ms: number): string => new Date(ms).toISOString();
export const nowOf = (options: StudioClockOptions): number => (options.clock ?? Date.now)();
export const scopeOf = (address: StudioAddress): StateScope => studioProductionScope(address.accountId, address.productionId);
export const productionPathOf = (address: StudioAddress): string => hostedProductionPath(address.accountId, address.productionId);
export const headPathOf = (address: StudioAddress): string => studioHeadPath(address.accountId, address.productionId);

export function assertActive(production: Production): void {
 if (production.status === "cancelled" || production.status === "completed") throw new StateConflict("production is terminal");
}

/** A studio production, read outside any transaction. */
export async function studioProduction(db: StateDatabase, address: StudioAddress): Promise<Production> {
 const production = await readStudioProduction(db, address);
 if (production === null || !isStudioState(production.state)) throw new StateConflict("studio production not found");
 return production;
}

/** The controller head, read through a database or a transaction. */
export async function readStudioHead(reader: StudioReader, address: StudioAddress): Promise<StudioControllerHead | null> {
 return reader.get<StudioControllerHead>(headPathOf(address));
}

/** The plan pointer: the current revision and digest of the production-plan artifact. */
export async function readStudioPlanPointer(reader: StudioReader, address: StudioAddress): Promise<StudioPointer | null> {
 return reader.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, PLAN_ARTIFACT));
}

/** Outstanding actions of a production: pending or running. The store lists only those. */
export async function outstandingStudioActions(db: StateDatabase, address: StudioAddress): Promise<Action[]> {
 return db.listActions(hostedAccountKey(address.accountId), address.productionId);
}

/**
 * The outstanding actions that must serialize other work: all of them except a held gate that has never run (studioHeldInertGate).
 * The hold and its release are read only when a pending gate exists, and any doubt about either keeps every action serializing.
 */
export async function studioSerializingActions(db: StateDatabase, address: StudioAddress): Promise<Action[]> {
 const actions = await outstandingStudioActions(db, address);
 if (!actions.some((action) => action.kind === STUDIO_GATE_ACTION_KIND && action.status === "pending")) return actions;
 const fence = await readStudioWorkFence(db, address);
 if (fence.state !== "active") return actions;
 return studioSerializingAmong(db, address, actions, fence.epoch);
}

/**
 * Which of the actions it is given must serialize other work, judged under the epoch it is given: the rule of studioSerializingActions
 * applied to a list the caller already read. It reads no second list of outstanding actions, so an action that finished after the caller's
 * read is classified with the rest of that list, never as one that is not there.
 */
export async function studioSerializingAmong(reader: StudioReader, address: StudioAddress, actions: readonly Action[], epoch: string | null): Promise<Action[]> {
 if (epoch === null || !actions.some((action) => action.kind === STUDIO_GATE_ACTION_KIND && action.status === "pending")) return [...actions];
 let release: StudioReviewedResumeAct | null;
 try { release = await readStudioReviewedRelease(reader, address, epoch); }
 catch (error) { if (error instanceof StateConflict) return [...actions]; throw error; }
 return actions.filter((action) => !studioHeldInertGate(action, epoch, release));
}

/** The lease rules of production-state.ts currentLease: the action is running under exactly this claim and not expiring. */
export function assertStudioLease(action: Action | null, lease: Lease, productionId: string, now: number, skew: number): asserts action is Action & { expiresAtMs: number } {
 if (
  !action ||
  lease.productionId !== productionId ||
  action.id !== lease.actionId ||
  action.productionId !== productionId ||
  action.status !== "running" ||
  action.epoch !== lease.epoch ||
  action.owner !== lease.owner ||
  action.claimId !== lease.claimId ||
  (action.workEpoch ?? null) !== (lease.workEpoch ?? null) ||
  action.expiresAtMs === null ||
  action.expiresAtMs !== lease.expiresAtMs ||
  action.expiresAtMs <= now + skew
 ) {
  throw new StateConflict("stale or expired lease");
 }
}

/** The run value the controller head names, read outside any transaction. */
export async function loadStudioRun(db: StateDatabase, address: StudioAddress, head: StudioControllerHead): Promise<StudioRunValue> {
 return (await loadJsonValueByDigest(db, scopeOf(address), "studio-run", head.runRef.digest)) as unknown as StudioRunValue;
}

/**
 * One transition's fenced commit. The caller names what it read: the production revision, and the controller head when it
 * holds one. The commit appends one history entry, bumps the production revision once and moves the head.
 */
export interface StudioCommit {
 /** The production revision the caller read. The commit is refused if the production moved since. */
 readonly expectedRevision: number;
 /** The controller head the caller read. When given, the commit is refused if the head moved since. */
 readonly expectedHead?: HistoryHead;
 readonly eventId: string;
 readonly kind: string;
 readonly payload: Json;
 /** The run value the transition leaves. It is published and verified, and the head names it afterwards. */
 readonly run?: StudioRunValue;
 /** Finishes the lease's action with this result. Requires `lease`. `failed` finishes it as a failed action (a provider failure). */
 readonly action?: { readonly result: Json; readonly status?: "succeeded" | "failed" };
 /** The claim the caller holds. Its action must be running under this claim and not expiring, and no other action may be outstanding. */
 readonly lease?: Lease;
 /** What the caller evaluated the transition against. Refused, with nothing written, when the artifacts or the review records moved (S8 decision 1). */
 readonly fence?: StudioCommitFence;
 /** Runs inside the commit transaction after the fences and before any write. A throw refuses the commit, writing nothing (S7 decision 2). */
 readonly guard?: (tx: StateTransaction) => Promise<void>;
 /** Runs the commit's writes through `write` after the guard. A caller that needs a recording clearance for them runs `write` under it. */
 readonly gate?: (tx: StateTransaction, write: (writer: StateTransaction) => void) => Promise<void>;
}

export interface StudioCommitted {
 readonly production: Production;
 readonly head: StudioControllerHead;
}

/**
 * The fence of the studio state a transition is evaluated against: one digest over every artifact index, and the review
 * head's sequence (null before any review version). Review writes never move the production revision, so a lock or a gate
 * that depends on a review reads this fence as well.
 */
export interface StudioCommitFence {
 readonly artifacts: string;
 readonly reviewSequence: number | null;
}

/** Reads the commit fence through any reader: a database, or the transaction a commit runs in. */
export async function studioCommitFence(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<StudioCommitFence> {
 const head = await reader.get<{ readonly sequence: number }>(studioReviewHeadPath(address.accountId, address.productionId));
 return { artifacts: await studioArtifactFence(reader, address), reviewSequence: head?.sequence ?? null };
}

/**
 * The commit fence read with the review head LAST: every artifact read comes first and the head's sequence is the final read.
 * `studioCommitFence` reads the head first, so a review decision committed during its artifact reads is in neither half of it. A
 * caller that validates against an earlier fence immediately before an irreversible step with no transaction to compare in (the
 * wire guard) reads this one, so a decision has only the interval after its last read to land in.
 */
export async function studioCommitFenceReviewLast(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<StudioCommitFence> {
 const artifacts = await studioArtifactFence(reader, address);
 const head = await reader.get<{ readonly sequence: number }>(studioReviewHeadPath(address.accountId, address.productionId));
 return { artifacts, reviewSequence: head?.sequence ?? null };
}

/** Whether two commit fences name the same state. */
export function sameStudioCommitFence(a: StudioCommitFence, b: StudioCommitFence): boolean {
 return a.artifacts === b.artifacts && a.reviewSequence === b.reviewSequence;
}
/** The production revision and the controller head fences of a commit. Throws StateConflict; reads nothing. */
function fenceCommit(production: Production, head: StudioControllerHead, commit: StudioCommit): void {
 if (production.revision !== commit.expectedRevision) throw new StateConflict("production revision moved since the transition was read");
 if (commit.expectedHead !== undefined && (head.sequence !== commit.expectedHead.sequence || head.tailDigest !== commit.expectedHead.tailDigest)) {
  throw new StateConflict("controller head moved since the transition was read");
 }
}

/**
 * Commits one transition. Every fence is checked before the run value is published: the production revision, the controller
 * head, the lease's action, and that no other action is outstanding. The transaction re-checks the same fences against the
 * state it reads, verifies the published run, and writes the production, the action and the head with one history entry.
 */
export async function commitStudioTransition(db: StateDatabase, address: StudioAddress, commit: StudioCommit, options: StudioLeaseOptions): Promise<StudioCommitted> {
 const { eventId, kind, payload, run, action, lease } = commit;
 if (action !== undefined && lease === undefined) throw new StudioControllerRefused("an action can only be finished under its lease", ["action has no lease"]);
 db = (await fenceStudioWorkDatabase(db, address, options.expectedEpoch)).db;
 if (lease !== undefined) await assertStudioWorkActive(db, address, lease.workEpoch ?? null);
 const scope = scopeOf(address);
 const productionPath = productionPathOf(address);
 const headPath = headPathOf(address);

 const before = await studioProduction(db, address);
 assertActive(before);
 const beforeHead = await readStudioHead(db, address);
 if (beforeHead === null) throw new StateConflict("controller head is missing");
 fenceCommit(before, beforeHead, commit);
 const leaseAction = lease === undefined ? null : await db.get<Action>(hostedActionPath(address.accountId, lease.actionId));
 if (lease !== undefined) assertStudioLease(leaseAction, lease, address.productionId, nowOf(options), options.maxClockSkewMs);
 const others = (await studioSerializingActions(db, address)).filter((item) => item.id !== lease?.actionId);
 if (others.length > 0) throw new StateConflict("an action other than the lease's own is outstanding");
 const published = run === undefined ? null : await publishJsonValue(db, scope, "studio-run", asJson(run));

 return db.transaction(async (tx) => {
  const production = await tx.get<Production>(productionPath);
  if (!production || !isStudioState(production.state)) throw new StateConflict("studio production not found");
  assertActive(production);
  const head = await readStudioHead(tx, address);
  if (head === null) throw new StateConflict("controller head is missing");
  fenceCommit(production, head, commit);
  if (commit.fence !== undefined && !sameStudioCommitFence(await studioCommitFence(tx, address), commit.fence)) {
   throw new StateConflict("the artifacts or the reviews moved since the transition was evaluated");
  }
  if (commit.guard !== undefined) await commit.guard(tx);
  const current = lease === undefined ? null : await tx.get<Action>(hostedActionPath(address.accountId, lease.actionId));
  if (lease !== undefined) assertStudioLease(current, lease, address.productionId, nowOf(options), options.maxClockSkewMs);
  const at = nowOf(options);
  const runRef = published === null ? head.runRef : await verifyPublishedJsonValueByDigest(tx, scope, "studio-run", published.digest);

  const revision = production.revision + 1;
  const staged = bufferedTransaction(tx);
  const prepared = await prepareHistoryAppend(staged.tx, {
   scope,
   headPath,
   expectedHead: { sequence: head.sequence, tailDigest: head.tailDigest },
   eventId,
   kind,
   payload,
   productionRevisionBefore: production.revision,
   productionRevisionAfter: revision,
  });
  if (prepared.replayed) throw new StateConflict("transition already committed");

  const nextProduction: Production = { ...production, revision, updatedAtMs: at };
  const write = (writer: StateTransaction): void => {
   writer.set(productionPath, nextProduction);
   if (action !== undefined && current !== null) {
    const done: Action = { ...current, status: action.status ?? "succeeded", result: action.result, owner: null, claimId: null, expiresAtMs: null, updatedAtMs: at };
    writer.set(hostedActionPath(address.accountId, current.id), done);
   }
   prepared.commit({ productionRevision: revision, runRef: asJson(runRef) });
   staged.flush(writer);
  };
  if (commit.gate === undefined) write(tx);
  else await commit.gate(tx, write);
  return { production: nextProduction, head: { ...head, ...prepared.nextHead, productionRevision: revision, runRef } };
 });
}
