import { parseProductionPlanV2 } from "@backlot/core/production-plan-v2";
import { createHash } from "node:crypto";
import { deriveHostedWorkUnit, type HostedControllerDecision, type HostedControllerSnapshot, type HostedSoundPlan, type HostedUnitEvent } from "./controller.ts";
import { prepareNativeReviewAuthority, verifyPreparedNativeReviewAuthorityInTransaction, type PreparedNativeReviewAuthority } from "./native-review-paged.ts";
import type { HostedControllerConfiguration } from "./controller-config.ts";
import { hostedContentDigest, verifyHostedIntent } from "./intent.ts";
import { loadHistory, assertStateHeadBudget, type HistoryHead } from "./state-history.ts";
import { type JsonValueRef, type StateScope } from "./state-values.ts";
import { prepareJsonValues, verifyPreparedJsonValues, type PreparedJsonValues } from "./state-prepared-values.ts";
import { evaluateWorkflowGraph, type HumanReviewBinding, type WorkflowGraphInput } from "./workflow-graph.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, StateConflict, type Action, type Json, type Lease, type Production, type StateDatabase, type StateTransaction } from "./production-state.ts";
import { hostedPlanEvidenceV1Schema } from "./plan-evidence.ts";
import { prepareHostedEpisodeScope, verifyPreparedHostedEpisodeScopeInTransaction, type PreparedHostedEpisodeScope } from "./plan-episode-authority.ts";

export interface HostedControllerHead extends HistoryHead {
 format: "immutable-pages-v1"; accountId: string; productionId: string; productionRevision: number;
 planRef: JsonValueRef; planDigest: string; initialPlanEvidenceRef: JsonValueRef; planEvidenceRef: JsonValueRef; episodeScopeRef: JsonValueRef; rubricRef: JsonValueRef; graphRef: JsonValueRef; soundRef: JsonValueRef;
 semanticReviewContract?: "media-assessment-v1";
 configurationBinding: { version: number; policyDigest: string; implementationDigest: string; controlDigest: string };
 held: null | { code: string; actionId?: string; diagnosticRef?: JsonValueRef };
}
export interface PagedAction extends Omit<Action, "payload" | "result"> {
 stateFormat: "immutable-pages-v1"; payloadRef: JsonValueRef; resultRef?: JsonValueRef;
}
interface GraphValue { graphInput: WorkflowGraphInput; humanReviews: Partial<Record<"greenlight" | "screening" | "package", HumanReviewBinding>> }
interface Readout { accountId: string; production: string; latestVersion: number; versions: { version: number; digest: string; text: string }[] }
interface Approval { kind: "hosted-readout-approval"; approvalId: string; approvedAt: string; accountId: string; email: string; readoutDigest: string; version: number }
export interface PreparedHostedControllerSnapshot {
 readonly accountId: string; readonly productionId: string; readonly actionId: string;
 readonly head: HostedControllerHead; readonly production: Production; readonly action: PagedAction;
 readonly payload: Json; readonly snapshot: HostedControllerSnapshot; readonly readoutVersion: number; readonly readoutDigest: string; readonly readoutText: string;
 readonly nativeAuthority: PreparedNativeReviewAuthority;
 readonly episodeAuthority: PreparedHostedEpisodeScope;
 readonly graphInput: WorkflowGraphInput;
 readonly values: PreparedJsonValues;
 readonly approval: Approval; readonly decision: HostedControllerDecision;
}
const resumePrepared = new WeakSet<PreparedHostedControllerSnapshot>();
const continuationPrepared = new WeakSet<PreparedHostedControllerSnapshot>();
const prepared = new WeakSet<PreparedHostedControllerSnapshot>();
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function scope(accountId: string, productionId: string): StateScope { return { kind: "production", accountId, productionId }; }
function freeze(value: unknown, seen = new Set<object>()): void {
 if (!value || typeof value !== "object" || seen.has(value)) return;
 seen.add(value); for (const item of Object.values(value)) freeze(item, seen); Object.freeze(value);
}
function same(a: unknown, b: unknown): boolean { return hostedContentDigest(a) === hostedContentDigest(b); }
function eventFrom(value: Json): HostedUnitEvent {
 if (!object(value) || typeof value.logicalStepId !== "string" || typeof value.inputDigest !== "string" || !["pending", "running", "waiting_provider", "succeeded", "failed", "held"].includes(String(value.status))) throw new StateConflict("invalid controller history event");
 return value as unknown as HostedUnitEvent;
}
/** Loads and verifies immutable content and full history outside any transaction.
 * The result is process-bound and frozen; callers cannot submit their own. */
export async function prepareHostedControllerSnapshot(db: StateDatabase, accountId: string, productionId: string, actionId: string): Promise<PreparedHostedControllerSnapshot> {
 return prepareSnapshot(db, accountId, productionId, actionId, false);
}
export async function prepareHostedControllerResume(db: StateDatabase, accountId: string, productionId: string, actionId: string): Promise<PreparedHostedControllerSnapshot> {
 return prepareSnapshot(db, accountId, productionId, actionId, true);
}
/** Prepare a completed action whose output was preserved while settlement held. */
export async function prepareHostedControllerContinuation(db: StateDatabase, accountId: string, productionId: string, actionId: string): Promise<PreparedHostedControllerSnapshot> {
 return prepareSnapshot(db, accountId, productionId, actionId, false, true);
}
async function prepareSnapshot(db: StateDatabase, accountId: string, productionId: string, actionId: string, resume: boolean, continuation = false): Promise<PreparedHostedControllerSnapshot> {
 const path = hostedProductionPath(accountId, productionId), production = await db.get<Production>(path), head = await db.get<HostedControllerHead>(`${path}/controller/current`), action = await db.get<PagedAction>(hostedActionPath(accountId, actionId));
 if (!production || !object(production.state) || production.state.hostedAdmission !== "outbox-v2" || production.state.stateFormat !== "immutable-pages-v1" || !head || head.format !== "immutable-pages-v1" || head.accountId !== accountId || head.productionId !== productionId || head.productionRevision !== production.revision || !action || action.stateFormat !== "immutable-pages-v1" || action.productionId !== productionId || action.id !== actionId || !object(production.state.planRef) || !same(production.state.planRef, head.planRef) || production.state.planDigest !== head.planDigest || head.planRef.kind !== "plan" || head.graphRef.kind !== "graph" || head.soundRef.kind !== "sound" || action.payloadRef.kind !== "action-payload") throw new StateConflict("paged controller head unavailable or mismatched");
 if (production.state.semanticReviewContract !== undefined && production.state.semanticReviewContract !== "media-assessment-v1") throw new StateConflict("unknown semantic review contract");
 if (production.state.semanticReviewContract !== head.semanticReviewContract) throw new StateConflict("semantic review contract changed");
 assertStateHeadBudget(head);
 const owner = scope(accountId, productionId);
 const [values, history] = await Promise.all([prepareJsonValues(db, owner, { plan: head.planRef, initialPlanEvidence: head.initialPlanEvidenceRef, planEvidence: head.planEvidenceRef, episodeScope: head.episodeScopeRef, rubric: head.rubricRef, graph: head.graphRef, sound: head.soundRef, payload: action.payloadRef, ...(continuation && action.resultRef ? { result: action.resultRef } : {}), ...(continuation && head.held?.diagnosticRef ? { diagnostic: head.held.diagnosticRef } : {}) }), loadHistory(db, owner, head)]);
 const planValue = values.values.plan, evidenceValue = values.values.planEvidence, episodeValue = values.values.episodeScope, graphValue = values.values.graph, soundValue = values.values.sound, payload = values.values.payload;
 if (planValue === undefined || values.values.initialPlanEvidence === undefined || evidenceValue === undefined || episodeValue === undefined || graphValue === undefined || soundValue === undefined || payload === undefined || head.initialPlanEvidenceRef.kind !== "plan-evidence" || head.planEvidenceRef.kind !== "plan-evidence" || head.episodeScopeRef.kind !== "episode-scope") throw new StateConflict("prepared controller value missing");
 if (!object(episodeValue) || episodeValue.schemaVersion !== 1 || episodeValue.owner !== accountId || episodeValue.productionId !== productionId || (episodeValue.kind !== "standalone" && episodeValue.kind !== "series")) throw new StateConflict("owner episode scope invalid");
 const planEvidence = hostedPlanEvidenceV1Schema.parse(evidenceValue);
 const plan = parseProductionPlanV2(planValue);
 const episodeAuthority = await prepareHostedEpisodeScope({ db, accountId, productionId, admissionRef: head.episodeScopeRef, plan: planValue, canCompose: () => false });
 if (episodeAuthority.scope.kind !== planEvidence.episode.kind || (episodeAuthority.scope.kind === "series" && planEvidence.episode.kind === "series" && (episodeAuthority.scope.episodeId !== planEvidence.episode.episodeId || episodeAuthority.scope.episodeScopeDigest !== planEvidence.episode.episodeScopeDigest))) throw new StateConflict("owner episode scope does not match plan evidence");
 if (hostedContentDigest(planValue) !== head.planDigest || !plan.readout || !object(graphValue) || !object(graphValue.graphInput) || !object(graphValue.humanReviews) || !object(soundValue) || !Array.isArray(soundValue.effects) || !Array.isArray(soundValue.ambientBeds)) throw new StateConflict("paged controller content invalid");
 const graph = graphValue as unknown as GraphValue;
 if (graph.graphInput.productionId !== productionId) throw new StateConflict("paged graph belongs to another production");
 const config = await db.get<HostedControllerConfiguration>(`hostedAccounts/${hostedAccountKey(accountId)}/controllerConfig/current`);
 const readoutProduction = production.state.readoutProduction;
 if (!config || config.accountId !== accountId || config.version !== head.configurationBinding.version || config.policy.digest !== head.configurationBinding.policyDigest || config.policy.implementationDigest !== head.configurationBinding.implementationDigest || config.controlDigest !== head.configurationBinding.controlDigest || !same(config.sound, soundValue) || typeof readoutProduction !== "string") throw new StateConflict("paged controller configuration changed");
 const rubric = values.values.rubric;
 if (head.rubricRef.kind !== "rubric" || !same(production.state.rubricRef, head.rubricRef) || !object(rubric) || rubric.schemaVersion !== 1 || typeof rubric.text !== "string" || !rubric.text.trim() || Buffer.byteLength(rubric.text, "utf8") > 256 * 1024 || rubric.rawDigest !== `sha256:${createHash("sha256").update(rubric.text, "utf8").digest("hex")}` || rubric.rawDigest !== config.policy.rubricDigest) throw new StateConflict("admitted rubric binding changed");
 const readout = await db.get<Readout>(`mcp_readouts/${accountId}_${readoutProduction}`), approval = await db.get<Approval>(`mcp_readout_approvals/${accountId}_${plan.readout.digest.replace(/[^a-zA-Z0-9_-]/g, "_")}`);
 const version = readout?.versions.find((item) => item.version === readout.latestVersion);
 if (!readout || readout.accountId !== accountId || readout.production !== readoutProduction || !version || !approval) throw new StateConflict("approved readout unavailable");
 const intent = verifyHostedIntent({ accountId, productionId, purpose: { kind: "board-study" }, plan: planValue, planDigest: head.planDigest, readout: { text: version.text, version: version.version, currentVersion: readout.latestVersion, approval }, policy: config.policy });
 if (!intent.ok) throw new StateConflict(`hosted intent refused: ${intent.reasons.join("; ")}`);
 const effective = new Map<string, HostedUnitEvent>();
 for (const entry of history) if (entry.kind === "controller.unit-event") {
  const event = eventFrom(entry.payload), key = `${event.logicalStepId}\0${event.inputDigest}`, prior = effective.get(key);
  if (prior?.status === "succeeded" && !same(prior, event)) throw new StateConflict("terminal controller history was rewritten");
  effective.set(key, event);
 }
 if (!object(payload) || typeof payload.logicalStepId !== "string" || typeof payload.inputDigest !== "string") throw new StateConflict("invalid paged action payload");
 const claimed = [...effective.values()].filter((event) => event.logicalStepId === payload.logicalStepId && event.inputDigest === payload.inputDigest && event.status === "running");
 if (claimed.length > 1 || (claimed.length && action.status !== "running")) throw new StateConflict("invalid claimed controller event");
 const events = [...effective.values()].filter((event) => event !== claimed[0]);
 if (resume && (!head.held || action.status !== "failed" || action.owner !== null || action.claimId !== null)) throw new StateConflict("controller action is not held");
 if (continuation) {
  const terminal = events.filter((entry) => entry.logicalStepId === payload.logicalStepId && entry.inputDigest === payload.inputDigest && entry.status === "succeeded");
  const result = values.values.result, diagnostic = values.values.diagnostic;
  if (!head.held || head.held.code !== "provider_settlement_pending" || head.held.actionId !== actionId || !head.held.diagnosticRef || !action.resultRef || action.resultRef.kind !== "action-result" || action.status !== "succeeded" || action.owner !== null || action.claimId !== null || action.expiresAtMs !== null || terminal.length !== 1 || !object(result) || result.outputDigest !== terminal[0]!.outputDigest || result.timelineDigest !== terminal[0]!.timelineDigest || result.boardIndexDigest !== terminal[0]!.boardIndexDigest || result.packageDigest !== terminal[0]!.packageDigest || result.assemblyEvidenceDigest !== terminal[0]!.assemblyEvidenceDigest || result.animaticEvidenceDigest !== terminal[0]!.animaticEvidenceDigest || !object(diagnostic) || diagnostic.reason !== "provider operation settlement or reconciliation required") throw new StateConflict("completed reconciliation hold unavailable");
 }
 const snapshot: HostedControllerSnapshot = { production, ...(production.state.semanticReviewContract === "media-assessment-v1" ? { semanticReviewContract: "media-assessment-v1" as const } : {}), accountId, plan: planValue, planDigest: head.planDigest, planEvidence, planEvidenceDigest: head.planEvidenceRef.digest, episodeScope: episodeAuthority.scope, policy: config.policy, graph: evaluateWorkflowGraph(graph.graphInput), events, humanReviews: graph.humanReviews, sound: soundValue as unknown as HostedSoundPlan, implementationDigest: head.configurationBinding.implementationDigest, controlDigest: head.configurationBinding.controlDigest, ...(!resume && !continuation && head.held ? { heldReason: head.held.code } : {}) };
 const decision = deriveHostedWorkUnit(snapshot);
 if (!continuation && (decision.kind !== "action" || decision.action.id !== action.id || decision.action.kind !== action.kind || decision.action.paid !== action.paid || !same(decision.action.payload, payload))) throw new StateConflict("prepared action is no longer authorized");
 const nativeAuthority = await prepareNativeReviewAuthority(db, accountId, productionId, graph.graphInput);
 const result: PreparedHostedControllerSnapshot = { accountId, productionId, actionId, head, production, action, payload, snapshot, graphInput: graph.graphInput, readoutVersion: version.version, readoutDigest: plan.readout.digest, readoutText: version.text, approval, decision, nativeAuthority, episodeAuthority, values };
 freeze(graph.graphInput); freeze(result); prepared.add(result); if (resume) resumePrepared.add(result); if (continuation) continuationPrepared.add(result); return result;
}
/** Compare the prepared immutable refs/head and current mutable authority inside
 * the caller's transaction; never read all pages or replay history here. */
export async function verifyPreparedHostedControllerInTransaction(tx: StateTransaction, input: { accountId: string; productionId: string; lease: Lease; expectedRevision: number; clock?: () => number; maxClockSkewMs: number }, value: PreparedHostedControllerSnapshot): Promise<HostedControllerSnapshot> {
 if (resumePrepared.has(value) || continuationPrepared.has(value) || input.lease.productionId !== input.productionId || value.actionId !== input.lease.actionId) throw new StateConflict("controller snapshot was not prepared for this lease");
 return verifyPreparedAuthority(tx, { ...input, actionId: input.lease.actionId, mode: "execute" }, value);
}
export async function verifyPreparedHostedResumeInTransaction(tx: StateTransaction, input: { accountId: string; productionId: string; actionId: string; expectedRevision: number }, value: PreparedHostedControllerSnapshot): Promise<HostedControllerSnapshot> {
 if (!resumePrepared.has(value)) throw new StateConflict("controller snapshot was not prepared for resume");
 return verifyPreparedAuthority(tx, { ...input, mode: "resume" }, value);
}
/** Verify the current pending human-review action for a separately leased native wake. */
export async function verifyPreparedHostedReviewInTransaction(tx: StateTransaction, input: { accountId: string; productionId: string; actionId: string; expectedRevision: number }, value: PreparedHostedControllerSnapshot): Promise<HostedControllerSnapshot> {
 if (resumePrepared.has(value) || continuationPrepared.has(value)) throw new StateConflict("controller snapshot was prepared for a different transition");
 return verifyPreparedAuthority(tx, { ...input, mode: "review" }, value);
}
export async function verifyPreparedHostedContinuationInTransaction(tx: StateTransaction, input: { accountId: string; productionId: string; actionId: string; expectedRevision: number }, value: PreparedHostedControllerSnapshot): Promise<HostedControllerSnapshot> {
 if (!continuationPrepared.has(value)) throw new StateConflict("controller snapshot was not prepared for reconciliation");
 return verifyPreparedAuthority(tx, { ...input, mode: "continuation" }, value);
}
type AuthorityInput = { accountId: string; productionId: string; actionId: string; expectedRevision: number } & ({ mode: "execute"; lease: Lease; clock?: () => number; maxClockSkewMs: number } | { mode: "resume" | "review" | "continuation" });
async function verifyPreparedAuthority(tx: StateTransaction, input: AuthorityInput, value: PreparedHostedControllerSnapshot): Promise<HostedControllerSnapshot> {
 if (!prepared.has(value) || value.accountId !== input.accountId || value.productionId !== input.productionId || value.actionId !== input.actionId) throw new StateConflict("controller snapshot was not prepared for this action");
 const path = hostedProductionPath(input.accountId, input.productionId), production = await tx.get<Production>(path), head = await tx.get<HostedControllerHead>(`${path}/controller/current`), action = await tx.get<PagedAction>(hostedActionPath(input.accountId, input.actionId));
 if (!production || production.revision !== input.expectedRevision || production.revision !== value.head.productionRevision || production.status === "cancelled" || production.status === "completed" || !object(production.state) || production.state.hostedAdmission !== "outbox-v2" || production.state.stateFormat !== "immutable-pages-v1" || !head || !same(head, value.head) || !action || action.stateFormat !== "immutable-pages-v1" || !same(action.payloadRef, value.action.payloadRef) || action.fingerprint !== value.action.fingerprint || action.id !== input.actionId || action.productionId !== input.productionId) throw new StateConflict("prepared controller state is stale");
 if (production.state.semanticReviewContract !== head.semanticReviewContract || head.semanticReviewContract !== value.head.semanticReviewContract) throw new StateConflict("semantic review contract changed");
 if (input.mode === "execute") {
  const now = (input.clock ?? Date.now)();
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(input.maxClockSkewMs) || input.maxClockSkewMs < 0 || action.status !== "running" || action.owner !== input.lease.owner || action.claimId !== input.lease.claimId || action.epoch !== input.lease.epoch || action.expiresAtMs !== input.lease.expiresAtMs || action.expiresAtMs === null || action.expiresAtMs <= now + input.maxClockSkewMs) throw new StateConflict("prepared controller lease is stale");
 } else if (input.mode === "resume") {
  if (production.status !== "active" || !head.held || action.status !== "failed" || action.owner !== null || action.claimId !== null) throw new StateConflict("prepared held action is stale");
 } else if (input.mode === "continuation") {
  if (production.status !== "active" || !head.held || head.held.code !== "provider_settlement_pending" || head.held.actionId !== action.id || !head.held.diagnosticRef || !action.resultRef || action.resultRef.kind !== "action-result" || action.status !== "succeeded" || action.owner !== null || action.claimId !== null || action.expiresAtMs !== null || !same(action.resultRef, value.action.resultRef)) throw new StateConflict("completed reconciliation hold changed");
 } else if (production.status !== "awaiting_review" || head.held || action.kind !== "review" || action.status !== "pending" || action.owner !== null || action.claimId !== null) throw new StateConflict("prepared native review action is stale");
 const owner = scope(input.accountId, input.productionId);
 await verifyPreparedJsonValues(tx, owner, value.values, { plan: head.planRef, initialPlanEvidence: head.initialPlanEvidenceRef, planEvidence: head.planEvidenceRef, episodeScope: head.episodeScopeRef, rubric: head.rubricRef, graph: head.graphRef, sound: head.soundRef, payload: action.payloadRef, ...(input.mode === "continuation" ? { result: action.resultRef!, diagnostic: head.held!.diagnosticRef! } : {}) });
 const config = await tx.get<HostedControllerConfiguration>(`hostedAccounts/${hostedAccountKey(input.accountId)}/controllerConfig/current`);
 if (!config || config.accountId !== input.accountId || config.version !== head.configurationBinding.version || config.policy.digest !== head.configurationBinding.policyDigest || config.policy.implementationDigest !== head.configurationBinding.implementationDigest || config.controlDigest !== head.configurationBinding.controlDigest) throw new StateConflict("controller configuration changed");
 const readoutProduction = production.state.readoutProduction;
 if (typeof readoutProduction !== "string" || production.state.planDigest !== head.planDigest || !same(production.state.planRef, head.planRef)) throw new StateConflict("admitted plan binding changed");
 if (!same(production.state.episodeScopeRef, head.episodeScopeRef)) throw new StateConflict("admitted episode scope changed");
 if (!same(production.state.rubricRef, head.rubricRef)) throw new StateConflict("admitted rubric changed");
 await verifyPreparedHostedEpisodeScopeInTransaction(tx, value.episodeAuthority);
 const readout = await tx.get<Readout>(`mcp_readouts/${input.accountId}_${readoutProduction}`), approval = await tx.get<Approval>(`mcp_readout_approvals/${input.accountId}_${value.readoutDigest.replace(/[^a-zA-Z0-9_-]/g, "_")}`);
 const currentReadout = readout?.versions.find((item) => item.version === readout.latestVersion);
 if (!readout || readout.accountId !== input.accountId || readout.production !== readoutProduction || readout.latestVersion !== value.readoutVersion || currentReadout?.digest !== value.readoutDigest || currentReadout.text !== value.readoutText || !approval || !same(approval, value.approval)) throw new StateConflict("approved readout changed");
 const graphValue = value.snapshot.graph; if (graphValue.productionId !== input.productionId) throw new StateConflict("prepared graph identity mismatch");
 await verifyPreparedNativeReviewAuthorityInTransaction(tx, value.nativeAuthority, input.accountId, input.productionId);
 const decision = value.decision;
 if (input.mode !== "continuation" && (decision.kind !== "action" || decision.action.id !== action.id || decision.action.kind !== action.kind || decision.action.paid !== action.paid || action.payloadRef.digest !== value.action.payloadRef.digest)) throw new StateConflict("prepared action is no longer authorized");
 if (input.mode === "execute") {
  const finalNow = (input.clock ?? Date.now)();
  if (!Number.isSafeInteger(finalNow) || action.expiresAtMs === null || action.expiresAtMs <= finalNow + input.maxClockSkewMs) throw new StateConflict("prepared controller lease expired during validation");
 }
 return value.snapshot;
}
