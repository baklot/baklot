import type { StudioMedium } from "../../../../core/src/studio/common.ts";
import { validateStudioCommission, type StudioCommission } from "../../../../core/src/studio/commission.ts";
import { validateImportedProductionState } from "../../../../core/src/studio/imported-production.ts";
import { hostedProductionPath, type Production } from "../production-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import { isImportedState } from "./imported-kind.ts";
import { STUDIO_COMMISSION_FORMAT } from "./kind.ts";

export type StudioCommissionRecord = {
 readonly format: typeof STUDIO_COMMISSION_FORMAT;
 readonly commission: StudioCommission;
};

/** The immutable commission record for a production. */
export function studioCommissionPath(address: StudioAddress): string {
 return `${hostedProductionPath(address.accountId, address.productionId)}/commission/current`;
}

/** Validates a stored commission record against its production and account. */
export function parseStudioCommissionRecord(value: unknown, address: StudioAddress): StudioCommission | null {
 if (value === null) return null;
 if (typeof value !== "object" || Array.isArray(value) || !("format" in value) || value.format !== STUDIO_COMMISSION_FORMAT || !("commission" in value)) {
  throw new Error("the production's commission is invalid");
 }
 const checked = validateStudioCommission(value.commission);
 if (!checked.valid || checked.value.productionId !== address.productionId || checked.value.createdBy.accountId !== address.accountId) throw new Error("the production's commission is invalid");
 return checked.value;
}

/** Reads the validated immutable commission, or null for an earlier production. */
export async function readStudioCommission(db: StudioReader, address: StudioAddress): Promise<StudioCommission | null> {
 return parseStudioCommissionRecord(await db.get<unknown>(studioCommissionPath(address)), address);
}

/**
 * The medium a production is made in. Its commission is written once, in the transaction that creates the production, and is never replaced, so a
 * read before a write's transaction is the medium that transaction sees. An earlier production has no commission and is picture. An imported
 * production is read-only: no artifact document can be written to it, so its medium never decides a write.
 */
export async function productionMedium(db: StudioReader, address: StudioAddress): Promise<StudioMedium> {
 const commission = await readStudioCommission(db, address);
 if (commission !== null) return commission.medium;
 const production = await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
 if (production !== null && isImportedState(production.state)) {
  const state = validateImportedProductionState(production.state);
  if (!state.valid) throw new StateValueIntegrityError("the imported production state is invalid");
  return state.value.medium;
 }
 return "picture";
}
