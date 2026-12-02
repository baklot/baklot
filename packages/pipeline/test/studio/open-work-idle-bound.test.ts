import { studioCallBudgetId } from "../../src/hosted/studio/call-budget.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultClassRoutingRecords } from "../../../core/src/default-class-routing.ts";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { MODEL_CAPABILITIES, type CatalogEntry } from "../../../core/src/provider-catalog-entry.ts";
import { studioRouteFor } from "../../../core/src/provider-endpoints.ts";
import { syntheticPng } from "../../../providers/test/wire-fakes/png.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { operationInputDigest } from "../../src/hosted/operation-state.ts";
import type { ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { hostedActionPath, hostedProductionPath, type Action, type Json, type StateDatabase } from "../../src/hosted/production-state.ts";
import { afterStudioAct } from "../../src/hosted/studio/after-act.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { ensureStudioIndexEntry } from "../../src/hosted/studio/commission.ts";
import { STUDIO_CHANGE_SEND_READINESS_FORMAT, studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import type { StudioMediaRequest, StudioMediaTransport, StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { STUDIO_GATE_ACTION_KIND, STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { advanceStudioMediaJob, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import { pauseStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { placeStudioProduction } from "../../src/hosted/studio/projects.ts";
import { readStageBinding, studioStageCallPath, studioStageCallsHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { prepareStudioStudyRequest, readStudioStudyRequest, studioStudyRequestPath } from "../../src/hosted/studio/study-request.ts";
import { resumeStudioStudyRequest } from "../../src/hosted/studio/study-work.ts";
import { planStudioStudies } from "../../src/hosted/studio/intent-generation.ts";
import { markStudioOpenWork, STUDIO_OPEN_WORK_INDEX_PATH, studioOpenWorkKey } from "../../src/hosted/studio/open-work-index.ts";
import { readStudioOpenWork, sweepStudioWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { fundedCallBudget } from "./funding.ts";
import { withSimulatedHoldWriterCutover } from "./fixtures/hold-cutover-simulation.ts";
import { runtimeOver } from "./fixtures/change-harness.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, f3Documents, f3Policy, f3Release } from "./fixtures/produce-production.ts";

// Controls for issue #286, contract (c): an active study request that names no job lets its production leave the
// open-work discovery index after three consecutive idle sweep passes. The request stays active, and Resume still reads it.
// Each control is run against the unfixed engine first and must fail there. The fixture is the F3 production.

const address = { accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID };
const person = { kind: "person", accountId: address.accountId } as const;
const owner = async () => true;
const UNKNOWN = { unknown: true } as const;
const measured = { kind: "measurement" as const, observedAt: "2026-11-16T00:00:00Z" };
const entry: CatalogEntry = {
  schemaVersion: 1, provider: "fal", model: "fal-ai/flux/dev", name: "Test image", identity: UNKNOWN, quoteRate: UNKNOWN,
  operationClasses: ["poc-study", "board-study"], capabilities: Object.fromEntries(MODEL_CAPABILITIES.map((key) => [key, { value: true, source: measured }])) as CatalogEntry["capabilities"],
  limits: { durationSeconds: UNKNOWN, aspectRatios: UNKNOWN, resolutions: UNKNOWN, inputBytes: UNKNOWN, promptChars: UNKNOWN },
  outputHosts: UNKNOWN, rate: { requestsPerMinute: UNKNOWN, concurrentJobs: UNKNOWN }, region: UNKNOWN,
  licence: { commercialUse: { value: "allowed" as const, source: measured } }, deprecation: UNKNOWN, listPrice: UNKNOWN, revision: `sha256:${"2".repeat(64)}`,
};
const catalog: ProviderCatalog = { revision: `sha256:${"3".repeat(64)}`, entries: [entry], entry: (provider, model) => provider === entry.provider && model === entry.model ? entry : undefined, forClass: (operationClass) => entry.operationClasses.includes(operationClass) ? [entry] : [] };
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

interface World {
  readonly db: MemoryStateDatabase;
  readonly rt: StudioRuntime;
  readonly media: StudioMediaRuntime;
  readonly sent: StudioMediaRequest[];
  readonly clock: () => number;
  /** Every line the sweep has logged, in order. */
  readonly logs: string[];
  /** Study-request passes the sweep made, counted at its port. */
  readonly calls: { visits: number };
}

/** The F3 production with its shot contracts, board-study and poc-study caps, a fake image route, and a counting transport. */
async function world(): Promise<World> {
  const db = new MemoryStateDatabase();
  const now = Date.now();
  const clock = () => now;
  const classRouting = defaultClassRoutingRecords({ productionId: address.productionId, catalog: catalog.entries }).records;
  await commissionStudioProduction(db, { ...address, budgetLimitMicros: 100_000, policy: f3Policy(), classRouting }, { clock });
  await ensureStudioIndexEntry(db, address.accountId, address.productionId, new Date(now).toISOString());
  await placeStudioProduction(db, address, person, { client: { projectId: "own" }, part: null }, null, { clock });
  for (const doc of f3Documents()) {
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...address, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content: doc.content, author: person, origin: "human_edit", summary: "Test production" }, { clock });
  }
  await db.transaction(async (tx) => {
    tx.create(studioChangeSendReadinessPath(address), { format: STUDIO_CHANGE_SEND_READINESS_FORMAT, sourceRevision: "a".repeat(40), verifiedAt: new Date(now).toISOString(), coverage: { changeSends: true, reviewMedia: true }, evidence: { kind: "post_cutover_create", writerDrain: "open-work-idle-bound-fixture" } });
  });
  await db.transaction(async (tx) => {
    tx.create(studioTitlePath(address.accountId, address.productionId), { format: STUDIO_TITLE_FORMAT, title: "Open work idle bound proof" });
    tx.create(operationClassSettingsPath(address.accountId), { schemaVersion: 1, revision: 1, classes: { "board-study": { maxOperationMicroUsd: 1000 }, "poc-study": { maxOperationMicroUsd: 1000 } } });
    tx.create(`providerCredentials/${hostedCredentialDocumentId(address.accountId, "fal")}`, { schema: 1, revision: 1, state: "active" });
  });
  const dir = await mkdtemp(join(tmpdir(), "open-work-idle-bound-"));
  dirs.push(dir);
  const store = createStudioMediaStore({ db, bucket: "open-work-idle-bound", driver: new MemoryGcsStorageDriver(), cacheDir: dir, probe: async () => { throw new Error("images need no probe"); } });
  const sent: StudioMediaRequest[] = [];
  const transport: StudioMediaTransport = {
    async prepare(request) {
      if (!("kind" in request)) throw new Error("expected media request");
      const route = studioRouteFor(request.provider, request.operationClass);
      if (!route) throw new Error("missing fake route");
      return { operationClass: request.operationClass, transport: { endpointId: route.endpointId, url: "https://vendor.test.invalid/submit", method: "POST", bodyDigest: operationInputDigest(request as unknown as Json) }, handle: request };
    },
    async send(prepared) {
      sent.push(prepared.handle as StudioMediaRequest);
      return { providerJobId: `fal-req-${sent.length}`, result: { bytes: syntheticPng(320, 180), mediaType: "image/png" } };
    },
  };
  const media: StudioMediaRuntime = {
    release: f3Release(), transport, quotes: { async quote({ candidate }) { return { ...candidate, accountId: address.accountId, ref: `${candidate.provider}/${candidate.model}`, maximumMicroUsd: 100, source: "provider_facts", current: true }; } },
    artifacts: store.artifactStore({ ...address, unitId: "test", operation: "fixture" }), resultStore: (owner, guard) => store.artifactStore(owner, guard),
    credentials: { forOperation: async () => "fake-key", forRead: async () => "fake-key" }, pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: null }, catalog: () => catalog,
    maxClockSkewMs: 0, workerId: "test", leaseMs: 60_000, clock, measuredDuration: async () => null, downloadMedia: async () => { throw new Error("unexpected download"); },
  };
  const base = runtimeOver(db, null, clock);
  const rt = withSimulatedHoldWriterCutover({ ...base, release: f3Release(), media: { store, tool: null, jobs: { start: async () => true }, notify: async () => { } } } as StudioRuntime);
  return { db, rt, media, sent, clock, logs: [], calls: { visits: 0 } };
}

/** The accepted shot plan, written as the stage-call commit writes it, with no owner-act gate left outstanding. */
async function acceptShotPlan(db: MemoryStateDatabase): Promise<void> {
  const binding = (await readStageBinding(db, address, loadStudioStageRegistry().byId["shot-plan"])).binding;
  const id = "call_shot_plan";
  const call = { schemaVersion: 1, id, productionId: address.productionId, stageId: "shot-plan", call: "accept", binding, version: null, noteIds: [], actor: person, createdAt: new Date(0).toISOString() };
  // The commit also records the price the call was confirmed at; its studies wait for one.
  const budget = fundedCallBudget(address, studioCallBudgetId("stage_call", id), 100_000);
  await db.transaction(async (tx) => {
    tx.create(budget.path, budget.value);
    tx.set(studioStageCallPath(address, "shot-plan", id), call);
    tx.set(studioStageCallsHeadPath(address, "shot-plan"), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: address.productionId, stageId: "shot-plan", callIds: [id] });
  });
}

/** The owner act's commit writes the storyboard request, stamped for the epoch that act ran in. */
async function requestStoryboard(db: MemoryStateDatabase, authorizedEpoch: string | null): Promise<void> {
  await db.transaction(async (tx) => {
    const prepared = await prepareStudioStudyRequest(tx, address, { stageId: "storyboard", trigger: "call:call_shot_plan", authorizedEpoch, callStageId: "shot-plan" });
    prepared.write(tx);
  });
}

/** A sweep runtime over the same store, wired as the server wires it. Media steps run to completion. */
function sweepOf(w: World): StudioWorkRuntime {
  const db = w.db;
  const rt = { ...w.rt, db } as StudioRuntime;
  return {
    db, clock: w.clock, maxClockSkewMs: 0, workerId: "sweep", leaseMs: 60_000, releaseKey: "release-key",
    async stepMedia(target, actionId, untilMs, expectedEpoch) {
      return (await advanceStudioMediaJob(db, target, actionId, { ...w.media, claimDeadlineMs: untilMs, expectedWorkEpoch: expectedEpoch ?? null })).kind;
    },
    async stepGeneration() { return "nothing"; },
    async afterWork(target, actionId, epoch, scope) { return afterStudioAct(rt, target, { kind: "action_finished", actionId }, epoch, scope); },
    deliverJournalAct: (target, token, epoch) => deliverStudioJournalAct(rt, target, token, epoch),
    async resumeGates() { },
    async reconcileUnknown() { return "held"; },
    async settle() { return 0; },
    async productions() { return [address.productionId]; },
    resumeStudyRequest: (target, request, epoch, untilMs) => {
      w.calls.visits++;
      return resumeStudioStudyRequest(rt, target, request, epoch, untilMs);
    },
    log(line) { w.logs.push(line); },
  };
}

/** Marks the production as having open work, as any owner act or Resume does. */
async function markOpen(w: World): Promise<void> {
  await w.db.transaction(async (tx) => { await markStudioOpenWork(tx, address, w.clock()); });
}

/** The production's discovery entry, or undefined once the index has dropped it. */
async function discoveryEntry(db: StateDatabase): Promise<{ readonly revision: number; readonly idlePasses?: number } | undefined> {
  return (await readStudioOpenWork(db)).find((item) => item.productionId === address.productionId);
}

/** The parked-study lines the sweep has logged so far, in order. */
function parkedLines(w: World): string[] {
  return w.logs.filter((line) => line.startsWith("studio study parked:"));
}

/** The storyboard request document exactly as stored: its bytes must not change while the sweep passes idle. */
async function requestBytes(db: StateDatabase): Promise<string> {
  return JSON.stringify(await db.get(studioStudyRequestPath(address, "storyboard")));
}

/** Seeds `count` real after-work obligations whose deadline is a day out, so the sweep never delivers them. */
async function seedAfterWorkBacklog(db: StateDatabase, count: number, now: number): Promise<void> {
  const afterWorkPath = `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/afterWork`;
  const obligations: Record<string, { tokenId: string; dueAtMs: number; failures: number; fingerprint: string; authorizedEpoch: null }> = {};
  await db.transaction(async (tx) => {
    for (let i = 0; i < count; i++) {
      const id = `backlog-${i}`;
      const fingerprint = `backlog-fingerprint-${i}`;
      const action: Action = {
        id, productionId: address.productionId, kind: STUDIO_GATE_ACTION_KIND, paid: false, payload: {},
        fingerprint, status: "succeeded", epoch: 1, owner: null, claimId: null, expiresAtMs: null,
        createdAtMs: now, updatedAtMs: now, result: null,
      };
      tx.create(hostedActionPath(address.accountId, id), action);
      obligations[id] = { tokenId: randomUUID(), dueAtMs: now + 86_400_000, failures: 0, fingerprint, authorizedEpoch: null };
    }
    tx.set(afterWorkPath, { format: "studio-after-work-v3", obligations });
  });
}

/** The other work finishes: its after-work obligations are gone, so the owner reserve no longer defers the study. */
async function drainAfterWork(db: StateDatabase): Promise<void> {
  const afterWorkPath = `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/afterWork`;
  await db.transaction(async (tx) => { tx.delete(afterWorkPath); });
}

describe("open-work idle bound", () => {
  // Control 1. The request names no job, so each pass is idle. Discovery survives the first two passes and is gone after the third,
  // while the storyboard request is still active.
  test("three consecutive idle passes clear discovery, and the active storyboard request stays active", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    await markOpen(w);
    const before = await requestBytes(w.db);

    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(await discoveryEntry(w.db)).toBeDefined();
    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(await discoveryEntry(w.db)).toBeDefined();
    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(await discoveryEntry(w.db)).toBeUndefined();

    expect(await readStudioStudyRequest(w.db, address, "storyboard")).toMatchObject({ state: "active", trigger: "call:call_shot_plan" });
    expect(await requestBytes(w.db)).toBe(before);
  }, 120_000);

  // Control 2. After the clear, Resume still lists the storyboard request, and the request document has not changed by a byte.
  test("after the clear, the Resume preview still lists the storyboard request and its document is byte-equal", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    await markOpen(w);
    const before = await requestBytes(w.db);

    for (let pass = 0; pass < 3; pass++) await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(await discoveryEntry(w.db)).toBeUndefined();
    expect(await requestBytes(w.db)).toBe(before);

    await pauseStudioProduction(w.rt, address, person, owner);
    const view = await readStudioResumeView(w.rt, address, person, owner);
    expect(view.items.find((item) => item.id === "study:storyboard")).toMatchObject({ kind: "study" });
    expect(await requestBytes(w.db)).toBe(before);
  }, 120_000);

  // Control 3. Two idle passes count to two. A write to the entry resets the count, so two more idle passes keep discovery and
  // the third clears it.
  test("a write to the entry resets the idle count: two idle passes, a write, two idle passes keep discovery, the third clears", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    await markOpen(w);

    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect((await discoveryEntry(w.db))?.idlePasses).toBe(2);

    await markOpen(w);
    expect(await discoveryEntry(w.db)).toBeDefined();
    expect((await discoveryEntry(w.db))?.idlePasses).toBeUndefined();

    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(await discoveryEntry(w.db)).toBeDefined();
    expect((await discoveryEntry(w.db))?.idlePasses).toBe(2);

    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(await discoveryEntry(w.db)).toBeUndefined();
    expect(await readStudioStudyRequest(w.db, address, "storyboard")).toMatchObject({ state: "active" });
  }, 120_000);

  // Control 3b. Two passes are idle because the owner reserve defers the released storyboard study. When the other work finishes,
  // the next pass names and starts the study, which is not an idle pass, so the count resets.
  test("a pass that names a job resets the idle count", async () => {
    const w = await world();
    await acceptShotPlan(w.db);
    await requestStoryboard(w.db, null);
    await pauseStudioProduction(w.rt, address, person, owner);
    const view = await readStudioResumeView(w.rt, address, person, owner);
    await resumeStudioProduction(w.rt, address, person, { holdId: view.holdId, previewDigest: view.previewDigest }, owner);
    // 32 slots, 25 used, 8 held for the owner's journal: the released study is deferred and writes nothing.
    await seedAfterWorkBacklog(w.db, 25, w.clock());

    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect((await discoveryEntry(w.db))?.idlePasses).toBe(2);
    expect(await readStudioStudyRequest(w.db, address, "storyboard")).toMatchObject({ state: "active" });
    expect((await readStudioStudyRequest(w.db, address, "storyboard"))?.lastActionId).toBeUndefined();

    await drainAfterWork(w.db);
    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect((await readStudioStudyRequest(w.db, address, "storyboard"))?.lastActionId).toBeDefined();
    expect((await discoveryEntry(w.db))?.idlePasses).toBeUndefined();
  }, 120_000);

  // Control 4. Negative control: a production with no active study request clears on its first pass, as it did before.
  test("a production with no active study request clears its discovery on the first pass, unchanged", async () => {
    const w = await world();
    await markOpen(w);
    expect((await discoveryEntry(w.db))?.idlePasses).toBeUndefined();

    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(await discoveryEntry(w.db)).toBeUndefined();
  }, 120_000);

  // Control 5. Entries written before the count existed read as zero, and a count that is not a non-negative integer is refused.
  test("entries with no count read as zero, and a negative count is refused", async () => {
    const w = await world();
    const key = studioOpenWorkKey(address);
    const legacy = { accountId: address.accountId, productionId: address.productionId, sinceMs: 0, revision: 1 };
    await w.db.transaction(async (tx) => { tx.set(STUDIO_OPEN_WORK_INDEX_PATH, { format: "studio-open-work-v1", entries: { [key]: legacy } }); });
    expect(await readStudioOpenWork(w.db)).toEqual([legacy]);

    await w.db.transaction(async (tx) => { tx.set(STUDIO_OPEN_WORK_INDEX_PATH, { format: "studio-open-work-v1", entries: { [key]: { ...legacy, idlePasses: -1 } } }); });
    await expect(readStudioOpenWork(w.db)).rejects.toThrow("invalid open work entry");
  }, 120_000);

  // Parking is observable. The third idle pass that clears discovery logs one line naming the stage and the planner's wait reason.
  // Here no shot plan is accepted, so the planner waits and no pass can start a job for the request.
  test("the third idle pass that parks a study logs one line naming the stage and the planner's reason, and the second logs none", async () => {
    const w = await world();
    await requestStoryboard(w.db, null);
    await markOpen(w);
    expect(await planStudioStudies(w.rt, address, "storyboard")).toEqual({ kind: "waiting", reason: "The preceding stage has not been accepted." });

    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(await discoveryEntry(w.db)).toBeDefined();
    expect(parkedLines(w)).toEqual([]);

    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(await discoveryEntry(w.db)).toBeUndefined();
    expect(parkedLines(w)).toEqual([`studio study parked: ${address.productionId} storyboard: The preceding stage has not been accepted.`]);
  }, 120_000);

  // Re-surfacing. A parked study stays listed in Resume. An owner write puts the production back in discovery, the next sweep
  // visits it, and the idle count restarts from zero, so three more idle passes park it again.
  test("a parked study re-surfaces on an owner write, counts from zero, and the Resume preview still lists it", async () => {
    const w = await world();
    await requestStoryboard(w.db, null);
    await markOpen(w);
    const before = await requestBytes(w.db);
    for (let pass = 0; pass < 3; pass++) await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(await discoveryEntry(w.db)).toBeUndefined();
    expect(parkedLines(w)).toHaveLength(1);

    await markOpen(w);
    expect(await discoveryEntry(w.db)).toBeDefined();
    expect((await discoveryEntry(w.db))?.idlePasses).toBeUndefined();
    const visits = w.calls.visits;
    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(w.calls.visits).toBeGreaterThan(visits);
    expect((await discoveryEntry(w.db))?.idlePasses).toBe(1);

    for (let pass = 0; pass < 2; pass++) await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(await discoveryEntry(w.db)).toBeUndefined();
    expect(parkedLines(w)).toHaveLength(2);

    await pauseStudioProduction(w.rt, address, person, owner);
    const view = await readStudioResumeView(w.rt, address, person, owner);
    expect(view.refusal).toBeNull();
    expect(view.items.find((item) => item.id === "study:storyboard")).toMatchObject({ kind: "study" });
    expect(await requestBytes(w.db)).toBe(before);
  }, 120_000);
});
