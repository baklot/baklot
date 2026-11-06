import { getDefaultPipelineSpec } from "../gates.ts";
import { hostedActionId } from "./controller.ts";
import type { VerifyControllerInputs } from "./controller-state.ts";
import { hostedGatePolicies, type HostedControllerConfiguration } from "./controller-bootstrap.ts";
import { hostedContentDigest, verifyHostedIntent } from "./intent.ts";
import { hostedAccountKey, hostedActionPath, StateConflict, type Action } from "./production-state.ts";

interface ReadoutRecord { accountId: string; production: string; latestVersion: number; versions: { version: number; digest: string; text: string }[] }
interface ReadoutApproval { kind: "hosted-readout-approval"; approvalId: string; approvedAt: string; accountId: string; email: string; readoutDigest: string; version: number }
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function same(a: unknown, b: unknown): boolean { return hostedContentDigest(JSON.parse(JSON.stringify(a))) === hostedContentDigest(JSON.parse(JSON.stringify(b))); }
/** Reads underlying owner settings, approved readout, action outcomes and gate
 * receipts from the same transaction. Human decisions are separately checked
 * against passkey-owned review records by controller-native-review.ts. */
export const verifyControllerAuthoritativeInputs: VerifyControllerInputs = async (tx, { accountId, production, record }) => {
 const state = production.state;
 if (!object(state) || typeof state.readoutProduction !== "string" || typeof state.planDigest !== "string" || state.planDigest !== record.planDigest || !same(state.plan, record.plan)) throw new StateConflict("admitted plan binding changed");
 const config = await tx.get<HostedControllerConfiguration>(`hostedAccounts/${hostedAccountKey(accountId)}/controllerConfig/current`);
 if (!config || config.accountId !== accountId || !same(config.policy, record.policy) || !same(config.sound, record.sound) || config.controlDigest !== record.controlDigest || config.policy.implementationDigest !== record.implementationDigest) throw new StateConflict("owner configuration changed or missing");
 const pipeline = getDefaultPipelineSpec();
 if (!same(record.graphInput.pipeline, pipeline)) throw new StateConflict("factory definition changed");
 if (!same(record.graphInput.policies, hostedGatePolicies(pipeline, config.policy))) throw new StateConflict("factory gate authority policy changed");
 if (!object(record.plan) || !object(record.plan.readout) || typeof record.plan.readout.digest !== "string") throw new StateConflict("plan readout is missing");
 const planReadout = record.plan.readout.digest;
 const readout = await tx.get<ReadoutRecord>(`mcp_readouts/${accountId}_${state.readoutProduction}`);
 const approval = await tx.get<ReadoutApproval>(`mcp_readout_approvals/${accountId}_${planReadout.replace(/[^a-zA-Z0-9_-]/g, "_")}`);
 const version = readout?.versions.find((item) => item.version === readout.latestVersion);
 if (!readout || readout.accountId !== accountId || readout.production !== state.readoutProduction || !version || version.digest !== planReadout || !approval) throw new StateConflict("approved readout changed or missing");
 const intent = verifyHostedIntent({ accountId, productionId: production.id, purpose: { kind: "board-study" }, plan: record.plan, planDigest: record.planDigest, readout: { text: version.text, version: version.version, currentVersion: readout.latestVersion, approval }, policy: config.policy });
 if (!intent.ok) throw new StateConflict(`hosted intent refused: ${intent.reasons.join("; ")}`);
 for (const event of record.events) {
  const id = hostedActionId(production.id, event.logicalStepId, event.inputDigest);
  const action = await tx.get<Action>(hostedActionPath(accountId, id));
  if (!action || action.productionId !== production.id || !object(action.payload) || action.payload.logicalStepId !== event.logicalStepId || action.payload.inputDigest !== event.inputDigest) throw new StateConflict("controller event lacks its source action");
  if (event.status === "succeeded") {
   if (action.status !== "succeeded" || !object(action.result) || action.result.outputDigest !== event.outputDigest || (event.timelineDigest !== undefined && action.result.timelineDigest !== event.timelineDigest) || (event.packageDigest !== undefined && action.result.packageDigest !== event.packageDigest) || (event.boardIndexDigest !== undefined && action.result.boardIndexDigest !== event.boardIndexDigest)) throw new StateConflict("controller output does not match action result");
  } else if (event.status === "pending" || event.status === "running" || event.status === "failed") {
   if (action.status !== event.status) throw new StateConflict("controller event status mismatch");
  } else throw new StateConflict("controller suspension requires an authoritative suspension receipt");
 }
 for (const evidence of record.graphInput.evidence.filter((item) => item.authority !== "human")) {
  const action = await tx.get<Action>(hostedActionPath(accountId, evidence.evidenceId));
  if (!action || action.productionId !== production.id || action.status !== "succeeded" || !object(action.result) || !same(action.result.gateEvidence, evidence)) throw new StateConflict("gate evidence lacks its fenced action receipt");
 }
};
