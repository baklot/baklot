import { studioGateControlsDir } from '../../src/hosted/studio/pack/load.ts';
import { studioLiveHeadPath, withStudioLiveFeed } from "../../src/hosted/studio/live-feed.ts";
import { resumedHold } from "./fixtures/hold.ts";
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import { randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { holdArtifactScope } from "../../../core/src/gcs-store.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import { BudgetRepository, reservationPath, type Reservation } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { appendOperationLedgerEntry, readOperationLedger } from "../../src/hosted/operation-ledger.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationPath, operationTransportDigest, OperationRepository, type OperationAuthority, type OperationTransport, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, ProductionRepository, type Action, type Json, type Lease, type Production, type StateDatabase } from "../../src/hosted/production-state.ts";
import { STUDIO_ADMISSION, STUDIO_GATE_ACTION_FORMAT, STUDIO_STATE_FORMAT } from "../../src/hosted/studio/kind.ts";
import { afterStudioAct, type StudioReplayScope } from "../../src/hosted/studio/after-act.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { ensureStudioLibrary, studioLibraryAddress } from "../../src/hosted/studio/library.ts";
import { readStudioRendererWait, studioRendererWaitPath, type StudioRendererWaitEntry } from "../../src/hosted/studio/renderer-wait.ts";
import { clearStudioOpenWork, nudgeStudioWork, readStudioOpenWork, refreshStudioReleases, StudioRefreshDeferred, sweepStudioWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { studioAnimaticWorkPath } from "../../src/hosted/studio/animatic-record.ts";
import { markStudioOpenWork, prepareStudioOpenWorkBatch } from "../../src/hosted/studio/open-work-index.ts";
import type { StudioAddress } from "../../src/hosted/studio/controller-core.ts";
import { studioDigest, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { studioActJournalPath } from "../../src/hosted/studio/act-journal-store.ts";
import { agentExecutorPath, agentWorkIndexPath, agentWorkOpenPath, agentWorkPath, readAgentWorkIndex } from "../../src/hosted/studio/agent-records.ts";
import { requestAgentWorkDispatch } from "../../src/hosted/studio/agent-dispatch.ts";
import { claimAgentRunner } from "../../src/hosted/studio/agent-work.ts";
import { studioArchivedPath } from "../../src/hosted/studio/production-listing.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeActPath, studioResumeHoldPath, StudioWorkStopped, type StudioResumeGate, type StudioResumeHold } from "../../src/hosted/studio/resume-hold.ts";
import { fundBudget } from "./funding.ts";
import { refreshStudioChecks } from "../../src/hosted/studio/loop.ts";
import { buildStudioDeployGeneration, buildStudioReleaseIncarnation, STUDIO_DEPLOY_GENERATION_PATH, STUDIO_RELEASE_INCARNATION_PATH, studioReleaseIncarnationOf, studioRolloutFenceOf } from "../../src/hosted/studio/hold-writer-cutover.ts";
import { buildStudioReleaseDrained, STUDIO_RELEASE_DRAINED_PATH } from "../../src/hosted/studio/hold-writer-cutover.ts";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";

const RELEASE = `sha256:${"a".repeat(64)}`;
const RELEASE_NEXT = `sha256:${"b".repeat(64)}`;
const INITIAL = 1_000_000;
const STUDIO: Json = { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT };
const TRANSPORT: OperationTransport = { endpointId: "fal.queue", url: "https://example.invalid/", method: "POST", bodyDigest: "body" };
const address = (productionId: string, accountId = "account"): StudioAddress => ({ accountId, productionId });

/** A refresh stub that returns nothing leaves nothing owed (the harness answers `{ leftOwed: 0 }` for it); the real port always returns the count. */
type StubRefreshChecks = (...args: Parameters<NonNullable<StudioWorkRuntime["refreshChecks"]>>) => Promise<{ readonly leftOwed: number } | void>;
interface TestRuntimeOverrides extends Omit<Partial<StudioWorkRuntime>, "afterWork" | "refreshChecks"> {
 refreshChecks?: StubRefreshChecks;
 afterWork?(address: StudioAddress, actionId: string, epoch: string | null, scope?: StudioReplayScope): Promise<"delivered" | "stopped" | "held" | void>;
}
interface Harness {
 readonly db: MemoryStateDatabase;
 readonly logs: string[];
 readonly calls: string[];
 readonly clock: () => number;
 setNow(value: number): void;
 runtime(overrides?: TestRuntimeOverrides): StudioWorkRuntime;
}

function harness(): Harness {
 const db = new MemoryStateDatabase();
 const logs: string[] = [];
 const calls: string[] = [];
 let now = INITIAL;
 const clock = () => now;
 return {
  db, logs, calls, clock,
  setNow(value) { now = value; },
  runtime(overrides = {}) {
   const { afterWork, refreshChecks, ...otherOverrides } = overrides;
   return {
    db, clock, maxClockSkewMs: 0, workerId: "sweeper", leaseMs: 300_000, releaseKey: RELEASE,
    async stepMedia(a, id) { calls.push(`media:${a.productionId}:${id}`); return "nothing"; },
    async stepGeneration(a, id) { calls.push(`generation:${a.productionId}:${id}`); return "nothing"; },
    async afterWork(a, actionId, epoch, scope) {
     if (afterWork) return (await afterWork(a, actionId, epoch, scope)) ?? "delivered";
     calls.push(`after:${a.productionId}:${actionId}`);
     return "delivered";
    },
    async reconcileUnknown(a) { calls.push(`oxen:${a.productionId}`); return "held"; },
    async settle(a) { calls.push(`settle:${a.productionId}`); return 0; },
    async accountsPage() { return []; },
    async productions() { return []; },
    async refreshFence() { return true; },
    log(line) { logs.push(line); },
    ...(refreshChecks === undefined ? {} : { refreshChecks: async (...args: Parameters<StubRefreshChecks>) => (await refreshChecks(...args)) ?? { leftOwed: 0 } }),
    ...otherOverrides,
   };
  },
 };
}

async function production(h: Harness, a: StudioAddress): Promise<void> {
 await new ProductionRepository(h.db, a.accountId, { clock: h.clock, maxClockSkewMs: 0 }).create(a.productionId, STUDIO);
}

function action(a: StudioAddress, id: string, kind: string, createdAtMs = INITIAL): Action {
 return { id, productionId: a.productionId, kind, paid: false, payload: null, fingerprint: id, status: "pending", epoch: 0, owner: null, claimId: null, expiresAtMs: null, createdAtMs, updatedAtMs: createdAtMs, result: null };
}

async function enqueue(h: Harness, a: StudioAddress, actions: readonly Action[], sinceMs = INITIAL): Promise<void> {
 await h.db.transaction(async (tx) => {
  await markStudioOpenWork(tx, a, sinceMs);
  for (const item of actions) tx.create(hostedActionPath(a.accountId, item.id), item);
 });
}

async function finishAction(db: StateDatabase, a: StudioAddress, id: string): Promise<void> {
 await db.transaction(async (tx) => {
  const path = hostedActionPath(a.accountId, id);
  const current = await tx.get<Action>(path);
  if (!current) throw new Error("missing fixture action");
  tx.set(path, { ...current, status: "succeeded", owner: null, claimId: null, expiresAtMs: null });
 });
}

interface AdmissionFixture {
 readonly budget: BudgetRepository;
 readonly repository: OperationRepository;
 readonly operation: ProviderOperation;
 readonly lease: Lease;
}

async function admission(h: Harness, a: StudioAddress, id: string, kind: string, dispatch: "reserved" | "unconsumed" | "consumed" | "unknown" = "reserved", provider = "fal"): Promise<AdmissionFixture> {
 const budget = new BudgetRepository(h.db, a.accountId);
 if (!(await h.db.get<Production>(hostedProductionPath(a.accountId, a.productionId)))) await production(h, a);
 if (!(await budget.getProductionBudget(a.productionId))) await budget.createProductionBudget(a.productionId, 10_000);
 const lease: Lease = { actionId: id, productionId: a.productionId, owner: "old-worker", claimId: `claim-${id}`, epoch: 1, expiresAtMs: h.clock() + 100_000 };
 const operationClass = kind === "studio.interpret" ? "change-interpretation" : provider === "oxen" ? "shot-video" : "shot-still";
 const running: Action = { ...action(a, id, kind), payload: { operationClass }, status: "running", owner: lease.owner, claimId: lease.claimId, epoch: lease.epoch, expiresAtMs: lease.expiresAtMs, spendBudgetId: await fundBudget(h.db, a) };
 await h.db.transaction(async (tx) => {
  tx.create(hostedActionPath(a.accountId, id), running);
  tx.create(hostedActionOperationIndexPath(a.accountId, id), emptyActionOperationIndex(a.productionId, id));
 });
 const authority: OperationAuthority = {
  async quote() { return { provider, endpointId: provider === "oxen" ? "oxen.video" : "fal.queue", model: "model", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 100, transportDigest: operationTransportDigest(TRANSPORT) }; },
  async dispatch() { },
  async cost(_tx, _operation, evidenceDigest) { return { basis: "provider_billed", micros: 0, evidenceDigest }; },
 };
 const repository = new OperationRepository(h.db, a.accountId, { clock: h.clock, maxClockSkewMs: 0, authority });
 const result = await repository.beginOperation({ productionId: a.productionId, expectedRevision: 0, lease, logicalStepId: `step-${id}`, inputBindingDigest: "binding" });
 if (dispatch !== "reserved") {
  const permit = await repository.authorizeDispatch({ operationId: result.operation.id, productionId: a.productionId, expectedRevision: 0, lease });
  if (dispatch !== "unconsumed") {
   await repository.consumeDispatch({ permit, productionId: a.productionId, expectedRevision: 0, lease, transport: TRANSPORT });
   if (dispatch === "unknown") await repository.markUnknown(permit);
  }
 }
 await h.db.transaction((tx) => markStudioOpenWork(tx, a, h.clock()));
 return { budget, repository, operation: result.operation, lease };
}

async function setParentTerminal(h: Harness, a: StudioAddress, id: string): Promise<void> {
 await h.db.transaction(async (tx) => {
  const path = hostedActionPath(a.accountId, id);
  const current = await tx.get<Action>(path);
  if (!current) throw new Error("missing fixture action");
  tx.set(path, { ...current, status: "failed", owner: null, claimId: null, expiresAtMs: null });
 });
}

const operation = (h: Harness, a: StudioAddress, id: string) => h.db.get<ProviderOperation>(hostedOperationPath(a.accountId, id));
const reservation = (h: Harness, a: StudioAddress, id: string) => h.db.get<Reservation>(reservationPath(a.accountId, id));

describe("studio work sweep", () => {
 test("open-work index revisions cannot become artifact revision selectors", async () => {
  for (const mode of ["sweep", "nudge"] as const) {
   const h = harness(), a = address(`artifact-${mode}`), digest = `sha256:${"a".repeat(64)}`;
   await production(h, a);
   await h.db.transaction(async (tx) => {
    tx.create(hostedArtifactPath(a.accountId, digest), { digest, mediaType: "image/png", bytes: 1, verifiedAtMs: INITIAL });
    tx.create(hostedArtifactProductionGrantPath(a.accountId, digest, a.productionId), { digest, productionId: a.productionId });
   });
   await writeStudioArtifact(h.db, { lineage: { from: "no_recording_content" }, ...a, artifactId: "shot-still/input/1", type: "shot-still", baseRevision: null, content: null, digest, author: { kind: "system", component: "sweep-test" }, origin: "transform", summary: "sweep input", inputs: [], inputDigest: digest }, { clock: h.clock });
   await enqueue(h, a, [action(a, "edit", "studio.media")]);
   await h.db.transaction((tx) => markStudioOpenWork(tx, a, h.clock()));
   await h.db.transaction((tx) => markStudioOpenWork(tx, a, h.clock()));
   const entry = (await readStudioOpenWork(h.db))[0];
   if (!entry || entry.revision !== 3) throw new Error("the fixture needs open-work revision 3");
   const reads: { target: StudioAddress; revision: number | null }[] = [];
   const rt = h.runtime({
    async stepMedia(target, id) {
     const artifact = await readStudioArtifact(h.db, { ...target, artifactId: "shot-still/input/1" });
     reads.push({ target, revision: artifact?.pointer.revision ?? null });
     await finishAction(h.db, target, id);
     return "held";
    },
   });
   if (mode === "sweep") await sweepStudioWork(rt, { budgetMs: 45_000 });
   else await nudgeStudioWork(rt, entry, { budgetMs: 45_000 });
   expect(reads).toEqual([{ target: a, revision: 1 }]);
   expect(h.calls).toContain(`after:${a.productionId}:edit`);
  }
 });

 test("a held library job completes after-work once, while any unknown liability remains indexed", async () => {
  for (const uncertain of [false, true]) {
   const h = harness(), a = studioLibraryAddress(`library-${uncertain}`);
   await ensureStudioLibrary(h.db, a.accountId);
   await enqueue(h, a, [action(a, "library-job", "studio.media")]);
   const op: ProviderOperation = {
    id: "library-unknown", productionId: a.productionId, parentActionId: "library-job", logicalStepId: "library/unknown",
    inputBindingDigest: "binding", state: "unknown", dispatchNonce: "nonce", providerJobId: null,
    acknowledgementDigest: null, resultDigest: null, costEvidenceDigest: null, actualMicros: null,
    provider: "fal", model: "fal-ai/flux/dev", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 100,
   };
   if (uncertain) await h.db.transaction(async (tx) => {
    const entry = await appendOperationLedgerEntry(tx, a.accountId, a.productionId, { operationId: op.id, actionId: op.parentActionId, operationClass: "shot-still", stationId: null, createdAtMs: h.clock(), scope: { kind: "client", id: "client-one" } });
    tx.create(hostedOperationPath(a.accountId, op.id), op);
    tx.create(reservationPath(a.accountId, op.id), { actionId: op.id, productionId: a.productionId, maximumMicros: 100, status: "reserved", actualMicros: null, settlementEvidence: null });
    entry.commit();
   });
   let after = 0, steps = 0, settlements = 0;
   const runtime = h.runtime({
    async stepMedia(target, id) { steps++; await finishAction(h.db, target, id); return "held"; },
    async afterWork(target, id) {
     await afterStudioAct({ db: h.db, clock: h.clock, leaseMs: 300_000, maxClockSkewMs: 0, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null }, target, { kind: "action_finished", actionId: id });
     after++;
    },
    async settle() { settlements++; return 0; },
   });
   await nudgeStudioWork(runtime, a, { budgetMs: 45_000 });
   expect({ steps, after, settlements }).toEqual({ steps: 1, after: 1, settlements: 1 });
   expect(await h.db.get(`${hostedProductionPath(a.accountId, a.productionId)}/studioWork/afterWork`)).toBeNull();
   expect((await readStudioOpenWork(h.db)).some((entry) => entry.productionId === a.productionId)).toBe(uncertain);
   if (uncertain) {
    expect((await operation(h, a, op.id))?.state).toBe("unknown");
    expect(await reservation(h, a, op.id)).toMatchObject({ status: "reserved", maximumMicros: 100 });
   }
   await nudgeStudioWork(runtime, a, { budgetMs: 45_000 });
   expect({ steps, after }).toEqual({ steps: 1, after: 1 });
  }
 });

 test("oldest indexed production and action first, at most ten steps, and no unqueued work", async () => {
  const h = harness(), first = address("first"), second = address("second"), untouched = address("not-indexed");
  for (const a of [first, second, untouched]) await production(h, a);
  await enqueue(h, second, [action(second, "second-one", "studio.generate")], INITIAL + 20);
  await enqueue(h, first, Array.from({ length: 12 }, (_, n) => action(first, `first-${String(n).padStart(2, "0")}`, "studio.media", INITIAL + n)), INITIAL + 10);
  await h.db.transaction(async (tx) => { tx.create(hostedActionPath(untouched.accountId, "not-enqueued-in-index"), action(untouched, "not-enqueued-in-index", "studio.media")); });
  const rt = h.runtime({
   async stepMedia(a, id) { h.calls.push(`step:${a.productionId}:${id}`); await finishAction(h.db, a, id); return "finished"; },
   async stepGeneration(a, id) { h.calls.push(`step:${a.productionId}:${id}`); await finishAction(h.db, a, id); return "held"; },
  });
  const result = await sweepStudioWork(rt, { budgetMs: 45_000 });
  expect(result.productions).toBe(2);
  expect(result.steps).toBe(11);
  expect(h.calls.filter((s) => s.startsWith("step:first:")).map((s) => s.slice(-2))).toEqual(["00", "01", "02", "03", "04", "05", "06", "07", "08", "09"]);
  expect(h.calls.filter((s) => s.startsWith("step:"))[10]).toBe("step:second:second-one");
  expect(h.calls.filter((s) => s.startsWith("after:"))).toHaveLength(11);
  expect(h.calls.filter((s) => s.startsWith("after:"))).toEqual([
   ...Array.from({ length: 10 }, (_, n) => `after:first:first-${String(n).padStart(2, "0")}`),
   "after:second:second-one",
  ]);
  expect(h.calls.some((s) => s.includes("not-indexed"))).toBe(false);
  expect((await h.db.listActions(hostedAccountKey(first.accountId), first.productionId)).map((a) => a.id)).toEqual(["first-10", "first-11"]);
  expect(result.refresh).toEqual({ state: "unavailable", refreshed: 0, failed: 0 });
  expect(h.logs).toContain("studio review orphan collection unavailable");
 });

 test("the budget stops new work and reserves time for release refresh", async () => {
  const h = harness(), a = address("budget"), b = address("later");
  await production(h, a); await production(h, b);
  await enqueue(h, a, [action(a, "one", "studio.media")]);
  await enqueue(h, b, [action(b, "two", "studio.media")], INITIAL + 1);
  const rt = h.runtime({ async stepMedia(_a, _id, untilMs) { expect(untilMs).toBe(INITIAL + 30_000); h.setNow(INITIAL + 30_000); return "sent"; }, async accountsPage(after) { return after === null ? [a.accountId] : []; }, async productions() { return [a.productionId]; }, async refreshChecks(_db, item) { h.calls.push(`refresh:${item.productionId}`); } });
  const result = await sweepStudioWork(rt, { budgetMs: 45_000 });
  expect(result.productions).toBe(1);
  expect(result.steps).toBe(1);
  expect(result.settled).toBe(0);
  expect(result.refresh).toEqual({ state: "complete", refreshed: 1, failed: 0 });
  expect(h.calls).toContain("refresh:budget");
  expect(h.calls.some((call) => call.includes("later"))).toBe(false);
 });

 const RECLAIMED = { state: "available", deleted: 0, promoted: 0, finished: 0, kept: 0, skipped: 0, complete: false } as const;
 const refreshOf = (h: Harness, overrides: TestRuntimeOverrides = {}) => h.runtime({ async accountsPage(after) { return after === null ? ["account"] : []; }, async productions() { return ["p1"]; }, async refreshChecks(_db, item) { h.calls.push(`refresh:${item.productionId}`); }, ...overrides });

 test("ordinary work and staging reclamation both stop before the refresh window, so a busy sweep still reads a page and refreshes", async () => {
  const h = harness(), a = address("busy");
  await production(h, a);
  await enqueue(h, a, [action(a, "one", "studio.media")]);
  let reclaimUntil = -1;
  const rt = refreshOf(h, {
   async stepMedia() { h.setNow(INITIAL + 10_000); return "sent"; },
   // Reclamation uses every millisecond it is given: it takes the whole of whatever the sweep lets it have.
   async reclaimStaging(untilMs) { reclaimUntil = untilMs; h.setNow(untilMs); return RECLAIMED; },
  });
  const result = await sweepStudioWork(rt, { budgetMs: 45_000 });
  expect(reclaimUntil).toBe(INITIAL + 30_000);
  expect(result.refresh).toEqual({ state: "complete", refreshed: 1, failed: 0 });
  expect(h.calls).toContain("refresh:p1");
  expect(h.logs).toContain(`studio work sweep: 1 productions, 1 steps, 0 settled, 1 refreshed, release ${RELEASE.slice(7)}, scan complete`);
 });

 test("a release whose scan is already complete holds no window back from ordinary work", async () => {
  const h = harness(), a = address("quiet");
  await production(h, a);
  await enqueue(h, a, [action(a, "one", "studio.media")]);
  expect(await refreshStudioReleases(refreshOf(h), { untilMs: INITIAL + 20_000 })).toMatchObject({ state: "complete" });
  let workUntil = -1;
  await sweepStudioWork(refreshOf(h, { async stepMedia(_a, _id, untilMs) { workUntil = untilMs; return "nothing"; } }), { budgetMs: 45_000 });
  expect(workUntil).toBe(INITIAL + 45_000);
 });

 test("the report line names the release and says whether the scan finished, was cut before it read a page, or could not read the accounts", async () => {
  const key = RELEASE.slice(7);
  const cut = harness(), a = address("cut");
  await production(cut, a);
  await enqueue(cut, a, [action(a, "one", "studio.media")]);
  // Ordinary work overruns its window, so fewer than 10 s remain and no account page is admitted.
  await sweepStudioWork(refreshOf(cut, { async stepMedia() { cut.setNow(INITIAL + 36_000); return "sent"; } }), { budgetMs: 45_000 });
  expect(cut.logs).toContain(`studio work sweep: 1 productions, 1 steps, 0 settled, 0 refreshed, release ${key}, scan skipped`);
  const broken = harness();
  await sweepStudioWork(refreshOf(broken, { async accountsPage() { throw new Error("down"); } }), { budgetMs: 45_000 });
  expect(broken.logs).toContain(`studio work sweep: 0 productions, 0 steps, 0 settled, 0 refreshed, release ${key}, scan unavailable`);
  const partial = harness();
  await sweepStudioWork(refreshOf(partial, { async refreshChecks() { throw new StudioRefreshDeferred(); } }), { budgetMs: 45_000 });
  expect(partial.logs).toContain(`studio work sweep: 0 productions, 0 steps, 0 settled, 0 refreshed, release ${key}, scan partial`);
  const none = harness();
  await sweepStudioWork(none.runtime(), { budgetMs: 45_000 });
  expect(none.logs).toContain("studio work sweep: 0 productions, 0 steps, 0 settled, release refresh unavailable");
 });

 test("a deadline reached while listing actions prevents arming and starting a step", async () => {
  const h = harness(), a = address("expired-list");
  await production(h, a);
  await enqueue(h, a, [action(a, "job", "studio.media")]);
  const db: StateDatabase = {
   get: (path) => h.db.get(path),
   transaction: (body) => h.db.transaction(body),
   async listActions(key, id) { const found = await h.db.listActions(key, id); h.setNow(INITIAL + 10_000); return found; },
  };
  let steps = 0;
  const result = await nudgeStudioWork(h.runtime({ db, async stepMedia() { steps++; return "sent"; } }), a, { budgetMs: 10_000 });
  expect(result.steps).toBe(0);
  expect(steps).toBe(0);
  expect(await h.db.get(`${hostedProductionPath(a.accountId, a.productionId)}/studioWork/afterWork`)).toBeNull();
 });

 test("a deadline reached inside reconcile discovery prevents the claim and its port call", async () => {
  const h = harness(), a = address("expired-reconcile");
  const f = await admission(h, a, "request", "other", "unknown", "oxen");
  const operationPath = hostedOperationPath(a.accountId, f.operation.id);
  let reached = false, calls = 0;
  const db: StateDatabase = {
   get: (path) => h.db.get(path), listActions: (key, id) => h.db.listActions(key, id),
   transaction: (body) => h.db.transaction((tx) => body({
    async get<T>(path: string): Promise<T | null> {
     const value = await tx.get<T>(path);
     if (!reached && path === operationPath) { reached = true; h.setNow(INITIAL + 10_000); }
     return value;
    },
    create: tx.create.bind(tx), set: tx.set.bind(tx), delete: tx.delete.bind(tx),
   })),
  };
  const rt = h.runtime({ db, async reconcileUnknown() { calls++; return "held"; } });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(reached).toBe(true);
  expect(calls).toBe(0);
  expect(await h.db.get(`${operationPath}/studioReconcile/current`)).toBeNull();
  expect((await reservation(h, a, f.operation.id))?.status).toBe("reserved");
 });

 test("a production failure is isolated and the other production still settles", async () => {
  const h = harness(), a = address("bad"), b = address("good");
  await production(h, a); await production(h, b);
  await enqueue(h, a, [action(a, "bad-action", "studio.media")], INITIAL);
  await enqueue(h, b, [action(b, "good-action", "studio.media")], INITIAL + 1);
  const rt = h.runtime({ async stepMedia(item, id) { if (item.productionId === "bad") throw new Error("private detail"); await finishAction(h.db, item, id); return "finished"; }, async settle(item) { h.calls.push(`settle:${item.productionId}`); return 1; } });
  const result = await sweepStudioWork(rt, { budgetMs: 45_000 });
  expect(result.productions).toBe(2);
  expect(result.settled).toBe(2);
  expect(h.calls).toContain("settle:good");
  expect(h.logs).toContain("studio work failed: bad");
  expect(h.logs.join(" ")).not.toContain("private detail");
  expect((await readStudioOpenWork(h.db)).map((item) => item.productionId)).toContain("bad");
 });

 test("overlapping sweeps cannot submit the same already-enqueued action twice", async () => {
  const h = harness(), a = address("race");
  await production(h, a);
  await enqueue(h, a, [action(a, "existing", "studio.media")]);
  const entered = Promise.withResolvers<void>(), unblock = Promise.withResolvers<void>();
  let sends = 0;
  const rt = h.runtime({
   async stepMedia(item, id) {
    const repository = new ProductionRepository(h.db, item.accountId, { clock: h.clock, maxClockSkewMs: 0 });
    const film = await repository.getProduction(item.productionId);
    if (!film) throw new Error("missing production");
    const lease = await repository.claim(item.productionId, id, film.revision, "step-worker", randomUUID(), 300_000);
    if (!lease) return "nothing";
    sends++;
    entered.resolve();
    await unblock.promise;
    return "sent";
   }
  });
  const first = sweepStudioWork(rt, { budgetMs: 45_000 });
  await entered.promise;
  await sweepStudioWork(rt, { budgetMs: 45_000 });
  unblock.resolve();
  await first;
  expect(sends).toBe(1);
  expect((await h.db.listActions(hostedAccountKey(a.accountId), a.productionId)).map((item) => item.id)).toEqual(["existing"]);
 });

 test("an indexed production with no action performs cleanup but invents no work", async () => {
  const h = harness(), a = address("empty");
  await production(h, a);
  await h.db.transaction((tx) => markStudioOpenWork(tx, a, INITIAL));
  const rt = h.runtime({
   async reclaimStaging(untilMs) {
    h.calls.push(`staging:${untilMs}`);
    return { state: "available", deleted: 2, promoted: 0, finished: 0, kept: 0, skipped: 0, complete: true };
   }
  });
  const result = await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(result.steps).toBe(0);
  expect(result.orphansRemoved).toBe(0);
  expect(h.calls.some((call) => call.startsWith("staging:") || call.startsWith("media:") || call.startsWith("generation:"))).toBe(false);
  expect(await h.db.listActions(hostedAccountKey(a.accountId), a.productionId)).toEqual([]);
  expect((await sweepStudioWork(rt, { budgetMs: 45_000 })).orphansRemoved).toBe(2);
  expect(h.calls.filter((call) => call === `staging:${INITIAL + 45_000}`)).toHaveLength(1);
 });

 test("work, global reclamation and release refresh each execute in an artifact scope", async () => {
  const h = harness(), a = address("scoped"), seen: string[] = [];
  await production(h, a);
  await enqueue(h, a, [action(a, "job", "studio.media")]);
  const rt = h.runtime({
   async stepMedia() { holdArtifactScope(Promise.resolve()); seen.push("work"); return "nothing"; },
   async reclaimStaging() {
    holdArtifactScope(Promise.resolve()); seen.push("reclaim");
    return { state: "available", deleted: 0, promoted: 0, finished: 0, kept: 0, skipped: 0, complete: true };
   },
   async accountsPage(after) { holdArtifactScope(Promise.resolve()); return after === null ? [a.accountId] : []; },
   async productions() { return [a.productionId]; },
   async refreshChecks() { holdArtifactScope(Promise.resolve()); seen.push("refresh"); },
  });
  await sweepStudioWork(rt, { budgetMs: 45_000 });
  expect(seen).toEqual(["work", "reclaim", "refresh"]);
  seen.length = 0;
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(seen).toEqual(["work"]);
 });

 test("an unavailable staging reclaimer is reported without claiming a deletion", async () => {
  const h = harness();
  const rt = h.runtime({
   async reclaimStaging() {
    return { state: "unavailable", deleted: 0, promoted: 0, finished: 0, kept: 0, skipped: 0, complete: false };
   }
  });
  const result = await sweepStudioWork(rt, { budgetMs: 45_000 });
  expect(result.orphansRemoved).toBe(0);
  expect(h.logs).toContain("studio review orphan collection unavailable");
 });

 test("a nudge processes only its named production, never the release pass", async () => {
  const h = harness(), a = address("one"), b = address("two");
  await production(h, a); await production(h, b);
  await enqueue(h, a, [action(a, "one-action", "studio.generate")]);
  await enqueue(h, b, [action(b, "two-action", "studio.media")]);
  let refreshes = 0;
  const rt = h.runtime({ async refreshChecks() { refreshes++; } });
  const result = await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(result.productions).toBe(1);
  expect(h.calls).toContain("generation:one:one-action");
  expect(h.calls.some((call) => call.includes("two"))).toBe(false);
  expect(refreshes).toBe(0);
  expect(result.refresh).toEqual({ state: "partial", refreshed: 0, failed: 0 });
 });
});

describe("durable completion obligations", () => {
 const pathOf = (a: StudioAddress) => `${hostedProductionPath(a.accountId, a.productionId)}/studioWork/afterWork`;
 type Stored = { obligations: Record<string, { tokenId: string; dueAtMs: number; failures: number }> };

 async function seedObligations(h: Harness, a: StudioAddress, ids: readonly string[]): Promise<Stored> {
  const obligations = Object.fromEntries(ids.map((id) => [id, { tokenId: randomUUID(), dueAtMs: INITIAL, failures: 0 }]));
  const stored = { format: "studio-after-work-v3", obligations };
  await h.db.transaction(async (tx) => { tx.create(pathOf(a), stored); });
  return stored;
 }

 for (const status of ["pending", "running-expired", "running-live"] as const) {
  test(`a cancelled production retires its abandoned ${status} action without a callback`, async () => {
   const h = harness(), a = address(`cancelled-obligation-${status}`);
   await production(h, a);
   const pending = action(a, "job", "studio.media");
   const original: Action = status === "pending" ? pending : {
    ...pending, status: "running", epoch: 3, owner: "worker", claimId: "worker-claim",
    expiresAtMs: status === "running-live" ? INITIAL + 100_000 : INITIAL - 1,
   };
   await enqueue(h, a, [original]);
   await seedObligations(h, a, ["job"]);
   const repository = new ProductionRepository(h.db, a.accountId, { clock: h.clock, maxClockSkewMs: 0 });
   const cancelled = await repository.cancel(a.productionId, 0);
   const delivered: string[] = [];
   await nudgeStudioWork(h.runtime({ async afterWork(_address, id) { delivered.push(id); } }), a, { budgetMs: 10_000 });
   expect(delivered).toEqual([]);
   expect(await h.db.get(pathOf(a))).toBeNull();
   expect(await h.db.get(hostedActionPath(a.accountId, "job"))).toEqual(original);
   expect(await h.db.get(hostedProductionPath(a.accountId, a.productionId))).toEqual(cancelled);
   expect(await readStudioOpenWork(h.db)).toEqual([]);
  });
 }

 test("retiring an abandoned terminal action preserves an unknown operation and its reservation", async () => {
  const h = harness(), a = address("cancelled-unknown-obligation");
  const f = await admission(h, a, "job", "studio.media", "unknown");
  await seedObligations(h, a, ["job"]);
  const repository = new ProductionRepository(h.db, a.accountId, { clock: h.clock, maxClockSkewMs: 0 });
  await repository.cancel(a.productionId, 0);
  const beforeOperation = await operation(h, a, f.operation.id);
  const beforeReservation = await reservation(h, a, f.operation.id);
  const beforeLedger = await readOperationLedger(h.db, a.accountId, a.productionId);
  const beforeBudget = await f.budget.getProductionBudget(a.productionId);
  let callbacks = 0;
  await nudgeStudioWork(h.runtime({ async afterWork() { callbacks++; } }), a, { budgetMs: 10_000 });
  expect(callbacks).toBe(0);
  expect(await h.db.get(pathOf(a))).toBeNull();
  expect(await operation(h, a, f.operation.id)).toEqual(beforeOperation);
  expect(await reservation(h, a, f.operation.id)).toEqual(beforeReservation);
  expect(await readOperationLedger(h.db, a.accountId, a.productionId)).toEqual(beforeLedger);
  expect(await f.budget.getProductionBudget(a.productionId)).toEqual(beforeBudget);
  expect(await clearStudioOpenWork(h.db, a)).toBe(false);
  expect((await readStudioOpenWork(h.db)).map((item) => item.productionId)).toContain(a.productionId);
 });

 test("an action finishing after its outside read keeps the token and delivers on the next pass", async () => {
  const h = harness(), a = address("abandoned-success-race");
  await production(h, a);
  await enqueue(h, a, [action(a, "job", "studio.media")]);
  const original = await seedObligations(h, a, ["job"]);
  await new ProductionRepository(h.db, a.accountId, { clock: h.clock, maxClockSkewMs: 0 }).cancel(a.productionId, 0);
  const path = hostedActionPath(a.accountId, "job");
  const observed = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  // The authority check reads the action first; race the subsequent recovery observation.
  let intercepted = false, actionReads = 0;
  const db: StateDatabase = {
   async get<T>(name: string): Promise<T | null> {
    const value = await h.db.get<T>(name);
    if (!intercepted && name === path && ++actionReads === 2) { intercepted = true; observed.resolve(); await resume.promise; }
    return value;
   },
   listActions: (key, productionId) => h.db.listActions(key, productionId),
   transaction: (body) => h.db.transaction(body),
  };
  const delivered: string[] = [];
  const rt = h.runtime({ db, async afterWork(_address, id) { delivered.push(id); } });
  const first = nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  await observed.promise;
  await finishAction(h.db, a, "job");
  resume.resolve(); await first;
  expect(delivered).toEqual([]);
  expect((await h.db.get<Stored>(pathOf(a)))?.obligations["job"]).toEqual(original.obligations["job"]);
  expect((await readStudioOpenWork(h.db)).map((item) => item.productionId)).toContain(a.productionId);
  await nudgeStudioWork({ ...rt, db: h.db }, a, { budgetMs: 10_000 });
  expect(delivered).toEqual(["job"]);
  expect(await h.db.get(pathOf(a))).toBeNull();
  expect(await readStudioOpenWork(h.db)).toEqual([]);
 });

 test("a stale pending snapshot after a real finish never retires the completion callback", async () => {
  const h = harness(), a = address("abandoned-stale-pending");
  await production(h, a);
  await enqueue(h, a, [action(a, "job", "studio.media")]);
  const original = await seedObligations(h, a, ["job"]);
  await finishAction(h.db, a, "job");
  await new ProductionRepository(h.db, a.accountId, { clock: h.clock, maxClockSkewMs: 0 }).cancel(a.productionId, 0);
  const path = hostedActionPath(a.accountId, "job");
  let intercepted = false, actionReads = 0;
  const db: StateDatabase = {
   async get<T>(name: string): Promise<T | null> {
    const value = await h.db.get<T>(name);
    if (!intercepted && name === path && value !== null && ++actionReads === 2) {
     intercepted = true;
     return { ...(value as unknown as Action), status: "pending" } as unknown as T;
    }
    return value;
   },
   listActions: (key, productionId) => h.db.listActions(key, productionId),
   transaction: (body) => h.db.transaction(body),
  };
  const delivered: string[] = [];
  const rt = h.runtime({ db, async afterWork(_address, id) { delivered.push(id); } });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(intercepted).toBe(true);
  expect(delivered).toEqual([]);
  expect((await h.db.get<Stored>(pathOf(a)))?.obligations["job"]).toEqual(original.obligations["job"]);
  await nudgeStudioWork({ ...rt, db: h.db }, a, { budgetMs: 10_000 });
  expect(delivered).toEqual(["job"]);
  expect(await h.db.get(pathOf(a))).toBeNull();
 });

 test("replacing the obligation token between observation and retirement preserves the replacement", async () => {
  const h = harness(), a = address("abandoned-token-race");
  await production(h, a);
  await enqueue(h, a, [action(a, "job", "studio.media")]);
  await seedObligations(h, a, ["job"]);
  await new ProductionRepository(h.db, a.accountId, { clock: h.clock, maxClockSkewMs: 0 }).cancel(a.productionId, 0);
  const actionPath = hostedActionPath(a.accountId, "job");
  const observed = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let intercepted = false;
  const db: StateDatabase = {
   async get<T>(name: string): Promise<T | null> {
    const value = await h.db.get<T>(name);
    if (!intercepted && name === actionPath) { intercepted = true; observed.resolve(); await resume.promise; }
    return value;
   },
   listActions: (key, productionId) => h.db.listActions(key, productionId),
   transaction: (body) => h.db.transaction(body),
  };
  let callbacks = 0;
  const running = nudgeStudioWork(h.runtime({ db, async afterWork() { callbacks++; } }), a, { budgetMs: 10_000 });
  await observed.promise;
  const replacement = randomUUID();
  await h.db.transaction(async (tx) => {
   const before = await tx.get<Stored>(pathOf(a));
   if (!before) throw new Error("missing obligation");
   tx.set(pathOf(a), { ...before, obligations: { ...before.obligations, job: { ...before.obligations["job"]!, tokenId: replacement } } });
  });
  resume.resolve(); await running;
  expect(callbacks).toBe(0);
  expect((await h.db.get<Stored>(pathOf(a)))?.obligations["job"]?.tokenId).toBe(replacement);
  expect((await readStudioOpenWork(h.db)).map((item) => item.productionId)).toContain(a.productionId);
 });

 test("an active production defers a pending action rather than retiring or delivering it", async () => {
  const h = harness(), a = address("active-obligation");
  await production(h, a);
  await enqueue(h, a, [action(a, "job", "studio.interpret")]);
  const original = await seedObligations(h, a, ["job"]);
  let callbacks = 0;
  await nudgeStudioWork(h.runtime({ async afterWork() { callbacks++; } }), a, { budgetMs: 10_000 });
  expect(callbacks).toBe(0);
  expect((await h.db.get<Stored>(pathOf(a)))?.obligations["job"]).toEqual({
   tokenId: original.obligations["job"]!.tokenId, dueAtMs: INITIAL + 300_000, failures: 0,
  });
  expect((await h.db.get<Production>(hostedProductionPath(a.accountId, a.productionId)))?.status).toBe("active");
 });

 for (const staleField of ["productionId", "revision", "status", "epoch"] as const) {
  test(`retirement refuses a stale ${staleField} observation`, async () => {
   const h = harness(), a = address(`abandoned-stale-${staleField}`);
   await production(h, a);
   await enqueue(h, a, [action(a, "job", "studio.media")]);
   const original = await seedObligations(h, a, ["job"]);
   await new ProductionRepository(h.db, a.accountId, { clock: h.clock, maxClockSkewMs: 0 }).cancel(a.productionId, 0);
   const productionPath = hostedProductionPath(a.accountId, a.productionId);
   const actionPath = hostedActionPath(a.accountId, "job");
   let intercepted = false, actionReads = 0;
   const db: StateDatabase = {
    async get<T>(name: string): Promise<T | null> {
     const value = await h.db.get<T>(name);
     if (!intercepted && value !== null && staleField !== "epoch" && name === productionPath) {
      intercepted = true;
      const film = value as unknown as Production;
      const changed = staleField === "productionId" ? { id: "another-production" } : staleField === "revision" ? { revision: film.revision - 1 } : { status: "completed" };
      return { ...film, ...changed } as unknown as T;
     }
     if (!intercepted && value !== null && staleField === "epoch" && name === actionPath && ++actionReads === 2) {
      intercepted = true;
      const current = value as unknown as Action;
      return { ...current, epoch: current.epoch + 1 } as unknown as T;
     }
     return value;
    },
    listActions: (key, productionId) => h.db.listActions(key, productionId),
    transaction: (body) => h.db.transaction(body),
   };
   let callbacks = 0;
   const rt = h.runtime({ db, async afterWork() { callbacks++; } });
   await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
   expect(intercepted).toBe(true);
   expect(callbacks).toBe(0);
   expect((await h.db.get<Stored>(pathOf(a)))?.obligations["job"]).toEqual(original.obligations["job"]);
   expect((await readStudioOpenWork(h.db)).map((item) => item.productionId)).toContain(a.productionId);
   await nudgeStudioWork({ ...rt, db: h.db }, a, { budgetMs: 10_000 });
   expect(await h.db.get(pathOf(a))).toBeNull();
  });
 }

 test("a completed production delivers the finished action and retires the abandoned sibling", async () => {
  const h = harness(), a = address("completed-two-obligations");
  await production(h, a);
  const done = { ...action(a, "done", "studio.generate"), status: "succeeded" as const };
  const pending = action(a, "pending", "studio.media");
  await enqueue(h, a, [done, pending]);
  await seedObligations(h, a, ["done", "pending"]);
  await h.db.transaction(async (tx) => {
   const path = hostedProductionPath(a.accountId, a.productionId), current = await tx.get<Production>(path);
   if (!current) throw new Error("missing production");
   tx.set(path, { ...current, status: "completed", revision: current.revision + 1 });
  });
  const delivered: string[] = [];
  await nudgeStudioWork(h.runtime({ async afterWork(_address, id) { delivered.push(id); } }), a, { budgetMs: 10_000 });
  expect(delivered).toEqual(["done"]);
  expect(await h.db.get(pathOf(a))).toBeNull();
  expect(await readStudioOpenWork(h.db)).toEqual([]);
  expect(await h.db.get(hostedActionPath(a.accountId, "done"))).toEqual(done);
  expect(await h.db.get(hostedActionPath(a.accountId, "pending"))).toEqual(pending);
 });

 test("a failed callback stays indexed, backs off and is delivered after restart", async () => {
  const h = harness(), a = address("callback-failure");
  await production(h, a);
  await enqueue(h, a, [action(a, "job", "studio.media")]);
  let attempts = 0, fails = true;
  const rt = h.runtime({
   async stepMedia(item, id) { await finishAction(h.db, item, id); return "finished"; },
   async afterWork(_item, id) { expect(id).toBe("job"); attempts++; if (fails) throw new Error("callback failed"); },
  });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  const saved = await h.db.get<Stored>(pathOf(a));
  expect(saved?.obligations["job"]?.failures).toBe(1);
  expect(saved?.obligations["job"]?.dueAtMs).toBe(INITIAL + 60_000);
  expect((await readStudioOpenWork(h.db)).map((item) => item.productionId)).toContain(a.productionId);
  h.setNow(INITIAL + 59_999);
  await nudgeStudioWork({ ...rt }, a, { budgetMs: 10_000 });
  expect(attempts).toBe(1);
  fails = false;
  h.setNow(INITIAL + 60_000);
  await nudgeStudioWork({ ...rt }, a, { budgetMs: 10_000 });
  expect(attempts).toBe(2);
  expect(await h.db.get(pathOf(a))).toBeNull();
  expect(await readStudioOpenWork(h.db)).toEqual([]);
 });

 test("terminal productions remain indexed until a failed completion callback is delivered", async () => {
  const h = harness(), a = address("terminal-callback");
  await production(h, a);
  await enqueue(h, a, [action(a, "job", "studio.media")]);
  let failing = true, calls = 0;
  const rt = h.runtime({
   async stepMedia(item, id) {
    await finishAction(h.db, item, id);
    await h.db.transaction(async (tx) => {
     const path = hostedProductionPath(item.accountId, item.productionId), film = await tx.get<Production>(path);
     if (!film) throw new Error("missing production");
     tx.set(path, { ...film, status: "completed" });
    });
    return "finished";
   },
   async afterWork() { calls++; if (failing) throw new Error("callback failed"); },
  });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(await clearStudioOpenWork(h.db, a)).toBe(false);
  h.setNow(INITIAL + 59_999);
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect((await readStudioOpenWork(h.db)).map((item) => item.productionId)).toContain(a.productionId);
  expect(calls).toBe(1);
  failing = false;
  h.setNow(INITIAL + 60_000);
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(calls).toBe(2);
  expect(await readStudioOpenWork(h.db)).toEqual([]);
 });

 test("a crash after the action commits is recovered from the pre-step obligation", async () => {
  const h = harness(), a = address("callback-crash");
  await production(h, a);
  await enqueue(h, a, [action(a, "job", "studio.generate")]);
  const delivered: string[] = [];
  const rt = h.runtime({
   async stepGeneration(item, id) { await finishAction(h.db, item, id); throw new Error("process stopped"); },
   async afterWork(_item, id) { delivered.push(id); },
  });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(delivered).toEqual([]);
  expect((await h.db.get<Stored>(pathOf(a)))?.obligations["job"]?.dueAtMs).toBe(INITIAL + 300_000);
  h.setNow(INITIAL + 300_000);
  await nudgeStudioWork({ ...rt }, a, { budgetMs: 10_000 });
  expect(delivered).toEqual(["job"]);
  expect(await h.db.get(pathOf(a))).toBeNull();
 });

 test("a losing overlap reuses the obligation and cannot erase the winner's crash recovery", async () => {
  const h = harness(), a = address("obligation-race");
  await production(h, a);
  await enqueue(h, a, [action(a, "job", "studio.media")]);
  const entered = Promise.withResolvers<void>(), unblock = Promise.withResolvers<void>();
  let steps = 0;
  const delivered: string[] = [];
  const rt = h.runtime({
   async stepMedia(item, id) {
    if (++steps !== 1) return "nothing";
    entered.resolve(); await unblock.promise;
    await finishAction(h.db, item, id);
    throw new Error("crash after finish");
   },
   async afterWork(_item, id) { delivered.push(id); },
  });
  const first = nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  await entered.promise;
  const before = await h.db.get<Stored>(pathOf(a));
  await nudgeStudioWork({ ...rt }, a, { budgetMs: 10_000 });
  const after = await h.db.get<Stored>(pathOf(a));
  expect(after?.obligations["job"]).toEqual(before?.obligations["job"]);
  unblock.resolve(); await first;
  expect(delivered).toEqual([]);
  h.setNow(INITIAL + 300_000);
  await nudgeStudioWork({ ...rt }, a, { budgetMs: 10_000 });
  expect(delivered).toEqual(["job"]);
  expect(await h.db.get(pathOf(a))).toBeNull();
 });

 test("an old callback cannot acknowledge a replacement token", async () => {
  const h = harness(), a = address("stale-token");
  await production(h, a);
  await enqueue(h, a, [action(a, "job", "studio.media")]);
  const entered = Promise.withResolvers<void>(), unblock = Promise.withResolvers<void>();
  const rt = h.runtime({
   async stepMedia(item, id) { await finishAction(h.db, item, id); return "finished"; },
   async afterWork() { entered.resolve(); await unblock.promise; },
  });
  const running = nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  await entered.promise;
  const replacement = randomUUID();
  await h.db.transaction(async (tx) => {
   const saved = await tx.get<Stored>(pathOf(a));
   if (!saved) throw new Error("missing obligation");
   tx.set(pathOf(a), { ...saved, obligations: { ...saved.obligations, job: { ...saved.obligations["job"]!, tokenId: replacement } } });
  });
  unblock.resolve(); await running;
  expect((await h.db.get<Stored>(pathOf(a)))?.obligations["job"]?.tokenId).toBe(replacement);
  expect((await readStudioOpenWork(h.db)).map((item) => item.productionId)).toContain(a.productionId);
 });

 test("a 33rd obligation is refused before any step starts", async () => {
  const h = harness(), a = address("obligation-cap");
  await production(h, a);
  const obligations = Object.fromEntries(Array.from({ length: 32 }, (_, n) => [
   `old-${n}`, { tokenId: randomUUID(), dueAtMs: INITIAL + 300_000, failures: 0 },
  ]));
  await h.db.transaction(async (tx) => {
   await markStudioOpenWork(tx, a, INITIAL);
   tx.create(pathOf(a), { format: "studio-after-work-v3", obligations });
   tx.create(hostedActionPath(a.accountId, "new"), action(a, "new", "studio.media"));
  });
  let steps = 0;
  await nudgeStudioWork(h.runtime({ async stepMedia() { steps++; return "sent"; } }), a, { budgetMs: 10_000 });
  expect(steps).toBe(0);
  const saved = await h.db.get<Stored>(pathOf(a));
  expect(Object.keys(saved?.obligations ?? {})).toHaveLength(32);
  expect(saved?.obligations["new"]).toBeUndefined();
 });

 test("a terminal clear racing an arm cannot erase its open-work entry", async () => {
  const h = harness(), a = address("terminal-clear-race");
  await production(h, a);
  await h.db.transaction((tx) => markStudioOpenWork(tx, a, INITIAL));
  const read = Promise.withResolvers<void>(), resumeClear = Promise.withResolvers<void>();
  const reader: StateDatabase = {
   get: (path) => h.db.get(path), transaction: (body) => h.db.transaction(body), async listActions(key, id) {
    const snapshot = await h.db.listActions(key, id); read.resolve(); await resumeClear.promise; return snapshot;
   }
  };
  const clearing = clearStudioOpenWork(reader, a);
  await read.promise;
  await h.db.transaction(async (tx) => { tx.create(hostedActionPath(a.accountId, "job"), action(a, "job", "studio.media")); });
  const stepped = Promise.withResolvers<void>(), resumeStep = Promise.withResolvers<void>();
  const rt = h.runtime({
   async stepMedia(item, id) {
    await finishAction(h.db, item, id);
    await h.db.transaction(async (tx) => {
     const path = hostedProductionPath(item.accountId, item.productionId), film = await tx.get<Production>(path);
     if (!film) throw new Error("missing production");
     tx.set(path, { ...film, status: "completed" });
    });
    stepped.resolve(); await resumeStep.promise;
    return "finished";
   }
  });
  const nudge = nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  await stepped.promise;
  resumeClear.resolve();
  expect(await clearing).toBe(false);
  expect((await readStudioOpenWork(h.db))[0]?.revision).toBe(2);
  expect((await h.db.get<Stored>(pathOf(a)))?.obligations["job"]).toBeDefined();
  resumeStep.resolve(); await nudge;
 });
});

describe("renderer waiting", () => {
 const waiting = (actionId: string): StudioRendererWaitEntry => ({
  logicalStepId: "shot/s1/take/1", unitId: "shot/s1", shotId: "s1", artifact: "take", attempt: 1,
  inputDigest: `sha256:${"a".repeat(64)}`, actionId, heldAtMs: INITIAL, nextAtMs: 0,
 });
 async function seedWait(h: Harness, a: StudioAddress, entry: StudioRendererWaitEntry): Promise<void> {
  await h.db.transaction(async (tx) => {
   await markStudioOpenWork(tx, a, INITIAL);
   tx.create(studioRendererWaitPath(a), { format: "studio-renderer-wait-v1", steps: { [entry.logicalStepId]: entry } });
  });
 }

 test("an unavailable renderer leaves its wait indexed, then a stale wake consumes it", async () => {
  const h = harness(), a = address("renderer-wait"), entry = waiting("old");
  await production(h, a); await seedWait(h, a, entry);
  await nudgeStudioWork(h.runtime(), a, { budgetMs: 10_000 });
  expect(await readStudioRendererWait(h.db, a)).toEqual([entry]);
  expect((await readStudioOpenWork(h.db)).map((item) => item.productionId)).toContain(a.productionId);
  let wakes = 0;
  await nudgeStudioWork(h.runtime({ async resumeRendererWait() { wakes++; return "stale"; } }), a, { budgetMs: 10_000 });
  expect(wakes).toBe(1);
  expect(await readStudioRendererWait(h.db, a)).toEqual([]);
  expect(await readStudioOpenWork(h.db)).toEqual([]);
 });

 test("deferred wakes back off and terminal productions do not retain renderer waits in the work index", async () => {
  const h = harness(), a = address("renderer-deferred"), entry = waiting("old");
  await production(h, a); await seedWait(h, a, entry);
  let wakes = 0;
  const rt = h.runtime({ async resumeRendererWait() { wakes++; return "deferred"; } });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect((await readStudioRendererWait(h.db, a))[0]?.nextAtMs).toBe(INITIAL + 3_600_000);
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(wakes).toBe(1);
  await h.db.transaction(async (tx) => {
   const path = hostedProductionPath(a.accountId, a.productionId), film = await tx.get<Production>(path);
   if (!film) throw new Error("missing production");
   tx.set(path, { ...film, status: "completed" });
  });
  expect(await clearStudioOpenWork(h.db, a)).toBe(true);
  expect(await readStudioRendererWait(h.db, a)).toHaveLength(1);
 });
});

describe("release refresh", () => {
 test("missing either port performs no reads or writes; binding both and a new release visit each production", async () => {
  const h = harness(), seen: string[] = [];
  let reads = 0, transactions = 0, pages = 0;
  const counting: StateDatabase = {
   get: (path) => { reads++; return h.db.get(path); },
   listActions: (key, productionId) => h.db.listActions(key, productionId),
   transaction: async (body) => { transactions++; return h.db.transaction(body); },
  };
  const base = h.runtime({
   db: counting,
   async accountsPage(after, limit) { pages++; return ["a", "b"].filter((id) => after === null || id > after).slice(0, limit); },
   async productions(account) { return account === "a" ? ["p1", "p2"] : ["p3"]; },
  });
  expect(await refreshStudioReleases(base, { untilMs: INITIAL + 20_000 })).toEqual({ state: "unavailable", refreshed: 0, failed: 0 });
  const bound = { ...base, async refreshChecks(db: StateDatabase, a: StudioAddress) { await db.get("refresh/fixture"); seen.push(`${a.accountId}/${a.productionId}`); return { leftOwed: 0 }; } };
  const { accountsPage: removedPage, ...unpaged } = bound;
  expect(removedPage).toBeDefined();
  expect(await refreshStudioReleases(unpaged, { untilMs: INITIAL + 20_000 })).toEqual({ state: "unavailable", refreshed: 0, failed: 0 });
  expect(reads).toBe(0);
  expect(transactions).toBe(0);
  expect(pages).toBe(0);
  expect(await refreshStudioReleases(bound, { untilMs: INITIAL + 20_000 })).toEqual({ state: "complete", refreshed: 3, failed: 0 });
  expect(seen).toEqual(["a/p1", "a/p2", "b/p3"]);
  expect(await refreshStudioReleases({ ...bound }, { untilMs: INITIAL + 20_000 })).toEqual({ state: "complete", refreshed: 0, failed: 0 });
  expect(await refreshStudioReleases({ ...bound, releaseKey: RELEASE_NEXT }, { untilMs: INITIAL + 20_000 })).toEqual({ state: "complete", refreshed: 3, failed: 0 });
  expect(seen).toEqual(["a/p1", "a/p2", "b/p3", "a/p1", "a/p2", "b/p3"]);
 });

 const MARKER = (a: StudioAddress, release = RELEASE) => `${hostedProductionPath(a.accountId, a.productionId)}/releaseRefresh/${release.slice(7)}`;
 const single = (h: Harness, refreshChecks: StubRefreshChecks) => h.runtime({ refreshChecks, async accountsPage(after) { return after === null ? ["a"] : []; }, async productions() { return ["p1"]; } });

 test("the port receives the sweep's deadline and the work epoch it fenced the database to", async () => {
  const h = harness(), seen: Array<{ readonly untilMs: number; readonly expectedEpoch: string | null }> = [];
  const rt = single(h, async (_db, _address, options) => { seen.push(options); });
  expect(await refreshStudioReleases(rt, { untilMs: INITIAL + 20_000 })).toEqual({ state: "complete", refreshed: 1, failed: 0 });
  expect(seen.map(({ untilMs, expectedEpoch }) => ({ untilMs, expectedEpoch }))).toEqual([{ untilMs: INITIAL + 20_000, expectedEpoch: null }]);
 });

 test("a completed import is skipped before the executor, so it gets no failed marker and does not hold the cursor open; a genuinely missing record still fails", async () => {
  const h = harness(), live = address("p-live", "a"), imported = address("p-import", "a"), missing = address("p-missing", "a");
  await production(h, live);
  await new ProductionRepository(h.db, "a", { clock: h.clock, maxClockSkewMs: 0 }).create(imported.productionId, { format: "imported-v1" });
  // The real executor of the engine, so a record that is not a studio production is refused exactly as it is when deployed.
  const refreshChecks: StubRefreshChecks = async (db, a, options) => {
   if (a.productionId === "p-live") return;
   await refreshStudioChecks(db, a, { isProven: createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir())), leaseMs: 60_000, maxClockSkewMs: 0, clock: h.clock, expectedEpoch: options.expectedEpoch, untilMs: options.untilMs });
  };
  const rt = h.runtime({ refreshChecks, async accountsPage(after) { return after === null ? ["a"] : []; }, async productions() { return ["p-import", "p-live", "p-missing"]; } });
  expect(await refreshStudioReleases(rt, { untilMs: INITIAL + 20_000 })).toEqual({ state: "partial", refreshed: 1, failed: 1 });
  expect(await h.db.get(MARKER(imported, RELEASE))).toBeNull();
  expect(await h.db.get(MARKER(live))).toMatchObject({ state: "done" });
  expect(await h.db.get(MARKER(missing))).toMatchObject({ state: "failed" });
  // Once the missing record leaves the index, nothing is pending and the scan completes, though the import is still listed.
  const clean = { ...rt, async productions() { return ["p-import", "p-live"]; } };
  expect(await refreshStudioReleases(clean, { untilMs: INITIAL + 20_000 })).toMatchObject({ state: "complete", failed: 0 });
 });

 test("a pass that leaves a check owed records a failed marker with a backoff, never a done marker, and the production is retried after it", async () => {
  const h = harness(), a = address("p1", "a");
  let calls = 0;
  const rt = single(h, async () => { calls++; throw new Error("the refresh could not finish"); });
  expect(await refreshStudioReleases(rt, { untilMs: INITIAL + 20_000 })).toEqual({ state: "partial", refreshed: 0, failed: 1 });
  expect(await h.db.get(MARKER(a))).toEqual({ format: "studio-release-refresh-marker-v2", state: "failed", attempts: 1, nextAtMs: INITIAL + 60_000, incarnation: "local" });
  // Inside the backoff the production is skipped; at its end it is tried again and the backoff doubles.
  await refreshStudioReleases(rt, { untilMs: INITIAL + 20_000 });
  expect(calls).toBe(1);
  h.setNow(INITIAL + 60_000);
  await refreshStudioReleases(rt, { untilMs: INITIAL + 80_000 });
  expect(calls).toBe(2);
  expect(await h.db.get(MARKER(a))).toEqual({ format: "studio-release-refresh-marker-v2", state: "failed", attempts: 2, nextAtMs: INITIAL + 60_000 + 120_000, incarnation: "local" });
 });

 test("a deferred pass and a pass the work epoch stopped write no marker, and are not counted as refreshed or failed", async () => {
  for (const error of [new StudioRefreshDeferred(), new StudioWorkStopped({ state: "paused", epoch: randomUUID() })]) {
   const h = harness(), a = address("p1", "a");
   const rt = single(h, async () => { throw error; });
   expect(await refreshStudioReleases(rt, { untilMs: INITIAL + 20_000 })).toEqual({ state: "partial", refreshed: 0, failed: 0 });
   expect(await h.db.get(MARKER(a))).toBeNull();
  }
 });

 test("a pass that resolves writes the done marker, and a second sweep does not run it again", async () => {
  const h = harness(), a = address("p1", "a");
  let calls = 0;
  const rt = single(h, async () => { calls++; });
  await refreshStudioReleases(rt, { untilMs: INITIAL + 20_000 });
  expect(await h.db.get(MARKER(a))).toMatchObject({ format: "studio-release-refresh-marker-v2", state: "done" });
  await refreshStudioReleases(rt, { untilMs: INITIAL + 20_000 });
  expect(calls).toBe(1);
 });

 test("an unavailable page or insufficient page budget never reports a completed pass", async () => {
  const h = harness();
  let enumerated = 0, refreshed = 0;
  const rt = h.runtime({
   async accountsPage() { enumerated++; throw new Error("index unavailable"); },
   async refreshChecks() { refreshed++; },
  });
  expect(await refreshStudioReleases(rt, { untilMs: INITIAL + 9_999 })).toEqual({ state: "partial", refreshed: 0, failed: 0 });
  expect(enumerated).toBe(0);
  expect(await refreshStudioReleases(rt, { untilMs: INITIAL + 20_000 })).toEqual({ state: "partial", refreshed: 0, failed: 1 });
  expect(refreshed).toBe(0);
  expect(await h.db.get(`studioReleaseRefresh/${RELEASE.slice(7)}`)).toBeNull();
 });

 test("an unsorted or oversized account page cannot advance a successful cursor", async () => {
  const h = harness();
  let refreshed = 0;
  const rt = h.runtime({ async accountsPage() { return ["z", "a"]; }, async refreshChecks() { refreshed++; } });
  expect(await refreshStudioReleases(rt, { untilMs: INITIAL + 20_000 })).toEqual({ state: "partial", refreshed: 0, failed: 1 });
  const oversized = { ...rt, async accountsPage() { return Array.from({ length: 201 }, (_, n) => `acct-${String(n).padStart(3, "0")}`); } };
  expect(await refreshStudioReleases(oversized, { untilMs: INITIAL + 20_000 })).toEqual({ state: "partial", refreshed: 0, failed: 1 });
  expect(refreshed).toBe(0);
  expect(await h.db.get(`studioReleaseRefresh/${RELEASE.slice(7)}`)).toBeNull();
 });

 test("450 accounts resume inside a page and inside a 250-production account", async () => {
  const h = harness(), seen: string[] = [], pageCalls: Array<{ after: string | null; limit: number }> = [];
  const ids = Array.from({ length: 450 }, (_, n) => `acct-${String(n).padStart(3, "0")}`);
  const big = "acct-050";
  let stoppedFirst = false, stoppedBig = false, bigVisits = 0;
  const rt = h.runtime({
   async accountsPage(after, limit) {
    pageCalls.push({ after, limit });
    return ids.filter((id) => after === null || id > after).slice(0, limit);
   },
   async productions(account) {
    return account === big ? Array.from({ length: 250 }, (_, n) => `film-${String(n).padStart(3, "0")}`) : ["film"];
   },
   async refreshChecks(_db, a) {
    seen.push(`${a.accountId}/${a.productionId}`);
    if (!stoppedFirst && seen.length === 37) { stoppedFirst = true; h.setNow(INITIAL + 20_000); }
    if (a.accountId === big && ++bigVisits === 130 && !stoppedBig) { stoppedBig = true; h.setNow(INITIAL + 40_000); }
   },
  });
  expect((await refreshStudioReleases(rt, { untilMs: INITIAL + 20_000 })).state).toBe("partial");
  const firstCursor = await h.db.get<{ accountAfter: string | null; current: { accountId: string; productionAfter: string | null } | null }>(`studioReleaseRefresh/${RELEASE.slice(7)}`);
  expect(firstCursor?.accountAfter).toBe("acct-036");
  expect(firstCursor?.current).toBeNull();
  const beforeResume = pageCalls.length;
  expect((await refreshStudioReleases({ ...rt }, { untilMs: INITIAL + 40_000 })).state).toBe("partial");
  expect(pageCalls[beforeResume]).toEqual({ after: "acct-036", limit: 200 });
  const midCursor = await h.db.get<{ accountAfter: string | null; current: { accountId: string; productionAfter: string | null } }>(`studioReleaseRefresh/${RELEASE.slice(7)}`);
  expect(midCursor?.accountAfter).toBe("acct-049");
  expect(midCursor?.current).toEqual({ accountId: big, productionAfter: "film-129" });
  const beforeSecondResume = pageCalls.length;
  expect((await refreshStudioReleases({ ...rt }, { untilMs: INITIAL + 60_000 })).state).toBe("complete");
  expect(pageCalls[beforeSecondResume]).toEqual({ after: "acct-049", limit: 200 });
  expect(pageCalls.every((call) => call.limit === 200)).toBe(true);
  expect(seen).toHaveLength(699);
  expect(new Set(seen).size).toBe(699);
  expect(bigVisits).toBe(250);
 });

 test("failures stay owed after retries while later productions and accounts progress", async () => {
  const h = harness(), seen: string[] = [];
  let broken = true, nextAtMs = INITIAL;
  const rt = h.runtime({
   async accountsPage(after, limit) { return ["a", "b"].filter((id) => after === null || id > after).slice(0, limit); },
   async productions(a) { return a === "a" ? ["1-first", "2-blocked", "3-last"] : ["other"]; },
   async refreshChecks(_db, a) { seen.push(a.productionId); if (a.productionId === "2-blocked" && broken) throw new Error("unavailable"); },
  });
  const markerPath = `${hostedProductionPath("a", "2-blocked")}/releaseRefresh/${RELEASE.slice(7)}`;
  for (let attempt = 1; attempt <= 4; attempt++) {
   h.setNow(nextAtMs);
   const result = await refreshStudioReleases(rt, { untilMs: h.clock() + 20_000 });
   expect(result.state).toBe("partial");
   expect(result.failed).toBe(1);
   const marker = await h.db.get<{ state: string; attempts: number; nextAtMs: number }>(markerPath);
   expect(marker?.state).toBe("failed");
   expect(marker?.attempts).toBe(attempt);
   nextAtMs = marker!.nextAtMs;
   expect((await h.db.get<{ complete: boolean }>(`studioReleaseRefresh/${RELEASE.slice(7)}`))?.complete).toBe(false);
  }
  expect(seen.filter((id) => id === "2-blocked")).toHaveLength(4);
  expect(seen.filter((id) => id === "3-last")).toHaveLength(1);
  expect(seen.filter((id) => id === "other")).toHaveLength(1);
  broken = false;
  h.setNow(nextAtMs);
  expect(await refreshStudioReleases(rt, { untilMs: h.clock() + 20_000 })).toEqual({ state: "complete", refreshed: 1, failed: 0 });
 });

 test("an unreadable marker remains untouched while other accounts refresh and completion stays false", async () => {
  const h = harness(), seen: string[] = [];
  const path = `${hostedProductionPath("a", "broken")}/releaseRefresh/${RELEASE.slice(7)}`;
  const future = { format: "future-release-marker", state: "unknown" };
  await h.db.transaction(async (tx) => { tx.create(path, future); });
  const rt = h.runtime({
   async accountsPage(after, limit) { return ["a", "b"].filter((id) => after === null || id > after).slice(0, limit); },
   async productions(account) { return account === "a" ? ["broken"] : ["healthy"]; },
   async refreshChecks(_db, a) { seen.push(a.productionId); },
  });
  const result = await refreshStudioReleases(rt, { untilMs: INITIAL + 20_000 });
  expect(result.state).toBe("partial");
  expect(result.failed).toBe(1);
  expect(seen).toEqual(["healthy"]);
  expect(await h.db.get(path)).toEqual(future);
  expect((await h.db.get<{ complete: boolean }>(`studioReleaseRefresh/${RELEASE.slice(7)}`))?.complete).toBe(false);
 });

 test("concurrent refreshes cannot move the cursor backward or replace a completed marker with failure", async () => {
  const h = harness(), entered = Promise.withResolvers<void>(), unblock = Promise.withResolvers<void>();
  let calls = 0;
  const rt = h.runtime({
   async accountsPage(after) { return after === null ? ["a"] : []; },
   async productions() { return ["one"]; },
   async refreshChecks() { calls++; if (calls === 1) { entered.resolve(); await unblock.promise; throw new Error("late failure"); } },
  });
  const first = refreshStudioReleases(rt, { untilMs: INITIAL + 20_000 });
  await entered.promise;
  expect(await refreshStudioReleases(rt, { untilMs: INITIAL + 20_000 })).toEqual({ state: "complete", refreshed: 1, failed: 0 });
  unblock.resolve();
  expect(await first).toEqual({ state: "complete", refreshed: 0, failed: 1 });
  expect(calls).toBe(2);
  const marker = await h.db.get<{ state: string }>(`${hostedProductionPath("a", "one")}/releaseRefresh/${RELEASE.slice(7)}`);
  const cursor = await h.db.get<{ complete: boolean }>(`studioReleaseRefresh/${RELEASE.slice(7)}`);
  expect(marker?.state).toBe("done");
  expect(cursor?.complete).toBe(true);
 });

 test("a v1 cursor and v1 markers are read as absent: every production is visited again, and a marker is overwritten in place", async () => {
  const h = harness(), seen: string[] = [], prefix = `${hostedProductionPath("a", "done")}/releaseRefresh/${RELEASE.slice(7)}`;
  await h.db.transaction(async (tx) => {
   tx.create(`studioReleaseRefresh/${RELEASE.slice(7)}`, { format: "studio-release-refresh-v1", release: RELEASE, accounts: { [hostedAccountKey("a")]: { done: 1, last: "done" } } });
   tx.create(prefix, { format: "studio-release-refresh-marker-v1", state: "done", atMs: INITIAL });
   tx.create(`${hostedProductionPath("a", "failed")}/releaseRefresh/${RELEASE.slice(7)}`, { format: "studio-release-refresh-marker-v1", state: "failed", atMs: INITIAL, attempts: 1 });
   tx.create(`${hostedProductionPath("a", "running")}/releaseRefresh/${RELEASE.slice(7)}`, { format: "studio-release-refresh-marker-v1", state: "running", claimId: "old", untilMs: INITIAL + 30_000, attempts: 1 });
  });
  const rt = h.runtime({
   async accountsPage(after) { return after === null ? ["a"] : []; },
   async productions() { return ["done", "failed", "running"]; },
   async refreshChecks(_db, a) { seen.push(a.productionId); },
  });
  expect(await refreshStudioReleases(rt, { untilMs: INITIAL + 20_000 })).toEqual({ state: "complete", refreshed: 3, failed: 0 });
  expect(seen).toEqual(["done", "failed", "running"]);
  expect(await h.db.get(prefix)).toMatchObject({ format: "studio-release-refresh-marker-v2", state: "done", incarnation: "local" });
  expect((await h.db.get<{ format: string }>(`studioReleaseRefresh/${RELEASE.slice(7)}`))?.format).toBe("studio-release-refresh-v2");
 });

 test("an account inserted behind the active position is visited in the next cycle", async () => {
  const h = harness(), seen: string[] = [];
  let ids = ["b", "c"], stopped = false;
  const rt = h.runtime({
   async accountsPage(after, limit) { return ids.filter((id) => after === null || id > after).slice(0, limit); },
   async productions() { return ["film"]; },
   async refreshChecks(_db, a) {
    seen.push(a.accountId);
    if (!stopped) { stopped = true; h.setNow(INITIAL + 20_000); }
   },
  });
  expect((await refreshStudioReleases(rt, { untilMs: INITIAL + 20_000 })).state).toBe("partial");
  ids = ["a", "b", "c"];
  expect((await refreshStudioReleases({ ...rt }, { untilMs: INITIAL + 40_000 })).state).toBe("complete");
  expect(seen).toEqual(["b", "c", "a"]);
 });
});

describe("reservation recovery and clear", () => {
 for (const dispatch of ["reserved", "unconsumed"] as const) {
  test(`terminal parent releases ${dispatch} while retaining its ceiling and ledger membership`, async () => {
   const h = harness(), a = address(`terminal-${dispatch}`);
   const f = await admission(h, a, "request", "studio.interpret", dispatch);
   await setParentTerminal(h, a, "request");
   expect((await f.budget.getProductionBudget(a.productionId))?.reservedMicros).toBe(100);
   const result = await nudgeStudioWork(h.runtime(), a, { budgetMs: 10_000 });
   expect(result.released).toBe(1);
   expect(await operation(h, a, f.operation.id)).toMatchObject({ state: "not_submitted", maximumMicros: 100 });
   expect(await reservation(h, a, f.operation.id)).toMatchObject({ status: "settled", maximumMicros: 100, actualMicros: 0 });
   expect((await readOperationLedger(h.db, a.accountId, a.productionId)).map((item) => item.operationId)).toEqual([f.operation.id]);
   expect((await f.budget.getProductionBudget(a.productionId))?.reservedMicros).toBe(0);
  });
 }

 test("a cancelled production releases an unconsumed dispatch and clears despite its orphaned action", async () => {
  const h = harness(), a = address("cancelled");
  const f = await admission(h, a, "request", "other", "unconsumed");
  const productions = new ProductionRepository(h.db, a.accountId, { clock: h.clock, maxClockSkewMs: 0 });
  await productions.cancel(a.productionId, 0);
  expect((await nudgeStudioWork(h.runtime(), a, { budgetMs: 10_000 })).released).toBe(1);
  expect((await operation(h, a, f.operation.id))?.state).toBe("not_submitted");
  expect((await reservation(h, a, f.operation.id))?.actualMicros).toBe(0);
  expect(await readStudioOpenWork(h.db)).toEqual([]);
  expect((await h.db.get<Action>(hostedActionPath(a.accountId, "request")))?.status).toBe("running");
 });

 test("a consumed terminal dispatch becomes unknown and the reservation stays held", async () => {
  const h = harness(), a = address("consumed");
  const f = await admission(h, a, "request", "studio.interpret", "consumed");
  await setParentTerminal(h, a, "request");
  const rt = h.runtime();
  const result = await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(result.released).toBe(0);
  expect(await operation(h, a, f.operation.id)).toMatchObject({ state: "unknown", dispatchConsumed: true, maximumMicros: 100 });
  expect(await reservation(h, a, f.operation.id)).toMatchObject({ status: "reserved", maximumMicros: 100 });
  expect(h.calls.some((call) => call.startsWith("media:") || call.startsWith("generation:"))).toBe(false);
  expect((await readStudioOpenWork(h.db)).map((item) => item.productionId)).toContain("consumed");
 });

 test("a legacy dispatch with no consumed flag is treated as unknown, never as unsent", async () => {
  const h = harness(), a = address("legacy-dispatch");
  const f = await admission(h, a, "request", "studio.interpret", "unconsumed");
  await h.db.transaction(async (tx) => {
   const path = hostedOperationPath(a.accountId, f.operation.id);
   const current = await tx.get<ProviderOperation>(path);
   if (!current) throw new Error("missing operation");
   delete current.dispatchConsumed;
   tx.set(path, current);
  });
  await setParentTerminal(h, a, "request");
  expect((await nudgeStudioWork(h.runtime(), a, { budgetMs: 10_000 })).released).toBe(0);
  expect((await operation(h, a, f.operation.id))?.state).toBe("unknown");
  expect(await reservation(h, a, f.operation.id)).toMatchObject({ status: "reserved", maximumMicros: 100 });
 });

 for (const dispatch of ["reserved", "unconsumed", "consumed"] as const) {
  test(`an expired interpretation lease reconciles ${dispatch} and fails the action`, async () => {
   const h = harness(), a = address(`expired-${dispatch}`);
   const f = await admission(h, a, "request", "studio.interpret", dispatch);
   h.setNow(f.lease.expiresAtMs + 1);
   const result = await nudgeStudioWork(h.runtime(), a, { budgetMs: 10_000 });
   expect(result.released).toBe(dispatch === "consumed" ? 0 : 1);
   const current = await operation(h, a, f.operation.id);
   expect(current?.state).toBe(dispatch === "consumed" ? "unknown" : "not_submitted");
   expect(current?.maximumMicros).toBe(100);
   expect((await reservation(h, a, f.operation.id))?.status).toBe(dispatch === "consumed" ? "reserved" : "settled");
   const recovered = await h.db.get<Action>(hostedActionPath(a.accountId, "request"));
   expect(recovered?.status).toBe("failed");
   expect(recovered?.result).toEqual({ outcome: "error", message: dispatch === "consumed" ? "A request may have been sent. Check its cost before trying again." : "The request stopped before it was sent." });
   expect(h.calls.filter((call) => call === `after:${a.productionId}:request`)).toHaveLength(1);
  });
 }

 test("a live interpretation lease and reservation are never disturbed", async () => {
  const h = harness(), a = address("live");
  const f = await admission(h, a, "request", "studio.interpret", "unconsumed");
  expect((await nudgeStudioWork(h.runtime(), a, { budgetMs: 10_000 })).released).toBe(0);
  expect(await operation(h, a, f.operation.id)).toMatchObject({ state: "dispatching", dispatchConsumed: false });
  expect(await reservation(h, a, f.operation.id)).toMatchObject({ status: "reserved", maximumMicros: 100 });
  expect((await h.db.get<Action>(hostedActionPath(a.accountId, "request")))?.claimId).toBe(f.lease.claimId);
 });

 test("unknown Oxen attempts use durable backoff and never release an empty listing", async () => {
  const h = harness(), a = address("oxen");
  const f = await admission(h, a, "request", "other", "unknown", "oxen");
  const rt = h.runtime();
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(h.calls.filter((call) => call === "oxen:oxen")).toHaveLength(1);
  h.setNow(INITIAL + 60_000);
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(h.calls.filter((call) => call === "oxen:oxen")).toHaveLength(2);
  expect(await operation(h, a, f.operation.id)).toMatchObject({ state: "unknown" });
  expect(await reservation(h, a, f.operation.id)).toMatchObject({ status: "reserved" });
 });

 test("the generation and reconciliation ports receive the deadline and a pending permit does not start backoff", async () => {
  const h = harness(), a = address("deadline");
  const f = await admission(h, a, "request", "other", "unknown", "oxen");
  await enqueue(h, a, [action(a, "generation", "studio.generate")]);
  const stepDeadlines: number[] = [], reconcileDeadlines: Array<{ admissionUntilMs: number; claimUntilMs: number }> = [];
  const rt = h.runtime({
   async stepGeneration(_address, _id, untilMs) { stepDeadlines.push(untilMs); return "nothing"; },
   async reconcileUnknown(_address, _operation, _guard, _saved, _save, deadlines) {
    reconcileDeadlines.push(deadlines);
    return "pending";
   },
  });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(stepDeadlines).toEqual([INITIAL + 10_000, INITIAL + 10_000]);
  expect(reconcileDeadlines).toEqual([
   { admissionUntilMs: INITIAL + 10_000, claimUntilMs: INITIAL + 300_000 },
   { admissionUntilMs: INITIAL + 10_000, claimUntilMs: INITIAL + 300_000 },
  ]);
  expect((await operation(h, a, f.operation.id))?.state).toBe("unknown");
  expect((await reservation(h, a, f.operation.id))?.status).toBe("reserved");
 });

 test("an expired Oxen listing cannot adopt after a newer reconciliation claim", async () => {
  const h = harness(), a = address("oxen-claim-race");
  const f = await admission(h, a, "request", "other", "unknown", "oxen");
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let listings = 0, adoptions = 0;
  const rt = h.runtime({
   async reconcileUnknown(_address, current, guard) {
    const attempt = ++listings;
    await h.db.transaction(guard);
    if (attempt === 1) { entered.resolve(); await resume.promise; }
    if (current.dispatchNonce === null) throw new Error("missing nonce");
    await f.repository.recordAcknowledgement(
     { operationId: current.id, nonce: current.dispatchNonce }, `job-${attempt}`, `evidence-${attempt}`,
     { guard: async (tx) => guard(tx) },
    );
    adoptions++;
    return "adopted";
   },
  });
  const first = nudgeStudioWork(rt, a, { budgetMs: 1_000_000 });
  await entered.promise;
  await nudgeStudioWork(rt, a, { budgetMs: 1_000_000 });
  expect(listings).toBe(1);
  h.setNow(INITIAL + 300_001);
  await nudgeStudioWork(rt, a, { budgetMs: 1_000_000 });
  resume.resolve();
  await first;
  expect(listings).toBe(2);
  expect(adoptions).toBe(1);
  expect(await operation(h, a, f.operation.id)).toMatchObject({ state: "acknowledged", providerJobId: "job-2" });
  expect(await reservation(h, a, f.operation.id)).toMatchObject({ status: "reserved" });
 });

 test("a stale Oxen claimant cannot save over the new claimant's checkpoint", async () => {
  const h = harness(), a = address("oxen-checkpoint-race");
  const f = await admission(h, a, "request", "other", "unknown", "oxen");
  await setParentTerminal(h, a, "request");
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let calls = 0, staleRefusals = 0;
  const rt = h.runtime({
   async reconcileUnknown(_address, _operation, guard, saved, save) {
    const attempt = ++calls;
    await h.db.transaction(guard);
    if (attempt === 1) { entered.resolve(); await resume.promise; }
    try { await save({ ...saved, job: { providerJobId: `job-${attempt}`, acknowledgementDigest: `ack-${attempt}` } }); }
    catch { staleRefusals++; }
    return "held";
   },
  });
  const first = nudgeStudioWork(rt, a, { budgetMs: 1_000_000 });
  await entered.promise;
  h.setNow(INITIAL + 300_001);
  await nudgeStudioWork({ ...rt }, a, { budgetMs: 1_000_000 });
  resume.resolve(); await first;
  const checkpoint = await h.db.get<{ job: { providerJobId: string } }>(`${hostedOperationPath(a.accountId, f.operation.id)}/studioReconcile/current`);
  expect(calls).toBe(2);
  expect(staleRefusals).toBe(1);
  expect(checkpoint?.job.providerJobId).toBe("job-2");
  expect((await operation(h, a, f.operation.id))?.state).toBe("unknown");
 });

 test("terminal Oxen discovery and failure checkpoints survive restart without changing submission state", async () => {
  const h = harness(), a = address("oxen-terminal-checkpoint");
  const f = await admission(h, a, "request", "other", "unknown", "oxen");
  await setParentTerminal(h, a, "request");
  const savedJobs: Array<string | null> = [];
  const rt = h.runtime({
   async reconcileUnknown(_address, _current, guard, saved, save) {
    await h.db.transaction(guard);
    savedJobs.push(saved.job?.providerJobId ?? null);
    if (saved.job === null) {
     await save({ ...saved, job: { providerJobId: "job-1", acknowledgementDigest: "ack-1" } });
     return "pending";
    }
    const next = { ...saved, failure: { providerJobId: "job-1", responseDigest: "failure-digest", responseBytes: 42, status: "failed" as const, httpStatus: 200, recordedAtMs: INITIAL + 60_000 }, held: "provider_failed" };
    await save(next);
    await expect(save({ ...next, job: { providerJobId: "job-1", acknowledgementDigest: "different" } })).rejects.toThrow("reconciliation job changed");
    await expect(save({ ...next, failure: { ...next.failure, responseDigest: "different" } })).rejects.toThrow("reconciliation failure changed");
    await expect(save({ ...next, ready: { resultDigest: "result", responseDigest: "response", httpStatus: 200 } })).rejects.toThrow("invalid reconciliation checkpoint");
    return "held";
   },
  });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect((await operation(h, a, f.operation.id))?.state).toBe("unknown");
  expect(savedJobs).toEqual([null]);
  h.setNow(INITIAL + 60_000);
  await nudgeStudioWork({ ...rt }, a, { budgetMs: 10_000 });
  expect(savedJobs).toEqual([null, "job-1"]);
  const checkpoint = await h.db.get<{ job: { providerJobId: string }; failure: { providerJobId: string; responseDigest: string; responseBytes: number; status: string; httpStatus: number; recordedAtMs: number }; held: string }>(`${hostedOperationPath(a.accountId, f.operation.id)}/studioReconcile/current`);
  expect(checkpoint?.job.providerJobId).toBe("job-1");
  expect(checkpoint?.failure).toEqual({ providerJobId: "job-1", responseDigest: "failure-digest", responseBytes: 42, status: "failed", httpStatus: 200, recordedAtMs: INITIAL + 60_000 });
  expect(checkpoint?.held).toBe("provider_failed");
  expect((await operation(h, a, f.operation.id))?.state).toBe("unknown");
  expect((await reservation(h, a, f.operation.id))?.status).toBe("reserved");
  h.setNow(INITIAL + 180_000);
  await nudgeStudioWork({ ...rt }, a, { budgetMs: 10_000 });
  expect(savedJobs).toEqual([null, "job-1"]);
  expect((await operation(h, a, f.operation.id))?.state).toBe("unknown");
  await f.repository.writeOffOperation({ operationId: f.operation.id, evidenceDigest: "owner-proof", states: ["unknown"] });
  expect(await reservation(h, a, f.operation.id)).toMatchObject({ status: "settled", actualMicros: 100 });
 });

 test("a cancelled Oxen failure stays unknown with its reservation and is not polled again", async () => {
  const h = harness(), a = address("oxen-cancelled-failure");
  const f = await admission(h, a, "request", "other", "unknown", "oxen");
  await setParentTerminal(h, a, "request");
  let reads = 0;
  const rt = h.runtime({
   async reconcileUnknown(_address, _operation, _guard, saved, save) {
    reads++;
    await save({
     ...saved, job: { providerJobId: "job", acknowledgementDigest: "ack" },
     failure: { providerJobId: "job", responseDigest: "digest", responseBytes: 1, httpStatus: 200, status: "cancelled", recordedAtMs: INITIAL },
     held: "provider_failed"
    });
    return "held";
   }
  });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  h.setNow(INITIAL + 60_000);
  await nudgeStudioWork({ ...rt }, a, { budgetMs: 10_000 });
  expect(reads).toBe(1);
  expect((await operation(h, a, f.operation.id))?.state).toBe("unknown");
  expect((await reservation(h, a, f.operation.id))?.status).toBe("reserved");
 });

 test("a checkpointed terminal result reaches result_ready under the same reservation and removes only its reconcile record", async () => {
  const h = harness(), a = address("oxen-terminal-ready");
  const f = await admission(h, a, "request", "other", "unknown", "oxen");
  await setParentTerminal(h, a, "request");
  const rt = h.runtime({
   async reconcileUnknown(_address, current, guard, saved, save) {
    if (!current.dispatchNonce) throw new Error("missing nonce");
    const job = { providerJobId: "job-1", acknowledgementDigest: "ack-1" };
    const ready = { resultDigest: "result-digest", responseDigest: "response-digest", httpStatus: 200 };
    await save({ ...saved, job, ready });
    const permit = { operationId: current.id, nonce: current.dispatchNonce };
    await f.repository.recordAcknowledgement(permit, job.providerJobId, job.acknowledgementDigest, { guard: async (tx) => guard(tx) });
    await f.repository.recordResultPendingCost(permit, ready.resultDigest, { guard: async (tx) => guard(tx) });
    return "ready";
   },
  });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(await operation(h, a, f.operation.id)).toMatchObject({ state: "result_ready", providerJobId: "job-1", resultDigest: "result-digest" });
  expect((await reservation(h, a, f.operation.id))?.status).toBe("reserved");
  expect(await h.db.get(`${hostedOperationPath(a.accountId, f.operation.id)}/studioReconcile/current`)).toBeNull();
  expect((await h.db.get<Action>(hostedActionPath(a.accountId, "request")))?.status).toBe("failed");
 });

 test("an acknowledged Oxen job is selected only after its parent becomes terminal", async () => {
  const h = harness(), a = address("oxen-acknowledged");
  const f = await admission(h, a, "request", "other", "unknown", "oxen");
  const current = await operation(h, a, f.operation.id);
  if (!current?.dispatchNonce) throw new Error("missing nonce");
  await f.repository.recordAcknowledgement({ operationId: current.id, nonce: current.dispatchNonce }, "job-1", "ack-1");
  let reads = 0;
  const rt = h.runtime({ async reconcileUnknown(_address, _operation, guard) { await h.db.transaction(guard); reads++; return "held"; } });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(reads).toBe(0);
  await setParentTerminal(h, a, "request");
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(reads).toBe(1);
  expect((await operation(h, a, f.operation.id))?.state).toBe("acknowledged");
  expect((await reservation(h, a, f.operation.id))?.status).toBe("reserved");
 });

 test("a terminal production's exact status is fenced before an Oxen read", async () => {
  const h = harness(), a = address("oxen-terminal-moved");
  const f = await admission(h, a, "request", "other", "unknown", "oxen");
  await h.db.transaction(async (tx) => {
   const path = hostedProductionPath(a.accountId, a.productionId), film = await tx.get<Production>(path);
   if (!film) throw new Error("missing production");
   tx.set(path, { ...film, status: "cancelled" });
  });
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let reads = 0;
  const rt = h.runtime({
   async reconcileUnknown(_address, _operation, guard) {
    entered.resolve(); await resume.promise;
    await h.db.transaction(guard);
    reads++;
    return "held";
   }
  });
  const running = nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  await entered.promise;
  await h.db.transaction(async (tx) => {
   const path = hostedProductionPath(a.accountId, a.productionId), film = await tx.get<Production>(path);
   if (!film) throw new Error("missing production");
   tx.set(path, { ...film, status: "completed" });
  });
  resume.resolve(); await running;
  expect(reads).toBe(0);
  expect((await operation(h, a, f.operation.id))?.state).toBe("unknown");
  expect((await reservation(h, a, f.operation.id))?.status).toBe("reserved");
 });

 test("a changed terminal parent identity cannot authorize an Oxen read", async () => {
  const h = harness(), a = address("oxen-parent-moved");
  const f = await admission(h, a, "request", "other", "unknown", "oxen");
  await setParentTerminal(h, a, "request");
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let reads = 0;
  const rt = h.runtime({
   async reconcileUnknown(_address, _operation, guard) {
    entered.resolve(); await resume.promise;
    await h.db.transaction(guard);
    reads++;
    return "held";
   }
  });
  const running = nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  await entered.promise;
  await h.db.transaction(async (tx) => {
   const path = hostedActionPath(a.accountId, "request"), parent = await tx.get<Action>(path);
   if (!parent) throw new Error("missing parent");
   tx.set(path, { ...parent, id: "different" });
  });
  resume.resolve(); await running;
  expect(reads).toBe(0);
  expect((await operation(h, a, f.operation.id))?.state).toBe("unknown");
  expect((await reservation(h, a, f.operation.id))?.status).toBe("reserved");
 });

 test("an older v2 reconcile record without failure evidence remains readable and is upgraded", async () => {
  const h = harness(), a = address("oxen-v2-legacy");
  const f = await admission(h, a, "request", "other", "unknown", "oxen");
  const path = `${hostedOperationPath(a.accountId, f.operation.id)}/studioReconcile/current`;
  await h.db.transaction(async (tx) => { tx.create(path, { format: "studio-oxen-reconcile-v2", attempts: 1, nextAtMs: 0, claimId: null, untilMs: 0, job: null, ready: null, held: null }); });
  let failure: unknown = "not-read";
  const rt = h.runtime({ async reconcileUnknown(_address, _operation, _guard, saved) { failure = saved.failure; return "pending"; } });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(failure).toBeNull();
  expect((await h.db.get<{ failure: unknown }>(path))?.failure).toBeNull();
 });

 test("a v1 Oxen backoff record upgrades without resetting its attempts or its due time", async () => {
  const h = harness(), a = address("oxen-v1-legacy");
  const f = await admission(h, a, "request", "other", "unknown", "oxen");
  const path = `${hostedOperationPath(a.accountId, f.operation.id)}/studioReconcile/current`;
  await h.db.transaction(async (tx) => { tx.create(path, { format: "studio-oxen-reconcile-v1", attempts: 3, nextAtMs: INITIAL + 60_000, claimId: null, untilMs: 0 }); });
  let calls = 0;
  const rt = h.runtime({ async reconcileUnknown() { calls++; return "pending"; } });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(calls).toBe(0);
  h.setNow(INITIAL + 60_000);
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(calls).toBe(1);
  expect(await h.db.get(path)).toMatchObject({ format: "studio-oxen-reconcile-v2", attempts: 3, nextAtMs: INITIAL + 60_000, failure: null });
 });

 test("a legacy partial failure remains intact and cannot trigger another Oxen read", async () => {
  const h = harness(), a = address("oxen-partial-failure");
  const f = await admission(h, a, "request", "other", "unknown", "oxen");
  await setParentTerminal(h, a, "request");
  const path = `${hostedOperationPath(a.accountId, f.operation.id)}/studioReconcile/current`;
  const legacy = {
   format: "studio-oxen-reconcile-v2", attempts: 1, nextAtMs: 0, claimId: null, untilMs: 0,
   job: { providerJobId: "job-1", acknowledgementDigest: "ack-1" }, ready: null,
   failure: { responseDigest: "legacy-digest", status: "failed", httpStatus: 200 }, held: "provider_failed",
  };
  await h.db.transaction(async (tx) => { tx.create(path, legacy); });
  let reads = 0;
  const rt = h.runtime({ async reconcileUnknown() { reads++; return "held"; } });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(reads).toBe(0);
  expect(await h.db.get(path)).toEqual(legacy);
  expect((await operation(h, a, f.operation.id))?.state).toBe("unknown");
  expect((await reservation(h, a, f.operation.id))?.status).toBe("reserved");
 });

 test("completed parents still reach the settlement port via the lasting ledger", async () => {
  const h = harness(), a = address("ledger");
  const f = await admission(h, a, "request", "other", "consumed");
  const inFlight = await operation(h, a, f.operation.id);
  if (!inFlight?.dispatchNonce) throw new Error("missing dispatch nonce");
  await f.repository.recordResultPendingCost({ operationId: inFlight.id, nonce: inFlight.dispatchNonce }, "result-digest");
  await setParentTerminal(h, a, "request");
  let observed: readonly string[] = [], observedState: string | undefined;
  const rt = h.runtime({
   async settle(item) {
    observed = (await readOperationLedger(h.db, item.accountId, item.productionId)).map((entry) => entry.operationId);
    observedState = (await operation(h, item, f.operation.id))?.state;
    return 1;
   }
  });
  const result = await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(observed).toEqual([f.operation.id]);
  expect(observedState).toBe("result_ready");
  expect(result.settled).toBe(1);
 });

 test("legacy journal data is preserved without blocking a terminal production's clear", async () => {
  const h = harness(), a = address("staged");
  await production(h, a);
  const entry = { unitId: "review-media/takes", operation: `rm_${"a".repeat(40)}`, digest: `sha256:${"b".repeat(64)}`, bytes: 1, mediaType: "image/png", stagedAtMs: INITIAL };
  const journalPath = `${hostedProductionPath(a.accountId, a.productionId)}/stagedMedia/index`;
  const journal = { format: "studio-staged-media-v1", entries: { [`${entry.operation}:${entry.digest.slice(7)}`]: entry } };
  await h.db.transaction(async (tx) => {
   await markStudioOpenWork(tx, a, INITIAL);
   tx.create(journalPath, journal);
   tx.create(hostedActionPath(a.accountId, "still-pending"), action(a, "still-pending", "studio.media"));
  });
  await h.db.transaction(async (tx) => {
   const path = hostedProductionPath(a.accountId, a.productionId);
   const current = await tx.get<Production>(path);
   if (!current) throw new Error("missing production");
   tx.set(path, { ...current, status: "completed" });
  });
  expect(await clearStudioOpenWork(h.db, a)).toBe(true);
  expect(await readStudioOpenWork(h.db)).toEqual([]);
  expect(await h.db.get(journalPath)).toEqual(journal);
  expect((await h.db.get<Action>(hostedActionPath(a.accountId, "still-pending")))?.status).toBe("pending");
 });

 test("an animatic render in flight keeps its production in the work index, the sweep hands it to the animatic port, and the entry clears once the item is gone", async () => {
  const h = harness(), a = address("animatic-in-flight");
  await production(h, a);
  await h.db.transaction((tx) => markStudioOpenWork(tx, a, INITIAL));
  await h.db.transaction(async (tx) => { tx.create(studioAnimaticWorkPath(a), { format: "studio-animatic-work-v2" }); });
  expect(await clearStudioOpenWork(h.db, a)).toBe(false);
  expect((await readStudioOpenWork(h.db)).map((entry) => entry.productionId)).toEqual([a.productionId]);
  const resumed: string[] = [];
  const rt = h.runtime({
   async resumeAnimatic(target, epoch) {
    resumed.push(`${target.productionId}:${epoch}`);
    await h.db.transaction(async (tx) => { tx.delete(studioAnimaticWorkPath(a)); });
    return "done";
   },
  });
  await sweepStudioWork(rt, { budgetMs: 60_000 });
  expect(resumed).toEqual([`${a.productionId}:null`]);
  expect(await readStudioOpenWork(h.db)).toEqual([]);
 });

 test("the sweep hands a production's editorial renders to the editorial port under the pass's epoch, and logs a pass that started or refused one", async () => {
  const h = harness(), a = address("editorial-relaunch");
  await production(h, a);
  await h.db.transaction((tx) => markStudioOpenWork(tx, a, INITIAL));
  const seen: string[] = [];
  const rt = h.runtime({
   async resumeEditorialRenders(target, epoch, untilMs) {
    seen.push(`${target.productionId}:${epoch}:${untilMs > INITIAL}`);
    return { relaunched: 1, refused: 2 };
   },
  });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(seen).toEqual([`${a.productionId}:null:true`]);
  expect(h.logs).toContain(`studio editorial relaunch: ${a.productionId} 1 started, 2 refused`);
 });

 test("a pass that started and refused no editorial render logs no relaunch line, and a runtime with no editorial port still sweeps", async () => {
  const h = harness(), a = address("editorial-quiet");
  await production(h, a);
  await h.db.transaction((tx) => markStudioOpenWork(tx, a, INITIAL));
  let calls = 0;
  await nudgeStudioWork(h.runtime({ async resumeEditorialRenders() { calls++; return { relaunched: 0, refused: 0 }; } }), a, { budgetMs: 10_000 });
  expect(calls).toBe(1);
  expect(h.logs.filter((line) => line.startsWith("studio editorial relaunch:"))).toEqual([]);
  const without = harness();
  await production(without, a);
  await without.db.transaction((tx) => markStudioOpenWork(tx, a, INITIAL));
  await expect(nudgeStudioWork(without.runtime(), a, { budgetMs: 10_000 })).resolves.toBeDefined();
 });

 test("clear cannot erase an enqueue which races its outside-transaction reads", async () => {
  const h = harness(), a = address("clear-race");
  await production(h, a);
  await h.db.transaction((tx) => markStudioOpenWork(tx, a, INITIAL));
  const read = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const reader: StateDatabase = { get: (path) => h.db.get(path), transaction: (body) => h.db.transaction(body), async listActions(key, id) { const snapshot = await h.db.listActions(key, id); read.resolve(); await resume.promise; return snapshot; } };
  const clearing = clearStudioOpenWork(reader, a);
  await read.promise;
  await enqueue(h, a, [action(a, "new-action", "studio.media")], INITIAL + 1);
  resume.resolve();
  expect(await clearing).toBe(false);
  expect((await readStudioOpenWork(h.db))[0]?.revision).toBe(2);
 });
});

describe("held work and resume wake", () => {
 function held(a: StudioAddress, holdId: string): StudioResumeHold {
  return {
   format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: new Date(INITIAL).toISOString(),
   archivedBy: { kind: "person", accountId: a.accountId }, source: { kind: "archive_act", id: `archive-${holdId}` }, state: "held",
  };
 }
 function released(a: StudioAddress, holdId: string): StudioResumeHold {
  return { ...held(a, holdId), state: "released", release: { previewDigest: RELEASE, at: new Date(INITIAL).toISOString(), by: { kind: "person", accountId: a.accountId } }, wake: "pending" };
 }
 function manifest(a: StudioAddress, holdId: string, instrumentGates: readonly StudioResumeGate[] = []) {
  return {
   format: "studio-resume-act-v2" as const, act: "resume" as const, holdId, previewDigest: RELEASE,
   at: new Date(INITIAL).toISOString(), by: { kind: "person" as const, accountId: a.accountId }, instrumentGates,
   approvedHeadroomMicros: 500_000, journal: [], afterWork: [], rendererWaits: [], agentWork: [],
  };
 }

 test("batch prepares one discovery index for distinct productions and retains existing revisions", async () => {
  const h = harness(), first = address("batch-first"), second = address("batch-second");
  await h.db.transaction(async (tx) => {
   const write = await prepareStudioOpenWorkBatch(tx, [first, second, first], INITIAL);
   expect(write.documents).toHaveLength(5);
   write();
  });
  expect((await readStudioOpenWork(h.db)).map((entry) => [entry.productionId, entry.revision])).toEqual([["batch-first", 1], ["batch-second", 1]]);
  await h.db.transaction(async (tx) => {
   const write = await prepareStudioOpenWorkBatch(tx, [second, first], INITIAL + 1);
   write();
  });
  expect((await readStudioOpenWork(h.db)).map((entry) => [entry.productionId, entry.revision, entry.sinceMs])).toEqual([
   ["batch-first", 2, INITIAL], ["batch-second", 2, INITIAL],
  ]);
 });

 for (const state of ["paused", "archived"] as const) {
  test(`${state} sweeps preserve obligations, journal, renderer wait and discovery without writes`, async () => {
   const h = harness(), a = address(`held-${state}`), holdId = randomUUID();
   const obligationPath = `${hostedProductionPath(a.accountId, a.productionId)}/studioWork/afterWork`;
   const wait: StudioRendererWaitEntry = { logicalStepId: "shot/SH01/still/1", unitId: "shot/SH01", shotId: "SH01", artifact: "shot-still", attempt: 1, inputDigest: RELEASE, actionId: "renderer-action", heldAtMs: INITIAL, nextAtMs: 0 };
   const act = { kind: "stage_call" as const, stageId: "brief" as const, callId: "original-call" };
   const key = studioDigest(act), tokenId = randomUUID();
   await production(h, a);
   await enqueue(h, a, [{ ...action(a, "finished", "studio.media"), status: "succeeded" }]);
   await h.db.transaction(async (tx) => {
    tx.set(obligationPath, { format: "studio-after-work-v3", obligations: { finished: { tokenId: randomUUID(), dueAtMs: INITIAL, failures: 2 } } });
    tx.set(studioRendererWaitPath(a), { format: "studio-renderer-wait-v1", steps: { [wait.logicalStepId]: wait } });
    tx.set(studioActJournalPath(a), { format: "studio-act-journal-v1", entries: { [key]: { key, tokenId, act, dueAtMs: INITIAL, failures: 3 } } });
    const hold = held(a, holdId);
    tx.set(studioResumeHoldPath(a), hold);
    if (state === "archived") tx.set(studioArchivedPath(a.accountId), { format: "studio-archived-v1", productions: [{ productionId: a.productionId, archivedAt: hold.archivedAt, archivedBy: hold.archivedBy, holdId }] });
   });
   let writes = 0, rendererCalls = 0, journalCalls = 0;
   const db: StateDatabase = {
    get: (path) => h.db.get(path),
    listActions: (key, productionId) => h.db.listActions(key, productionId),
    transaction: (body) => h.db.transaction((tx) => body({
     get: tx.get,
     create<T>(path: string, value: T) { writes++; tx.create(path, value); },
     set<T>(path: string, value: T) { writes++; tx.set(path, value); },
     delete(path: string) { writes++; tx.delete(path); },
    })),
   };
   const paths = [obligationPath, studioRendererWaitPath(a), studioActJournalPath(a), studioResumeHoldPath(a)];
   const before = await Promise.all(paths.map((path) => h.db.get(path)));
   const discovery = await readStudioOpenWork(h.db);
   const rt = h.runtime({
    db,
    async resumeRendererWait() { rendererCalls++; return "stale"; },
    async deliverJournalAct() { journalCalls++; return "delivered"; },
   });
   await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
   await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
   await sweepStudioWork(rt, { budgetMs: 45_000 });
   expect(await clearStudioOpenWork(db, a)).toBe(false);
   expect(writes).toBe(0);
   expect({ rendererCalls, journalCalls, calls: h.calls }).toEqual({ rendererCalls: 0, journalCalls: 0, calls: [] });
   expect(await Promise.all(paths.map((path) => h.db.get(path)))).toEqual(before);
   expect(await readStudioOpenWork(h.db)).toEqual(discovery);
  });
 }

 test("an old delivery cannot acknowledge after a later release and the original token retries", async () => {
  const h = harness(), a = address("old-epoch-callback"), holdId = randomUUID();
  const path = `${hostedProductionPath(a.accountId, a.productionId)}/studioWork/afterWork`, tokenId = randomUUID();
  await production(h, a);
  await enqueue(h, a, [{ ...action(a, "finished", "studio.media"), status: "succeeded" }]);
  const obligation = { format: "studio-after-work-v3", obligations: { finished: { tokenId, dueAtMs: INITIAL, failures: 0 } } };
  await h.db.transaction(async (tx) => tx.set(path, obligation));
  const entered = Promise.withResolvers<void>(), unblock = Promise.withResolvers<void>();
  const epochs: (string | null)[] = [], effects = new Set<string>();
  const rt = h.runtime({
   async afterWork(_address, actionId, epoch) {
    epochs.push(epoch);
    effects.add(actionId);
    if (epochs.length === 1) { entered.resolve(); await unblock.promise; }
    return "delivered";
   },
  });
  const first = nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  await entered.promise;
  await h.db.transaction(async (tx) => tx.set(studioResumeHoldPath(a), held(a, holdId)));
  await h.db.transaction(async (tx) => {
   tx.set(studioResumeHoldPath(a), released(a, holdId));
   tx.create(studioResumeActPath(a, holdId), { ...manifest(a, holdId), afterWork: [{ actionId: "finished", tokenId, fingerprint: "finished" }] });
  });
  unblock.resolve();
  await first;
  expect(await h.db.get(path)).toEqual(obligation);
  expect((await readStudioOpenWork(h.db)).some((entry) => entry.productionId === a.productionId)).toBe(true);
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(epochs).toEqual([null, holdId]);
  expect([...effects]).toEqual(["finished"]);
  expect(await h.db.get(path)).toBeNull();
  expect(await h.db.get<StudioResumeHold>(studioResumeHoldPath(a))).toMatchObject({ state: "released", wake: "done" });
 });

 test("after-work recovery admits only the exact retained token or a new independent action", async () => {
  const h = harness(), a = address("scoped-after-work"), holdId = randomUUID();
  const path = `${hostedProductionPath(a.accountId, a.productionId)}/studioWork/afterWork`;
  const reviewed = randomUUID(), unreviewed = randomUUID(), fresh = randomUUID(), moved = randomUUID();
  await production(h, a);
  await enqueue(h, a, [
   { ...action(a, "reviewed", "studio.media"), status: "succeeded" },
   { ...action(a, "unreviewed", "studio.media"), status: "succeeded" },
   { ...action(a, "moved", "studio.media"), status: "succeeded" },
   { ...action(a, "fresh", "studio.media"), status: "succeeded", authorizedEpoch: holdId },
  ]);
  await h.db.transaction(async (tx) => {
   tx.set(path, {
    format: "studio-after-work-v3", obligations: {
     reviewed: { tokenId: reviewed, dueAtMs: INITIAL, failures: 0 },
     unreviewed: { tokenId: unreviewed, dueAtMs: INITIAL, failures: 0 },
     moved: { tokenId: moved, dueAtMs: INITIAL, failures: 0 },
     fresh: { tokenId: fresh, dueAtMs: INITIAL, failures: 0, authorizedEpoch: holdId },
    }
   });
   tx.set(studioResumeHoldPath(a), released(a, holdId));
   tx.create(studioResumeActPath(a, holdId), {
    ...manifest(a, holdId), afterWork: [
     { actionId: "moved", tokenId: moved, fingerprint: "old-fingerprint" },
     { actionId: "reviewed", tokenId: reviewed, fingerprint: "reviewed" },
    ]
   });
  });
  const calls: { id: string; scope: StudioReplayScope | undefined }[] = [];
  const rt = h.runtime({ async afterWork(_address, id, _epoch, scope) { calls.push({ id, scope }); } });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(calls.map(({ id }) => id).sort()).toEqual(["fresh", "reviewed"]);
  expect(calls.find(({ id }) => id === "reviewed")?.scope?.source).toEqual({ kind: "after_work", actionId: "reviewed", tokenId: reviewed });
  expect(calls.find(({ id }) => id === "fresh")?.scope).toBeUndefined();
  expect(await h.db.get(path)).toEqual({
   format: "studio-after-work-v3", obligations: {
    unreviewed: { tokenId: unreviewed, dueAtMs: INITIAL, failures: 0 },
    moved: { tokenId: moved, dueAtMs: INITIAL, failures: 0 },
   }
  });
  expect(await readStudioOpenWork(h.db)).toHaveLength(1);
 });

 test("an independent post-release after-work root is re-armed for the next owner review", async () => {
  const h = harness(), a = address("post-release-follow-on"), first = randomUUID(), tokenId = randomUUID();
  const path = `${hostedProductionPath(a.accountId, a.productionId)}/studioWork/afterWork`;
  await production(h, a);
  await enqueue(h, a, [{ ...action(a, "finished", "studio.media"), status: "succeeded", authorizedEpoch: first }]);
  await h.db.transaction(async (tx) => {
   tx.set(path, { format: "studio-after-work-v3", obligations: { finished: { tokenId, dueAtMs: INITIAL, failures: 2, fingerprint: "finished", authorizedEpoch: first } } });
   tx.set(studioResumeHoldPath(a), released(a, first));
   tx.create(studioResumeActPath(a, first), manifest(a, first));
  });
  const calls: (StudioReplayScope | undefined)[] = [];
  const rt = h.runtime({
   async afterWork(_address, _actionId, _epoch, scope) {
    calls.push(scope);
    return calls.length === 1 ? "held" : "delivered";
   }
  });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  const saved = (await h.db.get<{ obligations: Record<string, { tokenId: string }> }>(path))!.obligations["finished"]!;
  expect(saved.tokenId).not.toBe(tokenId);
  expect(saved).toMatchObject({ fingerprint: "finished", authorizedEpoch: first, releaseHoldId: first, dueAtMs: INITIAL, failures: 0 });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(calls).toEqual([undefined]);
  expect((await h.db.get<{ obligations: Record<string, unknown> }>(path))!.obligations["finished"]).toEqual(saved);

  const second = randomUUID();
  await h.db.transaction(async (tx) => {
   tx.set(studioResumeHoldPath(a), released(a, second));
   tx.create(studioResumeActPath(a, second), { ...manifest(a, second), afterWork: [{ actionId: "finished", tokenId: saved.tokenId, fingerprint: "finished" }] });
  });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(calls[1]?.source).toEqual({ kind: "after_work", actionId: "finished", tokenId: saved.tokenId });
  expect(await h.db.get(path)).toBeNull();
 });

 test("renderer follow-on stays held, re-arms without retry, and needs the next exact release", async () => {
  const h = harness(), a = address("renderer-follow-on"), first = randomUUID();
  const path = `${hostedProductionPath(a.accountId, a.productionId)}/studioWork/afterWork`, tokenId = randomUUID();
  const source = { logicalStepId: "shot/SH01/still/1", actionId: "original", inputDigest: RELEASE_NEXT };
  await production(h, a);
  await enqueue(h, a, [
   {
    ...action(a, "original", "studio.generate"), status: "succeeded",
    payload: { mode: "transform", logicalStepId: source.logicalStepId, inputDigest: source.inputDigest },
    result: { outcome: "held", reason: "renderer_unavailable" }
   },
   {
    ...action(a, "retry", "studio.generate"), status: "succeeded", authorizedEpoch: first, releaseHoldId: first,
    studioRendererSource: source, payload: { mode: "transform", logicalStepId: source.logicalStepId, inputDigest: source.inputDigest }
   },
  ]);
  const original = { tokenId, dueAtMs: INITIAL, failures: 2, fingerprint: "retry", authorizedEpoch: first, releaseHoldId: first };
  await h.db.transaction(async (tx) => {
   tx.set(path, { format: "studio-after-work-v3", obligations: { retry: original } });
   tx.set(studioResumeHoldPath(a), released(a, first));
   tx.create(studioResumeActPath(a, first), { ...manifest(a, first), rendererWaits: [source] });
  });
  let calls = 0;
  const rt = h.runtime({
   async afterWork(_address, _id, _epoch, scope) {
    expect(scope?.source.kind).toBe("after_work");
    return ++calls === 1 ? "held" : "delivered";
   }
  });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(calls).toBe(0);
  expect(await h.db.get(path)).toEqual({ format: "studio-after-work-v3", obligations: { retry: original } });

  const second = randomUUID();
  await h.db.transaction(async (tx) => {
   tx.set(studioResumeHoldPath(a), released(a, second));
   tx.create(studioResumeActPath(a, second), { ...manifest(a, second), afterWork: [{ actionId: "retry", tokenId, fingerprint: "retry" }] });
  });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  const rearmed = (await h.db.get<{ obligations: Record<string, typeof original> }>(path))!.obligations["retry"]!;
  expect(rearmed.tokenId).not.toBe(tokenId);
  expect(rearmed).toMatchObject({ dueAtMs: INITIAL, failures: 0, fingerprint: "retry", authorizedEpoch: first, releaseHoldId: first });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(calls).toBe(1);
  expect((await h.db.get<{ obligations: Record<string, typeof original> }>(path))!.obligations["retry"]).toEqual(rearmed);

  const third = randomUUID();
  await h.db.transaction(async (tx) => {
   tx.set(studioResumeHoldPath(a), released(a, third));
   tx.create(studioResumeActPath(a, third), { ...manifest(a, third), afterWork: [{ actionId: "retry", tokenId: rearmed.tokenId, fingerprint: "retry" }] });
  });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(calls).toBe(2);
  expect(await h.db.get(path)).toBeNull();
 });

 test("journal recovery selects exact retained tokens and independently accepted post-release acts", async () => {
  const h = harness(), a = address("scoped-journal"), holdId = randomUUID();
  await production(h, a);
  const acts = ["reviewed", "other", "fresh"].map((callId) => ({ kind: "stage_call" as const, stageId: "brief" as const, callId }));
  const tokens = acts.map((act) => ({ key: studioDigest(act), tokenId: randomUUID() }));
  await h.db.transaction(async (tx) => {
   await markStudioOpenWork(tx, a, INITIAL);
   tx.set(studioActJournalPath(a), {
    format: "studio-act-journal-v1", entries: Object.fromEntries(acts.map((act, i) => [
     tokens[i]!.key, { ...tokens[i], act, dueAtMs: INITIAL, failures: 0, ...(i === 2 ? { authorizedEpoch: holdId } : {}) },
    ]))
   });
   tx.set(studioResumeHoldPath(a), released(a, holdId));
   tx.create(studioResumeActPath(a, holdId), { ...manifest(a, holdId), journal: [tokens[0]] });
  });
  const delivered: string[] = [];
  await nudgeStudioWork(h.runtime({ async deliverJournalAct(_address, token) { delivered.push(token.tokenId); return "delivered"; } }), a, { budgetMs: 10_000 });
  expect(delivered.sort()).toEqual([tokens[0]!.tokenId, tokens[2]!.tokenId].sort());
  expect(await readStudioOpenWork(h.db)).toHaveLength(1);
 });

 test("a bounded retirement scan keeps wake and discovery until its cursor is drained", async () => {
  const h = harness(), a = address("retirement-pages"), holdId = randomUUID();
  await production(h, a);
  await h.db.transaction(async (tx) => {
   await markStudioOpenWork(tx, a, INITIAL);
   tx.set(studioResumeHoldPath(a), released(a, holdId));
   tx.create(studioResumeActPath(a, holdId), manifest(a, holdId));
  });
  let pages = 0, launches = 0;
  const rt = h.runtime({
   async retireAgentReads(_address, epoch, after) {
    expect(epoch).toBe(holdId);
    expect(after).toBe(pages === 0 ? undefined : `work_${pages.toString(16).padStart(64, "0")}`);
    pages++;
    return { retired: 0, nextCursor: pages <= 10 ? `work_${pages.toString(16).padStart(64, "0")}` : null };
   },
   async dispatchAgentWork() { launches++; return { ok: true }; },
  });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(pages).toBe(10);
  expect(await h.db.get<StudioResumeHold>(studioResumeHoldPath(a))).toMatchObject({ wake: "pending" });
  expect(await readStudioOpenWork(h.db)).toHaveLength(1);
  await nudgeStudioWork({ ...rt, workerId: "restarted-sweep" }, a, { budgetMs: 10_000 });
  expect(pages).toBe(11);
  expect(launches).toBe(0);
  expect(await h.db.get<StudioResumeHold>(studioResumeHoldPath(a))).toMatchObject({ wake: "done" });
  expect(await readStudioOpenWork(h.db)).toEqual([]);
 });

 test("lost launches retry the same ticket, and a runner dying before claim does not lose queued work", async () => {
  const h = harness(), a = address("resume-launch"), holdId = randomUUID(), indexPath = agentWorkIndexPath(a);
  const work = { ...workFixture, productionId: a.productionId, startedBy: { ...workFixture.startedBy, person: { kind: "person", accountId: a.accountId } } };
  await production(h, a);
  await h.db.transaction(async (tx) => {
   await markStudioOpenWork(tx, a, INITIAL);
   tx.set(studioResumeHoldPath(a), released(a, holdId));
   tx.create(studioResumeActPath(a, holdId), { ...manifest(a, holdId), agentWork: [{ workId: work.workId, inputBindingDigest: work.inputBindingDigest, executor: "studio" }] });
   tx.set(agentExecutorPath(a.accountId), { schemaVersion: 1, revision: 1, executor: "studio", setAt: new Date(INITIAL).toISOString(), setBy: { kind: "person", accountId: a.accountId } });
   tx.set(agentWorkPath(a, work.workId), work);
   tx.set(indexPath, { schemaVersion: 1, format: "studio-agent-work-index-v1", open: [{ workId: work.workId, stageId: "pages", kind: "make", executor: null, state: "queued" }], runner: null });
   tx.set(agentWorkOpenPath(a.accountId), { schemaVersion: 1, format: "studio-agent-work-open-v1", items: [{ productionId: a.productionId, workId: work.workId }] });
  });
  const tickets: { attemptId: string; epoch: string | null }[] = [];
  const agentRuntime: StudioRuntime = {
   db: h.db, clock: h.clock, leaseMs: 60_000, maxClockSkewMs: 0, isProven: () => false,
   interpreter: null, agentReadiness: fixedAgentReadiness(),
   workDispatcher: {
    async dispatch(_address, permit) {
     await permit.authorize();
     tickets.push({ attemptId: permit.attemptId, epoch: permit.epoch });
     if (tickets.length === 1) throw new Error("response lost after request accepted");
    }
   },
  };
  const rt = h.runtime({ dispatchAgentWork: (target, epoch) => requestAgentWorkDispatch(agentRuntime, target, epoch) });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  const first = (await readAgentWorkIndex(h.db, a)).launch!;
  expect(tickets).toHaveLength(1);
  expect(first.state).toBe("failed");
  expect(await h.db.get<StudioResumeHold>(studioResumeHoldPath(a))).toMatchObject({ wake: "pending" });
  expect(await readStudioOpenWork(h.db)).toHaveLength(1);
  h.setNow(first.nextAttemptAtMs! - 1);
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(tickets).toHaveLength(1);
  h.setNow(first.nextAttemptAtMs!);
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  const second = (await readAgentWorkIndex(h.db, a)).launch!;
  expect(tickets).toHaveLength(2);
  expect(second.attemptId).toBe(first.attemptId);
  expect(second.sendPermit?.nonce).not.toBe(first.sendPermit?.nonce);
  expect(await h.db.get<StudioResumeHold>(studioResumeHoldPath(a))).toMatchObject({ wake: "done" });
  const runner = await claimAgentRunner(agentRuntime, a, tickets[0]!);
  expect(runner).not.toBeNull();
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(tickets).toHaveLength(2);
  expect(await clearStudioOpenWork(h.db, a, holdId)).toBe(false);
  expect(await readStudioOpenWork(h.db)).toHaveLength(1);
  // The runner exits without claiming the queued item. Expiry must launch a new ticket.
  h.setNow(runner!.expiresAtMs + 1);
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(tickets).toHaveLength(3);
  expect(tickets[2]!.attemptId).not.toBe(first.attemptId);
  expect(await claimAgentRunner(agentRuntime, a, tickets[0]!)).toBeNull();
  const nextHold = randomUUID();
  await h.db.transaction(async (tx) => {
   tx.set(studioResumeHoldPath(a), released(a, nextHold));
   tx.create(studioResumeActPath(a, nextHold), manifest(a, nextHold));
  });
  expect(await claimAgentRunner(agentRuntime, a, tickets[2]!)).toBeNull();
  expect(await readStudioOpenWork(h.db)).toHaveLength(1);
 });

 test("a pause between action discovery and after-work arming causes no sweep writes", async () => {
  const h = harness(), a = address("pause-after-discovery"), holdId = randomUUID(), actionPath = hostedActionPath(a.accountId, "pending");
  const obligationPath = `${hostedProductionPath(a.accountId, a.productionId)}/studioWork/afterWork`;
  await production(h, a);
  await enqueue(h, a, [action(a, "pending", "studio.media")]);
  const originalAction = await h.db.get(actionPath), originalIndex = await readStudioOpenWork(h.db);
  let intercepted = false, writes = 0;
  const db: StateDatabase = {
   get: (path) => h.db.get(path),
   async listActions(key, productionId) {
    const actions = await h.db.listActions(key, productionId);
    if (!intercepted) {
     intercepted = true;
     await h.db.transaction(async (tx) => tx.set(studioResumeHoldPath(a), held(a, holdId)));
    }
    return actions;
   },
   transaction: (body) => h.db.transaction((tx) => body({
    get: tx.get,
    create<T>(path: string, value: T) { writes++; tx.create(path, value); },
    set<T>(path: string, value: T) { writes++; tx.set(path, value); },
    delete(path: string) { writes++; tx.delete(path); },
   })),
  };
  await nudgeStudioWork(h.runtime({ db }), a, { budgetMs: 10_000 });
  expect(intercepted).toBe(true);
  expect(writes).toBe(0);
  expect(h.calls).toEqual([]);
  expect(await h.db.get(actionPath)).toEqual(originalAction);
  expect(await h.db.get(obligationPath)).toBeNull();
  expect(await readStudioOpenWork(h.db)).toEqual(originalIndex);
 });

 test("a declined gate claim stays pending until the reviewed action is terminal", async () => {
  const h = harness(), a = address("resume-gate"), holdId = randomUUID();
  await production(h, a);
  await enqueue(h, a, [{ ...action(a, "gate", "studio.gate"), payload: { format: STUDIO_GATE_ACTION_FORMAT, authority: "instrument", cost: "free" } }]);
  await h.db.transaction(async (tx) => {
   tx.set(studioResumeHoldPath(a), released(a, holdId));
   tx.create(studioResumeActPath(a, holdId), manifest(a, holdId, [{ actionId: "gate", fingerprint: "gate" }]));
  });
  let gates = 0, acts = 0;
  const rt = h.runtime({
   async resumeGates(target, reviewed, epoch, untilMs) {
    expect(epoch).toBe(holdId);
    expect(untilMs).toBe(h.clock() + 10_000);
    expect(reviewed).toEqual([{ actionId: "gate", fingerprint: "gate" }]);
    if (++gates > 1) await finishAction(h.db, target, "gate");
   },
   async deliverJournalAct() { acts++; return "delivered"; },
  });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(await h.db.get<StudioResumeHold>(studioResumeHoldPath(a))).toMatchObject({ wake: "pending" });
  expect(await readStudioOpenWork(h.db)).toHaveLength(1);
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect({ gates, acts }).toEqual({ gates: 2, acts: 0 });
  expect(await h.db.get<StudioResumeHold>(studioResumeHoldPath(a))).toMatchObject({ wake: "done" });
 });

 test("a terminal failed reviewed gate is acknowledged without attempting another claim", async () => {
  const h = harness(), a = address("failed-gate"), holdId = randomUUID();
  await production(h, a);
  await enqueue(h, a, [{ ...action(a, "gate", "studio.gate"), status: "failed", result: { outcome: "failed", reason: "gate execution failed" }, payload: { format: STUDIO_GATE_ACTION_FORMAT, authority: "instrument", cost: "free" } }]);
  await h.db.transaction(async (tx) => {
   tx.set(studioResumeHoldPath(a), released(a, holdId));
   tx.create(studioResumeActPath(a, holdId), manifest(a, holdId, [{ actionId: "gate", fingerprint: "gate" }]));
  });
  let calls = 0;
  await nudgeStudioWork(h.runtime({ async resumeGates() { calls++; } }), a, { budgetMs: 10_000 });
  expect(calls).toBe(0);
  expect(await h.db.get<StudioResumeHold>(studioResumeHoldPath(a))).toMatchObject({ wake: "done" });
 });

 for (const outcome of ["deferred", "error"] as const) {
  test(`a ${outcome} agent launch keeps the wake pending while reviewed gates can finish`, async () => {
   const h = harness(), a = address(`launch-${outcome}`), holdId = randomUUID();
   const work = { ...workFixture, productionId: a.productionId, startedBy: { ...workFixture.startedBy, person: { kind: "person", accountId: a.accountId } } };
   await production(h, a);
   await enqueue(h, a, [{ ...action(a, "gate", "studio.gate"), payload: { format: STUDIO_GATE_ACTION_FORMAT, authority: "instrument", cost: "free" } }]);
   await h.db.transaction(async (tx) => {
    tx.set(studioResumeHoldPath(a), released(a, holdId));
    tx.create(studioResumeActPath(a, holdId), { ...manifest(a, holdId, [{ actionId: "gate", fingerprint: "gate" }]), agentWork: [{ workId: work.workId, inputBindingDigest: work.inputBindingDigest, executor: "studio" }] });
    tx.set(agentExecutorPath(a.accountId), { schemaVersion: 1, revision: 1, executor: "studio", setAt: new Date(INITIAL).toISOString(), setBy: { kind: "person", accountId: a.accountId } });
    tx.set(agentWorkPath(a, work.workId), work);
    tx.set(agentWorkIndexPath(a), { schemaVersion: 1, format: "studio-agent-work-index-v1", open: [{ workId: work.workId, stageId: "pages", kind: "make", executor: null, state: "queued" }], runner: null });
    tx.set(agentWorkOpenPath(a.accountId), { schemaVersion: 1, format: "studio-agent-work-open-v1", items: [{ productionId: a.productionId, workId: work.workId }] });
   });
   let launches = 0, gates = 0;
   const rt = h.runtime({
    async dispatchAgentWork() {
     if (++launches > 1) return { ok: true };
     const error = new Error("Cloud Run job refused (503)");
     return outcome === "deferred" ? { ok: false, deferred: true, error } : { ok: false, error };
    },
    async resumeGates(target) { gates++; await finishAction(h.db, target, "gate"); },
   });
   await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
   expect(gates).toBe(1);
   expect(await h.db.get<StudioResumeHold>(studioResumeHoldPath(a))).toMatchObject({ wake: "pending" });
   expect(await readStudioOpenWork(h.db)).toHaveLength(1);
   expect(h.logs.some((line) => line.includes("Cloud Run job refused (503)"))).toBe(outcome === "error");
   await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
   expect({ launches, gates }).toEqual({ launches: 2, gates: 1 });
   expect(await h.db.get<StudioResumeHold>(studioResumeHoldPath(a))).toMatchObject({ wake: "done" });
   expect(await readStudioOpenWork(h.db)).toHaveLength(1);
  });
 }

 for (const problem of ["missing", "malformed", "digest", "fingerprint", "old"] as const) {
  test(`a ${problem} Resume manifest cannot authorize a generic gate scan`, async () => {
   const h = harness(), a = address(`manifest-${problem}`), holdId = randomUUID();
   await production(h, a);
   await enqueue(h, a, [{ ...action(a, "gate", "studio.gate"), payload: { format: STUDIO_GATE_ACTION_FORMAT, authority: "instrument", cost: "free" } }]);
   await h.db.transaction(async (tx) => {
    tx.set(studioResumeHoldPath(a), released(a, holdId));
    if (problem === "malformed") tx.create(studioResumeActPath(a, holdId), { ...manifest(a, holdId), instrumentGates: null });
    if (problem === "digest") tx.create(studioResumeActPath(a, holdId), { ...manifest(a, holdId), previewDigest: RELEASE_NEXT });
    if (problem === "fingerprint") tx.create(studioResumeActPath(a, holdId), manifest(a, holdId, [{ actionId: "gate", fingerprint: "different" }]));
    if (problem === "old") tx.create(studioResumeActPath(a, holdId), {
     format: "studio-resume-act-v1", act: "resume", holdId, previewDigest: RELEASE,
     at: new Date(INITIAL).toISOString(), by: { kind: "person", accountId: a.accountId }, instrumentGates: [{ actionId: "gate", fingerprint: "gate" }],
    });
   });
   let runs = 0;
   await nudgeStudioWork(h.runtime({ async resumeGates() { runs++; } }), a, { budgetMs: 10_000 });
   expect(runs).toBe(0);
   expect(await h.db.get<StudioResumeHold>(studioResumeHoldPath(a))).toMatchObject({ wake: "pending" });
   expect(await readStudioOpenWork(h.db)).toHaveLength(1);
   expect(h.logs.some((line) => line.includes(problem === "fingerprint" ? "resume wake" : "studio work failed"))).toBe(true);
  });
 }

 test("the deadline keeps even a completed gate wake discoverable for a later pass", async () => {
  const h = harness(), a = address("gate-deadline"), holdId = randomUUID();
  await production(h, a);
  await enqueue(h, a, [{ ...action(a, "gate", "studio.gate"), payload: { format: STUDIO_GATE_ACTION_FORMAT, authority: "instrument", cost: "free" } }]);
  await h.db.transaction(async (tx) => {
   tx.set(studioResumeHoldPath(a), released(a, holdId));
   tx.create(studioResumeActPath(a, holdId), manifest(a, holdId, [{ actionId: "gate", fingerprint: "gate" }]));
  });
  const rt = h.runtime({
   async resumeGates(target, _gates, _epoch, untilMs) {
    await finishAction(h.db, target, "gate");
    h.setNow(untilMs);
   }
  });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(await h.db.get<StudioResumeHold>(studioResumeHoldPath(a))).toMatchObject({ wake: "pending" });
  expect(await readStudioOpenWork(h.db)).toHaveLength(1);
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(await h.db.get<StudioResumeHold>(studioResumeHoldPath(a))).toMatchObject({ wake: "done" });
 });

 test("a transient wake failure cannot acknowledge its reviewed gate", async () => {
  const h = harness(), a = address("gate-transient"), holdId = randomUUID();
  await production(h, a);
  await enqueue(h, a, [{ ...action(a, "gate", "studio.gate"), payload: { format: STUDIO_GATE_ACTION_FORMAT, authority: "instrument", cost: "free" } }]);
  await h.db.transaction(async (tx) => {
   tx.set(studioResumeHoldPath(a), released(a, holdId));
   tx.create(studioResumeActPath(a, holdId), manifest(a, holdId, [{ actionId: "gate", fingerprint: "gate" }]));
  });
  let calls = 0;
  const rt = h.runtime({
   async resumeGates(target) {
    if (++calls === 1) throw new Error("temporary store failure");
    await finishAction(h.db, target, "gate");
   }
  });
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(await h.db.get<StudioResumeHold>(studioResumeHoldPath(a))).toMatchObject({ wake: "pending" });
  expect(await readStudioOpenWork(h.db)).toHaveLength(1);
  await nudgeStudioWork(rt, a, { budgetMs: 10_000 });
  expect(calls).toBe(2);
  expect(await h.db.get<StudioResumeHold>(studioResumeHoldPath(a))).toMatchObject({ wake: "done" });
 });

 test("connected queued work retains discovery outside Resume and never launches a hosted job", async () => {
  const h = harness(), a = address("connected-index");
  const work = { ...workFixture, productionId: a.productionId, startedBy: { ...workFixture.startedBy, person: { kind: "person", accountId: a.accountId } } };
  await production(h, a);
  await h.db.transaction(async (tx) => {
   await markStudioOpenWork(tx, a, INITIAL);
   tx.set(agentExecutorPath(a.accountId), { schemaVersion: 1, revision: 1, executor: "assistant", setAt: new Date(INITIAL).toISOString(), setBy: { kind: "person", accountId: a.accountId } });
   tx.set(agentWorkPath(a, work.workId), work);
   tx.set(agentWorkIndexPath(a), { schemaVersion: 1, format: "studio-agent-work-index-v1", open: [{ workId: work.workId, stageId: "pages", kind: "make", executor: null, state: "queued" }], runner: null });
   tx.set(agentWorkOpenPath(a.accountId), { schemaVersion: 1, format: "studio-agent-work-open-v1", items: [{ productionId: a.productionId, workId: work.workId }] });
  });
  let launches = 0;
  await nudgeStudioWork(h.runtime({ async dispatchAgentWork() { launches++; return { ok: true }; } }), a, { budgetMs: 10_000 });
  expect(launches).toBe(0);
  expect(await clearStudioOpenWork(h.db, a)).toBe(false);
  expect(await readStudioOpenWork(h.db)).toHaveLength(1);
 });

 for (const executor of ["studio", "assistant"] as const) {
  test(`expired running work follows the ${executor} executor after release`, async () => {
   const h = harness(), a = address(`expired-${executor}`), holdId = randomUUID();
   const work = {
    ...workFixture, productionId: a.productionId, startedBy: { ...workFixture.startedBy, person: { kind: "person", accountId: a.accountId } },
    state: "running", executor: "studio", lease: { owner: "old-worker", claimId: "old-claim", epoch: 1, expiresAtMs: INITIAL - 1 },
   };
   await production(h, a);
   await h.db.transaction(async (tx) => {
    await markStudioOpenWork(tx, a, INITIAL);
    tx.set(studioResumeHoldPath(a), released(a, holdId));
    tx.create(studioResumeActPath(a, holdId), manifest(a, holdId));
    tx.set(agentExecutorPath(a.accountId), { schemaVersion: 1, revision: 1, executor, setAt: new Date(INITIAL).toISOString(), setBy: { kind: "person", accountId: a.accountId } });
    tx.set(agentWorkPath(a, work.workId), work);
    tx.set(agentWorkIndexPath(a), { schemaVersion: 1, format: "studio-agent-work-index-v1", open: [{ workId: work.workId, stageId: "pages", kind: "make", executor: "studio", state: "running" }], runner: null });
    tx.set(agentWorkOpenPath(a.accountId), { schemaVersion: 1, format: "studio-agent-work-open-v1", items: [{ productionId: a.productionId, workId: work.workId }] });
   });
   let launches = 0;
   await nudgeStudioWork(h.runtime({ async dispatchAgentWork() { launches++; return { ok: false, deferred: true, error: new Error("deferred") }; } }), a, { budgetMs: 10_000 });
   expect(launches).toBe(executor === "studio" ? 1 : 0);
   expect(await h.db.get<StudioResumeHold>(studioResumeHoldPath(a))).toMatchObject({ wake: executor === "studio" ? "pending" : "done" });
   expect(await readStudioOpenWork(h.db)).toHaveLength(1);
   expect(await h.db.get(agentWorkPath(a, work.workId))).toEqual(work);
  });
 }
});

// ---- Round 3: the deploy generation fences the release refresh -------------------------------------------------------------------------

describe("the release refresh and the deploy generation", () => {
 const REVISION = "0123456789abcdef0123456789abcdef01234567";
 const identityOf = (run: string) => ({ database: "projects/p/databases/studio", sourceRevision: REVISION, rolloutId: `c${REVISION.slice(0, 12)}-${run}-1` });
 const deployed = (db: MemoryStateDatabase, run: string) => db.transaction(async (tx) => tx.set(STUDIO_DEPLOY_GENERATION_PATH, buildStudioDeployGeneration({ deployRunId: run, attempt: "1", at: "2026-11-30T10:00:00.000Z" })));
 const KEY = RELEASE.slice(7);
 const cursorPath = `studioReleaseRefresh/${KEY}`;
 const markerOf = (a: StudioAddress) => `${hostedProductionPath(a.accountId, a.productionId)}/releaseRefresh/${KEY}`;
 /** A runtime that refreshes through the real fence, as the process that was started from run `run`. */
 const fencedAs = (h: Harness, run: string, overrides: TestRuntimeOverrides = {}) => h.runtime({
  refreshFence: studioRolloutFenceOf({ db: h.db, identity: identityOf(run) }),
  async accountsPage(after) { return after === null ? ["account"] : []; },
  async productions() { return ["p1", "p2"]; },
  async refreshChecks(_db, item) { h.calls.push(`refresh:${item.productionId}`); },
  ...overrides,
 });

 test("[R3-14] a process the deploy generation does not name refreshes nothing and gives ordinary work the whole budget", async () => {
  const h = harness(), a = address("busy");
  await production(h, a);
  await enqueue(h, a, [action(a, "one", "studio.media")]);
  await deployed(h.db, "701");
  let workUntil = -1;
  const result = await sweepStudioWork(fencedAs(h, "700", { async stepMedia(_a, _id, untilMs) { workUntil = untilMs; return "nothing"; } }), { budgetMs: 45_000 });
  // The window a refresh would have kept is not kept: nothing will use it.
  expect(workUntil).toBe(INITIAL + 45_000);
  expect(result.refresh).toEqual({ state: "superseded", refreshed: 0, failed: 0 });
  expect(h.logs).toContain(`studio work sweep: 1 productions, 1 steps, 0 settled, 0 refreshed, release ${KEY}, scan superseded`);
  expect(h.calls.filter((call) => call.startsWith("refresh:"))).toEqual([]);
  expect(await h.db.get(cursorPath)).toBeNull();
  expect(await h.db.get(markerOf(address("p1")))).toBeNull();
  // The same process under the generation that does name it refreshes as before.
  await deployed(h.db, "700");
  const current = await sweepStudioWork(fencedAs(h, "700"), { budgetMs: 45_000 });
  expect(current.refresh).toEqual({ state: "complete", refreshed: 2, failed: 0 });
 });

 test("[R3-15] a deploy mid-scan stops the scan at its next write: the production in hand gets no marker and the next is not scanned", async () => {
  const h = harness();
  await deployed(h.db, "700");
  const first = address("p1", "account"), second = address("p2", "account");
  await production(h, first); await production(h, second);
  let deployedNow = false;
  // After the first production's marker commits, a later deploy writes its generation: the sweep's next write is refused.
  const watching: StateDatabase = {
   get: (path) => h.db.get(path),
   listActions: (key, id) => h.db.listActions(key, id),
   async transaction(body) {
    const done = await h.db.transaction(body);
    if (!deployedNow && await h.db.get(markerOf(first)) !== null) { deployedNow = true; await deployed(h.db, "701"); }
    return done;
   },
  };
  const result = await sweepStudioWork(fencedAs(h, "700", { db: watching, refreshFence: studioRolloutFenceOf({ db: h.db, identity: identityOf("700") }) }), { budgetMs: 45_000 });
  expect(deployedNow).toBe(true);
  expect(result.refresh.state).toBe("superseded");
  // The generation is read before each port call: the second production's port is never called.
  expect(h.calls.filter((call) => call.startsWith("refresh:"))).toEqual(["refresh:p1"]);
  expect(await h.db.get(markerOf(first))).toMatchObject({ state: "done" });
  expect(await h.db.get(markerOf(second))).toBeNull();
  expect(h.logs.at(-1)).toBe(`studio work sweep: 0 productions, 0 steps, 0 settled, 1 refreshed, release ${KEY}, scan superseded`);
 });

 test("[R3-15] a port that finds the process superseded stops the scan with no marker for the production in hand", async () => {
  const h = harness();
  await deployed(h.db, "700");
  const rt = fencedAs(h, "700", {
   async refreshChecks(db, item) {
    h.calls.push(`refresh:${item.productionId}`);
    // The port's own first write, on the database it was handed, after a later deploy: refused before it commits anything.
    await deployed(h.db, "701");
    await db.transaction(async (tx) => tx.set("refresh/fixture", { at: item.productionId }));
   },
  });
  const result = await refreshStudioReleases(rt, { untilMs: INITIAL + 20_000 });
  expect(result).toEqual({ state: "superseded", refreshed: 0, failed: 0 });
  expect(h.calls.filter((call) => call.startsWith("refresh:"))).toEqual(["refresh:p1"]);
  expect(await h.db.get("refresh/fixture")).toBeNull();
  expect(await h.db.get(markerOf(address("p1")))).toBeNull();
  expect(await h.db.get(markerOf(address("p2")))).toBeNull();
 });

 test("[R3-17] a scan already complete is reported complete without a second read of its cursor, though ordinary work ran the clock to the deadline", async () => {
  const h = harness(), a = address("quiet");
  await production(h, a);
  await enqueue(h, a, [action(a, "one", "studio.media")]);
  expect(await refreshStudioReleases(h.runtime({ async accountsPage(after) { return after === null ? ["account"] : []; }, async productions() { return ["p1"]; }, async refreshChecks() { }, }), { untilMs: INITIAL + 20_000 })).toMatchObject({ state: "complete" });
  let cursorReads = 0;
  const counting: StateDatabase = {
   get: (path) => { if (path === cursorPath) cursorReads++; return h.db.get(path); },
   listActions: (key, id) => h.db.listActions(key, id),
   transaction: (body) => h.db.transaction(body),
  };
  const rt = h.runtime({ db: counting, async accountsPage(after) { return after === null ? ["account"] : []; }, async productions() { return ["p1"]; }, async refreshChecks() { }, async stepMedia() { h.setNow(INITIAL + 45_000); return "sent"; } });
  const result = await sweepStudioWork(rt, { budgetMs: 45_000 });
  expect(result.refresh).toEqual({ state: "complete", refreshed: 0, failed: 0 });
  expect(h.logs.at(-1)).toBe(`studio work sweep: 1 productions, 1 steps, 0 settled, release ${KEY}, scan complete`.replace(", release", ", 0 refreshed, release"));
  expect(cursorReads).toBe(1);
 });

 test("[R3-18] an account page that uses the window before the cursor moves reports scan skipped, and leaves the cursor as it found it", async () => {
  const h = harness();
  // A partial scan: account a was refreshed, then the clock ran out.
  const partial = h.runtime({
   async accountsPage(after) { return ["a", "b"].filter((id) => after === null || id > after); },
   async productions() { return ["p1"]; },
   async refreshChecks(_db, item) { if (item.accountId === "a") h.setNow(INITIAL + 20_000); },
  });
  expect((await refreshStudioReleases(partial, { untilMs: INITIAL + 20_000 })).state).toBe("partial");
  h.setNow(INITIAL);
  const before = await h.db.get(cursorPath);
  expect(before).toMatchObject({ accountAfter: "a", complete: false });
  // The next sweep reads its page, and the page takes the rest of the budget: the cursor has not moved.
  const slow = h.runtime({
   async accountsPage(after) { h.setNow(INITIAL + 45_000); return ["a", "b"].filter((id) => after === null || id > after); },
   async productions() { return ["p1"]; },
   async refreshChecks() { },
  });
  const result = await sweepStudioWork(slow, { budgetMs: 45_000 });
  expect(result.refresh.state).toBe("partial");
  expect(h.logs.at(-1)).toBe(`studio work sweep: 0 productions, 0 steps, 0 settled, 0 refreshed, release ${KEY}, scan skipped`);
  expect(await h.db.get(cursorPath)).toEqual(before);
 });

 // Finding 5: the live feed's own write after each commit goes through the same fence as the commit.
 for (const redeployed of [false, true]) {
  test(`[R4-5] the live-feed write that follows a refresh commit ${redeployed ? "is refused when a deploy landed between the commit and it" : "is written while the process is current"}`, async () => {
   const h = harness();
   await deployed(h.db, "700");
   const first = address("p1", "account"), second = address("p2", "account");
   await production(h, first); await production(h, second);
   let deployedNow = false;
   // The store under the feed: after the first production's marker commits, a later deploy writes its generation, before the feed's own follow-up transaction.
   const inner: StateDatabase = {
    get: (path) => h.db.get(path),
    listActions: (key, id) => h.db.listActions(key, id),
    async transaction(body) {
     const done = await h.db.transaction(body);
     if (redeployed && !deployedNow && await h.db.get(markerOf(first)) !== null) { deployedNow = true; await deployed(h.db, "701"); }
     return done;
    },
   };
   const live = withStudioLiveFeed(inner, { clock: h.clock });
   const logged = console.log;
   console.log = () => undefined;
   try { await sweepStudioWork(fencedAs(h, "700", { db: live }), { budgetMs: 45_000 }); } finally { console.log = logged; }
   await live.flushLive();
   expect(deployedNow).toBe(redeployed);
   expect(await h.db.get(markerOf(first))).toMatchObject({ state: "done" });
   // The feed entry names the production's change: written when current, never after a later deploy.
   expect((await h.db.get(studioLiveHeadPath(first))) !== null).toBe(!redeployed);
  });
 }

 // A production that is paused, archived or resumed (under a work epoch) waits for its owner: it is counted apart and does not hold the scan open.
 test("[R4-4] paused and archived productions in the index are counted as waiting for their owner, and the scan completes with them present", async () => {
  const h = harness();
  const active = address("p1"), paused = address("p2"), archived = address("p3");
  for (const a of [active, paused, archived]) await production(h, a);
  const hold = (a: StudioAddress, holdId: string) => ({ format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: new Date(INITIAL).toISOString(), archivedBy: { kind: "person" as const, accountId: a.accountId }, source: { kind: "archive_act" as const, id: `archive-${holdId}` }, state: "held" as const });
  await h.db.transaction(async (tx) => {
   const pausedHold = hold(paused, randomUUID()), archivedHold = hold(archived, randomUUID());
   tx.set(studioResumeHoldPath(paused), pausedHold);
   tx.set(studioResumeHoldPath(archived), archivedHold);
   tx.set(studioArchivedPath(archived.accountId), { format: "studio-archived-v1", productions: [{ productionId: archived.productionId, archivedAt: archivedHold.archivedAt, archivedBy: archivedHold.archivedBy, holdId: archivedHold.holdId }] });
  });
  const rt = h.runtime({
   async accountsPage(after) { return after === null ? ["account"] : []; },
   async productions() { return ["p1", "p2", "p3"]; },
   async refreshChecks(_db, item) { h.calls.push(`refresh:${item.productionId}`); },
  });
  const result = await sweepStudioWork(rt, { budgetMs: 45_000 });
  expect(result.refresh).toEqual({ state: "complete", refreshed: 1, failed: 0, waiting: 2 });
  expect(h.logs.at(-1)).toBe(`studio work sweep: 0 productions, 0 steps, 0 settled, 1 refreshed, 2 waiting for owner, release ${KEY}, scan complete`);
  // Only the active production reached the port; the others wait and neither fails nor holds the scan open.
  expect(h.calls.filter((call) => call.startsWith("refresh:"))).toEqual(["refresh:p1"]);
  expect(await h.db.get(markerOf(paused))).toMatchObject({ state: "waiting" });
  expect(await h.db.get(markerOf(archived))).toMatchObject({ state: "waiting" });
  expect(await h.db.get(cursorPath)).toMatchObject({ complete: true, waiting: 2, pending: 0 });
 });

 // A production under a work epoch (paused, archived, or resumed: the epoch never returns to null) waits for its owner and the port is never called for it.
test("[R4-36] paused, archived and resumed productions are marked waiting with no port call, a production with a null epoch is refreshed, and the cursor carries the count the verifier prints", async () => {
 const h = harness();
 const free = address("p1"), paused = address("p2"), archived = address("p3"), resumed = address("p4");
 for (const a of [free, paused, archived, resumed]) await production(h, a);
 const hold = (a: StudioAddress, holdId: string) => ({ format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: new Date(INITIAL).toISOString(), archivedBy: { kind: "person" as const, accountId: a.accountId }, source: { kind: "archive_act" as const, id: `archive-${holdId}` }, state: "held" as const });
 await h.db.transaction(async (tx) => {
  const pausedHold = hold(paused, randomUUID()), archivedHold = hold(archived, randomUUID());
  tx.set(studioResumeHoldPath(paused), pausedHold);
  tx.set(studioResumeHoldPath(archived), archivedHold);
  tx.set(studioArchivedPath(archived.accountId), { format: "studio-archived-v1", productions: [{ productionId: archived.productionId, archivedAt: archivedHold.archivedAt, archivedBy: archivedHold.archivedBy, holdId: archivedHold.holdId }] });
 });
 await resumedHold(h.db, resumed);
 const rt = h.runtime({
  async accountsPage(after) { return after === null ? ["account"] : []; },
  async productions() { return ["p1", "p2", "p3", "p4"]; },
  async refreshChecks(_db, item) { h.calls.push(`refresh:${item.productionId}`); },
 });
 const result = await sweepStudioWork(rt, { budgetMs: 45_000 });
 expect(result.refresh).toEqual({ state: "complete", refreshed: 1, failed: 0, waiting: 3 });
 expect(h.logs.at(-1)).toBe(`studio work sweep: 0 productions, 0 steps, 0 settled, 1 refreshed, 3 waiting for owner, release ${KEY}, scan complete`);
 expect(h.calls.filter((call) => call.startsWith("refresh:"))).toEqual(["refresh:p1"]);
 for (const a of [paused, archived, resumed]) expect(await h.db.get(markerOf(a))).toMatchObject({ state: "waiting", incarnation: "local" });
 expect(await h.db.get(markerOf(free))).toMatchObject({ state: "done" });
 expect(await h.db.get(cursorPath)).toMatchObject({ complete: true, waiting: 3, pending: 0 });
 // A later sweep neither calls the port again nor counts them again.
 const again = await sweepStudioWork(rt, { budgetMs: 45_000 });
 expect(again.refresh).toEqual({ state: "complete", refreshed: 0, failed: 0 });
 expect(h.calls.filter((call) => call.startsWith("refresh:"))).toEqual(["refresh:p1"]);
});

// Final review finding 11: a stored terminal marker keeps its class when the work fence would reclassify the production, so the cursor's counts agree with the markers every cycle.
test("[R4-66] a production already marked owed that is then paused is still counted owed, not waiting, in the next cycle that a pending peer forces", async () => {
 const h = harness();
 const owed = address("p1"), peer = address("p2");
 for (const a of [owed, peer]) await production(h, a);
 const rt = h.runtime({
  async accountsPage(after) { return after === null ? ["account"] : []; },
  async productions() { return ["p1", "p2"]; },
  async refreshChecks(_db, item) {
   h.calls.push(`refresh:${item.productionId}`);
   if (item.productionId === "p1") return { leftOwed: 1 };
   // The peer stays pending in every cycle, so each sweep ends its cycle with work still to come.
   throw new StudioRefreshDeferred();
  },
 });
 const first = await sweepStudioWork(rt, { budgetMs: 45_000 });
 expect(first.refresh.state).toBe("partial");
 expect(await h.db.get(markerOf(owed))).toMatchObject({ state: "owed" });
 // The owner pauses the owed production (a Resume hold puts it under a work epoch); the next cycle visits it again.
 await resumedHold(h.db, owed);
 h.setNow(h.clock() + 10_000);
 const second = await sweepStudioWork(rt, { budgetMs: 45_000 });
 expect(second.refresh.state).toBe("partial");
 expect(h.calls.filter((call) => call === "refresh:p1")).toEqual(["refresh:p1"]);
 expect(await h.db.get(markerOf(owed))).toMatchObject({ state: "owed" });
 // It is counted owed in this cycle, never as waiting for its owner.
 expect(second.refresh.waiting).toBeUndefined();
 expect(h.logs.at(-1)).not.toContain("waiting for owner");
});

// ---- Q2: scan bookkeeping belongs to the release incarnation ---------------------------------------------------------------------------
 const documentsOf = (db: MemoryStateDatabase): string => JSON.stringify([...(db as unknown as { documents: Map<string, unknown> }).documents.entries()]);
 const KEY_B = `sha256:${"b".repeat(64)}`;
 const incarnate = (db: MemoryStateDatabase, releaseKey: string, run: string) =>
  db.transaction(async (tx) => tx.set(STUDIO_RELEASE_INCARNATION_PATH, buildStudioReleaseIncarnation({ releaseKey, deployRunId: run, attempt: "1", at: "2026-11-30T10:00:00.000Z" })));
 /** A runtime whose incarnation is read from the store, as the deployed process's is. */
 const withIncarnation = (h: Harness, overrides: TestRuntimeOverrides = {}) => h.runtime({
  refreshIncarnation: studioReleaseIncarnationOf({ db: h.db }, RELEASE),
  async accountsPage(after) { return after === null ? ["account"] : []; },
  async productions() { return ["p1"]; },
  async refreshChecks(_db, item) { h.calls.push(`refresh:${item.productionId}`); },
  ...overrides,
 });

 test("[R4-32] a deploy that returns to earlier pins reopens the scan: the production is checked again and its marker is overwritten in place", async () => {
  const h = harness(), a = address("p1", "account");
  await production(h, a);
  // Incarnation A: its scan completes.
  await incarnate(h.db, RELEASE, "900");
  expect((await sweepStudioWork(withIncarnation(h), { budgetMs: 45_000 })).refresh).toEqual({ state: "complete", refreshed: 1, failed: 0 });
  expect(await h.db.get(markerOf(a))).toMatchObject({ state: "done", incarnation: "900-1" });
  // Incarnation B moved a pin, and the production changed while B served. A deploys again with A's pins: the recorded incarnation is a new one.
  await incarnate(h.db, KEY_B, "901");
  await incarnate(h.db, RELEASE, "902");
  const before = h.calls.filter((call) => call.startsWith("refresh:")).length;
  const result = await sweepStudioWork(withIncarnation(h), { budgetMs: 45_000 });
  expect(result.refresh).toEqual({ state: "complete", refreshed: 1, failed: 0 });
  expect(h.calls.filter((call) => call.startsWith("refresh:")).length).toBe(before + 1);
  expect(await h.db.get(markerOf(a))).toMatchObject({ state: "done", incarnation: "902-1" });
  expect(await h.db.get(cursorPath)).toMatchObject({ complete: true, incarnation: "902-1" });
 });

 test("[R4-33] a deploy with the same release key keeps the incarnation: the opening reports the scan complete with no reserved window and no reads of the productions", async () => {
  const h = harness(), a = address("busy");
  await production(h, a);
  await enqueue(h, a, [action(a, "one", "studio.media")]);
  await incarnate(h.db, RELEASE, "900");
  await sweepStudioWork(withIncarnation(h, { async productions() { return ["p1"]; } }), { budgetMs: 45_000 });
  expect(await h.db.get(cursorPath)).toMatchObject({ complete: true });
  // A' : the generation moves, the incarnation does not.
  await deployed(h.db, "701");
  let workUntil = -1, productionReads = 0;
  const result = await sweepStudioWork(withIncarnation(h, {
   refreshFence: async () => true,
   async stepMedia(_a, _id, untilMs) { workUntil = untilMs; return "nothing"; },
   async productions() { productionReads++; return ["p1"]; },
  }), { budgetMs: 45_000 });
  expect(result.refresh).toEqual({ state: "complete", refreshed: 0, failed: 0 });
  expect(workUntil).toBe(INITIAL + 45_000);
  expect(productionReads).toBe(0);
 });

 test("[R4-35] a store that is not the memory test store and records no incarnation reports the refresh unavailable and writes nothing", async () => {
  const h = harness();
  await production(h, address("p1", "account"));
  // Not a MemoryStateDatabase: the test seam does not apply, so a missing incarnation document is "none", not "local".
  const plain: StateDatabase = { get: (path) => h.db.get(path), listActions: (key, id) => h.db.listActions(key, id), transaction: (body) => h.db.transaction(body) };
  // A valid generation that names this process, through the real fence: the refresh is refused for the missing incarnation, not by the earlier rollout check.
  await deployed(h.db, "700");
  const before = documentsOf(h.db);
  const result = await sweepStudioWork(h.runtime({
   db: plain, refreshFence: studioRolloutFenceOf({ db: plain, identity: identityOf("700") }), refreshIncarnation: studioReleaseIncarnationOf({ db: plain }, RELEASE),
   async accountsPage(after) { return after === null ? ["account"] : []; }, async productions() { return ["p1"]; },
   async refreshChecks(_db, item) { h.calls.push(`refresh:${item.productionId}`); },
  }), { budgetMs: 45_000 });
  expect(result.refresh).toEqual({ state: "unavailable", refreshed: 0, failed: 0 });
  expect(h.logs.at(-1)).toBe("studio work sweep: 0 productions, 0 steps, 0 settled, release refresh unavailable");
  expect(h.calls.filter((call) => call.startsWith("refresh:"))).toEqual([]);
  expect(documentsOf(h.db)).toBe(before);
 });

 test("[Q2Q3-2] a failed read of the incarnation is not a missing incarnation: the sweep reports the keyed, retryable scan unavailable and writes nothing, and the next sweep refreshes", async () => {
 const h = harness(), a = address("p1", "account");
 await production(h, a);
 await incarnate(h.db, RELEASE, "900");
 let failing = true;
 const read = studioReleaseIncarnationOf({ db: h.db }, RELEASE);
 const flaky = h.runtime({
  refreshIncarnation: async (db) => { if (failing) throw new Error("firestore unavailable"); return read(db); },
  async accountsPage(after) { return after === null ? ["account"] : []; }, async productions() { return ["p1"]; },
  async refreshChecks(_db, item) { h.calls.push(`refresh:${item.productionId}`); },
 });
 const before = documentsOf(h.db);
 const first = await sweepStudioWork(flaky, { budgetMs: 45_000 });
 expect(first.refresh).toEqual({ state: "partial", refreshed: 0, failed: 1 });
 expect(h.logs.at(-1)).toBe(`studio work sweep: 0 productions, 0 steps, 0 settled, 0 refreshed, release ${KEY}, scan unavailable`);
 expect(h.calls).toEqual([]);
 expect(documentsOf(h.db)).toBe(before);
 failing = false;
 expect((await sweepStudioWork(flaky, { budgetMs: 45_000 })).refresh).toEqual({ state: "complete", refreshed: 1, failed: 0 });
 expect(h.logs.at(-1)).toContain("scan complete");
 // A record that is absent is still fail-closed: the unkeyed unavailable line.
 const none = harness();
 await production(none, address("p1", "account"));
 const plain: StateDatabase = { get: (path) => none.db.get(path), listActions: (key, id) => none.db.listActions(key, id), transaction: (body) => none.db.transaction(body) };
 await sweepStudioWork(none.runtime({ db: plain, refreshIncarnation: studioReleaseIncarnationOf({ db: plain }, RELEASE), async accountsPage(after) { return after === null ? ["account"] : []; }, async productions() { return ["p1"]; }, async refreshChecks() { } }), { budgetMs: 45_000 });
 expect(none.logs.at(-1)).toBe("studio work sweep: 0 productions, 0 steps, 0 settled, release refresh unavailable");
});

// Finding 10: a generation that cannot be read is not a current one.
 test("[R4-10] a generation that cannot be read reports the scan unavailable even with a valid completed cursor, and the line says so", async () => {
  const h = harness();
  const a = address("p1", "account");
  await production(h, a);
  const scan = { async accountsPage(after: string | null) { return after === null ? ["account"] : []; }, async productions() { return ["p1"]; }, async refreshChecks() { } };
  // A scan that finished for this release leaves a valid completed cursor.
  expect(await refreshStudioReleases(h.runtime(scan), { untilMs: INITIAL + 20_000 })).toMatchObject({ state: "complete" });
  expect(await h.db.get(cursorPath)).toMatchObject({ complete: true });
  const unreadable = h.runtime({ ...scan, async refreshFence() { throw new Error("the generation could not be read"); } });
  const result = await sweepStudioWork(unreadable, { budgetMs: 45_000 });
  expect(result.refresh).toEqual({ state: "partial", refreshed: 0, failed: 1 });
  expect(h.logs.at(-1)).toBe(`studio work sweep: 0 productions, 0 steps, 0 settled, 0 refreshed, release ${KEY}, scan unavailable`);
  // The same process with a readable generation reports the finished scan.
  expect((await sweepStudioWork(h.runtime(scan), { budgetMs: 45_000 })).refresh.state).toBe("complete");
 });
});

describe("the release refresh opens only for an incarnation the deploy recorded as drained", () => {
 const REVISION = "0123456789abcdef0123456789abcdef01234567";
 const AT = "2026-11-30T10:00:00.000Z";
 const KEY = RELEASE.slice(7);
 const identityOf = (run: string) => ({ database: "projects/p/databases/studio", sourceRevision: REVISION, rolloutId: `c${REVISION.slice(0, 12)}-${run}-1` });
 const documentsOf = (db: MemoryStateDatabase): string => {
  const documents: unknown = Reflect.get(db, "documents");
  if (!(documents instanceof Map)) throw new Error("the memory store has no document map");
  return JSON.stringify([...documents.entries()]);
 };
 const plainOf = (db: MemoryStateDatabase): StateDatabase => ({ get: (path) => db.get(path), listActions: (key, id) => db.listActions(key, id), transaction: (body) => db.transaction(body) });
 /** The deploy's revoke step for run 700: its generation, and the incarnation of RELEASE. */
 const revoked = (db: MemoryStateDatabase) => db.transaction(async (tx) => {
  tx.set(STUDIO_DEPLOY_GENERATION_PATH, buildStudioDeployGeneration({ deployRunId: "700", attempt: "1", at: AT }));
  tx.set(STUDIO_RELEASE_INCARNATION_PATH, buildStudioReleaseIncarnation({ releaseKey: RELEASE, deployRunId: "700", attempt: "1", at: AT }));
 });
 const drained = (db: MemoryStateDatabase, incarnation: string) => db.transaction(async (tx) => tx.set(STUDIO_RELEASE_DRAINED_PATH, buildStudioReleaseDrained({ incarnation, deployRunId: "700", attempt: "1", at: AT })));

 test("[R4-62] a store that is not the memory test store and holds the incarnation but no drained record reports the refresh unavailable and writes nothing; with the record, the scan runs", async () => {
  const h = harness(), a = address("p1", "account");
  await production(h, a);
  await revoked(h.db);
  // Not a MemoryStateDatabase: the test seam that counts a parsed incarnation as drained does not apply, so the record is required.
  const plain = plainOf(h.db);
  const sweep = () => sweepStudioWork(h.runtime({
   db: plain, refreshFence: studioRolloutFenceOf({ db: plain, identity: identityOf("700") }), refreshIncarnation: studioReleaseIncarnationOf({ db: plain }, RELEASE),
   async accountsPage(after) { return after === null ? ["account"] : []; }, async productions() { return ["p1"]; },
   async refreshChecks(_db, item) { h.calls.push(`refresh:${item.productionId}`); },
  }), { budgetMs: 45_000 });
  const before = documentsOf(h.db);
  const closed = await sweep();
  expect(closed.refresh).toEqual({ state: "unavailable", refreshed: 0, failed: 0 });
  expect(h.logs.at(-1)).toBe("studio work sweep: 0 productions, 0 steps, 0 settled, release refresh unavailable");
  expect(h.calls.filter((call) => call.startsWith("refresh:"))).toEqual([]);
  expect(documentsOf(h.db)).toBe(before);
  // A record that names another incarnation opens nothing either.
  await drained(h.db, "699-1");
  const other = documentsOf(h.db);
  expect((await sweep()).refresh).toEqual({ state: "unavailable", refreshed: 0, failed: 0 });
  expect(h.calls.filter((call) => call.startsWith("refresh:"))).toEqual([]);
  expect(documentsOf(h.db)).toBe(other);
  // The record that names it opens the scan.
  await drained(h.db, "700-1");
  expect((await sweep()).refresh).toEqual({ state: "complete", refreshed: 1, failed: 0 });
  expect(h.calls.filter((call) => call.startsWith("refresh:"))).toEqual(["refresh:p1"]);
  expect(await h.db.get(`${hostedProductionPath(a.accountId, a.productionId)}/releaseRefresh/${KEY}`)).toMatchObject({ state: "done", incarnation: "700-1" });
  expect(await h.db.get(`studioReleaseRefresh/${KEY}`)).toMatchObject({ complete: true, incarnation: "700-1" });
 });

 test("the incarnation reader names the id only for the record that names it, and a memory store with no record counts a parsed incarnation as drained", async () => {
  const h = harness();
  await revoked(h.db);
  const memory = studioReleaseIncarnationOf({ db: h.db }, RELEASE);
  const plain = studioReleaseIncarnationOf({ db: plainOf(h.db) }, RELEASE);
  expect(await h.db.transaction(async (tx) => memory(tx))).toBe("700-1");
  expect(await h.db.transaction(async (tx) => plain(tx))).toBeNull();
  await drained(h.db, "700-1");
  expect(await h.db.transaction(async (tx) => plain(tx))).toBe("700-1");
  // A record naming another incarnation is not the record, in either kind of store; one that does not parse is none.
  await drained(h.db, "699-1");
  expect(await h.db.transaction(async (tx) => plain(tx))).toBeNull();
  expect(await h.db.transaction(async (tx) => memory(tx))).toBeNull();
  await h.db.transaction(async (tx) => tx.set(STUDIO_RELEASE_DRAINED_PATH, { format: "studio-release-drained-v1", incarnation: "700-1" }));
  expect(await h.db.transaction(async (tx) => plain(tx))).toBeNull();
  // The incarnation of another release key is none, drained or not.
  await drained(h.db, "700-1");
  expect(await h.db.transaction(async (tx) => studioReleaseIncarnationOf({ db: plainOf(h.db) }, RELEASE_NEXT)(tx))).toBeNull();
 });
});
