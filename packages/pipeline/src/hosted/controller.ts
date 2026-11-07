import { createHash } from "node:crypto";
import { parseProductionPlanV2, type ProductionPlanV2, type ProductionPlanShotV2 } from "@backlot/core/production-plan-v2";
import type { ActionSpec, Json, Production } from "./production-state.ts";
import { hostedContentDigest, hostedStageInputDigest, type HostedIntentInput } from "./intent.ts";
import type { HumanReviewBinding } from "./workflow-graph.ts";
import { evaluateWorkflowGraph, type GateView, type WorkflowGraphInput, type WorkflowGraphView } from "./workflow-graph.ts";
import { planSourceRequestDigest, type HostedPlanEvidenceV1, type PlanSourceRequest } from "./plan-evidence.ts";
import { derivePlanCitationAction, type PlanCitationAction, type PlanCitationCapture } from "./plan-citation-proposal.ts";
import { canonicalStateJson } from "./state-values.ts";

/** All inputs are read by the server from a single authoritative transaction. They
 * are not an API for accepting a proposed action, gate result, or approval. The
 * caller must recheck the production revision before enqueueing and reauthorize
 * every provider operation at its own dispatch boundary. */
export interface HostedControllerSnapshot {
 production: Pick<Production, "id" | "revision" | "status">;
 semanticReviewContract?: "media-assessment-v1";
 accountId: string;
 planDigest: string;
 policy: HostedIntentInput["policy"] | null;
 humanReviews: Partial<Record<"greenlight" | "screening" | "package", HumanReviewBinding>>;
 plan: unknown;
 planEvidence?: HostedPlanEvidenceV1;
 planEvidenceDigest?: string;
 episodeScope?: HostedPlanEvidenceV1["episode"];
 graph: WorkflowGraphView;
 events: readonly HostedUnitEvent[];
 /** Server-owned configuration, including actual music and sound placement. */
 sound: HostedSoundPlan | null;
 /** Digests of the current immutable implementation and control configuration. */
 implementationDigest: string;
 controlDigest: string;
 heldReason?: string | null;
}

export interface HostedSoundPlan {
 music: Json;
 effects: readonly Json[];
 ambientBeds: readonly Json[];
}

/** Durable action events are written only by the fenced worker. An output is
 * reusable only for the exact input binding that produced it. */
export interface HostedUnitEvent {
 logicalStepId: string;
 inputDigest: string;
 status: "pending" | "running" | "waiting_provider" | "succeeded" | "failed" | "held";
 outputDigest?: string;
 timelineDigest?: string;
 packageDigest?: string;
 boardIndexDigest?: string;
 assemblyEvidenceDigest?: string;
 animaticEvidenceDigest?: string;
 sourceCapture?: { sourceId: string; receiptDigest: string; textDigest: string; requestDigest: string };
 reason?: string;
}

type Unit =
 | { type: "gate"; station: "intent" | "produce" | "deliver"; gate: string; inputs: Json; reviewMode?: "connected-agent" | "hosted-model"; reviewBinding?: HumanReviewBinding; assessmentDigest?: string }
 | { type: "review"; gate: "greenlight" | "screening" | "package"; binding: HumanReviewBinding }
 | { type: "source-acquisition"; source: PlanSourceRequest; planDigest: string; policyDigest: string; requestDigest: string }
 | { type: "plan-citation-proposal"; action: Omit<PlanCitationAction, "productionVersion">; reviewMode: "connected-agent" | "hosted-model" }
 | { type: "plan-assessment"; planDigest: string; planEvidenceDigest: string; sourceCaptures: readonly PlanCitationCapture[]; reviewMode: "connected-agent" | "hosted-model" }
 | { type: "board-study"; shot: ProductionPlanShotV2; cast: ProductionPlanV2["cast"]; aspectRatio: ProductionPlanV2["aspectRatio"]; resolution: ProductionPlanV2["resolution"] }
 | { type: "board-assembly"; studies: readonly Json[] }
 | { type: "narration"; cue: ProductionPlanV2["narration"][number]; speaker: ProductionPlanV2["cast"][number] }
 | { type: "score"; music: Json; fps: number; totalFrames: number }
 | { type: "animatic"; shots: readonly Json[]; narration: readonly Json[]; scoreDigest: string; sound: HostedSoundPlan; fps: number; aspectRatio: ProductionPlanV2["aspectRatio"]; resolution: ProductionPlanV2["resolution"] }
 | { type: "shot-generation"; shot: ProductionPlanShotV2; cast: ProductionPlanV2["cast"]; narration: ProductionPlanV2["narration"]; fps: number; aspectRatio: ProductionPlanV2["aspectRatio"]; resolution: ProductionPlanV2["resolution"]; attempt: number }
 | { type: "source-ingest"; shot: ProductionPlanShotV2; fps: number; aspectRatio: ProductionPlanV2["aspectRatio"]; resolution: ProductionPlanV2["resolution"] }
 | { type: "shot-measurement"; shot: ProductionPlanShotV2; artifactDigest: string; fps: number; resolution: ProductionPlanV2["resolution"]; attempt: number }
 | { type: "shot-semantic-review"; shot: ProductionPlanShotV2; artifactDigest: string; measurementDigest: string; attempt: number; reviewMode: "connected-agent" | "hosted-model" }
 | { type: "shot-inspection"; shot: ProductionPlanShotV2; artifactDigest: string; canonVersion: string; rubricVersion: string; rubricPack: string; resolution: ProductionPlanV2["resolution"]; attempt: number; measurementDigest?: string; semanticAssessmentDigest?: string | null }
 | { type: "produce-assessment"; shots: readonly Json[]; technicalReceiptDigest: string; reviewMode: "connected-agent" | "hosted-model" }
 | { type: "assembly"; shots: readonly Json[]; narration: readonly Json[]; scoreDigest: string; sound: HostedSoundPlan; fps: number; aspectRatio: ProductionPlanV2["aspectRatio"]; resolution: ProductionPlanV2["resolution"] }
 | { type: "delivery-package"; assemblyDigest: string; fps: number; aspectRatio: ProductionPlanV2["aspectRatio"]; resolution: ProductionPlanV2["resolution"] };

export interface HostedActionPayload {
 version: 1;
 logicalStepId: string;
 inputDigest: string;
 unit: Unit;
}
export type HostedControllerDecision =
 | { kind: "action"; expectedRevision: number; action: ActionSpec; payload: HostedActionPayload; humanReview?: HumanReviewBinding; nextStatus?: "awaiting_review" }
 | { kind: "completed"; reason: string; artifactDigest?: string; packageDigest?: string; expectedRevision?: number }
 | { kind: "waiting" | "held" | "cancelled"; reason: string };

function canonical(value: unknown): string {
 if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
 if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
 if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
 if (typeof value === "object" && value !== null && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().filter((key) => object[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`).join(",")}}`;
 }
 throw new Error("controller input is not JSON");
}
function hash(value: unknown): string { return `sha256:${createHash("sha256").update(canonical(value)).digest("hex")}`; }
const isDigest = (value: unknown): value is string => typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
const segment = (value: string): string => Buffer.from(value).toString("base64url");

/** The logical step omits inputs and production revisions. The dispatch ID also
 * binds inputs so a new candidate never overwrites the old action. */
export function hostedActionId(productionId: string, logicalStepId: string, inputDigest: string): string {
 return `unit-${hash([productionId, logicalStepId, inputDigest]).slice(7)}`;
}

export interface HostedWorkflowProjection {
 productionId: string;
 productionRevision: number;
 graph: WorkflowGraphView;
}

/** Presentation only. Call inside the same revision-checked transaction that
 * writes the supplied production revision and authoritative graph records. Do
 * not use the stored projection as controller or spend authority. */
export function deriveHostedWorkflowProjection(production: Pick<Production, "id" | "revision">, input: WorkflowGraphInput): HostedWorkflowProjection {
 if (!production.id || !Number.isSafeInteger(production.revision) || production.revision < 0 || input.productionId !== production.id) throw new Error("workflow projection production mismatch");
 if (input.humanAuthority && (input.humanAuthority.production.id !== production.id || input.humanAuthority.production.revision !== production.revision)) throw new Error("workflow projection revision mismatch");
 return { productionId: production.id, productionRevision: production.revision, graph: evaluateWorkflowGraph(input) };
}

export function deriveHostedWorkUnit(snapshot: HostedControllerSnapshot): HostedControllerDecision {
 const { production } = snapshot;
 if (production.status === "cancelled") return { kind: "cancelled", reason: "Production was cancelled" };
 if (production.status === "completed") return { kind: "completed", reason: "Production is complete" };
 if (snapshot.heldReason) return { kind: "held", reason: snapshot.heldReason };
 if (!Number.isSafeInteger(production.revision) || production.revision < 0 || !snapshot.accountId || !isDigest(snapshot.implementationDigest) || !isDigest(snapshot.controlDigest) || !snapshot.policy || snapshot.policy.implementationDigest !== snapshot.implementationDigest || !isDigest(snapshot.planDigest) || hostedContentDigest(snapshot.plan) !== snapshot.planDigest) return { kind: "held", reason: "Current production bindings are unavailable" };
 const plan = parseProductionPlanV2(snapshot.plan);
 if (!plan.readout) return { kind: "held", reason: "Approved readout binding is unavailable" };
 if (snapshot.graph.productionId !== production.id || snapshot.graph.pipelineId !== "film") return { kind: "held", reason: "Workflow graph is not bound to this film production" };
 const gates = new Map<string, GateView[]>();
 for (const station of snapshot.graph.stations) {
  if (station.missingGates.length) return { kind: "held", reason: `Missing declared ${station.id} gates: ${station.missingGates.join(", ")}` };
  for (const unit of station.units) for (const gate of unit.gates) {
   const key = `${station.id}/${gate.id}`;
   gates.set(key, [...(gates.get(key) ?? []), gate]);
  }
 }
 const context = { implementationDigest: snapshot.implementationDigest, controlDigest: snapshot.controlDigest };
 const find = (step: string, inputDigest: string) => snapshot.events.filter((event) => event.logicalStepId === step && event.inputDigest === inputDigest);
 function unit(step: string, value: Unit): { digest: string; timelineDigest?: string; packageDigest?: string; boardIndexDigest?: string; assemblyEvidenceDigest?: string; animaticEvidenceDigest?: string } | HostedControllerDecision {
  const inputDigest = hash({ context, unit: value });
  const matching = find(step, inputDigest);
  if (matching.length > 1) return { kind: "held", reason: `Conflicting events for ${step}` };
  const event = matching[0];
  if (event?.status === "succeeded") {
   if (!isDigest(event.outputDigest)) return { kind: "held", reason: `Missing output evidence for ${step}` };
   return { digest: event.outputDigest, ...(event.timelineDigest !== undefined ? { timelineDigest: event.timelineDigest } : {}), ...(event.packageDigest !== undefined ? { packageDigest: event.packageDigest } : {}), ...(event.boardIndexDigest !== undefined ? { boardIndexDigest: event.boardIndexDigest } : {}), ...(event.assemblyEvidenceDigest !== undefined ? { assemblyEvidenceDigest: event.assemblyEvidenceDigest } : {}), ...(event.animaticEvidenceDigest !== undefined ? { animaticEvidenceDigest: event.animaticEvidenceDigest } : {}) };
  }
  if (event?.status === "failed" || event?.status === "held") return { kind: "held", reason: event.reason || `${step} ${event.status}` };
  if (event) return { kind: "waiting", reason: `${step} is ${event.status}` };
  const payload: HostedActionPayload = { version: 1, logicalStepId: step, inputDigest, unit: value };
  return { kind: "action", expectedRevision: production.revision, action: { id: hostedActionId(production.id, step, inputDigest), kind: value.type, paid: false, payload: payload as unknown as Json }, payload };
 }
 function gate(station: "intent" | "produce" | "deliver", name: string, inputs: Json, assessmentDigest?: string): HostedControllerDecision | null {
  const views = gates.get(`${station}/${name}`);
  if (!views?.length) return { kind: "held", reason: `Required ${station}/${name} gate is missing` };
  const artifact = !Array.isArray(inputs) && inputs !== null && typeof inputs === "object" && isDigest(inputs.artifactDigest) ? inputs.artifactDigest : hash(inputs);
  const expected = { artifactDigest: artifact, inputDigest: hash(inputs), rubricDigest: snapshot.policy!.rubricDigest, configDigest: snapshot.policy!.configDigest, controlDigest: snapshot.controlDigest, implementationDigest: snapshot.implementationDigest };
  if (views.every((view) => view.status === "passed" && view.binding && canonical(view.binding) === canonical(expected))) return null;
  if (views.some((view) => view.status === "failed" || view.status === "cancelled")) return { kind: "held", reason: `${station}/${name} did not pass` };
  const result = unit(`gate/${station}/${name}`, { type: "gate", station, gate: name, inputs, ...(station === "produce" && name === "review" ? { reviewMode: snapshot.policy!.reviewMode, ...(assessmentDigest ? { assessmentDigest } : {}) } : {}) });
  if (!("digest" in result)) return result;
  return { kind: "held", reason: `${station}/${name} has no current passing graph evidence` };
 }
 function review(name: "greenlight" | "screening" | "package", artifactDigest: string, station: "intent" | "deliver", boardDigest?: string, timelineDigest?: string, packageDigest?: string, animaticEvidenceDigest?: string): HostedControllerDecision | null {
  const views = gates.get(`${station}/${name}`);
  if (!views?.length) return { kind: "held", reason: `Required ${station}/${name} review is missing` };
  if (views.some((view) => view.status === "failed" || view.status === "cancelled")) return { kind: "held", reason: `${name} review rejected or cancelled` };
  const policy = snapshot.policy!;
  const eligibleReviewers = name === "screening" ? policy.screeners : policy.approvers;
  if (!eligibleReviewers.length || new Set(eligibleReviewers).size !== eligibleReviewers.length || eligibleReviewers.some((reviewer) => !reviewer.trim()) || !policy.version || !isDigest(policy.digest) || !isDigest(policy.rubricDigest) || !isDigest(policy.configDigest)) return { kind: "held", reason: "Native review policy is unavailable" };
  if (name === "screening" && (!isDigest(boardDigest) || !isDigest(timelineDigest) || !isDigest(animaticEvidenceDigest))) return { kind: "held", reason: "Screening timeline, board or animatic evidence is unavailable" };
  if (name === "package" && !isDigest(packageDigest)) return { kind: "held", reason: "Delivery package binding is unavailable" };
  const digestInput = { accountId: snapshot.accountId, productionId: production.id, planDigest: snapshot.planDigest, policy, ...(boardDigest ? { board: { artifactDigest: boardDigest } } : {}), ...(timelineDigest ? { animatic: { artifactDigest, timelineDigest, ...(animaticEvidenceDigest ? { evidenceDigest: animaticEvidenceDigest } : {}) } } : {}) };
  const inputDigest = name === "package" ? hash({ ...digestInput, artifactDigest, packageDigest, stage: name }) : hostedStageInputDigest(digestInput as Parameters<typeof hostedStageInputDigest>[0], name === "greenlight" ? "board" : "screening", plan.readout!.digest);
  const humanReview: HumanReviewBinding = { stageId: name === "greenlight" ? "board" : name, artifactDigest, inputDigest, rubricDigest: policy.rubricDigest, configDigest: policy.configDigest, eligibleReviewers: [...eligibleReviewers], ownerId: snapshot.accountId, policyVersion: policy.version };
  if (views.every((view) => view.status === "passed" && view.binding && view.binding.artifactDigest === humanReview.artifactDigest && view.binding.inputDigest === humanReview.inputDigest && view.binding.rubricDigest === humanReview.rubricDigest && view.binding.configDigest === humanReview.configDigest && view.binding.controlDigest === snapshot.controlDigest && view.binding.implementationDigest === snapshot.implementationDigest) && snapshot.humanReviews[name] && canonical(snapshot.humanReviews[name]) === canonical(humanReview)) return null;
  if (name !== "greenlight") {
   const instrument = unit(`gate/${station}/${name}/instrument`, { type: "gate", station, gate: name, inputs: { artifactDigest, ...(boardDigest ? { boardDigest } : {}), ...(timelineDigest ? { timelineDigest } : {}), ...(packageDigest ? { packageDigest } : {}), ...(animaticEvidenceDigest ? { animaticEvidenceDigest } : {}) }, reviewBinding: humanReview });
   if (!("digest" in instrument)) return instrument;
  }
  const result = unit(`review/${name}`, { type: "review", gate: name, binding: humanReview });
  if ("digest" in result) return { kind: "waiting", reason: `Waiting for current native ${name} human approval` };
  if (result.kind === "action") return { ...result, humanReview, nextStatus: "awaiting_review" };
  return result;
 }
 const sourceReceipts: Json[] = [];
 const citationCaptures: PlanCitationCapture[] = [];
 if (snapshot.planEvidence) {
  if (!isDigest(snapshot.planEvidenceDigest) || hostedContentDigest(snapshot.planEvidence) !== snapshot.planEvidenceDigest || snapshot.planEvidence.planDigest !== snapshot.planDigest || snapshot.planEvidence.readoutDigest !== plan.readout.digest) return { kind: "held", reason: "Plan evidence declaration binding changed" };
  for (const source of snapshot.planEvidence.sources) {
   const requestDigest = planSourceRequestDigest({ accountId: snapshot.accountId, productionId: production.id, planDigest: snapshot.planDigest, policyDigest: snapshot.policy!.digest, source });
   const acquired = unit(`source/${segment(source.id)}`, { type: "source-acquisition", source, planDigest: snapshot.planDigest, policyDigest: snapshot.policy!.digest, requestDigest });
   if (!("digest" in acquired)) return acquired;
   const capture = snapshot.events.find((event) => event.logicalStepId === `source/${segment(source.id)}` && event.outputDigest === acquired.digest && event.sourceCapture?.requestDigest === requestDigest)?.sourceCapture;
   if (!capture || capture.sourceId !== source.id || capture.receiptDigest !== acquired.digest || !isDigest(capture.textDigest)) return { kind: "held", reason: `Source ${source.id} capture binding is unavailable` };
   sourceReceipts.push({ sourceId: source.id, receiptDigest: acquired.digest, textDigest: capture.textDigest, requestDigest });
   citationCaptures.push({ ...capture, requestedUrl: source.url });
  }
  if (!snapshot.episodeScope || snapshot.episodeScope.kind !== snapshot.planEvidence.episode.kind || (snapshot.episodeScope.kind === "series" && snapshot.planEvidence.episode.kind === "series" && (snapshot.episodeScope.episodeId !== snapshot.planEvidence.episode.episodeId || snapshot.episodeScope.episodeScopeDigest !== snapshot.planEvidence.episode.episodeScopeDigest))) return { kind: "held", reason: "Owner-authorized episode scope is unavailable or mismatched" };
  const uncited = snapshot.planEvidence.claims.filter((claim: { citations: readonly unknown[] }) => claim.citations.length === 0);
  if (uncited.length && uncited.length !== snapshot.planEvidence.claims.length) return { kind: "held", reason: "Plan evidence citations are incomplete" };
  if (uncited.length) {
   const { productionVersion: _version, ...citationAction } = derivePlanCitationAction({ accountId: snapshot.accountId, productionId: production.id, productionVersion: production.revision, initialDeclaration: snapshot.planEvidence, captures: citationCaptures });
   const citation = unit("plan/citation-proposal", { type: "plan-citation-proposal", action: citationAction, reviewMode: snapshot.policy!.reviewMode });
   if (!("digest" in citation)) return citation;
   return { kind: "held", reason: "Completed citation declaration has not been committed" };
  }
 }
 let assessmentDigest: string | undefined;
 if (snapshot.planEvidence) {
  const assessment = unit("plan/assessment", { type: "plan-assessment", planDigest: snapshot.planDigest, planEvidenceDigest: snapshot.planEvidenceDigest!, sourceCaptures: citationCaptures, reviewMode: snapshot.policy!.reviewMode });
  if (!("digest" in assessment)) return assessment;
  assessmentDigest = assessment.digest;
 }
 const planInputs: Json = snapshot.planEvidence ? { planDigest: snapshot.planDigest, planEvidenceDigest: snapshot.planEvidenceDigest!, sources: sourceReceipts, assessmentDigest: assessmentDigest! } : plan as unknown as Json;
 const planGate = gate("intent", "plan", planInputs); if (planGate) return planGate;
 const studies: Json[] = [];
 for (const shot of plan.shots) {
  const result = unit(`board/${segment(shot.id)}`, { type: "board-study", shot, cast: plan.cast.filter((member) => shot.performance.characters.kind === "present" && shot.performance.characters.ids.includes(member.id)), aspectRatio: plan.aspectRatio, resolution: plan.resolution });
  if (!("digest" in result)) return result;
  studies.push({ shotId: shot.id, sceneId: shot.sceneId, ordinal: shot.ordinal, digest: result.digest });
 }
 const board = unit("board/assembly", { type: "board-assembly", studies }); if (!("digest" in board)) return board;
 if (!isDigest(board.boardIndexDigest)) return { kind: "held", reason: "Board study index is unavailable" };
 const boardGate = gate("intent", "board", { artifactDigest: board.digest, indexDigest: board.boardIndexDigest, studies }); if (boardGate) return boardGate;
 const boardReview = review("greenlight", board.digest, "intent"); if (boardReview) return boardReview;
 if (!snapshot.sound) return { kind: "held", reason: "Authoritative music and sound placement are unavailable" };
 const narration: Json[] = [];
 for (const cue of plan.narration) {
  const speaker = plan.cast.find((member) => member.id === cue.speakerId);
  if (!speaker || speaker.role !== "narrator") return { kind: "held", reason: `Narration speaker ${cue.speakerId} is missing` };
  const result = unit(`narration/${segment(cue.id)}`, { type: "narration", cue, speaker });
  if (!("digest" in result)) return result;
  narration.push({ cue, speaker: { id: speaker.id, role: speaker.role, voiceId: speaker.voiceId, ...(speaker.name !== undefined ? { name: speaker.name } : {}) }, digest: result.digest });
 }
 const totalFrames = plan.shots.reduce((sum, shot) => sum + shot.targetFrames, 0);
 if (!Number.isSafeInteger(totalFrames)) return { kind: "held", reason: "Film duration exceeds supported frame count" };
 const score = unit("score", { type: "score", music: snapshot.sound.music, fps: plan.fps, totalFrames }); if (!("digest" in score)) return score;
 const animatic = unit("animatic", { type: "animatic", shots: studies, narration, scoreDigest: score.digest, sound: snapshot.sound, fps: plan.fps, aspectRatio: plan.aspectRatio, resolution: plan.resolution }); if (!("digest" in animatic)) return animatic;
 if (!isDigest(animatic.timelineDigest) || !isDigest(animatic.animaticEvidenceDigest)) return { kind: "held", reason: "Animatic timeline or evidence is unavailable" };
 const animaticGate = gate("intent", "animatic", { artifactDigest: animatic.digest, timelineDigest: animatic.timelineDigest, animaticEvidenceDigest: animatic.animaticEvidenceDigest }); if (animaticGate) return animaticGate;
 const screening = review("screening", animatic.digest, "intent", board.digest, animatic.timelineDigest, undefined, animatic.animaticEvidenceDigest); if (screening) return screening;
 if (snapshot.graph.stations.find((station) => station.id === "intent")?.status !== "passed") return { kind: "held", reason: "Intent station is not locked with all dependencies satisfied" };
 const shots: Json[] = [];
 for (const shot of plan.shots) {
  let attempt = 0;
  let generation: { digest: string; timelineDigest?: string } | HostedControllerDecision;
  if (shot.performance.source.kind !== "generated") {
   generation = unit(`shot/${segment(shot.id)}/source`, { type: "source-ingest", shot, fps: plan.fps, aspectRatio: plan.aspectRatio, resolution: plan.resolution });
  } else {
   const prefix = `shot/${segment(shot.id)}/generation/`;
   const attempts = new Set(snapshot.events.filter((event) => event.logicalStepId.startsWith(prefix)).map((event) => event.logicalStepId.slice(prefix.length)));
   if ([...attempts].some((entry) => entry !== "0" && entry !== "1") || attempts.size > 2) return { kind: "held", reason: `Repair budget invalid for ${shot.id}` };
   attempt = attempts.has("1") ? 1 : 0;
   const generationValue = (ordinal: number): Unit => ({ type: "shot-generation", shot, cast: plan.cast.filter((member) => shot.performance.characters.kind === "present" && shot.performance.characters.ids.includes(member.id)), narration: plan.narration.filter((cue) => cue.placement.shotId === shot.id), fps: plan.fps, aspectRatio: plan.aspectRatio, resolution: plan.resolution, attempt: ordinal });
   let value = generationValue(attempt);
   const existing = snapshot.events.filter((event) => event.logicalStepId === `${prefix}${attempt}`);
   if (existing.length && existing.every((event) => event.inputDigest !== hash({ context, unit: value }))) {
    if (existing.some((event) => event.status !== "succeeded" && event.status !== "failed")) return { kind: "held", reason: `Previous attempt for ${shot.id} is not resolved` };
    if (attempt === 1) return { kind: "held", reason: `Repair budget exhausted for ${shot.id}` };
    attempt = 1; value = generationValue(attempt);
   }
   generation = unit(`${prefix}${attempt}`, value);
  }
  if (!("digest" in generation)) return generation;
  let measurementDigest: string | undefined, semanticAssessmentDigest: string | null = null;
  if (snapshot.semanticReviewContract === "media-assessment-v1") {
   const measured = unit(`shot/${segment(shot.id)}/measurement/${attempt}`, { type: "shot-measurement", shot, artifactDigest: generation.digest, fps: plan.fps, resolution: plan.resolution, attempt });
   if (!("digest" in measured)) return measured;
   measurementDigest = measured.digest;
   const needsSemantic = shot.requiredDepartments.length > 0 || shot.requiredVisible.length > 0 || shot.prohibited.length > 0 || (shot.measures?.clauses.length ?? 0) > 0 || shot.performance.audio.mode !== "none";
   if (needsSemantic) {
    const semantic = unit(`shot/${segment(shot.id)}/semantic-review`, { type: "shot-semantic-review", shot, artifactDigest: generation.digest, measurementDigest, attempt, reviewMode: snapshot.policy!.reviewMode });
    if (!("digest" in semantic)) return semantic;
    semanticAssessmentDigest = semantic.digest;
   }
  }
  const inspection = unit(`shot/${segment(shot.id)}/inspection/${attempt}`, { type: "shot-inspection", shot, artifactDigest: generation.digest, canonVersion: plan.canonVersion, rubricVersion: plan.rubricVersion, rubricPack: plan.rubricPack, resolution: plan.resolution, attempt, ...(measurementDigest ? { measurementDigest, semanticAssessmentDigest } : {}) });
  if (!("digest" in inspection)) return inspection;
  shots.push({ shotId: shot.id, sceneId: shot.sceneId, ordinal: shot.ordinal, artifactDigest: generation.digest, inspectionDigest: inspection.digest, targetFrames: shot.targetFrames, handleFrames: shot.handleFrames });
 }
 const technical = gate("produce", "technical", shots); if (technical) return technical;
 let produceAssessmentDigest: string | undefined;
 if (snapshot.semanticReviewContract === "media-assessment-v1") {
  const technicalEvent = snapshot.events.filter(event => event.logicalStepId === "gate/produce/technical" && event.status === "succeeded" && event.inputDigest === hash({ context, unit: { type: "gate", station: "produce", gate: "technical", inputs: shots } }));
  if (technicalEvent.length !== 1 || !isDigest(technicalEvent[0]!.outputDigest)) return { kind: "held", reason: "Current signed technical receipt unavailable" };
  const assessment = unit("produce/assessment", { type: "produce-assessment", shots, technicalReceiptDigest: technicalEvent[0]!.outputDigest, reviewMode: snapshot.policy!.reviewMode });
  if (!("digest" in assessment)) return assessment;
  produceAssessmentDigest = assessment.digest;
 }
 const produceReview = gate("produce", "review", shots, produceAssessmentDigest); if (produceReview) return produceReview;
 const assembly = unit("assembly", { type: "assembly", shots, narration, scoreDigest: score.digest, sound: snapshot.sound, fps: plan.fps, aspectRatio: plan.aspectRatio, resolution: plan.resolution }); if (!("digest" in assembly)) return assembly;
 if (!isDigest(assembly.assemblyEvidenceDigest)) return { kind: "held", reason: "Assembly evidence is unavailable" };
 const sound: Json = JSON.parse(canonicalStateJson(snapshot.sound));
 const assemblyGate = gate("produce", "assembly", { artifactDigest: assembly.digest, assemblyEvidenceDigest: assembly.assemblyEvidenceDigest, shots, narration, scoreDigest: score.digest, sound, fps: plan.fps, aspectRatio: plan.aspectRatio, resolution: plan.resolution }); if (assemblyGate) return assemblyGate;
 if (snapshot.graph.stations.find((station) => station.id === "produce")?.status !== "passed") return { kind: "held", reason: "Produce station is not locked with all dependencies satisfied" };
 const delivery = unit("delivery/package", { type: "delivery-package", assemblyDigest: assembly.digest, fps: plan.fps, aspectRatio: plan.aspectRatio, resolution: plan.resolution }); if (!("digest" in delivery)) return delivery;
 if (delivery.digest !== assembly.digest || !isDigest(delivery.packageDigest)) return { kind: "held", reason: "Delivery package does not bind the approved playable cut" };
 const finalReview = review("package", delivery.digest, "deliver", undefined, undefined, delivery.packageDigest); if (finalReview) return finalReview;
 if (snapshot.graph.stations.find((station) => station.id === "deliver")?.status !== "passed") return { kind: "held", reason: "Delivery station is not locked with all dependencies satisfied" };
 return { kind: "completed", reason: "Delivery package and current final approval are verified", artifactDigest: delivery.digest, packageDigest: delivery.packageDigest, expectedRevision: production.revision };
}
