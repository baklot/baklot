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
import { captureStudioAudioConsent, studioAudioReviewConsent, studioAudioReviewSourceScope, type StudioAudioConsentScope, type StudioAudioConsentSnapshot, type StudioConsentHeldReason } from "./consent.ts";
import { STUDIO_RECORDING_DERIVED_TYPES, studioContentLineage } from "./lineage.ts";
import type { StudioAudioPlanProvenance } from "./plan-provenance.ts";
import { studioRecordingsThrough } from "./recording-gate.ts";

/** Thrown inside the transaction that commits an act whose material has a take whose consent is withdrawn or missing. */
export class StudioConsentHeld extends StateConflict {
  constructor(readonly reason: StudioConsentHeldReason, readonly withdrawnAt: string | null) {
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
/** The held line for a take that recording has not opened for. Only a closed gate uses it; a withdrawn or missing consent keeps the line above. */
export const STUDIO_RECORDING_CLOSED_HELD_LINE = "A recording in this version is held until recording opens on the studio.";
/** One hold reason's stage line: a closed gate and a withdrawn or missing consent each say what is true. */
export function studioConsentStageHeldLine(reason: StudioConsentHeldReason): string {
  return reason === "recordings_closed" ? STUDIO_RECORDING_CLOSED_HELD_LINE : STUDIO_RECORDING_HELD_LINE;
}
export function studioRecordingHeldVersionLine(version: number, reason: StudioConsentHeldReason): string {
  return reason === "recordings_closed"
    ? `Version ${version} is held until recording opens on the studio.`
    : `Version ${version} is held: a recording in it no longer has consent.`;
}
/** True for a line any consent hold of a stage or cut readiness produces, so a caller compares the hold and not its words. */
export function isStudioConsentHeldLine(line: string | null | undefined): boolean {
  return line === STUDIO_RECORDING_HELD_LINE || line === STUDIO_RECORDING_CLOSED_HELD_LINE;
}
export const STUDIO_RECORDING_WORK_HELD_DETAIL = "A recording this work uses no longer has consent. Nothing was sent.";
export const STUDIO_RECORDING_RESULT_HELD_DETAIL = "A recording this work used no longer has consent, so its result is held. It had already been sent.";
export const STUDIO_RECORDING_CLOSED_WORK_HELD_DETAIL = "A recording this work uses is held until recording opens on the studio. Nothing was sent.";
export const STUDIO_RECORDING_CLOSED_RESULT_HELD_DETAIL = "A recording this work used is held until recording opens on the studio, so its result is held. It had already been sent.";
/** The detail a work's consent hold carries. A closed gate and a withdrawn or missing consent each say what is true, before and after a send. */
export function studioConsentWorkHeldDetail(reason: StudioConsentHeldReason, sent: boolean): string {
  if (reason === "recordings_closed") return sent ? STUDIO_RECORDING_CLOSED_RESULT_HELD_DETAIL : STUDIO_RECORDING_CLOSED_WORK_HELD_DETAIL;
  return sent ? STUDIO_RECORDING_RESULT_HELD_DETAIL : STUDIO_RECORDING_WORK_HELD_DETAIL;
}
/** The reason a work's consent hold detail records, or null when the detail is not a consent hold. A caller compares the hold, not its words. */
export function studioConsentWorkHeldReason(detail: string | null | undefined): StudioConsentHeldReason | null {
  if (detail === STUDIO_RECORDING_CLOSED_WORK_HELD_DETAIL || detail === STUDIO_RECORDING_CLOSED_RESULT_HELD_DETAIL) return "recordings_closed";
  if (detail === STUDIO_RECORDING_WORK_HELD_DETAIL || detail === STUDIO_RECORDING_RESULT_HELD_DETAIL) return "rights_withdrawn";
  return null;
}
export function isStudioConsentWorkHeldDetail(detail: string | null | undefined): boolean {
  return studioConsentWorkHeldReason(detail) !== null;
}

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
const clearedTransactionBrand: unique symbol = Symbol("studio-cleared-transaction");
/** The transaction exposed to a fenced act can read, but only its cleared writer can mutate. */
export type StudioClearedTransaction = Pick<StateTransaction, "get"> & { readonly [clearedTransactionBrand]: true };
const clearances = new WeakMap<StudioConsentClearance, {
  readonly reader: Pick<StateTransaction, "get">;
  readonly accountId: string;
  readonly productionId: string;
}>();
const clearedReaders = new WeakMap<StudioClearedTransaction, Pick<StateTransaction, "get">>();
const activeClearances = new WeakSet<StudioConsentClearance>();

async function runClearedAct<T>(
  reader: Pick<StateTransaction, "get">, address: StudioAddress, clearance: StudioConsentClearance,
  act: (clearance: StudioConsentClearance, tx: StudioClearedTransaction) => Promise<T>,
): Promise<T> {
  const tx: StudioClearedTransaction = Object.freeze({ get: reader.get.bind(reader), [clearedTransactionBrand]: true as const });
  clearedReaders.set(tx, reader);
  clearances.set(clearance, { reader, accountId: address.accountId, productionId: address.productionId });
  activeClearances.add(clearance);
  try { return await act(clearance, tx); }
  finally { clearedReaders.delete(tx); clearances.delete(clearance); activeClearances.delete(clearance); }
}

/** Check before the first write; neither the raw transaction nor an unguarded writer enters the act. */
export async function withStudioConsentClearance<T>(
  reader: Pick<StateTransaction, "get">, address: StudioAddress, at: string, fence: StudioConsentFence,
  act: (clearance: StudioConsentClearance, tx: StudioClearedTransaction) => Promise<T>,
): Promise<T> {
  const prepared = preparedFences.get(fence);
  if (!prepared || prepared.accountId !== address.accountId || prepared.productionId !== address.productionId) throw new StateConflict("recording consent fence unavailable");
  await assertStudioConsentFence(reader, address, at, fence);
  const clearance: StudioConsentClearance = { [clearanceBrand]: true };
  return runClearedAct(reader, address, clearance, act);
}

/** Called by the raw capability immediately before its one transaction-local act. */
export function consumeStudioConsentClearance(clearance: StudioConsentClearance, reader: Pick<StateTransaction, "get">, address: StudioAddress): void {
  const binding = clearances.get(clearance);
  if (!binding || binding.reader !== reader || binding.accountId !== address.accountId || binding.productionId !== address.productionId) {
    throw new StateConflict("recording consent clearance unavailable");
  }
  clearances.delete(clearance);
}

function rawWriter(tx: StudioClearedTransaction): StateTransaction {
  const reader = clearedReaders.get(tx);
  if (!reader || !("create" in reader) || typeof reader.create !== "function" || !("set" in reader) || typeof reader.set !== "function"
    || !("delete" in reader) || typeof reader.delete !== "function") throw new StateConflict("recording consent clearance unavailable");
  return reader as StateTransaction;
}

/** The writer exists only for this one synchronous decision, and refuses use after its callback returns. */
export function writeStudioDecision(tx: StudioClearedTransaction, address: StudioAddress, clearance: StudioConsentClearance, writes: (writer: StateTransaction) => void): void {
  const raw = rawWriter(tx);
  consumeStudioConsentClearance(clearance, raw, address);
  let open = true;
  const assertOpen = () => { if (!open || !activeClearances.has(clearance)) throw new StateConflict("recording consent clearance unavailable"); };
  const writer: StateTransaction = {
    get: tx.get.bind(tx),
    create: (path, value) => { assertOpen(); raw.create(path, value); },
    set: (path, value) => { assertOpen(); raw.set(path, value); },
    delete: (path) => { assertOpen(); raw.delete(path); },
  };
  try { writes(writer); } finally { open = false; }
}

const identityBrand: unique symbol = Symbol("studio-consent-identity");
export type StudioConsentIdentity = {
  readonly [identityBrand]: true;
  readonly production: Production | null;
  readonly commission: StudioCommission | null;
};
const identities = new WeakMap<StudioConsentIdentity, {
  readonly reader: Pick<StateTransaction, "get">;
  readonly accountId: string;
  readonly productionId: string;
  readonly commissionMedium: StudioCommission["medium"] | undefined;
  readonly importedState: unknown;
}>();

/** Capture the same production and commission reads the decision needs, bound to their transaction. */
export async function readStudioConsentIdentity(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<StudioConsentIdentity> {
  const production = await reader.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  const commission = await readStudioCommission(reader, address);
  const identity: StudioConsentIdentity = Object.freeze({ [identityBrand]: true as const, production, commission });
  const importedState = commission === null && production !== null && isImportedState(production.state) ? structuredClone(production.state) : null;
  identities.set(identity, { reader, accountId: address.accountId, productionId: address.productionId, commissionMedium: commission?.medium, importedState });
  return identity;
}

/** Only a transaction-bound identity can mint an inert clearance; imported audio is never treated as picture. */
function issueInertStudioConsentClearance(reader: Pick<StateTransaction, "get">, address: StudioAddress, identity: StudioConsentIdentity): StudioConsentClearance {
  const binding = identities.get(identity);
  if (!binding || binding.reader !== reader || binding.accountId !== address.accountId || binding.productionId !== address.productionId) {
    throw new StateConflict("recording consent clearance unavailable");
  }
  let medium = binding.commissionMedium;
  if (medium === undefined && binding.importedState !== null) {
    const imported = validateImportedProductionState(binding.importedState);
    if (!imported.valid) throw new StateValueIntegrityError("the imported production state is invalid");
    medium = imported.value.medium;
  }
  if (medium === "audio") throw new StateConflict("an audio production's decision needs its recording consent fence");
  return { [clearanceBrand]: true };
}

export async function withInertStudioConsentClearance<T>(
  reader: Pick<StateTransaction, "get">, address: StudioAddress, identity: StudioConsentIdentity,
  act: (clearance: StudioConsentClearance, tx: StudioClearedTransaction) => Promise<T>,
): Promise<T> {
  return runClearedAct(reader, address, issueInertStudioConsentClearance(reader, address, identity), act);
}

/** The compatibility adapter for existing StateDatabase consumers never exposes the underlying transaction. */
function studioConsentWriteTransaction(tx: StudioClearedTransaction, address: StudioAddress, clearance: StudioConsentClearance): StateTransaction {
  const raw = rawWriter(tx);
  let started = false;
  const begin = () => {
    if (!activeClearances.has(clearance)) throw new StateConflict("recording consent clearance unavailable");
    if (!started) {
      consumeStudioConsentClearance(clearance, raw, address);
      started = true;
    }
  };
  return {
    get: tx.get.bind(tx),
    create: (path, value) => { begin(); raw.create(path, value); },
    set: (path, value) => { begin(); raw.set(path, value); },
    delete: (path) => { begin(); raw.delete(path); },
  };
}

/** Each transaction of an existing database consumer is one fenced, guarded act. */
export function studioConsentGatedDatabase(db: StateDatabase, address: StudioAddress, fence: StudioConsentFence, at: () => string): StateDatabase {
  return studioRecordingsThrough<StateDatabase>({
    get: db.get.bind(db),
    listActions: db.listActions.bind(db),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((raw) => withStudioConsentClearance(raw, address, at(), fence, (clearance, tx) => body(studioConsentWriteTransaction(tx, address, clearance)))),
  }, db);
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
export async function studioConsentHold(rt: { readonly db: StateDatabase; readonly clock?: () => number }, address: StudioAddress, lineage: StudioAudioConsentScope): Promise<StudioConsentHeldReason | null> {
  const fence = await prepareStudioConsentFence(rt, address, lineage);
  try {
    await rt.db.transaction((tx) => assertStudioConsentFence(tx, address, new Date((rt.clock ?? Date.now)()).toISOString(), fence));
    return null;
  } catch (error) {
    if (error instanceof StudioConsentHeld) return error.reason;
    throw error;
  }
}

export async function studioConsentCovered(rt: { readonly db: StateDatabase; readonly clock?: () => number }, address: StudioAddress, lineage: StudioAudioConsentScope): Promise<boolean> {
  return (await studioConsentHold(rt, address, lineage)) === null;
}

export interface StudioDecisionSubject {
  readonly refs: readonly ArtifactRef[];
  /** Layer-qualified source revisions and the copy chains captured with the subject. */
  readonly sources?: readonly StudioAudioPlanProvenance["inputs"][number]["sources"][number][] | undefined;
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
  const sources = [...(subject.sources ?? []), ...(subject.sent?.sources ?? [])];
  return prepareStudioConsentFence(rt, address, { refs: [...refs.values()], digests: [...digests], ...(sources.length === 0 ? {} : { sources }) });
}
