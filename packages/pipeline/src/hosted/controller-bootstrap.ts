import { studioGateControlsDir } from './studio/pack/load.ts';
import { parseProductionPlanV2 } from "@baklot/core/production-plan-v2";
import { loadControlsRegistry } from "../../../core/src/measurability.ts";
import { getDefaultPipelineSpec } from "../gates.ts";
import type { BacklotRunState } from "../run.ts";
import type { PipelineSpec } from "../schema.ts";
import { deriveHostedWorkUnit, deriveHostedWorkflowProjection, type HostedSoundPlan } from "./controller.ts";
import type { HostedControllerRecord } from "./controller-state.ts";
import { hostedContentDigest, verifyHostedIntent, type HostedIntentInput } from "./intent.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, StateConflict, type Action, type Json, type Lease, type Production, type StateDatabase } from "./production-state.ts";
import type { GatePolicy, WorkflowGraphInput, WorkflowUnitInput } from "./workflow-graph.ts";
import { createHostedControllerConfigurationStore, type HostedControllerConfiguration } from "./controller-config.ts";
import { hostedActionOperationIndexPath, emptyActionOperationIndex } from "./operation-index.ts";
export type { HostedControllerConfiguration } from "./controller-config.ts";


function configPath(accountId: string): string { return `hostedAccounts/${hostedAccountKey(accountId)}/controllerConfig/current`; }
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
/** actor must be the authenticated owner principal supplied by the server session,
 * never an account ID copied from an unauthenticated request. */
export async function saveHostedControllerConfiguration(input: { db: StateDatabase; actor: string; accountId: string; expectedVersion: number; policy: HostedIntentInput["policy"]; sound: HostedSoundPlan; controlDigest: string }): Promise<HostedControllerConfiguration> {
 const controls = hostedContentDigest(loadControlsRegistry(studioGateControlsDir()));
 if (input.controlDigest !== controls) throw new StateConflict("control digest does not match the active registry");
 const { digest, ...policy } = input.policy;
 if (hostedContentDigest(policy) !== digest) throw new StateConflict("review policy digest mismatch");
 return createHostedControllerConfigurationStore(input.db, controls).save({ actor: input.actor, accountId: input.accountId, expectedVersion: input.expectedVersion, policy, sound: input.sound });
}

interface ReadoutRecord { accountId: string; production: string; latestVersion: number; versions: { version: number; digest: string; text: string }[] }
interface ReadoutApproval { kind: "hosted-readout-approval"; approvalId: string; approvedAt: string; accountId: string; email: string; readoutDigest: string; version: number }
export function hostedGatePolicies(spec: PipelineSpec, policy: HostedIntentInput["policy"]): GatePolicy[] {
 return spec.stations.flatMap((station) => station.gates.map((gate): GatePolicy => {
  if (station.slug === "intent" && gate === "plan") return { station: station.slug, gate, authorities: ["instrument", "agent"] };
  if (station.slug === "intent" && gate === "greenlight") return { station: station.slug, gate, authorities: ["human"], humanStageId: "board", minimumHumanApprovals: 1 };
  if (station.slug === "intent" && gate === "screening") return { station: station.slug, gate, authorities: ["instrument", "human"], humanStageId: "screening", minimumHumanApprovals: policy.minimumScreeners };
  if (station.slug === "deliver" && gate === "package") return { station: station.slug, gate, authorities: ["instrument", "human"], humanStageId: "package", minimumHumanApprovals: 1 };
  if (station.slug === "produce" && gate === "review") return { station: station.slug, gate, authorities: ["instrument", "agent"] };
  return { station: station.slug, gate, authorities: ["instrument"] };
 }));
}
/** Runs only for the admitted, leased bootstrap action. Every external input is
 * read in this transaction; no gate or human review is fabricated as passed. */
export async function bootstrapHostedController(input: { db: StateDatabase; accountId: string; lease: Lease; expectedRevision: number; clock?: () => number; maxClockSkewMs: number; assertLeaseActive?: () => void }): Promise<{ production: Production; action: Action }> {
 const spec = getDefaultPipelineSpec();
 return input.db.transaction(async (tx) => {
  const nowMs = (input.clock ?? Date.now)();
  if (!Number.isSafeInteger(nowMs) || !Number.isSafeInteger(input.maxClockSkewMs) || input.maxClockSkewMs < 0) throw new StateConflict("invalid controller clock");
  const path = hostedProductionPath(input.accountId, input.lease.productionId);
  const production = await tx.get<Production>(path);
  const bootstrap = await tx.get<Action>(hostedActionPath(input.accountId, input.lease.actionId));
  const config = await tx.get<HostedControllerConfiguration>(configPath(input.accountId));
  if (!production || production.revision !== input.expectedRevision || production.status !== "active" || !bootstrap || bootstrap.id !== `bootstrap-${production.id}` || bootstrap.kind !== "hosted.controller-bootstrap" || bootstrap.paid || bootstrap.status !== "running" || bootstrap.owner !== input.lease.owner || bootstrap.claimId !== input.lease.claimId || bootstrap.epoch !== input.lease.epoch || bootstrap.expiresAtMs !== input.lease.expiresAtMs || bootstrap.expiresAtMs === null || bootstrap.expiresAtMs <= nowMs + input.maxClockSkewMs) throw new StateConflict("bootstrap lease or revision mismatch");
  if (!object(production.state) || !object(bootstrap.payload) || typeof production.state.planDigest !== "string" || typeof production.state.readoutProduction !== "string" || bootstrap.payload.version !== 1 || bootstrap.payload.planDigest !== production.state.planDigest || bootstrap.payload.readoutProduction !== production.state.readoutProduction || !config || config.accountId !== input.accountId) throw new StateConflict("bootstrap configuration or admission binding missing");
  const plan = parseProductionPlanV2(production.state.plan);
  if (hostedContentDigest(production.state.plan) !== production.state.planDigest || !plan.readout) throw new StateConflict("admitted plan digest or readout missing");
  const readout = await tx.get<ReadoutRecord>(`mcp_readouts/${input.accountId}_${production.state.readoutProduction}`);
  const approval = await tx.get<ReadoutApproval>(`mcp_readout_approvals/${input.accountId}_${plan.readout.digest.replace(/[^a-zA-Z0-9_-]/g, "_")}`);
  const current = readout?.versions.find((version) => version.version === readout.latestVersion);
  if (!readout || readout.accountId !== input.accountId || readout.production !== production.state.readoutProduction || !current || current.digest !== plan.readout.digest || !approval) throw new StateConflict("current approved readout missing");
  const verified = verifyHostedIntent({ accountId: input.accountId, productionId: production.id, purpose: { kind: "board-study" }, plan: production.state.plan, planDigest: production.state.planDigest, readout: { text: current.text, version: current.version, currentVersion: readout.latestVersion, approval }, policy: config.policy });
  if (!verified.ok) throw new StateConflict(`hosted intent refused: ${verified.reasons.join("; ")}`);
  const nextRevision = production.revision + 1;
  const run: BacklotRunState = { schemaVersion: 1, id: `run-${production.id}`, pipelineId: spec.id, status: "active", activeStationIndex: 0, stations: spec.stations.map((station) => ({ slug: station.slug, status: "pending", lockedAt: null, units: [{ id: `${station.slug}-unit`, outputs: [], requiredGates: station.gates, beats: [], gates: {} }] })), createdAt: new Date(nowMs).toISOString(), updatedAt: new Date(nowMs).toISOString() };
  const units: WorkflowUnitInput[] = spec.stations.map((station) => ({ station: station.slug, unitId: `${station.slug}-unit`, dependsOn: [], status: "pending", bindings: {} }));
  const graphInput: WorkflowGraphInput = { productionId: production.id, pipeline: spec, run, units, evidence: [], policies: hostedGatePolicies(spec, config.policy), humanAuthority: { production: { id: production.id, revision: nextRevision, ownerId: input.accountId }, reviews: [] } };
  const record: HostedControllerRecord = { accountId: input.accountId, productionId: production.id, productionRevision: nextRevision, plan: production.state.plan, planDigest: production.state.planDigest, policy: config.policy, graphInput, events: [], humanReviews: {}, sound: config.sound, implementationDigest: config.policy.implementationDigest, controlDigest: config.controlDigest };
  const projection = deriveHostedWorkflowProjection({ id: production.id, revision: nextRevision }, graphInput);
  const nextState = { ...production.state, workflow: projection } as unknown as Json;
  const nextProduction: Production = { ...production, revision: nextRevision, state: nextState, updatedAtMs: nowMs };
  const decision = deriveHostedWorkUnit({ production: nextProduction, accountId: input.accountId, plan: record.plan, planDigest: record.planDigest, policy: record.policy, graph: projection.graph, events: [], humanReviews: {}, sound: record.sound, implementationDigest: record.implementationDigest, controlDigest: record.controlDigest });
  if (decision.kind !== "action" || decision.action.kind !== "gate" || decision.action.paid) throw new StateConflict("initial controller gate unavailable");
  const existing = await tx.get<Action>(hostedActionPath(input.accountId, decision.action.id));
  if (existing) throw new StateConflict("initial controller action already exists");
  const nextAction: Action = { ...decision.action, productionId: production.id, fingerprint: hostedContentDigest({ productionId: production.id, expectedRevision: production.revision, sourceActionId: bootstrap.id, sourceEpoch: bootstrap.epoch, nextStatus: "active", nextState, kind: decision.action.kind, paid: false, payload: decision.action.payload }).slice(7), status: "pending", epoch: 0, owner: null, claimId: null, expiresAtMs: null, createdAtMs: nowMs, updatedAtMs: nowMs, result: null };
  const commitNow = (input.clock ?? Date.now)();
  if (!Number.isSafeInteger(commitNow) || bootstrap.expiresAtMs <= commitNow + input.maxClockSkewMs) throw new StateConflict("bootstrap lease expired before commit");
  input.assertLeaseActive?.();
  tx.set(path, nextProduction);
  tx.set(`${path}/controller/current`, record);
  tx.set(hostedActionPath(input.accountId, bootstrap.id), { ...bootstrap, status: "succeeded", owner: null, claimId: null, expiresAtMs: null, updatedAtMs: nowMs, result: { actionId: nextAction.id } });
  tx.create(hostedActionPath(input.accountId, nextAction.id), nextAction);
  tx.create(hostedActionOperationIndexPath(input.accountId, nextAction.id), emptyActionOperationIndex(production.id, nextAction.id));
  return { production: nextProduction, action: nextAction };
 });
}
