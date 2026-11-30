import type { ProviderOperation } from "../operation-state.ts";
import { StateConflict, type Json } from "../production-state.ts";
import { StudioAdmissionHeld } from "./admission.ts";
import { AGENT_WORK_ATTEMPT_LIMIT } from "./agent-answers.ts";
import { studioDigest } from "./contract.ts";
import { StudioModelCallRefused, type StudioModelCallRequest, type StudioModelCallResult } from "./model-call.ts";
import { StudioWorkStopped } from "./resume-hold.ts";

/** A validator's verdict on one answer: the checked value, or the fields that failed. */
export type HostedTextValidation<T> =
  | { readonly valid: true; readonly value: T }
  | { readonly valid: false; readonly failures: readonly { readonly field: string; readonly reason: string }[] };

/** The paid-attempt loop of one hosted text call. The caller owns admission, the send and every hold. */
export interface HostedTextCallInput<T> {
  readonly operationClass: "agent-authoring" | "model-review";
  readonly stationId: StudioModelCallRequest["stationId"];
  /** The logical step of each paid attempt. A retry always takes a new step. */
  readonly stepOf: (attempt: number) => string;
  readonly baseRequest: Omit<StudioModelCallRequest, "operationClass" | "stationId">;
  readonly attemptLimit?: number;
  readonly validate: (answer: Json) => HostedTextValidation<T> | Promise<HostedTextValidation<T>>;
  /** Renews the action lease before each paid attempt. A caller with no lease to renew passes a no-op. */
  readonly renewLease: () => Promise<void>;
  /** Throws when the work is no longer active. Runs before each paid attempt and after a model error. */
  readonly assertActive: () => Promise<void>;
  /** Records the operations of the action on the work, and returns them. */
  readonly recordOperations: () => Promise<readonly ProviderOperation[]>;
  readonly readOperation: (operationId: string) => Promise<ProviderOperation | null>;
  /** One paid attempt, admitted and settled by the caller under the given logical step. */
  readonly callModel: (request: StudioModelCallRequest, logicalStepId: string) => Promise<StudioModelCallResult>;
}

/**
 * answered: the answer passed validation. failed: the attempts ran out, with the last failure. refused: a model or
 * admission refusal the caller maps to a hold; an invalid answer is refused here only when its operation has not
 * settled. raised: any other error from the model call, with the operations recorded when it was raised.
 */
export type HostedTextCallOutcome<T> =
  | { readonly kind: "answered"; readonly answer: StudioModelCallResult; readonly answerDigest: string; readonly value: T; readonly operation: ProviderOperation; readonly paidAttempts: number }
  | { readonly kind: "failed"; readonly failure: string | null; readonly paidAttempts: number }
  | { readonly kind: "refused"; readonly error: StudioModelCallRefused | StudioAdmissionHeld }
  | { readonly kind: "raised"; readonly error: unknown; readonly operations: readonly ProviderOperation[] };

/** Whether the provider may have received the operation. */
export function submitted(operation: ProviderOperation): boolean {
  return operation.state !== "not_submitted" && operation.state !== "reserved"
    && !(operation.state === "dispatching" && operation.dispatchConsumed === false);
}

/**
 * One send, plus one retry after a schema failure whose operation has settled, up to the attempt limit. The retry
 * carries the exact failure as steering.
 */
export async function runHostedTextCall<T>(input: HostedTextCallInput<T>): Promise<HostedTextCallOutcome<T>> {
  const attemptLimit = input.attemptLimit ?? AGENT_WORK_ATTEMPT_LIMIT;
  const baseRequest: StudioModelCallRequest = { operationClass: input.operationClass, stationId: input.stationId, ...input.baseRequest };
  let steering: string | null = null;
  let paidAttempts = 0;
  while (paidAttempts < attemptLimit) {
    const attempt = paidAttempts + 1;
    await input.renewLease();
    const request: StudioModelCallRequest = steering === null ? baseRequest
      : { ...baseRequest, parts: [...baseRequest.parts, { kind: "text" as const, text: JSON.stringify({ validationFailure: steering }) }] };
    let answer: StudioModelCallResult | null = null;
    let answerDigest: string | null = null;
    let failure: string | null = null;
    await input.assertActive();
    try {
      answer = await input.callModel(request, input.stepOf(attempt));
      answerDigest = studioDigest(answer.answer);
    } catch (error) {
      if (error instanceof StudioWorkStopped) throw error;
      await input.assertActive();
      const observed = await input.recordOperations();
      if (error instanceof StudioModelCallRefused) {
        if (!observed.some((operation) => operation.id === error.operationId)) throw new StateConflict("the refused model operation is not in the action");
        if (error.code !== "invalid_answer") return { kind: "refused", error };
        const operation = await input.readOperation(error.operationId);
        if (!operation || operation.state !== "settled") return { kind: "refused", error };
        failure = error.failure?.kind === "parse" ? "The answer was not valid JSON."
          : error.failure?.kind === "schema" ? `Schema ${error.failure.schemaPath} failed ${error.failure.keyword}.` : error.message;
      } else if (error instanceof StudioAdmissionHeld) return { kind: "refused", error };
      else return { kind: "raised", error, operations: observed };
    }
    const members = await input.recordOperations();
    const paid = members.filter(submitted);
    const paidSteps = new Set(paid.map((operation) => operation.logicalStepId));
    if (paid.length !== attempt || paidSteps.size !== paid.length || !paidSteps.has(input.stepOf(attempt))) throw new StateConflict("agent paid attempt membership changed");
    paidAttempts = paid.length;
    if (answer !== null) {
      if (answerDigest === null) throw new StateConflict("the agent answer digest is missing");
      const sent = answer;
      const operation = members.find((item) => item.id === sent.operationId);
      if (!operation || operation.state !== "settled" || operation.logicalStepId !== input.stepOf(attempt)) throw new StateConflict("the agent result is not settled");
      const checked = await input.validate(sent.answer);
      if (checked.valid) return { kind: "answered", answer: sent, answerDigest, value: checked.value, operation, paidAttempts };
      failure = checked.failures.map((item) => `${item.field}: ${item.reason}`).join("; ");
    }
    if (paidAttempts === attemptLimit) return { kind: "failed", failure, paidAttempts };
    steering = failure ?? "The answer did not match the requested schema.";
  }
  throw new StateConflict("agent attempt limit is invalid");
}
