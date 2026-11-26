import type { CreativeStation, StatusReasonCode } from "../../../../core/src/studio/common.ts";
import { validateConstraints } from "../../../../core/src/studio/documents/constraints.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import type { StudioRuntime } from "./contract.ts";
import { loadStudioBindingState } from "./controller.ts";
import type { StudioAddress } from "./controller-core.ts";
import { studioClassCeiling, type StudioCeilingItem, type StudioCostCeiling } from "./spend.ts";
import { readStudioProductionSpend, STAGE_REASON_LINES, studioMoney, type StudioLineLink, type StudioStageStarts } from "./stage-view.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { studioStudyForCall, type StudioStudyStage } from "./study-request.ts";

/** Work actually started by one call, including separately priced hosted-agent work. */
export interface StudioCallStartWork {
 readonly stages: readonly CreativeStation[];
 readonly operations: readonly StudioCeilingItem[];
 readonly agentCeilings: readonly StudioCostCeiling[];
}

export interface StudioCallStartPlans {
 readonly accept: StudioCallStartWork;
 readonly sendBack: StudioCallStartWork;
}

type StartLine = { readonly line: string; readonly links: readonly StudioLineLink[] };

function joinNames(names: readonly string[]): string {
 if (names.length === 1) return names[0]!;
 if (names.length === 2) return `${names[0]} and ${names[1]}`;
 return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function heldLink(reason: StatusReasonCode): readonly StudioLineLink[] {
 if (reason === "credential_unavailable" || reason === "route_unavailable") return [{ text: "Keys", path: "/account/providers" }];
 if (reason === "spend_refused" || reason === "budget_breached") return [{ text: "Spending limits", path: "/account/limits" }];
 return [];
}

/** Render only a bounded ceiling. A hold is not a zero-price estimate. */
export function studioStartLine(input: {
 readonly call: "accept" | "send_back";
 readonly labels: readonly string[];
 readonly budgetMicros: number | null;
 readonly spentMicros: number;
 readonly ceilings: readonly StudioCostCeiling[];
}): StartLine | null {
 if (input.ceilings.length === 0) return null;
 if (input.labels.length === 0) throw new Error("priced work has no stage");
 const names = joinNames(input.labels);
 const lead = input.call === "accept" ? `Accepting starts ${names}` : "Sending it back starts a new version";
 const held = input.ceilings.filter((ceiling): ceiling is Extract<StudioCostCeiling, { kind: "held" }> => ceiling.kind === "held");
 const priced = input.ceilings.filter((ceiling): ceiling is Extract<StudioCostCeiling, { kind: "priced" }> => ceiling.kind === "priced");
 if (priced.length === 0 && held.length === 0) return {
  line: `${lead}. Your connected assistant makes ${input.call === "accept" ? "them" : "it"}, so the studio charges nothing.`, links: [],
 };
 if (input.budgetMicros === null) return { line: `${lead}. Nothing can be spent until you set a spending limit.`, links: [{ text: "Spending limits", path: "/account/limits" }] };
 if (!Number.isSafeInteger(input.budgetMicros) || !Number.isSafeInteger(input.spentMicros) || input.spentMicros < 0 || input.budgetMicros < 0) throw new Error("invalid spending limit");
 if (priced.length === 0) {
  const reason = held[0]!.reason;
  return { line: `${lead}. It cannot start yet: ${STAGE_REASON_LINES[reason]}`, links: heldLink(reason) };
 }
 if (priced.some((ceiling) => !Number.isSafeInteger(ceiling.maximumMicros) || ceiling.maximumMicros < 0)) throw new Error("invalid start ceiling");
 const total = priced.reduce((sum, ceiling) => sum + BigInt(ceiling.maximumMicros), 0n);
 const remaining = BigInt(Math.max(0, input.budgetMicros - input.spentMicros));
 const maximum = Number(total < remaining ? total : remaining);
 const rounded = maximum > 100 ? ((BigInt(maximum) + 99n) / 100n) * 100n : BigInt(maximum);
 const shown = rounded <= BigInt(Number.MAX_SAFE_INTEGER) ? studioMoney(Number(rounded))
  : `$${Math.floor(maximum / 1_000_000)}.${String(maximum % 1_000_000).padStart(6, "0")}`;
 const suffix = held.length === 0 ? "" : ` Some work cannot start yet: ${STAGE_REASON_LINES[held[0]!.reason]}`;
 return { line: `${lead}: at most ${shown} on the production owner's keys.${suffix}`, links: held.length === 0 ? [] : heldLink(held[0]!.reason) };
}

/** The caller supplies the actual stage hook's operation list and each triggered agent ceiling. */
export async function studioStageStarts(rt: StudioRuntime, address: StudioAddress, plans: StudioCallStartPlans, budget: { readonly budgetMicros: number | null; readonly spentMicros: number }): Promise<StudioStageStarts | null> {
 const registry = loadStudioStageRegistry();
 const line = async (call: "accept" | "send_back", work: StudioCallStartWork): Promise<StartLine | null> => {
  const ids = [...new Set([...work.stages, ...work.operations.map((item) => item.stageId)])];
  const labels = ids.map((id) => {
   const stage = registry.byId[id];
   if (stage === undefined) throw new Error(`unknown start stage ${id}`);
   return stage.label;
  });
  const groups = new Map<string, StudioCeilingItem[]>();
  for (const item of work.operations) {
   const key = `${item.stageId}\u0000${item.operationClass}`;
   const group = groups.get(key) ?? [];
   group.push(item);
   groups.set(key, group);
  }
  const ceilings = [...work.agentCeilings, ...await Promise.all([...groups.values()].map((items) => studioClassCeiling(rt, address, items)))];
  return studioStartLine({ call, labels, budgetMicros: budget.budgetMicros, spentMicros: budget.spentMicros, ceilings });
 };
 const [accept, sendBack] = await Promise.all([line("accept", plans.accept), line("send_back", plans.sendBack)]);
 return accept === null && sendBack === null ? null : { accept, sendBack };
}

const NO_WORK: StudioCallStartWork = { stages: [], operations: [], agentCeilings: [] };

/**
 * The studies a call starts, priced as admission prices them: one `board-study` per plan shot that may be sketched, or one
 * `poc-study`, each at most its class cap (`planStudioStudies` in intent-generation.ts makes exactly these jobs, and a shot
 * it skips because its study is current only lowers the cost). A study that cannot be made starts nothing to price.
 */
async function studyWork(rt: StudioRuntime, address: StudioAddress, stageId: StudioStudyStage): Promise<StudioCallStartWork> {
 const state = await loadStudioBindingState(rt.db, address, rt.release ?? null);
 const raw = state.artifacts.get("constraints");
 const constraints = raw?.content == null ? null : validateConstraints(raw.content);
 if (constraints !== null && !constraints.valid) throw new StateValueIntegrityError("the constraints do not match their document schema");
 if (stageId === "proof-of-concept") {
  if (constraints?.valid === true && constraints.value.prohibitions.some((item) => item.kind === "generated_imagery")) return NO_WORK;
  return { stages: ["proof-of-concept"], operations: [{ stageId: "proof-of-concept", operationClass: "poc-study", quantity: 1, attempts: 1 }], agentCeilings: [] };
 }
 if (!state.plan.ok) return NO_WORK;
 const plan = state.plan.plan;
 const shots = plan.shots.filter((shot) => !plan.prohibitions.some((item) => item.kind === "generated_imagery" && (item.scope === "production" || item.shotId === shot.id))).length;
 if (shots === 0) return NO_WORK;
 return { stages: ["storyboard"], operations: [{ stageId: "storyboard", operationClass: "board-study", quantity: shots, attempts: 1 }], agentCeilings: [] };
}

/** What accepting and sending back a stage would start, for the stage's decision call. */
export async function studioCallStartPlans(rt: StudioRuntime, address: StudioAddress, stageId: CreativeStation): Promise<StudioCallStartPlans> {
 const work = (call: "accept" | "send_back"): Promise<StudioCallStartWork> => {
  const study = studioStudyForCall({ stageId, call, callId: "preview" });
  return study === null ? Promise.resolve(NO_WORK) : studyWork(rt, address, study.stageId);
 };
 const [accept, sendBack] = await Promise.all([work("accept"), work("send_back")]);
 return { accept, sendBack };
}

/** The starts lines printed before a stage call: the call's work, through the cost ceiling admission enforces. */
export async function studioCallStarts(rt: StudioRuntime, address: StudioAddress, stageId: CreativeStation): Promise<StudioStageStarts | null> {
 const plans = await studioCallStartPlans(rt, address, stageId);
 if (plans.accept.operations.length === 0 && plans.sendBack.operations.length === 0 && plans.accept.agentCeilings.length === 0 && plans.sendBack.agentCeilings.length === 0) return null;
 const spend = await readStudioProductionSpend(rt.db, address);
 return studioStageStarts(rt, address, plans, { budgetMicros: spend.budgetMicros, spentMicros: spend.spentMicros });
}
