import { randomBytes } from "node:crypto";
import { validateBrief } from "../../../../core/src/studio/documents/brief.ts";
import { productionBudgetPath, type Budget } from "../budget-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, StateConflict, type Action, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, STATE_MUTATION_MAX_DOCUMENTS, StateValueIntegrityError } from "../state-values.ts";
import { afterStudioAct } from "./after-act.ts";
import { readAgentWork, readAgentWorkIndex } from "./agent-records.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { readStudioChangeSendIndex, readStudioChangeSendReadiness, STUDIO_CHANGE_SEND_INDEX_FORMAT, writeStudioChangeSendIndex } from "./change-send-index.ts";
import { studioChangeSendClaimEnded, studioChangeSendSettled } from "./change-quote.ts";
import { readStudioCommission } from "./commission-store.ts";
import { studioChangeSendPath, type StudioChangeSendMarker, type StudioPerson, type StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { STUDIO_CHANGE_REQUEST_SENT_FORMAT, STUDIO_GATE_ACTION_KIND } from "./kind.ts";
import type { StudioAgentWorkIndex, StudioAgentWorkRecord } from "../../../../core/src/studio/agent-work.ts";
import { parseStudioIndex, studioIndexPath } from "./production-index.ts";
import { readStudioArchived, studioArchivedPath, STUDIO_ARCHIVED_FORMAT, type StudioArchivedEntry } from "./production-listing.ts";
import { readStudioLedger } from "./provider-views.ts";
import { abandonStudioStaleReviewWork, inspectStudioReviewArchive } from "./review-media.ts";
import { withStudioSpendRead } from "./spend.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { readStudioProductionSpend, type StudioSpendView } from "./stage-view.ts";
import { readStudioTitle } from "./views.ts";

export const STUDIO_ARCHIVE_BUSY = "This production has unfinished work. Archive it after that work is resolved.";
export const STUDIO_ARCHIVE_NOT_READY = "Archive is unavailable until this production's existing work has been checked.";

export class StudioArchiveRefused extends Error {
  constructor(readonly code: "not_found" | "busy" | "not_ready") {
    super(code === "busy" ? STUDIO_ARCHIVE_BUSY : code === "not_ready" ? STUDIO_ARCHIVE_NOT_READY : "studio production not found");
    this.name = "StudioArchiveRefused";
  }
}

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
async function actPath(tx: StateTransaction, address: StudioAddress, now: number, act: "archive" | "restore"): Promise<string> {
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

function sendingMarker(value: unknown): value is Extract<StudioChangeSendMarker, { readonly state: "sending" }> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && "format" in value && value.format === STUDIO_CHANGE_REQUEST_SENT_FORMAT
    && "state" in value && value.state === "sending"
    && "claimId" in value && typeof value.claimId === "string" && value.claimId.length > 0
    && "expiresAtMs" in value && Number.isSafeInteger(value.expiresAtMs);
}

/** A claim is clear only when its send explicitly ended and its operations and actions are terminal. */
async function changeSendObligation(tx: StateTransaction, address: StudioAddress): Promise<{ state: Obligation; settled: readonly string[] }> {
  try {
    const requestIds = await readStudioChangeSendIndex(tx, address);
    const markers = await Promise.all(requestIds.map((requestId) =>
      tx.get<unknown>(studioChangeSendPath(address.accountId, address.productionId, requestId))));
    if (!markers.every(sendingMarker)) return { state: "not_ready", settled: [] };
    const checks = await Promise.all(requestIds.map(async (requestId, index): Promise<Obligation> => {
      if (!studioChangeSendClaimEnded(markers[index]!.expiresAtMs)) return "busy";
      return await studioChangeSendSettled(tx, address, requestId) ? "clear" : "busy";
    }));
    return checks.includes("busy") ? { state: "busy", settled: [] } : { state: "clear", settled: requestIds };
  } catch (error) {
    if (error instanceof StateValueIntegrityError) return { state: "not_ready", settled: [] };
    throw error;
  }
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
export async function archiveStudioProduction(rt: StudioRuntime, address: StudioAddress, person: StudioPerson): Promise<{ readonly changed: boolean }> {
  owner(address.accountId, person);
  const productionPath = hostedProductionPath(address.accountId, address.productionId);
  let movedAttempts = 0;
  for (;;) {
    const before = await rt.db.get<Production>(productionPath);
    if (before === null || before.id !== address.productionId) throw new StudioArchiveRefused("not_found");
    const actions = await rt.db.listActions(hostedAccountKey(address.accountId), address.productionId);
    const result = await rt.db.transaction(async (tx): Promise<"changed" | "unchanged" | "moved" | "cleanup"> => {
      const [index, archived, production, verifiedArchiveCoverage] = await Promise.all([
        tx.get<unknown>(studioIndexPath(address.accountId)), readStudioArchived(tx, address.accountId), tx.get<Production>(productionPath),
        hasVerifiedArchiveCoverage(tx, address),
      ]);
      if (!listed(index, address.productionId) || production === null || production.id !== address.productionId) throw new StudioArchiveRefused("not_found");
      if (archived.has(address.productionId)) return "unchanged";
      if (!verifiedArchiveCoverage) throw new StudioArchiveRefused("not_ready");
      if (!Number.isSafeInteger(before.revision) || before.revision < 0 || !Number.isSafeInteger(production.revision) || production.revision < 0) {
        throw new StudioArchiveRefused("busy");
      }
      if (production.revision !== before.revision) return "moved";
      if (actions.some((action) => typeof action.id !== "string" || action.id.length === 0 || Buffer.byteLength(action.id, "utf8") > 500)) {
        throw new StudioArchiveRefused("busy");
      }
      const now = nowOf(rt);
      const [freshActions, budget, agentWork, changeSends, reviewMedia, eventPath] = await Promise.all([
        Promise.all(actions.map((action) => tx.get<Action>(hostedActionPath(address.accountId, action.id)))),
        tx.get<unknown>(productionBudgetPath(address.accountId, address.productionId)),
        agentWorkObligation(tx, address, now, rt.maxClockSkewMs),
        changeSendObligation(tx, address),
        inspectStudioReviewArchive(tx, address, now, rt.maxClockSkewMs),
        actPath(tx, address, now, "archive"),
      ]);
      if (agentWork === "not_ready" || changeSends.state === "not_ready" || reviewMedia.state === "not_ready") throw new StudioArchiveRefused("not_ready");
      if (!validBudget(budget) || budget.reservedMicros !== 0 || agentWork === "busy" || changeSends.state === "busy" || reviewMedia.state === "busy"
        || freshActions.some((action, i) => busyAction(action, address, actions[i]!.id, now, rt.maxClockSkewMs))) throw new StudioArchiveRefused("busy");
      if (reviewMedia.stale.length > 0) {
        abandonStudioStaleReviewWork(tx, address, reviewMedia, now, STATE_MUTATION_MAX_DOCUMENTS - 1);
        return "cleanup";
      }
      const idle = { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, state: "idle" } as const;
      // Leave room for the index, archived entry and act. Large sets are cleared in separate bounded transactions.
      if (changeSends.settled.length > STATE_MUTATION_MAX_DOCUMENTS - 3) {
        const batch = changeSends.settled.slice(0, STATE_MUTATION_MAX_DOCUMENTS - 1);
        const remaining = changeSends.settled.slice(batch.length);
        assertStateMutationBudget([{ format: STUDIO_CHANGE_SEND_INDEX_FORMAT, requestIds: remaining }, ...batch.map(() => idle)]);
        for (const requestId of batch) tx.set(studioChangeSendPath(address.accountId, address.productionId, requestId), idle);
        writeStudioChangeSendIndex(tx, address, remaining);
        return "cleanup";
      }
      const at = new Date(now).toISOString();
      const next = new Map(archived);
      next.set(address.productionId, { productionId: address.productionId, archivedAt: at, archivedBy: person });
      const document = archiveDocument(next);
      const event = { format: "studio-archive-act-v1", act: "archive", at, by: person } as const;
      assertStateMutationBudget([document, event, ...(changeSends.settled.length === 0 ? [] : [
        { format: STUDIO_CHANGE_SEND_INDEX_FORMAT, requestIds: [] }, ...changeSends.settled.map(() => idle),
      ])]);
      for (const requestId of changeSends.settled) tx.set(studioChangeSendPath(address.accountId, address.productionId, requestId), idle);
      if (changeSends.settled.length > 0) writeStudioChangeSendIndex(tx, address, []);
      tx.set(studioArchivedPath(address.accountId), document);
      tx.create(eventPath, event);
      return "changed";
    });
    if (result === "cleanup") { movedAttempts = 0; continue; }
    if (result === "moved") {
      if (++movedAttempts >= 2) throw new StudioArchiveRefused("busy");
      continue;
    }
    return { changed: result === "changed" };
  }
}

/** Restoration only removes the marker; the normal after-act resumes the existing work. */
export async function restoreStudioProduction(rt: StudioRuntime, address: StudioAddress, person: StudioPerson): Promise<{ readonly changed: boolean }> {
  owner(address.accountId, person);
  const changed = await rt.db.transaction(async (tx) => {
    const [index, archived, production] = await Promise.all([
      tx.get<unknown>(studioIndexPath(address.accountId)), readStudioArchived(tx, address.accountId),
      tx.get<Production>(hostedProductionPath(address.accountId, address.productionId)),
    ]);
    if (!listed(index, address.productionId) || production === null || production.id !== address.productionId) throw new StudioArchiveRefused("not_found");
    if (!archived.has(address.productionId)) return false;
    const now = nowOf(rt);
    const eventPath = await actPath(tx, address, now, "restore");
    const next = new Map(archived);
    next.delete(address.productionId);
    const document = archiveDocument(next);
    const event = { format: "studio-archive-act-v1", act: "restore", at: new Date(now).toISOString(), by: person } as const;
    assertStateMutationBudget([document, event]);
    tx.set(studioArchivedPath(address.accountId), document);
    tx.create(eventPath, event);
    return true;
  });
  // A prior restore may have committed before advancement failed; a replay retries the normal after-act.
  await afterStudioAct(rt, address, { kind: "restored" });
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
