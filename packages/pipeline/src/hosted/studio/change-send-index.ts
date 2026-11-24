import { hostedProductionPath, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, StateValueIntegrityError } from "../state-values.ts";
import type { StudioAddress } from "./controller-core.ts";
import { STUDIO_WRITER_ATTESTATION_PATH } from "./hold-writer-cutover.ts";

export const STUDIO_CHANGE_SEND_INDEX_FORMAT = "studio-change-send-index-v1";
export const STUDIO_CHANGE_SEND_READINESS_FORMAT = "studio-change-send-readiness-v2";

export function studioChangeSendReadinessPath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/changeSends/readiness`;
}

/** The rollout receipt of one production: its writers are covered, by the way it was created or by the inventory that checked it. */
export interface StudioChangeSendReadiness {
  readonly format: typeof STUDIO_CHANGE_SEND_READINESS_FORMAT;
  /** The revision whose writers the receipt covers. */
  readonly sourceRevision: string;
  readonly verifiedAt: string;
  readonly coverage: { readonly changeSends: true; readonly reviewMedia: true };
  readonly evidence:
    | { readonly kind: "post_cutover_create"; readonly writerDrain: string }
    | { readonly kind: "legacy_inventory"; readonly writerDrain: string; readonly inventory: string };
}

const REVISION = /^[0-9a-f]{40}$/;

function receiptOf(sourceRevision: string, at: number | string, evidence: StudioChangeSendReadiness["evidence"]): StudioChangeSendReadiness {
  const verifiedAt = typeof at === "number" ? new Date(at).toISOString() : at;
  if (!REVISION.test(sourceRevision) || new Date(verifiedAt).toISOString() !== verifiedAt) throw new StateValueIntegrityError("invalid change send readiness");
  return { format: STUDIO_CHANGE_SEND_READINESS_FORMAT, sourceRevision, verifiedAt, coverage: { changeSends: true, reviewMedia: true }, evidence };
}

/**
 * Written in the transaction that creates a production, by the process that creates it. Every writer of that process follows
 * the hold protocol from the first write; the drain evidence that no earlier writer remains is the store's attestation.
 */
export function postCutoverCreateReceipt(sourceRevision: string, at: number): StudioChangeSendReadiness {
  return receiptOf(sourceRevision, at, { kind: "post_cutover_create", writerDrain: STUDIO_WRITER_ATTESTATION_PATH });
}

/** Written by the operator for a production that existed before the cutover, after an inventory run found nothing unresolved in it. */
export function legacyInventoryReceipt(input: { readonly sourceRevision: string; readonly verifiedAt: string; readonly writerDrain: string; readonly inventory: string }): StudioChangeSendReadiness {
  return receiptOf(input.sourceRevision, input.verifiedAt, { kind: "legacy_inventory", writerDrain: input.writerDrain, inventory: input.inventory });
}

/** Creates the receipt. It never replaces one: a production has its receipt from its creation or from one inventory run. */
export function writeStudioChangeSendReadiness(tx: Pick<StateTransaction, "create">, address: StudioAddress, receipt: StudioChangeSendReadiness): void {
  assertStateMutationBudget([receipt]);
  tx.create(studioChangeSendReadinessPath(address), receipt);
}

/**
 * The rollout receipt covering both legacy change-send and review-media writers. Parsing checks shape only: that the
 * evidence references are present and the coverage flags are true. A receipt is written by the process that creates a
 * production (post_cutover_create) or by the operator after an inventory run (legacy_inventory). It proves no fleet drain:
 * that is the store's writer attestation, which Pause, Archive and Restore read as well.
 */
export async function readStudioChangeSendReadiness(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<boolean> {
  const raw = await reader.get<unknown>(studioChangeSendReadinessPath(address));
  if (raw === null) return false;
  if (typeof raw !== "object" || Array.isArray(raw) || !("format" in raw) || raw.format !== STUDIO_CHANGE_SEND_READINESS_FORMAT
    || !("sourceRevision" in raw) || typeof raw.sourceRevision !== "string" || !/^[0-9a-f]{40}$/.test(raw.sourceRevision)
    || !("verifiedAt" in raw) || typeof raw.verifiedAt !== "string" || !Number.isFinite(Date.parse(raw.verifiedAt))
    || new Date(raw.verifiedAt).toISOString() !== raw.verifiedAt
    || !("coverage" in raw) || typeof raw.coverage !== "object" || raw.coverage === null || Array.isArray(raw.coverage)
    || !("changeSends" in raw.coverage) || raw.coverage.changeSends !== true
    || !("reviewMedia" in raw.coverage) || raw.coverage.reviewMedia !== true
    || !("evidence" in raw) || typeof raw.evidence !== "object" || raw.evidence === null || Array.isArray(raw.evidence)) {
    throw new StateValueIntegrityError("invalid change send readiness");
  }
  const evidence = raw.evidence as Record<string, unknown>;
  const reference = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && Buffer.byteLength(value, "utf8") <= 2048;
  if (!reference(evidence.writerDrain) || (evidence.kind !== "post_cutover_create"
    && (evidence.kind !== "legacy_inventory" || !reference(evidence.inventory)))) {
    throw new StateValueIntegrityError("invalid change send readiness");
  }
  return true;
}

export function studioChangeSendIndexPath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/changeSends/active`;
}

/** The index contains references, not a cached busy count; callers read the referenced markers. */
export async function readStudioChangeSendIndex(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<readonly string[]> {
  const raw = await reader.get<unknown>(studioChangeSendIndexPath(address));
  if (raw === null) return [];
  if (typeof raw !== "object" || Array.isArray(raw) || !("format" in raw) || raw.format !== STUDIO_CHANGE_SEND_INDEX_FORMAT
    || !("requestIds" in raw) || !Array.isArray(raw.requestIds)) throw new StateValueIntegrityError("invalid change send index");
  const ids = raw.requestIds;
  if (ids.some((id) => typeof id !== "string" || id.length === 0 || Buffer.byteLength(id, "utf8") > 500)
    || new Set(ids).size !== ids.length) throw new StateValueIntegrityError("invalid change send index");
  return ids as string[];
}

/** Call after all transaction reads and alongside the corresponding marker mutation. */
export function writeStudioChangeSendIndex(tx: StateTransaction, address: StudioAddress, requestIds: readonly string[]): void {
  if (requestIds.some((id) => typeof id !== "string" || id.length === 0 || Buffer.byteLength(id, "utf8") > 500)
    || new Set(requestIds).size !== requestIds.length) throw new StateValueIntegrityError("invalid change send index");
  const value = { format: STUDIO_CHANGE_SEND_INDEX_FORMAT, requestIds: [...requestIds].sort() };
  assertStateMutationBudget([value]);
  tx.set(studioChangeSendIndexPath(address), value);
}
