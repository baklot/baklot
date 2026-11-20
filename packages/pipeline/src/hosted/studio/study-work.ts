import { z } from "zod";
import { hostedActionPath, hostedProductionPath, type Action } from "../production-state.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { deriveStudioBoard } from "./board.ts";
import type { StudioAct } from "./after-act.ts";
import { studioSubjectKey, type StudioRuntime } from "./contract.ts";
import { loadStudioBindingState } from "./controller.ts";
import { outstandingStudioActions, type StudioAddress } from "./controller-core.ts";
import { studioDecisionBinding } from "./graph.ts";
import { makeStudioStudies, type StudioStudyStage } from "./intent-generation.ts";
import { HUMAN_CURRENCY_KEYS, loadStudioReviewState } from "./review.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { readStageBinding, readStageCalls, stageCallState } from "./stage-calls.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { markStudioOpenWork } from "./work-index.ts";

const studyRequestSchema = z.object({
  format: z.literal("studio-study-request-v1"),
  stageId: z.enum(["storyboard", "proof-of-concept"]),
  trigger: z.string().min(1).max(500),
  state: z.enum(["active", "complete", "held"]),
  lastActionId: z.string().min(1).max(500).optional(),
}).strict();
type StudyRequest = z.infer<typeof studyRequestSchema>;

function requestPath(address: StudioAddress, stageId: StudioStudyStage): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/studyRequests/${stageId}`;
}

async function readRequest(rt: StudioRuntime, address: StudioAddress, stageId: StudioStudyStage): Promise<StudyRequest | null> {
  const value = await rt.db.get<unknown>(requestPath(address, stageId));
  return value === null ? null : studyRequestSchema.parse(value);
}

/** Show a delivery-policy hold only when the durable job actually reports that reason. */
export async function readStudioStudyRouteHold(rt: StudioRuntime, address: StudioAddress, stageId: StudioStudyStage): Promise<boolean> {
  const request = await readRequest(rt, address, stageId);
  if (request?.state !== "held" || request.lastActionId === undefined) return false;
  const action = await rt.db.get<Action>(hostedActionPath(address.accountId, request.lastActionId));
  const result = action?.result;
  return action?.productionId === address.productionId && action.kind === "studio.media"
    && result !== null && typeof result === "object" && !Array.isArray(result)
    && result.outcome === "held" && result.reason === "route_unavailable"
    && typeof result.detail === "string" && result.detail.includes("result route is not yet verified");
}

/** Only an actual current person call or rejection can initiate a priced study batch. */
async function triggerOf(rt: StudioRuntime, address: StudioAddress, act: StudioAct): Promise<{ stageId: StudioStudyStage; trigger: string } | null> {
  if (act.kind === "stage_call" && (act.stageId === "shot-plan" || act.stageId === "directions" || act.stageId === "proof-of-concept")) {
    const stage = loadStudioStageRegistry().byId[act.stageId];
    const binding = (await readStageBinding(rt.db, address, stage, rt.release ?? STUDIO_GATE_RELEASE)).binding;
    const call = stageCallState(await readStageCalls(rt.db, address, act.stageId), binding.digest);
    if (call?.id !== act.callId) return null;
    if (act.stageId === "shot-plan" && call.call === "accept") return { stageId: "storyboard", trigger: `call:${call.id}` };
    if (act.stageId === "directions" && call.call === "accept") return { stageId: "proof-of-concept", trigger: `call:${call.id}` };
    if (act.stageId === "proof-of-concept" && call.call === "send_back") return { stageId: "proof-of-concept", trigger: `call:${call.id}` };
  }
  if (act.kind === "decision" && act.stageId === "storyboard") {
    const [review, state] = await Promise.all([loadStudioReviewState(rt.db, address), loadStudioBindingState(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE)]);
    const decision = review.versions.flatMap((entry) => entry.decisions).find((item) => act.decisionIds.includes(item.id) && item.stage === "board" && item.decision === "reject" && item.actor.kind === "person" && review.head?.current[studioSubjectKey(item.stage, item.subject)] === item.version);
    if (decision !== undefined) {
      const live = studioDecisionBinding(state, decision.stage, decision.subject);
      if (live.ok && HUMAN_CURRENCY_KEYS.every((key) => decision.digests[key] === live.binding[key])) return { stageId: "storyboard", trigger: `decision:${decision.id}` };
    }
  }
  return null;
}

async function setRequest(rt: StudioRuntime, address: StudioAddress, input: { stageId: StudioStudyStage; trigger: string }): Promise<void> {
  await rt.db.transaction(async (tx) => {
    const path = requestPath(address, input.stageId);
    const raw = await tx.get<unknown>(path);
    const current = raw === null ? null : studyRequestSchema.parse(raw);
    if (current?.trigger === input.trigger) return;
    const next: StudyRequest = { format: "studio-study-request-v1", ...input, state: "active" };
    await markStudioOpenWork(tx, address, (rt.clock ?? Date.now)());
    if (current === null) tx.create(path, next); else tx.set(path, next);
  });
}

async function finishRequest(rt: StudioRuntime, address: StudioAddress, request: StudyRequest, state: "complete" | "held", lastActionId?: string): Promise<void> {
  await rt.db.transaction(async (tx) => {
    const path = requestPath(address, request.stageId);
    const raw = await tx.get<unknown>(path);
    const current = raw === null ? null : studyRequestSchema.parse(raw);
    if (current?.trigger === request.trigger && current.state === "active") tx.set(path, { ...current, state, ...(lastActionId === undefined ? {} : { lastActionId }) } satisfies StudyRequest);
  });
}

export interface StudioStudyAdvance {
  readonly boardChanged: boolean;
  readonly startedBy: { readonly stageId: "shot-plan" | "directions"; readonly callId: string } | null;
}

/** Resume requested work after each relevant act and after any previously outstanding action finishes. */
export async function advanceStudioStudyWork(rt: StudioRuntime, address: StudioAddress, act: StudioAct): Promise<StudioStudyAdvance> {
  if (rt.media === undefined) return { boardChanged: false, startedBy: null };
  const trigger = await triggerOf(rt, address, act);
  if (trigger !== null) await setRequest(rt, address, trigger);
  const before = await readStudioArtifact(rt.db, { ...address, artifactId: "board" });
  if (act.kind === "version" && (act.stageId === "constraints" || act.stageId === "shot-plan") && before !== null && (await outstandingStudioActions(rt.db, address)).length === 0) {
    await deriveStudioBoard(rt, address);
  }
  let startedBy: StudioStudyAdvance["startedBy"] = null;
  for (const stageId of ["storyboard", "proof-of-concept"] as const) {
    const request = await readRequest(rt, address, stageId);
    if (request?.state !== "active") continue;
    const result = await makeStudioStudies(rt, address, { stageId });
    if (result.kind === "waiting") continue;
    startedBy = result.startedBy;
    if (result.kind === "complete") await finishRequest(rt, address, request, "complete");
    else {
      const action = await rt.db.get<Action>(hostedActionPath(address.accountId, result.actionId));
      if (action !== null && (action.status === "failed" || action.status === "succeeded") && action.result !== null && typeof action.result === "object" && !Array.isArray(action.result) && action.result.outcome !== "result") {
        await finishRequest(rt, address, request, "held", result.actionId);
      }
    }
  }
  const after = await readStudioArtifact(rt.db, { ...address, artifactId: "board" });
  return { boardChanged: after?.pointer.revision !== before?.pointer.revision, startedBy };
}
