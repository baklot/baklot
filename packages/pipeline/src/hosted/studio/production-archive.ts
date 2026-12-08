import { prepareCancelReviewNotices } from "./review-notice-record.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { validateBrief } from "../../../../core/src/studio/documents/brief.ts";
import { productionBudgetPath, type Budget } from "../budget-state.ts";
import { hostedActionOperationIndexPath, operationInputDigest, readActionOperationIndexInTransaction, type ActionOperationIndex } from "../operation-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, StateConflict, type Action, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, bufferedTransaction, STATE_MUTATION_MAX_DOCUMENTS, StateValueIntegrityError } from "../state-values.ts";
import { requiresStrictAdmission } from "./admission-reader.ts";
import { prepareStudioProductionAdmissions } from "./invitations.ts";
import { agentDispatchBlocksArchive } from "./agent-dispatch.ts";
import { readAgentWork, readAgentWorkIndex } from "./agent-records.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { isStudioSendingMarker, readStudioChangeSendIndex, readStudioChangeSendReadiness, STUDIO_CHANGE_SEND_INDEX_FORMAT, writeStudioChangeSendIndex } from "./change-send-index.ts";
import { readStudioChangeSendHistory, recoverStudioChangeSend, studioChangeSendClaimLive } from "./change-quote.ts";
import { readStudioCommission } from "./commission-store.ts";
import { studioChangeSendPath, type StudioChangeSendMarker, type StudioPerson, type StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { readStudioCapturedHeldRoots, readStudioContinuationState, readStudioHeldRoots, type StudioHeldRoots } from "./follow-on.ts";
import { hasStudioHoldWriterCutover } from "./hold-writer-cutover.ts";
import { studioOutstandingWire } from "./outstanding-wire.ts";
import { STUDIO_CHANGE_REQUEST_SENT_FORMAT, STUDIO_GATE_ACTION_KIND, STUDIO_INTERPRET_ACTION_FORMAT, STUDIO_INTERPRET_ACTION_KIND } from "./kind.ts";
import type { StudioAgentWorkIndex, StudioAgentWorkRecord } from "../../../../core/src/studio/agent-work.ts";
import { parseStudioIndex, studioIndexPath } from "./production-index.ts";
import { readStudioArchived, studioArchivedPath, STUDIO_ARCHIVED_FORMAT, type StudioArchivedEntry } from "./production-listing.ts";
import { isImportedState } from "./imported-kind.ts";
import { readImportedSettingsSource } from "./imported.ts";
import { readStudioLedger } from "./provider-views.ts";
import { abandonStudioStaleReviewWork, inspectStudioReviewArchive, recoverStudioReviewWork } from "./review-media.ts";
import { readStudioResumeHold, readStudioWorkFence, STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath, type StudioResumeHold } from "./resume-hold.ts";
import { studioSendPermitsBlockArchive } from "./send-permit.ts";
import { withStudioSpendRead } from "./spend.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { readStudioProductionSpend, type StudioLineLink, type StudioSpendView } from "./stage-view.ts";
import { readStudioTitle } from "./views.ts";

export const STUDIO_ARCHIVE_BUSY = "This production has unfinished work. Archive it after that work is resolved.";
/** A launch the platform has not shown to have ended. It names the reviews, so the ticket can be found and reconciled by an operator. */
export function studioLaunchUnconfirmedMessage(act: "Archive" | "Pause" | "Restore", reviews: readonly string[]): string {
  const named = reviews.length === 0 ? "" : ` (review ${reviews.slice(0, 3).join(", ")}${reviews.length > 3 ? `, and ${reviews.length - 3} more` : ""})`;
  return `Studio has not yet confirmed that this production's review media job ended${named}. ${act} it after that is confirmed.`;
}
/** A compatibility hold is made only from a state with no change send or review launch outstanding, as every hold the protocol makes is. */
export const STUDIO_RESTORE_WORK_OUTSTANDING = "This production has unfinished change requests or review media from before it was archived. Restore it after that work is resolved.";
export const STUDIO_ARCHIVE_NOT_READY = "Archive is unavailable until this production's existing work has been checked.";
/** Restore says its own thing: an archived production's work is not checked again, and Archive's sentence would say the wrong action. */
export const STUDIO_RESTORE_NOT_READY = "Restore is unavailable until this production's existing work has been checked.";

export class StudioArchiveRefused extends Error {
  readonly links?: readonly StudioLineLink[];
  constructor(readonly code: "not_found" | "busy" | "not_ready", details?: { readonly message: string; readonly links?: readonly StudioLineLink[] }) {
    super(details?.message ?? (code === "busy" ? STUDIO_ARCHIVE_BUSY : code === "not_ready" ? STUDIO_ARCHIVE_NOT_READY : "studio production not found"));
    if (details?.links !== undefined) this.links = details.links;
    this.name = "StudioArchiveRefused";
  }
}

const restoreNotReady = (): StudioArchiveRefused => new StudioArchiveRefused("not_ready", { message: STUDIO_RESTORE_NOT_READY });

export interface StudioArchivedItem {
  readonly productionId: string;
  readonly title: string;
  readonly formWord: string;
  readonly archivedAt: string;
  readonly spend: StudioSpendView;
}
export interface StudioArchivedView { readonly items: readonly StudioArchivedItem[] }

function owner(accountId: string, person: StudioPerson): void {
  if (person.kind !== "person" || person.accountId !== accountId) throw new StudioArchiveRefused("not_found");
}
function nowOf(rt: StudioRuntime): number {
  const now = (rt.clock ?? Date.now)();
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(rt.maxClockSkewMs) || rt.maxClockSkewMs < 0
    || !Number.isFinite(new Date(now).getTime())) throw new Error("invalid server clock");
  return now;
}
function validBudget(value: unknown): value is Budget {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const budget = value as Record<string, unknown>;
  const money = (amount: unknown): amount is number => typeof amount === "number" && Number.isSafeInteger(amount) && amount >= 0;
  return money(budget.limitMicros) && money(budget.spentMicros) && money(budget.reservedMicros)
    && (budget.revision === undefined || money(budget.revision)) && typeof budget.breached === "boolean"
    && Number.isSafeInteger(budget.spentMicros + budget.reservedMicros);
}
function busyAction(action: Action | null, address: StudioAddress, id: string, now: number, skew: number): boolean {
  if (action === null || action.id !== id || action.productionId !== address.productionId || typeof action.kind !== "string"
    || typeof action.paid !== "boolean") return true;
  if (action.status === "succeeded" || action.status === "failed") return false;
  if (action.status !== "pending" && action.status !== "running") return true;
  if (action.kind !== STUDIO_GATE_ACTION_KIND) return true;
  if (action.status === "pending") return false;
  return action.paid || !Number.isSafeInteger(action.expiresAtMs) || action.expiresAtMs === null
    || action.expiresAtMs < 0 || action.expiresAtMs > now - skew;
}
function listed(index: unknown, productionId: string): boolean {
  return index !== null && parseStudioIndex(index).some((entry) => entry.productionId === productionId);
}
function archiveDocument(entries: ReadonlyMap<string, StudioArchivedEntry>): { format: typeof STUDIO_ARCHIVED_FORMAT; productions: StudioArchivedEntry[] } {
  return { format: STUDIO_ARCHIVED_FORMAT, productions: [...entries.values()].sort((a, b) => a.productionId.localeCompare(b.productionId)) };
}

/** Collision-resistant and checked in the committing transaction; acts are never overwritten. */
async function actPath(tx: StateTransaction, address: StudioAddress, now: number, act: "archive" | "restore" | "pause"): Promise<string> {
  const prefix = `${hostedProductionPath(address.accountId, address.productionId)}/archiveActs/${now}-${act}`;
  for (let attempt = 0; attempt < 8; attempt++) {
    const path = `${prefix}-${randomBytes(16).toString("hex")}`;
    if (await tx.get(path) === null) return path;
  }
  throw new StudioArchiveRefused("busy");
}

/** A live claim blocks; a missing, malformed or contradictory indexed record is unverifiable. */
async function agentWorkObligation(tx: StateTransaction, address: StudioAddress, now: number, skew: number): Promise<Obligation> {
  let open: StudioAgentWorkIndex["open"];
  try {
    open = (await readAgentWorkIndex(tx, address)).open;
  } catch (error) {
    if (error instanceof StateValueIntegrityError) return "not_ready";
    throw error;
  }
  const outcomes = await Promise.all(open.map((entry) => agentWorkEntryObligation(tx, address, entry, now, skew)));
  if (outcomes.includes("not_ready")) return "not_ready";
  return outcomes.includes("busy") ? "busy" : "clear";
}

/** A lapsed claim cannot finish, hold or renew while archived (assertLease; claimAgentWork refuses), so it does not block. */
async function agentWorkEntryObligation(tx: StateTransaction, address: StudioAddress, entry: StudioAgentWorkIndex["open"][number], now: number, skew: number): Promise<Obligation> {
  let record: StudioAgentWorkRecord | null;
  try {
    record = await readAgentWork(tx, address, entry.workId);
  } catch (error) {
    if (error instanceof StateValueIntegrityError) return "not_ready";
    throw error;
  }
  if (record === null || record.state !== entry.state || record.executor !== entry.executor) return "not_ready";
  if (record.state !== "running") return "clear";
  if (record.lease === null) return "not_ready";
  return record.lease.expiresAtMs > now - skew ? "busy" : "clear";
}

/** Active work or an unverifiable reference: busy only for a validated outstanding obligation. */
type Obligation = "clear" | "busy" | "not_ready";


/** Expired claims can be cleared only after every submitted answer is recovered or resolved as unanswerable. */
async function changeSendObligation(tx: StateTransaction, address: StudioAddress, now: number, skew: number): Promise<{ state: Obligation; clear: readonly string[]; recover: readonly string[]; lost: readonly { requestId: string; stageId: string }[] }> {
  try {
    const requestIds = await readStudioChangeSendIndex(tx, address);
    const markers = await Promise.all(requestIds.map((requestId) =>
      tx.get<unknown>(studioChangeSendPath(address.accountId, address.productionId, requestId))));
    if (!markers.every(isStudioSendingMarker)) return { state: "not_ready", clear: [], recover: [], lost: [] };
    const clear: string[] = [], recover: string[] = [], lost: { requestId: string; stageId: string }[] = [];
    let busy = false;
    for (let i = 0; i < requestIds.length; i += 1) {
      const requestId = requestIds[i]!;
      if (studioChangeSendClaimLive(markers[i]!.expiresAtMs, now, skew)) { busy = true; continue; }
      const history = await readStudioChangeSendHistory(tx, address, requestId);
      if (history.kind === "unsent" || history.kind === "unanswerable") clear.push(requestId);
      else if (history.kind === "answered") recover.push(requestId);
      else if (history.kind === "lost") { busy = true; lost.push({ requestId, stageId: history.stageId }); }
      else busy = true;
    }
    return { state: busy ? "busy" : "clear", clear, recover, lost };
  } catch (error) {
    if (error instanceof StateValueIntegrityError) return { state: "not_ready", clear: [], recover: [], lost: [] };
    throw error;
  }
}

/** Pending interpretation actions have no lease for the sweep to reclaim. Retire only a proven stale quoted send. */
async function abandonedPendingChange(tx: StateTransaction, address: StudioAddress, action: Action | null, id: string, now: number, skew: number): Promise<Action | null> {
  if (action === null || action.id !== id || action.productionId !== address.productionId || action.status !== "pending"
    || action.kind !== STUDIO_INTERPRET_ACTION_KIND || action.paid !== false || !Number.isSafeInteger(action.updatedAtMs)) return null;
  const payload = action.payload;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload) || payload.format !== STUDIO_INTERPRET_ACTION_FORMAT
    || typeof payload.requestId !== "string" || !payload.requestId || typeof payload.contextDigest !== "string"
    || typeof payload.requestDigest !== "string" || typeof payload.target !== "object" || payload.target === null || Array.isArray(payload.target)) return null;
  const requestId = payload.requestId;
  const marker = await tx.get<StudioChangeSendMarker>(studioChangeSendPath(address.accountId, address.productionId, requestId));
  if (marker === null || marker.format !== STUDIO_CHANGE_REQUEST_SENT_FORMAT || "result" in marker) return null;
  const indexed = (await readStudioChangeSendIndex(tx, address)).includes(requestId);
  if (marker.state === "sending") {
    if (!isStudioSendingMarker(marker) || !indexed || studioChangeSendClaimLive(marker.expiresAtMs, now, skew)) return null;
  } else if (marker.state !== "idle" || indexed) return null;
  const claimId = typeof payload.sendClaimId === "string" ? payload.sendClaimId : marker.state === "sending" ? marker.claimId : null;
  if (!claimId || (marker.state === "sending" && marker.claimId !== claimId)
    || operationInputDigest({ requestId, contextDigest: payload.contextDigest, target: payload.target as Json, sendClaimId: claimId }) !== payload.requestDigest) return null;
  if ((await readStudioChangeSendHistory(tx, address, requestId)).kind !== "unsent") return null;
  const index = await tx.get<ActionOperationIndex>(hostedActionOperationIndexPath(address.accountId, action.id));
  if (index !== null) {
    const current = await readActionOperationIndexInTransaction(tx, address.accountId, address.productionId, action.id);
    if (current.count !== current.stateCounts.not_submitted) return null;
  }
  return {
    ...action, status: "failed", owner: null, claimId: null, expiresAtMs: null,
    updatedAtMs: Math.max(now, action.updatedAtMs), result: { outcome: "superseded", reason: "change_claim_replaced" }
  };
}

async function hasVerifiedArchiveCoverage(tx: StateTransaction, address: StudioAddress): Promise<boolean> {
  try {
    return await readStudioChangeSendReadiness(tx, address);
  } catch (error) {
    if (error instanceof StateValueIntegrityError) return false;
    throw error;
  }
}


/** The production revision fences new actions; fresh action documents fence claims and reclaims. */
export async function archiveStudioProduction(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, ownerFence?: StudioOwnerFence): Promise<{ readonly changed: boolean }> {
  return holdStudioProduction(rt, address, person, "archive", ownerFence);
}

/** Pause keeps the production visible and waits for explicit owner Resume. */
export async function pauseStudioProduction(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, ownerFence: StudioOwnerFence): Promise<{ readonly changed: boolean }> {
  if (typeof ownerFence !== "function") throw new StateConflict("invalid pause owner fence");
  return holdStudioProduction(rt, address, person, "pause", ownerFence);
}

type StudioOwnerFence = (tx: StateTransaction) => Promise<boolean>;

/**
 * An import is a completed record that nothing can start, spend, send or resume, so Archive and Restore only change whether it is listed: no work hold
 * (there is no work to hold, and a hold would stay held after Restore), no readiness receipt (the importer is not a runtime that follows the hold
 * protocol, and the production has no budget for the work checks to read) and no writer cutover. The archive document is the whole change.
 */
async function setImportedArchived(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, ownerFence?: StudioOwnerFence): Promise<{ readonly changed: boolean }> {
  if (ownerFence !== undefined && typeof ownerFence !== "function") throw new StateConflict("invalid archive owner fence");
  const changed = await rt.db.transaction(async (tx) => {
    if (ownerFence !== undefined && !await ownerFence(tx)) throw new StudioArchiveRefused("not_found");
    const [index, archived, production] = await Promise.all([
      tx.get<unknown>(studioIndexPath(address.accountId)), readStudioArchived(tx, address.accountId),
      tx.get<Production>(hostedProductionPath(address.accountId, address.productionId)),
    ]);
    if (!listed(index, address.productionId) || production === null || production.id !== address.productionId || !isImportedState(production.state)) throw new StudioArchiveRefused("not_found");
    return importedVisibility(tx, rt, address, person, true, archived);
  });
  return { changed };
}

/** The change itself, inside a transaction that has read the listing, the archive and the production. Whether it changed anything is what it returns. */
async function importedVisibility(tx: StateTransaction, rt: StudioRuntime, address: StudioAddress, person: StudioPerson, archive: boolean, archived: ReadonlyMap<string, StudioArchivedEntry>): Promise<boolean> {
  if (archived.has(address.productionId) === archive) return false;
  // An import never has a hold. One that is there is not something this branch understands.
  if (await readStudioResumeHold(tx, address) !== null) throw new StudioArchiveRefused("not_ready");
  const next = new Map(archived);
  if (archive) next.set(address.productionId, { productionId: address.productionId, archivedAt: new Date(nowOf(rt)).toISOString(), archivedBy: person });
  else next.delete(address.productionId);
  const document = archiveDocument(next);
  assertStateMutationBudget([document]);
  tx.set(studioArchivedPath(address.accountId), document);
  return true;
}

async function holdStudioProduction(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, act: "archive" | "pause", ownerFence?: StudioOwnerFence): Promise<{ readonly changed: boolean }> {
  owner(address.accountId, person);
  if (ownerFence !== undefined && typeof ownerFence !== "function") throw new StateConflict("invalid archive owner fence");
  const productionPath = hostedProductionPath(address.accountId, address.productionId);
  let movedAttempts = 0;
  const attemptedRecoveries = new Set<string>();
  for (; ;) {
    const before = await rt.db.get<Production>(productionPath);
    if (before !== null && before.id === address.productionId && act === "archive" && isImportedState(before.state)) return setImportedArchived(rt, address, person, ownerFence);
    if (before === null || before.id !== address.productionId) throw new StudioArchiveRefused("not_found");
    const actions = await rt.db.listActions(hostedAccountKey(address.accountId), address.productionId);
    const result = await rt.db.transaction(async (raw) => {
      const buffered = act === "archive" && requiresStrictAdmission(raw) ? bufferedTransaction(raw) : undefined;
      const tx = buffered?.tx ?? raw;
      const outcome = await (async (): Promise<"changed" | "unchanged" | "moved" | "cleanup" | { reviewBusy: true; epoch: string | null; launchUnresolved: boolean; launches: readonly string[] } | { recover: readonly string[]; epoch: string | null }> => {
      if (ownerFence !== undefined && !await ownerFence(tx)) throw new StudioArchiveRefused("not_found");
      const [index, archived, production, verifiedArchiveCoverage, fence] = await Promise.all([
        tx.get<unknown>(studioIndexPath(address.accountId)), readStudioArchived(tx, address.accountId), tx.get<Production>(productionPath),
        hasVerifiedArchiveCoverage(tx, address),
        readStudioWorkFence(tx, address).catch((error) => {
          if (error instanceof StateConflict) throw new StudioArchiveRefused("not_ready");
          throw error;
        }),
      ]);
      if (!listed(index, address.productionId) || production === null || production.id !== address.productionId) throw new StudioArchiveRefused("not_found");
      if (archived.has(address.productionId)) return "unchanged";
      if (act === "pause" && fence.state === "paused") return "unchanged";
      if (!await hasStudioHoldWriterCutover(rt, tx)) throw new StudioArchiveRefused("not_ready");
      if (!verifiedArchiveCoverage) throw new StudioArchiveRefused("not_ready");
      let followOn: StudioHeldRoots | undefined;
      if (act === "pause") {
        try {
          const continuation = await readStudioContinuationState(tx, address);
          if (continuation.deliverable > 0) throw new StudioArchiveRefused("busy");
          followOn = continuation.roots;
        } catch (error) {
          if (error instanceof StateConflict || error instanceof StateValueIntegrityError) throw new StudioArchiveRefused("not_ready");
          throw error;
        }
      }
      if (!Number.isSafeInteger(before.revision) || before.revision < 0 || !Number.isSafeInteger(production.revision) || production.revision < 0) {
        throw new StudioArchiveRefused("busy");
      }
      if (production.revision !== before.revision) return "moved";
      if (actions.some((action) => typeof action.id !== "string" || action.id.length === 0 || Buffer.byteLength(action.id, "utf8") > 500)) {
        throw new StudioArchiveRefused("busy");
      }
      const now = nowOf(rt);
      const [freshActions, budget, agentWork, changeSends, reviewMedia, eventPath, agentDispatchBusy, sendPermitsBusy] = await Promise.all([
        Promise.all(actions.map((action) => tx.get<Action>(hostedActionPath(address.accountId, action.id)))),
        tx.get<unknown>(productionBudgetPath(address.accountId, address.productionId)),
        agentWorkObligation(tx, address, now, rt.maxClockSkewMs),
        changeSendObligation(tx, address, now, rt.maxClockSkewMs),
        inspectStudioReviewArchive(tx, address, now, rt.maxClockSkewMs),
        actPath(tx, address, now, act),
        agentDispatchBlocksArchive(tx, address, now, rt.maxClockSkewMs),
        studioSendPermitsBlockArchive(tx, address, now, rt.maxClockSkewMs).catch((error) => {
          if (error instanceof StateConflict || error instanceof StateValueIntegrityError) throw new StudioArchiveRefused("not_ready");
          throw error;
        }),
      ]);
      if (agentWork === "not_ready" || changeSends.state === "not_ready" || reviewMedia.state === "not_ready") throw new StudioArchiveRefused("not_ready");
      if (sendPermitsBusy) throw new StudioArchiveRefused("busy");
      if (changeSends.lost.length > 0) {
        const lost = [...changeSends.lost].sort((a, b) => a.requestId.localeCompare(b.requestId))[0]!;
        const path = `/studio/${encodeURIComponent(address.productionId)}/${encodeURIComponent(lost.stageId)}/requests/${encodeURIComponent(lost.requestId)}`;
        throw new StudioArchiveRefused("busy", { message: "A request has a missing answer. Open the request to review it.", links: [{ text: "Open the request", path }] });
      }
      const retired: Action[] = [];
      let activeAction = false;
      try {
        for (let i = 0; i < freshActions.length; i += 1) {
          const action = freshActions[i]!;
          if (!busyAction(action, address, actions[i]!.id, now, rt.maxClockSkewMs)) continue;
          const stopped = await abandonedPendingChange(tx, address, action, actions[i]!.id, now, rt.maxClockSkewMs);
          if (stopped === null) activeAction = true;
          else retired.push(stopped);
        }
      } catch (error) {
        if (error instanceof StateValueIntegrityError || error instanceof StateConflict) throw new StudioArchiveRefused("not_ready");
        throw error;
      }
      if (!validBudget(budget) || budget.reservedMicros !== 0 || agentWork === "busy" || agentDispatchBusy || changeSends.state === "busy" || activeAction) throw new StudioArchiveRefused("busy");
      // Re-archiving a paused production must not recover, retire, or dispatch its held work.
      if (fence.state === "paused" && (reviewMedia.state === "busy" || reviewMedia.stale.length > 0
        || retired.length > 0 || changeSends.clear.length > 0 || changeSends.recover.length > 0)) throw new StudioArchiveRefused("busy");
      if (act === "pause") {
        // Unlike Archive's recovery loop, a refused Pause must not commit housekeeping or start recovery.
        if (reviewMedia.state === "busy" && reviewMedia.launchUnresolved === true) {
          throw new StudioArchiveRefused("busy", { message: studioLaunchUnconfirmedMessage("Pause", reviewMedia.unresolvedLaunches ?? []) });
        }
        if (reviewMedia.state === "busy" || changeSends.recover.length > 0) throw new StudioArchiveRefused("busy");
        const documentCount = 2 + retired.length
          + (reviewMedia.stale.length === 0 ? 0 : reviewMedia.stale.length + 1)
          + (changeSends.clear.length === 0 ? 0 : changeSends.clear.length + 1);
        if (documentCount > STATE_MUTATION_MAX_DOCUMENTS) throw new StudioArchiveRefused("busy");

        const reviewWrites: { path: string; value: unknown }[] = [];
        if (reviewMedia.stale.length > 0) {
          const staged: StateTransaction = {
            get: <T>(path: string) => tx.get<T>(path),
            create: () => { throw new StateConflict("unexpected review cleanup create"); },
            set: <T>(path: string, value: T) => { reviewWrites.push({ path, value }); },
            delete: () => { throw new StateConflict("unexpected review cleanup delete"); },
          };
          try {
            abandonStudioStaleReviewWork(staged, address, reviewMedia, now, reviewMedia.stale.length);
          } catch (error) {
            if (error instanceof StateConflict || error instanceof StateValueIntegrityError) throw new StudioArchiveRefused("not_ready");
            throw error;
          }
        }
        const at = new Date(now).toISOString();
        const holdId = randomUUID();
        const hold: StudioResumeHold = {
          format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: person,
          source: { kind: "pause_act", id: eventPath.slice(eventPath.lastIndexOf("/") + 1) }, state: "held",
        };
        const event = { format: "studio-pause-act-v1", act: "pause", at, by: person, holdId, followOn: followOn! } as const;
        const idle = { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, state: "idle" } as const;
        try {
          assertStateMutationBudget([hold, event, ...retired, ...reviewWrites.map((write) => write.value),
            ...(changeSends.clear.length === 0 ? [] : [
              { format: STUDIO_CHANGE_SEND_INDEX_FORMAT, requestIds: [] }, ...changeSends.clear.map(() => idle),
            ])]);
        } catch (error) {
          if (error instanceof StateValueIntegrityError) throw new StudioArchiveRefused("not_ready");
          throw error;
        }
        for (const action of retired) tx.set(hostedActionPath(address.accountId, action.id), action);
        for (const write of reviewWrites) tx.set(write.path, write.value);
        for (const requestId of changeSends.clear) tx.set(studioChangeSendPath(address.accountId, address.productionId, requestId), idle);
        if (changeSends.clear.length > 0) writeStudioChangeSendIndex(tx, address, []);
        tx.set(studioResumeHoldPath(address), hold);
        tx.create(eventPath, event);
        return "changed";
      }
      if (reviewMedia.state === "busy") return { reviewBusy: true, epoch: fence.epoch, launchUnresolved: reviewMedia.launchUnresolved === true, launches: reviewMedia.unresolvedLaunches ?? [] };
      if (retired.length > 0) {
        const batch = retired.slice(0, STATE_MUTATION_MAX_DOCUMENTS);
        assertStateMutationBudget(batch);
        for (const action of batch) tx.set(hostedActionPath(address.accountId, action.id), action);
        return "cleanup";
      }
      if (reviewMedia.stale.length > 0) {
        abandonStudioStaleReviewWork(tx, address, reviewMedia, now, STATE_MUTATION_MAX_DOCUMENTS - 1);
        return "cleanup";
      }
      if (changeSends.recover.length > 0) return { recover: changeSends.recover.slice(0, 16), epoch: fence.epoch };
      const idle = { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, state: "idle" } as const;
      // Leave room for the index, archived entry, hold and act, and for the notice cutoff and the two discovery writes (the index and
      // the member entry) that Archive adds when notices are owed: seven documents beside the change-send claims.
      if (changeSends.clear.length > STATE_MUTATION_MAX_DOCUMENTS - 7) {
        const batch = changeSends.clear.slice(0, STATE_MUTATION_MAX_DOCUMENTS - 1);
        const remaining = changeSends.clear.slice(batch.length);
        assertStateMutationBudget([{ format: STUDIO_CHANGE_SEND_INDEX_FORMAT, requestIds: remaining }, ...batch.map(() => idle)]);
        for (const requestId of batch) tx.set(studioChangeSendPath(address.accountId, address.productionId, requestId), idle);
        writeStudioChangeSendIndex(tx, address, remaining);
        return "cleanup";
      }
      try {
        followOn = fence.state === "paused" ? await readStudioCapturedHeldRoots(tx, address, fence.epoch) ?? undefined : await readStudioHeldRoots(tx, address);
      } catch (error) {
        if (!(error instanceof StateConflict) && !(error instanceof StateValueIntegrityError)) throw error;
      }
      // Nobody is asked to review an archived production: its unsent "review is open" mail is cancelled by one write, a cutoff on the
      // notice index that the deliverer honours, so a backlog of any size fits Archive's document budget. The production leaves
      // discovery with it only when the notices were all that kept it there: the checks `clearStudioOpenWork` makes are made here too.
      const noticesCancelled = await prepareCancelReviewNotices(tx, address, now);
      const { prepareStudioOpenWorkRelease, studioOpenWorkKeptByWork } = await import("./work-index.ts");
      const keptByWork = noticesCancelled.any && await studioOpenWorkKeptByWork(tx, address, production, freshActions.filter((action): action is Action => action !== null)).catch((error: unknown) => {
        if (error instanceof StateConflict || error instanceof StateValueIntegrityError) return true;
        throw error;
      });
      const discoveryRelease = noticesCancelled.any && !keptByWork ? await prepareStudioOpenWorkRelease(tx, address, { epoch: fence.epoch, requireActive: false, ignoreNotices: true }) : null;
      const finishAdmission = requiresStrictAdmission(tx) ? await prepareStudioProductionAdmissions(tx, address) : undefined;
      const at = new Date(now).toISOString();
      const holdId = randomUUID();
      const hold: StudioResumeHold = {
        format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: person,
        source: { kind: "archive_act", id: eventPath.slice(eventPath.lastIndexOf("/") + 1) }, state: "held",
      };
      const next = new Map(archived);
      next.set(address.productionId, { productionId: address.productionId, archivedAt: at, archivedBy: person, holdId });
      const document = archiveDocument(next);
      const event = { format: "studio-archive-act-v1", act: "archive", at, by: person, holdId, ...(followOn === undefined ? {} : { followOn }) } as const;
      assertStateMutationBudget([document, event, hold, ...noticesCancelled.documents, ...(discoveryRelease === null ? [] : [{ format: "studio-open-work-v1", entries: {} }, { format: "studio-open-work-member-v1" }]), ...(changeSends.clear.length === 0 ? [] : [
        { format: STUDIO_CHANGE_SEND_INDEX_FORMAT, requestIds: [] }, ...changeSends.clear.map(() => idle),
      ])]);
      for (const requestId of changeSends.clear) tx.set(studioChangeSendPath(address.accountId, address.productionId, requestId), idle);
      if (changeSends.clear.length > 0) writeStudioChangeSendIndex(tx, address, []);
      noticesCancelled.write();
      discoveryRelease?.();
      tx.set(studioResumeHoldPath(address), hold);
      tx.set(studioArchivedPath(address.accountId), document);
      tx.create(eventPath, event);
      if (finishAdmission !== undefined) await finishAdmission(tx);
      return "changed";
      })();
      buffered?.flush(raw);
      return outcome;
    });
    if (typeof result === "object" && "reviewBusy" in result) {
      if (rt.media !== undefined) {
        try {
          await recoverStudioReviewWork({
            db: rt.db, ...(rt.clock === undefined ? {} : { clock: rt.clock }), media: rt.media, maxClockSkewMs: rt.maxClockSkewMs,
          }, address, result.epoch);
        } catch (error) {
          const refusal = new StudioArchiveRefused("busy");
          refusal.cause = error;
          throw refusal;
        }
      }
      throw result.launchUnresolved ? new StudioArchiveRefused("busy", { message: studioLaunchUnconfirmedMessage("Archive", result.launches) }) : new StudioArchiveRefused("busy");
    }
    if (typeof result === "object") {
      for (const requestId of result.recover) {
        if (attemptedRecoveries.has(requestId)) throw new StudioArchiveRefused("busy");
        attemptedRecoveries.add(requestId);
        try {
          if (await recoverStudioChangeSend(rt, address, requestId, result.epoch) !== "recorded") throw new StudioArchiveRefused("busy");
        } catch (error) {
          if (error instanceof StateValueIntegrityError) throw new StudioArchiveRefused("not_ready");
          throw error;
        }
      }
      movedAttempts = 0;
      continue;
    }
    if (result === "cleanup") { movedAttempts = 0; continue; }
    if (result === "moved") {
      if (++movedAttempts >= 2) throw new StudioArchiveRefused("busy");
      continue;
    }
    return { changed: result === "changed" };
  }
}

/** Restore visibility while retaining the hold. Legacy archives acquire a compatibility hold atomically. */
export async function restoreStudioProduction(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, ownerFence?: StudioOwnerFence): Promise<{ readonly changed: boolean }> {
  owner(address.accountId, person);
  if (ownerFence !== undefined && typeof ownerFence !== "function") throw new StateConflict("invalid restore owner fence");
  const changed = await rt.db.transaction(async (raw) => {
    const buffered = requiresStrictAdmission(raw) ? bufferedTransaction(raw) : undefined;
    const tx = buffered?.tx ?? raw;
    const outcome = await (async () => {
    if (ownerFence !== undefined && !await ownerFence(tx)) throw new StudioArchiveRefused("not_found");
    const [index, archived, production] = await Promise.all([
      tx.get<unknown>(studioIndexPath(address.accountId)), readStudioArchived(tx, address.accountId),
      tx.get<Production>(hostedProductionPath(address.accountId, address.productionId)),
    ]);
    if (!listed(index, address.productionId) || production === null || production.id !== address.productionId) throw new StudioArchiveRefused("not_found");
    if (isImportedState(production.state)) return importedVisibility(tx, rt, address, person, false, archived);
    const entry = archived.get(address.productionId);
    if (entry === undefined) return false;
    if (!await hasStudioHoldWriterCutover(rt, tx)) throw restoreNotReady();
    if (entry.holdId === undefined && !await hasVerifiedArchiveCoverage(tx, address)) throw restoreNotReady();
    try {
      await readStudioWorkFence(tx, address);
    } catch (error) {
      if (error instanceof StateConflict) throw restoreNotReady();
      throw error;
    }
    const now = nowOf(rt);
    if (entry.holdId === undefined) {
      // The compatibility hold is made from a readiness receipt and the fence and looks at nothing else. Held work does not recover, and
      // a plan that does not compile cannot be edited while held, so work still outstanding here could never be settled afterwards.
      const wire = await studioOutstandingWire(tx, address, now, rt.maxClockSkewMs);
      if (wire.state === "outstanding") {
        throw new StudioArchiveRefused("busy", { message: wire.unconfirmedLaunches.length > 0 ? studioLaunchUnconfirmedMessage("Restore", wire.unconfirmedLaunches) : STUDIO_RESTORE_WORK_OUTSTANDING });
      }
    }
    const eventPath = await actPath(tx, address, now, "restore");
    const holdId = entry.holdId ?? randomUUID();
    const compatibilityHold: StudioResumeHold | null = entry.holdId === undefined ? {
      format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: entry.archivedAt, archivedBy: entry.archivedBy,
      source: { kind: "legacy_archive_entry" }, state: "held",
    } : null;
    const next = new Map(archived);
    next.delete(address.productionId);
    const document = archiveDocument(next);
    const event = { format: "studio-archive-act-v1", act: "restore", at: new Date(now).toISOString(), by: person, holdId } as const;
    const finishAdmission = requiresStrictAdmission(tx) ? await prepareStudioProductionAdmissions(tx, address) : undefined;
    assertStateMutationBudget([document, event, ...(compatibilityHold === null ? [] : [compatibilityHold])]);
    if (compatibilityHold !== null) tx.set(studioResumeHoldPath(address), compatibilityHold);
    tx.set(studioArchivedPath(address.accountId), document);
    tx.create(eventPath, event);
    if (finishAdmission !== undefined) await finishAdmission(tx);
    return true;
    })();
    buffered?.flush(raw);
    return outcome;
  });
  return { changed };
}

async function archivedSpend(db: StateDatabase, address: StudioAddress): Promise<StudioSpendView> {
  return withStudioSpendRead(db, async (snapshot) => {
    const [budget, spend, ledger] = await Promise.all([
      snapshot.get<unknown>(productionBudgetPath(address.accountId, address.productionId)),
      readStudioProductionSpend(snapshot, address),
      readStudioLedger(snapshot, address),
    ]);
    if (!validBudget(budget)) throw new StateValueIntegrityError("archived production budget is missing or invalid");
    let spent = 0, reserved = 0;
    for (const row of ledger.rows) {
      spent += row.spentMicros;
      reserved += row.reservedMicros;
    }
    if (!Number.isSafeInteger(spent) || !Number.isSafeInteger(reserved) || spent > spend.spentMicros || reserved > spend.reservedMicros) {
      throw new StateConflict("spend breakdown exceeds production total");
    }
    return spend;
  });
}

/** Read the same production title, actual form and ledger-checked spend used by Studio. */
export async function readStudioArchivedView(rt: StudioRuntime, accountId: string, person: StudioPerson): Promise<StudioArchivedView> {
  owner(accountId, person);
  const entries = await rt.db.transaction(async (tx) => {
    const [index, archived] = await Promise.all([tx.get<unknown>(studioIndexPath(accountId)), readStudioArchived(tx, accountId)]);
    for (const entry of archived.values()) if (!listed(index, entry.productionId)) throw new StateConflict("archived production is not listed");
    return [...archived.values()];
  });
  entries.sort((a, b) => b.archivedAt.localeCompare(a.archivedAt) || a.productionId.localeCompare(b.productionId));
  const items = await Promise.all(entries.map(async ({ productionId, archivedAt }): Promise<StudioArchivedItem> => {
    const address = { accountId, productionId };
    const stored = await rt.db.get<Production>(hostedProductionPath(accountId, productionId));
    if (stored !== null && stored.id === productionId && isImportedState(stored.state)) {
      // An import has no budget, commission or brief: its title, form and spend on record are what its own settings page reads.
      const source = await readImportedSettingsSource(rt.db, address);
      return { productionId, title: source.title, formWord: source.state.form === null ? "" : loadStudioStageRegistry().frame.formWords[source.state.form], archivedAt, spend: source.spend };
    }
    const [production, title, commission, brief, spend] = await Promise.all([
      rt.db.get<Production>(hostedProductionPath(accountId, productionId)), readStudioTitle(rt.db, address),
      readStudioCommission(rt.db, address), readStudioArtifact(rt.db, { ...address, artifactId: "brief" }),
      archivedSpend(rt.db, address),
    ]);
    if (production === null || production.id !== productionId || title === null) throw new StateValueIntegrityError("archived production is missing");
    let form = commission?.form ?? null;
    if (brief !== null) {
      const parsed = validateBrief(brief.content);
      if (brief.revision.type !== "brief" || !parsed.valid) throw new StateValueIntegrityError("the production brief is invalid");
      form = parsed.value.form;
    }
    return { productionId, title, formWord: form === null ? "" : loadStudioStageRegistry().frame.formWords[form], archivedAt, spend };
  }));
  return { items };
}
