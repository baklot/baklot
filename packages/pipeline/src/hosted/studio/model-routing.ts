import { selectProvider, type CandidateResult, type UnitRequirements } from "../../../../core/src/provider-selection.ts";
import { StateConflict, type StateDatabase } from "../production-state.ts";
import { selectionDraftOver, sharedAddressDraftOver, storedRoutingOf, StudioAdmissionHeld, type StudioAdmissionFacts, type StudioSelectionPlan } from "./admission.ts";
import { StudioChecksBudgetHeld } from "./checks-budget.ts";
import type { StudioAddress } from "./controller-core.ts";
import { quoteRefusal, type InterpretationMediaKind } from "./interpretation-pricing.ts";
import { STUDIO_CHECKS_PRODUCTION_ID, STUDIO_LIBRARY_PRODUCTION_ID } from "./library.ts";
import type { StudioModelCallRequest, StudioModelPort } from "./model-call.ts";

/** The same read-only routing decision is used by a model call and its prospective price. */
export async function selectStudioModelCandidates(input: {
 readonly db: StateDatabase;
 readonly address: StudioAddress;
 readonly request: StudioModelCallRequest;
 readonly facts: StudioAdmissionFacts;
 readonly port: Pick<StudioModelPort, "factsOf">;
 readonly commercial: boolean;
}): Promise<{
 readonly plan: Extract<StudioSelectionPlan, { readonly status: "ready" }>;
 readonly eligible: readonly CandidateResult[];
 readonly modalities: readonly InterpretationMediaKind[];
}> {
 const { db, address, request, facts, port } = input;
 const media = request.parts.filter((part) => part.kind !== "text");
 const modalities: InterpretationMediaKind[] = [...new Set(media.flatMap((part) =>
  part.kind === "video" ? ["video", "image", "audio"] as InterpretationMediaKind[] : [part.kind as InterpretationMediaKind]))];
 const required = [...new Set(media.map((part) => part.kind === "image" ? "readsImages" as const : part.kind === "video" ? "readsVideo" as const : "readsAudio" as const))];
 const requirements: UnitRequirements = { generatorProhibited: false, capabilities: required, limits: {}, commercialUse: input.commercial };
 let plan: StudioSelectionPlan;
 if (address.productionId === STUDIO_LIBRARY_PRODUCTION_ID || address.productionId === STUDIO_CHECKS_PRODUCTION_ID) {
  if (address.productionId === STUDIO_CHECKS_PRODUCTION_ID) {
   if (!facts.productionBudgetSet) throw new StudioChecksBudgetHeld("checks_budget_unset");
   if (facts.budgets.production.breached || facts.budgets.production.availableMicroUsd <= 0) throw new StudioChecksBudgetHeld("checks_budget_spent");
  }
  if (facts.cap.kind === "unset") throw new StudioAdmissionHeld("spend_refused", `no operation cap is set for ${request.operationClass}`);
  plan = sharedAddressDraftOver({ accountId: address.accountId, operationClass: request.operationClass, facts, requirements, pin: request.pin, maxOperationMicroUsd: facts.cap.maxOperationMicroUsd });
 } else {
  const routing = await storedRoutingOf(db, address, `routing/class/${request.operationClass}`);
  plan = selectionDraftOver({ accountId: address.accountId, operationClass: request.operationClass, facts, requirements, routing: () => ({ classRecord: routing, shotRecord: null }) });
  if (plan.status === "ready" && request.pin !== null) plan = { ...plan, draft: { ...plan.draft, input: { ...plan.draft.input, rule: { ...plan.draft.input.rule, mode: "pinned", pin: request.pin, fallback: false } } } };
 }
 if (plan.status === "held") throw new StudioAdmissionHeld(plan.reason, plan.detail);
 const pin = plan.draft.input.rule.mode === "pinned" ? plan.draft.input.rule.pin : undefined;
 if (pin !== undefined && !("identity" in pin) && !plan.draft.input.rule.permitted.some((candidate) => candidate.provider === pin.provider && candidate.model === pin.model)) {
  throw new StudioAdmissionHeld("route_unavailable", `the pinned model ${pin.provider}/${pin.model} is not permitted`);
 }
 if (pin !== undefined && !("identity" in pin)) {
  plan = { ...plan, draft: { ...plan.draft, input: { ...plan.draft.input, candidates: plan.draft.input.candidates.filter((candidate) => candidate.provider === pin.provider && candidate.model === pin.model) } } };
 }
 const preliminary = selectProvider({ ...plan.draft.input, quotes: [] });
 if (preliminary.status === "refused") throw new StateConflict(preliminary.detail);
 const eligible = preliminary.considered.filter((row) => row.excluded?.step === 7 && row.excluded.code === "no_quote").filter((model) => {
  const modelFacts = port.factsOf(model.provider, model.model);
  return modelFacts !== null && quoteRefusal(modelFacts, facts.nowDate, { outputCap: request.maxOutputTokens, modalities }) === null;
 });
 if (eligible.length === 0 && media.length > 0) {
  const kind = media.some((part) => part.kind === "video") ? "video" : media.some((part) => part.kind === "audio") ? "sound" : "pictures";
  throw new StudioAdmissionHeld("route_unavailable", `no model on your keys can read ${kind}`);
 }
 return { plan, eligible, modalities };
}
