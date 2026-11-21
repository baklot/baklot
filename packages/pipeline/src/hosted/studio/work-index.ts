import { createHash, randomUUID } from "node:crypto";
import { withArtifactScope } from "../../../../core/src/gcs-store.ts";
import { reservationPath, type Reservation } from "../budget-state.ts";
import { readOperationLedger } from "../operation-ledger.ts";
import { prepareOperationIndexTransition } from "../operation-index.ts";
import { hostedOperationPath, OperationRepository, type OperationAuthority, type ProviderOperation } from "../operation-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, ProductionRepository, StateConflict, type Action, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget } from "../state-values.ts";
import { assertStudioLease, type StudioAddress } from "./controller-core.ts";
import { STUDIO_GENERATE_ACTION_KIND, STUDIO_INTERPRET_ACTION_KIND, STUDIO_MEDIA_ACTION_KIND } from "./kind.ts";
import { deferStudioRendererWait, dropStudioRendererWait, readStudioRendererWait, type StudioRendererResume, type StudioRendererWaitEntry } from "./renderer-wait.ts";

export interface StudioOpenWorkEntry extends StudioAddress {
 readonly sinceMs: number;
 readonly revision: number;
}

export interface StudioOpenWorkIndex {
 readonly format: "studio-open-work-v1";
 readonly entries: Readonly<Record<string, StudioOpenWorkEntry>>;
}

const INDEX_PATH = "studioOpenWork/index";
const OPEN_STATES: Readonly<Partial<Record<ProviderOperation["state"], true>>> = { reserved: true, dispatching: true, acknowledged: true, result_ready: true, unknown: true };

function workKey(address: StudioAddress): string {
 if (!address.productionId || Buffer.byteLength(address.productionId, "utf8") > 500) throw new StateConflict("invalid open work production");
 return `${hostedAccountKey(address.accountId)}:${address.productionId}`;
}

function memberPath(key: string, collection: "entries" | "revisions"): string {
 return `${INDEX_PATH}/${collection}/${createHash("sha256").update(key).digest("hex")}`;
}

function checkedIndex(value: StudioOpenWorkIndex | null): StudioOpenWorkIndex {
 if (value === null) return { format: "studio-open-work-v1", entries: {} };
 if (value.format !== "studio-open-work-v1" || typeof value.entries !== "object" || value.entries === null || Array.isArray(value.entries)) throw new StateConflict("invalid open work index");
 for (const [key, entry] of Object.entries(value.entries)) {
  if (!entry || typeof entry.accountId !== "string" || typeof entry.productionId !== "string" || key !== workKey(entry) || !Number.isSafeInteger(entry.sinceMs) || entry.sinceMs < 0 || !Number.isSafeInteger(entry.revision) || entry.revision < 1) throw new StateConflict("invalid open work entry");
 }
 return value;
}

/** Read the discovery index before any writes; the returned closure performs only writes. */
export async function prepareStudioOpenWork(tx: StateTransaction, address: StudioAddress, nowMs: number = Date.now()): Promise<() => void> {
 if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new StateConflict("invalid open work time");
 const key = workKey(address);
 const stored = await tx.get<StudioOpenWorkIndex>(INDEX_PATH);
 const previousRevision = await tx.get<{ revision: number }>(memberPath(key, "revisions"));
 const index = checkedIndex(stored);
 const previous = index.entries[key];
 if (previousRevision !== null && (!Number.isSafeInteger(previousRevision.revision) || previousRevision.revision < 1)) throw new StateConflict("invalid open work revision");
 const revision = Math.max(previous?.revision ?? 0, previousRevision?.revision ?? 0) + 1;
 if (!Number.isSafeInteger(revision)) throw new StateConflict("open work revision overflow");
 const entry: StudioOpenWorkEntry = { ...address, sinceMs: previous?.sinceMs ?? nowMs, revision };
 const next: StudioOpenWorkIndex = { format: "studio-open-work-v1", entries: { ...index.entries, [key]: entry } };
 assertStateMutationBudget([next, entry, { revision }]);
 return () => {
  if (stored === null) tx.create(INDEX_PATH, next); else tx.set(INDEX_PATH, next);
  tx.set(memberPath(key, "entries"), entry);
  tx.set(memberPath(key, "revisions"), { revision });
 };
}

/** Called before any other write in the enqueue transaction. */
export async function markStudioOpenWork(tx: StateTransaction, address: StudioAddress, nowMs: number = Date.now()): Promise<void> {
 const write = await prepareStudioOpenWork(tx, address, nowMs);
 write();
}

/** The index is a discovery hint; every sweep checks the underlying actions and operations. */
export async function readStudioOpenWork(db: StateDatabase): Promise<readonly StudioOpenWorkEntry[]> {
 return Object.values(checkedIndex(await db.get<StudioOpenWorkIndex>(INDEX_PATH)).entries);
}

/** Remove only the unchanged entry after an outside-transaction check of all outstanding work. */
export async function clearStudioOpenWork(db: StateDatabase, address: StudioAddress): Promise<boolean> {
 const key = workKey(address);
 const before = checkedIndex(await db.get<StudioOpenWorkIndex>(INDEX_PATH)).entries[key];
 if (before === undefined) return false;
 const productionPath = hostedProductionPath(address.accountId, address.productionId);
 const production = await db.get<Production>(productionPath);
 if (!production) throw new StateConflict("open work production missing");
 const terminal = production.status === "completed" || production.status === "cancelled";
 if (!terminal && (await db.listActions(hostedAccountKey(address.accountId), address.productionId)).some((action) => action.status === "pending" || action.status === "running")) return false;
 const ledger = await readOperationLedger(db, address.accountId, address.productionId);
 for (const item of ledger) {
  const operation = await db.get<ProviderOperation>(hostedOperationPath(address.accountId, item.operationId));
  if (operation === null || operation.productionId !== address.productionId) throw new StateConflict("open work ledger names a missing operation");
  if (OPEN_STATES[operation.state]) return false;
 }
 return db.transaction(async (tx) => {
  const stored = await tx.get<StudioOpenWorkIndex>(INDEX_PATH);
  const currentProduction = await tx.get<Production>(productionPath);
  const obligations = await readAfterWork(tx, address);
  const rendererWait = currentProduction && !terminalProduction(currentProduction) ? await readStudioRendererWait(tx, address) : [];
  const index = checkedIndex(stored);
  const current = index.entries[key];
  if (current === undefined || current.revision !== before.revision) return false;
  if (!currentProduction || (terminal && currentProduction.status !== "completed" && currentProduction.status !== "cancelled")) return false;
  if (obligations && Object.keys(obligations.obligations).length > 0) return false;
  if (!terminalProduction(currentProduction) && rendererWait.length > 0) return false;
  const entries = { ...index.entries };
  delete entries[key];
  if (Object.keys(entries).length === 0) tx.delete(INDEX_PATH);
  else tx.set(INDEX_PATH, { format: "studio-open-work-v1", entries } satisfies StudioOpenWorkIndex);
  tx.delete(memberPath(key, "entries"));
  return true;
 });
}

export type StudioWorkStep = "sent" | "polled" | "finished" | "held" | "nothing";
export type StudioRefreshChecksPort = (db: StateDatabase, address: StudioAddress) => Promise<void>;

/** The process supplies the paid and media paths, avoiding a cycle through their enqueue code. */
export interface StudioWorkRuntime {
 readonly db: StateDatabase;
 readonly clock: () => number;
 readonly maxClockSkewMs: number;
 readonly workerId: string;
 readonly leaseMs: number;
 readonly releaseKey: string;
 stepMedia(address: StudioAddress, actionId: string, untilMs: number): Promise<StudioWorkStep>;
 stepGeneration(address: StudioAddress, actionId: string, untilMs: number): Promise<StudioWorkStep>;
 afterWork(address: StudioAddress, actionId: string): Promise<void>;
 reconcileUnknown(address: StudioAddress, operation: ProviderOperation, guard: (tx: StateTransaction) => Promise<void>, saved: StudioOxenReconcileState, save: (next: StudioOxenReconcileState) => Promise<void>, deadlines: { readonly admissionUntilMs: number; readonly claimUntilMs: number }): Promise<StudioReconcileResult>;
 settle(address: StudioAddress): Promise<number>;
 resumeRendererWait?(address: StudioAddress, entry: StudioRendererWaitEntry): Promise<StudioRendererResume>;
 reclaimStaging?(untilMs: number): Promise<StudioStagingReclaim>;
 refreshChecks?: StudioRefreshChecksPort;
 accountsPage?(after: string | null, limit: number): Promise<readonly string[]>;
 productions(accountId: string): Promise<readonly string[]>;
 log(line: string): void;
}

export interface StudioWorkSweep {
 readonly productions: number;
 readonly steps: number;
 readonly settled: number;
 readonly released: number;
 readonly orphansRemoved: number;
 readonly refresh: { readonly state: "unavailable" | "partial" | "complete"; readonly refreshed: number; readonly failed: number };
}

export interface StudioStagingReclaim {
 readonly state: "available" | "unavailable";
 readonly deleted: number;
 readonly promoted: number;
 readonly finished: number;
 readonly kept: number;
 readonly skipped: number;
 readonly complete: boolean;
}

export interface StudioOxenReconcileState {
 readonly job: { readonly providerJobId: string; readonly acknowledgementDigest: string } | null;
 readonly ready: { readonly resultDigest: string; readonly responseDigest: string; readonly httpStatus: number } | null;
 readonly failure: { readonly providerJobId: string; readonly responseDigest: string; readonly responseBytes: number; readonly httpStatus: number; readonly status: "failed" | "cancelled"; readonly recordedAtMs: number } | null;
 readonly held: string | null;
}
export type StudioReconcileResult = "adopted" | "held" | "not_applicable" | "pending" | "ready" | "result_ready";

const WORK_STEP_LIMIT = 10;
const REFRESH_RESERVE_MS = 10_000;
const REFRESH_PAGE_SIZE = 200;
const REFRESH_PAGE_BUDGET_MS = 10_000;
const REFRESH_BACKOFF_MS = 60_000;
const REFRESH_BACKOFF_MAX_MS = 86_400_000;
const OXEN_BACKOFF_MS = 60_000;
const OXEN_BACKOFF_MAX_MS = 86_400_000;
const recoveryAuthority: OperationAuthority = {
 async quote() { throw new StateConflict("recovery cannot quote"); },
 async dispatch() { throw new StateConflict("recovery cannot dispatch"); },
 async cost() { throw new StateConflict("recovery cannot accept provider evidence"); },
};

function deadline(rt: StudioWorkRuntime, budgetMs: number): number {
 const now = rt.clock();
 if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(budgetMs) || budgetMs <= 0 ||
  !Number.isSafeInteger(rt.maxClockSkewMs) || rt.maxClockSkewMs < 0 ||
  !Number.isSafeInteger(rt.leaseMs) || rt.leaseMs <= 2 * rt.maxClockSkewMs ||
  !rt.workerId || !Number.isSafeInteger(now + budgetMs)) throw new StateConflict("invalid work runtime");
 return now + budgetMs;
}

interface AfterWorkObligation {
 readonly tokenId: string;
 readonly dueAtMs: number;
 readonly failures: number;
}
interface AfterWorkIndex {
 readonly format: "studio-after-work-v3";
 readonly obligations: Readonly<Record<string, AfterWorkObligation>>;
}
const AFTER_WORK_LIMIT = 32;
const AFTER_WORK_RETRY_MS = 60_000;
const AFTER_WORK_RETRY_MAX_MS = 3_600_000;

async function readAfterWork(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<AfterWorkIndex | null> {
 const value = await reader.get<AfterWorkIndex>(`${hostedProductionPath(address.accountId, address.productionId)}/studioWork/afterWork`);
 if (value === null) return null;
 if (value.format !== "studio-after-work-v3" || Object.keys(value).sort().join(",") !== "format,obligations" ||
  !value.obligations || typeof value.obligations !== "object" || Array.isArray(value.obligations) ||
  Object.keys(value.obligations).length > AFTER_WORK_LIMIT) throw new StateConflict("invalid after-work obligations");
 for (const [actionId, obligation] of Object.entries(value.obligations)) {
  if (!actionId || Buffer.byteLength(actionId, "utf8") > 500 || !obligation ||
   Object.keys(obligation).sort().join(",") !== "dueAtMs,failures,tokenId" ||
   typeof obligation.tokenId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(obligation.tokenId) ||
   !Number.isSafeInteger(obligation.dueAtMs) || obligation.dueAtMs < 0 ||
   !Number.isSafeInteger(obligation.failures) || obligation.failures < 0) throw new StateConflict("invalid after-work obligation");
 }
 return value;
}

function writeAfterWork(tx: StateTransaction, address: StudioAddress, before: AfterWorkIndex | null, next: AfterWorkIndex | null): void {
 const path = `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/afterWork`;
 if (next === null) { if (before !== null) tx.delete(path); return; }
 assertStateMutationBudget([next]);
 if (before === null) tx.create(path, next); else tx.set(path, next);
}

/** Reusing the same action's token lets a losing overlapping step erase nothing. */
async function armAfterWork(rt: Pick<StudioWorkRuntime, "db" | "clock" | "leaseMs" | "maxClockSkewMs">, address: StudioAddress, actionId: string, untilMs: number, guard?: (tx: StateTransaction) => Promise<void>): Promise<string | null> {
 if (!actionId || Buffer.byteLength(actionId, "utf8") > 500) throw new StateConflict("invalid after-work action");
 return rt.db.transaction(async (tx) => {
  const before = await readAfterWork(tx, address);
  const now = rt.clock();
  if (now >= untilMs) return null;
  const existing = before && Object.hasOwn(before.obligations, actionId) ? before.obligations[actionId] : undefined;
  if (!existing && before && Object.keys(before.obligations).length >= AFTER_WORK_LIMIT) throw new StateConflict("after-work obligations full");
  if (guard) await guard(tx);
  let obligation = existing;
  if (!obligation) {
   const dueAtMs = now + rt.leaseMs + rt.maxClockSkewMs;
   if (!Number.isSafeInteger(dueAtMs)) throw new StateConflict("after-work deadline overflow");
   obligation = { tokenId: randomUUID(), dueAtMs, failures: 0 };
  }
  await markStudioOpenWork(tx, address, now);
  if (!existing) writeAfterWork(tx, address, before, { format: "studio-after-work-v3", obligations: { ...before?.obligations, [actionId]: obligation } });
  return obligation.tokenId;
 });
}

/** Arm the same durable completion obligation used by the sweep, under the caller's live action fence. */
export async function armStudioActionAfterWork(rt: Pick<StudioWorkRuntime, "db" | "clock" | "leaseMs" | "maxClockSkewMs">, address: StudioAddress, actionId: string, untilMs: number, guard: (tx: StateTransaction) => Promise<void>): Promise<void> {
 if (typeof guard !== "function") throw new StateConflict("after-work guard missing");
 if (await armAfterWork(rt, address, actionId, untilMs, guard) === null) throw new StateConflict("after-work deadline reached");
}

async function removeAfterWork(rt: StudioWorkRuntime, address: StudioAddress, actionId: string, tokenId: string, when: "terminal" | "missing"): Promise<boolean> {
 return rt.db.transaction(async (tx) => {
  const before = await readAfterWork(tx, address);
  const action = await tx.get<Action>(hostedActionPath(address.accountId, actionId));
  const obligation = before && Object.hasOwn(before.obligations, actionId) ? before.obligations[actionId] : undefined;
  if (!obligation || obligation.tokenId !== tokenId) return false;
  const matches = action !== null && action.id === actionId && action.productionId === address.productionId;
  if (when === "terminal") {
   if (!action || !matches || (action.status !== "succeeded" && action.status !== "failed")) return false;
  } else if (matches) return false;
  const obligations = { ...before!.obligations };
  delete obligations[actionId];
  writeAfterWork(tx, address, before, Object.keys(obligations).length ? { format: "studio-after-work-v3", obligations } : null);
  return true;
 });
}

interface AbandonedAfterWorkObservation {
 readonly productionId: string;
 readonly productionRevision: number;
 readonly productionStatus: "completed" | "cancelled";
 readonly actionStatus: "pending" | "running";
 readonly actionEpoch: number;
}

/** Retire only the same unfinished action under the same terminal production snapshot. */
async function retireAbandonedAfterWork(rt: StudioWorkRuntime, address: StudioAddress, actionId: string, tokenId: string, observed: AbandonedAfterWorkObservation): Promise<boolean> {
 return rt.db.transaction(async (tx) => {
  const before = await readAfterWork(tx, address);
  const action = await tx.get<Action>(hostedActionPath(address.accountId, actionId));
  const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  const obligation = before && Object.hasOwn(before.obligations, actionId) ? before.obligations[actionId] : undefined;
  if (!obligation || obligation.tokenId !== tokenId || !production || observed.productionId !== address.productionId ||
   production.id !== observed.productionId || production.status !== observed.productionStatus ||
   !terminalProduction(production) || production.revision !== observed.productionRevision ||
   !action || action.id !== actionId || action.productionId !== address.productionId ||
   action.status !== observed.actionStatus || action.epoch !== observed.actionEpoch) return false;
  const obligations = { ...before!.obligations };
  delete obligations[actionId];
  writeAfterWork(tx, address, before, Object.keys(obligations).length ? { format: "studio-after-work-v3", obligations } : null);
  return true;
 });
}

async function deferAfterWork(rt: StudioWorkRuntime, address: StudioAddress, actionId: string, tokenId: string, failure: boolean): Promise<void> {
 await rt.db.transaction(async (tx) => {
  const before = await readAfterWork(tx, address);
  const action = failure ? null : await tx.get<Action>(hostedActionPath(address.accountId, actionId));
  const obligation = before && Object.hasOwn(before.obligations, actionId) ? before.obligations[actionId] : undefined;
  if (!obligation || obligation.tokenId !== tokenId) return;
  if (!failure && (!action || action.id !== actionId || action.productionId !== address.productionId || (action.status !== "pending" && action.status !== "running"))) return;
  const failures = obligation.failures + (failure ? 1 : 0);
  const delay = failure ? Math.min(AFTER_WORK_RETRY_MAX_MS, AFTER_WORK_RETRY_MS * 2 ** Math.min(obligation.failures, 6)) : rt.leaseMs;
  const dueAtMs = rt.clock() + delay;
  if (!Number.isSafeInteger(failures) || !Number.isSafeInteger(dueAtMs)) throw new StateConflict("after-work retry overflow");
  writeAfterWork(tx, address, before, { format: "studio-after-work-v3", obligations: { ...before!.obligations, [actionId]: { ...obligation, dueAtMs, failures } } });
 });
}

async function deliverAfterWork(rt: StudioWorkRuntime, address: StudioAddress, actionId: string, tokenId: string): Promise<void> {
 try { await rt.afterWork(address, actionId); }
 catch (error) { await deferAfterWork(rt, address, actionId, tokenId, true); throw error; }
 await removeAfterWork(rt, address, actionId, tokenId, "terminal");
}

async function recoverAfterWork(rt: StudioWorkRuntime, address: StudioAddress, untilMs: number): Promise<void> {
 const saved = await readAfterWork(rt.db, address);
 const entries = Object.entries(saved?.obligations ?? {}).sort(([a, x], [b, y]) => x.dueAtMs - y.dueAtMs || a.localeCompare(b));
 const production = await rt.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
 for (const [actionId, obligation] of entries) {
  if (rt.clock() >= untilMs) return;
  if (obligation.dueAtMs > rt.clock()) continue;
  const action = await rt.db.get<Action>(hostedActionPath(address.accountId, actionId));
  if (!action || action.id !== actionId || action.productionId !== address.productionId) await removeAfterWork(rt, address, actionId, obligation.tokenId, "missing");
  else if (action.status === "pending" || action.status === "running") {
   if (production && (production.status === "completed" || production.status === "cancelled")) {
    await retireAbandonedAfterWork(rt, address, actionId, obligation.tokenId, {
     productionId: production.id, productionRevision: production.revision, productionStatus: production.status, actionStatus: action.status, actionEpoch: action.epoch,
    });
   } else await deferAfterWork(rt, address, actionId, obligation.tokenId, false);
  }
  else await deliverAfterWork(rt, address, actionId, obligation.tokenId);
 }
}

function terminalProduction(production: Production | null): boolean {
 return production?.status === "completed" || production?.status === "cancelled";
}

async function operationsOf(db: StateDatabase, address: StudioAddress): Promise<ProviderOperation[]> {
 const entries = await readOperationLedger(db, address.accountId, address.productionId);
 const operations: ProviderOperation[] = [];
 for (const entry of entries) {
  const operation = await db.get<ProviderOperation>(hostedOperationPath(address.accountId, entry.operationId));
  if (!operation || operation.id !== entry.operationId || operation.productionId !== address.productionId || operation.parentActionId !== entry.actionId) throw new StateConflict("open work ledger operation mismatch");
  operations.push(operation);
 }
 return operations;
}

type RecoveryGuard = (tx: StateTransaction, operation: ProviderOperation) => Promise<void>;

/** A consumed or legacy ambiguous dispatch can never be treated as unsent. */
async function markConsumedUnknown(rt: StudioWorkRuntime, address: StudioAddress, operation: ProviderOperation, guard: RecoveryGuard): Promise<void> {
 const path = hostedOperationPath(address.accountId, operation.id);
 await rt.db.transaction(async (tx) => {
  const current = await tx.get<ProviderOperation>(path);
  if (!current || current.id !== operation.id || current.productionId !== address.productionId ||
   current.parentActionId !== operation.parentActionId || current.dispatchNonce !== operation.dispatchNonce) throw new StateConflict("recovered operation moved");
  await guard(tx, current);
  if (current.state === "unknown" || current.state === "acknowledged" || current.state === "result_ready" || current.state === "settled") return;
  if (current.state !== "dispatching" || current.dispatchConsumed === false) throw new StateConflict("recovered operation moved");
  const transition = await prepareOperationIndexTransition(tx, address.accountId, current, "unknown");
  tx.set(path, { ...current, state: "unknown" } satisfies ProviderOperation);
  transition();
 });
}

async function reconcileReservation(rt: StudioWorkRuntime, address: StudioAddress, operation: ProviderOperation, guard: RecoveryGuard): Promise<number> {
 if (operation.state === "reserved" || (operation.state === "dispatching" && operation.dispatchConsumed === false)) {
  const repository = new OperationRepository(rt.db, address.accountId, { clock: rt.clock, maxClockSkewMs: rt.maxClockSkewMs, authority: recoveryAuthority });
  await repository.cancelReservedOperation(operation.id, {
   unconsumedDispatch: true,
   guard: async (tx, current) => {
    await guard(tx, current);
    if (current.state !== operation.state || current.dispatchNonce !== operation.dispatchNonce || current.dispatchConsumed !== operation.dispatchConsumed) throw new StateConflict("recovered operation moved");
   },
  });
  return 1;
 }
 if (operation.state === "dispatching") await markConsumedUnknown(rt, address, operation, guard);
 return 0;
}

async function reconcileTerminalReservations(rt: StudioWorkRuntime, address: StudioAddress, operations: readonly ProviderOperation[], untilMs: number): Promise<number> {
 let released = 0;
 for (const operation of operations) {
  if (rt.clock() >= untilMs) break;
  if (operation.state !== "reserved" && operation.state !== "dispatching") continue;
  const actionPath = hostedActionPath(address.accountId, operation.parentActionId);
  const [action, production] = await Promise.all([
   rt.db.get<Action>(actionPath),
   rt.db.get<Production>(hostedProductionPath(address.accountId, address.productionId)),
  ]);
  if (!action || action.productionId !== address.productionId || !production) throw new StateConflict("operation parent unavailable");
  if (!terminalProduction(production) && action.status !== "failed" && action.status !== "succeeded") continue;
  const guard: RecoveryGuard = async (tx, current) => {
   const parent = await tx.get<Action>(actionPath);
   const film = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
   if (!parent || parent.id !== operation.parentActionId || parent.productionId !== address.productionId || !film ||
    current.parentActionId !== parent.id || current.productionId !== address.productionId ||
    (!terminalProduction(film) && parent.status !== "failed" && parent.status !== "succeeded")) throw new StateConflict("terminal parent moved");
  };
  if (rt.clock() >= untilMs) break;
  released += await reconcileReservation(rt, address, operation, guard);
 }
 return released;
}

/** Reclaim only the non-paid interpreter action, then fence each reservation on that claim. */
async function reconcileInterpretation(rt: StudioWorkRuntime, address: StudioAddress, action: Action, untilMs: number): Promise<number> {
 if (action.kind !== STUDIO_INTERPRET_ACTION_KIND || action.paid || action.status !== "running" ||
  action.expiresAtMs === null || action.expiresAtMs > rt.clock() - rt.maxClockSkewMs || rt.clock() >= untilMs) return 0;
 const repository = new ProductionRepository(rt.db, address.accountId, { clock: rt.clock, maxClockSkewMs: rt.maxClockSkewMs });
 const production = await repository.getProduction(address.productionId);
 if (!production || terminalProduction(production) || rt.clock() >= untilMs) return 0;
 const lease = await repository.claim(address.productionId, action.id, production.revision, rt.workerId, randomUUID(), rt.leaseMs);
 if (!lease) return 0;
 const guard: RecoveryGuard = async (tx, operation) => {
  const current = await tx.get<Action>(hostedActionPath(address.accountId, action.id));
  const film = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  assertStudioLease(current, lease, address.productionId, rt.clock(), rt.maxClockSkewMs);
  if (!film || terminalProduction(film) || film.revision !== production.revision || operation.productionId !== address.productionId || operation.parentActionId !== action.id) throw new StateConflict("interpretation claim moved");
 };
 let released = 0;
 let mayHaveBeenSent = false;
 for (const operation of await operationsOf(rt.db, address)) {
  if (operation.parentActionId !== action.id) continue;
  if ((operation.state === "dispatching" && operation.dispatchConsumed !== false) ||
   operation.state === "unknown" || operation.state === "acknowledged" || operation.state === "result_ready" ||
   (operation.state === "settled" && operation.accounting?.basis !== "proven_not_submitted")) mayHaveBeenSent = true;
  if (operation.state === "reserved" || operation.state === "dispatching") {
   if (rt.clock() >= untilMs) return released;
   released += await reconcileReservation(rt, address, operation, guard);
  }
 }
 if (rt.clock() >= untilMs) return released;
 const tokenId = await armAfterWork(rt, address, action.id, untilMs);
 if (tokenId === null) return released;
 await repository.finish({
  productionId: address.productionId, expectedRevision: production.revision, lease, outcome: "failed",
  result: { outcome: "error", message: mayHaveBeenSent ? "A request may have been sent. Check its cost before trying again." : "The request stopped before it was sent." },
  nextStatus: production.status === "awaiting_review" ? "awaiting_review" : "active", nextState: production.state,
 });
 await deliverAfterWork(rt, address, action.id, tokenId);
 return released;
}

interface ReconcileRecord extends StudioOxenReconcileState {
 readonly format: "studio-oxen-reconcile-v2";
 readonly attempts: number;
 readonly nextAtMs: number;
 readonly claimId: string | null;
 readonly untilMs: number;
 readonly legacyFailure?: { readonly responseDigest: string; readonly status: "failed" | "cancelled"; readonly httpStatus: number };
}
interface LegacyReconcileRecord {
 readonly format: "studio-oxen-reconcile-v1";
 readonly attempts: number;
 readonly nextAtMs: number;
 readonly claimId: string | null;
 readonly untilMs: number;
}
interface LegacyPartialFailureRecord extends Omit<ReconcileRecord, "failure"> {
 readonly failure: { readonly responseDigest: string; readonly status: "failed" | "cancelled"; readonly httpStatus: number };
}

function checkedReconcileState(state: StudioOxenReconcileState): void {
 const text = (value: unknown) => typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= 500;
 if (!state || typeof state !== "object" ||
  (state.job !== null && (!state.job || !text(state.job.providerJobId) || !text(state.job.acknowledgementDigest))) ||
  (state.ready !== null && (!state.ready || !text(state.ready.resultDigest) || !text(state.ready.responseDigest) ||
   !Number.isSafeInteger(state.ready.httpStatus) || state.ready.httpStatus < 100 || state.ready.httpStatus > 599 || !state.job)) ||
  (state.failure !== null && (!state.failure || !text(state.failure.providerJobId) || !text(state.failure.responseDigest) ||
   !Number.isSafeInteger(state.failure.responseBytes) || state.failure.responseBytes < 1 || state.failure.responseBytes > 1_048_576 ||
   !Number.isSafeInteger(state.failure.recordedAtMs) || state.failure.recordedAtMs < 0 ||
   (state.failure.status !== "failed" && state.failure.status !== "cancelled") ||
   !Number.isSafeInteger(state.failure.httpStatus) || state.failure.httpStatus < 100 || state.failure.httpStatus > 599 ||
   state.ready !== null || !state.job || state.job.providerJobId !== state.failure.providerJobId)) ||
  (state.held !== null && !text(state.held))) throw new StateConflict("invalid reconciliation checkpoint");
}

async function readReconcile(reader: Pick<StateTransaction, "get">, path: string): Promise<ReconcileRecord | null> {
 const saved = await reader.get<ReconcileRecord | LegacyReconcileRecord | LegacyPartialFailureRecord>(path);
 if (saved === null) return null;
 if ((saved.format !== "studio-oxen-reconcile-v1" && saved.format !== "studio-oxen-reconcile-v2") ||
  !Number.isSafeInteger(saved.attempts) || saved.attempts < 0 || !Number.isSafeInteger(saved.nextAtMs) || saved.nextAtMs < 0 ||
  !Number.isSafeInteger(saved.untilMs) || saved.untilMs < 0 || (saved.claimId !== null && (typeof saved.claimId !== "string" || !saved.claimId))) throw new StateConflict("invalid reconciliation claim");
 let current: ReconcileRecord;
 if (saved.format === "studio-oxen-reconcile-v1") {
  current = { ...saved, format: "studio-oxen-reconcile-v2", job: null, ready: null, failure: null, held: null };
 } else {
  const failure = saved.failure;
  if (failure && (!("providerJobId" in failure) || !("responseBytes" in failure) || !("recordedAtMs" in failure))) {
   if (typeof failure.responseDigest !== "string" || !failure.responseDigest ||
    (failure.status !== "failed" && failure.status !== "cancelled") ||
    !Number.isSafeInteger(failure.httpStatus) || failure.httpStatus < 100 || failure.httpStatus > 599) throw new StateConflict("invalid legacy reconciliation failure");
   current = { ...saved, failure: null, legacyFailure: failure };
  } else current = { ...saved, failure: (failure ?? null) as StudioOxenReconcileState["failure"] };
 }
 checkedReconcileState(current);
 return current;
}

async function reconcileOxen(rt: StudioWorkRuntime, address: StudioAddress, operation: ProviderOperation, untilMs: number): Promise<void> {
 if ((operation.endpointId ?? operation.provider) !== "oxen.video" || rt.clock() >= untilMs) return;
 const operationPath = hostedOperationPath(address.accountId, operation.id);
 const path = `${operationPath}/studioReconcile/current`;
 if (operation.state === "result_ready" || operation.state === "settled") {
  await rt.db.transaction(async (tx) => {
   const current = await tx.get<ProviderOperation>(operationPath);
   const saved = await readReconcile(tx, path);
   if (saved && current && current.productionId === address.productionId && (current.state === "result_ready" || current.state === "settled")) tx.delete(path);
  });
  return;
 }
 if (operation.state !== "unknown" && operation.state !== "acknowledged") return;
 const claimId = randomUUID();
 const claim = await rt.db.transaction(async (tx) => {
  const current = await tx.get<ProviderOperation>(operationPath);
  const saved = await readReconcile(tx, path);
  const parent = current ? await tx.get<Action>(hostedActionPath(address.accountId, current.parentActionId)) : null;
  const film = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (!current || current.productionId !== address.productionId || current.id !== operation.id ||
   (current.endpointId ?? current.provider) !== "oxen.video" || !parent || parent.id !== current.parentActionId ||
   parent.productionId !== address.productionId || !film || film.id !== address.productionId) return null;
  const parentTerminal = terminalProduction(film) || parent.status === "succeeded" || parent.status === "failed";
  if (current.state !== "unknown" && !(parentTerminal && current.state === "acknowledged")) return null;
  if (saved?.legacyFailure || (current.state === "unknown" && saved?.failure)) return null;
  const now = rt.clock();
  if (now >= untilMs || (saved && (saved.nextAtMs > now || (saved.claimId !== null && saved.untilMs > now - rt.maxClockSkewMs)))) return null;
  const attempts = (saved?.attempts ?? 0) + 1;
  const claimUntil = now + rt.leaseMs;
  if (!Number.isSafeInteger(attempts) || !Number.isSafeInteger(claimUntil)) throw new StateConflict("reconciliation claim overflow");
  const next: ReconcileRecord = { format: "studio-oxen-reconcile-v2", attempts, nextAtMs: saved?.nextAtMs ?? 0, claimId, untilMs: claimUntil, job: saved?.job ?? null, ready: saved?.ready ?? null, failure: saved?.failure ?? null, held: saved?.held ?? null };
  assertStateMutationBudget([next]);
  if (saved) tx.set(path, next); else tx.create(path, next);
  return { operation: current, claim: next, parentTerminal, parentStatus: parent.status, productionStatus: film.status };
 });
 if (!claim) return;
 let authorized = false;
 const guard = async (tx: StateTransaction): Promise<void> => {
  const current = await tx.get<ProviderOperation>(operationPath);
  const saved = await readReconcile(tx, path);
  const parent = await tx.get<Action>(hostedActionPath(address.accountId, claim.operation.parentActionId));
  const film = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  const reservation = await tx.get<Reservation>(reservationPath(address.accountId, operation.id));
  const parentTerminal = !!parent && !!film && (terminalProduction(film) || parent.status === "succeeded" || parent.status === "failed");
  if (!current || current.id !== operation.id || current.productionId !== address.productionId ||
   current.parentActionId !== claim.operation.parentActionId || (current.state !== "unknown" && !(claim.parentTerminal && current.state === "acknowledged")) ||
   !current.dispatchNonce || current.dispatchNonce !== claim.operation.dispatchNonce || current.transportDigest !== claim.operation.transportDigest ||
   current.provider !== claim.operation.provider || current.model !== claim.operation.model || current.maximumMicros !== claim.operation.maximumMicros ||
   current.credentialRevision !== claim.operation.credentialRevision || (current.endpointId ?? current.provider) !== "oxen.video" ||
   !parent || parent.id !== claim.operation.parentActionId || parent.productionId !== address.productionId || parent.status !== claim.parentStatus ||
   !film || film.id !== address.productionId || film.status !== claim.productionStatus || parentTerminal !== claim.parentTerminal ||
   !reservation || reservation.actionId !== operation.id || reservation.productionId !== address.productionId ||
   reservation.status !== "reserved" || reservation.actualMicros !== null || reservation.settlementEvidence !== null ||
   reservation.maximumMicros !== current.maximumMicros || !saved || saved.claimId !== claimId ||
   saved.untilMs !== claim.claim.untilMs || saved.untilMs <= rt.clock() + rt.maxClockSkewMs) throw new StateConflict("reconciliation claim moved");
  if (current.state === "acknowledged" && ((claim.operation.state === "acknowledged" && current.providerJobId !== claim.operation.providerJobId) ||
   (claim.operation.state === "unknown" && current.providerJobId !== saved.job?.providerJobId) ||
   (saved.job !== null && current.providerJobId !== saved.job.providerJobId))) throw new StateConflict("reconciliation job moved");
  authorized = true;
 };
 const save = async (next: StudioOxenReconcileState): Promise<void> => {
  checkedReconcileState(next);
  await rt.db.transaction(async (tx) => {
   await guard(tx);
   const current = await readReconcile(tx, path);
   const live = await tx.get<ProviderOperation>(operationPath);
   if (!current) throw new StateConflict("reconciliation claim missing");
   if (!live || (live.state === "acknowledged" && next.job !== null && next.job.providerJobId !== live.providerJobId)) throw new StateConflict("reconciliation job moved");
   if (current.job && (!next.job || current.job.providerJobId !== next.job.providerJobId || current.job.acknowledgementDigest !== next.job.acknowledgementDigest)) throw new StateConflict("reconciliation job changed");
   if (current.ready && (!next.ready || current.ready.resultDigest !== next.ready.resultDigest || current.ready.responseDigest !== next.ready.responseDigest || current.ready.httpStatus !== next.ready.httpStatus)) throw new StateConflict("reconciliation result changed");
   if (current.failure && (!next.failure || current.failure.providerJobId !== next.failure.providerJobId ||
    current.failure.responseDigest !== next.failure.responseDigest || current.failure.responseBytes !== next.failure.responseBytes ||
    current.failure.status !== next.failure.status || current.failure.httpStatus !== next.failure.httpStatus ||
    current.failure.recordedAtMs !== next.failure.recordedAtMs)) throw new StateConflict("reconciliation failure changed");
   const updated: ReconcileRecord = { ...current, job: next.job, ready: next.ready, failure: next.failure, held: next.held };
   assertStateMutationBudget([updated]);
   tx.set(path, updated);
  });
 };
 let error: unknown = null, outcome: StudioReconcileResult = "pending";
 try {
  if (rt.clock() + rt.maxClockSkewMs >= claim.claim.untilMs) throw new StateConflict("reconciliation lease unavailable");
  if (rt.clock() < untilMs) outcome = await rt.reconcileUnknown(address, claim.operation, guard, { job: claim.claim.job, ready: claim.claim.ready, failure: claim.claim.failure, held: claim.claim.held }, save, { admissionUntilMs: untilMs, claimUntilMs: claim.claim.untilMs });
 } catch (caught) { error = caught; }
 await rt.db.transaction(async (tx) => {
  const saved = await readReconcile(tx, path);
  const current = await tx.get<ProviderOperation>(operationPath);
  if (!saved || saved.claimId !== claimId || saved.untilMs !== claim.claim.untilMs || saved.untilMs <= rt.clock() + rt.maxClockSkewMs) return;
  if (current && (current.state === "result_ready" || current.state === "settled")) { tx.delete(path); return; }
  if (!current) throw new StateConflict("reconciliation operation missing");
  if (outcome === "pending" && error === null && !authorized) {
   tx.set(path, { ...saved, attempts: saved.attempts - 1, claimId: null, untilMs: 0, nextAtMs: claim.claim.nextAtMs } satisfies ReconcileRecord);
   return;
  }
  const delay = Math.min(OXEN_BACKOFF_MAX_MS, OXEN_BACKOFF_MS * 2 ** Math.min(saved.attempts - 1, 11));
  const nextAtMs = rt.clock() + delay;
  if (!Number.isSafeInteger(nextAtMs)) throw new StateConflict("reconciliation backoff overflow");
  tx.set(path, { ...saved, claimId: null, untilMs: 0, nextAtMs } satisfies ReconcileRecord);
 });
 if (error !== null) throw error;
}

interface LegacyReleaseCursor {
 readonly format: "studio-release-refresh-v1";
 readonly release: string;
 readonly accounts: Readonly<Record<string, { readonly done: number; readonly last: string | null }>>;
}
interface ReleaseCursor {
 readonly format: "studio-release-refresh-v2";
 readonly releaseKey: string;
 readonly cycle: number;
 readonly accountAfter: string | null;
 readonly current: { readonly accountId: string; readonly productionAfter: string | null } | null;
 readonly refreshed: number;
 readonly pending: number;
 readonly complete: boolean;
}
type StoredReleaseCursor = LegacyReleaseCursor | ReleaseCursor;
type RefreshMarker =
 | { readonly format: "studio-release-refresh-marker-v1"; readonly state: "running"; readonly claimId: string; readonly untilMs: number; readonly attempts: number }
 | { readonly format: "studio-release-refresh-marker-v1" | "studio-release-refresh-marker-v2"; readonly state: "done"; readonly atMs: number }
 | { readonly format: "studio-release-refresh-marker-v1"; readonly state: "failed"; readonly atMs: number; readonly attempts: number }
 | { readonly format: "studio-release-refresh-marker-v2"; readonly state: "failed"; readonly attempts: number; readonly nextAtMs: number };

function releasePath(release: string): string {
 if (!/^sha256:[a-f0-9]{64}$/.test(release)) throw new StateConflict("invalid release key");
 return `studioReleaseRefresh/${release.slice(7)}`;
}

function refreshCursor(value: StoredReleaseCursor | null, release: string): ReleaseCursor {
 const initial: ReleaseCursor = { format: "studio-release-refresh-v2", releaseKey: release, cycle: 0, accountAfter: null, current: null, refreshed: 0, pending: 0, complete: false };
 if (value === null) return initial;
 if (value.format === "studio-release-refresh-v1") {
  if (value.release !== release || !value.accounts || typeof value.accounts !== "object" || Array.isArray(value.accounts)) throw new StateConflict("invalid legacy release cursor");
  for (const progress of Object.values(value.accounts)) {
   if (!progress || !Number.isSafeInteger(progress.done) || progress.done < 0 ||
    (progress.last !== null && (typeof progress.last !== "string" || !progress.last)) ||
    (progress.done === 0) !== (progress.last === null)) throw new StateConflict("invalid legacy release progress");
  }
  return initial;
 }
 if (value.format !== "studio-release-refresh-v2" || value.releaseKey !== release ||
  !Number.isSafeInteger(value.cycle) || value.cycle < 0 ||
  !Number.isSafeInteger(value.refreshed) || value.refreshed < 0 ||
  !Number.isSafeInteger(value.pending) || value.pending < 0 || typeof value.complete !== "boolean" ||
  (value.accountAfter !== null && (typeof value.accountAfter !== "string" || !value.accountAfter)) ||
  (value.current !== null && (!value.current || typeof value.current.accountId !== "string" || !value.current.accountId ||
   (value.current.productionAfter !== null && (typeof value.current.productionAfter !== "string" || !value.current.productionAfter)) ||
   (value.accountAfter !== null && value.current.accountId <= value.accountAfter))) ||
  (value.complete && value.current !== null)) throw new StateConflict("invalid release cursor");
 return value;
}

function checkedMarker(marker: RefreshMarker | null): RefreshMarker | null {
 if (marker === null) return null;
 if (marker.format !== "studio-release-refresh-marker-v1" && marker.format !== "studio-release-refresh-marker-v2") throw new StateConflict("invalid release marker");
 if (marker.state === "done") {
  if (!Number.isSafeInteger(marker.atMs) || marker.atMs < 0) throw new StateConflict("invalid release marker");
 } else if (marker.state === "failed") {
  if (!Number.isSafeInteger(marker.attempts) || marker.attempts < 1 ||
   (marker.format === "studio-release-refresh-marker-v1" && (!Number.isSafeInteger(marker.atMs) || marker.atMs < 0)) ||
   (marker.format === "studio-release-refresh-marker-v2" && (!Number.isSafeInteger(marker.nextAtMs) || marker.nextAtMs < 0))) throw new StateConflict("invalid release marker");
 } else if (marker.state === "running" && marker.format === "studio-release-refresh-marker-v1") {
  if (typeof marker.claimId !== "string" || !marker.claimId || !Number.isSafeInteger(marker.untilMs) || marker.untilMs < 0 || !Number.isSafeInteger(marker.attempts) || marker.attempts < 1) throw new StateConflict("invalid release marker");
 } else throw new StateConflict("invalid release marker");
 return marker;
}

function sameCursor(a: ReleaseCursor, b: ReleaseCursor): boolean {
 return a.cycle === b.cycle && a.accountAfter === b.accountAfter && a.complete === b.complete &&
  a.refreshed === b.refreshed && a.pending === b.pending &&
  a.current?.accountId === b.current?.accountId && a.current?.productionAfter === b.current?.productionAfter;
}

async function moveCursor(rt: StudioWorkRuntime, expected: ReleaseCursor, next: ReleaseCursor): Promise<ReleaseCursor | null> {
 const path = releasePath(rt.releaseKey);
 return rt.db.transaction(async (tx) => {
  const stored = await tx.get<StoredReleaseCursor>(path);
  if (!sameCursor(refreshCursor(stored, rt.releaseKey), expected)) return null;
  refreshCursor(next, rt.releaseKey);
  assertStateMutationBudget([next]);
  if (stored === null) tx.create(path, next); else tx.set(path, next);
  return next;
 });
}

type RefreshOutcome = "done" | "pending" | "success" | "failure";

async function recordRefresh(rt: StudioWorkRuntime, expected: ReleaseCursor, address: StudioAddress, outcome: RefreshOutcome): Promise<{ readonly cursor: ReleaseCursor; readonly refreshed: boolean } | null> {
 const path = releasePath(rt.releaseKey);
 const markerPath = `${hostedProductionPath(address.accountId, address.productionId)}/releaseRefresh/${rt.releaseKey.slice(7)}`;
 return rt.db.transaction(async (tx) => {
  const stored = await tx.get<StoredReleaseCursor>(path);
  const marker = checkedMarker(await tx.get<RefreshMarker>(markerPath));
  const cursor = refreshCursor(stored, rt.releaseKey);
  if (!sameCursor(cursor, expected) || cursor.current?.accountId !== address.accountId) return null;
  if (cursor.current.productionAfter !== null && address.productionId <= cursor.current.productionAfter) throw new StateConflict("release cursor cannot move backward");
  if (outcome === "done" && marker?.state !== "done") throw new StateConflict("release marker moved");
  let newlyRefreshed = false, pending = false;
  let nextMarker: RefreshMarker | null = null;
  if (marker?.state !== "done") {
   if (outcome === "success") {
    newlyRefreshed = true;
    nextMarker = { format: "studio-release-refresh-marker-v2", state: "done", atMs: rt.clock() };
   } else if (outcome === "failure" && marker?.state === "running" && marker.untilMs > rt.clock() - rt.maxClockSkewMs) {
    pending = true;
   } else if (outcome === "failure") {
    const previousAttempts = marker?.state === "failed" || marker?.state === "running" ? marker.attempts : 0;
    const attempts = previousAttempts + 1;
    const nextAtMs = rt.clock() + Math.min(REFRESH_BACKOFF_MAX_MS, REFRESH_BACKOFF_MS * 2 ** Math.min(previousAttempts, 11));
    if (!Number.isSafeInteger(attempts) || !Number.isSafeInteger(nextAtMs)) throw new StateConflict("release refresh retry overflow");
    nextMarker = { format: "studio-release-refresh-marker-v2", state: "failed", attempts, nextAtMs };
    pending = true;
   } else if (outcome === "pending") pending = true;
  }
  const next: ReleaseCursor = {
   ...cursor,
   current: { accountId: address.accountId, productionAfter: address.productionId },
   refreshed: cursor.refreshed + (newlyRefreshed ? 1 : 0),
   pending: cursor.pending + (pending ? 1 : 0),
  };
  if (!Number.isSafeInteger(next.refreshed) || !Number.isSafeInteger(next.pending)) throw new StateConflict("release refresh count overflow");
  assertStateMutationBudget(nextMarker ? [next, nextMarker] : [next]);
  if (nextMarker) { if (marker === null) tx.create(markerPath, nextMarker); else tx.set(markerPath, nextMarker); }
  if (stored === null) tx.create(path, next); else tx.set(path, next);
  return { cursor: next, refreshed: newlyRefreshed };
 });
}

/** The cursor is a scan position, not proof of success. Failed checks remain pending for a later cycle. */
export async function refreshStudioReleases(rt: StudioWorkRuntime, options: { readonly untilMs: number }): Promise<StudioWorkSweep["refresh"]> {
 if (!rt.refreshChecks || !rt.accountsPage) return { state: "unavailable", refreshed: 0, failed: 0 };
 if (!Number.isSafeInteger(options.untilMs) || options.untilMs < 0) throw new StateConflict("invalid release refresh deadline");
 const path = releasePath(rt.releaseKey);
 let refreshed = 0, failed = 0;
 while (rt.clock() < options.untilMs) {
  let cursor: ReleaseCursor;
  try { cursor = refreshCursor(await rt.db.get<StoredReleaseCursor>(path), rt.releaseKey); }
  catch { rt.log("studio release refresh cursor unavailable"); return { state: "partial", refreshed, failed: failed + 1 }; }
  if (cursor.complete) return { state: "complete", refreshed, failed };
  if (options.untilMs - rt.clock() < REFRESH_PAGE_BUDGET_MS) return { state: "partial", refreshed, failed };
  let page: readonly string[];
  try {
   page = await rt.accountsPage(cursor.accountAfter, REFRESH_PAGE_SIZE);
   if (!Array.isArray(page) || page.length > REFRESH_PAGE_SIZE || page.some((id, i) =>
    typeof id !== "string" || !id || (cursor.accountAfter !== null && id <= cursor.accountAfter) || (i > 0 && id <= page[i - 1]!))) throw new StateConflict("invalid account page");
  } catch {
   rt.log("studio release refresh accounts unavailable");
   return { state: "partial", refreshed, failed: failed + 1 };
  }
  if (cursor.current && page.length === 0) return { state: "partial", refreshed, failed: failed + 1 };
  const accounts = cursor.current
   ? [cursor.current.accountId, ...page.filter((id) => id > cursor.current!.accountId)]
   : page;
  let moved = false;
  for (const accountId of accounts) {
   if (rt.clock() >= options.untilMs) return { state: "partial", refreshed, failed };
   if (cursor.current === null) {
    const next = await moveCursor(rt, cursor, { ...cursor, current: { accountId, productionAfter: null } });
    if (!next) { moved = true; break; }
    cursor = next;
   }
   if (cursor.current === null || cursor.current.accountId !== accountId) { moved = true; break; }
   let productions: readonly string[];
   try {
    productions = [...await rt.productions(accountId)].sort();
    if (new Set(productions).size !== productions.length || productions.some((id) => typeof id !== "string" || !id)) throw new StateConflict("invalid production index");
   } catch {
    rt.log("studio release refresh account unavailable");
    failed++;
    const next = await moveCursor(rt, cursor, { ...cursor, accountAfter: accountId, current: null, pending: cursor.pending + 1 });
    if (!next) moved = true;
    else cursor = next;
    if (moved) break;
    continue;
   }
   for (const productionId of productions) {
    const current = cursor.current;
    if (current === null || current.accountId !== accountId) { moved = true; break; }
    if (current.productionAfter !== null && productionId <= current.productionAfter) continue;
    if (rt.clock() >= options.untilMs) return { state: "partial", refreshed, failed };
    const address = { accountId, productionId };
    const markerPath = `${hostedProductionPath(accountId, productionId)}/releaseRefresh/${rt.releaseKey.slice(7)}`;
    let marker: RefreshMarker | null;
    try { marker = checkedMarker(await rt.db.get<RefreshMarker>(markerPath)); }
    catch {
     rt.log(`studio release refresh failed: ${productionId}`);
     failed++;
     const next = await moveCursor(rt, cursor, { ...cursor, current: { accountId, productionAfter: productionId }, pending: cursor.pending + 1 });
     if (!next) { moved = true; break; }
     cursor = next;
     continue;
    }
    let outcome: RefreshOutcome;
    if (marker?.state === "done") outcome = "done";
    else if ((marker?.state === "running" && marker.untilMs > rt.clock() - rt.maxClockSkewMs) ||
     (marker?.state === "failed" && marker.format === "studio-release-refresh-marker-v2" && marker.nextAtMs > rt.clock())) outcome = "pending";
    else {
     if (rt.clock() >= options.untilMs) return { state: "partial", refreshed, failed };
     try { await rt.refreshChecks(rt.db, address); outcome = "success"; }
     catch { failed++; outcome = "failure"; rt.log(`studio release refresh failed: ${productionId}`); }
    }
    const recorded = await recordRefresh(rt, cursor, address, outcome);
    if (!recorded) { moved = true; break; }
    cursor = recorded.cursor;
    if (recorded.refreshed) refreshed++;
   }
   if (moved) break;
   const next = await moveCursor(rt, cursor, { ...cursor, accountAfter: accountId, current: null });
   if (!next) { moved = true; break; }
   cursor = next;
  }
  if (moved) continue;
  if (page.length === REFRESH_PAGE_SIZE) continue;
  const quiet = cursor.refreshed === 0 && cursor.pending === 0;
  const next = quiet
   ? { ...cursor, complete: true }
   : { ...cursor, cycle: cursor.cycle + 1, accountAfter: null, current: null, refreshed: 0, pending: 0 };
  if (!Number.isSafeInteger(next.cycle)) throw new StateConflict("release refresh cycle overflow");
  const saved = await moveCursor(rt, cursor, next);
  if (!saved) continue;
  if (quiet) return { state: "complete", refreshed, failed };
  if (cursor.pending > 0) return { state: "partial", refreshed, failed };
 }
 return { state: "partial", refreshed, failed };
}

interface WorkCounts {
 productions: number;
 steps: number;
 settled: number;
 released: number;
 orphansRemoved: number;
}

async function workProduction(rt: StudioWorkRuntime, address: StudioAddress, untilMs: number, counts: WorkCounts): Promise<void> {
 // Index entries also carry their own revision; it must never select an artifact revision.
 address = { accountId: address.accountId, productionId: address.productionId };
 counts.productions++;
 let failed = false;
 const reportFailure = () => { failed = true; rt.log(`studio work failed: ${address.productionId}`); };
 try { await recoverAfterWork(rt, address, untilMs); } catch { reportFailure(); }
 try {
  const production = await rt.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (!production) throw new StateConflict("work production unavailable");
  if (!terminalProduction(production) && rt.resumeRendererWait) {
   for (const entry of await readStudioRendererWait(rt.db, address)) {
    if (rt.clock() >= untilMs) break;
    if (entry.nextAtMs > rt.clock()) continue;
    const outcome = await rt.resumeRendererWait(address, entry);
    if (outcome === "stale") await dropStudioRendererWait(rt.db, address, entry);
    else if (outcome === "deferred") await deferStudioRendererWait(rt.db, address, entry, rt.clock() + 3_600_000);
   }
  }
  if (!terminalProduction(production)) {
   for (let n = 0; n < WORK_STEP_LIMIT && rt.clock() < untilMs; n++) {
    const due = (await rt.db.listActions(hostedAccountKey(address.accountId), address.productionId))
     .filter((action) => (action.kind === STUDIO_MEDIA_ACTION_KIND || action.kind === STUDIO_GENERATE_ACTION_KIND) &&
      (action.status === "pending" || (action.status === "running" && action.expiresAtMs !== null && action.expiresAtMs <= rt.clock() - rt.maxClockSkewMs)))
     .sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id))[0];
    if (!due || rt.clock() >= untilMs) break;
    const tokenId = await armAfterWork(rt, address, due.id, untilMs);
    if (tokenId === null) break;
    counts.steps++;
    const result = due.kind === STUDIO_MEDIA_ACTION_KIND
     ? await rt.stepMedia(address, due.id, untilMs)
     : await rt.stepGeneration(address, due.id, untilMs);
    if (result === "finished" || result === "held") await deliverAfterWork(rt, address, due.id, tokenId);
    else break;
   }
  }
 } catch { reportFailure(); }

 if (rt.clock() < untilMs) {
  try {
   counts.released += await reconcileTerminalReservations(rt, address, await operationsOf(rt.db, address), untilMs);
   const actions = await rt.db.listActions(hostedAccountKey(address.accountId), address.productionId);
   for (const action of actions) {
    if (rt.clock() >= untilMs) break;
    counts.released += await reconcileInterpretation(rt, address, action, untilMs);
   }
  } catch { reportFailure(); }
 }
 if (rt.clock() < untilMs) {
  try {
   for (const operation of await operationsOf(rt.db, address)) {
    if (rt.clock() >= untilMs) break;
    await reconcileOxen(rt, address, operation, untilMs);
   }
  } catch { reportFailure(); }
 }
 if (rt.clock() < untilMs) {
  try {
   const settled = await rt.settle(address);
   if (!Number.isSafeInteger(settled) || settled < 0) throw new StateConflict("invalid settlement count");
   counts.settled += settled;
  } catch { reportFailure(); }
 }
 if (!failed && rt.clock() < untilMs) {
  try { await clearStudioOpenWork(rt.db, address); } catch { reportFailure(); }
 }
}

/** Advance only indexed, already-enqueued work and reserve part of the budget for release refresh. */
export async function sweepStudioWork(rt: StudioWorkRuntime, options: { readonly budgetMs: number }): Promise<StudioWorkSweep> {
 const untilMs = deadline(rt, options.budgetMs);
 const workUntilMs = Math.max(rt.clock(), untilMs - REFRESH_RESERVE_MS);
 const counts: WorkCounts = { productions: 0, steps: 0, settled: 0, released: 0, orphansRemoved: 0 };
 const entries = [...await readStudioOpenWork(rt.db)].sort((a, b) => a.sinceMs - b.sinceMs || a.accountId.localeCompare(b.accountId) || a.productionId.localeCompare(b.productionId));
 for (const entry of entries) {
  if (rt.clock() >= workUntilMs) break;
  await withArtifactScope({ untilMs: workUntilMs }, () => workProduction(rt, entry, workUntilMs, counts));
 }
 const reclaimStaging = rt.reclaimStaging;
 if (!reclaimStaging) rt.log("studio review orphan collection unavailable");
 else if (rt.clock() < untilMs) {
  try {
   const result = await withArtifactScope({ untilMs }, () => reclaimStaging(untilMs));
   if ((result.state !== "available" && result.state !== "unavailable") ||
    !Number.isSafeInteger(result.deleted) || result.deleted < 0 || (result.state === "unavailable" && result.deleted !== 0)) throw new StateConflict("invalid staging reclaim count");
   if (result.state === "unavailable") rt.log("studio review orphan collection unavailable");
   else {
    counts.orphansRemoved += result.deleted;
    if (!result.complete) rt.log("studio review staging reclaim incomplete");
   }
  } catch { rt.log("studio review orphan collection unavailable"); }
 }
 else rt.log("studio review staging reclaim deferred");
 const refresh = await withArtifactScope({ untilMs }, () => refreshStudioReleases(rt, { untilMs }));
 rt.log(`studio work sweep: ${counts.productions} productions, ${counts.steps} steps, ${counts.settled} settled${refresh.state === "unavailable" ? ", release refresh unavailable" : `, ${refresh.refreshed} refreshed`}`);
 return { ...counts, refresh };
}

/** A nudge does not run release refresh; a bound refresh remains partial, not complete. */
export async function nudgeStudioWork(rt: StudioWorkRuntime, address: StudioAddress, options: { readonly budgetMs: number }): Promise<StudioWorkSweep> {
 const untilMs = deadline(rt, options.budgetMs);
 const counts: WorkCounts = { productions: 0, steps: 0, settled: 0, released: 0, orphansRemoved: 0 };
 await withArtifactScope({ untilMs }, () => workProduction(rt, address, untilMs, counts));
 return { ...counts, refresh: { state: rt.refreshChecks && rt.accountsPage ? "partial" : "unavailable", refreshed: 0, failed: 0 } };
}
