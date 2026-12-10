import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import shotContract from "../../../../contracts/studio/documents/shot-contract/valid-sample-ep01-in01.json";
import { validateReviewDecision, validateReviewVersion } from "../../../core/src/studio/review.ts";
import { createSyntheticFactory } from "../../../core/test/synthetic-factory.ts";
import type { ArtifactType, OperationClass } from "../../../core/src/studio/common.ts";
import { validateProductionPlanV3, type ProductionPlanV3 } from "../../../core/src/production-plan-v3.ts";
import type { CatalogEntry } from "../../../core/src/provider-catalog-entry.ts";
import type { OperationCap } from "../../../core/src/operation-class-settings.ts";
import { owningStation } from "../../../core/src/operation-classes.ts";
import { selectProvider, type BudgetView, type ProviderSelection, type SelectionQuote } from "../../../core/src/provider-selection.ts";
import type { ModelRef } from "../../../core/src/provider-vocabulary.ts";
import { defaultClassRoutingRecords } from "../../../core/src/default-class-routing.ts";
import { routingArtifactId } from "../../../core/src/routing-record.ts";
import { BudgetRepository } from "../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import {
  emptyActionOperationIndex,
  hostedActionOperationIndexPath,
  hostedOperationId,
  hostedOperationPath,
  OperationRepository,
  operationInputDigest,
  type OperationAuthority,
  type ProviderOperation,
} from "../../src/hosted/operation-state.ts";
import { ProductionRepository, type Json, type Lease, type Production, type StateDatabase } from "../../src/hosted/production-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { STUDIO_ADMISSION, STUDIO_ARTIFACT_INDEX_FORMAT, STUDIO_GENERATE_ACTION_FORMAT, STUDIO_GENERATE_ACTION_KIND, STUDIO_REVIEW_HEAD_FORMAT, STUDIO_RUN_FORMAT, STUDIO_STATE_FORMAT } from "../../src/hosted/studio/kind.ts";
import {
  shotUnit,
  studioArtifactIndexPath,
  studioSubjectKey,
  studioReviewHeadPath,
  studioDigest,
  type StudioArtifactSnapshot,
  type StudioBindingState,
  type StudioGenerateActionPayload,
  type StudioPlanResolution,
  type StudioQualifiedTable,
  type StudioRunValue,
  type StudioStartFrame,
} from "../../src/hosted/studio/contract.ts";
import { studioBoardIndexSchema } from "../../src/hosted/studio/board-index-record.ts";
import { evaluateStudio, type StudioEvaluation } from "../../src/hosted/studio/evaluation.ts";
import { loadPipeline } from "../../src/load.ts";
import type { BacklotRunState } from "../../src/run.ts";
import { confirmedProduceRelease, f1Policy, f1Release } from "./fixtures/synthetic-production.ts";
import { studioApprovedShotStudy, studioArtifactInputDigest, studioGateBinding, studioRecordedDecisionBinding } from "../../src/hosted/studio/graph.ts";
import { StudioControllerRefused } from "../../src/hosted/studio/controller-core.ts";
import {
  approvedStartFrame,
  createStudioOperationAuthority,
  loadStudioAdmissionFacts,
  prepareStudioAdmission,
  studioGenerationRequest,
  studioSelectionInput,
  StudioAdmissionHeld,
  type PreparedStudioAdmission,
  type StudioAdmissionContext,
  type StudioAdmissionFacts,
} from "../../src/hosted/studio/admission.ts";
import { studioHumanAuthority, type StudioReviewState } from "../../src/hosted/studio/review.ts";
import { fundBudget } from "./funding.ts";

/** Phase C3 and C4 slice S2: candidate selection, requests, and admission through beginOperation. No network, no spend. */

const FIXTURE = new URL("../../../../contracts/production-plan-v3/valid-feature-coverage.json", import.meta.url);
const ACCOUNT = "account";
const CREATED = "2026-11-12T00:00:00.000Z";
const DIGEST = `sha256:${"0".repeat(64)}`;
const BIG = 1_000_000_000_000;

const release = confirmedProduceRelease(f1Release());
const factory = createSyntheticFactory();
const loaded = loadPipeline(factory.path);
factory.cleanup();
if (!loaded.ok) throw new Error(JSON.stringify(loaded.problems));
const pipeline = loaded.spec;

/** The plan fixture with its production prohibitions replaced, so the generator is not banned unless a test says so. */
function planWith(prohibitions: readonly Record<string, string>[]): ProductionPlanV3 {
  const raw = JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, unknown>;
  raw["prohibitions"] = prohibitions;
  const shot = (raw["shots"] as Array<Record<string, unknown>>).find((item) => item["stillSource"] === "generated");
  if (!shot) throw new Error("missing generated shot fixture");
  shot["targetFrames"] = 84;
  (shot["requirements"] as Record<string, unknown>)["durationSeconds"] = 4;
  const checked = validateProductionPlanV3(raw);
  if (!checked.valid || checked.plan === undefined) throw new Error(`plan fixture does not validate: ${JSON.stringify(checked.failures)}`);
  return checked.plan;
}
const PLAN = planWith([{ kind: "text", scope: "production", detail: "No legible text in frame." }]);
const PROHIBITED_PLAN = planWith([{ kind: "generated_imagery", scope: "production", detail: "No generated imagery." }]);
const GENERATED = PLAN.shots.find((item) => item.stillSource === "generated");
const COMPOSITE = PLAN.shots.find((item) => item.stillSource === "composite");
if (GENERATED === undefined || COMPOSITE === undefined) throw new Error("the plan fixture needs a generated and a composite shot");
const SHOT = GENERATED.id;
const PLAN_DIGEST = studioDigest(PLAN);
const PLAN_RESOLUTION: StudioPlanResolution = { ok: true, digest: PLAN_DIGEST, plan: PLAN };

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
  productionId: "film",
  version: 1,
  createdAt: CREATED,
  createdBy: { kind: "system", component: "test" },
  memberships: [
    { schemaVersion: 1, scope: "production", scopeId: "film", principal: { kind: "person", accountId: "owner" }, role: "owner", grantedBy: { kind: "system", component: "test" }, grantedAt: CREATED },
    { schemaVersion: 1, scope: "production", scopeId: "film", principal: { kind: "person", accountId: "reviewer" }, role: "approver", grantedBy: { kind: "system", component: "test" }, grantedAt: CREATED },
  ],
  gates: f1Policy().gates,
  minimumScreeners: 1,
  reviewMode: "connected-agent",
  stillAttemptBudget: 3,
  qualitySampleMinimum: 10,
  maxEvaluationsPerArtifact: 3,
  animaticSound: { music: {}, effects: [], ambientBeds: [] },
};

function snapshot(artifactId: string, type: ArtifactType, content: Json | null): StudioArtifactSnapshot {
  return { artifactId, type, revision: 1, digest: content === null ? studioDigest({ artifactId }) : studioDigest(content), content, inputDigest: null };
}

/** The class routing records a production starts with, built from the catalog entries given. */
function routingArtifacts(entries: readonly CatalogEntry[]): StudioArtifactSnapshot[] {
  return defaultClassRoutingRecords({ productionId: "film", catalog: entries }).records.map((record) => snapshot(routingArtifactId(record.scope), "routing", record as unknown as Json));
}

/** The class routing records with the estimates flag on: a studio admission still admits no estimate (L28). */
function estimatingRoutingArtifacts(entries: readonly CatalogEntry[]): StudioArtifactSnapshot[] {
  return defaultClassRoutingRecords({ productionId: "film", catalog: entries }).records.map((record) =>
    snapshot(routingArtifactId(record.scope), "routing", { ...record, rules: { ...record.rules, estimates: true } } as unknown as Json),
  );
}

function standardArtifacts(entries: readonly CatalogEntry[] = loadProviderCatalog().entries): StudioArtifactSnapshot[] {
  return [
    snapshot("constraints", "constraints", CONSTRAINTS),
    snapshot("cast", "cast", CAST),
    snapshot("canon", "canon", CANON),
    snapshot(`shot-contract/${SHOT}`, "shot-contract", SHOT_CONTRACT),
    ...routingArtifacts(entries),
  ];
}

function stateOf(options: { artifacts?: StudioArtifactSnapshot[]; qualified?: StudioQualifiedTable; plan?: StudioPlanResolution; policy?: Record<string, unknown> } = {}): StudioBindingState {
  const artifacts = options.artifacts ?? standardArtifacts();
  const shotContracts = new Map<string, { shotId: string; digest: string; content: Json }>();
  for (const item of artifacts) {
    if (item.type !== "shot-contract" || item.content === null) continue;
    const shotId = item.artifactId.replace("shot-contract/", "");
    shotContracts.set(shotId, { shotId, digest: item.digest, content: item.content });
  }
  const state: StudioBindingState = {
    productionId: "film",
    artifacts: new Map(artifacts.map((item) => [item.artifactId, item])),
    policy: { ...POLICY, ...(options.policy ?? {}) } as unknown as StudioBindingState["policy"],
    release: release.release,
    plan: options.plan ?? PLAN_RESOLUTION,
    shotContracts,
    ...(options.qualified === undefined ? {} : { qualified: options.qualified }),
  };
  const current = state.artifacts as Map<string, StudioArtifactSnapshot>;
  const studyId = `board-study/${SHOT}`;
  const study = snapshot(studyId, "board-study", null);
  current.set(studyId, { ...study, inputDigest: digestOf(state, studyId) });
  const boardIndex = studioBoardIndexSchema.parse({
    format: "studio-board-index-v1",
    entries: [{ shotId: SHOT, textOnly: false, study: { artifactId: studyId, revision: study.revision, digest: study.digest } }],
    retiredStudies: [],
  });
  current.set("board", { artifactId: "board", type: "board", revision: 1, digest: studioDigest(boardIndex), content: null, inputDigest: digestOf(state, "board"), boardIndex });
  return state;
}

/** A state whose shot has an approved still, the artifact and digest the qualified table names. */
function approvedState(): StudioBindingState {
  const qualified: StudioQualifiedTable = new Map([["approved", new Map([[shotUnit(SHOT).id, { artifactId: `shot-still/${SHOT}/1`, digest: "sha256:approved" }]])]]);
  return stateOf({ qualified });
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
    schemaVersion: 1, productionId: "film", stage: "board", subject, version: 1, binding: binding.binding,
    eligibleReviewersByRole: { approver: [actor] }, viewingDigests: [], workingDocumentsShown: [], policySnapshotVersion: 1, createdAt: CREATED,
  });
  const decision = validateReviewDecision({
    schemaVersion: 1, id: "decision-1", version: 1, digests: binding.binding, actor, createdAt: CREATED, committedSequence: 2,
    subject, stage: "board", policySnapshotVersion: 1, eligibilityAtDecision: { role: "approver", scope: "production", grantedAt: CREATED },
    credentialId: "fixture-credential", challengeId: "challenge-1", decision: "approve",
  });
  if (!version.valid || !decision.valid) throw new Error("invalid board review fixture");
  const review: StudioReviewState = {
    head: { format: STUDIO_REVIEW_HEAD_FORMAT, productionId: "film", sequence: 2, nextVersion: 2, current: { [studioSubjectKey("board", subject)]: 1 } },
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
    human: studioHumanAuthority(review, state.policy, production, ACCOUNT), policy: state.policy, pipeline, productionId: "film", confirmed: release.confirmed,
  });
  const approved = studioApprovedShotStudy({ state, review, evaluation }, SHOT);
  if (!approved.ok) throw new Error(`fixture board is not approved: ${approved.reason}`);
  return { review, evaluation };
}

function catalogOf(entries: readonly CatalogEntry[]): ProviderCatalog {
  return {
    revision: "injected-catalog",
    entries,
    entry: (provider, model) => entries.find((item) => item.provider === provider && item.model === model),
    forClass: (operationClass: OperationClass) => entries.filter((item) => item.operationClasses.includes(operationClass)),
  };
}

const FULL: BudgetView = { availableMicroUsd: BIG, breached: false };

function factsOf(operationClass: OperationClass, options: { catalog?: ProviderCatalog; cap?: OperationCap; station?: BudgetView } = {}): StudioAdmissionFacts {
  const catalog = options.catalog ?? loadProviderCatalog();
  const providers = [...new Set(catalog.forClass(operationClass).map((item) => item.provider))];
  return {
    accountId: ACCOUNT,
    productionId: "film",
    operationClass,
    stationId: owningStation(operationClass),
    catalog,
    nowDate: "2026-11-12",
    cap: options.cap ?? { kind: "set", maxOperationMicroUsd: BIG },
    credentials: new Map(providers.map((provider) => [provider, { revision: 1, state: "active" }])),
    budgets: { production: FULL, station: options.station ?? FULL },
  };
}

function quoteOf(model: ModelRef, micros: number): SelectionQuote {
  return { provider: model.provider, model: model.model, ref: `${model.provider}/${model.model}`, accountId: ACCOUNT, maximumMicroUsd: micros, source: "provider_facts", current: true };
}

/** Runs the selection the way admission does: the draft's candidates are priced, then `selectProvider` chooses. */
function selectionOf(state: StudioBindingState, operationClass: OperationClass, facts: StudioAdmissionFacts, price: (model: ModelRef) => number): ProviderSelection {
  const plan = studioSelectionInput({ state, shotId: SHOT, operationClass, accountId: ACCOUNT, facts });
  if (plan.status === "held") throw new Error(`the selection is held before any quote: ${plan.reason}`);
  return selectProvider({ ...plan.draft.input, quotes: plan.draft.quoteCandidates.map((model) => quoteOf(model, price(model))) });
}

/** Prices one model at one, and every other at a large amount. */
function cheapest(target: (model: ModelRef) => boolean): (model: ModelRef) => number {
  return (model) => (target(model) ? 1 : 10_000);
}
/** A catalog entry sourced to carry a start frame and image-to-video, which a generated take requires. */
function capable(entry: CatalogEntry): boolean {
  const start = entry.capabilities.startFrame;
  const video = entry.capabilities.imageToVideo;
  return start !== undefined && "value" in start && start.value === true && video !== undefined && "value" in video && video.value === true;
}

/** True when the entry's sourced duration admits the seconds given, minimum and maximum, or when no duration is sourced (unknown is not excluded). */
function durationUnknownOrFits(entry: CatalogEntry, seconds: number): boolean {
  const duration = entry.limits.durationSeconds;
  return !("value" in duration) || (duration.value.min <= seconds && duration.value.max >= seconds);
}

describe("candidate selection on the real catalog (shot-video, start frame required)", () => {
  const facts = factsOf("shot-video");
  for (const mark of [
    { label: "a commercial", policy: {} },
    { label: "a non-commercial", policy: { nonCommercial: true } },
  ]) {
    const state = stateOf({ policy: mark.policy });

    test(`an Oxen model is chosen on ${mark.label} production when it is quoted cheapest`, () => {
      expect(loadProviderCatalog().forClass("shot-video").some((item) => item.provider === "oxen")).toBe(true);
      expect(selectionOf(state, "shot-video", facts, cheapest((model) => model.provider === "oxen"))).toMatchObject({ status: "selected", chosen: { provider: "oxen" } });
    });

    test(`the Atlas image-to-video Kling model is chosen on ${mark.label} production when it is quoted cheapest`, () => {
      const target = { provider: "atlasCloud", model: "kwaivgi/kling-v3.0-pro/image-to-video" };
      expect(selectionOf(state, "shot-video", facts, cheapest((model) => model.provider === target.provider && model.model === target.model))).toMatchObject({ status: "selected", chosen: target });
    });

    test(`the KIE Kling 3.0 model is chosen on ${mark.label} production when it is quoted cheapest`, () => {
      const target = { provider: "kie", model: "kling-3.0/video" };
      expect(selectionOf(state, "shot-video", facts, cheapest((model) => model.provider === target.provider && model.model === target.model))).toMatchObject({ status: "selected", chosen: target });
    });

    test(`every fal video model is excluded capability_unknown on ${mark.label} production, even at the lowest quote`, () => {
      const fal = loadProviderCatalog().forClass("shot-video").filter((item) => item.provider === "fal");
      expect(fal.length).toBeGreaterThan(0);
      const result = selectionOf(state, "shot-video", facts, cheapest((model) => model.provider === "fal"));
      if (result.status !== "selected") throw new Error(`expected a selection, got ${result.status}`);
      expect(result.chosen.provider).not.toBe("fal");
      for (const item of fal) {
        const row = result.considered.find((candidate) => candidate.provider === item.provider && candidate.model === item.model);
        expect(row?.excluded?.code).toBe("capability_unknown");
        expect(row?.excluded?.detail).toContain("startFrame");
      }
    });
  }

  test("a model whose known duration maximum is below the shot's is excluded limit_exceeded", () => {
    const target = loadProviderCatalog().forClass("shot-video").find((item) => capable(item) && "value" in item.limits.durationSeconds);
    if (target === undefined) throw new Error("the catalog holds no capable shot-video model with a sourced duration");
    const entries = loadProviderCatalog().entries.map((item) => {
      if (item.provider !== target.provider || item.model !== target.model) return item;
      const duration = item.limits.durationSeconds;
      if (!("value" in duration)) throw new Error("the duration fact must be sourced for this test");
      return { ...item, limits: { ...item.limits, durationSeconds: { value: { min: 1, max: 2 }, source: duration.source } } };
    });
    const isTarget = (model: ModelRef) => model.provider === target.provider && model.model === target.model;
    const result = selectionOf(stateOf({ artifacts: standardArtifacts(entries) }), "shot-video", factsOf("shot-video", { catalog: catalogOf(entries) }), cheapest(isTarget));
    if (result.status !== "selected") throw new Error(`expected a selection, got ${result.status}`);
    expect(isTarget(result.chosen)).toBe(false);
    expect(result.considered.find((row) => row.provider === target.provider && row.model === target.model)?.excluded?.code).toBe("limit_exceeded");
  });


  test("a shot routing record that narrows the permitted models wins over the class record", () => {
    const shotRecord = { schemaVersion: 1, scope: { kind: "shot", shotId: SHOT }, rules: { "shot-video": { permitted: [{ provider: "kie", model: "kling-3.0/video" }], mode: "cheapest_eligible", fallback: false, estimates: false } } };
    const narrowed = stateOf({ artifacts: [...standardArtifacts(), snapshot(`routing/shot/${SHOT}`, "routing", shotRecord as unknown as Json)] });
    const result = selectionOf(narrowed, "shot-video", facts, cheapest((model) => model.provider === "oxen"));
    if (result.status !== "selected") throw new Error(`expected a selection, got ${result.status}`);
    expect(result.chosen).toMatchObject({ provider: "kie", model: "kling-3.0/video" });
    expect(result.considered.some((row) => row.excluded?.code === "not_permitted")).toBe(true);
  });

  test("a routing record that admits estimates does not reach the selection: the rule the draft names admits no estimate", () => {
    const shotRecord = { schemaVersion: 1, scope: { kind: "shot", shotId: SHOT }, rules: { "shot-video": { permitted: [{ provider: "kie", model: "kling-3.0/video" }], mode: "cheapest_eligible", fallback: false, estimates: true } } };
    const estimating = stateOf({ artifacts: [...standardArtifacts(), snapshot(`routing/shot/${SHOT}`, "routing", shotRecord as unknown as Json)] });
    const plan = studioSelectionInput({ state: estimating, shotId: SHOT, operationClass: "shot-video", accountId: ACCOUNT, facts });
    if (plan.status !== "ready") throw new Error(`expected a ready selection, got ${plan.status}`);
    expect(plan.draft.input.rule.estimates).toBe(false);
  });
});

describe("the commercial mark, the cap, the routes, the prohibition and the still class", () => {
  const entries = loadProviderCatalog().forClass("shot-video").filter((item) => capable(item) && durationUnknownOrFits(item, GENERATED.requirements.durationSeconds));
  const unknownLicence = entries.map((item) => ({ ...item, licence: { ...item.licence, commercialUse: { unknown: true as const } } }));

  test("a commercial production over candidates of unknown licence is held route_unavailable, every candidate licence_unknown", () => {
    const result = selectionOf(stateOf({ artifacts: standardArtifacts(unknownLicence) }), "shot-video", factsOf("shot-video", { catalog: catalogOf(unknownLicence) }), () => 1);
    if (result.status !== "held") throw new Error(`expected a hold, got ${result.status}`);
    expect(result.reason).toBe("route_unavailable");
    expect(result.considered.length).toBe(unknownLicence.length);
    expect(result.considered.every((row) => row.excluded?.code === "licence_unknown")).toBe(true);
  });

  test("the same catalog on a non-commercial production selects", () => {
    const result = selectionOf(stateOf({ artifacts: standardArtifacts(unknownLicence), policy: { nonCommercial: true } }), "shot-video", factsOf("shot-video", { catalog: catalogOf(unknownLicence) }), () => 1);
    expect(result.status).toBe("selected");
  });

  test("no cap is held as spend_refused before any quote is asked for", () => {
    const plan = studioSelectionInput({ state: stateOf(), shotId: SHOT, operationClass: "shot-video", accountId: ACCOUNT, facts: factsOf("shot-video", { cap: { kind: "unset" } }) });
    expect(plan).toMatchObject({ status: "held", reason: "spend_refused" });
    expect(plan.status === "held" && plan.detail).toContain("no operation cap");
  });

  test("no routing record is held as route_unavailable", () => {
    const bare = stateOf({ artifacts: [snapshot("constraints", "constraints", CONSTRAINTS), snapshot("cast", "cast", CAST), snapshot("canon", "canon", CANON), snapshot(`shot-contract/${SHOT}`, "shot-contract", SHOT_CONTRACT)] });
    expect(studioSelectionInput({ state: bare, shotId: SHOT, operationClass: "shot-video", accountId: ACCOUNT, facts: factsOf("shot-video") })).toMatchObject({ status: "held", reason: "route_unavailable" });
  });

  test("a takes budget too small is held as spend_refused, and the excluded candidates say budget_exceeded", () => {
    const result = selectionOf(stateOf(), "shot-video", factsOf("shot-video", { station: { availableMicroUsd: 1, breached: false } }), () => 1_000);
    if (result.status !== "held") throw new Error(`expected a hold, got ${result.status}`);
    expect(result.reason).toBe("spend_refused");
    expect(result.considered.some((row) => row.excluded?.code === "budget_exceeded")).toBe(true);
  });

  test("a generated_imagery prohibition holds every candidate as a prohibition", () => {
    const result = selectionOf(stateOf({ plan: { ok: true, digest: studioDigest(PROHIBITED_PLAN), plan: PROHIBITED_PLAN } }), "shot-video", factsOf("shot-video"), () => 1);
    expect(result).toMatchObject({ status: "held", reason: "prohibition" });
  });

  test("a composite shot never selects a model", () => {
    expect(() => studioSelectionInput({ state: stateOf(), shotId: COMPOSITE.id, operationClass: "shot-video", accountId: ACCOUNT, facts: factsOf("shot-video") })).toThrow("never selects");
  });

  test("a still needs no video capability, so an image model is eligible", () => {
    expect(selectionOf(stateOf(), "shot-still", factsOf("shot-still"), () => 1).status).toBe("selected");
  });
});

describe("the request", () => {
  test("a take carries the approved still as its start frame, and the plan's frames, fps, duration and audio mode", () => {
    const state = approvedState();
    const approved = approvedStartFrame(state, SHOT);
    if ("unavailable" in approved) throw new Error(approved.unavailable);
    const request = studioGenerationRequest({ state, shotId: SHOT, operationClass: "shot-video", model: { provider: "kie", model: "kling-3.0/video" }, startFrame: approved, steering: [] });
    expect(request.startFrame).toEqual({ artifactId: `shot-still/${SHOT}/1`, digest: "sha256:approved" });
    expect(request).toMatchObject({ width: 1920, height: 1080, aspect: "16:9", fps: 24, frames: GENERATED.targetFrames + 2 * GENERATED.handleFrames, durationSeconds: GENERATED.requirements.durationSeconds, steering: [] });
  });

  test("a take with no start frame is refused when the shot requires one", () => {
    expect(() => studioGenerationRequest({ state: stateOf(), shotId: SHOT, operationClass: "shot-video", model: { provider: "kie", model: "kling-3.0/video" }, startFrame: null, steering: [] })).toThrow("requires its approved still");
  });

  test("a still carries the plan's resolution, no start frame, and the reject reasons as steering", () => {
    const request = studioGenerationRequest({ state: stateOf(), shotId: SHOT, operationClass: "shot-still", model: { provider: "fal", model: "fal-ai/flux-pro" }, startFrame: null, steering: ["the hand is wrong"] });
    expect(request).toMatchObject({ width: 1920, height: 1080, startFrame: null, fps: null, frames: null, durationSeconds: null, steering: ["the hand is wrong"] });
  });

  test("approvedStartFrame names the missing approval, and reads the approved still when there is one", () => {
    expect(approvedStartFrame(stateOf(), SHOT)).toMatchObject({ unavailable: expect.stringContaining("@approved") });
    expect(approvedStartFrame(approvedState(), SHOT)).toEqual({ artifactId: `shot-still/${SHOT}/1`, digest: "sha256:approved" });
  });
});

/** A database, a studio production, its budgets, credentials and class caps, and the studio authority over them. */
interface Rig {
  readonly db: MemoryStateDatabase;
  readonly productions: ProductionRepository;
  readonly operations: OperationRepository;
  readonly authority: OperationAuthority;
  readonly budget: BudgetRepository;
  readonly requests: unknown[];
  readonly context: StudioAdmissionContext;
}

async function setCredentialRevision(db: StateDatabase, revision: number): Promise<void> {
  const providers = [...new Set(loadProviderCatalog().entries.map((item) => item.provider))];
  await db.transaction(async (tx) => {
    for (const provider of providers) tx.set(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, provider)}`, { schema: 1, revision, state: "active" });
  });
}

interface RigOptions {
  readonly onPrepare?: (db: StateDatabase) => Promise<void>;
  readonly stationLimit?: number;
  readonly noCap?: boolean;
  readonly quoteSource?: SelectionQuote["source"];
}

async function rig(state: StudioBindingState, options: RigOptions = {}): Promise<Rig> {
  const db = new MemoryStateDatabase();
  const clock = () => 1000;
  const budget = new BudgetRepository(db, ACCOUNT);
  const productions = new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: 0, clock });
  const requests: unknown[] = [];
  let context: StudioAdmissionContext;
  const authority = createStudioOperationAuthority({
    db,
    accountId: ACCOUNT,
    transport: {
      prepare: async (request) => {
        requests.push(request);
        await options.onPrepare?.(db);
        return { operationClass: request.operationClass, transport: { endpointId: "fake.generate", url: "https://fake.invalid/generate", method: "POST", bodyDigest: operationInputDigest(request as unknown as Json) }, handle: request.model };
      },
      send: async () => {
        throw new Error("admission never sends");
      },
    },
    quotes: { quote: async ({ candidate }) => ({ ...quoteOf(candidate, 1_000), source: options.quoteSource ?? "provider_facts" }) },
    context: async (): Promise<StudioAdmissionContext> => context,
    clock,
  });
  const operations = new OperationRepository(db, ACCOUNT, { maxClockSkewMs: 0, clock, authority });
  const production = await productions.create("film", { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null });
  context = { state, run: runOf([]), ...approvedBoardContext(state, production) };
  await budget.createProductionBudget("film", BIG);
  await budget.createStationBudget("film", "sources", BIG);
  await budget.createStationBudget("film", "takes", options.stationLimit ?? BIG);
  await setCredentialRevision(db, 1);
  if (options.noCap !== true) {
    await db.transaction(async (tx) => {
      tx.create(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 1, classes: { "shot-still": { maxOperationMicroUsd: BIG }, "shot-video": { maxOperationMicroUsd: BIG } } });
    });
  }
  return { db, productions, operations, authority, budget, requests, context };
}

function runOf(attempts: readonly unknown[]): StudioRunValue {
  return { format: STUDIO_RUN_FORMAT, run: {} as never, evidence: [], attempts } as unknown as StudioRunValue;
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
    logicalStepId: `shot/${SHOT}/still/1`,
    expectedOrdinal: 0,
    inputDigest,
    planRevision: 1,
    planDigest: PLAN_DIGEST,
    ...overrides,
  };
}

function takePayload(inputDigest: string, overrides: Partial<StudioGenerateActionPayload> = {}): StudioGenerateActionPayload {
  return { ...stillPayload(inputDigest), artifact: "take", operationClass: "shot-video", logicalStepId: `shot/${SHOT}/take/1`, ...overrides };
}

/** Enqueues one studio generation action and claims it. The lease is what begin and prepare take. */
async function enqueue(r: Rig, actionId: string, expectedRevision: number, payload: StudioGenerateActionPayload): Promise<{ lease: Lease; expectedRevision: number }> {
  const spendBudgetId = await fundBudget(r.db, { accountId: ACCOUNT, productionId: "film" });
  await r.productions.enqueue({
    productionId: "film",
    expectedRevision,
    nextStatus: "active",
    nextState: { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null },
    action: { id: actionId, kind: STUDIO_GENERATE_ACTION_KIND, paid: false, payload: payload as unknown as Json, spendBudgetId },
  });
  await r.db.transaction(async (tx) => {
    const path = hostedActionOperationIndexPath(ACCOUNT, actionId);
    if ((await tx.get(path)) === null) tx.create(path, emptyActionOperationIndex("film", actionId));
  });
  const lease = await r.productions.claim("film", actionId, expectedRevision + 1, "worker", `claim-${actionId}`, 1000);
  if (lease === null) throw new Error("claim failed");
  return { lease, expectedRevision: expectedRevision + 1 };
}

async function prepareOf(r: Rig, run: { lease: Lease; expectedRevision: number }): Promise<PreparedStudioAdmission> {
  const prepared = await r.authority.prepare?.({ productionId: "film", operationId: "probe", expectedRevision: run.expectedRevision, lease: run.lease, phase: "begin" });
  if (prepared === undefined || prepared === null) throw new Error("the studio authority prepares a new admission");
  return prepared as PreparedStudioAdmission;
}

async function refusalOf(attempt: Promise<unknown>): Promise<unknown> {
  try {
    await attempt;
  } catch (error) {
    return error;
  }
  throw new Error("expected the attempt to be refused");
}

describe("admission through the operation repository", () => {
  test("a still is admitted at ordinal 0 on the sources station, reserving its quote there", async () => {
    const state = stateOf();
    const r = await rig(state);
    const run = await enqueue(r, "action-1", 0, stillPayload(digestOf(state, `shot-still/${SHOT}/1`)));
    const prepared = await prepareOf(r, run);
    const begun = await r.operations.beginOperation({ productionId: "film", expectedRevision: run.expectedRevision, lease: run.lease, logicalStepId: `shot/${SHOT}/still/1`, inputBindingDigest: prepared.requestDigest });
    expect(begun.operation).toMatchObject({ admissionOrdinal: 0, stationId: "sources", state: "reserved", provider: prepared.chosen.provider, model: prepared.chosen.model, requestDigest: prepared.requestDigest, transportDigest: prepared.transportDigest });
    expect(begun.operation.id).toBe(hostedOperationId("film", `shot/${SHOT}/still/1`, 0));
    expect((await r.budget.getStationBudget("film", "sources"))?.reservedMicros).toBe(begun.operation.maximumMicros);
  });

  test("a cancelled still is re-admitted at ordinal 1, and only under a new action carrying that ordinal", async () => {
    const state = stateOf();
    const r = await rig(state);
    const still = digestOf(state, `shot-still/${SHOT}/1`);
    const first = await enqueue(r, "action-1", 0, stillPayload(still));
    const prepared = await prepareOf(r, first);
    const id0 = (await r.operations.beginOperation({ productionId: "film", expectedRevision: first.expectedRevision, lease: first.lease, logicalStepId: `shot/${SHOT}/still/1`, inputBindingDigest: prepared.requestDigest })).operation.id;
    await r.operations.cancelReservedOperation(id0);
    const second = await enqueue(r, "action-2", first.expectedRevision, stillPayload(still, { expectedOrdinal: 1 }));
    const begun = await r.operations.beginOperation({ productionId: "film", expectedRevision: second.expectedRevision, lease: second.lease, logicalStepId: `shot/${SHOT}/still/1`, inputBindingDigest: prepared.requestDigest });
    expect(begun.operation).toMatchObject({ admissionOrdinal: 1, state: "reserved", parentActionId: "action-2" });
    expect(begun.operation.id).toBe(hostedOperationId("film", `shot/${SHOT}/still/1`, 1));
    expect((await r.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, id0)))?.state).toBe("not_submitted");
  });

  test("an action whose expected ordinal is not the next admission is refused at prepare", async () => {
    const state = stateOf();
    const r = await rig(state);
    const run = await enqueue(r, "action-1", 0, stillPayload(digestOf(state, `shot-still/${SHOT}/1`), { expectedOrdinal: 4 }));
    const refusal = await refusalOf(r.authority.prepare?.({ productionId: "film", operationId: "probe", expectedRevision: run.expectedRevision, lease: run.lease, phase: "begin" }) ?? Promise.resolve(null));
    expect((refusal as Error).message).toContain("admission ordinal moved");
  });

  test("a credential revision change between prepare and quote refuses the admission", async () => {
    const state = stateOf();
    let armed = false;
    const r = await rig(state, { onPrepare: async (db) => { if (armed) await setCredentialRevision(db, 2); } });
    const run = await enqueue(r, "action-1", 0, stillPayload(digestOf(state, `shot-still/${SHOT}/1`)));
    const prepared = await prepareOf(r, run);
    armed = true;
    await expect(r.operations.beginOperation({ productionId: "film", expectedRevision: run.expectedRevision, lease: run.lease, logicalStepId: `shot/${SHOT}/still/1`, inputBindingDigest: prepared.requestDigest })).rejects.toThrow("provider credential unavailable or changed");
  });

  test("a take with no approved still is refused at prepare, and the reason names the qualifier", async () => {
    const r = await rig(stateOf());
    const run = await enqueue(r, "action-1", 0, takePayload(DIGEST));
    const refusal = await refusalOf(r.authority.prepare?.({ productionId: "film", operationId: "probe", expectedRevision: run.expectedRevision, lease: run.lease, phase: "begin" }) ?? Promise.resolve(null));
    expect(refusal).toBeInstanceOf(StudioControllerRefused);
    expect((refusal as StudioControllerRefused).reasons.join(" ")).toContain("@approved");
  });

  test("a take admitted after approval carries the approved still as its start frame, and its request digest is the operation's", async () => {
    const state = approvedState();
    const r = await rig(state);
    const run = await enqueue(r, "action-1", 0, takePayload(digestOf(state, `take/${SHOT}/1`)));
    const prepared = await prepareOf(r, run);
    const sent = (r.requests as Array<{ provider: string; model: string; startFrame: StudioStartFrame }>).find((item) => item.provider === prepared.chosen.provider && item.model === prepared.chosen.model);
    expect(sent?.startFrame).toEqual({ artifactId: `shot-still/${SHOT}/1`, digest: "sha256:approved" });
    expect(operationInputDigest(sent as unknown as Json)).toBe(prepared.requestDigest);
    const begun = await r.operations.beginOperation({ productionId: "film", expectedRevision: run.expectedRevision, lease: run.lease, logicalStepId: `shot/${SHOT}/take/1`, inputBindingDigest: prepared.requestDigest });
    expect(begun.operation).toMatchObject({ admissionOrdinal: 0, stationId: "takes", requestDigest: prepared.requestDigest, parentActionId: "action-1" });
    expect((await r.budget.getStationBudget("film", "takes"))?.reservedMicros).toBe(begun.operation.maximumMicros);
  });

  test("a take whose input moved after it was queued is refused", async () => {
    const r = await rig(approvedState());
    const run = await enqueue(r, "action-1", 0, takePayload("sha256:stale"));
    const refusal = await refusalOf(r.authority.prepare?.({ productionId: "film", operationId: "probe", expectedRevision: run.expectedRevision, lease: run.lease, phase: "begin" }) ?? Promise.resolve(null));
    expect((refusal as Error).message).toContain("moved after it was queued");
  });

  test("a still whose attempt budget is spent is refused at prepare", async () => {
    const state = stateOf();
    const still = digestOf(state, `shot-still/${SHOT}/1`);
    const failed = [1, 2, 3].map((n) => ({ unitId: shotUnit(SHOT).id, kind: "still", n, mode: "generation", inputDigest: still, operationId: null, artifactId: null, outcome: "failed", at: CREATED }));
    const r = await rig(state);
    const run = await enqueue(r, "action-1", 0, stillPayload(still));
    const context = async (): Promise<StudioAdmissionContext> => ({ ...r.context, run: runOf(failed) });
    const refusal = await refusalOf(prepareStudioAdmission({ db: r.db, accountId: ACCOUNT, productionId: "film", actionId: run.lease.actionId, context, transport: { prepare: async () => { throw new Error("unreached"); }, send: async () => { throw new Error("unreached"); } }, quotes: { quote: async () => null }, clock: () => 1000 }));
    expect((refusal as Error).message).toContain("attempt budget is used");
  });

  test("a takes budget too small holds the admission as spend_refused, naming the station", async () => {
    const state = approvedState();
    const r = await rig(state, { stationLimit: 1 });
    const run = await enqueue(r, "action-1", 0, takePayload(digestOf(state, `take/${SHOT}/1`)));
    const held = await refusalOf(r.authority.prepare?.({ productionId: "film", operationId: "probe", expectedRevision: run.expectedRevision, lease: run.lease, phase: "begin" }) ?? Promise.resolve(null));
    expect(held).toBeInstanceOf(StudioAdmissionHeld);
    expect((held as StudioAdmissionHeld).reason).toBe("spend_refused");
    expect((held as StudioAdmissionHeld).detail).toContain("takes");
  });

  test("no operation cap holds the admission as spend_refused", async () => {
    const state = stateOf();
    const r = await rig(state, { noCap: true });
    const run = await enqueue(r, "action-1", 0, stillPayload(digestOf(state, `shot-still/${SHOT}/1`)));
    const held = await refusalOf(r.authority.prepare?.({ productionId: "film", operationId: "probe", expectedRevision: run.expectedRevision, lease: run.lease, phase: "begin" }) ?? Promise.resolve(null));
    expect(held).toBeInstanceOf(StudioAdmissionHeld);
    expect((held as StudioAdmissionHeld).reason).toBe("spend_refused");
    expect((held as StudioAdmissionHeld).detail).toContain("no operation cap");
  });

  test("a transform makes no selection and admits nothing", async () => {
    const state = stateOf();
    const r = await rig(state);
    const run = await enqueue(r, "action-1", 0, stillPayload(digestOf(state, `shot-still/${SHOT}/1`), { mode: "transform", operationClass: null }));
    const refusal = await refusalOf(r.authority.prepare?.({ productionId: "film", operationId: "probe", expectedRevision: run.expectedRevision, lease: run.lease, phase: "begin" }) ?? Promise.resolve(null));
    expect((refusal as Error).message).toContain("transform makes no selection");
  });

  test("cost refuses: settlement is not part of admission", async () => {
    const r = await rig(stateOf());
    await expect(r.authority.cost({} as never, {} as never, "evidence", "result")).rejects.toThrow("cost settlement is not implemented");
  });

  test("loading the facts refuses a production that is not studio-v1", async () => {
    const db = new MemoryStateDatabase();
    await new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: 0, clock: () => 1000 }).create("film", null);
    await expect(loadStudioAdmissionFacts(db, { accountId: ACCOUNT, productionId: "film" }, "shot-still", () => 1000)).rejects.toThrow("studio production not found");
  });

  test("an estimate quote is never admitted, even under a routing rule that admits estimates: it is held quote_unavailable and reserves nothing", async () => {
    const state = stateOf({ artifacts: [...standardArtifacts().filter((item) => item.type !== "routing"), ...estimatingRoutingArtifacts(loadProviderCatalog().entries)] });
    const r = await rig(state, { quoteSource: "provider_estimate" });
    const run = await enqueue(r, "action-1", 0, stillPayload(digestOf(state, `shot-still/${SHOT}/1`)));
    const held = await refusalOf(r.authority.prepare?.({ productionId: "film", operationId: "probe", expectedRevision: run.expectedRevision, lease: run.lease, phase: "begin" }) ?? Promise.resolve(null));
    expect(held).toBeInstanceOf(StudioAdmissionHeld);
    expect((held as StudioAdmissionHeld).reason).toBe("quote_unavailable");
    expect((await r.budget.getStationBudget("film", "sources"))?.reservedMicros ?? 0).toBe(0);
  });

  test("one action admits one logical step: another step or another input digest under the same action is refused, and reserves nothing", async () => {
    const state = stateOf();
    const r = await rig(state);
    const run = await enqueue(r, "action-1", 0, stillPayload(digestOf(state, `shot-still/${SHOT}/1`)));
    const prepared = await prepareOf(r, run);
    const other = `shot/${SHOT}/still/2`;
    await expect(r.operations.beginOperation({ productionId: "film", expectedRevision: run.expectedRevision, lease: run.lease, logicalStepId: other, inputBindingDigest: prepared.requestDigest })).rejects.toThrow("the admitted step is not the one this action prepared");
    await expect(r.operations.beginOperation({ productionId: "film", expectedRevision: run.expectedRevision, lease: run.lease, logicalStepId: `shot/${SHOT}/still/1`, inputBindingDigest: "arbitrary-binding" })).rejects.toThrow("the admitted step is not the one this action prepared");
    expect((await r.budget.getStationBudget("film", "sources"))?.reservedMicros ?? 0).toBe(0);
    expect(await r.db.get(hostedOperationPath(ACCOUNT, hostedOperationId("film", other, 0)))).toBeNull();
  });

  test("an artifact written while the admission is prepared refuses it, and reserves nothing", async () => {
    const state = stateOf();
    let armed = false;
    let writes = 0;
    const r = await rig(state, {
      onPrepare: async (db) => {
        if (!armed) return;
        armed = false;
        await db.transaction(async (tx) => {
          tx.create(studioArtifactIndexPath(ACCOUNT, "film", "shot-still"), { format: STUDIO_ARTIFACT_INDEX_FORMAT, productionId: "film", type: "shot-still", entries: { [`shot-still/${SHOT}/9`]: { revision: 1, digest: DIGEST } } });
        });
        writes += 1;
      },
    });
    const run = await enqueue(r, "action-1", 0, stillPayload(digestOf(state, `shot-still/${SHOT}/1`)));
    const prepared = await prepareOf(r, run);
    const firstPreparations = [...r.requests];
    expect(firstPreparations.length).toBeGreaterThan(1);
    armed = true;
    await expect(r.operations.beginOperation({ productionId: "film", expectedRevision: run.expectedRevision, lease: run.lease, logicalStepId: `shot/${SHOT}/still/1`, inputBindingDigest: prepared.requestDigest })).rejects.toThrow("moved after the admission it was prepared");
    expect(writes).toBe(1);
    expect(r.requests.slice(firstPreparations.length)).toEqual(firstPreparations.slice(0, 1));
    expect((await r.budget.getStationBudget("film", "sources"))?.reservedMicros ?? 0).toBe(0);
  });

  test("a review decision recorded after the reservation refuses dispatch, and the reservation is then cancellable", async () => {
    const state = stateOf();
    const r = await rig(state);
    const run = await enqueue(r, "action-1", 0, stillPayload(digestOf(state, `shot-still/${SHOT}/1`)));
    const prepared = await prepareOf(r, run);
    const begun = await r.operations.beginOperation({ productionId: "film", expectedRevision: run.expectedRevision, lease: run.lease, logicalStepId: `shot/${SHOT}/still/1`, inputBindingDigest: prepared.requestDigest });
    await r.db.transaction(async (tx) => {
      tx.create(studioReviewHeadPath(ACCOUNT, "film"), { format: STUDIO_REVIEW_HEAD_FORMAT, productionId: "film", sequence: 1, nextVersion: 2, current: {} });
    });
    await expect(r.operations.authorizeDispatch({ operationId: begun.operation.id, productionId: "film", expectedRevision: run.expectedRevision, lease: run.lease })).rejects.toThrow("moved after the admission it was reserved");
    await r.operations.cancelReservedOperation(begun.operation.id);
    expect((await r.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, begun.operation.id)))?.state).toBe("not_submitted");
  });
});
