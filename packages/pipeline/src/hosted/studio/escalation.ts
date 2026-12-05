import { randomBytes } from "node:crypto";
import { knownValue, type CatalogEntry, type ModelCapability } from "../../../../core/src/provider-catalog-entry.ts";
import { OPERATION_CLASSES, type OperationClass } from "../../../../core/src/operation-classes.ts";
import { selectProvider } from "../../../../core/src/provider-selection.ts";
import type { ModelRef } from "../../../../core/src/provider-vocabulary.ts";
import { validateRoutingRecord, type ShotRoutingRecord } from "../../../../core/src/routing-record.ts";
import { validateStudioEscalationApplied } from "../../../../core/src/studio/escalation-applied.ts";
import { validateReviewDecision, type StudioReviewDecision, type StudioReviewOutcome } from "../../../../core/src/studio/review.ts";
import { hostedOperationPath, type ProviderOperation } from "../operation-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../provider-catalog.ts";
import { hostedProductionPath, StateConflict, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { approvedStartFrame, loadStudioAdmissionFacts, studioGenerationRequest } from "./admission.ts";
import { prepareStudioArtifactRevision, prepareStudioArtifactWrite, readStudioArtifact, writePreparedStudioArtifactRevisions } from "./artifact-store.ts";
import { loadStudioAppliedEscalations, readStudioEscalationApplied, studioEscalationAppliedPath, studioEscalationClaimPath } from "./applied-escalations.ts";
import { studioShotAttempts } from "./attempts.ts";
import { studioClassReadiness } from "./class-readiness.ts";
import { studioDigest, studioHeadPath, studioReviewChallengePath, studioReviewConsumedPath, studioReviewDecisionPath, studioReviewHeadPath, studioSubjectKey, type StudioAttempt, type StudioControllerHead, type StudioRuntime } from "./contract.ts";
import { readStudioProductionView, type StudioProductionView } from "./controller.ts";
import { fenceStudioWorkDatabase, sameStudioCommitFence, studioCommitFence, type StudioAddress, type StudioCommitFence } from "./controller-core.ts";
import { loadStudioCheckCalls } from "./control-standing.ts";
import { studioRequestShape } from "./request-shape.ts";
import { challengeIdOf, type StudioReviewChallengeRecord, type StudioReviewConsumed, type StudioReviewState } from "./review.ts";
import { readStudioReviewVersion, type StudioReviewHead } from "./review-records.ts";
import type { StudioReads } from "./views.ts";
import { studioTransformClosed, studioTransformFacts, type StudioEscalationTransform, type StudioTransformFacts } from "./production-transforms.ts";

export interface StudioEscalationChoice {
 readonly id: string;
 readonly label: string;
 readonly line: string;
 readonly enabled: boolean;
 readonly why: string | null;
 readonly link: { readonly href: string; readonly label: string } | null;
 /** Hard ceiling for both attempts, in micro-USD. Null for a no-cost choice. */
 readonly maximumMicros: number | null;
}

type Context = "still" | "take";
type Reader = Pick<StateTransaction, "get">;
interface Snapshot {
 readonly view: StudioProductionView;
 readonly shotId: string;
 readonly context: Context;
 readonly afterAttempt: number;
 readonly failedModel: ModelRef | null;
 readonly failedOperationId: string | null;
 readonly fence: StudioCommitFence;
 readonly productionRevision: number;
 readonly headDigest: string;
 /** What only the media store knows about the transforms, read once with the shot. */
 readonly transform: StudioTransformFacts;
}

export class StudioEscalationRefused extends Error {
 constructor(readonly code: "choice_unavailable" | "model_not_eligible" | "view_changed", message: string) {
  super(message);
  this.name = "StudioEscalationRefused";
 }
}

/** Another call holds the claim on this decision's take: it is being made, so nothing is made here. */
export class StudioEscalationInFlight extends StateConflict {
 constructor(readonly decisionId: string) {
  super("this decision's take is being made by another call");
  this.name = "StudioEscalationInFlight";
 }
}
const sameModel = (left: ModelRef, right: ModelRef) => left.provider === right.provider && left.model === right.model;
const modelChoiceId = (model: ModelRef) => `model:${model.provider}/${model.model}`;
function modelOfChoice(id: string): ModelRef | null {
 if (!id.startsWith("model:")) return null;
 const slash = id.indexOf("/", 6);
 if (slash <= 6 || slash === id.length - 1) return null;
 return { provider: id.slice(6, slash), model: id.slice(slash + 1) };
}
function catalogOf(rt: StudioRuntime): ProviderCatalog {
 const loaded = loadProviderCatalog();
 if (rt.catalog === undefined) return loaded;
 const entries = rt.catalog;
 return { revision: studioDigest(entries), entries, entry: (provider, model) => entries.find((entry) => entry.provider === provider && entry.model === model), forClass: (operationClass) => entries.filter((entry) => entry.operationClasses.includes(operationClass)) };
}
function databaseOf(reader: Reader): StateDatabase {
 return { get: reader.get.bind(reader), transaction: async () => { throw new StateConflict("nested escalation transaction"); }, listActions: async () => { throw new StateConflict("actions are unavailable in an escalation snapshot"); } };
}
function withoutDecision(review: StudioReviewState, decisionId: string | undefined): StudioReviewState {
 if (decisionId === undefined) return review;
 return { ...review, versions: review.versions.map((item) => ({ ...item, decisions: item.decisions.filter((decision) => decision.id !== decisionId) })) };
}

/** Match generation's numbering: held and not-submitted numbers can be reused. */
export function studioEscalationAttemptBoundary(shotId: string, context: "still" | "take", attempts: readonly Pick<StudioAttempt, "unitId" | "kind" | "n" | "outcome">[], artifactIds: Iterable<string>): number {
 const prefix = `${context === "still" ? "shot-still" : "take"}/${shotId}/`;
 let highest = 0;
 for (const id of artifactIds) {
  if (!id.startsWith(prefix)) continue;
  const suffix = id.slice(prefix.length);
  if (!/^[1-9][0-9]*$/.test(suffix)) continue;
  const n = Number(suffix);
  if (!Number.isSafeInteger(n)) throw new StateConflict("invalid numbered escalation artifact");
  highest = Math.max(highest, n);
 }
 for (const attempt of attempts) {
  if (attempt.unitId !== `shot/${shotId}` || attempt.kind !== context || (attempt.outcome !== "result" && attempt.outcome !== "failed")) continue;
  if (!Number.isSafeInteger(attempt.n) || attempt.n < 1) throw new StateConflict("invalid escalation attempt number");
  highest = Math.max(highest, attempt.n);
 }
 return highest;
}

/** Freeze the run, review sequence and artifact state used to decide what this shot can do. */
async function snapshotOf(rt: StudioRuntime, address: StudioAddress, shotId: string, reads: StudioReads, excludeDecisionId?: string): Promise<Snapshot> {
 const before = await studioCommitFence(rt.db, address);
 const view = await readStudioProductionView(rt.db, address, reads.release);
 if (view.run === null || view.head === null || !view.state.plan.ok) throw new StudioEscalationRefused("choice_unavailable", "The shot has no current production run.");
 const shot = view.state.plan.plan.shots.find((item) => item.id === shotId);
 if (shot === undefined) throw new StudioEscalationRefused("choice_unavailable", "The shot is not in the current plan.");
 const review = withoutDecision(view.review, excludeDecisionId);
 const applied = await loadStudioAppliedEscalations(rt.db, address, review);
 const attempts = studioShotAttempts({ state: view.state, run: view.run, review, policy: view.state.policy, shotId, applied });
 const context = attempts.escalation.stage;
 if (!attempts.escalation.required || context === null) throw new StudioEscalationRefused("choice_unavailable", "This shot does not currently need escalation.");
 const candidate = [...attempts[context].attempts].filter((item) => item.operationId !== null).sort((a, b) => b.at.localeCompare(a.at) || b.n - a.n)[0];
 const operationId = candidate?.operationId ?? null;
 const operation = operationId === null ? null : await rt.db.get<ProviderOperation>(hostedOperationPath(address.accountId, operationId));
 const failedModel = operation !== null && operation.id === operationId && operation.productionId === address.productionId
  && operation.logicalStepId.startsWith(`shot/${shotId}/${context}/`) && typeof operation.provider === "string" && typeof operation.model === "string"
  ? { provider: operation.provider, model: operation.model } : null;
 const transform = await studioTransformFacts(rt, address, view.state, shotId);
 const after = await studioCommitFence(rt.db, address);
 if (!sameStudioCommitFence(before, after) || (view.review.head?.sequence ?? null) !== after.reviewSequence) throw new StudioEscalationRefused("view_changed", "The shot changed while its choices were read.");
 const snapshot: Snapshot = { view, shotId, context, afterAttempt: studioEscalationAttemptBoundary(shotId, context, view.run.attempts ?? [], view.state.artifacts.keys()), failedModel, failedOperationId: operationId, fence: after, productionRevision: view.production.revision, headDigest: view.head.runRef.digest, transform };
 await rt.db.transaction((tx) => assertSnapshot(tx, address, snapshot));
 return snapshot;
}

async function assertSnapshot(reader: Reader, address: StudioAddress, snapshot: Snapshot): Promise<void> {
 const production = await reader.get<Production>(hostedProductionPath(address.accountId, address.productionId));
 const head = await reader.get<StudioControllerHead>(studioHeadPath(address.accountId, address.productionId));
 if (production === null || production.revision !== snapshot.productionRevision || production.status === "cancelled" || production.status === "completed"
  || head === null || head.runRef.digest !== snapshot.headDigest || !sameStudioCommitFence(await studioCommitFence(reader, address), snapshot.fence)) {
  throw new StudioEscalationRefused("view_changed", "The shot or its review changed.");
 }
 const release = snapshot.view.state.release;
 if (release !== null) {
  const ordered = (calls: ReadonlyMap<string, unknown>) => [...calls.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const current = await loadStudioCheckCalls(reader, release, snapshot.view.checkCatalog);
  if (studioDigest(ordered(current)) !== studioDigest(ordered(snapshot.view.checkCalls))) throw new StudioEscalationRefused("view_changed", "The shot's checks changed.");
 }
 if (snapshot.failedOperationId !== null) {
  const operation = await reader.get<ProviderOperation>(hostedOperationPath(address.accountId, snapshot.failedOperationId));
  const model = operation === null ? null : { provider: operation.provider, model: operation.model };
  if (studioDigest(model) !== studioDigest(snapshot.failedModel)) throw new StudioEscalationRefused("view_changed", "The failed attempt changed.");
 }
}

function exactMoney(micros: number): string {
 if (!Number.isSafeInteger(micros) || micros < 0) throw new StateConflict("invalid escalation ceiling");
 const fraction = String(micros % 1_000_000).padStart(6, "0").replace(/0+$/, "");
 return `$${Math.floor(micros / 1_000_000)}.${fraction.padEnd(2, "0")}`;
}
function identity(entry: CatalogEntry | undefined): string | null {
 return entry === undefined ? null : knownValue(entry.identity)?.id ?? null;
}

/** The selector is used only with synthetic non-spending quotes to check eligibility. Admission still obtains its own bounded quote. */
async function choicesFrom(rt: StudioRuntime, reader: Reader, address: StudioAddress, snapshot: Snapshot): Promise<StudioEscalationChoice[]> {
 const state = snapshot.view.state;
 if (!state.plan.ok) throw new StudioEscalationRefused("choice_unavailable", "The production plan is unavailable.");
 const plan = state.plan.plan;
 const shot = plan.shots.find((item) => item.id === snapshot.shotId);
 if (shot === undefined) throw new StudioEscalationRefused("choice_unavailable", "The shot is not in the current plan.");
 const context = snapshot.context;
 const cls: OperationClass = context === "take" ? "shot-video" : "shot-still";
 const catalog = catalogOf(rt);
 const db = databaseOf(reader);
 const now = (rt.clock ?? Date.now)();
 const models: StudioEscalationChoice[] = [];
 const failed = snapshot.failedModel;
 const failedIdentity = failed === null ? null : identity(catalog.entry(failed.provider, failed.model));
 const approved = approvedStartFrame(state, snapshot.shotId);
 if (shot.stillSource === "generated" && failed !== null && failedIdentity !== null && (context === "still" || !("unavailable" in approved))) {
  const readiness = await studioClassReadiness(db, address.accountId, cls, { commercial: state.policy.nonCommercial !== true, pin: null, draft: "any", catalog, now });
  if (readiness.kind === "ready") {
   const facts = await loadStudioAdmissionFacts(db, address, cls, () => now, catalog, context === "take" ? "takes" : "sources");
   if (facts.cap.kind === "set" && facts.cap.maxOperationMicroUsd > 0 && Number.isSafeInteger(facts.cap.maxOperationMicroUsd * 2)) {
    const maximumMicros = facts.cap.maxOperationMicroUsd * 2;
    for (const model of readiness.candidates) {
     const entry = catalog.entry(model.provider, model.model);
     if (entry === undefined || sameModel(model, failed) || identity(entry) === null) continue;
     const startFrame = context === "take" && !("unavailable" in approved) ? approved : null;
     const request = studioGenerationRequest({ state, shotId: snapshot.shotId, operationClass: cls, model, startFrame, steering: [] });
     if (!studioRequestShape(entry, request).usable) continue;
     const names: ModelCapability[] = [...OPERATION_CLASSES[cls].requiredCapabilities];
     if (context === "take") names.push(...shot.requirements.capabilities, "startFrame");
     const selected = selectProvider({
      accountId: address.accountId, candidates: [model],
      rule: { mode: "pinned", permitted: [model], pin: model, fallback: false, estimates: false },
      requirements: {
       generatorProhibited: plan.prohibitions.some((item) => item.kind === "generated_imagery" && (item.scope === "production" || item.shotId === snapshot.shotId)),
       capabilities: [...new Set(names)],
       limits: { aspectRatio: plan.aspectRatio, resolution: plan.resolution, ...(context === "take" ? { durationSeconds: shot.requirements.durationSeconds } : {}) },
       commercialUse: state.policy.nonCommercial !== true,
      },
      catalog: { kind: "consulted", revision: catalog.revision, entries: [entry], nowDate: facts.nowDate },
      credentials: [...facts.credentials].map(([provider, record]) => ({ provider, state: record.state === "active" || record.state === "revoked" || record.state === "failing" ? record.state : "missing" })),
      quotes: [{ ...model, ref: "eligibility-only", accountId: address.accountId, maximumMicroUsd: 1, source: "provider_facts", current: true }],
      maxOperationMicroUsd: facts.cap.maxOperationMicroUsd,
      budgets: { kind: "consulted", production: facts.budgets.production, ...(facts.budgets.station === undefined ? {} : { station: facts.budgets.station }) },
     });
     if (selected.status !== "selected") continue;
     models.push({ id: modelChoiceId(model), label: `Make one more ${context} with ${entry.name} on ${model.provider}`, line: `At most ${exactMoney(maximumMicros)} on your keys. Two tries.`, enabled: true, why: null, link: null, maximumMicros });
    }
   }
  }
 }
 models.sort((a, b) => {
  const left = modelOfChoice(a.id)!, right = modelOfChoice(b.id)!;
  return left.model.localeCompare(right.model) || left.provider.localeCompare(right.provider);
 });
const closed = await studioTransformClosed(rt, reader, address, state, snapshot.shotId, snapshot.transform, now);
return [...models,
{ id: "still_frame", label: "Hold the approved still for the shot's length", line: "No cost.", enabled: closed.still_frame === null, why: closed.still_frame, link: null, maximumMicros: null },
{ id: "stock", label: "Use the licensed footage the shot list names", line: "No cost.", enabled: closed.stock === null, why: closed.stock, link: null, maximumMicros: null },
 { id: "amend_contract", label: "Change the shot on Shot list", line: "No cost. The shot's still and takes are made again after the change.", enabled: true, why: null, link: { href: `/studio/${encodeURIComponent(address.productionId)}/shot-plan`, label: "Shot list" }, maximumMicros: null },
 { id: "stop_shot", label: "Stop this shot", line: "Nothing more is made for this shot until the shot list changes.", enabled: true, why: null, link: null, maximumMicros: null },
 ];
}

/** Includes the exact ordered labels, enabled state and hard ceilings shown to the person. */
export function studioEscalationChoicesDigest(choices: readonly StudioEscalationChoice[]): string { return studioDigest(choices); }
export async function studioEscalationChoices(rt: StudioRuntime, address: StudioAddress, shotId: string, reads: StudioReads): Promise<readonly StudioEscalationChoice[]> {
 const snapshot = await snapshotOf(rt, address, shotId, reads);
 const choices = await choicesFrom(rt, rt.db, address, snapshot);
 await rt.db.transaction(async (tx) => { await assertSnapshot(tx, address, snapshot); if (studioEscalationChoicesDigest(await choicesFrom(rt, tx, address, snapshot)) !== studioEscalationChoicesDigest(choices)) throw new StudioEscalationRefused("view_changed", "The choices changed while they were read."); });
 return choices;
}

/** No choice can manufacture a model or select a disabled transform. */
export function studioEscalationOutcomeOf(choiceId: string, choices: readonly StudioEscalationChoice[], failedModel: ModelRef | null, catalog: ProviderCatalog): StudioReviewOutcome {
 const selected = choices.find((choice) => choice.id === choiceId && choice.enabled);
 if (selected === undefined) throw new StudioEscalationRefused("choice_unavailable", "That choice is not open for this shot any more.");
 if (choiceId === "amend_contract" || choiceId === "stop_shot") return { kind: choiceId };
 if (choiceId === "still_frame" || choiceId === "stock") return { kind: "execute_substitution", substitution: choiceId };
 const model = modelOfChoice(choiceId);
 if (model === null || failedModel === null || sameModel(model, failedModel)) throw new StudioEscalationRefused("model_not_eligible", "That model cannot make this shot on your keys.");
 const chosenIdentity = identity(catalog.entry(model.provider, model.model));
 const failedIdentity = identity(catalog.entry(failedModel.provider, failedModel.model));
 if (chosenIdentity === null || failedIdentity === null) throw new StudioEscalationRefused("model_not_eligible", "The model identity is not on record.");
 return { kind: "execute_substitution", substitution: chosenIdentity === failedIdentity ? "same_family" : "alternate_model", model };
}
function choiceIdOf(outcome: StudioReviewOutcome): string {
 if (outcome.kind !== "execute_substitution") return outcome.kind;
 if (outcome.substitution === "still_frame" || outcome.substitution === "stock") return outcome.substitution;
 if (!("model" in outcome) || outcome.model === undefined) throw new StudioEscalationRefused("model_not_eligible", "A new model substitution must name its model.");
 return modelChoiceId(outcome.model);
}

export interface StudioEscalationSelection {
 readonly outcome: StudioReviewOutcome;
 readonly choice: StudioEscalationChoice;
 readonly choicesDigest: string;
 /** Invoke inside the same transaction that prepares or records the passkey decision. */
 readonly guard: (tx: StateTransaction) => Promise<void>;
}
async function selectionFrom(rt: StudioRuntime, address: StudioAddress, snapshot: Snapshot, outcome: StudioReviewOutcome, expectedDigest: string, strict = true): Promise<StudioEscalationSelection> {
 const choices = await choicesFrom(rt, rt.db, address, snapshot);
 const choicesDigest = studioEscalationChoicesDigest(choices);
 if (choicesDigest !== expectedDigest) throw new StudioEscalationRefused("view_changed", "The displayed choices changed.");
 const id = choiceIdOf(outcome);
 const expected = studioEscalationOutcomeOf(id, choices, snapshot.failedModel, catalogOf(rt));
 if (studioDigest(expected) !== studioDigest(outcome)) throw new StudioEscalationRefused("model_not_eligible", "The selected model identity changed.");
 const choice = choices.find((item) => item.id === id)!;
 return {
  outcome: expected, choice, choicesDigest, guard: async (tx) => {
   await assertSnapshot(tx, address, snapshot);
   const fresh = await choicesFrom(rt, tx, address, snapshot);
   if (strict && studioEscalationChoicesDigest(fresh) !== choicesDigest) throw new StudioEscalationRefused("view_changed", "The choices or their ceilings changed.");
   const current = studioEscalationOutcomeOf(id, fresh, snapshot.failedModel, catalogOf(rt));
   if (studioDigest(current) !== studioDigest(expected)) throw new StudioEscalationRefused("model_not_eligible", "That model cannot make this shot on your keys.");
  }
 };
}
/** Reconstruct from the signed outcome at both prepare and record, never from an untrusted model selection. */
export async function prepareStudioEscalationSelection(rt: StudioRuntime, address: StudioAddress, shotId: string, outcome: StudioReviewOutcome, reads: StudioReads, expectedChoicesDigest: string): Promise<StudioEscalationSelection> {
 return selectionFrom(rt, address, await snapshotOf(rt, address, shotId, reads), outcome, expectedChoicesDigest);
}

/** Resolve the id the person pressed against the current displayed choices. */
export async function prepareStudioEscalationChoice(rt: StudioRuntime, address: StudioAddress, shotId: string, choiceId: string, reads: StudioReads, expectedChoicesDigest: string): Promise<StudioEscalationSelection> {
 const snapshot = await snapshotOf(rt, address, shotId, reads);
 const choices = await choicesFrom(rt, rt.db, address, snapshot);
 if (studioEscalationChoicesDigest(choices) !== expectedChoicesDigest) throw new StudioEscalationRefused("view_changed", "The displayed choices changed.");
 const outcome = studioEscalationOutcomeOf(choiceId, choices, snapshot.failedModel, catalogOf(rt));
 return selectionFrom(rt, address, snapshot, outcome, expectedChoicesDigest);
}

/**
 * What a person's call consented to: the choice and the ceiling they were shown, bound to the challenge their passkey
 * answers. It is written when the call is prepared and never changes. A model choice is applied only while it still
 * stays under that ceiling, so a model cannot be spent on beyond what was shown.
 */
export interface StudioEscalationConsent {
 readonly challengeId: string;
 readonly shotId: string;
 readonly choiceId: string;
 readonly maximumMicros: number | null;
 readonly choicesDigest: string;
}

export function studioEscalationConsentPath(address: StudioAddress, challengeId: string): string {
 return `${studioReviewChallengePath(address.accountId, address.productionId, challengeId)}/escalationChoice/current`;
}

/**
 * The signed maximum of the choice a challenge consented to: what a model choice may spend, and the amount the decision's budget is
 * recorded at. Null for a choice that costs nothing and for a challenge with no consent.
 */
export async function studioEscalationConsentMaximum(reader: Reader, address: StudioAddress, challengeId: string): Promise<number | null> {
 const consent = await reader.get<StudioEscalationConsent>(studioEscalationConsentPath(address, challengeId));
 return consent === null || typeof consent.maximumMicros !== "number" ? null : consent.maximumMicros;
}

/** Records the consent of a prepared escalation call once. A second record of the same challenge must be the same consent. */
export async function recordStudioEscalationConsent(db: StateDatabase, address: StudioAddress, input: { readonly challengeId: string; readonly shotId: string; readonly selection: StudioEscalationSelection }): Promise<StudioEscalationConsent> {
 const consent: StudioEscalationConsent = { challengeId: input.challengeId, shotId: input.shotId, choiceId: input.selection.choice.id, maximumMicros: input.selection.choice.maximumMicros, choicesDigest: input.selection.choicesDigest };
 const path = studioEscalationConsentPath(address, input.challengeId);
 await db.transaction(async (tx) => {
  const existing = await tx.get<StudioEscalationConsent>(path);
  if (existing === null) { tx.create(path, consent); return; }
  if (studioDigest(existing) !== studioDigest(consent)) throw new StateConflict("the escalation consent of this challenge moved");
 });
 return consent;
}

/**
 * The authority `applyStudioEscalationOutcome` needs for a model: the decision's own challenge consented to this choice. It answers
 * the ceiling the person signed, which the application records and admission then keeps to. A limit raised after the passkey does not
 * refuse a signed choice (the application is a later transaction) and does not raise what it may spend: the signed ceiling stays.
 */
export function studioEscalationConsentAuthority(address: StudioAddress): NonNullable<StudioEscalationApplyOptions["assertApprovedChoice"]> {
 return async (tx, decision, choice) => {
  const consent = await tx.get<StudioEscalationConsent>(studioEscalationConsentPath(address, decision.challengeId));
  if (consent === null || consent.challengeId !== decision.challengeId || decision.subject.kind !== "shot" || consent.shotId !== decision.subject.shotId
   || consent.choiceId !== choice.id || consent.maximumMicros === null || choice.maximumMicros === null) {
   throw new StudioEscalationRefused("choice_unavailable", "The ceiling you approved is not the one this choice would spend.");
  }
  return consent.maximumMicros;
 };
}

/**
 * What a person's passkey may record. Read again inside the recording transaction, the shot must still offer exactly the choices,
 * each with its ceiling, that the call was prepared against. A cap that moved between the two leaves the passkey unspent and the
 * shot owed a fresh call, instead of a decision nothing can apply.
 */
export async function studioEscalationRecordGuard(rt: StudioRuntime, address: StudioAddress, input: { readonly challengeId: string; readonly shotId: string; readonly reads: StudioReads }): Promise<(reader: Reader) => Promise<void>> {
 const snapshot = await snapshotOf(rt, address, input.shotId, input.reads);
 return async (reader) => {
  await assertSnapshot(reader, address, snapshot);
  const consent = await reader.get<StudioEscalationConsent>(studioEscalationConsentPath(address, input.challengeId));
  if (consent === null || consent.challengeId !== input.challengeId || consent.shotId !== input.shotId) throw new StudioEscalationRefused("choice_unavailable", "This call has no recorded choice.");
  const fresh = await choicesFrom(rt, reader, address, snapshot);
  const choice = fresh.find((item) => item.id === consent.choiceId);
  if (studioEscalationChoicesDigest(fresh) !== consent.choicesDigest || choice === undefined || !choice.enabled || choice.maximumMicros !== consent.maximumMicros) {
   throw new StudioEscalationRefused("view_changed", "The choices or their ceilings changed since you were shown them. Choose again.");
  }
 };
}

/** The transform makes two tool calls in turn, each with its own ten minute deadline: a claim outlives both. */
const TRANSFORM_CLAIM_MS = 25 * 60 * 1000;
interface TransformClaim { readonly format: "studio-escalation-claim-v1"; readonly decisionId: string; readonly token: string; readonly claimedAtMs: number }

/**
 * Claims the render and the probe of a decision's take before anyone runs them. The claim is one create (or one takeover of a claim
 * older than the render may take) in one transaction, so two calls cannot both render: the second finds the live claim.
 */
async function claimEscalationTransform(rt: StudioRuntime, address: StudioAddress, decisionId: string): Promise<"applied" | "held" | { readonly token: string }> {
 const path = studioEscalationClaimPath(address, decisionId);
 const now = (rt.clock ?? Date.now)();
 const token = `claim_${randomBytes(16).toString("hex")}`;
 return rt.db.transaction(async (tx) => {
  if (await readStudioEscalationApplied(tx, address, decisionId) !== null) return "applied" as const;
  const existing = await tx.get<TransformClaim>(path);
  if (existing !== null && now < existing.claimedAtMs + TRANSFORM_CLAIM_MS) return "held" as const;
  const claim: TransformClaim = { format: "studio-escalation-claim-v1", decisionId, token, claimedAtMs: now };
  if (existing === null) tx.create(path, claim); else tx.set(path, claim);
  return { token };
 });
}

async function releaseEscalationTransformClaim(rt: StudioRuntime, address: StudioAddress, decisionId: string, token: string): Promise<void> {
 const path = studioEscalationClaimPath(address, decisionId);
 await rt.db.transaction(async (tx) => {
  const existing = await tx.get<TransformClaim>(path);
  if (existing !== null && existing.token === token) tx.delete(path);
 });
}


async function signedDecision(reader: Reader, address: StudioAddress, decisionId: string): Promise<StudioReviewDecision> {
 const checked = validateReviewDecision(await reader.get<unknown>(studioReviewDecisionPath(address.accountId, address.productionId, decisionId)));
 if (!checked.valid || checked.value.id !== decisionId || checked.value.stage !== "escalation" || checked.value.subject.kind !== "shot" || checked.value.outcome === undefined) throw new StudioEscalationRefused("choice_unavailable", "The recorded escalation decision is unavailable.");
 const decision = checked.value;
 const version = await readStudioReviewVersion(reader, address, decision.version);
 const head = await reader.get<StudioReviewHead>(studioReviewHeadPath(address.accountId, address.productionId));
 const challenge = await reader.get<StudioReviewChallengeRecord>(studioReviewChallengePath(address.accountId, address.productionId, decision.challengeId));
 const consumed = await reader.get<StudioReviewConsumed>(studioReviewConsumedPath(address.accountId, address.productionId, decision.challengeId));
 const subjectKey = studioSubjectKey("escalation", decision.subject);
 const expectedDecisionId = `decision-${studioDigest({ challengeId: decision.challengeId, subjectKey }).slice("sha256:".length)}`;
 const expectedChallengeId = challenge === null || challenge.challenge.outcome === undefined || challenge.preparedWorkEpoch === undefined ? null : challengeIdOf(address, challenge.challenge.version, challenge.actor, {
  outcome: challenge.challenge.outcome, ...(challenge.reason === undefined ? {} : { reason: challenge.reason }),
  ...(challenge.viewDigest === undefined ? {} : { viewDigest: challenge.viewDigest }),
  ...(challenge.candidateBinding === undefined ? {} : { candidateBinding: challenge.candidateBinding }),
 }, challenge.createdAt, challenge.preparedWorkEpoch);
 if (version === null || version.version.stage !== "escalation" || studioDigest(version.version.subject) !== studioDigest(decision.subject)
  || head?.current[subjectKey] !== decision.version || !version.state.decisionIds.includes(decisionId) || expectedDecisionId !== decisionId
  || challenge === null || challenge.challenge.id !== decision.challengeId || expectedChallengeId !== decision.challengeId || challenge.challenge.stage !== "escalation" || challenge.challenge.version !== decision.version
  || studioDigest(challenge.actor) !== studioDigest(decision.actor) || studioDigest(challenge.challenge.digests) !== studioDigest(decision.digests)
  || studioDigest(challenge.challenge.outcome ?? null) !== studioDigest(decision.outcome) || consumed === null
  || consumed.credentialId !== decision.credentialId || !consumed.decisionIds.includes(decisionId)) {
  throw new StudioEscalationRefused("choice_unavailable", "The decision is not the current signed escalation.");
 }
 return decision;
}

export interface StudioEscalationApplyOptions {
 readonly reads: StudioReads;
 /** Required for models. Checks the durable, challenge-bound approved ceiling inside this transaction. */
 readonly assertApprovedChoice?: (tx: StateTransaction, decision: StudioReviewDecision, choice: StudioEscalationChoice) => Promise<number>;
 /** Required for a held still or licensed footage. Makes the take the choice asks for, beside the record that applies it. */
 readonly transform?: StudioEscalationTransform;
}
/** Install routing and its create-only application together. This function never enqueues or sends a generation. */
export async function applyStudioEscalationOutcome(input: StudioRuntime, address: StudioAddress, decisionId: string, options: StudioEscalationApplyOptions, expectedEpoch: string | null): Promise<void> {
 const rt: StudioRuntime = { ...input, db: (await fenceStudioWorkDatabase(input.db, address, expectedEpoch)).db };
 if (await readStudioEscalationApplied(rt.db, address, decisionId) !== null) return;
 const decision = await signedDecision(rt.db, address, decisionId);
 if (decision.subject.kind !== "shot" || decision.outcome === undefined) throw new StudioEscalationRefused("choice_unavailable", "The escalation has no shot or outcome.");
 const shotId = decision.subject.shotId;
 const outcome = decision.outcome;
 const snapshot = await snapshotOf(rt, address, shotId, options.reads, decisionId);
 const choices = await choicesFrom(rt, rt.db, address, snapshot);
 const selection = await selectionFrom(rt, address, snapshot, outcome, studioEscalationChoicesDigest(choices), false);
 const model = outcome.kind === "execute_substitution" && "model" in outcome ? outcome.model : undefined;
 if (model !== undefined && options.assertApprovedChoice === undefined) throw new StudioEscalationRefused("choice_unavailable", "The approved model ceiling is unavailable.");
 const at = new Date((rt.clock ?? Date.now)()).toISOString();
 const markerPath = studioEscalationAppliedPath(address, decisionId);
if (model === undefined && outcome.kind === "execute_substitution") {
 const kind = outcome.substitution;
 if (options.transform === undefined || (kind !== "still_frame" && kind !== "stock") || snapshot.context !== "take") throw new StudioEscalationRefused("choice_unavailable", "This transform is unavailable.");
 // The render and the probe are claimed before they run, so one decision renders once however many calls arrive.
 const claim = await claimEscalationTransform(rt, address, decisionId);
 if (claim === "applied") return;
 if (claim === "held") throw new StudioEscalationInFlight(decisionId);
 try {
  const made = await options.transform(rt, address, { shotId, kind, decisionId, afterAttempt: snapshot.afterAttempt, expectedEpoch });
  const madeAt = new Date((rt.clock ?? Date.now)()).toISOString();
  const prepared = await prepareStudioArtifactWrite(rt.db, { ...address, artifactId: made.artifactId, type: "take", baseRevision: null, content: null, digest: made.digest, inputDigest: made.inputDigest, inputs: made.inputs, lineage: made.inputs.length > 0 ? { from: "sources", refs: made.inputs } : { from: "no_recording_content" },author: { kind: "system", component: made.component }, origin: "transform", summary: made.summary });
  const candidate = { schemaVersion: 1, format: "studio-escalation-applied-v1", decisionId, shotId, outcome, context: snapshot.context, afterAttempt: snapshot.afterAttempt, appliedAt: madeAt };
  const checked = validateStudioEscalationApplied(candidate);
  if (!checked.valid) throw new StateConflict("invalid escalation application");
  await rt.db.transaction(async (tx) => {
   if (await readStudioEscalationApplied(tx, address, decisionId) !== null) return;
   // A call whose claim was taken over made its take beside another: only the holder of the claim publishes.
   const held = await tx.get<TransformClaim>(studioEscalationClaimPath(address, decisionId));
   if (held === null || held.token !== claim.token) throw new StudioEscalationInFlight(decisionId);
   if (studioDigest(await signedDecision(tx, address, decisionId)) !== studioDigest(decision)) throw new StateConflict("the escalation decision moved");
   await selection.guard(tx);
   await made.guard(tx);
   const revision = await prepareStudioArtifactRevision(tx, prepared, madeAt, expectedEpoch);
   writePreparedStudioArtifactRevisions(tx, [revision], [{ path: markerPath, value: checked.value, create: true }]);
   tx.delete(studioEscalationClaimPath(address, decisionId));
  });
 } catch (error) {
  await releaseEscalationTransformClaim(rt, address, decisionId, claim.token);
  throw error;
 }
 return;
}
if (model === undefined) {
  const candidate = { schemaVersion: 1, format: "studio-escalation-applied-v1", decisionId, shotId, outcome, context: snapshot.context, afterAttempt: snapshot.afterAttempt, appliedAt: at };
  const checked = validateStudioEscalationApplied(candidate);
  if (!checked.valid) throw new StateConflict("invalid escalation application");
  await rt.db.transaction(async (tx) => {
   if (await readStudioEscalationApplied(tx, address, decisionId) !== null) return;
   if (studioDigest(await signedDecision(tx, address, decisionId)) !== studioDigest(decision)) throw new StateConflict("the escalation decision moved");
   await selection.guard(tx);
   tx.create(markerPath, checked.value);
  });
  return;
 }
 const artifactId = `routing/shot/${shotId}`;
 const current = await readStudioArtifact(rt.db, { ...address, artifactId });
 let rules: ShotRoutingRecord["rules"] = {};
 if (current !== null) {
  const checked = validateRoutingRecord(current.content);
  if (!checked.valid || checked.record.scope.kind !== "shot" || checked.record.scope.shotId !== shotId) throw new StateConflict("invalid shot routing record");
  rules = (checked.record as ShotRoutingRecord).rules;
 }
 const operationClass = snapshot.context === "take" ? "shot-video" : "shot-still";
 const record: ShotRoutingRecord = { schemaVersion: 1, scope: { kind: "shot", shotId }, rules: { ...rules, [operationClass]: { permitted: [model], mode: "pinned", pin: model, fallback: false, estimates: false } } };
 const prepared = await prepareStudioArtifactWrite(rt.db, { ...address, artifactId, type: "routing", baseRevision: current?.pointer.revision ?? null, content: record as unknown as Json, author: decision.actor, origin: "human_edit", summary: "Pin the model chosen for this shot's escalation." , lineage: { from: "human_input" }});
 await rt.db.transaction(async (tx) => {
  if (await readStudioEscalationApplied(tx, address, decisionId) !== null) return;
  if (studioDigest(await signedDecision(tx, address, decisionId)) !== studioDigest(decision)) throw new StateConflict("the escalation decision moved");
  await selection.guard(tx);
  const ceilingMicros = await options.assertApprovedChoice!(tx, decision, selection.choice);
  const revision = await prepareStudioArtifactRevision(tx, prepared, at, expectedEpoch);
  const candidate = { schemaVersion: 1, format: "studio-escalation-applied-v1", decisionId, shotId, outcome, context: snapshot.context, afterAttempt: snapshot.afterAttempt, routing: { artifactId, revision: revision.record.revision, digest: revision.record.digest }, ceilingMicros, appliedAt: at };
  const checked = validateStudioEscalationApplied(candidate);
  if (!checked.valid) throw new StateConflict("invalid escalation application");
  writePreparedStudioArtifactRevisions(tx, [revision], [{ path: markerPath, value: checked.value, create: true }]);
 });
}
