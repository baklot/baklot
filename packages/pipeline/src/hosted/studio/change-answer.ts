import { hostedProductionPath, type Json, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, canonicalStateJson, StateValueIntegrityError } from "../state-values.ts";
import { studioDigest } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";

export type StudioAnswerInterpreter = {
 readonly kind: "hosted"; readonly provider: string; readonly model: string;
 readonly parametersDigest: string; readonly promptDigest: string;
};
export type StudioParsedAnswer = { readonly ok: true; readonly proposal: Record<string, unknown> } | { readonly ok: false; readonly detail: string };
export interface StudioChangeAnswer {
 readonly format: "studio-change-answer-v1";
 readonly requestId: string;
 readonly operationId: string;
 readonly nonce: string;
 readonly resultDigest: string | null;
 readonly context: { readonly items: readonly { readonly kind: string; readonly id: string; readonly digest: string }[]; readonly digest: string };
 readonly interpreter: StudioAnswerInterpreter;
 readonly answer: StudioParsedAnswer;
}

export function studioChangeAnswerPath(address: StudioAddress, operationId: string): string {
 return `${hostedProductionPath(address.accountId, address.productionId)}/changeAnswers/${Buffer.from(operationId).toString("base64url")}`;
}

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= 500;
const digest = (value: unknown): value is string => typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);

/** Malformed stored answers are never converted into an unsupported proposal. */
export async function readStudioChangeAnswer(reader: Pick<StateTransaction, "get">, address: StudioAddress, operationId: string): Promise<StudioChangeAnswer | null> {
 const value = await reader.get<unknown>(studioChangeAnswerPath(address, operationId));
 if (value === null) return null;
 if (!object(value) || Object.keys(value).some((key) => !["format", "requestId", "operationId", "nonce", "resultDigest", "context", "interpreter", "answer"].includes(key))
  || value.format !== "studio-change-answer-v1" || value.operationId !== operationId || !text(value.requestId)
  || !text(value.nonce) || (value.resultDigest !== null && !digest(value.resultDigest)) || !object(value.context)
  || Object.keys(value.context).some((key) => key !== "items" && key !== "digest") || !Array.isArray(value.context.items) || !digest(value.context.digest)
  || !value.context.items.every((item: unknown) => object(item) && text(item.kind) && text(item.id) && digest(item.digest)
   && Object.keys(item).every((key) => key === "kind" || key === "id" || key === "digest"))
  || studioDigest(value.context.items) !== value.context.digest || !object(value.interpreter)
  || value.interpreter.kind !== "hosted" || Object.keys(value.interpreter).some((key) => !["kind", "provider", "model", "parametersDigest", "promptDigest"].includes(key))
  || !text(value.interpreter.provider) || !text(value.interpreter.model)
  || !digest(value.interpreter.parametersDigest) || !digest(value.interpreter.promptDigest) || !object(value.answer)
  || (value.answer.ok !== true && value.answer.ok !== false)
  || (value.answer.ok === true && (!object(value.answer.proposal) || value.resultDigest === null || Object.keys(value.answer).some((key) => key !== "ok" && key !== "proposal")))
  || (value.answer.ok === false && (typeof value.answer.detail !== "string" || value.answer.detail.length === 0 || Object.keys(value.answer).some((key) => key !== "ok" && key !== "detail")))) {
  throw new StateValueIntegrityError("invalid saved change answer");
 }
 canonicalStateJson(value);
 return value as unknown as StudioChangeAnswer;
}

/** The caller must first fence the operation nonce and the current send claim in this transaction. */
export async function recordStudioChangeAnswer(tx: StateTransaction, address: StudioAddress, answer: StudioChangeAnswer): Promise<void> {
 const path = studioChangeAnswerPath(address, answer.operationId);
 const existing = await readStudioChangeAnswer(tx, address, answer.operationId);
 if (existing !== null) {
  if (canonicalStateJson(existing) !== canonicalStateJson(answer)) throw new StateValueIntegrityError("conflicting saved change answer");
  return;
 }
 assertStateMutationBudget([answer]);
 tx.create(path, answer as unknown as Json);
}

export function studioUnsupportedProposal(interpreter: StudioAnswerInterpreter, detail: string): Record<string, unknown> {
 return { status: "refused", operations: [], expectedEffects: [], refusal: { code: "unsupported", detail }, confidence: "low", interpreter };
}

/** Both the original writer and recovery construct the same fallback from the saved parsed answer. */
export function studioChangeAnswerProposal(answer: Pick<StudioChangeAnswer, "interpreter" | "answer">): Record<string, unknown> {
 return answer.answer.ok ? answer.answer.proposal : studioUnsupportedProposal(answer.interpreter, answer.answer.detail);
}
