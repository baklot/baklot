import { describe, expect, test } from "bun:test";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import { BudgetRepository, productionBudgetPath, reservationPath, type Budget, type Reservation } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { appendOperationLedgerEntry, readOperationLedger } from "../../src/hosted/operation-ledger.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationPath, operationTransportDigest, OperationRepository, type OperationAuthority, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { hostedActionPath, hostedProductionPath, ProductionRepository, type Action, type Lease } from "../../src/hosted/production-state.ts";
import { agentExecutorPath, agentWorkPath } from "../../src/hosted/studio/agent-records.ts";
import { studioAgentWorkId } from "../../src/hosted/studio/agent-work-id.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../src/hosted/studio/production-index.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeActPath, studioResumeBalancePath, studioResumeHoldPath, type StudioReviewedResumeAct } from "../../src/hosted/studio/resume-hold.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { runtimeWithFixedReadiness } from "./fixtures/readiness-port.ts";
import { fundBudget } from "./funding.ts";

const address = { accountId: "account", productionId: "film" };
const holdId = "11111111-1111-4111-8111-111111111111";
const actor = { kind: "person" as const, accountId: address.accountId };
const at = "2026-11-20T00:00:00.000Z";
const previewDigest = `sha256:${"a".repeat(64)}`;
const state = { hostedAdmission: "studio-v1", stateFormat: "studio-state-v1" };

async function fixture(options: { maximum?: number; liveLimit?: number; stationLimit?: number; approved?: number; metered?: number; invoiced?: number; released?: boolean; quoteRelease?: boolean } = {}) {
 const db = new MemoryStateDatabase();
 const budget = new BudgetRepository(db, address.accountId);
 const productions = new ProductionRepository(db, address.accountId, { clock: () => 1_000, maxClockSkewMs: 0 });
 await productions.create(address.productionId, state);
 await budget.createProductionBudget(address.productionId, options.liveLimit ?? 1_000_000);
 if (options.stationLimit !== undefined) await budget.createStationBudget(address.productionId, "pages", options.stationLimit);
 const lease: Lease = { actionId: "action", productionId: address.productionId, owner: "worker", claimId: "claim", epoch: 1, workEpoch: holdId, expiresAtMs: 100_000 };
 const action: Action = { id: lease.actionId, productionId: address.productionId, kind: "studio.generate", paid: false, payload: { format: "studio-generate-action-v1", mode: "transform", operationClass: "shot-still", logicalStepId: "original", inputDigest: previewDigest }, fingerprint: "fingerprint", status: "running", epoch: lease.epoch, owner: lease.owner, claimId: lease.claimId, expiresAtMs: lease.expiresAtMs, workEpoch: holdId, createdAtMs: 1_000, updatedAtMs: 1_000, result: null, authorizedEpoch: holdId, spendBudgetId: await fundBudget(db, address), ...(options.released === false ? {} : { releaseHoldId: holdId, studioRendererSource: { logicalStepId: "original", actionId: "original-action", inputDigest: previewDigest } }) };
 const act: StudioReviewedResumeAct = { format: "studio-resume-act-v2", act: "resume", holdId, previewDigest, at, by: actor, approvedHeadroomMicros: options.approved ?? 500_000, journal: [], afterWork: [], instrumentGates: [], rendererWaits: [{ logicalStepId: "original", actionId: "original-action", inputDigest: previewDigest }], agentWork: [] };
 await db.transaction(async (tx) => {
  tx.create(hostedActionPath(address.accountId, action.id), action);
  tx.create(hostedActionOperationIndexPath(address.accountId, action.id), emptyActionOperationIndex(address.productionId, action.id));
  tx.create(studioResumeHoldPath(address), { format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: actor, source: { kind: "legacy_archive_entry" }, state: "released", release: { previewDigest, at, by: actor }, wake: "done" });
  tx.create(studioResumeActPath(address, holdId), act);
  tx.create(studioResumeBalancePath(address, holdId), { format: "studio-resume-balance-v1", holdId, approvedHeadroomMicros: act.approvedHeadroomMicros, spentMicros: 0, reservedMicros: 0 });
 });
 let maximum = options.maximum ?? 300_000;
 const transport = { endpointId: "test.model", url: "https://model.invalid/submit", method: "POST", bodyDigest: "body" };
 let dispatchChecks = 0;
 const authority: OperationAuthority = {
  quote: async () => ({ provider: "test", model: "test", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", transportDigest: operationTransportDigest(transport), maximumMicros: maximum, ...(options.stationLimit === undefined ? {} : { stationId: "pages" }), ...(options.quoteRelease ? { releaseHoldId: holdId } : {}) }),
  dispatch: async () => { dispatchChecks++; },
  cost: async (_tx, _operation, evidenceDigest, kind) => kind === "not_submitted"
   ? { basis: "proven_not_submitted", micros: 0, evidenceDigest }
   : evidenceDigest === "metered" ? { basis: "metered_list_price", micros: options.metered ?? 200_000, evidenceDigest }
    : { basis: "operator_invoice", micros: options.invoiced ?? 150_000, evidenceDigest },
 };
 const operations = new OperationRepository(db, address.accountId, { clock: () => 1_000, maxClockSkewMs: 0, authority });
 const request = { productionId: address.productionId, expectedRevision: 0, lease, logicalStepId: "step-1", inputBindingDigest: "input" };
 const balance = () => db.get<{ spentMicros: number; reservedMicros: number; approvedHeadroomMicros: number }>(studioResumeBalancePath(address, holdId));
 return { db, budget, operations, request, action, act, balance, transport, setMaximum: (value: number) => { maximum = value; }, dispatchChecks: () => dispatchChecks };
}

/** A settled earlier release and a later paused hold, with a matching ledger. */
async function previewFixture() {
 const db = new MemoryStateDatabase();
 const laterHold = "22222222-2222-4222-8222-222222222222";
 const accounting = { schema: 1 as const, basis: "operator_invoice" as const, priorMetered: null };
 const operation: ProviderOperation = {
  id: "operation-prior", productionId: address.productionId, parentActionId: "action-prior", logicalStepId: "prior-step", inputBindingDigest: "input",
  provider: "test", model: "test", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 200_000,
  state: "settled", dispatchNonce: "nonce", providerJobId: null, acknowledgementDigest: null, resultDigest: "result",
  costEvidenceDigest: "invoice", actualMicros: 150_000, accounting, workEpoch: holdId, releaseHoldId: holdId,
 };
 const reservation: Reservation = { actionId: operation.id, productionId: address.productionId, maximumMicros: operation.maximumMicros, status: "settled", actualMicros: 150_000, settlementEvidence: "invoice", accounting, productionOnly: true, releaseHoldId: holdId };
 const act: StudioReviewedResumeAct = { format: "studio-resume-act-v2", act: "resume", holdId, previewDigest, at, by: actor, approvedHeadroomMicros: 500_000, journal: [], afterWork: [], instrumentGates: [], rendererWaits: [], agentWork: [] };
 const balance = { format: "studio-resume-balance-v1", holdId, approvedHeadroomMicros: 500_000, spentMicros: 150_000, reservedMicros: 0 };
 await db.transaction(async (tx) => {
  const ledger = await appendOperationLedgerEntry(tx, address.accountId, address.productionId, { operationId: operation.id, actionId: operation.parentActionId, operationClass: "agent-authoring", stationId: null, createdAtMs: 1_000 });
  tx.create(hostedProductionPath(address.accountId, address.productionId), { id: address.productionId, revision: 1, status: "active", state: { format: "test" }, updatedAtMs: 1_000 });
  tx.create(studioIndexPath(address.accountId), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: address.productionId, createdAt: at }] });
  tx.create(studioTitlePath(address.accountId, address.productionId), { format: STUDIO_TITLE_FORMAT, title: "Release accounting" });
  tx.create(productionBudgetPath(address.accountId, address.productionId), { limitMicros: 1_000_000, spentMicros: 150_000, reservedMicros: 0, breached: false, revision: 1 });
  tx.create(studioResumeHoldPath(address), { format: STUDIO_RESUME_HOLD_FORMAT, holdId: laterHold, archivedAt: at, archivedBy: actor, source: { kind: "legacy_archive_entry" }, state: "held" });
  tx.create(studioResumeActPath(address, holdId), act);
  tx.create(studioResumeBalancePath(address, holdId), balance);
  tx.create(hostedOperationPath(address.accountId, operation.id), operation);
  tx.create(reservationPath(address.accountId, operation.id), reservation);
  ledger.commit();
 });
 const rt = runtimeWithFixedReadiness({ db, clock: () => Date.parse(at), leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null });
 const ownerFence = async () => true;
 return { db, rt, balance, ownerFence };
}

function snapshot(db: MemoryStateDatabase): unknown {
 return structuredClone(Reflect.get(db, "documents"));
}

async function seedOwnerRetry(db: MemoryStateDatabase, action: Action, selected: "assistant" | "studio", current: "assistant" | "studio", currentRevision: number) {
 const binding = { id: "gate-binding" };
 const inputBindingDigest = studioDigest({ actionId: action.id, binding });
 const initial = studioAgentWorkRecordSchema.parse({ ...workFixture, productionId: address.productionId, kind: "read", state: "superseded", executor: null, lease: null, authorizedEpoch: null, subject: { kind: "gate", actionId: action.id }, inputBindingDigest });
 const previous = { ...initial, workId: studioAgentWorkId(address.productionId, initial.stageId, initial.kind, initial.role, inputBindingDigest, initial.attempt) };
 const workId = studioAgentWorkId(address.productionId, previous.stageId, previous.kind, previous.role, inputBindingDigest, previous.attempt + 1);
 const againId = `again_${"a".repeat(32)}`;
 const work = studioAgentWorkRecordSchema.parse({ ...previous, workId, attempt: previous.attempt + 1, authorizedEpoch: holdId, state: "running", executor: "studio", lease: { owner: "worker", claimId: "claim", epoch: 2, expiresAtMs: 100_000, workEpoch: holdId }, startedBy: { kind: "make_again", stageId: previous.stageId, id: againId, at, person: actor } });
 const { releaseHoldId: _releaseHoldId, studioRendererSource: _source, ...base } = action;
 await db.transaction(async (tx) => {
  tx.set(agentWorkPath(address, previous.workId), previous);
  tx.set(agentWorkPath(address, work.workId), work);
  tx.set(agentExecutorPath(address.accountId), { schemaVersion: 1, revision: currentRevision, executor: current, setAt: at, setBy: actor });
  tx.set(hostedActionPath(address.accountId, action.id), {
   ...base, authorizedEpoch: null, kind: "studio.gate", payload: { format: "studio-gate-action-v1", authority: "agent", operationClass: "model-review", binding }, studioWorkId: work.workId,
   studioWorkHandoff: { format: "studio-work-handoff-v1", workId: work.workId, previousWorkId: previous.workId, authorizedEpoch: holdId, againId, viewDigest: previewDigest, ownerAccountId: address.accountId, executor: selected, executorRevision: 1 },
  });
 });
 return { previous, work };
}

describe("reviewed Resume release accounting", () => {
 test("a later preview refuses an unsettled or unreconciled prior release without writes", async () => {
  for (const invalid of ["reserved", "spent"] as const) {
   const h = await previewFixture();
   expect((await readStudioResumeView(h.rt, address, actor, h.ownerFence)).refusal).toBeNull();
   await h.db.transaction(async (tx) => {
    tx.set(studioResumeBalancePath(address, holdId), { ...h.balance, ...(invalid === "reserved" ? { reservedMicros: 1 } : { spentMicros: 150_001 }) });
   });
   const before = snapshot(h.db);
   const view = await readStudioResumeView(h.rt, address, actor, h.ownerFence);
   expect(view.refusal?.code).toBe("unresolved_work");
   await expect(resumeStudioProduction(h.rt, address, actor, view, h.ownerFence)).rejects.toMatchObject({ code: "unresolved_work" });
   expect(snapshot(h.db)).toEqual(before);
  }
 });

 test("a prior release balance changed after preview invalidates Resume without writes", async () => {
  const h = await previewFixture();
  const view = await readStudioResumeView(h.rt, address, actor, h.ownerFence);
  expect(view.refusal).toBeNull();
  await h.db.transaction(async (tx) => {
   tx.set(studioResumeBalancePath(address, holdId), { ...h.balance, spentMicros: 150_001 });
  });
  const before = snapshot(h.db);
  await expect(resumeStudioProduction(h.rt, address, actor, view, h.ownerFence)).rejects.toMatchObject({ code: "preview_changed" });
  expect(snapshot(h.db)).toEqual(before);
 });

 test("a live limit increase cannot expand the reviewed ceiling", async () => {
  const h = await fixture({ maximum: 600_000, liveLimit: 500_000 });
  await h.db.transaction(async (tx) => {
   const path = productionBudgetPath(address.accountId, address.productionId);
   const current = await tx.get<Budget>(path);
   tx.set(path, { ...current!, limitMicros: 1_000_000, revision: 2 });
  });
  await expect(h.operations.beginOperation(h.request)).rejects.toThrow("resume release cap exceeded");
  expect(await h.balance()).toMatchObject({ approvedHeadroomMicros: 500_000, spentMicros: 0, reservedMicros: 0 });
  expect(await readOperationLedger(h.db, address.accountId, address.productionId)).toEqual([]);
  expect(h.dispatchChecks()).toBe(0);
 });

 test("concurrent reservations share one balance and replay does not reserve again", async () => {
  const h = await fixture();
  const requests = [h.request, { ...h.request, logicalStepId: "step-2" }];
  const results = await Promise.allSettled(requests.map((request) => h.operations.beginOperation(request)));
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  const winner = results.find((result) => result.status === "fulfilled");
  if (!winner || winner.status !== "fulfilled") throw new Error("no reservation succeeded");
  const ledger = await readOperationLedger(h.db, address.accountId, address.productionId);
  expect(ledger).toHaveLength(1);
  const operation = winner.value.operation;
  expect(operation.releaseHoldId).toBe(holdId);
  expect(await h.db.get(reservationPath(address.accountId, operation.id))).toMatchObject({ releaseHoldId: holdId, maximumMicros: 300_000, status: "reserved" });
  expect(await h.balance()).toMatchObject({ spentMicros: 0, reservedMicros: 300_000 });
  const winningRequest = requests.find((request) => request.logicalStepId === operation.logicalStepId)!;
  expect((await h.operations.beginOperation(winningRequest)).operation.id).toBe(operation.id);
  expect(await readOperationLedger(h.db, address.accountId, address.productionId)).toHaveLength(1);
  expect(await h.balance()).toMatchObject({ spentMicros: 0, reservedMicros: 300_000 });
 });

 test("a lower live production limit remains binding", async () => {
  const h = await fixture({ liveLimit: 250_000 });
  await expect(h.operations.beginOperation(h.request)).rejects.toThrow("budget cap exceeded");
  expect(await h.balance()).toMatchObject({ spentMicros: 0, reservedMicros: 0 });
  expect(h.dispatchChecks()).toBe(0);
 });

 test("the current station budget also remains binding", async () => {
  const h = await fixture({ stationLimit: 250_000 });
  await expect(h.operations.beginOperation(h.request)).rejects.toThrow("station budget cap exceeded");
  expect(await h.balance()).toMatchObject({ spentMicros: 0, reservedMicros: 0 });
  expect(h.dispatchChecks()).toBe(0);
 });

 test("unknown submission stays reserved; settlement, replay and invoice correction update the same balance once", async () => {
  const h = await fixture();
  const { operation } = await h.operations.beginOperation(h.request);
  const permit = await h.operations.authorizeDispatch({ ...h.request, operationId: operation.id });
  await h.operations.consumeDispatch({ ...h.request, permit, transport: h.transport });
  await h.operations.markUnknown(permit);
  expect(await h.balance()).toMatchObject({ spentMicros: 0, reservedMicros: 300_000 });
  await h.operations.recordResultAndAccount(permit, "result", "metered");
  await h.operations.recordResultAndAccount(permit, "result", "metered");
  expect(await h.balance()).toMatchObject({ spentMicros: 200_000, reservedMicros: 0 });
  await h.operations.recordResultAndAccount(permit, "result", "invoice");
  await h.operations.recordResultAndAccount(permit, "result", "invoice");
  expect(await h.balance()).toMatchObject({ spentMicros: 150_000, reservedMicros: 0 });
  expect(await h.budget.getProductionBudget(address.productionId)).toMatchObject({ spentMicros: 150_000, reservedMicros: 0 });
  expect(await h.db.get(reservationPath(address.accountId, operation.id))).toMatchObject({ releaseHoldId: holdId, actualMicros: 150_000, status: "settled" });
  expect(h.dispatchChecks()).toBe(2);
 });

 test("accounting rejects a reservation whose release identity differs from its operation", async () => {
  const h = await fixture();
  const { operation } = await h.operations.beginOperation(h.request);
  const permit = await h.operations.authorizeDispatch({ ...h.request, operationId: operation.id });
  await h.db.transaction(async (tx) => {
   const path = reservationPath(address.accountId, operation.id);
   const current = await tx.get<Reservation>(path);
   if (!current) throw new Error("missing reservation");
   const { releaseHoldId: _releaseHoldId, ...unattributed } = current;
   tx.set(path, unattributed);
  });
  await expect(h.operations.recordResultAndAccount(permit, "result", "metered")).rejects.toThrow("reservation does not match operation identity");
  expect(await h.balance()).toMatchObject({ spentMicros: 0, reservedMicros: 300_000 });
  expect(await h.budget.getProductionBudget(address.productionId)).toMatchObject({ spentMicros: 0, reservedMicros: 300_000 });
 });

 test("an operation with missing release backing cannot be replayed or dispatched", async () => {
  const h = await fixture();
  const { operation } = await h.operations.beginOperation(h.request);
  await h.db.transaction(async (tx) => {
   tx.set(studioResumeBalancePath(address, holdId), { format: "studio-resume-balance-v1", holdId, approvedHeadroomMicros: 500_000, spentMicros: 0, reservedMicros: 0 });
  });
  await expect(h.operations.beginOperation(h.request)).rejects.toThrow("operation release backing unavailable");
  await expect(h.operations.authorizeDispatch({ ...h.request, operationId: operation.id })).rejects.toThrow("operation release backing unavailable");
  expect(h.dispatchChecks()).toBe(0);
 });

 test("late billing stays on the original release after a later Archive", async () => {
  const h = await fixture();
  const { operation } = await h.operations.beginOperation(h.request);
  const permit = await h.operations.authorizeDispatch({ ...h.request, operationId: operation.id });
  const laterHold = "22222222-2222-4222-8222-222222222222";
  await h.db.transaction(async (tx) => {
   tx.set(studioResumeHoldPath(address), { format: STUDIO_RESUME_HOLD_FORMAT, holdId: laterHold, archivedAt: at, archivedBy: actor, source: { kind: "legacy_archive_entry" }, state: "held" });
  });
  await h.operations.recordResultAndAccount(permit, "result", "metered");
  await h.operations.recordResultAndAccount(permit, "result", "invoice");
  expect(await h.balance()).toMatchObject({ spentMicros: 150_000, reservedMicros: 0 });
  expect(await h.db.get(reservationPath(address.accountId, operation.id))).toMatchObject({ releaseHoldId: holdId, actualMicros: 150_000 });
 });

 test("non-submission and batched write-off debit exactly the attributed release", async () => {
  const h = await fixture({ maximum: 100_000 });
  const first = await h.operations.beginOperation(h.request);
  await h.operations.cancelReservedOperation(first.operation.id);
  expect(await h.balance()).toMatchObject({ spentMicros: 0, reservedMicros: 0 });
  const second = await h.operations.beginOperation({ ...h.request, logicalStepId: "step-2" });
  const third = await h.operations.beginOperation({ ...h.request, logicalStepId: "step-3" });
  await h.operations.writeOffManyOperations({ items: [{ operationId: second.operation.id, evidenceDigest: "owner-2" }, { operationId: third.operation.id, evidenceDigest: "owner-3" }], states: ["reserved"] });
  expect(await h.balance()).toMatchObject({ spentMicros: 200_000, reservedMicros: 0 });
  expect(await h.budget.getProductionBudget(address.productionId)).toMatchObject({ spentMicros: 200_000, reservedMicros: 0 });
 });

 test("missing or inconsistent release balance fails closed", async () => {
  const h = await fixture();
  await h.db.transaction(async (tx) => { tx.set(studioResumeBalancePath(address, holdId), { format: "studio-resume-balance-v1", holdId, approvedHeadroomMicros: 999_999, spentMicros: 0, reservedMicros: 0 }); });
  await expect(h.operations.beginOperation(h.request)).rejects.toThrow("resume release balance unavailable");
  expect(await readOperationLedger(h.db, address.accountId, address.productionId)).toEqual([]);
 });

 test("missing, legacy, or mismatched release manifests cannot authorize retained work", async () => {
  for (const invalid of ["missing", "legacy", "mismatched"] as const) {
   const h = await fixture();
   await h.db.transaction(async (tx) => {
    const path = studioResumeActPath(address, holdId);
    if (invalid === "missing") tx.delete(path);
    else if (invalid === "legacy") tx.set(path, { format: "studio-resume-act-v1", act: "resume", holdId, previewDigest, at, by: actor, instrumentGates: [] });
    else tx.set(path, { ...h.act, previewDigest: `sha256:${"b".repeat(64)}` });
   });
   await expect(h.operations.beginOperation(h.request)).rejects.toThrow("reviewed resume release unavailable");
   expect(await readOperationLedger(h.db, address.accountId, address.productionId)).toEqual([]);
   expect(h.dispatchChecks()).toBe(0);
  }
 });

 test("a release ID without the exact reviewed renderer origin is not authority", async () => {
  const h = await fixture();
  await h.db.transaction(async (tx) => {
   tx.set(hostedActionPath(address.accountId, h.action.id), { ...h.action, studioRendererSource: { logicalStepId: "original", actionId: "different-action", inputDigest: previewDigest } });
  });
  await expect(h.operations.beginOperation(h.request)).rejects.toThrow("renderer release provenance unavailable");
  expect(await readOperationLedger(h.db, address.accountId, address.productionId)).toEqual([]);
  expect(await h.balance()).toMatchObject({ spentMicros: 0, reservedMicros: 0 });
 });

 test("a replay-created work tag without a manifest entry cannot fund a call", async () => {
  const h = await fixture();
  const work = studioAgentWorkRecordSchema.parse({ ...workFixture, productionId: address.productionId, state: "running", executor: "studio", authorizedEpoch: holdId, releaseHoldId: holdId, lease: { owner: "worker", claimId: "claim", epoch: 1, expiresAtMs: 100_000, workEpoch: holdId } });
  await h.db.transaction(async (tx) => {
   tx.set(agentWorkPath(address, work.workId), work);
   tx.set(hostedActionPath(address.accountId, h.action.id), { ...h.action, kind: "studio.agent-work", payload: { format: "studio-agent-work-action-v1", workId: work.workId, operationClass: "agent-authoring", logicalStepId: "step-1", stationId: work.stageId }, studioWorkId: work.workId });
  });
  await expect(h.operations.beginOperation(h.request)).rejects.toThrow("reviewed agent work binding changed");
  expect(await readOperationLedger(h.db, address.accountId, address.productionId)).toEqual([]);
  expect(await h.balance()).toMatchObject({ spentMicros: 0, reservedMicros: 0 });
 });

 test("a new act authorized after Resume uses the live budget, not the old release balance", async () => {
  const h = await fixture({ maximum: 600_000, released: false });
  const { operation } = await h.operations.beginOperation(h.request);
  expect(operation.releaseHoldId).toBeUndefined();
  expect(await h.db.get(reservationPath(address.accountId, operation.id))).not.toHaveProperty("releaseHoldId");
  expect(await h.balance()).toMatchObject({ spentMicros: 0, reservedMicros: 0 });
  expect(await h.budget.getProductionBudget(address.productionId)).toMatchObject({ reservedMicros: 600_000 });
 });

 test("a quote cannot supply or replace release provenance", async () => {
  const h = await fixture({ released: false, quoteRelease: true });
  await expect(h.operations.beginOperation(h.request)).rejects.toThrow("quote cannot supply release provenance");
  expect(await readOperationLedger(h.db, address.accountId, address.productionId)).toEqual([]);
  expect(await h.balance()).toMatchObject({ spentMicros: 0, reservedMicros: 0 });
 });

 test("a verified owner handoff may fund a retained gate from ordinary live limits", async () => {
  const h = await fixture({ maximum: 600_000 });
  await seedOwnerRetry(h.db, h.action, "studio", "studio", 1);
  const { operation } = await h.operations.beginOperation(h.request);
  expect(operation.releaseHoldId).toBeUndefined();
  expect(await h.balance()).toMatchObject({ spentMicros: 0, reservedMicros: 0 });
  expect(await h.budget.getProductionBudget(address.productionId)).toMatchObject({ reservedMicros: 600_000 });
 });

 test("a later reviewed release supersedes an earlier owner-retry handoff", async () => {
  const h = await fixture();
  const { work } = await seedOwnerRetry(h.db, h.action, "studio", "studio", 1);
  const oldHold = "22222222-2222-4222-8222-222222222222";
  await h.db.transaction(async (tx) => {
   const path = hostedActionPath(address.accountId, h.action.id);
   const action = await tx.get<Action>(path);
   if (!action?.studioWorkHandoff) throw new Error("missing owner handoff");
   tx.set(agentWorkPath(address, work.workId), { ...work, authorizedEpoch: oldHold });
   tx.set(path, { ...action, studioWorkHandoff: { ...action.studioWorkHandoff, authorizedEpoch: oldHold } });
   tx.set(studioResumeActPath(address, holdId), { ...h.act, agentWork: [{ workId: work.workId, inputBindingDigest: work.inputBindingDigest, executor: "studio" }] });
   tx.set(agentExecutorPath(address.accountId), { schemaVersion: 1, revision: 3, executor: "studio", setAt: at, setBy: actor });
  });
  const repository = new ProductionRepository(h.db, address.accountId, { clock: () => 1_000, maxClockSkewMs: 0 });
  expect(await repository.claim(address.productionId, h.action.id, 0, "worker", "claim", 60_000, holdId)).not.toBeNull();
  const { operation } = await h.operations.beginOperation(h.request);
  expect(operation.releaseHoldId).toBe(holdId);
  expect(await h.balance()).toMatchObject({ spentMicros: 0, reservedMicros: 300_000 });
 });

 test("a changed or switched-back executor cannot spend on an old owner retry", async () => {
  for (const [selected, current, revision] of [
   ["assistant", "studio", 2],
   ["studio", "assistant", 2],
   ["studio", "studio", 3],
  ] as const) {
   const h = await fixture();
   const { previous, work } = await seedOwnerRetry(h.db, h.action, selected, current, revision);
   const actionBefore = await h.db.get(hostedActionPath(address.accountId, h.action.id));
   await expect(h.operations.beginOperation(h.request)).rejects.toThrow("agent action release provenance unavailable");
   expect(await h.db.get(agentWorkPath(address, previous.workId))).toEqual(previous);
   expect(await h.db.get(agentWorkPath(address, work.workId))).toEqual(work);
   expect(await h.db.get(hostedActionPath(address.accountId, h.action.id))).toEqual(actionBefore);
   expect(await readOperationLedger(h.db, address.accountId, address.productionId)).toEqual([]);
   expect(h.dispatchChecks()).toBe(0);
  }
 });

 test("an external reviewed executor cannot be changed into a paid hosted executor", async () => {
  const h = await fixture();
  const work = studioAgentWorkRecordSchema.parse({ ...workFixture, productionId: address.productionId, state: "running", executor: "studio", lease: { owner: "worker", claimId: "claim", epoch: 1, expiresAtMs: 100_000, workEpoch: holdId } });
  await h.db.transaction(async (tx) => {
   tx.set(agentWorkPath(address, work.workId), work);
   tx.set(hostedActionPath(address.accountId, h.action.id), { ...h.action, kind: "studio.agent-work", payload: { format: "studio-agent-work-action-v1", workId: work.workId, operationClass: "agent-authoring", logicalStepId: "step-1", stationId: work.stageId }, studioWorkId: work.workId });
   tx.set(studioResumeActPath(address, holdId), { ...h.act, agentWork: [{ workId: work.workId, inputBindingDigest: work.inputBindingDigest, executor: "assistant" }] });
  });
  await expect(h.operations.beginOperation(h.request)).rejects.toThrow();
  expect(await h.balance()).toMatchObject({ spentMicros: 0, reservedMicros: 0 });
  expect(await readOperationLedger(h.db, address.accountId, address.productionId)).toEqual([]);
  expect(h.dispatchChecks()).toBe(0);
 });

 test("a changed executor cannot consume an already reserved paid operation", async () => {
  const h = await fixture();
  const work = studioAgentWorkRecordSchema.parse({ ...workFixture, productionId: address.productionId, state: "running", executor: "studio", authorizedEpoch: holdId, releaseHoldId: holdId, lease: { owner: "worker", claimId: "claim", epoch: 1, expiresAtMs: 100_000, workEpoch: holdId } });
  await h.db.transaction(async (tx) => {
   tx.set(agentWorkPath(address, work.workId), work);
   tx.set(hostedActionPath(address.accountId, h.action.id), { ...h.action, kind: "studio.agent-work", payload: { format: "studio-agent-work-action-v1", workId: work.workId, operationClass: "agent-authoring", logicalStepId: "step-1", stationId: work.stageId }, studioWorkId: work.workId });
   tx.set(studioResumeActPath(address, holdId), { ...h.act, agentWork: [{ workId: work.workId, inputBindingDigest: work.inputBindingDigest, executor: "studio" }] });
  });
  const { operation } = await h.operations.beginOperation(h.request);
  const permit = await h.operations.authorizeDispatch({ ...h.request, operationId: operation.id });
  await h.db.transaction(async (tx) => { tx.set(agentWorkPath(address, work.workId), { ...work, executor: "assistant" }); });
  await expect(h.operations.consumeDispatch({ ...h.request, permit, transport: h.transport })).rejects.toThrow("agent work operation provenance unavailable");
  expect(await h.balance()).toMatchObject({ spentMicros: 0, reservedMicros: 300_000 });
  expect(h.dispatchChecks()).toBe(1);
 });

 test("a second reviewed release funds new work while old operations keep their original balance", async () => {
  const h = await fixture({ maximum: 150_000, approved: 150_000, metered: 150_000, invoiced: 100_000 });
  const laterHold = "22222222-2222-4222-8222-222222222222";
  const work = studioAgentWorkRecordSchema.parse({ ...workFixture, productionId: address.productionId, state: "running", executor: "studio", authorizedEpoch: holdId, releaseHoldId: holdId, lease: { owner: "worker", claimId: "claim", epoch: 1, expiresAtMs: 100_000, workEpoch: holdId } });
  const action = { ...h.action, kind: "studio.agent-work", authorizedEpoch: holdId, studioWorkId: work.workId, payload: { format: "studio-agent-work-action-v1", workId: work.workId, operationClass: "agent-authoring", logicalStepId: "step-1", stationId: work.stageId } };
  const entry = { workId: work.workId, inputBindingDigest: work.inputBindingDigest, executor: "studio" as const };
  await h.db.transaction(async (tx) => {
   tx.set(agentWorkPath(address, work.workId), work);
   tx.set(hostedActionPath(address.accountId, action.id), action);
   tx.set(studioResumeActPath(address, holdId), { ...h.act, agentWork: [entry] });
  });
  const first = await h.operations.beginOperation(h.request);
  const firstPermit = await h.operations.authorizeDispatch({ ...h.request, operationId: first.operation.id });
  await h.operations.recordResultAndAccount(firstPermit, "first-result", "metered");
  const laterAct = { ...h.act, holdId: laterHold, approvedHeadroomMicros: 300_000, agentWork: [entry] };
  await h.db.transaction(async (tx) => {
   tx.set(studioResumeHoldPath(address), { format: STUDIO_RESUME_HOLD_FORMAT, holdId: laterHold, archivedAt: at, archivedBy: actor, source: { kind: "legacy_archive_entry" }, state: "released", release: { previewDigest, at, by: actor }, wake: "done" });
   tx.set(studioResumeActPath(address, laterHold), laterAct);
   tx.set(studioResumeBalancePath(address, laterHold), { format: "studio-resume-balance-v1", holdId: laterHold, approvedHeadroomMicros: 300_000, spentMicros: 0, reservedMicros: 0 });
   tx.set(agentWorkPath(address, work.workId), { ...work, lease: { ...work.lease!, workEpoch: laterHold } });
   const nextAction = { ...action, id: "action-b", authorizedEpoch: laterHold, releaseHoldId: laterHold, workEpoch: laterHold };
   tx.set(hostedActionPath(address.accountId, nextAction.id), nextAction);
   tx.set(hostedActionOperationIndexPath(address.accountId, nextAction.id), emptyActionOperationIndex(address.productionId, nextAction.id));
  });
  const request = { ...h.request, lease: { ...h.request.lease, actionId: "action-b", workEpoch: laterHold }, logicalStepId: "step-2" };
  h.setMaximum(250_000);
  const second = await h.operations.beginOperation(request);
  expect(first.operation.releaseHoldId).toBe(holdId);
  expect(second.operation.releaseHoldId).toBe(laterHold);
  expect(await h.balance()).toMatchObject({ spentMicros: 150_000, reservedMicros: 0 });
  expect(await h.db.get(studioResumeBalancePath(address, laterHold))).toMatchObject({ spentMicros: 0, reservedMicros: 250_000 });
  h.setMaximum(350_000);
  await expect(h.operations.beginOperation({ ...request, logicalStepId: "step-3" })).rejects.toThrow("resume release cap exceeded");
  await h.db.transaction(async (tx) => {
   const path = productionBudgetPath(address.accountId, address.productionId);
   const current = await tx.get<Budget>(path);
   tx.set(path, { ...current!, limitMicros: 2_000_000 });
  });
  await expect(h.operations.beginOperation({ ...request, logicalStepId: "step-3" })).rejects.toThrow("resume release cap exceeded");
  await h.operations.recordResultAndAccount(firstPermit, "first-result", "invoice");
  expect(await h.balance()).toMatchObject({ spentMicros: 100_000, reservedMicros: 0 });
  expect(await h.db.get(studioResumeBalancePath(address, laterHold))).toMatchObject({ spentMicros: 0, reservedMicros: 250_000 });
  h.setMaximum(60_000);
  await expect(h.operations.beginOperation({ ...request, logicalStepId: "step-4" })).rejects.toThrow("resume release cap exceeded");
 });
});
