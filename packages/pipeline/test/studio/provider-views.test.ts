/**
 * Slice E12 (DISPATCH phase E, section 7, decision L55): the read models behind the provider mock's surfaces. The views read
 * the records the engine writes: operations and reservations, the metered settlements, the probe records, the verified
 * tariffs and the budgets. They never write and never call a vendor. The worlds are fixture F4 with the operations the T1
 * take and the E11b settlement leave, built with the settlement test's operation builder. No network and no spend.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ArtifactDigest } from "../../../core/src/domain.ts";
import { owningStation, type OperationClass } from "../../../core/src/operation-classes.ts";
import type { ArtifactStore, StoredArtifact } from "../../../core/src/ports.ts";
import { createKieWireFake } from "../../../providers/test/wire-fakes/kie.ts";
import { BudgetRepository, legacyAccountBudgetPath, productionBudgetPath, reservationPath, stationBudgetPath, type Budget, type Reservation } from "../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, prepareOperationIndexAppend, readActionOperationIndexInTransaction, type ActionOperationIndex, type IndexedOperationState } from "../../src/hosted/operation-index.ts";
import { appendOperationLedgerEntry } from "../../src/hosted/operation-ledger.ts";
import { hostedOperationId, hostedOperationPath, OperationRepository, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { captureProviderPollEvidence } from "../../src/hosted/provider-poll-evidence.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, type Action, type Json, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { shotUnit, type StudioPricing } from "../../src/hosted/studio/contract.ts";
import { runProviderProbe, type ProbeCredentialReader } from "../../src/hosted/studio/probes.ts";
import * as views from "../../src/hosted/studio/provider-views.ts";
import { studioProvidersView, studioProviderPageView } from "../../src/hosted/studio/provider-pages.ts";
import { STUDIO_GENERATE_ACTION_FORMAT, STUDIO_GENERATE_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { recordStudioPollEvidence, settleStudioOperation, type StudioSettlementOptions } from "../../src/hosted/studio/settlement.ts";
import { studioQuoteDigest } from "../../src/hosted/studio/quotes.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID } from "./fixtures/produce-production.ts";
import { seedF4, TEST_TARIFF_TRUSTED_KEYS, type F4Seeded } from "./fixtures/take-production.ts";

const ACCOUNT = F3_ACCOUNT_ID;
const PRODUCTION = F3_PRODUCTION_ID;
const ADDRESS = { accountId: ACCOUNT, productionId: PRODUCTION };
const CLOCK_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
const clock = () => CLOCK_MS;
const NONCE = "dispatch-nonce-1";
const CREDENTIAL_REVISION = 1;
const TAKE_BYTES = new TextEncoder().encode("studio-take-bytes-for-views");
const TAKES = owningStation("shot-video");
const STILLS = owningStation("shot-still");
const BUDGET_LIMIT = 2_000_000;
const PRICING: StudioPricing = { trustedTariffKeys: TEST_TARIFF_TRUSTED_KEYS, quoteMaxAgeMs: 600_000 };

/**
 * The negative control of this slice. `true` makes one view-side step call a quote read, so the fetch guard must trip and
 * the no-fetch test must go red. The committed value is `false`.
 */
const QUOTE_CALL_IN_A_VIEW = false;

const FAL = { endpointId: "fal.flux", provider: "fal", model: "fal-ai/flux/dev" };
const KIE = { endpointId: "kie.video", provider: "kie", model: "kling-3.0/video" };
const OXEN = { endpointId: "oxen.video", provider: "oxen", model: "kling-video-v4-0-image-to-video" };

class MemoryArtifacts implements ArtifactStore {
 private readonly blobs = new Map<string, Uint8Array>();

 async put(source: Uint8Array | string, mediaType: string): Promise<StoredArtifact> {
  const bytes = typeof source === "string" ? new TextEncoder().encode(source) : source;
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;
  this.blobs.set(digest, bytes);
  return { digest, mediaType, bytes: bytes.byteLength, path: `memory:${digest}` };
 }

 async get(digest: ArtifactDigest): Promise<StoredArtifact | null> {
  const bytes = this.blobs.get(digest);
  return bytes === undefined ? null : { digest, mediaType: "application/octet-stream", bytes: bytes.byteLength, path: `memory:${digest}` };
 }

 async verify(digest: ArtifactDigest): Promise<boolean> {
  const bytes = this.blobs.get(digest);
  return bytes !== undefined && `sha256:${createHash("sha256").update(bytes).digest("hex")}` === digest;
 }

 async read(digest: string): Promise<Uint8Array> {
  const bytes = this.blobs.get(digest);
  if (bytes === undefined) throw new Error(`no bytes for ${digest}`);
  return bytes;
 }
}

/** A database that counts every write a transaction makes, and delegates everything else. The views must leave the count at zero. */
class CountingDb implements StateDatabase {
 writes = 0;

 constructor(private readonly inner: MemoryStateDatabase) { }

 get<T>(path: string): Promise<T | null> {
  return this.inner.get<T>(path);
 }

 listActions(accountKey: string, productionId?: string): Promise<Action[]> {
  return this.inner.listActions(accountKey, productionId);
 }

 transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
  return this.inner.transaction((tx) =>
   body({
    get: (path) => tx.get(path),
    create: (path, value) => {
     this.writes += 1;
     tx.create(path, value);
    },
    set: (path, value) => {
     this.writes += 1;
     tx.set(path, value);
    },
    delete: (path) => {
     this.writes += 1;
     tx.delete(path);
    },
   }),
  );
 }
}

interface World {
 readonly db: MemoryStateDatabase;
 readonly seeded: F4Seeded;
 readonly store: MemoryArtifacts;
 readonly budget: BudgetRepository;
}

/** Fixture F4, with every budget set to the admitting limit. The budgets F3 seeds are kept when they exist. */
async function world(): Promise<World> {
 const db = new MemoryStateDatabase();
 const seeded = await seedF4(db, { clock });
 const budget = new BudgetRepository(db, ACCOUNT);
 if ((await budget.getProductionBudget(PRODUCTION)) === null) await budget.createProductionBudget(PRODUCTION, BUDGET_LIMIT);
 for (const stationId of [TAKES, STILLS]) {
  if ((await budget.getStationBudget(PRODUCTION, stationId)) === null) await budget.createStationBudget(PRODUCTION, stationId, BUDGET_LIMIT);
 }
 return { db, seeded, store: new MemoryArtifacts(), budget };
}

/** Sets one budget's limit, keeping its figures. The breach test lowers the limits below what it spends. */
async function setLimit(db: StateDatabase, path: string, limitMicros: number): Promise<void> {
 await db.transaction(async (tx) => {
  const current = await tx.get<Budget>(path);
  if (current === null) throw new Error(`no budget at ${path}`);
  tx.set(path, { ...current, limitMicros });
 });
}

/** The logical step of one shot's take or still, as the generation action names it. */
function stepOf(shotId: string, artifact: "take" | "shot-still", n = 1): string {
 return artifact === "take" ? `shot/${shotId}/take/${n}` : `shot/${shotId}/still/${n}`;
}

/** Enqueues the generation action of one logical step, the shape `enqueueStudioGeneration` writes. */
async function enqueueStep(db: StateDatabase, step: string, shotId: string, artifact: "take" | "shot-still", operationClass: OperationClass): Promise<string> {
 const actionId = `action-${step.replaceAll("/", "-")}`;
 await db.transaction(async (tx) => {
  tx.create(hostedActionPath(ACCOUNT, actionId), {
   id: actionId,
   kind: STUDIO_GENERATE_ACTION_KIND,
   productionId: PRODUCTION,
   status: "pending",
   paid: true,
   expiresAtMs: null,
   result: null,
   payload: { format: STUDIO_GENERATE_ACTION_FORMAT, mode: "generation", unitId: shotUnit(shotId).id, shotId, artifact, operationClass, logicalStepId: step, expectedOrdinal: 0, inputDigest: `sha256:${"f".repeat(64)}` },
  } as unknown as Json);
 });
 return actionId;
}

interface OperationSpec {
 readonly step: string;
 readonly route: typeof FAL | typeof KIE | typeof OXEN;
 readonly maximumMicros: number;
 readonly state: IndexedOperationState;
 readonly quoteSource: "attested" | "provider_quote";
 readonly jobId: string | null;
 readonly parentActionId: string;
 readonly stationId: string;
}

/** The operation an admission records, at its first ordinal (the settlement test's builder, with the studio extras). */
function operationOf(spec: OperationSpec): ProviderOperation {
 const id = hostedOperationId(PRODUCTION, spec.step, 0);
 return {
  id,
  productionId: PRODUCTION,
  parentActionId: spec.parentActionId,
  logicalStepId: spec.step,
  inputBindingDigest: `sha256:${"b".repeat(64)}`,
  state: spec.state,
  dispatchNonce: NONCE,
  providerJobId: spec.jobId,
  acknowledgementDigest: spec.jobId === null ? null : `sha256:${"a".repeat(64)}`,
  resultDigest: null,
  costEvidenceDigest: null,
  actualMicros: null,
  provider: spec.route.provider,
  model: spec.route.model,
  credentialRevision: CREDENTIAL_REVISION,
  requestDigest: `sha256:${"c".repeat(64)}`,
  quoteDigest: `sha256:${"d".repeat(64)}`,
  quoteKind: "bounded",
  quoteSource: spec.quoteSource,
  quoteRef: `quote-${spec.step.replaceAll("/", "-")}`,
  transportDigest: `sha256:${"e".repeat(64)}`,
  maximumMicros: spec.maximumMicros,
  endpointId: spec.route.endpointId,
  dispatchConsumed: true,
  createdAtMs: CLOCK_MS,
  accounting: { schema: 1, basis: "pending" },
  stationId: spec.stationId,
 } as unknown as ProviderOperation;
}

/** Admits an operation as admission does: a reservation under the station, a membership in its parent's index, and the index's state count. */
async function admit(db: MemoryStateDatabase, budget: BudgetRepository, operation: ProviderOperation, stationId: string): Promise<void> {
 const indexPath = hostedActionOperationIndexPath(ACCOUNT, operation.parentActionId);
 await db.transaction(async (tx) => {
  if ((await tx.get<ActionOperationIndex>(indexPath)) === null) tx.create(indexPath, emptyActionOperationIndex(PRODUCTION, operation.parentActionId));
 });
 await db.transaction(async (tx) => {
  const head = await readActionOperationIndexInTransaction(tx, ACCOUNT, PRODUCTION, operation.parentActionId);
  const append = await prepareOperationIndexAppend(tx, ACCOUNT, head, operation.id);
  const ledger = await appendOperationLedgerEntry(tx, ACCOUNT, PRODUCTION, {
   operationId: operation.id, actionId: operation.parentActionId,
   operationClass: stationId === STILLS ? "shot-still" : "shot-video", stationId, createdAtMs: operation.createdAtMs!,
  });
  await budget.reserveInTransaction(tx, PRODUCTION, operation.id, operation.maximumMicros, { stationId });
  tx.create(hostedOperationPath(ACCOUNT, operation.id), { ...operation, indexOrdinal: append.ordinal });
  append.commit();
  ledger.commit();
 });
 await db.transaction(async (tx) => {
  const head = await readActionOperationIndexInTransaction(tx, ACCOUNT, PRODUCTION, operation.parentActionId);
  const stateCounts = { reserved: 0, dispatching: 0, acknowledged: 0, result_ready: 0, settled: 0, unknown: 0, not_submitted: 0 };
  stateCounts[operation.state] = head.count;
  tx.set(indexPath, { ...head, stateCounts });
 });
}

/** The refusing authority of a settlement test: settlement never quotes, dispatches or costs through the repository. */
function refusingAuthority() {
 return {
  quote: async () => {
   throw new Error("the views test does not quote");
  },
  dispatch: async () => {
   throw new Error("the views test does not dispatch");
  },
  cost: async () => {
   throw new Error("the views test settles through the studio verifier");
  },
 };
}

/** Captures a completed poll through the real capture, then records its result, as the poll path does. */
async function completePoll(w: World, operation: ProviderOperation, response: unknown): Promise<void> {
 const responseBytes = new TextEncoder().encode(JSON.stringify(response));
 const pollDigest = await captureProviderPollEvidence({ db: w.db, store: w.store, accountId: ACCOUNT, operation, providerJobId: operation.providerJobId!, httpStatus: 200, responseBytes });
 await w.db.transaction((tx) => recordStudioPollEvidence(tx, ACCOUNT, operation.id, pollDigest));
 const resultDigest = (await w.store.put(TAKE_BYTES, "video/mp4")).digest;
 const operations = new OperationRepository(w.db, ACCOUNT, { maxClockSkewMs: 0, clock, authority: refusingAuthority() });
 await operations.recordResultPendingCost({ operationId: operation.id, nonce: NONCE }, resultDigest);
}

function settleOptions(w: World): StudioSettlementOptions {
 return { store: w.store, readBytes: (digest) => w.store.read(digest), resolveCredential: async () => null, clock };
}

/** Admits the take of SH02 on KIE and settles its reported credits at the rate bound by the quote. */
async function settledKieTake(w: World, creditsConsumed: number, stepN = 1): Promise<ProviderOperation> {
 const step = stepOf("SH02", "take", stepN);
 const actionId = await enqueueStep(w.db, step, "SH02", "take", "shot-video");
 const operation = operationOf({ step, route: KIE, maximumMicros: 530_000, state: "acknowledged", quoteSource: "attested", jobId: "kie-task-1", parentActionId: actionId, stationId: TAKES });
 const fields = {
  provider: operation.provider, model: operation.model, endpointId: operation.endpointId!,
  quoteSource: "provider_facts" as const, quoteRef: "quoted-source", maximumMicros: operation.maximumMicros,
  catalogRevision: "quoted-catalog", requestDigest: operation.requestDigest, transportDigest: operation.transportDigest!,
  scope: null, settlementRate: { kind: "kie-credit" as const, amountMicros: 5000 },
 };
 const op = { ...operation, ...fields, quoteDigest: studioQuoteDigest(fields) };
 await admit(w.db, w.budget, op, TAKES);
 await completePoll(w, op, { code: 200, msg: "success", data: { taskId: "kie-task-1", state: "success", resultJson: "{}", failCode: null, failMsg: null, creditsConsumed } });
 const outcome = await settleStudioOperation(w.db, ADDRESS, op.id, settleOptions(w));
 expect(outcome).toMatchObject({ status: "settled", basis: "metered_list_price", micros: creditsConsumed * fields.settlementRate.amountMicros });
 return op;
}

/** The fetch guard. A read model that fetches trips it: the call is recorded and refused. */
function guardFetch(): { readonly calls: string[]; restore(): void } {
 const original = globalThis.fetch;
 const calls: string[] = [];
 globalThis.fetch = (async (input: RequestInfo | URL) => {
  calls.push(String(input));
  throw new Error(`a read model may not fetch: ${String(input)}`);
 }) as unknown as typeof fetch;
 return { calls, restore: () => { globalThis.fetch = original; } };
}

/** The negative control's quote read. It runs only when QUOTE_CALL_IN_A_VIEW is set. */
async function quoteCallInAView(): Promise<void> {
 if (QUOTE_CALL_IN_A_VIEW) await fetch("https://api.atlascloud.ai/api/v1/model/calculate", { method: "POST" });
}

/** Every view of the surfaces, run once against the same database. */
async function runEveryView(db: StateDatabase, release: F4Seeded["release"]): Promise<void> {
 const options = { clock, release, pricing: PRICING };
 await studioProvidersView(db, ACCOUNT, "video", { now: clock() });
 await studioProviderPageView(db, ACCOUNT, "kie", { now: clock() });
 await views.studioBudgetPanel(db, ADDRESS, { clock, stationIds: [TAKES, STILLS] });
 await views.studioOperationLedger(db, ADDRESS);
 await views.studioHolds(db, ADDRESS, { clock, stationIds: [TAKES, STILLS] });
 await views.studioAdmissionPreview(db, ADDRESS, "SH02", "shot-video", options);
 await views.studioAdmissionPreview(db, ADDRESS, "SH02", "shot-still", options);
 await views.studioShotRouting(db, ADDRESS, "SH02", options);
 await quoteCallInAView();
}

/** A reader that releases a probe key only at the revision the record holds, as the process reader does. */
function readerFor(db: StateDatabase, keys: Readonly<Record<string, string>>): ProbeCredentialReader {
 return {
  forRead: async (provider, revision) => {
   const record = await db.get<{ readonly revision: number; readonly state: string }>(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, provider)}`);
   return record?.state === "active" && record.revision === revision ? (keys[provider] ?? null) : null;
  },
 };
}

describe("E12: the read models behind the provider surfaces", () => {
 test("on the T1 and E11b worlds, the ledger lists each attempt with endpoint, state, quote source, maximum, settled amount and basis, and hold", async () => {
  const w = await world();
  const stillActionId = await enqueueStep(w.db, stepOf("SH02", "shot-still"), "SH02", "shot-still", "shot-still");
  const still = operationOf({ step: stepOf("SH02", "shot-still"), route: FAL, maximumMicros: 50_000, state: "result_ready", quoteSource: "attested", jobId: null, parentActionId: stillActionId, stationId: STILLS });
  await admit(w.db, w.budget, still, STILLS);

  const kie = await settledKieTake(w, 100);

  const oxenActionId = await enqueueStep(w.db, stepOf("SH03", "take"), "SH03", "take", "shot-video");
  const oxen = operationOf({ step: stepOf("SH03", "take"), route: OXEN, maximumMicros: 900_000, state: "result_ready", quoteSource: "attested", jobId: "oxen-job-1", parentActionId: oxenActionId, stationId: TAKES });
  await admit(w.db, w.budget, oxen, TAKES);

  const rows = await views.studioOperationLedger(w.db, ADDRESS);
  expect(rows).toHaveLength(3);
  const byId = new Map(rows.map((row) => [row.operationId, row]));

  expect(byId.get(still.id)).toMatchObject({ shotId: "SH02", artifact: "shot-still", endpointId: "fal.flux", state: "result_ready", quoteSource: "attested", maximumMicros: 50_000, settledMicros: null, basis: "pending", hold: null });
  expect(byId.get(kie.id)).toMatchObject({ shotId: "SH02", artifact: "take", endpointId: "kie.video", state: "settled", quoteSource: "provider_facts", maximumMicros: 530_000, settledMicros: 500_000, basis: "provisional", overrun: false, hold: null });
  expect(byId.get(oxen.id)).toMatchObject({ shotId: "SH03", endpointId: "oxen.video", state: "result_ready", quoteSource: "attested", maximumMicros: 900_000, settledMicros: null, basis: "pending", hold: null });
 });

 test("after network_after_accept the holds view shows SH02 submission_unknown with the write-off as its clearing act", async () => {
  const w = await world();
  const step = stepOf("SH02", "take");
  const actionId = await enqueueStep(w.db, step, "SH02", "take", "shot-video");
  const op = operationOf({ step, route: KIE, maximumMicros: 800_000, state: "unknown", quoteSource: "attested", jobId: null, parentActionId: actionId, stationId: TAKES });
  await admit(w.db, w.budget, op, TAKES);

  const holds = await views.studioHolds(w.db, ADDRESS, { clock, stationIds: [TAKES, STILLS] });
  expect(holds).toContainEqual(expect.objectContaining({ reason: "submission_unknown", shotId: "SH02", subject: op.id, clearedBy: "write_off" }));
  expect(await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, op.id))).toMatchObject({ state: "unknown" });
  expect(await w.db.get<Reservation>(reservationPath(ACCOUNT, op.id))).toMatchObject({ status: "reserved", maximumMicros: 800_000 });
 });

 test("the budget panel shows breached takes with the settling operation as evidence", async () => {
  const w = await world();
  await w.db.transaction(async (tx) => { tx.set(legacyAccountBudgetPath(ACCOUNT), { limitMicros: 1, spentMicros: 1, reservedMicros: 0, breached: true }); });
  await setLimit(w.db, productionBudgetPath(ACCOUNT, PRODUCTION), 600_000);
  await setLimit(w.db, stationBudgetPath(ACCOUNT, PRODUCTION, TAKES), 600_000);
  const op = await settledKieTake(w, 143);

  const panel = await views.studioBudgetPanel(w.db, ADDRESS, { clock, stationIds: [TAKES, STILLS] });
  expect(panel.stations.find((row) => row.target.kind === "station" && row.target.stationId === TAKES)).toMatchObject({ breached: true, spentMicros: 715_000, evidence: [op.id] });
  expect(Object.hasOwn(panel, "account")).toBe(false);
  expect(panel.production).toMatchObject({ breached: true, evidence: [op.id] });

  const holds = await views.studioHolds(w.db, ADDRESS, { clock, stationIds: [TAKES, STILLS] });
  expect(holds).toContainEqual(expect.objectContaining({ reason: "budget_breached", clearedBy: "clear_breach" }));
  expect(holds.some((hold) => hold.reason === "budget_breached" && hold.subject === "account")).toBe(false);
 });

 test("obsolete library and checks budgets never appear as production rows or budget holds", async () => {
  const w = await world();
  for (const productionId of ["studio-library", "studio-checks"]) {
   await w.db.transaction(async (tx) => {
    tx.set(productionBudgetPath(ACCOUNT, productionId), { limitMicros: 1, spentMicros: 2, reservedMicros: 0, breached: true });
   });
   const address = { accountId: ACCOUNT, productionId };
   expect(await views.studioBudgetPanel(w.db, address, { clock, stationIds: [TAKES] })).toEqual({ production: null, stations: [] });
   expect((await views.studioHolds(w.db, address, { clock, stationIds: [TAKES] })).some((hold) => hold.reason === "budget_breached")).toBe(false);
  }
 });

 test("the provider panel shows kie failing at revision 1", async () => {
  const w = await world();
  const kie = createKieWireFake({ apiKey: "kie-issued-key" });
  const run = await runProviderProbe(w.db, ACCOUNT, "kie", { credentials: readerFor(w.db, { kie: "kie-revoked-key" }), fetch: kie.fetch, clock });
  expect(run).toMatchObject({ status: "recorded", record: { provider: "kie", credentialRevision: 1, result: "unauthorized" } });

  const page = await studioProviderPageView(w.db, ACCOUNT, "kie", { now: clock() });
  expect(page?.key.stamp).toBe("Not working");
  const atlas = await studioProviderPageView(w.db, ACCOUNT, "atlasCloud", { now: clock() });
  expect(atlas?.key.stamp).toBe("Saved");
 });

 test("no view writes (the write count is unchanged) and none fetches (the fetch guard is set)", async () => {
  const w = await world();
  const step = stepOf("SH02", "take");
  const actionId = await enqueueStep(w.db, step, "SH02", "take", "shot-video");
  const op = operationOf({ step, route: KIE, maximumMicros: 800_000, state: "unknown", quoteSource: "attested", jobId: null, parentActionId: actionId, stationId: TAKES });
  await admit(w.db, w.budget, op, TAKES);

  const counting = new CountingDb(w.db);
  const guard = guardFetch();
  try {
   await runEveryView(counting, w.seeded.release);
  } finally {
   guard.restore();
  }
  expect(counting.writes).toBe(0);
  expect(guard.calls).toEqual([]);
 });

 test("the admission preview prices the attested takes from their tariffs and shows Atlas as priced at admission", async () => {
  const w = await world();
  const preview = await views.studioAdmissionPreview(w.db, ADDRESS, "SH02", "shot-video", { clock, release: w.seeded.release, pricing: PRICING });
  if (preview.status !== "previewed") throw new Error(`the preview is held: ${preview.status === "held" ? preview.reason : ""}`);
  const quoted = new Map(preview.candidates.map((candidate) => [`${candidate.provider}/${candidate.model}`, candidate.quote]));
  expect(quoted.get("kie/kling-3.0/video")).toMatchObject({ source: "attested", maximumMicroUsd: 800_000 });
  expect(quoted.get("oxen/kling-video-v4-0-image-to-video")).toMatchObject({ source: "attested", maximumMicroUsd: 900_000 });
  expect(quoted.get("atlasCloud/kwaivgi/kling-v3.0-pro/image-to-video")).toBeNull();
  expect(preview.selection).toMatchObject({ status: "priced_at_admission" });
  if (preview.selection.status !== "priced_at_admission") throw new Error("the selection is not awaiting admission");
  expect(preview.selection.unpriced).toContain("atlasCloud/kwaivgi/kling-v3.0-pro/image-to-video");
  expect(preview.selection.unpriced).not.toContain("oxen/kling-video-v4-0-image-to-video");
  expect(preview.excluded.length).toBeGreaterThan(0);
  expect(preview.excluded.every((row) => row.step < 7)).toBe(true);
  expect(Object.hasOwn(preview.budgets, "account")).toBe(false);
 });

 test("an unset stage budget is null in both the admission preview and shot routing", async () => {
  const w = await world();
  const options = { clock, release: w.seeded.release, pricing: PRICING };
  const withLimit = await views.studioAdmissionPreview(w.db, ADDRESS, "SH02", "shot-video", options);
  if (withLimit.status !== "previewed") throw new Error("preview held");
  expect(withLimit.budgets.station).not.toBeNull();
  await w.db.transaction(async (tx) => { tx.delete(stationBudgetPath(ACCOUNT, PRODUCTION, TAKES)); });
  const withoutLimit = await views.studioAdmissionPreview(w.db, ADDRESS, "SH02", "shot-video", options);
  if (withoutLimit.status !== "previewed") throw new Error("preview held");
  expect(withoutLimit.budgets.station).toBeNull();
  expect(withoutLimit.budgets.production).toEqual(withLimit.budgets.production);
  const routing = await views.studioShotRouting(w.db, ADDRESS, "SH02", options);
  const take = routing.previews?.["shot-video"];
  if (take?.status !== "previewed") throw new Error("routing preview held");
  expect(take.budgets.station).toBeNull();
 });

});
