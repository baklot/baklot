import type { CreativeStation, StatusReasonCode } from "../../../../core/src/studio/common.ts";
import type { StudioRuntime } from "./contract.ts";
import { readAgentExecutor } from "./agent-executor.ts";
import { nowOf, type StudioAddress } from "./controller-core.ts";
import { studioClassCeiling, type StudioCeilingItem, type StudioCostCeiling } from "./spend.ts";
import { readStudioProductionSpend, STAGE_REASON_LINES, studioExactMoney, type StudioLineLink, type StudioStageStarts } from "./stage-view.ts";
import type { StudioAgentTaskLookup } from "./agent-availability.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { studioStudyForCall, studioStudyForRejection, type StudioStudyStage } from "./study-request.ts";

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
 // The amount admission enforces, to the microdollar: rounding it up would print a price above the limit that is set.
 const shown = studioExactMoney(Number(total < remaining ? total : remaining));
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
/** The id the preview gives the call the owner has not yet made. */
const PREVIEW_CALL_ID = "call_preview";

type Call = "accept" | "send_back";

/**
 * The study a call starts and the acceptance it would record. An owner's call goes through `studioStudyForCall`, and the
 * storyboard's rejection, which is a decision and not a stage call, through `studioStudyForRejection`: the same two
 * mappings the engine starts studies from.
 */
function studyOfCall(stageId: CreativeStation, call: Call): { readonly stage: StudioStudyStage; readonly accepts: "shot-plan" | "directions" | null } | null {
 const study = studioStudyForCall({ stageId, call, callId: PREVIEW_CALL_ID });
 if (study !== null) return { stage: study.stageId, accepts: call === "accept" && (study.callStageId === "shot-plan" || study.callStageId === "directions") ? study.callStageId : null };
 if (stageId === "storyboard" && call === "send_back") return { stage: studioStudyForRejection(PREVIEW_CALL_ID).stageId, accepts: null };
 return null;
}

function grouped(items: readonly StudioCeilingItem[]): StudioCeilingItem[] {
 const groups = new Map<string, StudioCeilingItem>();
 for (const item of items) {
  const key = `${item.stageId}\u0000${item.operationClass}`;
  const group = groups.get(key);
  groups.set(key, group === undefined ? item : { ...group, quantity: group.quantity + item.quantity });
 }
 return [...groups.values()];
}

/**
 * The studies a call starts, named by the study planner itself on the state the call would leave: a shot whose study is
 * current starts none, the notes a send back would send count, and a study that cannot be made starts nothing to price. The
 * planner is loaded on demand because the front-door import closure must not reach generation.
 */
async function studyItems(rt: StudioRuntime, address: StudioAddress, stageId: CreativeStation, call: Call, at: string): Promise<StudioCeilingItem[]> {
 const target = studyOfCall(stageId, call);
 if (target === null) return [];
 const [{ planStudioStudies }, { studioAssumedSend }] = await Promise.all([import("./intent-generation.ts"), import("./study-feedback.ts")]);
 const sends = call === "send_back" ? await studioAssumedSend(rt, address, target.stage, PREVIEW_CALL_ID, at) : [];
 // A send back with no note to send cannot be made, so it starts nothing.
 if (call === "send_back" && sends.length === 0) return [];
 const plan = await planStudioStudies(rt, address, target.stage, { assume: { callId: PREVIEW_CALL_ID, accepts: target.accepts, sends } });
 if (plan.kind !== "jobs") return [];
 return grouped(plan.jobs.map((job) => {
  if (job.input.stationId === null) throw new Error("a study job names no station");
  return { stageId: job.input.stationId, operationClass: job.input.operationClass, quantity: 1, attempts: 1 };
 }));
}

/**
 * The hosted agent work a call starts (a maker for each stage the call frees, a revision for a send back), found by the
 * agent engine's own proposals for the call as if recorded. Only work the studio itself runs spends: with a connected
 * assistant as the executor nothing here is priced.
 */
async function agentItems(rt: StudioRuntime, address: StudioAddress, stageId: CreativeStation, call: Call, at: string, taskFor: StudioAgentTaskLookup | undefined): Promise<StudioCeilingItem[]> {
 if ((await readAgentExecutor(rt.db, address.accountId)).choice !== "studio") return [];
 const [{ previewStudioCallAgentWork }, { loadStudioAgentTasks }] = await Promise.all([import("./agent-work.ts"), import("./agent-instructions.ts")]);
 const tasks = loadStudioAgentTasks();
 const effects = await previewStudioCallAgentWork(rt, address, { stageId, call, person: { kind: "person", accountId: address.accountId }, at }, taskFor ?? ((id) => tasks[id]));
 const items: StudioCeilingItem[] = [];
 // An effect has an operation class only when the studio itself runs it: the assistant's work carries none.
 for (const { operationClass, stationId } of effects) {
  if (operationClass !== null && stationId !== null) items.push({ stageId: stationId, operationClass, quantity: 1, attempts: 1 });
 }
 return grouped(items);
}

async function workOf(rt: StudioRuntime, address: StudioAddress, stageId: CreativeStation, call: Call, taskFor: StudioAgentTaskLookup | undefined): Promise<StudioCallStartWork> {
 const at = new Date(nowOf(rt)).toISOString();
 const [studies, agents] = await Promise.all([studyItems(rt, address, stageId, call, at), agentItems(rt, address, stageId, call, at, taskFor)]);
 const operations = grouped([...studies, ...agents]);
 return operations.length === 0 ? NO_WORK : { stages: [], operations, agentCeilings: [] };
}

/** What accepting and sending back a stage would start, for the stage's decision call. The agent tasks default to the shipped ones the engine runs. */
export async function studioCallStartPlans(rt: StudioRuntime, address: StudioAddress, stageId: CreativeStation, taskFor?: StudioAgentTaskLookup): Promise<StudioCallStartPlans> {
 const [accept, sendBack] = await Promise.all([workOf(rt, address, stageId, "accept", taskFor), workOf(rt, address, stageId, "send_back", taskFor)]);
 return { accept, sendBack };
}

/** The starts lines printed before a stage call: the call's work, through the cost ceiling admission enforces. */
export async function studioCallStarts(rt: StudioRuntime, address: StudioAddress, stageId: CreativeStation, taskFor?: StudioAgentTaskLookup): Promise<StudioStageStarts | null> {
 const plans = await studioCallStartPlans(rt, address, stageId, taskFor);
 if (plans.accept.operations.length === 0 && plans.sendBack.operations.length === 0 && plans.accept.agentCeilings.length === 0 && plans.sendBack.agentCeilings.length === 0) return null;
 const spend = await readStudioProductionSpend(rt.db, address);
 return studioStageStarts(rt, address, plans, { budgetMicros: spend.budgetMicros, spentMicros: spend.spentMicros });
}
