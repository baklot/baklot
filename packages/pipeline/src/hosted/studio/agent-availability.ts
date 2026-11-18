import { STUDIO_AGENT_ROLES } from "../../../../core/src/studio/agent-roles.ts";
import { studioAgentTaskSchema, type StudioAgentTask } from "../../../../core/src/studio/agent-task.ts";
import type { CreativeStation, StatusReasonCode } from "../../../../core/src/studio/common.ts";
import type { OperationClass } from "../../../../core/src/operation-classes.ts";
import { lookupTextModelFacts } from "../../../../providers/src/text-model-facts.ts";
import { loadProviderCatalog } from "../provider-catalog.ts";
import { hostedProductionPath, type Production } from "../production-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import type { StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { readAgentExecutor } from "./agent-executor.ts";
import { agentWorkOpenHasRoom, readAgentWorkIndex, readAgentWorkOpen, readStageAgentState } from "./agent-records.ts";
import { studioClassReadiness } from "./class-readiness.ts";
import { quoteRefusal, type InterpretationMediaKind } from "./interpretation-pricing.ts";
import { readStudioPolicy } from "./production.ts";
import { STAGE_REASON_LINES, type StudioLineLink } from "./stage-view.ts";

/** C2 supplies validated, shipped task data through this lookup. */
export type StudioAgentTaskLookup = (stageId: CreativeStation) => StudioAgentTask | null;
export type StudioAgentReadiness = { readonly state: "ready" } | {
  readonly state: "held";
  readonly reason: StatusReasonCode;
  readonly cause?: "cap_unset" | "key_missing" | "model_unavailable";
};
/** The providers lane supplies this read-only assessment, without selecting or sending a model request here. */
export type StudioAgentReadinessPort = (rt: StudioRuntime, address: StudioAddress, input: {
  readonly stageId: CreativeStation;
  readonly operationClass: OperationClass;
  readonly medium: "text" | "image" | "video" | "audio";
  readonly maxOutputTokens: number;
}) => Promise<StudioAgentReadiness>;
export interface StudioAgentAvailability {
  readonly state: "ready" | "needs_executor" | "not_built" | "held";
  readonly line: string;
  readonly links: readonly StudioLineLink[];
  readonly reason: StatusReasonCode | null;
  readonly capacity?: { readonly openWork: number };
}

/** Check sourced models and saved keys without sending, reserving or inventing a quote. */
export const studioAgentReadiness: StudioAgentReadinessPort = async (rt, address, input) => {
  const catalog = loadProviderCatalog();
  const policy = await readStudioPolicy(rt.db, address);
  const now = (rt.clock ?? Date.now)();
  const available = await studioClassReadiness(rt.db, address.accountId, input.operationClass, {
    commercial: policy.nonCommercial !== true, pin: null, draft: "any", catalog, now,
  });
  if (available.kind === "no_cap") return { state: "held", reason: "spend_refused", cause: "cap_unset" };
  if (available.kind === "needs_key") return { state: "held", reason: "credential_unavailable", cause: "key_missing" };
  if (available.kind !== "ready") return { state: "held", reason: "route_unavailable", cause: "model_unavailable" };
  const capability = input.medium === "image" ? "readsImages" : input.medium === "video" ? "readsVideo" : input.medium === "audio" ? "readsAudio" : null;
  const modalities: InterpretationMediaKind[] = input.medium === "video" ? ["video", "image", "audio"] : input.medium === "text" ? [] : [input.medium];
  const eligible = available.candidates.some(({ provider, model }) => {
    if (provider !== "openai" && provider !== "gemini") return false;
    const entry = catalog.entry(provider, model);
    const fact = capability === null ? null : entry?.capabilities[capability];
    if (capability !== null && (fact === undefined || fact === null || !("value" in fact) || fact.value !== true)) return false;
    const facts = lookupTextModelFacts(provider, model);
    return facts.ok && quoteRefusal(facts.facts, new Date(now).toISOString().slice(0, 10), { outputCap: input.maxOutputTokens, modalities }) === null;
  });
  return eligible ? { state: "ready" } : { state: "held", reason: "route_unavailable", cause: "model_unavailable" };
};

export async function agentWorkAvailability(rt: StudioRuntime, address: StudioAddress, stageId: CreativeStation, kind: "make" | "revise" | "read", options: {
  readonly taskFor: StudioAgentTaskLookup;
  readonly readiness: StudioAgentReadinessPort;
  readonly role?: StudioAgentTask["reads"][number]["role"];
}): Promise<StudioAgentAvailability> {
  const rawTask = options.taskFor(stageId);
  if (rawTask === null) return { state: "not_built", line: "The studio cannot make this stage yet.", links: [], reason: null };
  const parsed = studioAgentTaskSchema.safeParse(rawTask);
  if (!parsed.success || parsed.data.stage !== stageId) throw new StateValueIntegrityError("invalid stage agent task");
  const task = parsed.data;
  const selected = kind === "read" ? task.reads.find((item) => item.enabled && (options.role === undefined || item.role === options.role)) : task[kind];
  if (!selected?.enabled) return { state: "not_built", line: "The studio cannot make this stage yet.", links: [], reason: null };
  const role = STUDIO_AGENT_ROLES[selected.role].label.toLowerCase();
  const [choice, state] = await Promise.all([readAgentExecutor(rt.db, address.accountId), readStageAgentState(rt.db, address, stageId)]);
  const held = state.work.find((work) => work.kind === kind && work.role === selected.role && (work.state === "held" || work.state === "unusable"));
  if (held !== undefined) {
    const reason = held.state === "unusable" ? "work_unusable" : held.hold!.reason;
    return { state: "held", line: STAGE_REASON_LINES[reason], links: [], reason };
  }
  if (!state.work.some((work) => work.kind === kind && work.role === selected.role && (work.state === "queued" || work.state === "running"))) {
    const open = await readAgentWorkOpen(rt.db, address.accountId);
    if (!agentWorkOpenHasRoom(open, { productionId: address.productionId, workId: `work_${"0".repeat(64)}` })) {
      const ids = [...new Set(open.items.map((item) => item.productionId))];
      const productions = await Promise.all(ids.map((id) => rt.db.get<Production>(hostedProductionPath(address.accountId, id))));
      if (productions.every((production) => production !== null && production.status !== "completed" && production.status !== "cancelled")) {
        return { state: "held", line: `This account has ${open.items.length.toLocaleString("en-US")} pieces of work open, the most it can hold. New work starts when some of it finishes.`, links: [], reason: null, capacity: { openWork: open.items.length } };
      }
    }
  }
  if (choice.choice === "assistant") {
    const index = await rt.db.get<{ readonly format: string; readonly grantIds: readonly string[] }>(`studioAccountAgentGrants/${address.accountId}`);
    if (index !== null && (index.format !== "studio-agent-grant-index-v1" || !Array.isArray(index.grantIds) || index.grantIds.some((id) => typeof id !== "string" || !/^[A-Za-z0-9_-]+$/.test(id)))) throw new StateValueIntegrityError("invalid agent grant index");
    const grants = await Promise.all((index?.grantIds ?? []).map((id) => rt.db.get<{ readonly format: string; readonly grantId: string; readonly accountId: string; readonly clientName: string; readonly scope: string; readonly revokedAt: number | null }>(`studioAgentGrants/${id}`)));
    const connected = grants.find((grant) => grant !== null && grant.format === "studio-agent-grant-v1" && grant.accountId === address.accountId && grant.revokedAt === null && grant.scope === "studio:work");
    if (connected == null) {
      if (kind === "read") return { state: "needs_executor", line: "Connect an assistant to read it.", links: [{ text: "Connect an assistant", path: "/account/agents" }], reason: "route_unavailable" };
      return { state: "needs_executor", line: `This stage is made by the ${role}. Connect an assistant, or choose the studio, to have it made.`, links: [{ text: "Connect an assistant", path: "/account/agents" }], reason: "route_unavailable" };
    }
    return { state: "ready", line: `Waiting for ${connected.clientName} to ${kind === "read" ? "read" : "make"} it.`, links: [], reason: null };
  }
  const index = await readAgentWorkIndex(rt.db, address);
  const now = (rt.clock ?? Date.now)();
  const runnerActive = index.runner !== null && index.runner.expiresAtMs > now + rt.maxClockSkewMs;
  if (state.work.some((work) => work.kind === kind && work.role === selected.role && work.state === "queued") &&
    !runnerActive && (rt.workDispatcher === undefined || index.launch?.state === "failed")) {
    return {
      state: "held", line: rt.workDispatcher === undefined
        ? "The studio cannot start this work yet. It remains queued."
        : "This stage could not start. Make again starts it.", links: [], reason: "route_unavailable"
    };
  }
  const medium = kind === "read" && "medium" in selected ? selected.medium : "text";
  const readiness = await options.readiness(rt, address, { stageId, operationClass: kind === "read" ? "model-review" : "agent-authoring", medium, maxOutputTokens: selected.maxOutputTokens });
  if (readiness.state === "ready") return { state: "ready", line: "", links: [], reason: null };
  if (readiness.cause === "cap_unset") {
    const line = kind === "read" ? "Set the reading cap on Spending limits to have it read." : `This stage is made by the ${role}. Set the making cap on Spending limits to have it made.`;
    return { state: "needs_executor", line, links: [{ text: "Spending limits", path: "/account/limits" }], reason: readiness.reason };
  }
  if (readiness.cause === "key_missing") {
    return { state: "needs_executor", line: `This stage is made by the ${role}. Save a model key, or choose your connected assistant, to have it made.`, links: [{ text: "model key", path: "/account/providers" }, { text: "connected assistant", path: "/account/agents" }], reason: readiness.reason };
  }
  if (kind === "read" && readiness.cause === "model_unavailable" && medium !== "text") {
    const action = medium === "image" ? "look at pictures" : medium === "video" ? "watch video" : "listen to sound";
    return { state: "needs_executor", line: `No model your saved keys reach can ${action}.`, links: [], reason: readiness.reason };
  }
  return { state: "needs_executor", line: STAGE_REASON_LINES[readiness.reason], links: [], reason: readiness.reason };
}
