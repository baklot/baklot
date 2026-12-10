/**
 * Commission of a studio-v1 production (Phase C1 slice S7). Commission is the only write that creates a studio production.
 * The production, its production budget and its policy snapshot are created in one transaction, before any plan exists.
 * Nothing here writes outbox-v2 state (`controllerConfig`, `mcp_readouts`, `stateFormat: "immutable-pages-v1"`).
 *
 * Class routing records (Phase E, decision L13) are written after that transaction, by commissionClassRouting: an artifact's
 * content is published outside any transaction (artifact-store.ts), so the records cannot join it.
 */
import type { Principal } from "../../../../core/src/studio/common.ts";
import { validateStudioPolicySnapshot, type StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import { routingArtifactId, validateRoutingRecord, type ClassRoutingRecord } from "../../../../core/src/routing-record.ts";
import { productionBudgetPath, type Budget } from "../budget-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, StateConflict, type Action, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { bufferedTransaction, canonicalStateJson, StateValueIntegrityError } from "../state-values.ts";
import { loadStudioArtifacts, readStudioArtifact, StudioArtifactConflict, writeStudioArtifact } from "./artifact-store.ts";
import { studioDigest, studioPolicyPath } from "./contract.ts";
import { isImportedState } from "./imported-kind.ts";
import { STUDIO_ADMISSION, STUDIO_STATE_FORMAT, isStudioState } from "./kind.ts";
import { isStudioProductionArchived } from "./production-listing.ts";
import { assertStudioWorkActive, readStudioWorkFence } from "./resume-hold.ts";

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
  /**
   * The class routing records to write, each as revision 1 of routing/class/<operationClass>. The records come from the
   * catalog (defaultClassRoutingRecords). Omitted: no class records are written and commission behaves as before.
   */
  readonly classRouting?: readonly unknown[];
  /**
   * Permits a class record whose mode is not cheapest_eligible. A person's pin is a routing edit after commission, so
   * a commission never sets this in the normal path.
   */
  readonly allowNonCheapest?: boolean;
}

export interface StudioProductionOptions {
  readonly clock?: () => number;
}

export interface StudioProductionAddress {
  readonly accountId: string;
  readonly productionId: string;
}

function policyVersionOf(state: Json): number {
  const version = typeof state === "object" && state !== null && !Array.isArray(state) ? state.policyVersion : undefined;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) throw new StateValueIntegrityError("invalid studio production state");
  return version;
}

const DIFFERENT_ROUTING = "class routing already commissioned with a different input";

/** The author of commission's routing writes. The system derives them from the catalog and no person authored them. */
const COMMISSION_AUTHOR: Principal = { kind: "system", component: "commission" };

/** A class routing record that commission writes: the artifact it is stored under and the digest of its content. */
interface ClassRouteWrite {
  readonly artifactId: string;
  readonly record: ClassRoutingRecord;
  readonly digest: string;
}

/**
 * Refuses a class routing input that is not a set of valid class records, before any write. A record whose mode is not
 * cheapest_eligible is refused unless the caller passes allowNonCheapest.
 */
function checkClassRouting(records: readonly unknown[], allowNonCheapest: boolean): ClassRouteWrite[] {
  const failures: StudioFailure[] = [];
  const seen = new Set<string>();
  const writes: ClassRouteWrite[] = [];
  records.forEach((value, index) => {
    const field = `classRouting.${index}`;
    const checked = validateRoutingRecord(value);
    if (!checked.valid) {
      for (const failure of checked.failures) failures.push({ field: `${field}.${failure.field}`, reason: failure.reason });
      return;
    }
    if (checked.record.scope.kind !== "class") {
      failures.push({ field: `${field}.scope`, reason: "must be a class scope" });
      return;
    }
    const record = checked.record as ClassRoutingRecord;
    if (record.rules.mode !== "cheapest_eligible" && !allowNonCheapest) {
      failures.push({ field: `${field}.rules.mode`, reason: `must be cheapest_eligible at commission, not ${record.rules.mode}` });
    }
    const artifactId = routingArtifactId(record.scope);
    if (seen.has(artifactId)) failures.push({ field: `${field}.scope`, reason: "names an operation class that another record already routes" });
    seen.add(artifactId);
    writes.push({ artifactId, record, digest: studioDigest(record) });
  });
  if (failures.length > 0) throw new StudioCommissionRefused("class routing is not valid", failures);
  return writes;
}

/** Writes one class record as revision 1. A concurrent writer that stored the same content first is accepted. */
async function writeClassRoute(db: StateDatabase, address: StudioProductionAddress, route: ClassRouteWrite, inputDigest: string, options: StudioProductionOptions, expectedEpoch: string | null): Promise<void> {
  try {
    await writeStudioArtifact(
      db,
      {
        accountId: address.accountId,
        productionId: address.productionId,
        artifactId: route.artifactId,
        type: "routing",
        baseRevision: null,
        content: route.record as unknown as Json,
        author: COMMISSION_AUTHOR,
        origin: "transform",
        summary: "class routing committed with the production",
        lineage: { from: "no_recording_content" },
        inputs: [],
        inputDigest,
      },
      { ...options, expectedEpoch },
    );
  } catch (error) {
    if (!(error instanceof StudioArtifactConflict)) throw error;
    const current = await readStudioArtifact(db, { ...address, artifactId: route.artifactId });
    if (current?.pointer.digest !== route.digest) throw new StateConflict(DIFFERENT_ROUTING);
  }
}

/**
 * Writes the class routing records of a commission, after the production's own transaction. Replay-safe: a record already
 * stored with the same digest is not written again. A stored class record the input does not name, or one with a different
 * digest, throws StateConflict. A replay that completes a commission whose routing write failed writes only what is missing.
 */
async function commissionClassRouting(db: StateDatabase, address: StudioProductionAddress, writes: readonly ClassRouteWrite[], options: StudioProductionOptions): Promise<void> {
  const fence = await readStudioWorkFence(db, address);
  const stored = new Map<string, string>();
  for (const snapshot of await loadStudioArtifacts(db, address)) {
    if (snapshot.type === "routing" && snapshot.artifactId.startsWith("routing/class/")) stored.set(snapshot.artifactId, snapshot.digest);
  }
  const ordered = [...writes].sort((a, b) => (a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0));
  const named = new Set(ordered.map((write) => write.artifactId));
  if ([...stored.keys()].some((artifactId) => !named.has(artifactId))) throw new StateConflict(DIFFERENT_ROUTING);
  const inputDigest = studioDigest(ordered.map((write) => write.digest));
  for (const write of ordered) {
    const digest = stored.get(write.artifactId);
    if (digest === write.digest) continue;
    if (digest !== undefined) throw new StateConflict(DIFFERENT_ROUTING);
    await writeClassRoute(db, address, write, inputDigest, options, fence.epoch);
  }
}

/**
 * Creates the production, its production budget and policy version 1 in one transaction. A replay with the same policy and
 * budget limit returns the existing production; any other input for the same production throws StateConflict. Class routing
 * records, when given, are written after that transaction under the same replay rule.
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
  const routes = input.classRouting === undefined ? undefined : checkClassRouting(input.classRouting, input.allowNonCheapest === true);

  const nowMs = (options.clock ?? Date.now)();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error("invalid server clock");

  const productionPath = hostedProductionPath(accountId, productionId);
  const budgetPath = productionBudgetPath(accountId, productionId);
  const policyPath = studioPolicyPath(accountId, productionId, 1);
  const committed = await db.transaction(async (tx) => {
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
      await assertStudioWorkActive(tx, { accountId, productionId });
      return { production: existing, created: false };
    }
    if (storedPolicy !== null || storedBudget !== null) throw new StateConflict("production records exist without their production");

    const state: Json = { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null };
    const production: Production = { id: productionId, revision: 0, status: "active", state, updatedAtMs: nowMs };
    const budget: Budget = { limitMicros: budgetLimitMicros, reservedMicros: 0, spentMicros: 0, breached: false, revision: 0 };
    tx.create(productionPath, production);
    tx.create(budgetPath, budget);
    tx.create(policyPath, input.policy as Json);
    return { production, created: true };
  });
  // A new production without routing input is the commission as it was before class routing existed. Any other path
  // checks the routing, so a replay that names different routing, or none where routing exists, is refused.
  if (routes !== undefined || !committed.created) await commissionClassRouting(db, { accountId, productionId }, routes ?? [], options);
  return committed.production;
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

/** An amendment whose input is not the next policy version of this production. Nothing was written. */
export class StudioPolicyRefused extends Error {
  constructor(message: string, readonly failures: readonly StudioFailure[]) {
    super(message);
    this.name = "StudioPolicyRefused";
  }
}

export interface AmendPolicyInput {
  readonly accountId: string;
  readonly productionId: string;
  /** The policy version the owner read. The amendment writes expectedVersion + 1. */
  readonly expectedVersion: number;
  /** Validated by the policy mirror before any read or write. */
  readonly policy: unknown;
}

export interface AmendPolicyResult {
  readonly production: Production;
  readonly policy: StudioPolicySnapshot;
  /** True when this exact amendment had already committed. Nothing was written. */
  readonly replayed: boolean;
}

/**
 * Writes policy version expectedVersion + 1 and moves state.policyVersion to it, in one transaction with revision + 1 (L22).
 * The snapshot changes only at a step boundary: it is refused while any action is pending or running, because claim and
 * finish check the revision they were issued against, and on a cancelled or completed production. An identical replay
 * returns the stored version and writes nothing; a different version under the same number throws StateConflict. Who may
 * amend is the front door's check.
 */
export async function amendStudioPolicy(db: StateDatabase, input: AmendPolicyInput, options: StudioProductionOptions = {}): Promise<AmendPolicyResult> {
  hostedAccountKey(input.accountId);
  const { accountId, productionId, expectedVersion } = input;
  if (typeof productionId !== "string" || productionId.length === 0) throw new Error("invalid production id");
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw new Error("invalid expected policy version");
  const nextVersion = expectedVersion + 1;

  const policy = validateStudioPolicySnapshot(input.policy);
  if (!policy.valid) throw new StudioPolicyRefused("policy is not valid", policy.failures);
  if (policy.value.productionId !== productionId) throw new StudioPolicyRefused("policy names a different production", [{ field: "productionId", reason: "must equal the production id" }]);
  if (policy.value.version !== nextVersion) throw new StudioPolicyRefused("an amendment takes the next policy version", [{ field: "version", reason: `must be ${nextVersion}` }]);
  const policyCanonical = canonicalStateJson(input.policy);

  const nowMs = (options.clock ?? Date.now)();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error("invalid server clock");

  const current = await readStudioProduction(db, { accountId, productionId });
  if (current === null || !isStudioState(current.state)) throw new StateConflict("studio production not found");
  const currentVersion = policyVersionOf(current.state);
  const nextPath = studioPolicyPath(accountId, productionId, nextVersion);
  // An identical replay: this amendment already committed. It writes nothing, so it opens no transaction.
  if (expectedVersion >= 1 && currentVersion === nextVersion) {
    const stored = await db.get<Json>(nextPath);
    if (stored !== null) {
      if (canonicalStateJson(stored) !== policyCanonical) throw new StateConflict("policy version already exists with different content");
      return { production: current, policy: policy.value, replayed: true };
    }
  }
  if (currentVersion !== expectedVersion) throw new StateConflict("policy version is not the expected version");
  if (current.status === "cancelled" || current.status === "completed") throw new StateConflict("production is terminal");
  // listActions cannot run inside a transaction. Any action enqueued after this read changes the revision, which the transaction checks.
  const outstanding = await db.listActions(hostedAccountKey(accountId), productionId);
  if (outstanding.length > 0) throw new StateConflict("an action is pending or running; the policy changes at a step boundary");

  const productionPath = hostedProductionPath(accountId, productionId);
  const committed = await db.transaction(async (tx) => {
    const production = await tx.get<Production>(productionPath);
    const existing = await tx.get<Json>(nextPath);
    if (production === null || production.revision !== current.revision) throw new StateConflict("production revision changed before the amendment");
    if (policyVersionOf(production.state) !== expectedVersion) throw new StateConflict("policy version is not the expected version");
    if (production.status === "cancelled" || production.status === "completed") throw new StateConflict("production is terminal");
    if (await isStudioProductionArchived(tx, { accountId, productionId })) throw new StateConflict("production archived");
    if (existing !== null) throw new StateConflict("policy version already exists");
    const state = production.state as { [key: string]: Json };
    const next: Production = { ...production, revision: production.revision + 1, state: { ...state, policyVersion: nextVersion }, updatedAtMs: nowMs };
    tx.create(nextPath, input.policy as Json);
    tx.set(productionPath, next);
    return next;
  });
  return { production: committed, policy: policy.value, replayed: false };
}

export interface AmendMembershipsInput {
  readonly address: StudioProductionAddress;
  readonly expectedVersion: number;
  readonly actor: Principal;
  /** The next membership list. Every other policy field is copied from the current version. */
  readonly memberships: StudioPolicySnapshot["memberships"];
  /** Paths read in the transaction before any write; their values are passed to writes. */
  readonly reads?: readonly string[];
  /** Recheck the request's owner authority inside the membership commit. */
  readonly authorize?: (tx: StateTransaction) => Promise<void>;
  readonly writes?: (tx: StateTransaction, read: ReadonlyMap<string, Json | null>) => void;
  /** Compare admission before and after the staged mutation, before any store write is committed. */
  readonly prepareAdmission?: (reader: StateTransaction) => Promise<(staged: StateTransaction) => Promise<void>>;
}

/** Membership amendments cannot alter account grants or create another owner. */
function assertMembershipAuthority(
  current: StudioPolicySnapshot,
  next: StudioPolicySnapshot,
  actor: Principal,
  accountId: string,
): void {
  const accountGrants = (policy: StudioPolicySnapshot) => policy.memberships
    .filter((membership) => membership.scope === "account")
    .map(canonicalStateJson)
    .sort();
  const ownerGrants = (policy: StudioPolicySnapshot) => policy.memberships
    .filter((membership) => membership.role === "owner")
    .map(canonicalStateJson)
    .sort();
  const owners = current.memberships.filter((membership) =>
    membership.scope === "account"
    && membership.scopeId === accountId
    && membership.role === "owner"
    && membership.principal.kind === "person"
    && membership.revokedAt === undefined,
  );
  const activeOwners = current.memberships.filter((membership) => membership.role === "owner" && membership.revokedAt === undefined);
  if (owners.length !== 1
    || activeOwners.length !== 1
    || canonicalStateJson(accountGrants(current)) !== canonicalStateJson(accountGrants(next))
    || canonicalStateJson(ownerGrants(current)) !== canonicalStateJson(ownerGrants(next))) {
    throw new StudioPolicyRefused("owner_membership_required", [{ field: "memberships", reason: "owner_membership_required" }]);
  }
  const owner = owners[0]!;
  if (actor.kind !== "person" || owner.principal.kind !== "person" || actor.accountId !== owner.principal.accountId) {
    throw new StudioPolicyRefused("not_allowed", [{ field: "actor", reason: "not_allowed" }]);
  }
}

/**
 * Changes only memberships while pending work remains claimable. Running work must finish before the production revision
 * moves. Re-reading every listed action inside the transaction fences a claim racing the amendment.
 */
export async function amendStudioMemberships(
  db: StateDatabase,
  input: AmendMembershipsInput,
  options: StudioProductionOptions = {},
): Promise<AmendPolicyResult> {
  const { accountId, productionId } = input.address;
  const accountKey = hostedAccountKey(accountId);
  if (typeof productionId !== "string" || productionId.length === 0) throw new Error("invalid production id");
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) throw new Error("invalid expected policy version");
  const nextVersion = input.expectedVersion + 1;
  const nowMs = (options.clock ?? Date.now)();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isFinite(new Date(nowMs).getTime())) throw new Error("invalid server clock");

  const current = await readStudioProduction(db, input.address);
  if (current === null || (!isStudioState(current.state) && !isImportedState(current.state))) {
    throw new StateConflict("studio production not found");
  }
  const currentVersion = policyVersionOf(current.state);
  if (currentVersion !== input.expectedVersion && !(input.expectedVersion >= 1 && currentVersion === nextVersion)) {
    throw new StateConflict("policy version is not the expected version");
  }

  const basePath = studioPolicyPath(accountId, productionId, input.expectedVersion);
  const baseValue = await db.get<Json>(basePath);
  const base = baseValue === null ? null : validateStudioPolicySnapshot(baseValue);
  if (base === null || !base.valid || base.value.productionId !== productionId || base.value.version !== input.expectedVersion) {
    throw new StateValueIntegrityError("missing or invalid studio policy snapshot");
  }
  const nextPath = studioPolicyPath(accountId, productionId, nextVersion);
  const stored = currentVersion === nextVersion ? await db.get<Json>(nextPath) : null;
  const storedPolicy = stored === null ? null : validateStudioPolicySnapshot(stored);
  if (currentVersion === nextVersion && (storedPolicy === null || !storedPolicy.valid || storedPolicy.value.productionId !== productionId || storedPolicy.value.version !== nextVersion)) {
    throw new StateValueIntegrityError("missing or invalid studio policy snapshot");
  }
  const createdAt = storedPolicy !== null && storedPolicy.valid ? storedPolicy.value.createdAt : new Date(nowMs).toISOString();
  const policy = validateStudioPolicySnapshot({
    ...base.value,
    memberships: input.memberships,
    version: nextVersion,
    createdAt,
    createdBy: input.actor,
  });
  if (!policy.valid) throw new StudioPolicyRefused("policy is not valid", policy.failures);

  if (currentVersion === nextVersion) {
    if (canonicalStateJson(stored) !== canonicalStateJson(policy.value)) throw new StateConflict("policy version already exists with different content");
    assertMembershipAuthority(base.value, policy.value, input.actor, accountId);
    return { production: current, policy: policy.value, replayed: true };
  }
  const imported = isImportedState(current.state);
  if (current.status === "cancelled" || (imported ? current.status !== "completed" : current.status === "completed")) {
    throw new StateConflict("production is terminal");
  }

  // Enqueues move the production revision; claims do not, so each listed action is also read in the transaction.
  const outstanding = await db.listActions(accountKey, productionId);
  if (outstanding.some((action) => action.status === "running")) throw new StateConflict("work_running");
  const productionPath = hostedProductionPath(accountId, productionId);
  const committed = await db.transaction(async (raw) => {
    const buffered = input.prepareAdmission === undefined ? undefined : bufferedTransaction(raw);
    const tx = buffered?.tx ?? raw;
    const production = await tx.get<Production>(productionPath);
    const existing = await tx.get<Json>(nextPath);
    const currentPolicyValue = await tx.get<Json>(basePath);
    if (production === null || production.revision !== current.revision) throw new StateConflict("production revision changed before the amendment");
    if (policyVersionOf(production.state) !== input.expectedVersion) throw new StateConflict("policy version is not the expected version");
    if (!isStudioState(production.state) && !isImportedState(production.state)) throw new StateConflict("studio production not found");
    if (isStudioState(production.state) && await isStudioProductionArchived(tx, input.address)) throw new StateConflict("production archived");
    const isImported = isImportedState(production.state);
    if (production.status === "cancelled" || (isImported ? production.status !== "completed" : production.status === "completed")) {
      throw new StateConflict("production is terminal");
    }
    if (existing !== null) throw new StateConflict("policy version already exists");
    const currentPolicy = currentPolicyValue === null ? null : validateStudioPolicySnapshot(currentPolicyValue);
    if (currentPolicy === null || !currentPolicy.valid || currentPolicy.value.productionId !== productionId || currentPolicy.value.version !== input.expectedVersion) {
      throw new StateValueIntegrityError("missing or invalid studio policy snapshot");
    }
    if (canonicalStateJson(currentPolicyValue) !== canonicalStateJson(baseValue)) throw new StateConflict("policy changed before the amendment");
    assertMembershipAuthority(currentPolicy.value, policy.value, input.actor, accountId);
    for (const action of outstanding) {
      const again = await tx.get<Action>(hostedActionPath(accountId, action.id));
      if (again === null || again.id !== action.id || again.productionId !== productionId || again.status !== "pending") {
        throw new StateConflict("work_running");
      }
    }
    const read = new Map<string, Json | null>();
    if (input.authorize !== undefined) await input.authorize(tx);
    for (const path of input.reads ?? []) read.set(path, await tx.get<Json>(path));
    const finishAdmission = input.prepareAdmission === undefined ? undefined : await input.prepareAdmission(tx);
    const state = production.state as { [key: string]: Json };
    const next: Production = { ...production, revision: production.revision + 1, state: { ...state, policyVersion: nextVersion }, updatedAtMs: nowMs };
    tx.create(nextPath, policy.value as unknown as Json);
    tx.set(productionPath, next);
    input.writes?.(tx, read);
    if (finishAdmission !== undefined) await finishAdmission(tx);
    buffered?.flush(raw);
    return next;
  });
  return { production: committed, policy: policy.value, replayed: false };
}
