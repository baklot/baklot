import { randomUUID } from "node:crypto";
import { deliveryWorkHeadSchema, deliveryWorkId, validateDeliveryWork, type DeliveryWork, type DeliveryWorkHead, type StudioExportState } from "../../../../../core/src/studio/delivery-work.ts";
import type { CreativeStation } from "../../../../../core/src/studio/common.ts";
import { hostedProductionPath, StateConflict, type Production, type StateDatabase, type StateTransaction } from "../../production-state.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import type { StudioPerson, StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import { prepareStudioActJournal } from "../act-journal-store.ts";
import { studioRecordingsThrough } from "../audio/recording-gate.ts";
import { isStudioState } from "../kind.ts";
import { isImportedState } from "../imported-kind.ts";
import { assertStudioWorkActive, readStudioWorkFence, StudioWorkStopped } from "../resume-hold.ts";
import { recordStudioReads, studioReadFenceHolds, type StudioReadRecorder } from "../read-fence.ts";
import { studioMastersStart, runStudioMastersWork } from "./masters.ts";
import { studioPackageStart, runStudioPackageWork } from "./package.ts";
import { studioExportStart, runStudioExportWork } from "./export.ts";
import type { StudioStoredBytes } from "./stored-bytes.ts";
import { StudioDeliveryFailure } from "./failure.ts";
export { StudioDeliveryFailure } from "./failure.ts";

export interface StudioResumeDelivery {
  readonly kind: "masters" | "package";
  readonly inputDigest: string;
  readonly prior: string | null;
}
export type StudioDeliveryAct =
  | { readonly kind: "stage_call"; readonly stageId: CreativeStation; readonly id: string; readonly person?: StudioPerson | null }
  | { readonly kind: "decision"; readonly stageId: CreativeStation; readonly ids: readonly string[]; readonly person?: StudioPerson | null }
  | { readonly kind: "version"; readonly artifactId: string; readonly revision: number; readonly person?: StudioPerson | null }
  | { readonly kind: "request"; readonly person?: StudioPerson | null; readonly exportOf: "archive"; readonly requestId: string }
  | { readonly kind: "again"; readonly person: StudioPerson; readonly stageId: "master-spec" | "package" | "archive" }
  | { readonly kind: "state"; readonly cause: string; readonly person?: StudioPerson | null }
  | { readonly kind: "resume"; readonly holdId: string; readonly person: StudioPerson; readonly entries: readonly StudioResumeDelivery[] };
export class StudioDeliverySuperseded extends Error { constructor() { super("delivery inputs moved"); this.name = "StudioDeliverySuperseded"; } }
export class StudioDeliveryClaimLost extends Error { constructor() { super("delivery claim lost"); this.name = "StudioDeliveryClaimLost"; } }
export interface StudioDeliveryLease {
  readonly epoch: string | null;
  renew(): Promise<void>;
  assertHeld(reader?: Pick<StateTransaction, "get">): Promise<void>;
}
export interface StudioDeliveryWorkView {
  readonly state: "not_started" | "queued" | "running" | "stale" | "finished" | "failed";
  readonly line: string;
  readonly again: boolean;
  readonly workId: string | null;
}
export type StudioMasterWorkView = StudioDeliveryWorkView;
const LEASE_MS = 15 * 60 * 1000;
const RESTART_MS = 60 * 1000;
const DISPATCH_MS = 60 * 1000;
export function studioDeliveryFencedDatabase(db: StateDatabase, lease: StudioDeliveryLease): StateDatabase {
  // The fence only forwards: it answers for recording as the store under it does (a store nobody opened, a deployed one, stays closed).
  return studioRecordingsThrough({
    get: db.get.bind(db),
    listActions: db.listActions.bind(db),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(async (tx) => {
      await lease.assertHeld(tx);
      return body(tx);
    }),
  }, db);
}
const headPath = (a: StudioAddress) => `${hostedProductionPath(a.accountId, a.productionId)}/deliveryWork/head`;
const recordPath = (a: StudioAddress, id: string) => `${headPath(a)}/records/${id}`;
type Reader = Pick<StateTransaction, "get">;
async function readHead(db: Reader, address: StudioAddress): Promise<DeliveryWorkHead> {
  const value = await db.get<unknown>(headPath(address));
  if (value === null) return { format: "studio-delivery-work-head-v1", workIds: [], latest: { masters: null, package: null, export: null } };
  const checked = deliveryWorkHeadSchema.safeParse(value);
  if (!checked.success) throw new StateValueIntegrityError("delivery work head is invalid");
  return checked.data;
}
function checked(value: unknown): DeliveryWork {
  const result = validateDeliveryWork(value);
  if (!result.valid) throw new StateValueIntegrityError("delivery work record is invalid");
  return result.value;
}
async function readRecord(db: Reader, address: StudioAddress, id: string): Promise<DeliveryWork | null> {
  if (!/^dw_[0-9a-f]{64}$/.test(id)) throw new Error("invalid delivery work id");
  const value = await db.get<unknown>(recordPath(address, id));
  if (value === null) return null;
  const record = checked(value);
  if (record.workId !== id || record.productionId !== address.productionId) throw new StateValueIntegrityError("delivery work identity differs");
  return record;
}
export async function readLatestStudioDeliveryWork(db: Reader, address: StudioAddress, kind: DeliveryWork["kind"]): Promise<DeliveryWork | null> {
  const id = (await readHead(db, address)).latest[kind];
  return id === null ? null : readRecord(db, address, id);
}
/** Every delivery work record of the production, in the order the head names them (oldest first). A record the head names and the store lacks is skipped. */
export async function listStudioDeliveryWork(db: Reader, address: StudioAddress): Promise<readonly DeliveryWork[]> {
  const records: DeliveryWork[] = [];
  for (const id of (await readHead(db, address)).workIds) {
    const record = await readRecord(db, address, id);
    if (record !== null) records.push(record);
  }
  return records;
}
/** A queued record holds a bounded dispatch claim (who may launch it: `claimId`, and until when) from the commit that queues it until its launch is acknowledged, refused or thrown. */
function dispatchHeld(work: DeliveryWork, now: number): boolean {
  return work.state === "queued" && work.lease !== null && Date.parse(work.lease.until) > now;
}
function dispatchClaim(now: number): NonNullable<DeliveryWork["lease"]> {
  return { owner: "studio-delivery", claimId: randomUUID(), until: new Date(now + DISPATCH_MS).toISOString() };
}
/** True while a named record is queued, unacknowledged, and its dispatch claim has not lapsed: some dispatcher may still be about to launch it. */
export async function studioDeliveryLaunchInFlight(db: Reader, address: StudioAddress, entries: readonly { readonly kind: "masters" | "package"; readonly inputDigest: string }[], now: number): Promise<boolean> {
  for (const entry of entries) {
    const work = await readLatestStudioDeliveryWork(db, address, entry.kind);
    if (work !== null && work.inputDigest === entry.inputDigest && work.state === "queued" && work.launchAccepted !== true && dispatchHeld(work, now)) return true;
  }
  return false;
}
/** Queued work needs a launch when none was acknowledged and no unexpired claim is in flight, or when an acknowledged launch never claimed it. */
export function studioDeliveryLaunchNeeded(work: DeliveryWork, now: number): boolean {
  return (work.launchAccepted !== true && !dispatchHeld(work, now)) || now - Date.parse(work.updatedAt) > RESTART_MS;
}
/** The view and the queue transaction use the same definition of retryable work. */
export function studioDeliveryWorkRetryable(work: DeliveryWork | null, now: number, epoch: string | null, candidateDigest?: string | null): boolean {
  if (work === null || work.state === "finished") return false;
  if (work.state === "failed") return true;
  if (work.state === "superseded") return candidateDigest === undefined || candidateDigest === work.inputDigest;
  if ((work.epoch ?? null) !== epoch) return true;
  return work.state === "queued"
    ? studioDeliveryLaunchNeeded(work, now)
    : work.lease === null || Date.parse(work.lease.until) <= now;
}
function failureLine(failure: NonNullable<DeliveryWork["failure"]>): string {
  switch (failure.code) {
    case "program_missing": return "The finished program is not made yet.";
    case "spec_missing": return `No master format is set for ${failure.deliverableId ?? "this deliverable"}.`;
    case "worker_unavailable": return "The studio's media tool did not answer.";
    case "source_unreadable": return "The finished program could not be read.";
    case "too_long": return "It is longer than the studio can master yet.";
    case "aspect_differs": return "Its shape differs from the deliverable's. Change the deliverable instead.";
    case "store_failed": return "The studio could not store a file.";
    case "gate_unavailable": return "The studio could not run the package check.";
    default: return failure.detail;
  }
}
export type { StudioExportState } from "../../../../../core/src/studio/delivery-work.ts";
/** Where the latest audit export stands. The Archive page words it and its view digest keys it, so a page that was read before the state moved meets view_changed. */
export async function readStudioExportState(db: Reader, address: StudioAddress, now: number): Promise<{ readonly state: StudioExportState; readonly work: DeliveryWork | null }> {
  const work = await readLatestStudioDeliveryWork(db, address, "export");
  if (work === null) return { state: "none", work };
  if (work.state === "failed") return { state: "failed", work };
  if (work.state === "finished") return { state: "finished", work };
  const epoch = work.state === "superseded" ? null : (await readStudioWorkFence(db, address)).epoch;
  return { state: studioDeliveryWorkRetryable(work, now, epoch) ? "stale" : "running", work };
}
export async function readStudioDeliveryWorkView(db: Reader, address: StudioAddress, kind: "masters" | "package", options: { readonly now: number; readonly timeZone: string }): Promise<StudioDeliveryWorkView> {
  const work = await readLatestStudioDeliveryWork(db, address, kind);
  const subject = kind === "masters" ? "master" : "handoff";
  if (!work) return {
    state: "not_started", again: false, workId: null,
    line: kind === "masters" ? "The master is made once Color, Mix and Titles & captions are accepted after picture lock, and this stage is accepted." : "The handoff has not been made yet.",
  };
  if (work.state === "failed") return {
    state: "failed", again: true, workId: work.workId,
    line: kind === "masters"
      ? `The master could not be made. ${work.failure ? failureLine(work.failure) : "The studio's media tool did not answer."}`
      : `The handoff could not be made: ${work.failure ? failureLine(work.failure) : "The studio's media tool did not answer."}`,
  };
  if (work.state === "finished") {
    const date = new Date(work.finishedAt ?? work.updatedAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: options.timeZone });
    const bytes = work.outputs?.kind === "masters" ? work.outputs.masters.reduce((sum, item) => sum + item.master.bytes, 0) : 0;
    return { state: "finished", again: false, workId: work.workId, line: kind === "masters" ? `The master was made on ${date}: ${bytes.toLocaleString("en-US")} bytes.` : `The handoff was made on ${date}.` };
  }
  const epoch = work.state === "superseded" ? null : (await readStudioWorkFence(db, address)).epoch;
  if (studioDeliveryWorkRetryable(work, options.now, epoch)) return { state: "stale", again: true, workId: work.workId, line: `The studio could not start making the ${subject}. Make again starts it.` };
  if (work.state === "superseded") throw new StateValueIntegrityError("superseded delivery work was not retryable");
  return { state: work.state, again: false, workId: work.workId, line: `The ${subject} is being made.` };
}
export async function readStudioMasterWork(db: Reader, address: StudioAddress, timeZone: string, now = Date.now()): Promise<StudioMasterWorkView> {
  return readStudioDeliveryWorkView(db, address, "masters", { now, timeZone });
}
function actId(act: StudioDeliveryAct): string {
  switch (act.kind) {
    case "stage_call": return act.id;
    case "decision": return act.ids.join(",") || act.stageId;
    case "version": return `${act.artifactId}/${act.revision}`;
    case "request": return act.requestId;
    case "again": return act.stageId;
    case "state": return act.cause;
    case "resume": return act.holdId;
  }
}
/**
 * The runtime Make again's selectors run on. Only point reads through the recording database are fenced; the clock and release are given. A read the fence
 * cannot pin throws instead of being left outside it, as the Release admission does (read-fence.ts): the media port, any other runtime port, and an
 * action-collection query. The real selectors bind `db.listActions` into the databases they build but never call it during selection, so `listActions` is
 * a stub whose `bind` succeeds and whose invocation refuses.
 */
export function fencedSelectionRuntime(rt: StudioRuntime, recorder: StudioReadRecorder): StudioRuntime {
  const unpinned = (what: string): never => { throw new Error(`delivery selection cannot fence ${what}`); };
  const db = new Proxy(recorder.db, {
    get(target, property, receiver) {
      if (property === "get" || property === "transaction") return Reflect.get(target, property, receiver);
      if (property === "listActions") return () => unpinned("an action query");
      return unpinned(`a read of the database through ${String(property)}`);
    },
  });
  return new Proxy(rt, {
    get(target, property, receiver) {
      if (property === "db") return db;
      if (property === "clock" || property === "release") return Reflect.get(target, property, receiver);
      return unpinned(`the runtime's ${String(property)}`);
    },
  });
}
export async function advanceStudioDeliveryWork(rt: StudioRuntime, address: StudioAddress, act: StudioDeliveryAct, options: { readonly expectedEpoch?: string | null; readonly expectedWorkId?: string; readonly starts?: { readonly masters: typeof studioMastersStart; readonly package: typeof studioPackageStart; readonly export?: typeof studioExportStart } } = {}): Promise<readonly string[]> {
  const production = await rt.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (!production || isImportedState(production.state) || !isStudioState(production.state)) return [];
  const epoch = (await assertStudioWorkActive(rt.db, address, options.expectedEpoch)).epoch;
  if (act.kind === "resume" && epoch !== act.holdId) await assertStudioWorkActive(rt.db, address, act.holdId);
  const kinds = ["masters", "package", "export"] as const;
  // Make again records what selection reads, to carry that source fence into its queue transaction.
  const selection = options.expectedWorkId === undefined ? null : recordStudioReads(rt.db, address);
  const selecting: StudioRuntime = selection === null ? rt : fencedSelectionRuntime(rt, selection);
  const candidates = await Promise.all(kinds.map((kind) => {
    if (act.kind === "resume" && !act.entries.some((entry) => entry.kind === kind)) return null;
    if (act.kind === "again" && act.stageId !== (kind === "masters" ? "master-spec" : kind === "package" ? "package" : "archive")) return null;
    if (kind === "export") return (options.starts?.export ?? studioExportStart)(selecting, address, act);
    return (options.starts?.[kind] ?? (kind === "masters" ? studioMastersStart : studioPackageStart))(selecting, address);
  }));
  const queued: string[] = [];
  for (const [index, kind] of kinds.entries()) {
    const candidate = candidates[index];
    if (!candidate || (act.kind === "resume" && !act.entries.some((entry) => entry.kind === kind && entry.inputDigest === candidate.inputDigest))) continue;
    const now = (rt.clock ?? Date.now)();
    const stamp = new Date(now).toISOString();
    const result = await rt.db.transaction(async (tx) => {
      await assertStudioWorkActive(tx, address, epoch);
      const head = await readHead(tx, address);
      const previous = head.latest[kind] ? await readRecord(tx, address, head.latest[kind]!) : null;
      if (options.expectedWorkId !== undefined) {
        if (previous?.workId !== options.expectedWorkId || previous.inputDigest !== candidate.inputDigest || !studioDeliveryWorkRetryable(previous, now, epoch, candidate.inputDigest)) throw new StateConflict("view_changed");
        // The inputs were read before this transaction (selection reads large values, which cannot be loaded inside one). Every mutable document that
        // selection read is checked again here: a master specification (or any input) accepted since selection is a changed view, not an obsolete attempt.
        if (!await studioReadFenceHolds(tx, selection!.fence(), { phase: "database" })) throw new StateConflict("view_changed");
      }
      const same = previous?.inputDigest === candidate.inputDigest;
      if (kind === "export" && act.kind === "request" && !same && (previous?.state === "queued" || previous?.state === "running")) throw new StateConflict("export_running");
      if (same && previous.state === "finished" && (kind === "masters" || kind === "export")) return { id: previous.workId, start: false, queued: false, answer: false, claim: null };
      if (same && previous.state === "failed" && act.kind !== "again") return { id: previous.workId, start: false, queued: false, answer: false, claim: null };
      if (same && (previous.epoch ?? null) === epoch && (previous.state === "queued" || previous.state === "running")) {
        const restart = previous.state === "queued" ? studioDeliveryLaunchNeeded(previous, now) : !previous.lease || Date.parse(previous.lease.until) <= now;
        // A restart of running work whose worker lease expired also takes a dispatch claim, and the record goes back to queued: the stale worker then loses its claim
        // (it can neither write nor settle), and the next job claims the work only through the queue.
        const claim = restart ? dispatchClaim(now) : null;
        if (restart) {
          const { launchAccepted: _launchAccepted, ...pending } = previous;
          tx.set(recordPath(address, previous.workId), checked({ ...pending, state: "queued", runner: null, lease: claim, updatedAt: stamp }));
        }
        return { id: previous.workId, start: restart, queued: false, answer: act.kind === "again", claim: claim?.claimId ?? null };
      }
      if (same && act.kind === "resume" && (previous.epoch ?? null) === act.holdId) return { id: previous.workId, start: false, queued: false, answer: false, claim: null };
      const attempt = same ? previous.attempt + 1 : 1;
      const id = deliveryWorkId(address.productionId, kind, candidate.inputDigest, attempt, epoch);
      const existing = await readRecord(tx, address, id);
      if (existing) return { id, start: false, queued: false, answer: act.kind === "again", claim: null };
      const claim = dispatchClaim(now);
      const value = checked({ schemaVersion: 1, format: "studio-delivery-work-v1", workId: id, productionId: address.productionId, kind,
        startedBy: { kind: act.kind === "state" ? "version" : act.kind, id: actId(act), at: stamp, person: act.person ?? null }, attempt,
        inputDigest: candidate.inputDigest, epoch, state: "queued", lease: claim, runner: null, outputs: null, failure: null, queuedAt: stamp, updatedAt: stamp, finishedAt: null });
      if (same && (previous.epoch ?? null) !== epoch && (previous.state === "queued" || previous.state === "running")) {
        tx.set(recordPath(address, previous.workId), checked({ ...previous, state: "superseded" }));
      }
      tx.create(recordPath(address, id), value);
      tx.set(headPath(address), deliveryWorkHeadSchema.parse({ ...head, workIds: [...head.workIds, id], latest: { ...head.latest, [kind]: id } }));
      return { id, start: true, queued: true, answer: false, claim: claim.claimId };
    });
    if (result.queued || result.start || result.answer) queued.push(result.id);
    if (result.start) {
      // The queue commit holds the dispatch claim; the acknowledgment (or the refusal) releases it. A launch that throws releases it too, so the next act can launch.
      const settle = async (launchAccepted: boolean | null): Promise<void> => {
        await rt.db.transaction(async (tx) => {
          await assertStudioWorkActive(tx, address, epoch);
          const current = await readRecord(tx, address, result.id);
          if (current?.state === "queued" && current.updatedAt === stamp && current.lease?.claimId === result.claim) {
            tx.set(recordPath(address, result.id), checked({ ...current, lease: null, ...(launchAccepted === null ? {} : { launchAccepted }) }));
          }
        });
      };
      let launchAccepted: boolean;
      try {
        launchAccepted = rt.delivery ? await rt.delivery.jobs.start({ ...address, workId: result.id }) : false;
      } catch (error) {
        await settle(null);
        throw error;
      }
      await settle(launchAccepted);
    }
  }
  return queued;
}
export async function runStudioDeliveryWork(rt: StudioRuntime, address: StudioAddress, workId: string, options: { readonly runner: string; readonly bytes?: StudioStoredBytes | null; readonly execute?: { readonly masters: typeof runStudioMastersWork; readonly package: typeof runStudioPackageWork; readonly export?: typeof runStudioExportWork } }): Promise<DeliveryWork> {
  const now = () => (rt.clock ?? Date.now)();
  const claimId = randomUUID();
  let epoch: string | null = null;
  const initial = await rt.db.transaction(async (tx) => {
    const record = await readRecord(tx, address, workId);
    if (!record) throw new Error("delivery work not found");
    if (record.state !== "queued" && (record.state !== "running" || (record.lease && Date.parse(record.lease.until) > now()))) return { record, claimed: false };
    epoch = record.epoch ?? null;
    try {
      await assertStudioWorkActive(tx, address, epoch);
    } catch (error) {
      if (!(error instanceof StudioWorkStopped) || error.fence.state !== "active") throw error;
      const superseded = checked({ ...record, state: "superseded" });
      tx.set(recordPath(address, workId), superseded);
      return { record: superseded, claimed: false };
    }
    const stamp = now();
    const running = checked({ ...record, state: "running", runner: options.runner, lease: { owner: "studio-delivery", claimId, until: new Date(stamp + LEASE_MS).toISOString() }, updatedAt: new Date(stamp).toISOString() });
    tx.set(recordPath(address, workId), running);
    return { record: running, claimed: true };
  });
  if (!initial.claimed) return initial.record;
  const assertHeld = async (reader: Reader = rt.db): Promise<void> => {
    await assertStudioWorkActive(reader, address, epoch);
    const current = await readRecord(reader, address, workId);
    if (!current || current.state !== "running" || current.lease?.claimId !== claimId || Date.parse(current.lease.until) <= now()) throw new StudioDeliveryClaimLost();
  };
  const lease: StudioDeliveryLease = {
    epoch,
    assertHeld,
    renew: async () => { await rt.db.transaction(async (tx) => { await assertHeld(tx); const current = (await readRecord(tx, address, workId))!; const stamp = now(); tx.set(recordPath(address, workId), checked({ ...current, lease: { ...current.lease!, until: new Date(stamp + LEASE_MS).toISOString() }, updatedAt: new Date(stamp).toISOString() })); }); },
  };
  let state: "finished" | "failed" | "superseded" = "finished";
  let outputs: DeliveryWork["outputs"] = null;
  let failure: DeliveryWork["failure"] = null;
  let renewalError: unknown = null;
  const timer = setInterval(() => { lease.renew().catch((error: unknown) => { renewalError = error; }); }, LEASE_MS / 3);
  try {
    outputs = initial.record.kind === "masters" ? await (options.execute?.masters ?? runStudioMastersWork)(rt, address, initial.record, lease) : initial.record.kind === "package" ? await (options.execute?.package ?? runStudioPackageWork)(rt, address, initial.record, lease) : await (options.execute?.export ?? runStudioExportWork)(rt, address, initial.record, lease, options.bytes ?? null);
    if (renewalError !== null) throw renewalError;
  } catch (error) {
    if (error instanceof StudioDeliveryClaimLost || error instanceof StudioWorkStopped) throw error;
    if (error instanceof StudioDeliverySuperseded) state = "superseded";
    else if (error instanceof StudioDeliveryFailure) { state = "failed"; failure = { code: error.code, detail: error.detail.slice(0, 500) || error.code, deliverableId: error.deliverableId }; }
    else throw error;
  } finally {
    clearInterval(timer);
  }
  return rt.db.transaction(async (tx) => {
    await assertHeld(tx);
    const record = (await readRecord(tx, address, workId))!;
    const nowMs = now();
    const stamp = new Date(nowMs).toISOString();
    const settled = checked({ ...record, state, outputs, failure, lease: null, finishedAt: stamp, updatedAt: stamp });
    const journal = state === "superseded" ? null : await prepareStudioActJournal(tx, address, nowMs, epoch, { authorizedEpoch: record.epoch ?? null });
    journal?.append({ kind: "work_finished", workId });
    tx.set(recordPath(address, workId), settled);
    journal?.write();
    return settled;
  });
}
