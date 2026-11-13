/**
 * Shared setup for the milestone M2 tests (Phase D, slices B10 and B11). The records the Change availability reads (L80) are
 * written the way the owner acts write them: the change-interpretation cap, the class routing record, a saved OpenAI key and
 * the account, production and pages budgets. The starter already seeds a zero production budget, so each budget is set, not
 * created. Test-only: no network, no spend.
 */
import { accountBudgetPath, productionBudgetPath, stationBudgetPath } from "../../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../../src/hosted/credential-identity.ts";
import { operationClassSettingsPath } from "../../../src/hosted/operation-class-settings.ts";
import type { Json, StateDatabase } from "../../../src/hosted/production-state.ts";
import { loadProviderCatalog } from "../../../src/hosted/provider-catalog.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../src/hosted/studio/artifact-store.ts";
import { studioDigest, type StudioPerson } from "../../../src/hosted/studio/contract.ts";
import { INTERPRETATION_CLASS, PAGES_STATION } from "../../../src/hosted/studio/interpretation-availability.ts";
import { routingArtifactId } from "../../../../core/src/routing-record.ts";

/** The change-interpretation cap per request, and each budget's limit, in micro-USD. */
export const CHANGE_LIMIT_MICROS = 1_000_000;

/** Which of the availability records to write. */
export type ChangeSettingsParts = { readonly cap: boolean; readonly routing: boolean; readonly key: boolean; readonly budgets: boolean };

export const ALL_CHANGE_SETTINGS: ChangeSettingsParts = { cap: true, routing: true, key: true, budgets: true };

const budget = (limitMicros: number): Json => ({ limitMicros, reservedMicros: 0, spentMicros: 0, breached: false, revision: 1 });

/** The class routing record that permits the interpretation class's catalog models (cheapest eligible, no fallback). */
function routingRecord(): Json {
 const permitted = loadProviderCatalog()
  .forClass(INTERPRETATION_CLASS)
  .map((entry) => ({ provider: entry.provider, model: entry.model }));
 return { schemaVersion: 1, scope: { kind: "class", operationClass: INTERPRETATION_CLASS }, rules: { permitted, mode: "cheapest_eligible", fallback: false, estimates: false } };
}

/** Writes the chosen availability records for one production of an account. The production must already exist. */
export async function setChangeSettings(
 db: StateDatabase,
 address: { readonly accountId: string; readonly productionId: string },
 owner: StudioPerson,
 clock: () => number,
 parts: ChangeSettingsParts = ALL_CHANGE_SETTINGS,
): Promise<void> {
 const { accountId, productionId } = address;
 await db.transaction(async (tx) => {
  if (parts.cap) tx.set(operationClassSettingsPath(accountId), { schemaVersion: 1, revision: 1, classes: { [INTERPRETATION_CLASS]: { maxOperationMicroUsd: CHANGE_LIMIT_MICROS } } });
  if (parts.key) tx.set(`providerCredentials/${hostedCredentialDocumentId(accountId, "openai")}`, { schema: 1, revision: 1, state: "active" });
  if (parts.budgets) {
   tx.set(accountBudgetPath(accountId), budget(CHANGE_LIMIT_MICROS));
   tx.set(productionBudgetPath(accountId, productionId), budget(CHANGE_LIMIT_MICROS));
   tx.set(stationBudgetPath(accountId, productionId, PAGES_STATION), budget(CHANGE_LIMIT_MICROS));
  }
 });
 if (parts.routing && !(await routingSeeded(db, address))) {
  const content = routingRecord();
  await writeStudioArtifact(
   db,
   {
    accountId,
    productionId,
    artifactId: routingArtifactId({ kind: "class", operationClass: INTERPRETATION_CLASS }),
    type: "routing",
    baseRevision: null,
    content,
    author: owner,
    origin: "transform",
    summary: "change interpretation routed for the test",
    inputs: [],
    inputDigest: studioDigest(content),
   },
   { clock },
  );
 }
}

/** Whether the starter's class routing record for change interpretation is already stored; the starter seeds it (B1b). */
export async function routingSeeded(db: StateDatabase, address: { readonly accountId: string; readonly productionId: string }): Promise<boolean> {
 return (await readStudioArtifact(db, { ...address, artifactId: routingArtifactId({ kind: "class", operationClass: INTERPRETATION_CLASS }) })) !== null;
}
