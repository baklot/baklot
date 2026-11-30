import type { ArtifactRef, ArtifactType } from "../../../../../core/src/studio/common.ts";
import type { StudioCommission } from "../../../../../core/src/studio/commission.ts";
import { validateImportedProductionState } from "../../../../../core/src/studio/imported-production.ts";
import type { StudioReviewSource } from "../../../../../core/src/studio/review-media.ts";
import { hostedProductionPath, StateConflict, type Json, type Production, type StateDatabase, type StateTransaction } from "../../production-state.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { studioArtifactFence } from "../artifact-store.ts";
import { readStudioCommission } from "../commission-store.ts";
import type { StudioAddress } from "../controller-core.ts";
import { isImportedState } from "../imported-kind.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent, studioAudioReviewSourceScope, type StudioAudioConsentScope, type StudioAudioConsentSnapshot } from "./consent.ts";
import { STUDIO_RECORDING_DERIVED_TYPES, studioContentLineage } from "./lineage.ts";

/** Thrown inside the transaction that commits an act whose material has a take whose consent is withdrawn or missing. */
export class StudioConsentHeld extends StateConflict {
  constructor(readonly reason: "rights_missing" | "rights_withdrawn", readonly withdrawnAt: string | null) {
    super(`consent_held: ${reason}`);
    this.name = "StudioConsentHeld";
  }
}

/** Thrown when an unrelated artifact write moved the fence between the snapshot and the commit: nothing is known about consent, so the act is read again. */
export class StudioConsentFenceMoved extends StateConflict {
  constructor() {
    super("binding_moved");
    this.name = "StudioConsentFenceMoved";
  }
}

export const STUDIO_RECORDING_HELD_LINE = "A recording in this version no longer has consent, so it is held. Replace the recording on Recording to go on.";
export function studioRecordingHeldVersionLine(version: number): string {
  return `Version ${version} is held: a recording in it no longer has consent.`;
}
export const STUDIO_RECORDING_WORK_HELD_DETAIL = "A recording this work uses no longer has consent. Nothing was sent.";

export type StudioConsentFence =
  | { readonly medium: "picture" }
  | { readonly medium: "audio"; readonly snapshot: Extract<StudioAudioConsentSnapshot, { readonly medium: "audio" }>; readonly lineage: StudioAudioConsentScope };

/** Fences this module prepared, so a clearance is never minted from a fence built by hand. */
const preparedFences = new WeakMap<StudioConsentFence, { readonly accountId: string; readonly productionId: string }>();

/**
 * Runs outside any transaction. A picture production gets an inert fence that reads nothing inside any transaction; an audio production captures
 * the consent snapshot over the lineage of the material the act touches.
 */
export async function prepareStudioConsentFence(rt: { readonly db: StateDatabase }, address: StudioAddress, lineage: StudioAudioConsentScope): Promise<StudioConsentFence> {
  const snapshot = await captureStudioAudioConsent(rt.db, address, lineage);
  const fence: StudioConsentFence = snapshot.medium === "audio" ? { medium: "audio", snapshot, lineage } : { medium: "picture" };
  preparedFences.set(fence, { accountId: address.accountId, productionId: address.productionId });
  return fence;
}

/**
 * Runs inside the transaction that commits the act, before that transaction's first write. Picture: no read. Audio: the artifact fence first, so an
 * unrelated write reads as a moved binding and not as missing consent, then the consent of every take in the lineage.
 */
export async function assertStudioConsentFence(reader: Pick<StateTransaction, "get">, address: StudioAddress, at: string, fence: StudioConsentFence): Promise<void> {
  if (fence.medium === "picture") return;
  if (await studioArtifactFence(reader, address, STUDIO_RECORDING_DERIVED_TYPES) !== fence.snapshot.consentFence) throw new StudioConsentFenceMoved();
  const held = await studioAudioReviewConsent(reader, address, at, fence.snapshot, fence.lineage);
  if (!held.covered) throw new StudioConsentHeld(held.reason, held.withdrawnAt);
}

const clearanceBrand: unique symbol = Symbol("studio-consent-clearance");
/** A single act, issued only while the transaction's consent check is in scope. */
export type StudioConsentClearance = { readonly [clearanceBrand]: true };
const clearances = new WeakMap<StudioConsentClearance, {
  readonly reader: Pick<StateTransaction, "get">;
  readonly accountId: string;
  readonly productionId: string;
}>();
const activeClearances = new WeakSet<StudioConsentClearance>();

/**
 * Check before the transaction's first write. The clearance expires as soon as the callback finishes,
 * even when it throws, and a capability may consume it only once for this transaction and production.
 */
export async function withStudioConsentClearance<T>(
  reader: Pick<StateTransaction, "get">, address: StudioAddress, at: string, fence: StudioConsentFence,
  act: (clearance: StudioConsentClearance) => Promise<T>,
): Promise<T> {
  const prepared = preparedFences.get(fence);
  if (!prepared || prepared.accountId !== address.accountId || prepared.productionId !== address.productionId) throw new StateConflict("recording consent fence unavailable");
  await assertStudioConsentFence(reader, address, at, fence);
  const clearance: StudioConsentClearance = { [clearanceBrand]: true };
  clearances.set(clearance, { reader, accountId: address.accountId, productionId: address.productionId });
  activeClearances.add(clearance);
  try { return await act(clearance); }
  finally { clearances.delete(clearance); activeClearances.delete(clearance); }
}

/** Called by the raw capability immediately before its one transaction-local act. */
export function consumeStudioConsentClearance(clearance: StudioConsentClearance, reader: Pick<StateTransaction, "get">, address: StudioAddress): void {
  const binding = clearances.get(clearance);
  if (!binding || binding.reader !== reader || binding.accountId !== address.accountId || binding.productionId !== address.productionId) {
    throw new StateConflict("recording consent clearance unavailable");
  }
  clearances.delete(clearance);
}

/**
 * The transaction-local writes of a decision. A block consumes its own clearance before its first write, so a second block in the same act
 * cannot run on the first clearance, and a block that presents no clearance does not compile.
 */
export function writeStudioDecision(tx: StateTransaction, address: StudioAddress, clearance: StudioConsentClearance, writes: () => void): void {
  consumeStudioConsentClearance(clearance, tx, address);
  writes();
}

/**
 * The clearance of an act that holds no recording material: a picture production's decision, or a decision that accepts none. It is minted inside
 * the transaction from the medium that transaction read (a missing commission is a picture), so it costs no read. It refuses an audio production,
 * which needs its recording fence. Like every clearance it is bound to this transaction and production, and writeStudioDecision spends it once.
 */
export function issueInertStudioConsentClearance(reader: Pick<StateTransaction, "get">, address: StudioAddress, medium: "picture" | "audio" | undefined): StudioConsentClearance {
  if (medium === "audio") throw new StateConflict("an audio production's decision needs its recording consent fence");
  const clearance: StudioConsentClearance = { [clearanceBrand]: true };
  clearances.set(clearance, { reader, accountId: address.accountId, productionId: address.productionId });
  return clearance;
}

/** A transaction's writes belong to one cleared act. The first write spends its clearance; subsequent writes are part of that same act. */
export function studioConsentWriteTransaction(tx: StateTransaction, address: StudioAddress, clearance: StudioConsentClearance): StateTransaction {
  let started = false;
  const begin = () => {
    if (!activeClearances.has(clearance)) throw new StateConflict("recording consent clearance unavailable");
    if (!started) {
      consumeStudioConsentClearance(clearance, tx, address);
      started = true;
    }
  };
  return {
    get: tx.get.bind(tx),
    create: (path, value) => { begin(); tx.create(path, value); },
    set: (path, value) => { begin(); tx.set(path, value); },
    delete: (path) => { begin(); tx.delete(path); },
  };
}

/**
 * A database whose every transaction is one act under a clearance minted inside it: the fence is checked before the transaction's first write, and
 * the first write spends the clearance, so a transaction with no write needs none. A picture production passes an inert fence.
 */
export function studioConsentGatedDatabase(db: StateDatabase, address: StudioAddress, fence: StudioConsentFence, at: () => string): StateDatabase {
  return {
    get: db.get.bind(db),
    listActions: db.listActions.bind(db),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => withStudioConsentClearance(tx, address, at(), fence, (clearance) => body(studioConsentWriteTransaction(tx, address, clearance)))),
  };
}

/** One wire request's clearance. Only issueStudioConsentWireClearance mints it, in the transaction that consumes the dispatch permit. */
const wireClearanceBrand: unique symbol = Symbol("studio-consent-wire-clearance");
export type StudioConsentWireClearance = { readonly [wireClearanceBrand]: true };
interface StudioConsentWireBinding {
  readonly accountId: string;
  readonly productionId: string;
  readonly operationId: string;
  readonly nonce: string;
  readonly transportDigest: string;
}
const wireClearances = new WeakMap<StudioConsentWireClearance, StudioConsentWireBinding>();

/**
 * Mints the wire clearance inside the transaction that consumes the dispatch permit, after the consent fence has been asserted in it. The
 * clearance is valid only if that transaction commits; the caller revokes it when the transaction fails.
 */
export async function issueStudioConsentWireClearance(
  tx: StateTransaction, address: StudioAddress, at: string, fence: StudioConsentFence,
  binding: { readonly operationId: string; readonly nonce: string; readonly transportDigest: string },
): Promise<StudioConsentWireClearance> {
  return withStudioConsentClearance(tx, address, at, fence, async (clearance) => {
    consumeStudioConsentClearance(clearance, tx, address);
    const wire: StudioConsentWireClearance = { [wireClearanceBrand]: true };
    wireClearances.set(wire, { accountId: address.accountId, productionId: address.productionId, ...binding });
    return wire;
  });
}

/** What a raw send is given: its clearance and the exact operation the clearance was minted for. */
export interface StudioConsentWireGrant {
  readonly clearance: StudioConsentWireClearance;
  readonly address: StudioAddress;
  readonly operationId: string;
  readonly nonce: string;
  readonly transportDigest: string;
}

/** A raw send consumes its grant once. A spent, revoked or foreign clearance throws before any wire effect. */
export function consumeStudioConsentWireGrant(grant: StudioConsentWireGrant): void {
  const binding = wireClearances.get(grant.clearance);
  if (!binding || binding.accountId !== grant.address.accountId || binding.productionId !== grant.address.productionId
    || binding.operationId !== grant.operationId || binding.nonce !== grant.nonce || binding.transportDigest !== grant.transportDigest) {
    throw new StateConflict("recording consent wire clearance unavailable");
  }
  wireClearances.delete(grant.clearance);
}

/** Drops a clearance that no send will consume. True means its wire request has not consumed it. */
export function revokeStudioConsentWireClearance(clearance: StudioConsentWireClearance): boolean {
  return wireClearances.delete(clearance);
}

/** An advisory read in its own transaction, for a choice that must not wait for the commit. The commit still runs the fence. */
export async function studioConsentCovered(rt: { readonly db: StateDatabase; readonly clock?: () => number }, address: StudioAddress, lineage: StudioAudioConsentScope): Promise<boolean> {
  const fence = await prepareStudioConsentFence(rt, address, lineage);
  try {
    await rt.db.transaction((tx) => assertStudioConsentFence(tx, address, new Date((rt.clock ?? Date.now)()).toISOString(), fence));
    return true;
  } catch (error) {
    if (error instanceof StudioConsentHeld) return false;
    throw error;
  }
}

export interface StudioDecisionSubject {
  readonly refs: readonly ArtifactRef[];
  readonly documents?: readonly { readonly type: ArtifactType; readonly content: Json; readonly inputs?: readonly ArtifactRef[] }[];
  readonly reviewSource?: StudioReviewSource | null | undefined;
  readonly sent?: StudioAudioConsentScope;
}

/** The material an acceptance records, as lineage: the refs, what each document's content names, each document's inputs, the review copy's source and what was sent. */
export async function prepareStudioDecisionConsent(rt: { readonly db: StateDatabase }, address: StudioAddress, subject: StudioDecisionSubject): Promise<StudioConsentFence> {
  const refs = new Map<string, ArtifactRef>();
  const add = (ref: ArtifactRef) => refs.set(`${ref.artifactId}@${ref.revision}:${ref.digest}`, { artifactId: ref.artifactId, revision: ref.revision, digest: ref.digest });
  for (const ref of subject.refs) add(ref);
  for (const document of subject.documents ?? []) {
    for (const ref of await studioContentLineage(rt.db, address, document.type, document.content)) add(ref);
    for (const ref of document.inputs ?? []) add(ref);
  }
  const digests = new Set<string>(subject.sent?.digests ?? []);
  for (const ref of subject.sent?.refs ?? []) add(ref);
  if (subject.reviewSource) {
    const scope = studioAudioReviewSourceScope(subject.reviewSource);
    for (const ref of scope.refs) add(ref);
    for (const digest of scope.digests) digests.add(digest);
  }
  return prepareStudioConsentFence(rt, address, { refs: [...refs.values()], digests: [...digests] });
}
