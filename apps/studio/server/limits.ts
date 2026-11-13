/**
 * Limits (L81). One form sets the account budget, this production's budget, the pages station budget and the
 * change-interpretation cap as one owner act with four targets (E9). Preparing the act binds every target's state; recording
 * it applies all four or none, behind a passkey assertion from the account owner.
 */
import type { Json } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { operationClassSettingsPath } from "../../../packages/pipeline/src/hosted/operation-class-settings.ts";
import { BudgetRepository, type Budget } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { INTERPRETATION_CLASS, PAGES_STATION } from "../../../packages/pipeline/src/hosted/studio/interpretation-availability.ts";
import type { StudioPerson } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioWebAuthnChallenge } from "../../../packages/pipeline/src/hosted/studio/greenlight.ts";
import type { StudioReviewChallenge } from "../../../packages/core/src/studio/review.ts";
import { personAccountAuthority, prepareOwnerAct, recordOwnerAct, type OwnerActRecord, type PreparedOwnerAct } from "../../../packages/pipeline/src/hosted/studio/owner-acts.ts";
import { validateOperationClassSettings, operationCapFor, type OperationClassSettings } from "../../../packages/core/src/operation-class-settings.ts";
import type { StudioServerDeps } from "./deps.ts";
import { FormRefused, microsOf, objectOf, stringOf } from "./forms.ts";
import { createStudioAssertionVerifier, type PasskeyRelyingParty } from "./passkeys.ts";

/** The four values of the limits form, all in micro-USD. A budget limit may be zero; the class cap must be positive. */
export interface LimitsForm {
 readonly productionId: string;
 readonly accountBudgetMicros: number;
 readonly productionBudgetMicros: number;
 readonly pagesBudgetMicros: number;
 readonly changeInterpretationCapMicroUsd: number;
}

export function parseLimitsForm(input: unknown): LimitsForm {
 const body = objectOf(input, "the limits form");
 return {
  productionId: stringOf(body.productionId, "productionId"),
  accountBudgetMicros: microsOf(body.accountBudgetMicros, "accountBudgetMicros", 0),
  productionBudgetMicros: microsOf(body.productionBudgetMicros, "productionBudgetMicros", 0),
  pagesBudgetMicros: microsOf(body.pagesBudgetMicros, "pagesBudgetMicros", 0),
  changeInterpretationCapMicroUsd: microsOf(body.changeInterpretationCapMicroUsd, "changeInterpretationCapMicroUsd", 1),
 };
}

/** The one owner act the form makes: four targets, each a budget or the class cap (E9's set_limit). */
export function limitsAct(form: LimitsForm) {
 return {
  kind: "set_limit" as const,
  targets: [
   { target: { kind: "account" as const }, limitMicros: form.accountBudgetMicros },
   { target: { kind: "production" as const, productionId: form.productionId }, limitMicros: form.productionBudgetMicros },
   { target: { kind: "station" as const, productionId: form.productionId, stationId: PAGES_STATION }, limitMicros: form.pagesBudgetMicros },
   { operationClass: INTERPRETATION_CLASS, maxOperationMicroUsd: form.changeInterpretationCapMicroUsd },
  ],
 };
}

function ownerOptions(deps: StudioServerDeps) {
 return { authority: personAccountAuthority, clock: () => deps.clock.now() };
}

/** Prepares the owner act: the bound state of all four targets and a 300 s challenge for the owner's passkey. */
export async function prepareLimits(deps: StudioServerDeps, person: StudioPerson, input: unknown): Promise<PreparedOwnerAct> {
 const form = parseLimitsForm(input);
 return prepareOwnerAct(deps.db, person.accountId, { actor: person, act: limitsAct(form) }, ownerOptions(deps));
}

/**
 * Records the owner act. Every target is re-checked and applied in one transaction: a target whose state moved after
 * prepare refuses the act and writes nothing.
 */
export async function recordLimits(deps: StudioServerDeps, rp: PasskeyRelyingParty, person: StudioPerson, input: unknown): Promise<OwnerActRecord> {
 const body = objectOf(input, "the limits request");
 const challengeId = stringOf(body.challengeId, "challengeId");
 if (body.response === undefined) throw new FormRefused("invalid_payload", "response is required");
 const response: Json = body.response as Json;
 return recordOwnerAct(deps.db, person.accountId, { challengeId, actor: person, response }, { ...ownerOptions(deps), verifier: createStudioAssertionVerifier({ db: deps.db, rp, person }) });
}

/** The WebAuthn challenge the browser signs for a prepared owner act (L71). */
export function limitsWebAuthnChallenge(prepared: PreparedOwnerAct): string {
 return studioWebAuthnChallenge(prepared.challenge as unknown as StudioReviewChallenge);
}

export interface LimitsStatus {
 readonly productionId: string;
 readonly account: Budget | null;
 readonly production: Budget | null;
 readonly pages: Budget | null;
 readonly changeInterpretationCapMicroUsd: number | null;
}

/** The limits as the records hold them now. It reads storage only and never writes. */
export async function limitsStatus(deps: StudioServerDeps, accountId: string, productionId: string): Promise<LimitsStatus> {
 const budgets = new BudgetRepository(deps.db, accountId);
 const stored = await deps.db.get<OperationClassSettings>(operationClassSettingsPath(accountId));
 const checked = stored === null ? null : validateOperationClassSettings(stored);
 const cap = operationCapFor(checked !== null && checked.valid ? checked.settings : null, INTERPRETATION_CLASS);
 return {
  productionId,
  account: await budgets.getAccountBudget(),
  production: await budgets.getProductionBudget(productionId),
  pages: await budgets.getStationBudget(productionId, PAGES_STATION),
  changeInterpretationCapMicroUsd: cap.kind === "set" ? cap.maxOperationMicroUsd : null,
 };
}
