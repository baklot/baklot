import type { StudioMedium } from "../../../../core/src/studio/common.ts";
import { validateStudioCommission, type StudioCommission } from "../../../../core/src/studio/commission.ts";
import { hostedProductionPath, type StateDatabase } from "../production-state.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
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

export async function productionMedium(db: StateDatabase, address: StudioAddress): Promise<StudioMedium> {
 return (await readStudioCommission(db, address))?.medium ?? "picture";
}
