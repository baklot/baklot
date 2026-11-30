import type { ArtifactRef, ArtifactType } from "../../../../../core/src/studio/common.ts";
import type { StudioReviewSource } from "../../../../../core/src/studio/review-media.ts";
import { StateConflict, type Json, type StateDatabase, type StateTransaction } from "../../production-state.ts";
import { studioArtifactFence } from "../artifact-store.ts";
import type { StudioAddress } from "../controller-core.ts";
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

/**
 * Runs outside any transaction. A picture production gets an inert fence that reads nothing inside any transaction; an audio production captures
 * the consent snapshot over the lineage of the material the act touches.
 */
export async function prepareStudioConsentFence(rt: { readonly db: StateDatabase }, address: StudioAddress, lineage: StudioAudioConsentScope): Promise<StudioConsentFence> {
  const snapshot = await captureStudioAudioConsent(rt.db, address, lineage);
  return snapshot.medium === "audio" ? { medium: "audio", snapshot, lineage } : { medium: "picture" };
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

/**
 * Check before the transaction's first write. The clearance expires as soon as the callback finishes,
 * even when it throws, and a capability may consume it only once for this transaction and production.
 */
export async function withStudioConsentClearance<T>(
  reader: Pick<StateTransaction, "get">, address: StudioAddress, at: string, fence: StudioConsentFence,
  act: (clearance: StudioConsentClearance) => Promise<T>,
): Promise<T> {
  await assertStudioConsentFence(reader, address, at, fence);
  const clearance: StudioConsentClearance = { [clearanceBrand]: true };
  clearances.set(clearance, { reader, accountId: address.accountId, productionId: address.productionId });
  try { return await act(clearance); }
  finally { clearances.delete(clearance); }
}

/** Called by the raw capability immediately before its one transaction-local act. */
export function consumeStudioConsentClearance(clearance: StudioConsentClearance, reader: Pick<StateTransaction, "get">, address: StudioAddress): void {
  const binding = clearances.get(clearance);
  if (!binding || binding.reader !== reader || binding.accountId !== address.accountId || binding.productionId !== address.productionId) {
    throw new StateConflict("recording consent clearance unavailable");
  }
  clearances.delete(clearance);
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
