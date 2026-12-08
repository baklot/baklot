import { describe, expect, test } from "bun:test";
import type { CatalogEntry } from "../../../core/src/provider-catalog-entry.ts";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import type { StudioEscalationApplied } from "../../../core/src/studio/escalation-applied.ts";
import { grantTestSpend, withSpendGrant } from "../../../core/src/spend-authority.ts";
import type { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, type StateDatabase } from "../../src/hosted/production-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioArtifactIndexPath, studioDigest, studioReviewChallengePath, studioReviewConsumedPath, studioReviewDecisionPath, studioReviewVersionStatePath, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { loadStudioAppliedEscalations, readStudioEscalationApplied, studioEscalationAppliedPath } from "../../src/hosted/studio/applied-escalations.ts";
import { StudioWorkStopped } from "../../src/hosted/studio/resume-hold.ts";
import { resumedHold } from "./fixtures/hold.ts";
import { interposed } from "./fixtures/produce-production.ts";
import { openStudioEscalation } from "../../src/hosted/studio/controller.ts";
import { applyStudioEscalationOutcome, prepareStudioEscalationChoice, prepareStudioEscalationSelection, studioEscalationAttemptBoundary, studioEscalationChoices, studioEscalationChoicesDigest, studioEscalationConsentAuthority, studioEscalationConsentPath, studioEscalationOutcomeOf, type StudioEscalationApplyOptions, type StudioEscalationChoice, type StudioEscalationConsent } from "../../src/hosted/studio/escalation.ts";
import { readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { makeStudioTransformTake, studioTransformClosed, STUDIO_TRANSFORM_WORDS } from "../../src/hosted/studio/production-transforms.ts";
import { openStudioTakeRound } from "../../src/hosted/studio/controller.ts";
import { shotUnit } from "../../src/hosted/studio/contract.ts";
import { recordStudioRights } from "../../src/hosted/studio/rights-ledger.ts";
import { sourceGrantFor } from "./fixtures/source-grant.ts";
import { prepareStudioDecision } from "../../src/hosted/studio/review.ts";
import { createOwnedArtifactStore } from "../../src/hosted/artifact-registry-v2.ts";
import { MemoryArtifacts } from "./fixtures/produce-flow.ts";
import { loadStudioPack } from "../../src/hosted/studio/pack/load.ts";
import { prepareStudioAdmission } from "../../src/hosted/studio/admission.ts";
import { studioShotAttempts } from "../../src/hosted/studio/attempts.ts";
import { enqueueStudioGeneration, loadStudioGenerationContext } from "../../src/hosted/studio/generation.ts";
import { studioCallBudgetId } from "../../src/hosted/studio/call-budget.ts";
import { fundedCallBudget } from "./funding.ts";
import { readStudioProductionRead } from "../../src/hosted/studio/production-read.ts";
import type { StudioReviewDecision } from "../../../core/src/studio/review.ts";
import { challengeIdOf, loadStudioReviewState, type StudioReviewChallengeRecord, type StudioReviewConsumed, type StudioReviewState } from "../../src/hosted/studio/review.ts";
import type { StudioReviewVersionState } from "../../src/hosted/studio/review-records.ts";
import type { StudioReads } from "../../src/hosted/studio/views.ts";
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import { ACCOUNT, ADDRESS, APPROVER, CLOCK_MS, OPTIONS, OWNER, SCREENER, claimAction, clock, decide, generate, judgeStillGate, lockIntent, opening, reviewStills, runGate, runtimeOf, seedWorld, type Spend } from "./fixtures/produce-flow.ts";

const spend: Spend = (run) => withSpendGrant(grantTestSpend(), run);
const choice = (id: string, enabled = true, maximumMicros: number | null = null): StudioEscalationChoice => ({ id, enabled, maximumMicros, label: id, line: "line", why: enabled ? null : "unavailable", link: null });
const identity = (id: string) => ({ value: { id, name: id }, source: { kind: "price_index" as const, observedAt: "2026-11-11" } });
function identityCatalog(): ProviderCatalog {
 const entries = [
  { provider: "fal", model: "first", identity: identity("family-a") },
  { provider: "atlasCloud", model: "same", identity: identity("family-a") },
  { provider: "atlasCloud", model: "other", identity: identity("family-b") },
  { provider: "kie", model: "unknown", identity: { unknown: true } },
 ] as unknown as CatalogEntry[];
 return { revision: "test", entries, entry: (provider, model) => entries.find((item) => item.provider === provider && item.model === model), forClass: (operationClass) => entries.filter((item) => item.operationClasses?.includes(operationClass)) };
}

interface EscalationWorld {
 readonly db: MemoryStateDatabase;
 readonly release: StudioGateRelease;
 readonly rt: StudioRuntime;
 readonly reads: StudioReads;
}

/** Existing synthetic wire fakes supply two rejected stills. No request leaves the test. */
async function exhaustedWorld(): Promise<EscalationWorld> {
 const { db, release } = await seedWorld();
 await lockIntent(db, release);
 const generation = runtimeOf(release, spend);
 for (const reason of ["The hand is wrong.", "The light is wrong."]) {
  await generate(db, generation, "SH03", "shot-still");
  await judgeStillGate(db, generation, release, "SH03");
  await reviewStills(db, release, ["SH03"], { SH03: "reject" }, reason);
 }
 // Give unknown catalog identities synthetic identities so this test can exercise candidate changes.
 const entries = loadProviderCatalog().entries.map((entry) => ({ ...entry, identity: "value" in entry.identity ? entry.identity : identity(`${entry.provider}:${entry.model}`) }));
 const rt: StudioRuntime = { db, release, clock, leaseMs: 60_000, maxClockSkewMs: 0, isProven: () => false, interpreter: null, agentReadiness: fixedAgentReadiness(), catalog: entries };
 return { db, release, rt, reads: { release, agentGrants: [] } };
}

async function modelChoice(world: EscalationWorld) {
 const choices = await studioEscalationChoices(world.rt, ADDRESS, "SH03", world.reads);
 const candidate = choices.find((item) => item.id === "model:atlasCloud/atlas:black-forest-labs/flux-dev" && item.enabled);
 if (!candidate) throw new Error("fixture needs an eligible alternate still model");
 const digest = studioEscalationChoicesDigest(choices);
 const selected = await prepareStudioEscalationChoice(world.rt, ADDRESS, "SH03", candidate.id, world.reads, digest);
 return { choices, candidate, selected };
}

describe("escalation attempt boundary", () => {
 test("a retry at the same timestamp remains after the saved number", () => {
  const at = "2026-11-19T10:00:00.000Z";
  const first = { unitId: "shot/SH03", kind: "still" as const, n: 1, outcome: "result" as const, at };
  const boundary = studioEscalationAttemptBoundary("SH03", "still", [first], ["shot-still/SH03/2"]);
  const retry = { ...first, n: 3 };
  expect(boundary).toBe(2);
  expect([first, retry].filter((attempt) => attempt.n > boundary)).toEqual([retry]);
 });
 test("still and take numbers are independent and reusable holds do not advance the boundary", () => {
  const attempts = [
   { unitId: "shot/SH03", kind: "still" as const, n: 2, outcome: "failed" as const },
   { unitId: "shot/SH03", kind: "still" as const, n: 9, outcome: "held" as const },
   { unitId: "shot/SH03", kind: "take" as const, n: 4, outcome: "result" as const },
   { unitId: "shot/SH03", kind: "take" as const, n: 12, outcome: "not_submitted" as const },
   { unitId: "shot/SH04", kind: "still" as const, n: 99, outcome: "result" as const },
  ];
  const artifacts = ["shot-still/SH03/3", "take/SH03/5", "shot-still/SH04/100", "shot-still/SH03/02"];
  expect(studioEscalationAttemptBoundary("SH03", "still", attempts, artifacts)).toBe(3);
  expect(studioEscalationAttemptBoundary("SH03", "take", attempts, artifacts)).toBe(5);
 });
});

describe("escalation choice authority", () => {
 test("the signed outcome names the chosen provider and distinguishes same-family from another model", () => {
  const catalog = identityCatalog();
  const failed = { provider: "fal", model: "first" };
  const choices = [choice("model:atlasCloud/same"), choice("model:atlasCloud/other"), choice("model:kie/unknown"), choice("model:fal/first"), choice("stock", false)];
  expect(studioEscalationOutcomeOf("model:atlasCloud/same", choices, failed, catalog)).toEqual({ kind: "execute_substitution", substitution: "same_family", model: { provider: "atlasCloud", model: "same" } });
  expect(studioEscalationOutcomeOf("model:atlasCloud/other", choices, failed, catalog)).toEqual({ kind: "execute_substitution", substitution: "alternate_model", model: { provider: "atlasCloud", model: "other" } });
  expect(() => studioEscalationOutcomeOf("model:kie/unknown", choices, failed, catalog)).toThrow();
  expect(() => studioEscalationOutcomeOf("model:fal/first", choices, failed, catalog)).toThrow();
  expect(() => studioEscalationOutcomeOf("model:atlasCloud/not-offered", choices, failed, catalog)).toThrow();
  expect(() => studioEscalationOutcomeOf("stock", choices, failed, catalog)).toThrow();
 });
 test("the digest changes with the exact displayed ceiling and enabled state", () => {
  const original = [choice("model:atlasCloud/other", true, 1_000_000)];
  expect(studioEscalationChoicesDigest(original)).not.toBe(studioEscalationChoicesDigest([choice(original[0]!.id, true, 2_000_000)]));
  expect(studioEscalationChoicesDigest(original)).not.toBe(studioEscalationChoicesDigest([choice(original[0]!.id, false, 1_000_000)]));
 });
 test("a held still requires both the transform and the probe before offering or rendering", async () => {
  const { db, release } = await seedWorld({ substitutions: { SH03: [{ kind: "still_frame", note: "Hold the still" }, { kind: "stock", licensedSource: "clip" }] } });
  await lockIntent(db, release);
  const generation = runtimeOf(release, spend);
  await generate(db, generation, "SH03", "shot-still");
  await judgeStillGate(db, generation, release, "SH03");
  await reviewStills(db, release, ["SH03"], { SH03: "approve" });
  const rt = { db, release, clock, tools: {}, media: {} } as unknown as StudioRuntime;
  const state = (await readStudioProductionView(db, ADDRESS, release)).state;
  const render = loadStudioPack().code.render as Record<string, { scripts: readonly string[] }>;
  expect((await studioTransformClosed(rt, db, ADDRESS, state, "SH03", { sourceSeconds: null }, CLOCK_MS)).still_frame).toBeNull();
  for (const id of ["ffmpeg/still-hold", "ffmpeg/source-conform", "ffprobe/streams"]) {
   const entry = render[id]!;
   delete render[id];
   try {
    const closed = await studioTransformClosed(rt, db, ADDRESS, state, "SH03", { sourceSeconds: null }, CLOCK_MS);
    if (id !== "ffmpeg/source-conform") {
     expect(closed.still_frame).toBe(STUDIO_TRANSFORM_WORDS.stillToolUnavailable);
     await expect(makeStudioTransformTake(rt, ADDRESS, { kind: "still_frame", shotId: "SH03", afterAttempt: 0, decisionId: "missing", expectedEpoch: null })).rejects.toThrow("transform tool is unavailable");
    }
    if (id !== "ffmpeg/still-hold") {
     expect(closed.stock).toBe(STUDIO_TRANSFORM_WORDS.stockToolUnavailable);
     await expect(makeStudioTransformTake(rt, ADDRESS, { kind: "stock", shotId: "SH03", afterAttempt: 0, decisionId: "missing", expectedEpoch: null })).rejects.toThrow("transform tool is unavailable");
    }
   } finally { render[id] = entry; }
  }
 });
 test("only current eligible substitutions can be prepared for consent", async () => {
  const { db, release } = await seedWorld({ reviewRoute: "human", substitutions: { SH03: [{ kind: "still_frame", note: "Hold" }, { kind: "stock", licensedSource: "clip" }] } });
  const owned = createOwnedArtifactStore({ accountId: ACCOUNT, source: { productionId: ADDRESS.productionId, unitId: "source", operation: "fixture" }, state: db, store: new MemoryArtifacts() });
  const sourceDigest = (await owned.put("licensed footage fixture", "video/mp4")).digest;
  await writeStudioArtifact(db, { lineage: { from: "no_recording_content" }, ...ADDRESS, artifactId: "source/clip", type: "source", baseRevision: null, content: null, digest: sourceDigest, author: { kind: "system", component: "test" }, origin: "transform", summary: "Licensed source", inputs: [], inputDigest: studioDigest({ source: true }) }, { clock });
  await recordStudioRights(db, ACCOUNT, { kind: "production", productionId: ADDRESS.productionId }, { ...sourceGrantFor(ACCOUNT, sourceDigest, CLOCK_MS), scope: "shot", scopeId: "SH03" });
  await lockIntent(db, release);
  const generation = runtimeOf(release, spend);
  await generate(db, generation, "SH03", "shot-still");
  await judgeStillGate(db, generation, release, "SH03");
  await reviewStills(db, release, ["SH03"], { SH03: "approve" });
  for (let n = 0; n < 2; n++) {
   await generate(db, generation, "SH03", "take");
   await runGate(db, release, shotUnit("SH03"), "technical", "instrument");
   const version = await openStudioTakeRound(db, ADDRESS, { ...opening(release), shotIds: ["SH03"] }, OPTIONS);
   await decide(db, release, APPROVER, version.version, { vector: [{ shotId: "SH03", decision: "reject", reason: "Wrong motion." }] });
  }
  let renders = 0;
  const rt = { db, release, clock, leaseMs: 60_000, maxClockSkewMs: 0, isProven: () => false, interpreter: null, agentReadiness: fixedAgentReadiness(), tools: { run: async () => { renders++; throw new Error("unexpected render"); } }, media: { store: { stat: async () => ({ digest: sourceDigest, bytes: 100, mediaType: "video/mp4", durationSeconds: 100 }) } } } as unknown as StudioRuntime;
  const reads = { release, agentGrants: [] };
  const choices = await studioEscalationChoices(rt, ADDRESS, "SH03", reads);
  for (const id of ["still_frame", "stock"]) {
   expect(choices.find((choice) => choice.id === id)?.enabled).toBe(true);
   expect((await prepareStudioEscalationChoice(rt, ADDRESS, "SH03", id, reads, studioEscalationChoicesDigest(choices))).choice.id).toBe(id);
  }
  const render = loadStudioPack().code.render as Record<string, { scripts: readonly string[] }>;
  for (const [command, choice] of [["ffmpeg/still-hold", "still_frame"], ["ffmpeg/source-conform", "stock"], ["ffprobe/streams", "still_frame"], ["ffprobe/streams", "stock"]] as const) {
   const entry = render[command]!;
   delete render[command];
   try {
    const closed = await studioEscalationChoices(rt, ADDRESS, "SH03", reads);
    expect(closed.find((item) => item.id === choice)?.enabled).toBe(false);
    await expect(prepareStudioEscalationChoice(rt, ADDRESS, "SH03", choice, reads, studioEscalationChoicesDigest(closed))).rejects.toMatchObject({ code: "choice_unavailable" });
    await expect(prepareStudioEscalationChoice(rt, ADDRESS, "SH03", choice, reads, studioEscalationChoicesDigest(choices))).rejects.toMatchObject({ code: "view_changed" });
   } finally { render[command] = entry; }
  }
  const selected = await prepareStudioEscalationChoice(rt, ADDRESS, "SH03", "still_frame", reads, studioEscalationChoicesDigest(choices));
  const version = await openStudioEscalation(db, ADDRESS, "SH03", opening(release), OPTIONS);
  await expect(prepareStudioDecision(db, ADDRESS, { actor: SCREENER, version: version.version, outcome: selected.outcome }, { clock })).rejects.toMatchObject({ code: "not_found" });
  await reviewStills(db, release, ["SH03"], { SH03: "reject" }, "The still is no longer approved.");
  await expect(db.transaction(selected.guard)).rejects.toMatchObject({ code: "view_changed" });
  await expect(makeStudioTransformTake(rt, ADDRESS, { kind: "still_frame", shotId: "SH03", afterAttempt: 2, decisionId: "stale", expectedEpoch: null })).rejects.toThrow(STUDIO_TRANSFORM_WORDS.noApprovedStill);
  expect(renders).toBe(0);
 });
 test("model-less new substitutions and unavailable transforms cannot be prepared", async () => {
  const world = await exhaustedWorld();
  const choices = await studioEscalationChoices(world.rt, ADDRESS, "SH03", world.reads);
  const digest = studioEscalationChoicesDigest(choices);
  expect(choices.find((item) => item.id === "stock")?.enabled).toBe(false);
  expect(choices.find((item) => item.id === "still_frame")?.enabled).toBe(false);
  await expect(prepareStudioEscalationSelection(world.rt, ADDRESS, "SH03", { kind: "execute_substitution", substitution: "alternate_model" }, world.reads, digest)).rejects.toMatchObject({ code: "model_not_eligible" });
  await expect(prepareStudioEscalationChoice(world.rt, ADDRESS, "SH03", "stock", world.reads, digest)).rejects.toMatchObject({ code: "choice_unavailable" });
 });
 test("increasing the class cap invalidates the displayed ceiling inside the transaction", async () => {
  const world = await exhaustedWorld();
  const { selected } = await modelChoice(world);
  const path = operationClassSettingsPath(ACCOUNT);
  const settings = await world.db.get<{ schemaVersion: 1; revision: number; classes: Record<string, { maxOperationMicroUsd: number }> }>(path);
  if (!settings) throw new Error("missing fixture caps");
  await world.db.transaction(async (tx) => { tx.set(path, { ...settings, revision: settings.revision + 1, classes: { ...settings.classes, "shot-still": { maxOperationMicroUsd: settings.classes["shot-still"]!.maxOperationMicroUsd + 1 } } }); });
  await expect(world.db.transaction(selected.guard)).rejects.toMatchObject({ code: "view_changed" });
 });
 test("changing the shot route after choice preparation refuses the transaction", async () => {
  const world = await exhaustedWorld();
  const choices = await studioEscalationChoices(world.rt, ADDRESS, "SH03", world.reads);
  const selected = await prepareStudioEscalationChoice(world.rt, ADDRESS, "SH03", "stop_shot", world.reads, studioEscalationChoicesDigest(choices));
  await writeStudioArtifact(world.db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "routing/shot/SH03", type: "routing", baseRevision: null, content: { schemaVersion: 1, scope: { kind: "shot", shotId: "SH03" }, rules: { "shot-still": { permitted: [{ provider: "fal", model: "fal-ai/flux/dev" }], mode: "pinned", pin: { provider: "fal", model: "fal-ai/flux/dev" }, fallback: false, estimates: false } } }, author: OWNER, origin: "human_edit", summary: "Change the shot route" }, { clock });
  await expect(world.db.transaction(selected.guard)).rejects.toMatchObject({ code: "view_changed" });
 });
});

describe("escalation application", () => {
 test("stop applies once, including concurrent retries, and never changes routing", async () => {
  const world = await exhaustedWorld();
  const version = await openStudioEscalation(world.db, ADDRESS, "SH03", opening(world.release), OPTIONS);
  await decide(world.db, world.release, OWNER, version.version, { outcome: { kind: "stop_shot" } });
  const review = await loadStudioReviewState(world.db, ADDRESS);
  const decision = review.versions.find((item) => item.version.version === version.version)!.decisions[0]!;
  await Promise.all([applyStudioEscalationOutcome(world.rt, ADDRESS, decision.id, { reads: world.reads }, null), applyStudioEscalationOutcome(world.rt, ADDRESS, decision.id, { reads: world.reads }, null)]);
  expect(await readStudioEscalationApplied(world.db, ADDRESS, decision.id)).toMatchObject({ decisionId: decision.id, shotId: "SH03", context: "still", afterAttempt: 2, outcome: { kind: "stop_shot" } });
  expect(await world.db.get(`${hostedProductionPath(ACCOUNT, ADDRESS.productionId)}/escalationApplied/${decision.id}`)).not.toBeNull();
 });
 test("applying an escalation commits no marker when a Resume lands before its commit", async () => {
  const world = await exhaustedWorld();
  const version = await openStudioEscalation(world.db, ADDRESS, "SH03", opening(world.release), OPTIONS);
  await decide(world.db, world.release, OWNER, version.version, { outcome: { kind: "stop_shot" } });
  const review = await loadStudioReviewState(world.db, ADDRESS);
  const decision = review.versions.find((item) => item.version.version === version.version)!.decisions[0]!;
  const hooked = interposed(world.db);
  hooked.arm(async () => { await resumedHold(world.db, ADDRESS); });
  await expect(applyStudioEscalationOutcome({ ...world.rt, db: hooked.db }, ADDRESS, decision.id, { reads: world.reads }, null)).rejects.toBeInstanceOf(StudioWorkStopped);
  expect(await readStudioEscalationApplied(world.db, ADDRESS, decision.id)).toBeNull();
 });
 test("a model decision cannot be applied without a challenge-bound ceiling authority", async () => {
  const world = await exhaustedWorld();
  const version = await openStudioEscalation(world.db, ADDRESS, "SH03", opening(world.release), OPTIONS);
  await decide(world.db, world.release, OWNER, version.version, { outcome: { kind: "stop_shot" } });
  const review = await loadStudioReviewState(world.db, ADDRESS);
  const original = review.versions.find((item) => item.version.version === version.version)!.decisions[0]!;
  const { selected } = await modelChoice(world);
  // Seed a structurally valid challenge and consumed decision in the in-memory database. This is not a passkey proof.
  const oldChallenge = await world.db.get<StudioReviewChallengeRecord>(studioReviewChallengePath(ACCOUNT, ADDRESS.productionId, original.challengeId));
  if (!oldChallenge) throw new Error("missing fixture challenge");
  if (!oldChallenge.preparedWorkEpoch) throw new Error("fixture challenge has no work epoch");
  const challengeId = challengeIdOf(ADDRESS, version.version, OWNER, { outcome: selected.outcome }, oldChallenge.createdAt, oldChallenge.preparedWorkEpoch);
  const decisionId = `decision-${studioDigest({ challengeId, subjectKey: "escalation|shot:SH03" }).slice(7)}`;
  const challenge: StudioReviewChallengeRecord = { ...oldChallenge, challenge: { ...oldChallenge.challenge, id: challengeId, outcome: selected.outcome } };
  const decision = { ...original, id: decisionId, challengeId, outcome: selected.outcome };
  const consumed: StudioReviewConsumed = { format: "studio-review-consumed-v1", credentialId: original.credentialId, consumedAt: new Date(CLOCK_MS).toISOString(), decisionIds: [decisionId] };
  const statePath = studioReviewVersionStatePath(ACCOUNT, ADDRESS.productionId, version.version);
  await world.db.transaction(async (tx) => {
   const state = await tx.get<StudioReviewVersionState>(statePath);
   if (!state) throw new Error("missing fixture version state");
   tx.create(studioReviewChallengePath(ACCOUNT, ADDRESS.productionId, challengeId), challenge);
   tx.create(studioReviewConsumedPath(ACCOUNT, ADDRESS.productionId, challengeId), consumed);
   tx.create(studioReviewDecisionPath(ACCOUNT, ADDRESS.productionId, decisionId), decision);
   tx.set(statePath, { ...state, decisionIds: [...state.decisionIds, decisionId] });
  });
  await expect(applyStudioEscalationOutcome(world.rt, ADDRESS, decisionId, { reads: world.reads }, null)).rejects.toMatchObject({ code: "choice_unavailable" });
  expect(await readStudioEscalationApplied(world.db, ADDRESS, decisionId)).toBeNull();
  expect(await loadStudioAppliedEscalations(world.db, ADDRESS, await loadStudioReviewState(world.db, ADDRESS))).toEqual([]);
  await expect(enqueueStudioGeneration(world.db, ADDRESS, { shotId: "SH03", artifact: "shot-still" }, { release: world.release, clock })).rejects.toThrow("an escalation is required");
  const consentPath = `${studioReviewChallengePath(ACCOUNT, ADDRESS.productionId, challengeId)}/escalationChoice/current`;
  if (selected.choice.maximumMicros === null) throw new Error("fixture choice has no finite price");
  const budget = fundedCallBudget(ADDRESS, studioCallBudgetId("decision", challengeId), selected.choice.maximumMicros);
  await world.db.transaction(async (tx) => {
   tx.create(consentPath, { challengeId, shotId: "SH03", choiceId: selected.choice.id, maximumMicros: selected.choice.maximumMicros });
   tx.create(budget.path, budget.value);
  });
  const approved: NonNullable<StudioEscalationApplyOptions["assertApprovedChoice"]> = async (tx, appliedDecision, current) => {
   const consent = await tx.get<{ challengeId: string; shotId: string; choiceId: string; maximumMicros: number }>(consentPath);
   if (!consent || consent.challengeId !== appliedDecision.challengeId || consent.shotId !== "SH03" || consent.choiceId !== current.id || current.maximumMicros === null || current.maximumMicros > consent.maximumMicros) throw new Error("consent moved");
   return consent.maximumMicros;
  };
  const outcome = selected.outcome;
  if (outcome.kind !== "execute_substitution" || !("model" in outcome) || outcome.model === undefined) throw new Error("fixture selected no model");
  await Promise.all([applyStudioEscalationOutcome(world.rt, ADDRESS, decisionId, { reads: world.reads, assertApprovedChoice: approved }, null), applyStudioEscalationOutcome(world.rt, ADDRESS, decisionId, { reads: world.reads, assertApprovedChoice: approved }, null)]);
  const marker = await readStudioEscalationApplied(world.db, ADDRESS, decisionId);
  const routing = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "routing/shot/SH03" });
  if (marker === null || routing === null) throw new Error("model substitution did not persist its marker and routing");
  expect(marker.routing).toEqual({ artifactId: "routing/shot/SH03", revision: routing.pointer.revision, digest: routing.pointer.digest });
  expect(routing.content).toMatchObject({ rules: { "shot-still": { mode: "pinned", fallback: false, permitted: [outcome.model], pin: outcome.model } } });
  const context = await loadStudioGenerationContext(world.db, ADDRESS, world.release);
  const attempts = studioShotAttempts({ ...context, policy: context.state.policy, shotId: "SH03" });
  expect(attempts.still.used).toBe(0);
  expect(attempts.still.rejects.map((item) => item.reason)).toEqual(["The hand is wrong.", "The light is wrong."]);
  const projected = await readStudioProductionRead(world.rt, ADDRESS, world.reads);
  expect(projected.shots.find((shot) => shot.shot.id === "SH03")?.attempts?.still.used).toBe(0);
  await expect(studioEscalationChoices(world.rt, ADDRESS, "SH03", world.reads)).rejects.toMatchObject({ code: "choice_unavailable" });

  // The route can move after the read but before the enqueue transaction. Inject that move only in its fence read.
  let enqueueStarted = false;
  const routingIndex = studioArtifactIndexPath(ACCOUNT, ADDRESS.productionId, "routing");
  const racing: StateDatabase = {
   get: world.db.get.bind(world.db),
   listActions: async (account, productionId) => {
    const actions = await world.db.listActions(account, productionId);
    enqueueStarted = true;
    return actions;
   },
   transaction: (body) => world.db.transaction((tx) => body({
    create: tx.create.bind(tx), set: tx.set.bind(tx), delete: tx.delete.bind(tx),
    get: async <T>(path: string): Promise<T | null> => {
     const value = await tx.get<T>(path);
     if (!enqueueStarted || path !== routingIndex || value === null) return value;
     const index = value as unknown as { entries: Record<string, { revision: number; digest: string }> };
     const entry = index.entries["routing/shot/SH03"];
     if (entry === undefined) throw new Error("missing route index");
     return { ...index, entries: { ...index.entries, "routing/shot/SH03": { ...entry, revision: entry.revision + 1 } } } as T;
    },
   })),
  };
  await expect(enqueueStudioGeneration(racing, ADDRESS, { shotId: "SH03", artifact: "shot-still", spendBudgetId: budget.value.budgetId }, { release: world.release, clock })).rejects.toThrow("generation input moved");

  const enqueued = await enqueueStudioGeneration(world.db, ADDRESS, { shotId: "SH03", artifact: "shot-still", spendBudgetId: budget.value.budgetId }, { release: world.release, clock });
  expect(enqueued.payload.attempt).toBe(3);
  const lease = await claimAction(world.db, enqueued.actionId, enqueued.production.revision);
  const runtime = runtimeOf(world.release, spend);
  const admission = {
   db: world.db, accountId: ACCOUNT, productionId: ADDRESS.productionId, actionId: enqueued.actionId, lease, clock,
   context: async (productionId: string) => {
    const current = await loadStudioGenerationContext(world.db, { accountId: ACCOUNT, productionId }, world.release);
    return { state: current.state, run: current.run, review: current.review, evaluation: current.evaluation, applied: current.applied };
   },
   transport: runtime.transport, quotes: runtime.quotes,
  };
  const prepared = await prepareStudioAdmission(admission);
  expect({ provider: prepared.chosen.provider, model: prepared.chosen.model }).toEqual(outcome.model);
  expect(prepared.request.steering).toEqual(["The hand is wrong.", "The light is wrong."]);

  const oldModel = { provider: "fal", model: "fal-ai/flux/dev" };
  await writeStudioArtifact(world.db, { lineage: { from: "human_input" },
   ...ADDRESS, artifactId: "routing/shot/SH03", type: "routing", baseRevision: routing.pointer.revision,
   content: { schemaVersion: 1, scope: { kind: "shot", shotId: "SH03" }, rules: { "shot-still": { permitted: [oldModel], mode: "pinned", pin: oldModel, fallback: false, estimates: false } } },
   author: OWNER, origin: "human_edit", summary: "Change the shot route",
  }, { clock });
  const choices = await studioEscalationChoices(world.rt, ADDRESS, "SH03", world.reads);
  expect(choices.some((item) => item.id.startsWith("model:") && item.enabled)).toBe(true);
  await expect(prepareStudioAdmission(admission)).rejects.toThrow("attempt budget is used");
 });
 test("an invalid applied marker is refused rather than treated as missing", async () => {
  const db: StateDatabase = (await seedWorld()).db;
  const path = `${hostedProductionPath(ACCOUNT, ADDRESS.productionId)}/escalationApplied/decision-test`;
  await db.transaction(async (tx) => { tx.create(path, { schemaVersion: 1, format: "studio-escalation-applied-v1", decisionId: "another" }); });
  await expect(readStudioEscalationApplied(db, ADDRESS, "decision-test")).rejects.toThrow();
 });
});

describe("applied escalation loader", () => {
 test("only validated model applications matching their decisions are loaded", async () => {
  const outcome = { kind: "execute_substitution", substitution: "alternate_model", model: { provider: "atlasCloud", model: "alternate" } } as const;
  const decision = { id: "decision-one", stage: "escalation", subject: { kind: "shot", shotId: "SH03" }, outcome };
  const second = { ...decision, id: "decision-two" };
  const ignored = { ...decision, id: "decision-stop", outcome: { kind: "stop_shot" } };
  const review = { head: null, versions: [{ decisions: [decision, ignored, second] }] } as unknown as StudioReviewState;
  const marker: StudioEscalationApplied = {
   schemaVersion: 1, format: "studio-escalation-applied-v1", decisionId: decision.id, shotId: "SH03",
   outcome, context: "still", afterAttempt: 2, appliedAt: new Date(CLOCK_MS).toISOString(),
   routing: { artifactId: "routing/shot/SH03", revision: 1, digest: studioDigest("route one") }, ceilingMicros: 2_000_000,
  };
  const values = new Map<string, unknown>();
  const reads: string[] = [];
  const reader = {
   async get<T>(path: string): Promise<T | null> {
    reads.push(path);
    return (values.get(path) as T | undefined) ?? null;
   },
  };
  const firstPath = studioEscalationAppliedPath(ADDRESS, decision.id);
  const secondPath = studioEscalationAppliedPath(ADDRESS, second.id);
  values.set(studioEscalationAppliedPath(ADDRESS, ignored.id), { malformed: true });
  expect(await loadStudioAppliedEscalations(reader, ADDRESS, review)).toEqual([]);
  expect(reads).not.toContain(studioEscalationAppliedPath(ADDRESS, ignored.id));

  values.set(firstPath, marker);
  const later = { ...marker, decisionId: second.id, afterAttempt: 4, routing: { ...marker.routing!, revision: 2, digest: studioDigest("route two") } };
  values.set(secondPath, later);
  expect(await loadStudioAppliedEscalations(reader, ADDRESS, review)).toEqual([marker, later]);

  const wrongShot = { ...marker, shotId: "SH04", routing: { ...marker.routing!, artifactId: "routing/shot/SH04" } };
  const wrongOutcome = { ...marker, outcome: { ...outcome, model: { provider: "fal", model: "another" } } };
  for (const invalid of [wrongShot, wrongOutcome, { ...marker, routing: undefined }, { ...marker, ceilingMicros: undefined }, { ...marker, decisionId: "decision-other" }]) {
   values.set(firstPath, invalid);
   await expect(loadStudioAppliedEscalations(reader, ADDRESS, review)).rejects.toThrow();
  }
 });
});

describe("escalation consent: a model is applied under the ceiling the person's call consented to", () => {
 // Only the challenge id and the subject are read; the rest of a recorded decision is not this authority's business.
 const decisionOf = (challengeId: string, shotId = "SH03") => ({ challengeId, subject: { kind: "shot", shotId } }) as unknown as StudioReviewDecision;
 const consent = (over: Partial<StudioEscalationConsent> = {}): StudioEscalationConsent => ({ challengeId: "ch1", shotId: "SH03", choiceId: "model:atlasCloud/other", maximumMicros: 2_000_000, choicesDigest: studioDigest("shown"), ...over });
 const readerOf = (record: StudioEscalationConsent | null) => ({ get: async <T>(path: string) => (record !== null && path === studioEscalationConsentPath(ADDRESS, "ch1") ? record : null) as T | null });
 const run = (record: StudioEscalationConsent | null, decision: StudioReviewDecision, chosen: StudioEscalationChoice) => studioEscalationConsentAuthority(ADDRESS)(readerOf(record) as never, decision, chosen);

 test("the same choice applies under the signed ceiling whatever the limit is by then: a limit raised or lowered after the passkey changes nothing", async () => {
  expect(await run(consent(), decisionOf("ch1"), choice("model:atlasCloud/other", true, 2_000_000))).toBe(2_000_000);
  expect(await run(consent(), decisionOf("ch1"), choice("model:atlasCloud/other", true, 1_500_000))).toBe(2_000_000);
  // The limit was raised after the passkey: the choice is applied at what was signed, never at what is offered now.
  expect(await run(consent(), decisionOf("ch1"), choice("model:atlasCloud/other", true, 200_000_000))).toBe(2_000_000);
 });

 test("no consent, another challenge, another shot, another choice, or a choice with no ceiling is refused", async () => {
  const chosen = choice("model:atlasCloud/other", true, 2_000_000);
  for (const [record, decision, current] of [
   [null, decisionOf("ch1"), chosen],
   [consent(), decisionOf("ch2"), chosen],
   [consent({ shotId: "SH04" }), decisionOf("ch1"), chosen],
   [consent({ choiceId: "model:atlasCloud/another" }), decisionOf("ch1"), chosen],
   [consent({ maximumMicros: null }), decisionOf("ch1"), chosen],
   [consent(), decisionOf("ch1"), choice("model:atlasCloud/other", true, null)],
  ] as const) {
   await expect(run(record, decision, current)).rejects.toMatchObject({ code: "choice_unavailable" });
  }
 });
});
