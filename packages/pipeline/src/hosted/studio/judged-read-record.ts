import { z } from "zod";
import { reservationPath, type Reservation } from "../budget-state.ts";
import { digestSchema } from "../../../../core/src/studio/common.ts";
import { validateAccountedOperation } from "../operation-accounting.ts";
import { hostedOperationPath, type ProviderOperation } from "../operation-state.ts";
import type { StateTransaction } from "../production-state.ts";
import type { StudioAddress } from "./controller-core.ts";
import { studioShotAcceptedWorkIdentity, type StudioGateInstrumentSlot } from "./shot-acceptance.ts";

const measuredSchema = z.object({
 command: z.array(z.string()), input: z.array(z.string()), sha256: digestSchema,
 values: z.record(z.string(), z.union([z.string(), z.number().finite()])), ran: z.string(), tool: z.string(), toolVersion: z.string(),
 read: z.object({ model: z.object({ provider: z.string().min(1), model: z.string().min(1) }).strict(), instructionsDigest: digestSchema }).strict(),
}).strict();
const checkSchema = z.object({ check: z.string().min(1), result: z.enum(["pass", "fail", "held"]), reasons: z.array(z.string()), measured: measuredSchema }).strict();
const recordSchema = z.object({
 format: z.literal("studio-judged-read-v1"), accountId: z.string().min(1), productionId: z.string().min(1),
 actionId: z.string().min(1), operationId: z.string().min(1), slotId: digestSchema, logicalStepId: z.string().min(1),
 dispatchNonce: z.string().min(1), resultDigest: digestSchema, usable: z.boolean(), checks: z.array(checkSchema),
}).strict();
export type StudioJudgedReadRecord = z.infer<typeof recordSchema>;
export type StudioJudgedReadVerdicts = Pick<StudioJudgedReadRecord, "usable" | "checks">;

export function studioJudgedReadPath(address: StudioAddress, operationId: string): string {
 return `${hostedOperationPath(address.accountId, operationId)}/studioJudgedRead/current`;
}

/** A complete verdict names each requested check once, and none of its checks is held. */
export function studioJudgedChecksUsable(checks: readonly { readonly check: string; readonly result: string }[], requested: readonly string[]): boolean {
 return checks.length === requested.length && new Set(checks.map((check) => check.check)).size === requested.length
  && checks.every((check) => requested.includes(check.check) && (check.result === "pass" || check.result === "fail"));
}

/** A corrupt, foreign, or written-off result is unavailable, never a reason to send again. */
export function studioJudgedReadMatches(value: unknown, address: StudioAddress, operation: ProviderOperation, slot: StudioGateInstrumentSlot): StudioJudgedReadRecord | null {
 const parsed = recordSchema.safeParse(value);
 if (!parsed.success) return null;
 const record = parsed.data;
 if (operation.state !== "settled" || operation.operationClass !== "gate-instrument" || operation.productionId !== address.productionId
  || operation.dispatchConsumed !== true || operation.dispatchNonce === null || operation.resultDigest === null
  || record.accountId !== address.accountId || record.productionId !== address.productionId || record.actionId !== operation.parentActionId
  || record.operationId !== operation.id || record.slotId !== studioShotAcceptedWorkIdentity(slot) || record.logicalStepId !== operation.logicalStepId
  || record.dispatchNonce !== operation.dispatchNonce || record.resultDigest !== operation.resultDigest
  || !["metered_list_price", "provider_billed", "operator_invoice"].includes(operation.accounting?.basis ?? "")
  || record.checks.some((check) => check.measured.read.model.provider !== operation.provider || check.measured.read.model.model !== operation.model)) return null;
 try { validateAccountedOperation(operation); } catch { return null; }
 const names = new Set(record.checks.map((check) => check.check));
 if (record.checks.length !== slot.checks.length || names.size !== slot.checks.length || slot.checks.some((check) => !names.has(check))
  || record.usable !== studioJudgedChecksUsable(record.checks, slot.checks)) return null;
 return record;
}

export async function readStudioJudgedRead(reader: Pick<StateTransaction, "get">, address: StudioAddress, operation: ProviderOperation, slot: StudioGateInstrumentSlot): Promise<StudioJudgedReadRecord | null> {
 const saved = await reader.get<unknown>(studioJudgedReadPath(address, operation.id));
 const record = studioJudgedReadMatches(saved, address, operation, slot);
 if (record === null) return null;
 const reservation = await reader.get<Reservation>(reservationPath(address.accountId, operation.id));
 if (reservation === null || reservation.actionId !== operation.id || reservation.productionId !== operation.productionId
  || reservation.maximumMicros !== operation.maximumMicros || reservation.releaseHoldId !== operation.releaseHoldId) return null;
 try { validateAccountedOperation(operation, reservation); } catch { return null; }
 return record;
}
