/**
 * Whether a Change request can be admitted now (studio-application phase D, L80). It reads the facts admission reads, in
 * admission's order: the class cap, the class routing record, a saved OpenAI or Gemini key, and the account, production and
 * station budgets. It counts no request, calls no vendor and writes nothing, so the pages view can show the hold before a
 * person asks for a change.
 *
 * It does not hold on the quote. Admission prices the request from its model facts and holds it as quote_unavailable when
 * no bounded quote exists, so a request this reader calls available can still be held there.
 */
import type { OperationClass } from "../../../../core/src/operation-classes.ts";
import { operationCapFor, validateOperationClassSettings, type OperationCap, type OperationClassSettings } from "../../../../core/src/operation-class-settings.ts";
import type { SpendHoldReason } from "../../../../core/src/provider-vocabulary.ts";
import { routingArtifactId, validateRoutingRecord } from "../../../../core/src/routing-record.ts";
import { BudgetRepository, type Budget } from "../budget-state.ts";
import { hostedCredentialDocumentId } from "../credential-identity.ts";
import { operationClassSettingsPath } from "../operation-class-settings.ts";
import { StateConflict, type StateDatabase } from "../production-state.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { studioProduction, type StudioAddress } from "./controller-core.ts";
import { probeCredentialState, readProviderProbe } from "./probe-record.ts";

/** The class a Change request is interpreted under (L78). */
export const INTERPRETATION_CLASS: OperationClass = "change-interpretation";

/** The station of the pages view, whose budget a Change request draws on (L81). */
export const PAGES_STATION = "pages";

/** The providers a studio key may be saved for in D (L81). */
export const KEY_PROVIDERS = ["openai", "gemini"] as const;
export type KeyProvider = (typeof KEY_PROVIDERS)[number];

/** A hold in the four parts the screen shows (10 section 3): what is held, why, what clears it, and who can clear it. */
export interface InterpretationHold {
 readonly reason: SpendHoldReason;
 readonly held: string;
 readonly why: string;
 readonly clears: string;
 readonly who: string;
 /** The page that clears the hold, or null when no studio page does. */
 readonly link: "keys" | "limits" | null;
}

export type InterpretationAvailability = { readonly status: "available" } | { readonly status: "held"; readonly hold: InterpretationHold };

const HELD = "A Change request on this page: it is interpreted by a model before anything changes.";
const OWNER = "The account owner, by a passkey step.";

/**
 * The availability of change interpretation for a production, under the station that asks for it. It reads storage only:
 * no free count, no quote, no vendor call, and no write. A production that is not studio-v1 throws, as admission does.
 */
export async function studioInterpretationAvailability(db: StateDatabase, address: StudioAddress, stationId: string): Promise<InterpretationAvailability> {
 await studioProduction(db, address);
 const { accountId, productionId } = address;

 const cap = await capOf(db, accountId);
 if (cap.kind === "unset") {
  return held({ reason: "spend_refused", why: "No cap is set for change interpretation.", clears: "Set the change-interpretation cap on Limits.", who: OWNER, link: "limits" });
 }

 const routing = await readStudioArtifact(db, { accountId, productionId, artifactId: routingArtifactId({ kind: "class", operationClass: INTERPRETATION_CLASS }) });
 if (routing === null || routing.content === null || !routesInterpretation(routing.content)) {
  return held({
   reason: "route_unavailable",
   why: "No routing record permits change interpretation for this production.",
   clears: "A class routing record for change-interpretation is committed to the production.",
   who: "The account owner, through the studio plan.",
   link: null,
  });
 }

 if ((await savedKeys(db, accountId)).length === 0) {
  const failing = await keyFailedProbe(db, accountId);
  return held({
   reason: "credential_unavailable",
   why: failing ? "The saved OpenAI or Gemini key failed its last probe." : "No OpenAI or Gemini key is saved.",
   clears: "Save an OpenAI or Gemini key on Keys.",
   who: OWNER,
   link: "keys",
  });
 }

 const budgets = new BudgetRepository(db, accountId);
 const checks: readonly (readonly [string, Budget | null, boolean])[] = [
  ["account", await budgets.getAccountBudget(), true],
  ["production", await budgets.getProductionBudget(productionId), true],
  [stationId, await budgets.getStationBudget(productionId, stationId), false],
 ];
 for (const [name, budget, required] of checks) {
  if (budget === null && !required) continue;
  if (budget === null) {
   return held({ reason: "spend_refused", why: `No ${name} budget is set.`, clears: `Set the ${name} budget on Limits.`, who: OWNER, link: "limits" });
  }
  if (budget.breached) {
   return held({ reason: "budget_breached", why: `The ${name} budget is breached.`, clears: "Clear the breach on Limits at a limit that covers spent and reserved.", who: OWNER, link: "limits" });
  }
  if (budget.limitMicros - budget.spentMicros - budget.reservedMicros <= 0) {
   return held({ reason: "spend_refused", why: `The ${name} budget has no room left.`, clears: "Raise the limit on Limits.", who: OWNER, link: "limits" });
  }
 }
 return { status: "available" };
}

function held(hold: Omit<InterpretationHold, "held">): InterpretationAvailability {
 return { status: "held", hold: { ...hold, held: HELD } };
}

async function capOf(db: StateDatabase, accountId: string): Promise<OperationCap> {
 const stored = await db.get<OperationClassSettings>(operationClassSettingsPath(accountId));
 if (stored === null) return operationCapFor(null, INTERPRETATION_CLASS);
 const checked = validateOperationClassSettings(stored);
 if (!checked.valid) throw new StateConflict("operation class settings are invalid");
 return operationCapFor(checked.settings, INTERPRETATION_CLASS);
}

/** A class routing record that names change interpretation. A shot record never routes it, so a non-class record is refused. */
function routesInterpretation(content: unknown): boolean {
 const checked = validateRoutingRecord(content);
 return checked.valid && checked.record.scope.kind === "class" && checked.record.scope.operationClass === INTERPRETATION_CLASS;
}

/** The OpenAI and Gemini keys that are saved, active and not failing their probe at their current revision. */
async function savedKeys(db: StateDatabase, accountId: string): Promise<KeyProvider[]> {
 const providers: KeyProvider[] = [];
 for (const provider of KEY_PROVIDERS) {
  const record = await db.get<{ schema: number; revision: number; state: string }>(`providerCredentials/${hostedCredentialDocumentId(accountId, provider)}`);
  if (record === null || record.schema !== 1 || !Number.isSafeInteger(record.revision) || record.revision < 1 || record.state !== "active") continue;
  if (probeCredentialState(await readProviderProbe(db, accountId, provider), record.revision) === "failing") continue;
  providers.push(provider);
 }
 return providers;
}

/** Whether a saved key is active and failing its probe at its current revision: the reason a key is held, not missing. */
async function keyFailedProbe(db: StateDatabase, accountId: string): Promise<boolean> {
 for (const provider of KEY_PROVIDERS) {
  const record = await db.get<{ schema: number; revision: number; state: string }>(`providerCredentials/${hostedCredentialDocumentId(accountId, provider)}`);
  if (record === null || record.schema !== 1 || !Number.isSafeInteger(record.revision) || record.revision < 1 || record.state !== "active") continue;
  if (probeCredentialState(await readProviderProbe(db, accountId, provider), record.revision) === "failing") return true;
 }
 return false;
}
