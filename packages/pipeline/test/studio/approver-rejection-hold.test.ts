import { STUDIO_CALL_BUDGET_FORMAT, studioCallBudgetId, studioCallBudgetPath } from "../../src/hosted/studio/call-budget.ts";
import { fundedCallBudget } from "./funding.ts";
import { afterEach, describe, expect, test } from "bun:test";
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
import { hostedProductionPath, type Json, type Production, type StateDatabase } from "../../src/hosted/production-state.ts";
import { asJson, outstandingStudioActions } from "../../src/hosted/studio/controller-core.ts";
import { studioDigest, studioSubjectKey, type StudioMediaRequest, type StudioMediaTransport, type StudioPerson, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { advanceStudioMediaJob, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { readStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { readStudioStudyRequest, STUDIO_STUDY_REQUEST_FORMAT } from "../../src/hosted/studio/study-request.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import { archiveStudioProduction, restoreStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { commissionStudioProduction, readStudioPolicy } from "../../src/hosted/studio/production.ts";
import { afterStudioAct } from "../../src/hosted/studio/after-act.ts";
import { ensureStudioIndexEntry } from "../../src/hosted/studio/commission.ts";
import { STUDIO_CHANGE_SEND_READINESS_FORMAT, studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { placeStudioProduction } from "../../src/hosted/studio/projects.ts";
import { readStudioWorkFence } from "../../src/hosted/studio/resume-hold.ts";
import { openStudioReviewVersion, prepareStudioDecision, recordStudioDecision, studioLiveFence } from "../../src/hosted/studio/review.ts";
import { sweepStudioWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { studioStageCall } from "../../src/hosted/studio/front-door.ts";
import { STUDIO_GATE_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { readStudioStageCallView, type StudioStageViewOptions } from "../../src/hosted/studio/stage-view.ts";
import { advanceStudioStudyPass, resumeStudioStudyRequest } from "../../src/hosted/studio/study-work.ts";
import { deriveStudioBoard } from "../../src/hosted/studio/board.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { withSimulatedHoldWriterCutover } from "./fixtures/hold-cutover-simulation.ts";
import { runtimeOver } from "./fixtures/change-harness.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, f3Documents, f3Policy, f3Release } from "./fixtures/produce-production.ts";

// Approver rejection controls (finding 2). A rejection of the storyboard starts its study request. The owner's rejection
// starts it at once, stamped with the hold id. An approver's rejection in a held production is written held: stamped with
// the hold id and released by it, so no sweep starts it before a Resume names it. The world helper is copied from
// owner-direct-hold.test.ts, which owns the owner-direct controls.

const address = { accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID };
const OWNER: StudioPerson = { kind: "person", accountId: address.accountId };
const APPROVER: StudioPerson = { kind: "person", accountId: "f3-approver-1" };
const person = OWNER;
const board = { kind: "production" } as const;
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
/** The fake quote's maximumMicroUsd, which each study reserves against the production budget when it starts. */
const RESERVED_PER_STUDY_MICROS = 100;
const options: StudioStageViewOptions = { reads: { release: f3Release(), agentGrants: [] }, hasPasskey: false, timeZone: "UTC" };
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

interface World {
  readonly db: MemoryStateDatabase;
  readonly rt: StudioRuntime;
  readonly media: StudioMediaRuntime;
  readonly sent: StudioMediaRequest[];
  readonly clock: () => number;
}

/** The F3 production with its shot contracts, board-study caps, a fake image route, and a counting transport. */
async function world(): Promise<World> {
  const db = new MemoryStateDatabase();
  const now = Date.now();
  const clock = () => now;
  const classRouting = defaultClassRoutingRecords({ productionId: address.productionId, catalog: catalog.entries }).records;
  // The policy's owner is the production's own account, as a real owner is, so the owner check and the policy agree.
  await commissionStudioProduction(db, { ...address, budgetLimitMicros: 100_000, policy: f3Policy(OWNER), classRouting }, { clock });
  await ensureStudioIndexEntry(db, address.accountId, address.productionId, new Date(now).toISOString());
  await placeStudioProduction(db, address, person, { client: { projectId: "own" }, part: null }, null, { clock });
  for (const doc of f3Documents()) {
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...address, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content: doc.content, author: person, origin: "human_edit", summary: "Test production" }, { clock });
  }
  await db.transaction(async (tx) => {
    tx.create(studioChangeSendReadinessPath(address), { format: STUDIO_CHANGE_SEND_READINESS_FORMAT, sourceRevision: "a".repeat(40), verifiedAt: new Date(now).toISOString(), coverage: { changeSends: true, reviewMedia: true }, evidence: { kind: "post_cutover_create", writerDrain: "approver-rejection-hold-fixture" } });
  });
  await db.transaction(async (tx) => {
    tx.create(studioTitlePath(address.accountId, address.productionId), { format: STUDIO_TITLE_FORMAT, title: "Approver rejection hold proof" });
    tx.create(operationClassSettingsPath(address.accountId), { schemaVersion: 1, revision: 1, classes: { "board-study": { maxOperationMicroUsd: 1000 }, "poc-study": { maxOperationMicroUsd: 1000 } } });
    tx.create(`providerCredentials/${hostedCredentialDocumentId(address.accountId, "fal")}`, { schema: 1, revision: 1, state: "active" });
  });
  const dir = await mkdtemp(join(tmpdir(), "approver-rejection-hold-"));
  dirs.push(dir);
  const store = createStudioMediaStore({ db, bucket: "approver-rejection-hold", driver: new MemoryGcsStorageDriver(), cacheDir: dir, probe: async () => { throw new Error("images need no probe"); } });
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
    release: f3Release(), transport, quotes: { async quote({ candidate }) { return { ...candidate, accountId: address.accountId, ref: `${candidate.provider}/${candidate.model}`, maximumMicroUsd: RESERVED_PER_STUDY_MICROS, source: "provider_facts", current: true }; } },
    artifacts: store.artifactStore({ ...address, unitId: "test", operation: "fixture" }), resultStore: (owner, guard) => store.artifactStore(owner, guard),
    credentials: { forOperation: async () => "fake-key", forRead: async () => "fake-key" }, pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: null }, catalog: () => catalog,
    maxClockSkewMs: 0, workerId: "test", leaseMs: 60_000, clock, measuredDuration: async () => null, downloadMedia: async () => { throw new Error("unexpected download"); },
  };
  const base = runtimeOver(db, null, clock);
  const rt = withSimulatedHoldWriterCutover({ ...base, release: f3Release(), media: { store, tool: null, jobs: { start: async () => true }, notify: async () => { } } } as StudioRuntime);
  return { db, rt, media, sent, clock };
}

/** A sweep runtime over the same store, wired as the server wires the media and after-work ports. */
function sweepOf(w: World, db: StateDatabase = w.db): StudioWorkRuntime {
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
    resumeStudyRequest: (target, request, epoch, untilMs) => resumeStudioStudyRequest(rt, target, request, epoch, untilMs),
    log() { },
  };
}

async function heldAndResumed(w: World): Promise<string> {
  await archiveStudioProduction(w.rt, address, person);
  await restoreStudioProduction(w.rt, address, person);
  const view = await readStudioResumeView(w.rt, address, person, async () => true);
  await resumeStudioProduction(w.rt, address, person, { holdId: view.holdId, previewDigest: view.previewDigest }, async () => true);
  const fence = await readStudioWorkFence(w.db, address);
  expect(fence).toEqual({ state: "active", epoch: view.holdId });
  return view.holdId;
}

/** The owner's shot-plan accept with the study path off, as owner-direct-hold writes it. The storyboard study needs this plan. */
async function acceptShotPlan(w: World): Promise<void> {
  // Read with the runtime that makes the call: the stage's price depends on whether it has media to make a study with.
  const withoutMedia = { ...w.rt, media: undefined } as unknown as StudioRuntime;
  const shotPlan = await readStudioStageCallView(withoutMedia, address, person, "shot-plan", options);
  await studioStageCall(withoutMedia, address, { person, stageId: "shot-plan", call: "accept", viewDigest: shotPlan.viewDigest }, options);
}

/**
 * Opens a board review version for the given person, prepares that person's rejection of it, and records the rejection
 * with the live review the rejection path reads: the bindings are the version's own, so the live check passes. Returns the
 * decision id. Only the rejection path under test runs; the greenlight's plan and board evidence is not built here.
 */
async function rejectStoryboard(w: World, actor: StudioPerson, legacyNoPrice = false): Promise<string> {
  await acceptShotPlan(w);
  const production = await w.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  const binding = {
    artifactDigest: studioDigest("storyboard artifact"), inputDigest: studioDigest("storyboard input"), rubricDigest: studioDigest("storyboard rubric"),
    configDigest: studioDigest("storyboard config"), controlDigest: studioDigest("storyboard control"), implementationDigest: studioDigest("storyboard implementation"),
  };
  const isOwner = actor.accountId === address.accountId;
  const version = await openStudioReviewVersion(w.db, address, {
    stage: "board", subject: board, binding,
    eligibleReviewersByRole: isOwner ? { owner: [actor] } : { approver: [actor] },
    viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production!.revision,
  }, { clock: w.clock });
  const prepared = await prepareStudioDecision(w.db, address, { actor, version: version.version, decision: { value: "reject", reason: "Change the board." } }, { clock: w.clock });
  const policy = await readStudioPolicy(w.db, address);
  const live = { artifactFence: await studioLiveFence(w.db, address, policy.version), bindings: { [studioSubjectKey("board", board)]: binding } };
  // The lower-level decision fixture records either the owner's finite price or an old null-ceiling record.
  const budgetId = studioCallBudgetId("decision", prepared.challengeId);
  const budget = fundedCallBudget(address, budgetId, 100_000);
  const decisions = await recordStudioDecision(w.db, address, { actor, challengeId: prepared.challengeId, response: {} }, {
    clock: w.clock, live, verifier: { verify: async () => ({ credentialId: `credential-${isOwner ? "owner" : "approver"}` }) },
    prepareWrites: async () => legacyNoPrice ? [] : [{ path: budget.path, value: asJson(budget.value), create: true }],
  });
  if (legacyNoPrice) await w.db.transaction(async (tx) => { tx.set(studioCallBudgetPath(address, budgetId), { format: STUDIO_CALL_BUDGET_FORMAT, budgetId, ceilingMicros: null, committedMicros: 0 }); });
  expect(decisions).toHaveLength(1);
  return decisions[0]!.id;
}

/** The after-act step for the decision's journal entry, delivered as the front door delivers it. */
async function deliverDecisionAct(w: World, epoch: string | null): Promise<void> {
  const journal = await readStudioActJournal(w.db, address);
  const decisions = Object.values(journal?.entries ?? {}).filter((item) => item.act.kind === "decision");
  expect(decisions).toHaveLength(1);
  await deliverStudioJournalAct(w.rt, address, decisions[0]!, epoch);
}

describe("approver rejection of the storyboard under a hold", () => {
  test("C1 never-held: an approver's rejection writes a direct request with a null stamp (unchanged by the fix)", async () => {
    const w = await world();
    const decisionId = await rejectStoryboard(w, APPROVER);
    const request = await readStudioStudyRequest(w.db, address, "storyboard");
    expect(request).toEqual({ format: STUDIO_STUDY_REQUEST_FORMAT, stageId: "storyboard", trigger: `decision:${decisionId}`, state: "active", authorizedEpoch: null, callStageId: "shot-plan" });
  });

  test("C2 control: an approver's rejection in an ever-held, released production is written held and starts no study under a sweep", async () => {
    const w = await world();
    const epoch = await heldAndResumed(w);
    const decisionId = await rejectStoryboard(w, APPROVER);
    const request = await readStudioStudyRequest(w.db, address, "storyboard");
    expect(request?.releaseHoldId).toBe(epoch);
    expect(request).toEqual({ format: STUDIO_STUDY_REQUEST_FORMAT, stageId: "storyboard", trigger: `decision:${decisionId}`, state: "active", authorizedEpoch: epoch, releaseHoldId: epoch, callStageId: "shot-plan" });
    await deliverDecisionAct(w, epoch);
    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(w.sent).toHaveLength(0);
    // The only outstanding action is the held intent gate the shot-plan accept left. No study is enqueued.
    expect((await outstandingStudioActions(w.db, address)).map((action) => action.kind)).toEqual([STUDIO_GATE_ACTION_KIND]);
    expect(await readStudioStudyRequest(w.db, address, "storyboard")).toEqual(request);
  });

  test("C3 positive control: the owner's rejection in the same held production starts its study at once with a direct stamp", async () => {
    const w = await world();
    const epoch = await heldAndResumed(w);
    const decisionId = await rejectStoryboard(w, OWNER);
    const request = await readStudioStudyRequest(w.db, address, "storyboard");
    expect(request).toEqual({ format: STUDIO_STUDY_REQUEST_FORMAT, stageId: "storyboard", trigger: `decision:${decisionId}`, state: "active", authorizedEpoch: epoch, callStageId: "shot-plan" });
    expect(request?.releaseHoldId).toBeUndefined();
    await deliverDecisionAct(w, epoch);
    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    expect(w.sent).toHaveLength(4);
  });

  test("a deferred study retry finishes without reporting the existing board as a change", async () => {
    const w = await world();
    const constraints = f3Documents().find((doc) => doc.artifactId === "constraints")!;
    const original = constraints.content;
    if (!original || typeof original !== "object" || Array.isArray(original) || !Array.isArray(original.prohibitions)) {
      throw new Error("missing production prohibitions");
    }
    await writeStudioArtifact(w.db, {
      ...address, artifactId: "constraints", type: "constraints", baseRevision: 1,
      content: { ...original, prohibitions: [...original.prohibitions, { kind: "generated_imagery", detail: "Text-only board." }] },
      author: OWNER, origin: "human_edit", summary: "Use text only", lineage: { from: "human_input" },
    }, { clock: w.clock });
    await rejectStoryboard(w, OWNER);
    // An interruption after deriving the board leaves the original request active.
    const first = await deriveStudioBoard(w.rt, address, null);
    expect(first?.revision).toBe(1);
    expect((await readStudioStudyRequest(w.db, address, "storyboard"))?.state).toBe("active");
    const retry = await advanceStudioStudyPass(w.rt, address, null);
    expect(retry.boardChanged).toBe(false);
    expect((await readStudioStudyRequest(w.db, address, "storyboard"))?.state).toBe("complete");
    expect(await deriveStudioBoard(w.rt, address, null)).toEqual(first);
    // Another delivery ran intent before the board existed. It still owes an intent pass,
    // even though the request is now complete. A later turn on revision one owes nothing.
    expect((await advanceStudioStudyPass(w.rt, address, null, undefined, null)).boardChanged).toBe(true);
    expect((await advanceStudioStudyPass(w.rt, address, null, undefined, 1)).boardChanged).toBe(false);
    expect(w.sent).toHaveLength(0);
  });

  test("an owner's rejection with a legacy null ceiling starts no study", async () => {
    const w = await world();
    const epoch = await heldAndResumed(w);
    await rejectStoryboard(w, OWNER, true);
    await deliverDecisionAct(w, epoch);
    await sweepStudioWork(sweepOf(w), { budgetMs: 60_000 });
    // Spec C1: a pre-existing null ceiling is not a confirmed price.
    expect(w.sent).toHaveLength(0);
    expect((await outstandingStudioActions(w.db, address)).every((action) => action.kind !== "studio.media")).toBe(true);
  });
});
