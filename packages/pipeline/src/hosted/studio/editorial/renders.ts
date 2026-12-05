import { createHash } from "node:crypto";
import {
  studioEditorialRenderId, validateStudioEditorialRender, validateStudioEditorialRenderIndex,
  type StudioEditorialRender, type StudioEditorialRenderIndex,
} from "../../../../../core/src/studio/editorial-render.ts";
import { validateStudioProgramPlan, type StudioProgramOutcome, type StudioProgramPlan } from "../../../../../core/src/studio/program-render.ts";
import type { StudioPointer } from "../../../../../core/src/studio/revision.ts";
import type { ProgramInputSource, ProgramWorkerOutput, ProgramWorkerResult, StudioProgramWorker } from "../../../../../bridge/src/program-client.ts";
import { hostedProductionPath, StateConflict, type StateDatabase, type StateTransaction } from "../../production-state.ts";
import { withArtifactScope } from "../../../../../core/src/gcs-store.ts";
import { bufferedTransaction, canonicalStateJson, StateValueIntegrityError } from "../../state-values.ts";
import { readStudioArtifact, writeStudioArtifact } from "../artifact-store.ts";
import { assertStudioConsentFence, prepareStudioConsentFence, StudioConsentHeld, studioConsentGatedDatabase, withStudioConsentClearance, writeStudioDecision, type StudioConsentFence } from "../audio/consent-fence.ts";
import { studioArtifactPointerPath, studioDigest, type StudioEditorialRuntime, type StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import type { StudioMediaStore, StudioStoredMedia } from "../media-ports.ts";
import { assertStudioWorkActive, StudioWorkStopped } from "../resume-hold.ts";
import { prepareStudioOpenWork } from "../open-work-index.ts";
import { putMediaFacts, type StudioProbedMedia, type StudioSilenceReport } from "./facts.ts";
import { editorialRenderPath, readEditorialRender as readRecord } from "./render-read.ts";

export { editorialRenderPath, readEditorialRender } from "./render-read.ts";

/** A claimed record runs under this lease, and every step renews it. */
const LEASE_MS = 10 * 60 * 1000;
/** A queued record this old is started again by the next request for it. */
export const RESTART_AFTER_MS = 60 * 1000;
/** The claim after the last allowed attempt fails worker_unavailable without running. */
const MAX_ATTEMPTS = 3;
/** Input bytes are verified and forwarded in chunks of this size, so memory does not grow with the input. */
const CHUNK_BYTES = 8 * 1024 * 1024;
const WORKER = { service: "studio-assembly", vcpu: 8, memoryGib: 16 } as const;
/** The kinds whose probe and silence measurements are written as media facts. */
const FACT_KINDS: Readonly<Record<string, true>> = { probe: true, pauses: true };
const REVISION_SUMMARY = { "cut-proxy": "Cut proxy", "program-mix": "Program mix", "finished-cut": "Finished cut" } as const;
/** A Firestore document holds one megabyte, and an outcome shares it with the rest of the record. */
const RECORD_OUTCOME_BYTES = 256 * 1024;

type ArtifactRef = StudioEditorialRender["inputs"][number];
type PlanInput = StudioProgramPlan["inputs"][number];
type FailureCode = NonNullable<StudioEditorialRender["failure"]>["code"];
type Subject = StudioEditorialRender["subject"];
type Claim = { readonly runner: string; readonly attempt: number };

export type StudioEditorialRenderState = StudioEditorialRender["state"];
/** What a run did with its record. `retry` means the record is queued again for a later attempt. */
export type StudioEditorialRenderDisposition = "finished" | "failed" | "settled" | "busy" | "held" | "lost" | "retry" | "missing";
export interface StudioEditorialRenderRun {
  readonly disposition: StudioEditorialRenderDisposition;
  readonly record: StudioEditorialRender | null;
  /** Set on `retry`: what the failed attempt raised, for the job's log. */
  readonly detail?: string;
}

export interface StudioEditorialRenderInput {
  readonly kind: StudioEditorialRender["kind"];
  readonly subject: Subject;
  readonly plan: StudioProgramPlan;
  readonly inputs: readonly ArtifactRef[];
  readonly writes: StudioEditorialRender["writes"];
  readonly timeline: StudioEditorialRender["timeline"];
}

/** Requesting a render stores the plan and starts a job, so it needs the store and the jobs port. */
export type StudioEditorialRequestRuntime = Pick<StudioRuntime, "db" | "clock"> & {
  readonly media: { readonly store: StudioMediaStore };
  readonly editorial: StudioEditorialRuntime;
};

/** Running a render needs the store for its inputs and outputs, and the worker. The clock is optional. */
export interface StudioEditorialRenderRuntime {
  readonly db: StateDatabase;
  readonly clock?: () => number;
  readonly media: { readonly store: StudioMediaStore };
  readonly editorial: { readonly worker: StudioProgramWorker | null };
}

/** A refusal of the request itself. Nothing was written. */
export class StudioEditorialRenderRefused extends Error {
  constructor(readonly code: "invalid_plan" | "invalid_subject" | "invalid_writes", message: string) {
    super(message);
    this.name = "StudioEditorialRenderRefused";
  }
}

/** The outcome when it fits in its record, else null. A record that cannot be written would fail and retry without end. */
function recordable(outcome: StudioProgramOutcome | null): StudioProgramOutcome | null {
  if (outcome === null) return null;
  return Buffer.byteLength(JSON.stringify(outcome), "utf8") <= RECORD_OUTCOME_BYTES ? outcome : null;
}

/** A render that cannot finish, with the failure code its record carries. */
class EditorialFailure extends Error {
  constructor(readonly code: FailureCode, detail: string) {
    super(detail);
    this.name = "EditorialFailure";
  }
}

function failedRun(record: StudioEditorialRender | null): StudioEditorialRenderRun {
  const failure = record?.failure;
  const detail = failure ? `${failure.code}: ${failure.detail || "The worker gave no further detail."}` : "render_failed: No failure record was available.";
  return { disposition: "failed", record, detail };
}

/** A sound-only render reads a recording that has no consent on record, or whose consent was withdrawn: it waits, and the attempt does not count. */
class EditorialConsentHeld extends StateConflict {
  constructor(reason: string) {
    super(`recording consent is ${reason}`);
    this.name = "EditorialConsentHeld";
  }
}

/** Maps a held transaction to the render's own hold, so callers that already hold on EditorialConsentHeld keep working. */
function editorialConsentHeld(error: unknown): never {
  if (error instanceof StudioConsentHeld) throw new EditorialConsentHeld(error.reason);
  throw error;
}

/**
 * A render that fails after a recording's consent was withdrawn failed because of it: the worker cannot read the recording any
 * more, or the store refused it. That is a hold, never a retry and never a terminal failure of the render.
 */
async function heldForConsent(rt: StudioEditorialRenderRuntime, address: StudioAddress, record: StudioEditorialRender, plan: StudioProgramPlan | null, now: () => number, error: unknown): Promise<unknown> {
  if (plan === null || error instanceof EditorialConsentHeld || error instanceof EditorialClaimLost || error instanceof StudioWorkStopped) return error;
  try {
    await rt.db.transaction(await consentGuard(rt, address, record, plan, now));
  } catch (held) {
    if (held instanceof EditorialConsentHeld) return held;
  }
  return error;
}

/** The claim this execution holds is no longer the record's claim. Nothing more is written. */
class EditorialClaimLost extends Error {
  constructor() {
    super("the render claim was lost");
    this.name = "EditorialClaimLost";
  }
}

/** An input revision moved after the render began, so the revision it would write is stale. */
class EditorialInputsMoved extends Error {
  constructor(artifactId: string) {
    super(`render input ${artifactId} moved`);
    this.name = "EditorialInputsMoved";
  }
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Runs inside the transaction that publishes: refuses it while a recording the render reads has no consent on record. */
type ConsentGuard = (reader: Pick<StateTransaction, "get">) => Promise<void>;

/** The fence of the takes and transcripts a render reads, captured for the transaction that publishes or settles it. */
async function renderFence(rt: StudioEditorialRenderRuntime, address: StudioAddress, record: StudioEditorialRender, plan: StudioProgramPlan | null): Promise<StudioConsentFence> {
  // A render lists the takes it reads beside its documents. A candidate render names documents that are not revisions yet, so only the takes are walked: the
  // documents' own lineage is the same takes.
  const scope = { refs: record.inputs.filter((input) => input.artifactId.startsWith("recording/") || input.artifactId.startsWith("transcript/")), digests: plan?.inputs.map((input) => input.digest) ?? [] };
  return prepareStudioConsentFence(rt, address, scope);
}

/** Captures the render's source fence for the transaction that publishes it: the guard refuses while a recording it reads has no consent. */
async function consentGuard(rt: StudioEditorialRenderRuntime, address: StudioAddress, record: StudioEditorialRender, plan: StudioProgramPlan | null, now: () => number): Promise<ConsentGuard> {
  const fence = await renderFence(rt, address, record, plan);
  return async (reader) => {
    try { await assertStudioConsentFence(reader, address, iso(now()), fence); }
    catch (error) {
      if (error instanceof StudioConsentHeld) throw new EditorialConsentHeld(error.reason);
      throw error;
    }
  };
}


/** The index at `<production>/editorialRenderIndex/current`: the render of each subject, and the renders still open. */
export function editorialRenderIndexPath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/editorialRenderIndex/current`;
}

function subjectKey(subject: Subject): string {
  return `${subject.stageId}/${subject.version ?? subject.candidateId}`;
}

function withRender(index: StudioEditorialRenderIndex, renderId: string, key: string, open: boolean, setSubject = true): StudioEditorialRenderIndex {
  const ids = open ? (index.open.includes(renderId) ? index.open : [...index.open, renderId]) : index.open.filter((id) => id !== renderId);
  return { ...index, bySubject: setSubject ? { ...index.bySubject, [key]: renderId } : index.bySubject, open: ids };
}

function checkedRecord(value: StudioEditorialRender): StudioEditorialRender {
  const checked = validateStudioEditorialRender(value);
  if (!checked.valid) throw new StateValueIntegrityError("editorial render record is invalid");
  return checked.value;
}

function checkedIndex(value: StudioEditorialRenderIndex): StudioEditorialRenderIndex {
  const checked = validateStudioEditorialRenderIndex(value);
  if (!checked.valid) throw new StateValueIntegrityError("editorial render index is invalid");
  return checked.value;
}


async function readIndex(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<StudioEditorialRenderIndex> {
  const raw = await reader.get<unknown>(editorialRenderIndexPath(address));
  if (raw === null) return { format: "studio-editorial-render-index-v1", schemaVersion: 1, bySubject: {}, open: [] };
  const checked = validateStudioEditorialRenderIndex(raw);
  if (!checked.valid) throw new StateValueIntegrityError("editorial render index is invalid");
  return checked.value;
}

/** The record as the reader's transaction sees it. A claimed render is one whose attempt and runner still match. */
async function readClaimed(reader: Pick<StateTransaction, "get">, address: StudioAddress, renderId: string, claim: Claim): Promise<StudioEditorialRender> {
  const record = await readRecord(reader, address, renderId);
  if (record === null || record.state !== "running" || record.attempt !== claim.attempt || record.lease?.runner !== claim.runner) {
    throw new EditorialClaimLost();
  }
  return record;
}

/** A claimed record that may still work: the production holds the epoch the render was requested under. */
async function readAuthorizedClaim(tx: StateTransaction, address: StudioAddress, renderId: string, claim: Claim): Promise<StudioEditorialRender> {
  const record = await readClaimed(tx, address, renderId, claim);
  await assertStudioWorkActive(tx, address, record.workEpoch);
  return record;
}

/**
 * Requests a subject-bound render. The record and index are written in one transaction, with its plan stored by digest.
 * A settled output can be reused by another subject with the same plan. A queued record older than a minute is started again.
 * The work epoch fences every request. A caller that began under an epoch passes it, so a pause and resume cannot move
 * work into the new epoch. Without one, the request adopts the epoch in force.
 */
export async function requestEditorialRender(
  rt: StudioEditorialRequestRuntime,
  address: StudioAddress,
  input: StudioEditorialRenderInput,
  options: { readonly expectedEpoch?: string | null; readonly retryFailed?: boolean } = {},
): Promise<{ readonly renderId: string; readonly state: StudioEditorialRenderState; readonly started: boolean }> {
  const checked = validateStudioProgramPlan(input.plan);
  if (!checked.valid) throw new StudioEditorialRenderRefused("invalid_plan", "the render plan is not valid");
  const plan = checked.value;
  if (plan.kind !== input.kind) throw new StudioEditorialRenderRefused("invalid_plan", "the plan is of another kind");
  const { subject, writes } = input;
  if ((subject.version === null) === (subject.candidateId === null)) {
    throw new StudioEditorialRenderRefused("invalid_subject", "a subject names exactly one version or one candidate");
  }
  if (subject.candidateId !== null && writes !== null) throw new StudioEditorialRenderRefused("invalid_writes", "a candidate render writes no revision");

  const planDigest = studioDigest(plan);
  const renderId = studioEditorialRenderId(input.kind, planDigest, subject);
  const key = subjectKey(subject);
  const now = (rt.clock ?? Date.now)();
  const stamp = iso(now);
  const path = editorialRenderPath(address, renderId);
  // A held or archived production starts no render: its plan is not stored, and no record or job is made.
  const epoch = (await assertStudioWorkActive(rt.db, address, options.expectedEpoch)).epoch;
  if (await rt.db.get<unknown>(path) === null) {
    const owner = { accountId: address.accountId, productionId: address.productionId, unitId: "cut", operation: renderId };
    const stored = await withArtifactScope({ untilMs: Date.now() + LEASE_MS }, () =>
      rt.media.store.put(owner, new TextEncoder().encode(canonicalStateJson(plan)), "application/json",
        async (tx) => { await assertStudioWorkActive(tx, address, epoch); }, undefined, epoch));
    if (stored.digest !== planDigest) throw new StateValueIntegrityError("stored plan digest differs from the plan");
  }

  const result = await rt.db.transaction(async (tx) => {
    const fence = await assertStudioWorkActive(tx, address, epoch);
    const existing = await readRecord(tx, address, renderId);
    const index = await readIndex(tx, address);
    const markOpen = await prepareStudioOpenWork(tx, address, now);
    const indexPath = editorialRenderIndexPath(address);
    if (existing === null) {
      tx.create(path, checkedRecord({
        format: "studio-editorial-render-v1", schemaVersion: 1, identityVersion: 2, renderId, productionId: address.productionId,
        kind: input.kind, profile: plan.profile, planDigest, subject, inputs: [...input.inputs], writes,
        state: "queued", attempt: 0, lease: null, outcome: null, timeline: input.timeline, failure: null,
        worker: WORKER, workEpoch: fence.epoch, createdAt: stamp, updatedAt: stamp,
      }));
      tx.set(indexPath, checkedIndex(withRender(index, renderId, key, true)));
      markOpen();
      return { state: "queued" as const, start: true };
    }
    const sameInputs = canonicalStateJson([existing.subject, existing.inputs, existing.writes, existing.timeline])
      === canonicalStateJson([subject, input.inputs, writes, input.timeline]);
    // A record requested under another epoch cannot be claimed: any run for it is stopped, so a request under this epoch takes it over.
    const current = existing.workEpoch === fence.epoch;
    const retarget = (value: StudioEditorialRender, open: boolean, start: boolean) => {
      const next = checkedIndex(withRender(index, renderId, key, open));
      if (canonicalStateJson(next) !== canonicalStateJson(index)) tx.set(indexPath, next);
      // A record the caller will start keeps the production in the sweep's discovery until the render ends, so a refused launch is found again.
      if (start) markOpen();
      return { state: value.state, start };
    };
    switch (existing.state) {
      case "failed": {
        if (options.retryFailed !== true) return retarget(existing, false, false);
        const retry = checkedRecord({
          ...existing, state: "queued", attempt: 0, lease: null, outcome: null, failure: null,
          subject, inputs: [...input.inputs], writes, timeline: input.timeline, workEpoch: fence.epoch, updatedAt: stamp
        });
        tx.set(path, retry);
        return retarget(retry, true, true);
      }
      case "running": {
        // A claim whose lease has run out belongs to a task that died. A request starts the record again, and that run takes the claim over under the epoch now in force.
        const expired = existing.lease === null || existing.lease.untilMs <= now;
        if (expired && !current) tx.set(path, checkedRecord({ ...existing, workEpoch: fence.epoch, updatedAt: stamp }));
        return retarget(existing, true, expired);
      }
      case "queued": {
        if (!sameInputs) {
          tx.set(path, checkedRecord({ ...existing, subject, inputs: [...input.inputs], writes, timeline: input.timeline, workEpoch: fence.epoch, updatedAt: stamp }));
          return retarget(existing, true, !current);
        }
        const stale = !current || now - Date.parse(existing.updatedAt) > RESTART_AFTER_MS;
        if (stale) tx.set(path, checkedRecord({ ...existing, workEpoch: fence.epoch, updatedAt: stamp }));
        return retarget(existing, true, stale);
      }
      case "finished": {
        // A caller that names its epoch never publishes another epoch's finished render: it is run again under this one.
        if (sameInputs && (options.expectedEpoch === undefined || current)) return retarget(existing, false, false);
        // The plan is the same, but the revision it writes must follow the current inputs, so the render runs again.
        const requeued = checkedRecord({
          ...existing, subject, state: "queued", attempt: 0, lease: null,
          outcome: current && existing.outcome?.status === "ok" ? existing.outcome : null, failure: null,
          inputs: [...input.inputs], writes, timeline: input.timeline, workEpoch: fence.epoch, updatedAt: stamp,
        });
        tx.set(path, requeued);
        return retarget(requeued, true, true);
      }
    }
  });
  const started = result.start
    ? await rt.editorial.jobs.start({ accountId: address.accountId, productionId: address.productionId, renderId })
    : false;
  return { renderId, state: result.state, started };
}

/** Whether the production has a render still queued or running under this work epoch. Such a render keeps the production in the sweep's discovery. Reads only. */
export async function studioOpenEditorialRenders(reader: Pick<StateTransaction, "get">, address: StudioAddress, epoch: string | null): Promise<boolean> {
  const index = await readIndex(reader, address);
  const records = await Promise.all(index.open.map((renderId) => readRecord(reader, address, renderId)));
  return records.some((record) => record !== null && record.workEpoch === epoch && (record.state === "queued" || record.state === "running"));
}

/**
 * A queued record that has waited longer than RESTART_AFTER_MS, or a running record whose lease has ended and that has not been touched for as long, is due a new job.
 * A running record with a live lease belongs to its job and is never due. The age test on a running record is what spaces refused starts: the sweep touches the
 * record when it claims the start, so a refused start waits out the next interval, as a queued one does.
 */
function dueForRelaunch(record: StudioEditorialRender, now: number): boolean {
  if (now - Date.parse(record.updatedAt) <= RESTART_AFTER_MS) return false;
  if (record.state === "queued") return true;
  return record.state === "running" && (record.lease === null || record.lease.untilMs <= now);
}

/**
 * Starts again, from the sweep, the renders of this production whose job launch was refused or whose job died: at most `limit` of them, the ones the index lists as
 * open under the fence epoch `expectedEpoch`. Each is claimed in its own transaction, which asserts the work is active under that epoch, re-reads the record, requires
 * the same state and `updatedAt`, and sets `updatedAt` to now; the start runs after the transaction. A start that answers false is counted as refused, and the record
 * keeps its new `updatedAt`, so the next try waits another RESTART_AFTER_MS. A record of another epoch is left for the next request under the current one.
 */
export async function relaunchStaleEditorialRenders(
  rt: StudioEditorialRequestRuntime,
  address: StudioAddress,
  options: { readonly expectedEpoch: string | null; readonly untilMs: number; readonly limit: number },
): Promise<{ readonly relaunched: number; readonly refused: number }> {
  const clock = rt.clock ?? Date.now;
  const index = await readIndex(rt.db, address);
  const records = await Promise.all(index.open.map((renderId) => readRecord(rt.db, address, renderId)));
  const due = records.filter((record): record is StudioEditorialRender => record !== null && record.workEpoch === options.expectedEpoch && dueForRelaunch(record, clock()));
  let relaunched = 0;
  let refused = 0;
  for (const record of due) {
    if (relaunched + refused >= options.limit || clock() >= options.untilMs) break;
    try {
      const stamp = iso(clock());
      const claimed = await rt.db.transaction(async (tx) => {
        await assertStudioWorkActive(tx, address, options.expectedEpoch);
        const current = await readRecord(tx, address, record.renderId);
        if (current === null || current.state !== record.state || current.updatedAt !== record.updatedAt) return false;
        tx.set(editorialRenderPath(address, record.renderId), checkedRecord({ ...current, updatedAt: stamp }));
        return true;
      });
      if (!claimed) continue;
      if (await rt.editorial.jobs.start({ accountId: address.accountId, productionId: address.productionId, renderId: record.renderId })) relaunched++;
      else refused++;
    } catch (error) {
      if (error instanceof StudioWorkStopped) break;
      throw error;
    }
  }
  return { relaunched, refused };
}

/** The render the index shows for a subject: a stage's current version, or one of its candidates. */
export async function editorialRenderFor(
  db: Pick<StateDatabase, "get">,
  address: StudioAddress,
  stageId: string,
  versionOrCandidate: number | string,
): Promise<StudioEditorialRender | null> {
  const index = await readIndex(db, address);
  const renderId = index.bySubject[`${stageId}/${versionOrCandidate}`];
  return renderId === undefined ? null : readRecord(db, address, renderId);
}

type ClaimResult =
  | { readonly kind: "claimed"; readonly record: StudioEditorialRender; readonly claim: Claim }
  | { readonly kind: "failed" | "settled" | "busy" | "missing" | "held"; readonly record: StudioEditorialRender | null };

/** Claims a queued record, or a running record whose lease has expired. The fourth claim fails the record instead. */
async function claimRender(rt: StudioEditorialRenderRuntime, address: StudioAddress, renderId: string, runner: string, now: number): Promise<ClaimResult> {
  return rt.db.transaction(async (tx): Promise<ClaimResult> => {
    const record = await readRecord(tx, address, renderId);
    if (record === null) return { kind: "missing", record: null };
    if (record.state === "finished") return { kind: "settled", record };
    if (record.state === "failed") return { kind: "failed", record };
    if (record.state === "running" && record.lease !== null && record.lease.untilMs > now) return { kind: "busy", record };
    // A held or archived production claims nothing, and neither does one resumed under another epoch than the record was
    // requested under. The record waits in the queue, untouched, until a request under the epoch now in force restarts it.
    try {
      await assertStudioWorkActive(tx, address, record.workEpoch);
    } catch (error) {
      if (error instanceof StudioWorkStopped) return { kind: "held", record };
      throw error;
    }
    const attempt = record.attempt + 1;
    if (attempt > MAX_ATTEMPTS) {
      const index = await readIndex(tx, address);
      const failed = checkedRecord({
        ...record, state: "failed", lease: null,
        failure: { code: "worker_unavailable", detail: `no attempt ran after ${MAX_ATTEMPTS} attempts` },
        updatedAt: iso(now),
      });
      tx.set(editorialRenderPath(address, renderId), failed);
      tx.set(editorialRenderIndexPath(address), checkedIndex(withRender(index, renderId, subjectKey(record.subject), false, false)));
      return { kind: "failed", record: failed };
    }
    const running = checkedRecord({ ...record, state: "running", attempt, lease: { runner, untilMs: now + LEASE_MS }, updatedAt: iso(now) });
    tx.set(editorialRenderPath(address, renderId), running);
    return { kind: "claimed", record: running, claim: { runner, attempt } };
  });
}

async function renewClaim(rt: StudioEditorialRenderRuntime, address: StudioAddress, renderId: string, claim: Claim, now: () => number): Promise<void> {
  const stamp = now();
  await rt.db.transaction(async (tx) => {
    const record = await readAuthorizedClaim(tx, address, renderId, claim);
    tx.set(editorialRenderPath(address, renderId), checkedRecord({
      ...record, lease: { runner: claim.runner, untilMs: stamp + LEASE_MS }, updatedAt: iso(stamp),
    }));
  });
}

/**
 * Runs the worker under the claim's lease. A timer renews the lease while the render runs, so a render longer than one
 * lease is not claimed a second time. A renewal after the claim is lost is refused and ignored: the render's result is
 * then discarded when it settles.
 */
async function renderUnderLease(
  rt: StudioEditorialRenderRuntime,
  address: StudioAddress,
  renderId: string,
  claim: Claim,
  now: () => number,
  render: () => Promise<ProgramWorkerResult>,
): Promise<ProgramWorkerResult> {
  const timer = setInterval(() => {
    renewClaim(rt, address, renderId, claim, now).catch((error: unknown) => {
      // A lost claim, or a production that was stopped, is the run's own finding at its next step, which releases or abandons the claim.
      if (!(error instanceof EditorialClaimLost) && !(error instanceof StudioWorkStopped)) console.error("Editorial render lease renewal failed", error);
    });
  }, LEASE_MS / 3);
  try {
    return await render();
  } finally {
    clearInterval(timer);
  }
}

/** Puts the claim back on the queue. A refunded claim did not run, so its attempt is given back to the record. */
async function releaseClaim(rt: StudioEditorialRenderRuntime, address: StudioAddress, renderId: string, claim: Claim, now: () => number, refund = false): Promise<StudioEditorialRender> {
  const stamp = iso(now());
  return rt.db.transaction(async (tx) => {
    const record = await readClaimed(tx, address, renderId, claim);
    const queued = checkedRecord({ ...record, state: "queued", attempt: refund ? claim.attempt - 1 : record.attempt, lease: null, updatedAt: stamp });
    tx.set(editorialRenderPath(address, renderId), queued);
    return queued;
  });
}

interface Settlement {
  readonly state: "finished" | "failed";
  readonly outcome: StudioProgramOutcome | null;
  readonly failure: StudioEditorialRender["failure"];
  /** The fence the settling transaction runs under its clearance: a finished render whose recordings lost their consent is held, not recorded as finished. */
  readonly fence: StudioConsentFence;
  /** The probes and silences of a probe or pause render, written in the same transaction. */
  readonly facts?: { readonly probes: readonly StudioProbedMedia[]; readonly silences: StudioSilenceReport; readonly tool: StudioProgramOutcome["tool"] };
}

/** Writes the terminal record and closes the index entry in one transaction, if this execution still holds the claim. */
async function settleClaim(rt: StudioEditorialRenderRuntime, address: StudioAddress, renderId: string, claim: Claim, now: () => number, settlement: Settlement): Promise<StudioEditorialRender> {
  const stamp = iso(now());
  return rt.db.transaction((rawTx) => withStudioConsentClearance(rawTx, address, stamp, settlement.fence, async (clearance, tx) => {
    const staged = bufferedTransaction(tx);
    const record = await readAuthorizedClaim(staged.tx, address, renderId, claim);
    const index = await readIndex(staged.tx, address);
    if (settlement.facts !== undefined) {
      await putMediaFacts(staged.tx, address, settlement.facts.probes, settlement.facts.silences, renderId, { probedAt: stamp, tool: settlement.facts.tool });
    }
    const settled = checkedRecord({
      ...record, state: settlement.state, lease: null, outcome: settlement.outcome, failure: settlement.failure, updatedAt: stamp,
    });
    staged.tx.set(editorialRenderPath(address, renderId), settled);
    const closed = withRender(index, renderId, subjectKey(record.subject), false, false);
    const next = settlement.state === "finished" && settlement.outcome?.status === "ok" && settlement.outcome.outputs.length > 0
      ? { ...closed, byPlan: { ...closed.byPlan, [record.planDigest]: renderId } } : closed;
    staged.tx.set(editorialRenderIndexPath(address), checkedIndex(next));
    writeStudioDecision(tx, address, clearance, staged.flush);
    return settled;
  })).catch(editorialConsentHeld);
}

/** The plan the record names, read from the store and checked against its digest and its record's kind. */
async function readPlan(store: StudioMediaStore, address: StudioAddress, record: StudioEditorialRender): Promise<StudioProgramPlan> {
  const stored = await store.stat(address, record.planDigest);
  if (stored === null) throw new EditorialFailure("source_missing", "the render plan is not in the store");
  const bytes = await store.readRange(address, record.planDigest, { start: 0, end: stored.bytes - 1 });
  if (bytes === null || bytes.byteLength !== stored.bytes) throw new EditorialFailure("source_missing", "the render plan could not be read");
  if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== record.planDigest) {
    throw new EditorialFailure("invalid_plan", "the stored plan does not match its digest");
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new EditorialFailure("invalid_plan", "the stored plan is not JSON");
  }
  const checked = validateStudioProgramPlan(value);
  if (!checked.valid || checked.value.kind !== record.kind) throw new EditorialFailure("invalid_plan", "the stored plan is not this render's plan");
  return checked.value;
}

async function readChunk(store: StudioMediaStore, address: StudioAddress, input: PlanInput, start: number): Promise<Uint8Array> {
  const end = Math.min(input.bytes, start + CHUNK_BYTES) - 1;
  const bytes = await store.readRange(address, input.digest, { start, end });
  if (bytes === null || bytes.byteLength !== end - start + 1) throw new EditorialFailure("source_missing", "an input could not be read from the store");
  return bytes;
}

/**
 * One plan input, verified against the plan and its digest before the worker sees it. The worker receives a stream
 * that reads the store again in chunks, so no input is held in memory.
 */
async function sourceOf(store: StudioMediaStore, address: StudioAddress, input: PlanInput): Promise<ProgramInputSource> {
  if (input.bytes < 1) throw new EditorialFailure("input_mismatch", "an input is empty");
  const stored = await store.stat(address, input.digest);
  if (stored === null) throw new EditorialFailure("source_missing", "an input is not in the store");
  if (stored.bytes !== input.bytes || stored.mediaType !== input.mediaType) {
    throw new EditorialFailure("input_mismatch", "an input's size or media type differs from the plan");
  }
  const hash = createHash("sha256");
  for (let start = 0; start < input.bytes; start += CHUNK_BYTES) hash.update(await readChunk(store, address, input, start));
  if (`sha256:${hash.digest("hex")}` !== input.digest) throw new EditorialFailure("input_mismatch", "an input's bytes do not match its digest");
  return {
    digest: input.digest,
    mediaType: input.mediaType,
    bytes: input.bytes,
    open: async () => {
      let offset = 0;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (offset >= input.bytes) {
            controller.close();
            return;
          }
          const chunk = await readChunk(store, address, input, offset);
          offset += chunk.byteLength;
          controller.enqueue(chunk);
        },
      });
    },
  };
}

/** Stores one worker output from its verified path under the render's owner, and reads it back. */
async function storeOutput(rt: StudioEditorialRenderRuntime, address: StudioAddress, renderId: string, claim: Claim, output: ProgramWorkerOutput, consent: ConsentGuard): Promise<StudioStoredMedia> {
  const owner = { accountId: address.accountId, productionId: address.productionId, unitId: "cut", operation: renderId };
  const stored = await rt.media.store.artifactStore(owner, async (tx) => { await readAuthorizedClaim(tx, address, renderId, claim); await consent(tx); }).put(output.path, output.mediaType);
  if (stored.digest !== output.digest || stored.bytes !== output.bytes) throw new EditorialFailure("render_failed", "an output changed after it was verified");
  const media = await rt.media.store.stat(address, stored.digest);
  if (media === null) throw new Error("a stored render output is not readable from this production");
  return media;
}

/**
 * Writes the revision the render names, only if the render's inputs and the artifact's base are still current. Returns
 * false when they moved, so the record finishes without a revision. A lost claim throws and writes nothing.
 */
async function writeRevision(
  rt: StudioEditorialRenderRuntime,
  address: StudioAddress,
  record: StudioEditorialRender,
  claim: Claim,
  program: StudioStoredMedia,
  fence: StudioConsentFence,
): Promise<boolean> {
  const writes = record.writes;
  if (writes === null) return false;
  const { accountId, productionId } = address;
  const artifactId = writes.artifactId;
  const current = await readStudioArtifact(rt.db, { accountId, productionId, artifactId });
  const refs: readonly ArtifactRef[] = [...record.inputs, ...writes.inputs];
  try {
    await writeStudioArtifact(studioConsentGatedDatabase(rt.db, address, fence, () => iso((rt.clock ?? Date.now)())), {
      accountId, productionId, artifactId, type: artifactId, baseRevision: current?.pointer.revision ?? null,
      content: null, digest: program.digest, author: { kind: "system", component: "studio.editorial" }, origin: "transform",
      summary: REVISION_SUMMARY[artifactId], inputs: writes.inputs, inputDigest: writes.inputDigest,
      lineage: writes.inputs.length > 0 ? { from: "sources", refs: writes.inputs } : { from: "no_recording_content" },
    }, {
      ...(rt.clock === undefined ? {} : { clock: rt.clock }),
      // The write is refused unless the production still holds the epoch this render was requested under.
      expectedEpoch: record.workEpoch,
      guard: async (tx) => {
        await readClaimed(tx, address, record.renderId, claim);
        for (const ref of refs) {
          const pointer = await tx.get<StudioPointer>(studioArtifactPointerPath(accountId, productionId, ref.artifactId));
          if (pointer === null || pointer.revision !== ref.revision || pointer.digest !== ref.digest) throw new EditorialInputsMoved(ref.artifactId);
        }
      },
    });
    return true;
  } catch (error) {
    if (error instanceof StudioConsentHeld) throw new EditorialConsentHeld(error.reason);
    if (error instanceof EditorialClaimLost || error instanceof EditorialConsentHeld) throw error;
    const after = await readStudioArtifact(rt.db, { accountId, productionId, artifactId });
    const moved = (current?.pointer.revision ?? null) !== (after?.pointer.revision ?? null) || (current?.pointer.digest ?? null) !== (after?.pointer.digest ?? null);
    if (error instanceof EditorialInputsMoved || moved) return false;
    throw error;
  }
}

function mediaTypeOf(plan: StudioProgramPlan, digest: string): string {
  const input = plan.inputs.find((item) => item.digest === digest);
  if (input === undefined) throw new EditorialFailure("render_failed", "a probe names an input the plan does not carry");
  return input.mediaType;
}

/** The worker returned. Settles the record as finished or failed, storing outputs and the revision first. */
async function conclude(
  rt: StudioEditorialRenderRuntime,
  address: StudioAddress,
  record: StudioEditorialRender,
  claim: Claim,
  plan: StudioProgramPlan,
  work: ProgramWorkerResult,
  now: () => number,
): Promise<StudioEditorialRenderRun> {
  const outcome = work.outcome;
  if (outcome.status !== "ok") {
    // A worker that cannot read a recording any more reports an ordinary failed outcome, not an exception: a withdrawal holds the job here too,
    // and the attempt is given back, rather than closing the render as a failure it did not have.
    const failed = await settleClaim(rt, address, record.renderId, claim, now, {
      state: "failed", outcome: recordable(outcome), failure: { code: outcome.reason ?? "render_failed", detail: outcome.detail.slice(0, 500) },
      fence: await renderFence(rt, address, record, plan),
    });
    return failedRun(failed);
  }
  // An outcome too large for its record is refused before any output or revision is written, so nothing is left half-finished.
  if (recordable(outcome) === null) throw new EditorialFailure("render_failed", "the render outcome is larger than its record allows");
  const stored = new Map<string, StudioStoredMedia>();
  for (const output of work.outputs) stored.set(output.name, await storeOutput(rt, address, record.renderId, claim, output, await consentGuard(rt, address, record, plan, now)));
  if (record.writes !== null) {
    const program = stored.get("program");
    if (program === undefined) throw new EditorialFailure("render_failed", "the render produced no program output");
    await writeRevision(rt, address, record, claim, program, await renderFence(rt, address, record, plan));
  }
  const facts = FACT_KINDS[record.kind] === true
    ? { probes: outcome.probes.map((probe) => ({ ...probe, mediaType: mediaTypeOf(plan, probe.digest) })), silences: outcome.silences, tool: outcome.tool }
    : undefined;
  const finished = await settleClaim(rt, address, record.renderId, claim, now, {
    state: "finished", outcome, failure: null, fence: await renderFence(rt, address, record, plan), ...(facts === undefined ? {} : { facts }),
  });
  return { disposition: "finished", record: finished };
}

/**
 * The production was paused or archived while the render ran, or resumed under another epoch than the render was
 * requested under. The attempt does not count: the claim goes back to the queue, and the first request after a Resume
 * starts the render again under the epoch then in force.
 */
async function holdClaim(
  rt: StudioEditorialRenderRuntime,
  address: StudioAddress,
  record: StudioEditorialRender,
  claim: Claim,
  now: () => number,
  stopped: StudioWorkStopped | EditorialConsentHeld,
): Promise<StudioEditorialRenderRun> {
  const held = await releaseClaim(rt, address, record.renderId, claim, now, true);
  return { disposition: "held", record: held, detail: stopped.message.slice(0, 500) };
}

/** A failed attempt. Terminal failures settle the record; anything else queues it for a later attempt. */
async function recover(
  rt: StudioEditorialRenderRuntime,
  address: StudioAddress,
  record: StudioEditorialRender,
  claim: Claim,
  plan: StudioProgramPlan | null,
  now: () => number,
  error: unknown,
  outcome: StudioProgramOutcome | null,
): Promise<StudioEditorialRenderRun> {
  try {
    if (error instanceof EditorialFailure) {
      try {
        const failed = await settleClaim(rt, address, record.renderId, claim, now, {
          state: "failed", outcome: recordable(outcome), failure: { code: error.code, detail: error.message.slice(0, 500) },
          fence: await renderFence(rt, address, record, plan),
        });
        return failedRun(failed);
      } catch (stopped) {
        if (!(stopped instanceof StudioWorkStopped) && !(stopped instanceof EditorialConsentHeld)) throw stopped;
        return await holdClaim(rt, address, record, claim, now, stopped);
      }
    }
    if (error instanceof StudioWorkStopped || error instanceof EditorialConsentHeld) return await holdClaim(rt, address, record, claim, now, error);
    const queued = await releaseClaim(rt, address, record.renderId, claim, now);
    const detail = error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 500) : "unknown error";
    return { disposition: "retry", record: queued, detail };
  } catch (other) {
    if (other instanceof EditorialClaimLost) return { disposition: "lost", record: null };
    throw other;
  }
}

/**
 * Runs one render: claims its record, verifies and sends the plan and inputs, stores the outputs, writes the revision
 * when its inputs are current, and settles the record. A second execution of a settled record does nothing; a second
 * execution of a running record reports busy. A lost claim writes nothing. Every claim, renewal, revision and settlement
 * holds the work epoch the record was requested under: a production paused, archived or resumed in the meantime stops the
 * run, which writes nothing and puts the claim back on the queue.
 */
/** Follow-on needs the full application runtime; isolated render callers retain the pure worker contract. */
async function continueFinishedRender(rt: StudioEditorialRenderRuntime, address: StudioAddress, record: StudioEditorialRender, alreadySettled = false): Promise<StudioEditorialRenderRun> {
  if ("isProven" in rt && "agentReadiness" in rt && "jobs" in rt.editorial && "jobs" in rt.media && "tool" in rt.media) {
    try {
      // Lazy loading keeps the render worker outside the front-door static import closure.
      const { completeEditorialRender } = await import("./advance.ts");
      await completeEditorialRender(rt as StudioEditorialRenderRuntime & StudioRuntime, address, record);
    } catch (error) {
      if (error instanceof StudioWorkStopped) return { disposition: "held", record };
      return { disposition: "retry", record, detail: error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 500) : "editorial continuation failed" };
    }
  }
  return { disposition: alreadySettled ? "settled" : "finished", record };
}

export async function runStudioEditorialRender(
  rt: StudioEditorialRenderRuntime,
  address: StudioAddress,
  renderId: string,
  options: { readonly runner: string },
): Promise<StudioEditorialRenderRun> {
  const now = (): number => (rt.clock ?? Date.now)();
  const claimed = await claimRender(rt, address, renderId, options.runner, now());
  if (claimed.kind !== "claimed") {
    if (claimed.kind === "failed") return failedRun(claimed.record);
    if (claimed.kind === "settled" && claimed.record?.state === "finished") return continueFinishedRender(rt, address, claimed.record, true);
    return { disposition: claimed.kind, record: claimed.record };
  }
  const { record, claim } = claimed;
  let work: ProgramWorkerResult | null = null;
  let result: StudioEditorialRenderRun;
  let rendering: StudioProgramPlan | null = null;
  try {
    const plan = await readPlan(rt.media.store, address, record);
    rendering = plan;
    await rt.db.transaction(await consentGuard(rt, address, record, plan, now));
    const sources: ProgramInputSource[] = [];
    for (const input of plan.inputs) sources.push(await sourceOf(rt.media.store, address, input));
    // Hashing the inputs reads the store for as long as the recordings are large: the consent is read again before they are sent on.
    await rt.db.transaction(await consentGuard(rt, address, record, plan, now));
    await renewClaim(rt, address, renderId, claim, now);
    const index = await readIndex(rt.db, address);
    const legacyId = `render_${createHash("sha256").update(JSON.stringify([record.kind, record.planDigest])).digest("hex").slice(0, 32)}`;
    const previousId = index.byPlan?.[record.planDigest] ?? legacyId;
    const previous = previousId !== renderId ? await readRecord(rt.db, address, previousId) : null;
    const outcome = record.outcome?.status === "ok" ? record.outcome
      : previous?.state === "finished" && previous.kind === record.kind && previous.planDigest === record.planDigest && previous.outcome?.status === "ok" ? previous.outcome : null;
    let cached = outcome && outcome.outputs.length > 0 && (record.writes === null || outcome.outputs.some((output) => output.name === "program")) ? outcome : null;
    if (cached) {
      for (const output of cached.outputs) {
        const stored = await rt.media.store.stat(address, output.digest);
        if (!stored || stored.digest !== output.digest || stored.bytes !== output.bytes || stored.mediaType !== output.mediaType
          || output.bytes === 0 || await rt.media.store.readRange(address, output.digest, { start: 0, end: 0 }) === null) {
          cached = null;
          break;
        }
      }
    }
    if (cached !== null) {
      if (record.writes !== null) {
        const program = cached.outputs.find((output) => output.name === "program");
        const stored = program === undefined ? null : await rt.media.store.stat(address, program.digest);
        if (!stored) throw new EditorialFailure("source_missing", "the prior render program is missing");
        await writeRevision(rt, address, record, claim, stored, await renderFence(rt, address, record, plan));
      }
      const facts = FACT_KINDS[record.kind] === true
        ? { probes: cached.probes.map((probe) => ({ ...probe, mediaType: mediaTypeOf(plan, probe.digest) })), silences: cached.silences, tool: cached.tool }
        : undefined;
      const finished = await settleClaim(rt, address, renderId, claim, now, { state: "finished", outcome: cached, failure: null, fence: await renderFence(rt, address, record, plan), ...(facts === undefined ? {} : { facts }) });
      result = { disposition: "finished", record: finished };
    } else {
      const worker = rt.editorial.worker;
      if (worker === null) throw new EditorialFailure("worker_unavailable", "this process cannot reach the render worker");
      work = await renderUnderLease(rt, address, renderId, claim, now, () => worker.render(plan, sources));
      await renewClaim(rt, address, renderId, claim, now);
      result = await conclude(rt, address, record, claim, plan, work, now);
    }
  } catch (error) {
    if (error instanceof EditorialClaimLost) return { disposition: "lost", record: null };
    return await recover(rt, address, record, claim, rendering, now, await heldForConsent(rt, address, record, rendering, now, error), work?.outcome ?? null);
  } finally {
    if (work !== null) await work.release().catch((error: unknown) => { console.error("Editorial render output release failed", error); });
  }
  return result.disposition === "finished" && result.record !== null ? continueFinishedRender(rt, address, result.record) : result;
}
