import { z } from "zod";
import { hostedActionPath, hostedProductionPath, StateConflict, type Action, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget } from "../state-values.ts";
import { STUDIO_MEDIA_ACTION_KIND } from "./kind.ts";

/**
 * Study request records and the owner-act writes that create them. Records only: this module must never import the
 * study engine, intent generation, media jobs or generation, because the front-door import closure reaches it.
 */

export const STUDIO_STUDY_REQUEST_FORMAT = "studio-study-request-v1";
export type StudioStudyStage = "storyboard" | "proof-of-concept";
type StudioAddress = { readonly accountId: string; readonly productionId: string };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const studioStudyRequestSchema = z.object({
  format: z.literal(STUDIO_STUDY_REQUEST_FORMAT),
  stageId: z.enum(["storyboard", "proof-of-concept"]),
  trigger: z.string().min(1).max(500).regex(/^(call|decision):\S+$/),
  state: z.enum(["active", "complete", "held"]),
  lastActionId: z.string().min(1).max(500).optional(),
  /** The epoch in which the owner act that created the request ran; null when the production was never held. */
  authorizedEpoch: z.string().regex(uuid).nullable(),
  /** Present only on a request released by a Resume, and then equal to authorizedEpoch. */
  releaseHoldId: z.string().regex(uuid).optional(),
  /** The stage whose accepted call started this request. A finished batch's reads replay that call. */
  callStageId: z.enum(["shot-plan", "directions", "proof-of-concept"]).optional(),
  /** A priced Make again names the exact unsent jobs the sweep may resume under this epoch. */
  priceWake: z.object({
    epoch: z.string().regex(uuid).nullable(),
    budgetId: z.string().min(1).max(500),
    jobs: z.array(z.object({ logicalStepId: z.string().min(1).max(500), inputDigest: z.string().min(1).max(100), workDigest: z.string().min(1).max(100).optional() }).strict()).min(1),
  }).strict().optional(),
  /** The confirmed jobs moved before enqueue, so the owner must price the remaining request again. */
  priceNeeded: z.literal(true).optional(),
}).strict().refine((value) => value.releaseHoldId === undefined || value.releaseHoldId === value.authorizedEpoch, { message: "release must match the authorizing epoch" });
export type StudioStudyRequest = z.infer<typeof studioStudyRequestSchema>;

export function studioStudyRequestPath(address: StudioAddress, stageId: StudioStudyStage): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/studyRequests/${stageId}`;
}

export async function readStudioStudyRequest(reader: Pick<StateTransaction, "get">, address: StudioAddress, stageId: StudioStudyStage): Promise<StudioStudyRequest | null> {
  const value = await reader.get<unknown>(studioStudyRequestPath(address, stageId));
  if (value === null) return null;
  const checked = studioStudyRequestSchema.safeParse(value);
  if (!checked.success || checked.data.stageId !== stageId) throw new StateConflict("invalid study request");
  return checked.data;
}

/** Both stages' requests, in a fixed order, for the sweep and for the Resume preview. */
export async function readStudioStudyRequests(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<readonly StudioStudyRequest[]> {
  const requests: StudioStudyRequest[] = [];
  for (const stageId of ["storyboard", "proof-of-concept"] as const) {
    const request = await readStudioStudyRequest(reader, address, stageId);
    if (request !== null) requests.push(request);
  }
  return requests;
}

/** A route hold shows only when the durable job itself reports the reason. */
export async function readStudioStudyRouteHold(reader: Pick<StateTransaction, "get">, address: StudioAddress, stageId: StudioStudyStage): Promise<boolean> {
  const request = await readStudioStudyRequest(reader, address, stageId);
  if (request?.state !== "held" || request.lastActionId === undefined) return false;
  const action = await reader.get<Action>(hostedActionPath(address.accountId, request.lastActionId));
  const result = action?.result;
  return action?.productionId === address.productionId && action.kind === STUDIO_MEDIA_ACTION_KIND
    && result !== null && typeof result === "object" && !Array.isArray(result)
    && result.outcome === "held" && result.reason === "route_unavailable"
    && typeof result.detail === "string" && result.detail.includes("result route is not yet verified");
}

/** The study an owner's stage call starts. Pure: the caller has already validated the call. */
export function studioStudyForCall(input: { readonly stageId: string; readonly call: "accept" | "send_back"; readonly callId: string }): { readonly stageId: StudioStudyStage; readonly trigger: string; readonly callStageId: "shot-plan" | "directions" | "proof-of-concept" } | null {
  const trigger = `call:${input.callId}`;
  if (input.stageId === "shot-plan" && input.call === "accept") return { stageId: "storyboard", trigger, callStageId: "shot-plan" };
  if (input.stageId === "directions" && input.call === "accept") return { stageId: "proof-of-concept", trigger, callStageId: "directions" };
  if (input.stageId === "proof-of-concept" && input.call === "send_back") return { stageId: "proof-of-concept", trigger, callStageId: "proof-of-concept" };
  return null;
}

/** The storyboard study an owner's rejection starts. The caller has proved that the rejected binding is still live. */
export function studioStudyForRejection(decisionId: string): { readonly stageId: "storyboard"; readonly trigger: string } {
  return { stageId: "storyboard", trigger: `decision:${decisionId}` };
}

export interface PreparedStudioStudyRequest {
  /** Documents this commit writes; empty when the same trigger is already recorded. */
  readonly documents: readonly unknown[];
  write(tx: StateTransaction): void;
}

/**
 * Prepared inside an owner act's transaction, after its work-fence check, and written in that same commit. It is stamped
 * as direct for the act's epoch, so it may start without a release, unless the caller names the release (an approver's
 * rejection in a held production). The act's journal entry already marks discovery.
 */
export async function prepareStudioStudyRequest(reader: Pick<StateTransaction, "get">, address: StudioAddress, input: { readonly stageId: StudioStudyStage; readonly trigger: string; readonly authorizedEpoch: string | null; readonly releaseHoldId?: string; readonly callStageId?: "shot-plan" | "directions" | "proof-of-concept" }): Promise<PreparedStudioStudyRequest> {
  const before = await readStudioStudyRequest(reader, address, input.stageId);
  if (before?.trigger === input.trigger) return { documents: [], write() { } };
  const next: StudioStudyRequest = { format: STUDIO_STUDY_REQUEST_FORMAT, stageId: input.stageId, trigger: input.trigger, state: "active", authorizedEpoch: input.authorizedEpoch, ...(input.releaseHoldId === undefined ? {} : { releaseHoldId: input.releaseHoldId }), ...(input.callStageId === undefined ? {} : { callStageId: input.callStageId }) };
  assertStateMutationBudget([next]);
  return {
    documents: [next],
    write(tx) {
      const path = studioStudyRequestPath(address, input.stageId);
      if (before === null) tx.create(path, next); else tx.set(path, next);
    },
  };
}

/** Move a request to its next state. Only the same trigger and stamp may change, and the stamp never changes. */
/** Reads only, so a guard inside another transaction can prove the request is still the one it was planned from. */
export async function assertStudioStudyRequestCurrent(reader: Pick<StateTransaction, "get">, address: StudioAddress, request: StudioStudyRequest): Promise<StudioStudyRequest> {
  const current = await readStudioStudyRequest(reader, address, request.stageId);
  if (current === null || current.trigger !== request.trigger || current.state !== request.state || current.authorizedEpoch !== request.authorizedEpoch || current.releaseHoldId !== request.releaseHoldId
    || current.lastActionId !== request.lastActionId || current.callStageId !== request.callStageId || current.priceNeeded !== request.priceNeeded || JSON.stringify(current.priceWake) !== JSON.stringify(request.priceWake)) {
    throw new StateConflict("study request changed");
  }
  return current;
}
export async function setStudioStudyRequestState(tx: StateTransaction, address: StudioAddress, request: StudioStudyRequest, next: { readonly state: StudioStudyRequest["state"]; readonly lastActionId?: string }): Promise<void> {
  const current = await assertStudioStudyRequestCurrent(tx, address, request);
  const value: StudioStudyRequest = { ...current, state: next.state, ...(next.lastActionId === undefined ? {} : { lastActionId: next.lastActionId }) };
  assertStateMutationBudget([value]);
  tx.set(studioStudyRequestPath(address, request.stageId), value);
}
