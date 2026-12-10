import { describe, expect, test } from "bun:test";
import shotContract from "../../../../contracts/studio/documents/shot-contract/valid-sample-ep01-in01.json";
import { validateReviewDecision, validateReviewVersion } from "../../../core/src/studio/review.ts";
import { createSyntheticFactory } from "../../../core/test/synthetic-factory.ts";
import type { SelectionInput, SelectionQuote, ProviderSelection } from "../../../core/src/provider-selection.ts";
import { selectProvider } from "../../../core/src/provider-selection.ts";
import type { ModelRef } from "../../../core/src/provider-vocabulary.ts";
import type { CatalogEntry } from "../../../core/src/provider-catalog-entry.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { readFileSync } from "node:fs";
import { defaultClassRoutingRecords } from "../../../core/src/default-class-routing.ts";
import type { ArtifactType } from "../../../core/src/studio/common.ts";
import { studioRouteFor } from "../../../core/src/provider-endpoints.ts";
import { validateProductionPlanV3, type ProductionPlanV3 } from "../../../core/src/production-plan-v3.ts";
import { routingArtifactId } from "../../../core/src/routing-record.ts";
import { BudgetRepository } from "../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationId, hostedOperationPath, OperationRepository, operationInputDigest, operationTransportDigest, type OperationAuthority, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { ProductionRepository, type Json, type Lease, type Production, type StateDatabase } from "../../src/hosted/production-state.ts";
import { STUDIO_ADMISSION, STUDIO_GENERATE_ACTION_FORMAT, STUDIO_GENERATE_ACTION_KIND, STUDIO_REVIEW_HEAD_FORMAT, STUDIO_RUN_FORMAT, STUDIO_STATE_FORMAT } from "../../src/hosted/studio/kind.ts";
import { shotUnit, studioDigest, studioSubjectKey, type StudioArtifactSnapshot, type StudioBindingState, type StudioGenerateActionPayload, type StudioPricing, type StudioQuoteSource, type StudioRunValue } from "../../src/hosted/studio/contract.ts";
import { studioApprovedShotStudy, studioArtifactInputDigest, studioGateBinding, studioRecordedDecisionBinding } from "../../src/hosted/studio/graph.ts";
import { createStudioOperationAuthority, type PreparedStudioAdmission, type StudioAdmissionContext } from "../../src/hosted/studio/admission.ts";
import { recordStudioQuoteEvidence, STUDIO_QUOTE_EVIDENCE_FORMAT, type StudioQuoteEvidence } from "../../src/hosted/studio/quotes.ts";
import { studioHumanAuthority, type StudioReviewState } from "../../src/hosted/studio/review.ts";
import { fundBudget } from "./funding.ts";
import { studioBoardIndexSchema } from "../../src/hosted/studio/board-index-record.ts";
import { evaluateStudio, type StudioEvaluation } from "../../src/hosted/studio/evaluation.ts";
import { loadPipeline } from "../../src/load.ts";
import type { BacklotRunState } from "../../src/run.ts";
import { confirmedProduceRelease, f1Policy, f1Release } from "./fixtures/synthetic-production.ts";

/*
 * Selection over bounded quotes for the take models (E6, L45, correction 8). These run the selection the admission runs,
 * over synthetic catalog entries for KIE, Oxen and Atlas. Each quote is a test value of the kind a quote source
 * returns; nothing here is a vendor price.
 */

const KIE: ModelRef = { provider: "kie", model: "kling-3.0/video" };
const OXEN: ModelRef = { provider: "oxen", model: "wan-v3-0-video" };
const ATLAS: ModelRef = { provider: "atlasCloud", model: "kwaivgi/kling-v3.0-pro/image-to-video" };
const TAKE_MODELS: readonly ModelRef[] = [KIE, OXEN, ATLAS];
const NOW_DATE = "2026-11-12";

const catalog = loadProviderCatalog();

function entriesOf(models: readonly ModelRef[]): CatalogEntry[] {
  return models.flatMap((model) => {
    const entry = catalog.entry(model.provider, model.model);
    if (entry === undefined) return [];
    if (model.provider !== "atlasCloud") return [entry];
    return [{ ...entry, limits: { ...entry.limits, durationSeconds: { value: { min: 3, max: 30 }, source: { kind: "measurement" as const, observedAt: "2026-01-01T00:00:00Z", title: "Synthetic test limits" } } } }];
  });
}

function quoteOf(model: ModelRef, maximumMicroUsd: number, source: SelectionQuote["source"] = "provider_quote"): SelectionQuote {
  return { provider: model.provider, model: model.model, ref: `${model.provider}-${maximumMicroUsd}-${source}`, accountId: "account-a", maximumMicroUsd, source, current: true };
}

function takeInput(overrides: Partial<SelectionInput> & { readonly duration?: number; readonly models?: readonly ModelRef[]; readonly quotes?: readonly SelectionQuote[] } = {}): SelectionInput {
  const models = overrides.models ?? TAKE_MODELS;
  return {
    accountId: "account-a",
    candidates: models,
    rule: { mode: "cheapest_eligible", permitted: models, fallback: false, estimates: false },
    requirements: { generatorProhibited: false, capabilities: [], limits: { durationSeconds: overrides.duration ?? 5 }, commercialUse: false },
    catalog: { kind: "consulted", revision: catalog.revision, entries: entriesOf(models), nowDate: NOW_DATE },
    credentials: [...new Set(models.map((model) => model.provider))].map((provider) => ({ provider, state: "active" as const })),
    quotes: overrides.quotes ?? [quoteOf(KIE, 800_000, "attested"), quoteOf(OXEN, 900_000, "attested"), quoteOf(ATLAS, 530_000)],
    maxOperationMicroUsd: 1_000_000,
    budgets: { kind: "not_consulted" },
  };
}

function chosen(result: ProviderSelection): string | undefined {
  return result.status === "selected" ? `${result.chosen.provider}/${result.chosen.model}` : undefined;
}

describe("the take's selection over bounded quotes (L45)", () => {
  test("with KIE at 800 000, Oxen at 900 000 and Atlas at 530 000, Atlas is chosen; pinned KIE runs at 800 000", () => {
    const cheapest = selectProvider(takeInput());
    expect(chosen(cheapest)).toBe("atlasCloud/kwaivgi/kling-v3.0-pro/image-to-video");

    const pinned = selectProvider({ ...takeInput(), rule: { mode: "pinned", permitted: TAKE_MODELS, pin: KIE, fallback: false, estimates: false } });
    expect(pinned.status).toBe("selected");
    if (pinned.status === "selected") expect(pinned.chosen.quote.maximumMicroUsd).toBe(800_000);
    expect(chosen(pinned)).toBe("kie/kling-3.0/video");
  });

  test("a 2 s take excludes a model whose synthetic minimum is 3 s", () => {
    const result = selectProvider(takeInput({ duration: 2 }));
    const atlasRow = result.status === "refused" ? undefined : result.considered.find((row) => row.provider === "atlasCloud");
    expect(atlasRow?.excluded).toMatchObject({ step: 2, code: "limit_exceeded" });
    expect(atlasRow?.excluded?.detail).toContain("below the model minimum of 3s");
  });

  test("a model no longer in the catalog is excluded before any quote is asked for, so only the others are eligible to be priced", () => {
    const removed: ModelRef = { provider: "atlasCloud", model: "removed/model" };
    const models = [...TAKE_MODELS, removed];
    const unpriced = selectProvider({ ...takeInput({ models }), quotes: [] });
    const eligible = unpriced.status === "refused" ? [] : unpriced.considered.filter((row) => row.excluded?.step === 7 && row.excluded.code === "no_quote").map((row) => `${row.provider}/${row.model}`);
    expect([...eligible].sort()).toEqual(TAKE_MODELS.map((model) => `${model.provider}/${model.model}`).sort());
    const removedRow = unpriced.status === "refused" ? undefined : unpriced.considered.find((row) => row.model === removed.model);
    expect(removedRow?.excluded).toMatchObject({ step: 2, code: "not_in_catalog" });
  });

  test("an estimate as the only quote holds the take quote_unavailable, and nothing is selected", () => {
    const estimate = quoteOf(ATLAS, 530_000, "provider_estimate");
    const result = selectProvider(takeInput({ models: [ATLAS], quotes: [estimate] }));
    expect(result).toMatchObject({ status: "held", reason: "quote_unavailable" });
    expect(chosen(result)).toBeUndefined();
  });
});

/*
 * The admission path end to end (E6, L44, L45). Preparation runs the eligibility pre-pass and prices only the eligible,
 * permitted candidates. A dispatch refused for a stale provider quote cancels its reservation, and the next admission
 * re-quotes at ordinal 1. Each test drives preparation and the operation repository over MemoryStateDatabase. Quotes are
 * test values of the kind a quote source returns; nothing here is a vendor price.
 */

const ACCOUNT = "account";
const PRODUCTION = "film";
const NOW = 1_000;
const BIG = 1_000_000_000_000;
const CREATED = "2026-11-12T00:00:00.000Z";
const release = confirmedProduceRelease(f1Release());
const factory = createSyntheticFactory();
const loaded = loadPipeline(factory.path);
factory.cleanup();
if (!loaded.ok) throw new Error(JSON.stringify(loaded.problems));
const pipeline = loaded.spec;
const PLAN_FIXTURE = new URL("../../../../contracts/production-plan-v3/valid-feature-coverage.json", import.meta.url);

function planOf(): ProductionPlanV3 {
  const raw = JSON.parse(readFileSync(PLAN_FIXTURE, "utf8")) as Record<string, unknown>;
  raw["prohibitions"] = [{ kind: "text", scope: "production", detail: "No legible text in frame." }];
  const checked = validateProductionPlanV3(raw);
  if (!checked.valid || checked.plan === undefined) throw new Error("the plan fixture does not validate");
  return checked.plan;
}
const PLAN = planOf();
const GENERATED = PLAN.shots.find((shot) => shot.stillSource === "generated");
if (GENERATED === undefined) throw new Error("the plan fixture needs a generated shot");
const SHOT = GENERATED.id;
const STILL = `shot-still/${SHOT}/1`;
const STEP = `shot/${SHOT}/still/1`;

const CONSTRAINTS: Json = {
  schemaVersion: 1,
  timebase: { kind: "picture", aspect: "16:9", resolution: { width: 1920, height: 1080 }, fps: 24, envelope: { minFrames: 24, maxFrames: 240 } },
  prohibitions: [],
  rightsRequirements: [],
};
const CAST: Json = {
  schemaVersion: 1,
  members: [
    { id: "host", role: "character", name: "Host", visualIdentity: "a host in a red coat" },
    { id: "guest", role: "character", name: "Guest", visualIdentity: "a guest in grey" },
  ],
};
const CANON: Json = {
  schemaVersion: 1,
  scope: "production",
  entries: [
    { key: "look", domain: "style", body: { palette: "warm" } },
    { key: "hall", domain: "environment", body: { name: "the hall" } },
  ],
};
const SHOT_CONTRACT: Json = { ...shotContract, id: SHOT, canonKeys: ["look", "hall"], performance: { source: { kind: "generated" }, characters: { kind: "present", ids: ["host"] }, audio: { mode: "native_joint", sceneIntent: "A host speaks.", dialogue: [] } } };
const POLICY = {
  schemaVersion: 1,
  productionId: PRODUCTION,
  version: 1,
  createdAt: "2026-11-12T00:00:00.000Z",
  createdBy: { kind: "system", component: "test" },
  memberships: [
    { schemaVersion: 1, scope: "production", scopeId: PRODUCTION, principal: { kind: "person", accountId: "owner" }, role: "owner", grantedBy: { kind: "system", component: "test" }, grantedAt: CREATED },
    { schemaVersion: 1, scope: "production", scopeId: PRODUCTION, principal: { kind: "person", accountId: "reviewer" }, role: "approver", grantedBy: { kind: "system", component: "test" }, grantedAt: CREATED },
  ],
  gates: f1Policy().gates,
  minimumScreeners: 1,
  reviewMode: "connected-agent",
  stillAttemptBudget: 3,
  qualitySampleMinimum: 10,
  maxEvaluationsPerArtifact: 3,
  animaticSound: { music: {}, effects: [], ambientBeds: [] },
};
const RUN = { format: STUDIO_RUN_FORMAT, run: {} as never, evidence: [], attempts: [] } as unknown as StudioRunValue;
const keyOf = (model: ModelRef): string => `${model.provider}/${model.model}`;

function snapshot(artifactId: string, type: ArtifactType, content: Json): StudioArtifactSnapshot {
  return { artifactId, type, revision: 1, digest: studioDigest(content), content, inputDigest: null };
}

/** The class routing records a production starts with, over the whole catalog. */
const CLASS_ROUTING: StudioArtifactSnapshot[] = defaultClassRoutingRecords({ productionId: PRODUCTION, catalog: loadProviderCatalog().entries }).records.map((record) =>
  snapshot(routingArtifactId(record.scope), "routing", record as unknown as Json),
);

/** A studio state for the still shot. `shotPermits` is the shot's own routing rule; null keeps the class records alone. */
function stateOf(shotPermits: readonly ModelRef[] | null): StudioBindingState {
  const artifacts: StudioArtifactSnapshot[] = [
    snapshot("constraints", "constraints", CONSTRAINTS),
    snapshot("cast", "cast", CAST),
    snapshot("canon", "canon", CANON),
    snapshot(`shot-contract/${SHOT}`, "shot-contract", SHOT_CONTRACT),
    ...CLASS_ROUTING,
  ];
  if (shotPermits !== null) {
    const rule = { permitted: shotPermits, mode: "cheapest_eligible", fallback: false, estimates: false };
    artifacts.push(snapshot(`routing/shot/${SHOT}`, "routing", { schemaVersion: 1, scope: { kind: "shot", shotId: SHOT }, rules: { "shot-still": rule } } as unknown as Json));
  }
  const shotContracts = new Map<string, { shotId: string; digest: string; content: Json }>();
  for (const item of artifacts) {
    if (item.type !== "shot-contract" || item.content === null) continue;
    const shotId = item.artifactId.replace("shot-contract/", "");
    shotContracts.set(shotId, { shotId, digest: item.digest, content: item.content });
  }
  const state: StudioBindingState = {
    productionId: PRODUCTION,
    artifacts: new Map(artifacts.map((item) => [item.artifactId, item])),
    policy: POLICY as unknown as StudioBindingState["policy"],
    release: release.release,
    plan: { ok: true, digest: studioDigest(PLAN), plan: PLAN },
    shotContracts,
  };
  const current = state.artifacts as Map<string, StudioArtifactSnapshot>;
  const studyId = `board-study/${SHOT}`;
  const study: StudioArtifactSnapshot = { artifactId: studyId, type: "board-study", revision: 1, digest: studioDigest({ artifactId: studyId }), content: null, inputDigest: null };
  current.set(studyId, { ...study, inputDigest: digestOf(state, studyId) });
  const boardIndex = studioBoardIndexSchema.parse({
    format: "studio-board-index-v1",
    entries: [{ shotId: SHOT, textOnly: false, study: { artifactId: studyId, revision: study.revision, digest: study.digest } }],
    retiredStudies: [],
  });
  current.set("board", { artifactId: "board", type: "board", revision: 1, digest: studioDigest(boardIndex), content: null, inputDigest: digestOf(state, "board"), boardIndex });
  return state;
}

function digestOf(state: StudioBindingState, artifactId: string): string {
  const computed = studioArtifactInputDigest(state, artifactId);
  if (!computed.ok) throw new Error(`no input digest for ${artifactId}: ${computed.reasons.join("; ")}`);
  return computed.digest;
}

/** A current, human-approved board, evaluated through the same bindings and graph as production. */
function approvedBoardContext(state: StudioBindingState, production: Production): { review: StudioReviewState; evaluation: StudioEvaluation } {
  const subject = { kind: "production" } as const;
  const binding = studioRecordedDecisionBinding(state, "board", subject);
  if (!binding.ok) throw new Error(`board binding unavailable: ${binding.reasons.join("; ")}`);
  const actor = { kind: "person", accountId: "reviewer" } as const;
  const version = validateReviewVersion({
    schemaVersion: 1, productionId: PRODUCTION, stage: "board", subject, version: 1, binding: binding.binding,
    eligibleReviewersByRole: { approver: [actor] }, viewingDigests: [], workingDocumentsShown: [], policySnapshotVersion: 1, createdAt: CREATED,
  });
  const decision = validateReviewDecision({
    schemaVersion: 1, id: "decision-1", version: 1, digests: binding.binding, actor, createdAt: CREATED, committedSequence: 2,
    subject, stage: "board", policySnapshotVersion: 1, eligibilityAtDecision: { role: "approver", scope: "production", grantedAt: CREATED },
    credentialId: "fixture-credential", challengeId: "challenge-1", decision: "approve",
  });
  if (!version.valid || !decision.valid) throw new Error("invalid board review fixture");
  const review: StudioReviewState = {
    head: { format: STUDIO_REVIEW_HEAD_FORMAT, productionId: PRODUCTION, sequence: 2, nextVersion: 2, current: { [studioSubjectKey("board", subject)]: 1 } },
    versions: [{ version: version.value, state: { format: "studio-review-version-state-v1", version: 1, openedAtProductionRevision: production.revision, decisionIds: ["decision-1"] }, decisions: [decision.value] }],
  };
  const instrument = studioGateBinding(state, { kind: "intent", id: "intent", params: {} }, "greenlight", "instrument");
  if (!instrument.ok) throw new Error(`greenlight binding unavailable: ${instrument.reasons.join("; ")}`);
  const run: BacklotRunState = {
    schemaVersion: 1, id: "run-admission", pipelineId: pipeline.id, status: "active", activeStationIndex: 0,
    stations: [
      { slug: "intent", status: "active", lockedAt: null, units: [{ id: "intent", outputs: [], requiredGates: ["greenlight"], beats: [], gates: { greenlight: { status: "pass", detail: "fixture" } } }] },
      { slug: "produce", status: "pending", lockedAt: null, units: [] },
      { slug: "deliver", status: "pending", lockedAt: null, units: [] },
    ],
    createdAt: CREATED, updatedAt: CREATED,
  };
  const evaluation = evaluateStudio({
    state, run: { format: STUDIO_RUN_FORMAT, run, evidence: [{ station: "intent", unitId: "intent", gate: "greenlight", binding: instrument.binding, evidenceId: "greenlight-instrument", instrumentAvailable: true, result: "pass", authority: "instrument", recordedAt: CREATED }] },
    human: studioHumanAuthority(review, state.policy, production, ACCOUNT), policy: state.policy, pipeline, productionId: PRODUCTION, confirmed: release.confirmed,
  });
  const approved = studioApprovedShotStudy({ state, review, evaluation }, SHOT);
  if (!approved.ok) throw new Error(`fixture board is not approved: ${approved.reason}`);
  return { review, evaluation };
}

function stillPayload(inputDigest: string, overrides: Partial<StudioGenerateActionPayload> = {}): StudioGenerateActionPayload {
  return {
    format: STUDIO_GENERATE_ACTION_FORMAT,
    unitId: shotUnit(SHOT).id,
    shotId: SHOT,
    artifact: "shot-still",
    mode: "generation",
    operationClass: "shot-still",
    attempt: 1,
    logicalStepId: STEP,
    expectedOrdinal: 0,
    inputDigest,
    planRevision: 1,
    planDigest: studioDigest(PLAN),
    ...overrides,
  };
}

type Quote = StudioQuoteSource["quote"];

interface Harness {
  readonly db: MemoryStateDatabase;
  readonly productions: ProductionRepository;
  readonly operations: OperationRepository;
  readonly authority: OperationAuthority;
  readonly budget: BudgetRepository;
}

/** A database with a studio production, budgets, a valid credential per provider and a still cap, and the studio authority over them. */
async function harnessOf(state: StudioBindingState, clock: () => number, quoteFor: (db: MemoryStateDatabase) => Quote, pricing?: StudioPricing): Promise<Harness> {
  const db = new MemoryStateDatabase();
  const budget = new BudgetRepository(db, ACCOUNT);
  const productions = new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: 0, clock });
  let context: StudioAdmissionContext;
  const authority = createStudioOperationAuthority({
    db,
    accountId: ACCOUNT,
    transport: {
      prepare: async (request) => ({ operationClass: request.operationClass, transport: { endpointId: "fake.generate", url: "https://fake.invalid/generate", method: "POST", bodyDigest: operationInputDigest(request as unknown as Json) }, handle: request.model }),
      send: async () => {
        throw new Error("admission never sends");
      },
    },
    quotes: { quote: quoteFor(db) },
    context: async (): Promise<StudioAdmissionContext> => context,
    clock,
    ...(pricing === undefined ? {} : { pricing }),
  });
  const operations = new OperationRepository(db, ACCOUNT, { maxClockSkewMs: 0, clock, authority });
  const production = await productions.create(PRODUCTION, { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null });
  context = { state, run: RUN, ...approvedBoardContext(state, production) };
  await budget.createProductionBudget(PRODUCTION, BIG);
  await budget.createStationBudget(PRODUCTION, "sources", BIG);
  await db.transaction(async (tx) => {
    for (const provider of new Set(loadProviderCatalog().entries.map((entry) => entry.provider))) {
      tx.set(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, provider)}`, { schema: 1, revision: 1, state: "active" });
    }
    tx.create(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 1, classes: { "shot-still": { maxOperationMicroUsd: BIG } } });
  });
  return { db, productions, operations, authority, budget };
}

/** Enqueues one studio generation action and claims it, as the worker does. */
async function enqueue(h: Harness, actionId: string, expectedRevision: number, payload: StudioGenerateActionPayload): Promise<{ lease: Lease; expectedRevision: number }> {
  const spendBudgetId = await fundBudget(h.db, { accountId: ACCOUNT, productionId: PRODUCTION });
  await h.productions.enqueue({
    productionId: PRODUCTION,
    expectedRevision,
    nextStatus: "active",
    nextState: { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null },
    action: { id: actionId, kind: STUDIO_GENERATE_ACTION_KIND, paid: false, payload: payload as unknown as Json, spendBudgetId },
  });
  await h.db.transaction(async (tx) => {
    const path = hostedActionOperationIndexPath(ACCOUNT, actionId);
    if ((await tx.get(path)) === null) tx.create(path, emptyActionOperationIndex(PRODUCTION, actionId));
  });
  const lease = await h.productions.claim(PRODUCTION, actionId, expectedRevision + 1, "worker", `claim-${actionId}`, 1_000_000);
  if (lease === null) throw new Error("claim failed");
  return { lease, expectedRevision: expectedRevision + 1 };
}

async function prepareOf(h: Harness, run: { lease: Lease; expectedRevision: number }): Promise<PreparedStudioAdmission> {
  const prepared = await h.authority.prepare?.({ productionId: PRODUCTION, operationId: "probe", expectedRevision: run.expectedRevision, lease: run.lease, phase: "begin" });
  if (prepared === undefined || prepared === null) throw new Error("the studio authority prepares a new admission");
  return prepared as PreparedStudioAdmission;
}

/** A provider quote as the process writes one: its evidence record first, then the answer that names it. */
async function providerQuote(db: StateDatabase, input: Parameters<Quote>[0], clock: () => number): Promise<SelectionQuote | null> {
  const route = studioRouteFor(input.candidate.provider, input.operationClass);
  if (route === null) return null;
  const evidence: StudioQuoteEvidence = {
    format: STUDIO_QUOTE_EVIDENCE_FORMAT,
    accountId: ACCOUNT,
    productionId: input.productionId,
    actionId: input.actionId,
    provider: input.candidate.provider,
    model: input.candidate.model,
    endpointId: route.endpointId,
    requestDigest: operationInputDigest(input.request as unknown as Json),
    transportDigest: operationTransportDigest(input.prepared.transport),
    input: { model: input.candidate.model } as Json,
    responseDigest: operationInputDigest({ response: "calculate" } as Json),
    estimated: false,
    priceMicros: 1_000,
    maximumMicros: 1_000,
    observedAtMs: clock(),
  };
  const ref = await recordStudioQuoteEvidence(db, evidence);
  return { provider: input.candidate.provider, model: input.candidate.model, ref, accountId: ACCOUNT, maximumMicroUsd: 1_000, source: "provider_quote", current: true };
}

describe("the eligibility pre-pass (L45): only permitted, eligible candidates are prepared and priced", () => {
  const routedStill: ModelRef[] = [
    { provider: "fal", model: "fal-ai/flux/dev" },
    { provider: "atlasCloud", model: "atlas:black-forest-labs/flux-dev" },
  ];

  test("a permitted model removed from the catalog and a model the rule does not permit are never quoted", async () => {
    const [first, second] = routedStill;
    if (first === undefined || second === undefined) throw new Error("the catalog needs two routed still models");
    const removed: ModelRef = { provider: "atlasCloud", model: "removed/model" };
    const permitted = [first, second, removed];
    const quoted: string[] = [];
    const state = stateOf(permitted);
    const h = await harnessOf(state, () => NOW, () => async (input) => {
      quoted.push(keyOf(input.candidate));
      return { provider: input.candidate.provider, model: input.candidate.model, ref: `facts/${keyOf(input.candidate)}`, accountId: ACCOUNT, maximumMicroUsd: 1_000, source: "provider_facts", current: true };
    });
    const run = await enqueue(h, "action-1", 0, stillPayload(digestOf(state, STILL)));
    const prepared = await prepareOf(h, run);

    const allowed = new Set(permitted.map(keyOf));
    expect(quoted.length).toBeGreaterThan(0);
    expect(quoted.filter((key) => !allowed.has(key))).toEqual([]);
    expect(quoted).not.toContain(keyOf(removed));
    expect(allowed.has(keyOf(prepared.chosen))).toBe(true);
  });
});

describe("a refused dispatch cancels its reservation, and the next admission re-quotes at ordinal 1 (L44)", () => {
  test("a provider quote older than quoteMaxAgeMs is refused at dispatch, cancelled not_submitted, and re-quoted at ordinal 1", async () => {
    let now = NOW;
    const clock = () => now;
    const state = stateOf(null);
    const quoted: string[] = [];
    const h = await harnessOf(state, clock, (db) => async (input) => {
      quoted.push(keyOf(input.candidate));
      return providerQuote(db, input, clock);
    }, { trustedTariffKeys: {}, quoteMaxAgeMs: 5_000 });
    const inputDigest = digestOf(state, STILL);

    const first = await enqueue(h, "action-1", 0, stillPayload(inputDigest));
    const prepared = await prepareOf(h, first);
    const begun = await h.operations.beginOperation({ productionId: PRODUCTION, expectedRevision: first.expectedRevision, lease: first.lease, logicalStepId: STEP, inputBindingDigest: prepared.requestDigest });
    expect(begun.operation).toMatchObject({ admissionOrdinal: 0, state: "reserved", quoteSource: "provider_quote" });

    now = NOW + 6_000;
    await expect(h.operations.authorizeDispatch({ operationId: begun.operation.id, productionId: PRODUCTION, expectedRevision: first.expectedRevision, lease: first.lease })).rejects.toThrow("older than its maximum age");
    await h.operations.cancelReservedOperation(begun.operation.id);
    expect((await h.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, begun.operation.id)))?.state).toBe("not_submitted");
    expect((await h.budget.getStationBudget(PRODUCTION, "sources"))?.reservedMicros).toBe(0);

    const quotedBefore = quoted.length;
    const second = await enqueue(h, "action-2", first.expectedRevision, stillPayload(inputDigest, { expectedOrdinal: 1 }));
    const again = await prepareOf(h, second);
    expect(quoted.length).toBeGreaterThan(quotedBefore);
    const readmitted = await h.operations.beginOperation({ productionId: PRODUCTION, expectedRevision: second.expectedRevision, lease: second.lease, logicalStepId: STEP, inputBindingDigest: again.requestDigest });
    expect(readmitted.operation).toMatchObject({ admissionOrdinal: 1, state: "reserved", parentActionId: "action-2" });
    expect(readmitted.operation.id).toBe(hostedOperationId(PRODUCTION, STEP, 1));
  });
});
