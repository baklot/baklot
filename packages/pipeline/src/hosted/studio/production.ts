/**
 * Commission of a studio-v1 production (Phase C1 slice S7). Commission is the only write that creates a studio production.
 * The production, its production budget and its policy snapshot are created in one transaction, before any plan exists.
 * Nothing here writes outbox-v2 state (`controllerConfig`, `mcp_readouts`, `stateFormat: "immutable-pages-v1"`).
 */
import { validateStudioPolicySnapshot, type StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import { productionBudgetPath, type Budget } from "../budget-state.ts";
import { hostedAccountKey, hostedProductionPath, StateConflict, type Json, type Production, type StateDatabase } from "../production-state.ts";
import { canonicalStateJson, StateValueIntegrityError } from "../state-values.ts";
import { studioPolicyPath } from "./contract.ts";
import { STUDIO_ADMISSION, STUDIO_STATE_FORMAT } from "./kind.ts";

export type StudioFailure = { readonly field: string; readonly reason: string };

/** A commission whose input is not a valid studio commission. Nothing was written. */
export class StudioCommissionRefused extends Error {
  constructor(message: string, readonly failures: readonly StudioFailure[]) {
    super(message);
    this.name = "StudioCommissionRefused";
  }
}

export interface CommissionInput {
  readonly accountId: string;
  readonly productionId: string;
  readonly budgetLimitMicros: number;
  /** Validated by the policy mirror before any write. */
  readonly policy: unknown;
}

export interface StudioProductionOptions {
  readonly clock?: () => number;
}

export interface StudioProductionAddress {
  readonly accountId: string;
  readonly productionId: string;
}

/** True when a production state is studio-v1. Every outbox-v2 reader checks the same fields and refuses a studio production. */
export function isStudioState(state: Json): boolean {
  return typeof state === "object" && state !== null && !Array.isArray(state) && state.hostedAdmission === STUDIO_ADMISSION && state.stateFormat === STUDIO_STATE_FORMAT;
}

function policyVersionOf(state: Json): number {
  const version = typeof state === "object" && state !== null && !Array.isArray(state) ? state.policyVersion : undefined;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) throw new StateValueIntegrityError("invalid studio production state");
  return version;
}

/**
 * Creates the production, its production budget and policy version 1 in one transaction. A replay with the same policy and
 * budget limit returns the existing production; any other input for the same production throws StateConflict.
 */
export async function commissionStudioProduction(db: StateDatabase, input: CommissionInput, options: StudioProductionOptions = {}): Promise<Production> {
  hostedAccountKey(input.accountId);
  const { accountId, productionId, budgetLimitMicros } = input;
  if (typeof productionId !== "string" || productionId.length === 0) throw new Error("invalid production id");
  if (!Number.isSafeInteger(budgetLimitMicros) || budgetLimitMicros < 0) throw new Error("invalid budget limit");

  const policy = validateStudioPolicySnapshot(input.policy);
  if (!policy.valid) throw new StudioCommissionRefused("policy is not valid", policy.failures);
  if (policy.value.productionId !== productionId) throw new StudioCommissionRefused("policy names a different production", [{ field: "productionId", reason: "must equal the production id" }]);
  if (policy.value.version !== 1) throw new StudioCommissionRefused("a commission takes policy version 1", [{ field: "version", reason: "must be 1" }]);
  const policyCanonical = canonicalStateJson(input.policy);

  const nowMs = (options.clock ?? Date.now)();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error("invalid server clock");

  const productionPath = hostedProductionPath(accountId, productionId);
  const budgetPath = productionBudgetPath(accountId, productionId);
  const policyPath = studioPolicyPath(accountId, productionId, 1);
  return db.transaction(async (tx) => {
    const existing = await tx.get<Production>(productionPath);
    const storedPolicy = await tx.get<Json>(policyPath);
    const storedBudget = await tx.get<Budget>(budgetPath);
    if (existing !== null) {
      const same =
        isStudioState(existing.state) &&
        existing.id === productionId &&
        storedPolicy !== null &&
        canonicalStateJson(storedPolicy) === policyCanonical &&
        storedBudget !== null &&
        storedBudget.limitMicros === budgetLimitMicros;
      if (!same) throw new StateConflict("production already commissioned with a different input");
      return existing;
    }
    if (storedPolicy !== null || storedBudget !== null) throw new StateConflict("production records exist without their production");

    const state: Json = { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null };
    const production: Production = { id: productionId, revision: 0, status: "active", state, updatedAtMs: nowMs };
    const budget: Budget = { limitMicros: budgetLimitMicros, reservedMicros: 0, spentMicros: 0, breached: false, revision: 0 };
    tx.create(productionPath, production);
    tx.create(budgetPath, budget);
    tx.create(policyPath, input.policy as Json);
    return production;
  });
}

export async function readStudioProduction(db: StateDatabase, address: StudioProductionAddress): Promise<Production | null> {
  return db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
}

/** The policy snapshot at the production's current policy version, validated by its mirror. */
export async function readStudioPolicy(db: StateDatabase, address: StudioProductionAddress): Promise<StudioPolicySnapshot> {
  const production = await readStudioProduction(db, address);
  if (production === null || !isStudioState(production.state)) throw new StateConflict("studio production not found");
  const version = policyVersionOf(production.state);
  const stored = await db.get<Json>(studioPolicyPath(address.accountId, address.productionId, version));
  const checked = stored === null ? null : validateStudioPolicySnapshot(stored);
  if (checked === null || !checked.valid || checked.value.productionId !== address.productionId || checked.value.version !== version) {
    throw new StateValueIntegrityError("missing or invalid studio policy snapshot");
  }
  return checked.value;
}
