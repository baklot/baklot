import { hostedActionPath, hostedProductionPath, StateConflict, type Action, type StateTransaction } from "../production-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import type { StudioAddress } from "./controller-core.ts";
import { readStudioResumeHold, readStudioReviewedRelease, readStudioWorkFence, studioReleaseScope, studioResumeShotAcceptanceMatches, type StudioReviewedResumeAct, type StudioResumeShotAcceptance } from "./resume-hold.ts";

type Origin = { readonly authorizedEpoch?: string | null | undefined; readonly releaseHoldId?: string | undefined };

/** A retained journal needs the exact token the current owner reviewed. */
export function studioJournalEntryHeld(entry: Origin & { readonly key: string; readonly tokenId: string; readonly shotAcceptanceOrigin?: StudioResumeShotAcceptance }, epoch: string | null, release: StudioReviewedResumeAct | null): boolean {
  if (entry.shotAcceptanceOrigin !== undefined) return release === null || !studioResumeShotAcceptanceMatches(release, epoch, entry.shotAcceptanceOrigin);
  return studioReleaseScope(entry, epoch) !== null && !(release?.journal.some((item) => item.key === entry.key && item.tokenId === entry.tokenId) ?? false);
}

/** A retained completion needs its exact token and action binding in the current release. */
export function studioAfterWorkHeld(obligation: Origin & { readonly tokenId: string }, actionId: string, fingerprint: string | null, epoch: string | null, release: StudioReviewedResumeAct | null): boolean {
  return studioReleaseScope(obligation, epoch) !== null && !(release?.afterWork.some((item) => item.actionId === actionId && item.tokenId === obligation.tokenId && item.fingerprint === fingerprint) ?? false);
}

export interface StudioHeldRoots {
  readonly journal: readonly { readonly key: string; readonly tokenId: string }[];
  readonly afterWork: readonly { readonly actionId: string; readonly tokenId: string }[];
}

/** The same classification supplies both the active count and the identities captured by Pause. */
export async function readStudioContinuationState(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<{ readonly roots: StudioHeldRoots; readonly deliverable: number }> {
  const fence = await readStudioWorkFence(reader, address);
  if (fence.state !== "active") return { roots: { journal: [], afterWork: [] }, deliverable: 0 };
  // Both modules depend on this authority graph; load their readers after initialization.
  const [{ readStudioActJournal }, { readStudioAfterWork }] = await Promise.all([import("./act-journal-store.ts"), import("./work-index.ts")]);
  const [journal, afterWork] = await Promise.all([readStudioActJournal(reader, address), readStudioAfterWork(reader, address)]);
  let release: StudioReviewedResumeAct | null = null;
  if (fence.epoch !== null) {
    try { release = await readStudioReviewedRelease(reader, address, fence.epoch); }
    catch (error) { if (!(error instanceof StateConflict)) throw error; }
  }
  const heldJournal: { key: string; tokenId: string }[] = [];
  const heldAfterWork: { actionId: string; tokenId: string }[] = [];
  let deliverable = 0;
  for (const entry of Object.values(journal?.entries ?? {})) {
    if (studioJournalEntryHeld(entry, fence.epoch, release)) heldJournal.push({ key: entry.key, tokenId: entry.tokenId });
    else deliverable++;
  }
  const obligations = Object.entries(afterWork?.obligations ?? {});
  const actions = await Promise.all(obligations.map(([actionId]) => reader.get<Action>(hostedActionPath(address.accountId, actionId))));
  for (let i = 0; i < obligations.length; i++) {
    const [actionId, obligation] = obligations[i]!;
    const action = actions[i];
    if (!action || action.id !== actionId || action.productionId !== address.productionId || typeof action.fingerprint !== "string" || action.fingerprint.length === 0
      || studioAfterWorkHeld(obligation, actionId, action.fingerprint, fence.epoch, release)) heldAfterWork.push({ actionId, tokenId: obligation.tokenId });
    else deliverable++;
  }
  heldJournal.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  heldAfterWork.sort((a, b) => a.actionId < b.actionId ? -1 : a.actionId > b.actionId ? 1 : 0);
  return { roots: { journal: heldJournal, afterWork: heldAfterWork }, deliverable };
}

export async function readStudioHeldRoots(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<StudioHeldRoots> {
  return (await readStudioContinuationState(reader, address)).roots;
}

/** Count active roots awaiting a new owner review separately from work deliverable now. */
export async function studioContinuationCounts(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<{ readonly held: number; readonly deliverable: number }> {
  const { roots, deliverable } = await readStudioContinuationState(reader, address);
  return { held: roots.journal.length + roots.afterWork.length, deliverable };
}

const objectRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const heldToken = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const heldJournalKey = /^sha256:[0-9a-f]{64}$/;

function capturedRoots(value: unknown): StudioHeldRoots | null {
  if (!objectRecord(value) || Object.keys(value).sort().join(",") !== "afterWork,journal"
    || !Array.isArray(value.journal) || value.journal.length > 32 || !Array.isArray(value.afterWork) || value.afterWork.length > 32) return null;
  const journal: { key: string; tokenId: string }[] = [], afterWork: { actionId: string; tokenId: string }[] = [];
  for (const entry of value.journal) {
    if (!objectRecord(entry) || Object.keys(entry).sort().join(",") !== "key,tokenId" || typeof entry.key !== "string"
      || !heldJournalKey.test(entry.key) || typeof entry.tokenId !== "string" || !heldToken.test(entry.tokenId)
      || (journal.length > 0 && journal[journal.length - 1]!.key >= entry.key)) return null;
    journal.push({ key: entry.key, tokenId: entry.tokenId });
  }
  for (const entry of value.afterWork) {
    if (!objectRecord(entry) || Object.keys(entry).sort().join(",") !== "actionId,tokenId" || typeof entry.actionId !== "string"
      || entry.actionId.length === 0 || Buffer.byteLength(entry.actionId, "utf8") > 500
      || typeof entry.tokenId !== "string" || !heldToken.test(entry.tokenId)
      || (afterWork.length > 0 && afterWork[afterWork.length - 1]!.actionId >= entry.actionId)) return null;
    afterWork.push({ actionId: entry.actionId, tokenId: entry.tokenId });
  }
  return { journal, afterWork };
}

/** Only identities captured by this hold, still present with the same tokens, contribute to the display. */
export async function readStudioCapturedHeldRoots(reader: Pick<StateTransaction, "get">, address: StudioAddress, holdId: string | null): Promise<StudioHeldRoots | null> {
  if (holdId === null) return null;
  const hold = await readStudioResumeHold(reader, address);
  if (hold === null || hold.state !== "held" || hold.holdId !== holdId || hold.source.kind === "legacy_archive_entry") return null;
  const act = hold.source.kind === "pause_act" ? "pause" : "archive";
  if (!new RegExp(`^\\d+-${act}-[a-f0-9]{32}$`).test(hold.source.id)) return null;
  const event = await reader.get<unknown>(`${hostedProductionPath(address.accountId, address.productionId)}/archiveActs/${hold.source.id}`);
  if (!objectRecord(event) || event.format !== `studio-${act}-act-v1` || event.act !== act || event.holdId !== holdId) return null;
  const roots = capturedRoots(event.followOn);
  if (roots === null) return null;
  const [{ readStudioActJournal }, { readStudioAfterWork }] = await Promise.all([import("./act-journal-store.ts"), import("./work-index.ts")]);
  const [journal, afterWork] = await Promise.all([readStudioActJournal(reader, address), readStudioAfterWork(reader, address)]);
  return {
    journal: roots.journal.filter((entry) => journal?.entries[entry.key]?.tokenId === entry.tokenId),
    afterWork: roots.afterWork.filter((entry) => afterWork?.obligations[entry.actionId]?.tokenId === entry.tokenId),
  };
}

/** Display-only follow-on count; legacy, moved or unverifiable holds have no count. */
export async function readStudioHoldFollowOn(reader: Pick<StateTransaction, "get">, address: StudioAddress, holdId: string): Promise<number> {
  try {
    const roots = await readStudioCapturedHeldRoots(reader, address, holdId);
    return roots === null ? 0 : roots.journal.length + roots.afterWork.length;
  } catch (error) {
    if (error instanceof StateConflict || error instanceof StateValueIntegrityError) return 0;
    throw error;
  }
}
