/**
 * The produce baselines for the binding parity proof (Phase C3 and C4 slice S9): fixture F3 and the three-shot sample of
 * fixture F2, a fictional sample episode.
 *
 * A baseline is the fixture's document state plus the produce artifacts a passing produce gate needs: one still and one
 * take per produce shot, the timeline, the sound edit, the edit decision, and the masters written as transform revisions
 * after the cut lock. Its human decisions (the still round and the cut lock) are recorded once through review.ts, on the
 * baseline's live bindings. Its instrument and agent evidence is bound to the baseline's live bindings. Neither is
 * re-recorded by a perturbation: after a change, the old evidence and decisions no longer match the live binding, so the
 * gate does not pass and every qualified selector bound to it moves (DISPATCH section 7, S9).
 *
 * The qualified table is the evaluator's (evaluateStudio, S3), computed per state and memoised on the state object.
 */
import { readFileSync } from "node:fs";
import type { EngineGate, Principal } from "../../../../core/src/studio/common.ts";
import { studioDocumentValidator } from "../../../../core/src/studio/documents/index.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import { validateStudioPolicySnapshot, type StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import { buildStudioBindingState } from "../../../src/hosted/studio/binding-state.ts";
import {
 AUDIO_UNIT,
 CUT_UNIT,
 shotUnit,
 studioDigest,
 studioSubjectKey,
 studioUnitOf,
 INTENT_UNIT,
 type StudioArtifactSnapshot,
 type StudioAssertionVerifier,
 type StudioBindingState,
 type StudioRunValue,
 type StudioUnitRef,
} from "../../../src/hosted/studio/contract.ts";
import { STUDIO_RUN_FORMAT } from "../../../src/hosted/studio/kind.ts";
import { STUDIO_DEPENDENCY_GRAPH } from "../../../src/hosted/studio/dependency-graph.ts";
import { evaluateStudio, liveResolveOutputs, type StudioEvaluation } from "../../../src/hosted/studio/evaluation.ts";
import { studioArtifactInputDigest, studioDecisionBinding, studioGateBinding } from "../../../src/hosted/studio/graph.ts";
import { deriveEditDecision } from "../../../src/hosted/studio/edit-decision.ts";
import {
 loadStudioReviewState,
 openStudioReviewVersion,
 prepareStudioDecision,
 recordStudioDecision,
 studioHumanAuthority,
 studioLiveFence,
 type StudioHumanAuthority,
 type StudioReviewBinding,
 type StudioReviewState,
 type StudioRoundItem,
} from "../../../src/hosted/studio/review.ts";
import { commissionStudioProduction } from "../../../src/hosted/studio/production.ts";
import { hostedProductionPath, type Json, type Production } from "../../../src/hosted/production-state.ts";
import { MemoryStateDatabase } from "../../../src/hosted/memory-state.ts";
import type { PipelineSpec } from "../../../src/schema.ts";
import type { BacklotRunState, RunGateStatus, UnitBeat } from "../../../src/run.ts";
import type { WorkflowEvidence } from "../../../src/hosted/workflow-graph.ts";
import { confirmedProduceRelease } from "../fixtures/synthetic-production.ts";
import type { StudioConfirmedChecks } from "../../../src/hosted/studio/control-standing.ts";
import { F3_ACCOUNT_ID, F3_OWNER_ID, F3_PRODUCTION_ID, F3_SHOT_IDS, f3MediaDigest, f3Policy, f3Release, f3SoundEdit, f3Timeline } from "../fixtures/produce-production.ts";
import { SAMPLE_ACCOUNT_ID, SAMPLE_OWNER_ID, SAMPLE_PRODUCTION_ID, sampleArtifacts, samplePolicy, sampleRelease } from "../fixtures/sample-episode.ts";
import { f3Artifacts, type ParityFixture } from "./perturb.ts";

const CLOCK_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
const clock = (): number => CLOCK_MS;
const AT = new Date(CLOCK_MS).toISOString();
const CREDENTIAL = "credential-produce-state";

/** The sample screener is separate from the production owner. */
export const SAMPLE_SCREENER_ID = "sample-screener";

/** A public synthetic pipeline for the parity fixtures. */
export const PRODUCE_PIPELINE: PipelineSpec = {
 id: "sample",
 description: "A fictional picture production.",
 defaultRubricPack: "sample",
 scaleGuidance: { spot: "shot", episode: "scene", feature: "sequence" },
 stations: [
  { slug: "intent", label: "Intent", description: "Establish intent.", kills: "wrong-intent", lockedArtifact: "intent", inputs: [], workers: ["make", "challenge", "resolve"], reviewers: [], gates: ["plan", "board", "greenlight", "animatic", "screening"] },
  { slug: "produce", label: "Produce", description: "Make the picture.", kills: "invalid-picture", lockedArtifact: "cut", inputs: ["intent"], workers: ["make", "challenge", "resolve"], reviewers: [], gates: ["technical", "review", "assembly"] },
  { slug: "deliver", label: "Deliver", description: "Package the output.", kills: "invalid-delivery", lockedArtifact: "package", inputs: ["cut"], workers: ["make", "challenge", "resolve"], reviewers: [], gates: ["package"] },
 ],
};

/** Everything the produce targets need beyond the binding state: the run, the human reviews and the production. */
export interface ProduceContext {
 readonly accountId: string;
 readonly productionId: string;
 readonly pipeline: PipelineSpec;
 readonly run: StudioRunValue;
 readonly confirmed: StudioConfirmedChecks;
 readonly reviewState: StudioReviewState;
 readonly production: Production;
 /** The produce shots, in episode order: one still, one take and one shot unit each. */
 readonly shots: readonly string[];
 /** The artifacts the parity proof reads and perturbs as targets: the stills, takes, edit documents and masters. */
 readonly artifactIds: readonly string[];
}

export interface ProduceFixture extends ParityFixture {
 readonly produce: ProduceContext;
}

type Accepted = Record<string, { artifactId: string; revision: number; digest: string }>;
type Editorial = {
 readonly timeline: (accepted: Accepted) => Json;
 readonly soundEdit: () => Json;
 readonly editDecision: (timeline: Json, soundEdit: Json) => Json;
};
type MasterDocument = { readonly artifactId: string; readonly type: "master-spec" | "mix" | "titles" | "captions" | "picture-treatment"; readonly content: Json };

/** What one produce baseline is built from. The builder knows nothing of a particular fixture. */
interface ProduceSpec {
 readonly name: "F3" | "F2-sample";
 /** Whether the fixture's perturbations are sampled (F2 is; F3 is not). */
 readonly sampled: boolean;
 readonly accountId: string;
 readonly productionId: string;
 readonly policy: StudioPolicySnapshot;
 readonly release: StudioGateRelease;
 /** The document state, the series state and the reported media. Stills, takes and edit documents are added by the builder. */
 readonly artifacts: readonly StudioArtifactSnapshot[];
 readonly shots: readonly string[];
 /** The person who decides the still round and the cut lock: the production's eligible owner or approver. */
 readonly decider: PersonPrincipal;
 /** The person who decides the screening stage (studioEligibility: a screener, never an owner or approver). */
 readonly screener: PersonPrincipal;
 readonly reviewers: { readonly owner: readonly PersonPrincipal[]; readonly approver: readonly PersonPrincipal[]; readonly screener: readonly PersonPrincipal[] };
 readonly editorial: Editorial;
 readonly masters: readonly MasterDocument[];
 /** The master media ids, written after the cut lock. */
 readonly masterIds: readonly string[];
 /** Media the audio gates bind that the spec supplies (voice takes, score takes, sound beds). */
 readonly audioMedia: readonly StudioArtifactSnapshot[];
}

type PersonPrincipal = { readonly kind: "person"; readonly accountId: string };
const person = (accountId: string): PersonPrincipal => ({ kind: "person", accountId });

const verifier: StudioAssertionVerifier = {
 async verify({ challenge, response }) {
  const named: Record<string, Json> = typeof response === "object" && response !== null && !Array.isArray(response) ? response : {};
  const challengeId = typeof challenge === "object" && challenge !== null && !Array.isArray(challenge) ? challenge["id"] : undefined;
  if (named["challengeId"] !== challengeId || named["credentialId"] !== CREDENTIAL) throw new Error("the assertion names another challenge or an unknown credential");
  return { credentialId: CREDENTIAL };
 },
};

/** A document of the baseline, checked by its registered mirror before it enters the state. */
function mirrored(type: Parameters<typeof studioDocumentValidator>[0], content: Json): Json {
 const validator = studioDocumentValidator(type);
 if (validator === undefined) throw new Error(`no mirror for ${type}`);
 const checked = validator(content);
 if (!checked.valid) throw new Error(`${type} does not validate: ${JSON.stringify(checked.failures)}`);
 return content;
}

/** The unit of a produce or intent artifact or gate id: `intent`, `shot/<id>`, `audio` or `cut`. */
function refOf(unitId: string): StudioUnitRef {
 if (unitId === INTENT_UNIT.id) return INTENT_UNIT;
 if (unitId === AUDIO_UNIT.id) return AUDIO_UNIT;
 if (unitId === CUT_UNIT.id) return CUT_UNIT;
 return shotUnit(unitId.slice("shot/".length));
}

function mediaSnapshot(artifactId: string, type: StudioArtifactSnapshot["type"], inputDigest: string | null): StudioArtifactSnapshot {
 return { artifactId, type, revision: 1, digest: f3MediaDigest(artifactId), content: null, inputDigest };
}

function documentSnapshot(artifactId: string, type: StudioArtifactSnapshot["type"], content: Json, inputDigest: string | null): StudioArtifactSnapshot {
 return { artifactId, type, revision: 1, digest: studioDigest(content), content, inputDigest };
}

function withArtifact(artifacts: readonly StudioArtifactSnapshot[], next: StudioArtifactSnapshot): StudioArtifactSnapshot[] {
 return [...artifacts.filter((item) => item.artifactId !== next.artifactId), next];
}

/** The produce baseline of one spec. Every human decision goes through review.ts; every evidence entry is bound to the live binding. */
async function buildProduceBaseline(spec: ProduceSpec): Promise<ProduceFixture> {
 const { policy } = spec;
 const db = new MemoryStateDatabase();
 const address = { accountId: spec.accountId, productionId: spec.productionId };
 // The produce baseline confirms every required check except the six document checks that decided without a confirmation before D3(c) (PRE_D3C_RELEASED_DOCUMENT_CHECKS, the fixture's default). That is the release the parity pins were measured on, and it keeps the `armed` leaves of the other instruments under test, which a release carrying controls for every instrument (D3(c)) would otherwise never arm.
 const { release, confirmed } = confirmedProduceRelease(spec.release);
 const plainState = (artifacts: readonly StudioArtifactSnapshot[]): StudioBindingState => buildStudioBindingState({ productionId: spec.productionId, artifacts, policy, release });
 const PRODUCE_UNITS = [
  ...spec.shots.map((shotId) => ({ id: `shot/${shotId}`, requiredGates: ["still", "technical", "review"] })),
  { id: AUDIO_UNIT.id, requiredGates: ["technical", "review"] },
  { id: CUT_UNIT.id, requiredGates: ["cut_lock", "assembly"] },
 ];
 const GATES_PASSED: Readonly<Record<string, readonly string[]>> = {
  ...Object.fromEntries(spec.shots.map((shotId) => [`shot/${shotId}`, ["still", "technical", "review"]])),
  intent: INTENT_GATES,
  audio: ["technical", "review"],
  cut: ["cut_lock", "assembly"],
 };
 let intentEvidence: WorkflowEvidence[] = [];

 const runValueOf = (evidence: WorkflowEvidence[]): StudioRunValue => {
  const unit = (id: string, requiredGates: readonly string[]) => ({
   id,
   outputs: [] as string[],
   requiredGates: [...requiredGates],
   beats: [],
   gates: Object.fromEntries((GATES_PASSED[id] ?? []).map((gate) => [gate, { status: "pass" as RunGateStatus, detail: "fixture" }])),
  });
  const run = {
   schemaVersion: 1,
   id: `run-${spec.name.toLowerCase()}-produce`,
   pipelineId: PRODUCE_PIPELINE.id,
   status: "active",
   activeStationIndex: 1,
   stations: [
    { slug: "intent", status: "locked", lockedAt: AT, units: [unit(INTENT_UNIT.id, INTENT_GATES)] },
    { slug: "produce", status: "active", lockedAt: null, units: PRODUCE_UNITS.map((item) => unit(item.id, item.requiredGates)) },
    { slug: "deliver", status: "pending", lockedAt: null, units: [] },
   ],
   createdAt: AT,
   updatedAt: AT,
  } as unknown as BacklotRunState;
  return { format: STUDIO_RUN_FORMAT, run, evidence: [...intentEvidence, ...evidence] };
 };

 const evidenceOf = (state: StudioBindingState, unitId: string, gate: EngineGate, instrument: string, authority: "instrument" | "agent"): WorkflowEvidence => {
  const result = studioGateBinding(state, refOf(unitId), gate, authority);
  if (!result.ok) throw new Error(`${unitId} ${gate} has no binding: ${result.reasons.join("; ")}`);
  return {
   station: unitId === INTENT_UNIT.id ? "intent" : "produce",
   unitId,
   gate,
   binding: result.binding,
   evidenceId: `${unitId}:${gate}:${instrument}`,
   instrumentAvailable: true,
   result: "pass",
   authority,
   recordedAt: AT,
  } as WorkflowEvidence;
 };

 /** Every instrument and agent evidence node the graph names for one gate, judged on the live binding. */
 const gateEvidenceOf = (state: StudioBindingState, unitId: string, gate: EngineGate): WorkflowEvidence[] =>
  STUDIO_DEPENDENCY_GRAPH().evidence
   .filter((node) => node.unitKind === refOf(unitId).kind && node.gate === gate && node.authority !== "human")
   .map((node) => evidenceOf(state, unitId, gate, node.instrument, node.authority === "agent" ? "agent" : "instrument"));

 const bindingOf = (state: StudioBindingState, unitId: string, gate: EngineGate): StudioReviewBinding => {
  const result = studioGateBinding(state, refOf(unitId), gate);
  if (!result.ok) throw new Error(`${unitId} ${gate} has no binding: ${result.reasons.join("; ")}`);
  return result.binding;
 };

 const evaluationOf = (state: StudioBindingState, run: StudioRunValue, human: StudioHumanAuthority): StudioEvaluation =>
  evaluateStudio({ state, run, human, policy: state.policy, pipeline: PRODUCE_PIPELINE, productionId: spec.productionId, confirmed });
 const qualifiedBy = (state: StudioBindingState, run: StudioRunValue, human: StudioHumanAuthority): StudioBindingState => ({ ...state, qualified: evaluationOf(state, run, human).qualified });

 /** The run with each unit whose gates have all passed resolved as lock.ts resolveStudioUnits writes it (L35): its pass loop and live outputs. */
 const resolvedRunOf = (value: StudioRunValue, state: StudioBindingState, human: StudioHumanAuthority): StudioRunValue => {
  const evaluation = evaluationOf(state, value, human);
  const live: StudioBindingState = { ...state, qualified: evaluation.qualified };
  const stations = value.run.stations.map((station) => {
   const units = station.units.map((unit) => {
    const ref = studioUnitOf(unit.id);
    if (ref === null || !RESOLVED_KINDS.includes(ref.kind)) return unit;
    if (unit.requiredGates.some((gate) => gateStatusOf(evaluation, unit.id, gate) !== "passed")) return unit;
    const outputs = liveResolveOutputs(ref, live);
    return outputs === null ? unit : { ...unit, outputs: [...outputs], beats: passLoopAt(station.slug, AT) };
   });
   return { ...station, units };
  });
  return { ...value, run: { ...value.run, stations } };
 };
 const inputDigestOf = (state: StudioBindingState, artifactId: string): string => {
  const computed = studioArtifactInputDigest(state, artifactId);
  if (!computed.ok) throw new Error(`${artifactId} has no input digest: ${computed.reasons.join("; ")}`);
  return computed.digest;
 };

 await commissionStudioProduction(db, { accountId: spec.accountId, productionId: spec.productionId, budgetLimitMicros: 20_000_000, policy }, { clock });
 const production = await db.get<Production>(hostedProductionPath(spec.accountId, spec.productionId));
 if (production === null) throw new Error(`${spec.name} production is not commissioned`);
 const reviewersByRole = { owner: [...spec.reviewers.owner], approver: [...spec.reviewers.approver], screener: [...spec.reviewers.screener] };

 // Stills: one per shot. A still reads no qualifier, so its input digest is taken under the documents alone.
 let artifacts: StudioArtifactSnapshot[] = [...spec.artifacts, ...spec.audioMedia];
 for (const shotId of spec.shots) {
  const id = `shot-still/${shotId}/1`;
  const unrecorded = withArtifact(artifacts, mediaSnapshot(id, "shot-still", null));
  artifacts = withArtifact(artifacts, mediaSnapshot(id, "shot-still", inputDigestOf(plainState(unrecorded), id)));
 }

 // The still round: every shot approved, on the live still bindings (the still's media digest per item, L25), through review.ts.
 const stillItems: Extract<StudioRoundItem, { readonly canonRefsDigest: string }>[] = [...spec.shots].sort().map((shotId) => {
  const still = plainState(artifacts).artifacts.get(`shot-still/${shotId}/1`);
  const contract = plainState(artifacts).artifacts.get(`shot-contract/${shotId}`);
  if (still === undefined || contract === undefined) throw new Error(`${shotId} has no still or contract`);
  return {
   shotId,
   stillDigest: still.digest,
   contractDigest: studioDigest(contract.content),
   canonRefsDigest: studioDigest(contract.content === null ? null : ((contract.content as Record<string, Json>)["canonKeys"] ?? [])),
   binding: bindingOf(plainState(artifacts), `shot/${shotId}`, "still"),
  };
 });
 const sorted = [...stillItems].sort((a, b) => (a.shotId < b.shotId ? -1 : a.shotId > b.shotId ? 1 : 0));
 const first = sorted[0]?.binding;
 if (first === undefined) throw new Error("a round needs items");
 const stillBinding: StudioReviewBinding = {
  artifactDigest: studioDigest(sorted.map(({ shotId, stillDigest, contractDigest, canonRefsDigest }) => ({ shotId, stillDigest, contractDigest, canonRefsDigest }))),
  inputDigest: studioDigest(sorted.map((item) => item.binding)),
  rubricDigest: first.rubricDigest,
  configDigest: first.configDigest,
  controlDigest: first.controlDigest,
  implementationDigest: first.implementationDigest,
 };
 const liveStill = Object.fromEntries(stillItems.map((item) => [studioSubjectKey("still", { kind: "shot", shotId: item.shotId }), item.binding] as const));
 const stillVersion = await openStudioReviewVersion(
  db,
  address,
  { stage: "still", round: stillItems, binding: stillBinding, eligibleReviewersByRole: reviewersByRole, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production.revision },
  { clock },
 );
 const stillPrepared = await prepareStudioDecision(db, address, { actor: spec.decider, version: stillVersion.version, vector: stillItems.map((item) => ({ shotId: item.shotId, decision: "approve" as const })) }, { clock });
 await recordStudioDecision(db, address, { challengeId: stillPrepared.challengeId, actor: spec.decider, response: { challengeId: stillPrepared.challengeId, credentialId: CREDENTIAL } }, {
  verifier,
  clock,
  live: { bindings: liveStill, artifactFence: await studioLiveFence(db, address, policy.version) },
 });

 let human = studioHumanAuthority(await loadStudioReviewState(db, address), policy, production, spec.accountId);

 // Intent (03 section 1.2, L34): the production-plan artifact the intent unit's outputs read, the instrument evidence of the
 // intent gates, and one human decision per intent gate that has human authority, at that gate's humanStage. The produce
 // units wait on the intent station (workflow-graph.ts orders the stations), so intent must pass before any produce unit does.
 const compiledPlan = plainState(artifacts).plan;
 if (!compiledPlan.ok) throw new Error(`${spec.name} produce baseline: the plan does not compile`);
 artifacts = withArtifact(artifacts, { artifactId: "production-plan", type: "production-plan", revision: 1, digest: compiledPlan.digest, content: null, inputDigest: null });
 intentEvidence = INTENT_GATES.flatMap((gate) => gateEvidenceOf(plainState(artifacts), INTENT_UNIT.id, gate));
 for (const record of spec.policy.gates) {
  if (record.unitKind !== "intent" || !record.authorities.includes("human") || record.humanStage === undefined) continue;
  const stage = record.humanStage;
  const binding = bindingOf(plainState(artifacts), INTENT_UNIT.id, record.gate as EngineGate);
  const version = await openStudioReviewVersion(
   db,
   address,
   { stage, subject: { kind: "production" }, binding, eligibleReviewersByRole: reviewersByRole, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production.revision },
   { clock },
  );
  const actor = stage === "screening" ? spec.screener : spec.decider;
  const prepared = await prepareStudioDecision(db, address, { actor, version: version.version, decision: { value: "approve" } }, { clock });
  await recordStudioDecision(db, address, { challengeId: prepared.challengeId, actor, response: { challengeId: prepared.challengeId, credentialId: CREDENTIAL } }, {
   verifier,
   clock,
   live: { bindings: { [studioSubjectKey(stage, { kind: "production" })]: binding }, artifactFence: await studioLiveFence(db, address, policy.version) },
  });
 }
 human = studioHumanAuthority(await loadStudioReviewState(db, address), policy, production, spec.accountId);
 const stillEvidence = spec.shots.flatMap((shotId) => gateEvidenceOf(plainState(artifacts), `shot/${shotId}`, "still"));
 const stillRunValue = runValueOf(stillEvidence);

 // Takes: one per shot, its input digest taken with the approved stills resolved by the evaluator.
 for (const shotId of spec.shots) {
  const id = `take/${shotId}/1`;
  artifacts = withArtifact(artifacts, mediaSnapshot(id, "take", inputDigestOf(qualifiedBy(plainState(artifacts), stillRunValue, human), id)));
 }
 const takesState = qualifiedBy(plainState(artifacts), stillRunValue, human);
 const takeEvidence = spec.shots.flatMap((shotId) => [...gateEvidenceOf(takesState, `shot/${shotId}`, "technical"), ...gateEvidenceOf(takesState, `shot/${shotId}`, "review")]);
 const audioEvidence = [...gateEvidenceOf(takesState, AUDIO_UNIT.id, "technical"), ...gateEvidenceOf(takesState, AUDIO_UNIT.id, "review")];
 const takeRunValue = resolvedRunOf(runValueOf([...stillEvidence, ...takeEvidence, ...audioEvidence]), takesState, human);
 const accepted: Accepted = {};
 const acceptedMap = evaluationOf(takesState, takeRunValue, human).qualified.get("accepted");
 for (const shotId of spec.shots) {
  const entry = acceptedMap?.get(`shot/${shotId}`);
  if (entry === undefined || "unavailable" in entry) throw new Error(`${spec.name} produce baseline: no accepted take for ${shotId}`);
  accepted[shotId] = { artifactId: entry.artifactId, revision: 1, digest: entry.digest };
 }

 // Timeline, sound edit and edit decision are made before the cut lock.
 const timelineContent = spec.editorial.timeline(accepted);
 const soundEditContent = spec.editorial.soundEdit();
 const editContent = spec.editorial.editDecision(timelineContent, soundEditContent);
 for (const [artifactId, type, content] of [
  ["timeline", "timeline", timelineContent],
  ["sound-edit", "sound-edit", soundEditContent],
  ["edit-decision", "edit-decision", editContent],
 ] as const) {
  const digest = inputDigestOf(qualifiedBy(plainState(withArtifact(artifacts, documentSnapshot(artifactId, type, content, null))), takeRunValue, human), artifactId);
  artifacts = withArtifact(artifacts, documentSnapshot(artifactId, type, mirrored(type, content), digest));
 }

 // The continuity check binds the cut proxy before the lock can pass.
 const cutProxyState = qualifiedBy(plainState(artifacts), takeRunValue, human);
 artifacts = withArtifact(artifacts, mediaSnapshot("cut-proxy", "cut-proxy", inputDigestOf(cutProxyState, "cut-proxy")));

 // Cut lock: the instrument and a person's cut decision, both on the cut binding, through review.ts.
 const cutState = qualifiedBy(plainState(artifacts), takeRunValue, human);
 const decisionBinding = studioDecisionBinding(cutState, "cut", { kind: "production" });
 if (!decisionBinding.ok) throw new Error(`cut decision has no binding: ${decisionBinding.reasons.join("; ")}`);
 const cutBinding = decisionBinding.binding;
 const cutVersion = await openStudioReviewVersion(
  db,
  address,
  { stage: "cut", subject: { kind: "production" }, binding: cutBinding, eligibleReviewersByRole: reviewersByRole, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production.revision },
  { clock },
 );
 const cutPrepared = await prepareStudioDecision(db, address, { actor: spec.decider, version: cutVersion.version, decision: { value: "approve" } }, { clock });
 await recordStudioDecision(db, address, { challengeId: cutPrepared.challengeId, actor: spec.decider, response: { challengeId: cutPrepared.challengeId, credentialId: CREDENTIAL } }, {
  verifier,
  clock,
  live: { bindings: { [studioSubjectKey("cut", { kind: "production" })]: cutBinding }, artifactFence: await studioLiveFence(db, address, policy.version) },
 });
 human = studioHumanAuthority(await loadStudioReviewState(db, address), policy, production, spec.accountId);

 const cutEvidence = gateEvidenceOf(cutState, CUT_UNIT.id, "cut_lock");
 const lockedRun = resolvedRunOf(runValueOf([...stillEvidence, ...takeEvidence, ...audioEvidence, ...cutEvidence]), plainState(artifacts), human);

 // Finishing documents derive the locked decision, so they are made only after the cut lock has passed.
 for (const doc of spec.masters) {
  const unrecorded = withArtifact(artifacts, documentSnapshot(doc.artifactId, doc.type, doc.content, null));
  const digest = inputDigestOf(qualifiedBy(plainState(unrecorded), lockedRun, human), doc.artifactId);
  artifacts = withArtifact(artifacts, documentSnapshot(doc.artifactId, doc.type, mirrored(doc.type, doc.content), digest));
 }

 // The assembly checks bind the mix and finished cut rather than the delivery master.
 for (const id of ["program-mix", "finished-cut"] as const) {
  const state = qualifiedBy(plainState(artifacts), lockedRun, human);
  artifacts = withArtifact(artifacts, mediaSnapshot(id, id, inputDigestOf(state, id)));
 }

 // Masters: transform revisions written after the cut lock, so the locked edit decision is their input.
 const lockedState = qualifiedBy(plainState(artifacts), lockedRun, human);
 for (const masterId of spec.masterIds) artifacts = withArtifact(artifacts, mediaSnapshot(masterId, "master", inputDigestOf(lockedState, masterId)));

 // Assembly: the graph's evidence is judged on the finished cut, program mix and their documents.
 const assemblyState = qualifiedBy(plainState(artifacts), lockedRun, human);
 const assemblyEvidence = gateEvidenceOf(assemblyState, CUT_UNIT.id, "assembly");
 const finalRun = resolvedRunOf(resolvedRunOf(runValueOf([...stillEvidence, ...takeEvidence, ...audioEvidence, ...cutEvidence, ...assemblyEvidence]), plainState(artifacts), human), plainState(artifacts), human);
 const evaluation = evaluationOf(plainState(artifacts), finalRun, human);
 for (const [unitId, gates] of Object.entries(GATES_PASSED)) {
  for (const gate of gates) {
   const status = gateStatusOf(evaluation, unitId, gate);
   if (status !== "passed") throw new Error(`${spec.name} produce baseline: ${unitId} ${gate} is ${status}, not passed`);
  }
 }

 const artifactIds = [
  ...spec.shots.map((shotId) => `shot-still/${shotId}/1`),
  ...spec.shots.map((shotId) => `take/${shotId}/1`),
  "timeline",
  "sound-edit",
  "edit-decision",
  ...spec.masterIds,
 ];
 const reviewState = await loadStudioReviewState(db, address);
 return {
  name: spec.name,
  productionId: spec.productionId,
  sampled: spec.sampled,
  artifacts,
  policy,
  release,
  produce: { accountId: spec.accountId, productionId: spec.productionId, pipeline: PRODUCE_PIPELINE, run: finalRun, reviewState, production, shots: spec.shots, artifactIds, confirmed },
 };
}

function gateStatusOf(evaluation: StudioEvaluation, unitId: string, gate: string): string {
 for (const station of evaluation.graph.stations) {
  const unit = station.units.find((item) => item.id === unitId);
  if (unit !== undefined) return unit.gates.find((item) => item.id === gate)?.status ?? "pending";
 }
 return "pending";
}

/** The unit kinds a station resolves (lock.ts PRODUCE_KINDS, 03 section 1.2): the intent unit, then the produce units. */
const RESOLVED_KINDS: readonly string[] = ["intent", "shot", "audio", "cut"];

/** The five intent gates (03 section 1.2, DISPATCH section 8): plan, board, greenlight, animatic and screening. */
const INTENT_GATES: readonly EngineGate[] = ["plan", "board", "greenlight", "animatic", "screening"];

/** The pass loop a station's unit takes on resolve (lock.ts passLoopOf): make, challenge and resolve from the station spec. */
function passLoopAt(slug: string, at: string): UnitBeat[] {
 const station = PRODUCE_PIPELINE.stations.find((item) => item.slug === slug);
 const workers = station?.workers ?? [];
 const [make, challenge] = workers;
 const resolve = workers[workers.length - 1];
 if (workers.length < 3 || make === undefined || challenge === undefined || resolve === undefined) throw new Error(`the ${slug} station declares no pass loop`);
 return [
  { kind: "make", worker: make, note: "pass loop: make", at },
  { kind: "challenge", worker: challenge, note: "pass loop: challenge", at },
  { kind: "resolve", worker: resolve, note: "pass loop: resolve", at },
 ];
}

/** The binding state with its qualified table: the evaluator's table for this state, the run and the human authority. Memoised on the state object. */
const qualifiedCache = new WeakMap<StudioBindingState, StudioBindingState>();
export function withQualified(state: StudioBindingState, context: ProduceContext): StudioBindingState {
 const held = qualifiedCache.get(state);
 if (held !== undefined) return held;
 const human = studioHumanAuthority(context.reviewState, state.policy, context.production, context.accountId);
 const evaluation = evaluateStudio({ state, run: context.run, human, policy: state.policy, pipeline: context.pipeline, productionId: context.productionId, confirmed: context.confirmed });
 const out: StudioBindingState = { ...state, qualified: evaluation.qualified };
 qualifiedCache.set(state, out);
 return out;
}

// ---- F3 -------------------------------------------------------------------------------------------------------------

/** F3's five master documents: one picture master at 320 by 180, 24 fps, a mix, titles, captions and one picture grade. */
function masterDocumentsF3(): MasterDocument[] {
 const loudness = { targetLufs: -16, toleranceLu: 1, maxLoudnessRangeLu: 6, maxTruePeakDbfs: -1 };
 return [
  { artifactId: "master-spec/picture", type: "master-spec", content: mirrored("master-spec", { schemaVersion: 1, deliverableId: "picture", kind: "picture", container: "mp4", codec: "h264", colour: "bt709", audio: { codec: "aac", sampleRate: 48000, channels: 2 }, captionFormat: "webvtt", raster: { width: 320, height: 180 }, fps: 24, loudness } as Json) },
  { artifactId: "mix", type: "mix", content: mirrored("mix", { schemaVersion: 2, standard: "apple-podcasts", program: { ...loudness, maxLoudnessRangeLu: null }, rule: "normalize", stems: { voice: { gainDb: 0 }, score: { gainDb: 0 }, bed: { gainDb: 0 }, effect: { gainDb: 0 } } } as Json) },
  { artifactId: "titles", type: "titles", content: mirrored("titles", { schemaVersion: 2, titles: { "title-film": { text: "F3 film", placement: "center", face: "serif", size: "title", fromFrame: 0, toFrame: 24 } } } as Json) },
  { artifactId: "picture-treatment", type: "picture-treatment", content: mirrored("picture-treatment", { schemaVersion: 2, look: "Neutral", gradeIntent: "Keep the takes as shot.", filter: { colorbalance: { shadows: { r: 0, g: 0, b: 0 }, midtones: { r: 0, g: 0, b: 0 }, highlights: { r: 0, g: 0, b: 0 } }, eq: { contrast: 1, brightness: 0, saturation: 1, gamma: 1 } } } as Json) },
  { artifactId: "captions", type: "captions", content: mirrored("captions", { schemaVersion: 1, timingSource: "narration_cues", cues: [{ cueId: "c1", text: "F3 narration", fromFrame: 0, toFrame: 24 }] } as Json) },
 ];
}

function f3Spec(): ProduceSpec {
 const person1 = person("f3-approver-1");
 return {
  name: "F3",
  sampled: false,
  accountId: F3_ACCOUNT_ID,
  productionId: F3_PRODUCTION_ID,
  policy: withToolsOnlyAssembly(withHumanGreenlight(f3Policy())),
  release: f3Release(),
  artifacts: f3Artifacts(),
  shots: F3_SHOT_IDS,
  decider: person1,
  screener: person("f3-screener"),
  reviewers: { owner: [person(F3_OWNER_ID)], approver: [person1, person("f3-approver-2")], screener: [person("f3-screener")] },
  editorial: {
   timeline: (accepted) => f3Timeline(accepted),
   soundEdit: () => f3SoundEdit(),
   editDecision: (timeline, soundEdit) => deriveEditDecision(timeline, soundEdit) as unknown as Json,
  },
  masters: masterDocumentsF3(),
  masterIds: ["master/picture"],
  audioMedia: [],
 };
}

/** F3: the Produce fixture's baseline. */
export async function f3ProduceFixture(): Promise<ProduceFixture> {
 return buildProduceBaseline(f3Spec());
}

// ---- F2 -------------------------------------------------------------------------------------------------------------

const SAMPLE_FIXTURE_DIR = new URL("../../../../../contracts/studio/documents/", import.meta.url);
/** A committed fictional document. */
function committed(dir: string, file: string): Json {
 return JSON.parse(readFileSync(new URL(`${dir}/${file}`, SAMPLE_FIXTURE_DIR), "utf8")) as Json;
}

/** The media a sound edit names (voice takes, score takes and sound beds), each as the revision the edit cites. */
function mediaCitedBy(soundEdit: Json): StudioArtifactSnapshot[] {
 const found = new Map<string, StudioArtifactSnapshot>();
 const walk = (node: unknown): void => {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
   for (const item of node) walk(item);
   return;
  }
  const record = node as Record<string, unknown>;
  const artifactId = record["artifactId"];
  const digest = record["digest"];
  if (typeof artifactId === "string" && typeof digest === "string" && /^(voice-take|score-take|sound)\//.test(artifactId)) {
   const type = artifactId.split("/")[0] as StudioArtifactSnapshot["type"];
   found.set(artifactId, { artifactId, type, revision: 1, digest, content: null, inputDigest: null });
  }
  for (const value of Object.values(record)) walk(value);
 };
 walk(soundEdit);
 return [...found.values()].sort((a, b) => (a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0));
}

/** The F2 sample: the first, middle and last shot of the episode's shot contracts, in episode order. */
export function f2SampleShots(artifacts: readonly StudioArtifactSnapshot[]): string[] {
 const ids = artifacts.filter((artifact) => artifact.type === "shot-contract").map((artifact) => artifact.artifactId.slice("shot-contract/".length));
 if (ids.length < 3) throw new Error("F2 carries fewer than three shot contracts");
 return [ids[0], ids[Math.floor(ids.length / 2)], ids[ids.length - 1]].filter((id): id is string => id !== undefined);
}

/**
 * The intent greenlight gate judged by a person alone. The policy records (F3's and completeGateRecords') give greenlight an
 * instrument authority, but the dependency graph names no instrument for greenlight (its only evidence node is the human
 * greenlight-decision), so no instrument evidence can ever pass it. The baseline drops that authority and its instrument.
 */
function withHumanGreenlight(policy: StudioPolicySnapshot): StudioPolicySnapshot {
 const gates = policy.gates.map((record) => (record.unitKind === "intent" && record.gate === "greenlight" ? { ...record, authorities: ["human"], instruments: [] } : record));
 const parsed = validateStudioPolicySnapshot({ ...policy, gates });
 if (!parsed.valid) throw new Error(`policy with a human greenlight does not validate: ${JSON.stringify(parsed.failures)}`);
 return parsed.value;
}

/** Final checks have tool evidence only; the removed agent read must not remain a required authority. */
function withToolsOnlyAssembly(policy: StudioPolicySnapshot): StudioPolicySnapshot {
 const gates = policy.gates.map((record) =>
  record.unitKind === "cut" && record.gate === "assembly"
   ? { ...record, authorities: record.authorities.filter((authority) => authority !== "agent") }
   : record,
 );
 const parsed = validateStudioPolicySnapshot({ ...policy, gates });
 if (!parsed.valid) throw new Error(`policy with tool-only assembly does not validate: ${JSON.stringify(parsed.failures)}`);
 return parsed.value;
}

/**
 * The sample policy with the produce gate records its units need:
 * the audio technical and review gates, and the cut's cut_lock (a person's cut decision) and assembly gates. Each record
 * is shaped as F3's are, and the whole policy passes its mirror.
 */
function withProduceGates(policy: StudioPolicySnapshot): StudioPolicySnapshot {
 const missing = [
  { unitKind: "audio", gate: "technical", authorities: ["instrument"] },
  { unitKind: "audio", gate: "review", authorities: ["agent"] },
  { unitKind: "cut", gate: "cut_lock", authorities: ["instrument", "human"], humanStage: "cut", minimumHumanApprovals: 1 },
  { unitKind: "cut", gate: "assembly", authorities: ["instrument", "agent"] },
 ].filter((want) => !policy.gates.some((record) => record.unitKind === want.unitKind && record.gate === want.gate));
 const records = missing.map((want) => ({
  station: "produce",
  ...want,
  instruments: [{ id: `${want.unitKind}_${want.gate.replace(/_/g, "")}_checks`, marking: "required" }],
  rubricDigest: studioDigest({ sample: "rubric", unitKind: want.unitKind, gate: want.gate }),
  configDigest: studioDigest({ sample: "config", unitKind: want.unitKind, gate: want.gate }),
 }));
 const screened = { ...policy, memberships: [...policy.memberships, { schemaVersion: 1, scope: "production", scopeId: policy.productionId, principal: { kind: "person", accountId: SAMPLE_SCREENER_ID }, role: "screener", grantedBy: { kind: "system", component: "parity-baseline" }, grantedAt: policy.createdAt }] };
 const parsed = validateStudioPolicySnapshot({ ...screened, gates: [...screened.gates, ...records] });
 if (!parsed.valid) throw new Error(`F2 policy does not validate: ${JSON.stringify(parsed.failures)}`);
 return parsed.value;
}

function f2Spec(): ProduceSpec {
 const artifacts = sampleArtifacts();
 const soundEdit = committed("sound-edit", "valid-sample-ep01-sound-edit.json");
 const owner = person(SAMPLE_OWNER_ID);
 return {
  name: "F2-sample",
  sampled: true,
  accountId: SAMPLE_ACCOUNT_ID,
  productionId: SAMPLE_PRODUCTION_ID,
  policy: withToolsOnlyAssembly(withHumanGreenlight(withProduceGates(samplePolicy()))),
  release: sampleRelease(),
  artifacts,
  shots: f2SampleShots(artifacts),
  decider: owner,
  screener: person(SAMPLE_SCREENER_ID),
  reviewers: { owner: [owner], approver: [], screener: [person(SAMPLE_SCREENER_ID)] },
  editorial: {
   timeline: () => committed("timeline", "valid-sample-ep01-timeline.json"),
   soundEdit: () => soundEdit,
   editDecision: () => committed("edit-decision", "valid-sample-ep01-edit-decision.json"),
  },
  masters: [
   { artifactId: "master-spec/16x9", type: "master-spec", content: committed("master-spec", "valid-sample-ep01-master-spec.json") },
   { artifactId: "mix", type: "mix", content: committed("mix", "valid-sample-ep01-mix.json") },
   { artifactId: "titles", type: "titles", content: committed("titles", "valid-sample-ep01-titles.json") },
   { artifactId: "captions", type: "captions", content: committed("captions", "valid-sample-ep01-captions.json") },
   { artifactId: "picture-treatment", type: "picture-treatment", content: committed("picture-treatment", "valid-sample-ep01-picture-treatment.json") },
  ],
  masterIds: ["master/16x9"],
  audioMedia: mediaCitedBy(soundEdit),
 };
}

/** F2: three representative shots from the fictional sample. */
export async function f2ProduceFixture(): Promise<ProduceFixture> {
 return buildProduceBaseline(f2Spec());
}

/** The F2 sample's shot ids, for tests that name the sample. */
export function f2Shots(): string[] {
 return f2SampleShots(sampleArtifacts());
}

