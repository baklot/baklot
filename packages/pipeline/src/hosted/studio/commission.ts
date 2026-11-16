import { createHash } from "node:crypto";
import { defaultClassRoutingRecords } from "../../../../core/src/default-class-routing.ts";
import { validateStudioCommission, type StudioCommission } from "../../../../core/src/studio/commission.ts";
import { validateStudioPolicySnapshot, type StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import { hostedProductionPath, StateConflict, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { loadProviderCatalog } from "../provider-catalog.ts";
import { afterStudioAct } from "./after-act.ts";
import { readStudioCommission, studioCommissionPath } from "./commission-store.ts";
import { studioDigest, type StudioPerson, type StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { STUDIO_COMMISSION_FORMAT, isStudioState } from "./kind.ts";
import { commissionStudioProduction } from "./production.ts";
import { studioStarterPolicy } from "./starter.ts";
import { parseStudioIndex, parseStudioTitle, STUDIO_PRODUCTION_INDEX_FORMAT, STUDIO_TITLE_FORMAT, studioIndexPath, studioTitlePath, StudioViewRefused } from "./views.ts";

export interface CreateStudioCommissionInput {
 readonly accountId: string;
 readonly person: StudioPerson;
 readonly title: string;
 readonly createToken: string;
 readonly form: string;
 readonly medium: string;
 readonly story: string;
 readonly ask: string;
}

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** The same account and create token always name the same production. */
export function studioProductionIdOf(accountId: string, createToken: string): string {
 const bytes = createHash("sha256").update(`${accountId}\n${createToken}`, "utf8").digest();
 let bits = 0;
 let value = 0;
 let result = "";
 for (const byte of bytes) {
  value = (value << 8) | byte;
  bits += 8;
  while (bits >= 5) {
   result += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
   bits -= 5;
  }
 }
 if (bits > 0) result += BASE32_ALPHABET[(value << (5 - bits)) & 31];
 return `studio-${result.slice(0, 26)}`;
}

/** The initial policy contains no authored sound and uses the production medium's intent gates. */
export function studioCommissionPolicy(productionId: string, owner: StudioPerson, createdAt: string, input: { readonly medium: "picture" | "audio" }): StudioPolicySnapshot {
 const starter = studioStarterPolicy(productionId, owner, createdAt);
 const gates = input.medium === "picture" ? starter.gates : starter.gates
  .filter((gate) => gate.gate !== "board")
  .map((gate) => gate.gate === "greenlight" ? { ...gate, humanStage: "plan" as const } : gate);
 const checked = validateStudioPolicySnapshot({
  ...starter,
  gates,
  stillAttemptBudget: 6,
  animaticSound: { music: null, effects: [], ambientBeds: [] },
 });
 if (!checked.valid) throw new Error(`the commission policy does not validate: ${JSON.stringify(checked.failures)}`);
 return checked.value;
}

/** Writes the title once; a different title under the same production is a conflict. */
export async function ensureStudioTitle(db: StateDatabase, address: StudioAddress, title: string): Promise<void> {
 const path = studioTitlePath(address.accountId, address.productionId);
 await db.transaction(async (tx) => {
  const stored = await tx.get<Json>(path);
  if (stored === null) {
   tx.create(path, { format: STUDIO_TITLE_FORMAT, title });
   return;
  }
  if (parseStudioTitle(stored) !== title) throw new StudioViewRefused("conflict", "the production already has a different title");
 });
}

/** Adds the completed production to the account index once. */
export async function ensureStudioIndexEntry(db: StateDatabase, accountId: string, productionId: string, createdAt: string): Promise<void> {
 const path = studioIndexPath(accountId);
 await db.transaction(async (tx) => {
  const stored = await tx.get<Json>(path);
  const entries = stored === null ? [] : [...parseStudioIndex(stored)];
  if (entries.some((entry) => entry.productionId === productionId)) return;
  tx.set(path, { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [...entries, { productionId, createdAt }] });
 });
}

function sameCommission(a: StudioCommission, b: StudioCommission): boolean {
 return a.productionId === b.productionId && a.title === b.title && a.form === b.form && a.medium === b.medium
  && a.story === b.story && a.container === b.container && a.ask === b.ask && studioDigest(a.createdBy) === studioDigest(b.createdBy);
}

function conflict(): never {
 throw new StudioViewRefused("conflict", "the create token already names a different production");
}

/**
 * Fences the commission against the production's own creation transaction. The production, policy,
 * budget and commission either all commit together or none do, including when another request races.
 */
function commissionFence(db: StateDatabase, address: StudioAddress, commission: StudioCommission): StateDatabase {
 let first = true;
 return {
  get: <T>(path: string) => db.get<T>(path),
  listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
  transaction: async <T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> => {
   if (!first) return db.transaction(body);
   const result = await db.transaction(async (tx) => {
    const stored = await readStudioCommission(tx, address);
    const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
    if (stored === null && production !== null) conflict();
    if (stored !== null && (!sameCommission(stored, commission) || production === null)) conflict();
    const committed = await body(tx);
    if (stored === null) tx.create(studioCommissionPath(address), { format: STUDIO_COMMISSION_FORMAT, commission });
    return committed;
   });
   first = false;
   return result;
  },
 };
}

async function completed(db: StateDatabase, address: StudioAddress, title: string): Promise<boolean> {
 const stored = await db.get<Json>(studioIndexPath(address.accountId));
 if (stored === null || !parseStudioIndex(stored).some((entry) => entry.productionId === address.productionId)) return false;
 const storedTitle = await db.get<Json>(studioTitlePath(address.accountId, address.productionId));
 if (storedTitle === null || parseStudioTitle(storedTitle) !== title) throw new Error("the production index and title disagree");
 return true;
}

/** Creates the immutable commission under the authenticated account, or replays the same creation. */
export async function createStudioCommission(rt: StudioRuntime, input: CreateStudioCommissionInput): Promise<{ readonly productionId: string }> {
 if (input.person.kind !== "person" || input.person.accountId !== input.accountId) throw new StudioViewRefused("forbidden", "only the account's own person creates its productions");
 if (typeof input.title !== "string" || !input.title.trim() || Buffer.byteLength(input.title.trim(), "utf8") > 200) throw new StudioViewRefused("invalid_input", "a title is 1 to 200 bytes");
 if (typeof input.createToken !== "string" || !input.createToken || Buffer.byteLength(input.createToken, "utf8") > 200) throw new StudioViewRefused("invalid_input", "a create token is 1 to 200 bytes");
 if (input.form === "podcast" && input.medium === "picture") throw new StudioViewRefused("invalid_input", "A podcast is sound only.");
 const productionId = studioProductionIdOf(input.accountId, input.createToken);
 const address = { accountId: input.accountId, productionId };
 const clock = rt.clock ?? Date.now;
 const now = clock();
 if (!Number.isSafeInteger(now) || now < 0) throw new Error("invalid server clock");
 const candidate = validateStudioCommission({
  schemaVersion: 1, productionId, title: input.title.trim(), form: input.form, medium: input.medium, story: input.story,
  container: input.form === "film" || input.form === "commercial" ? "standalone" : "episode",
  ask: input.ask, createdAt: new Date(now).toISOString(), createdBy: input.person,
 });
 if (!candidate.valid) throw new StudioViewRefused("invalid_input", "the commission is invalid");
 let commission = candidate.value;
 const snapshot = await rt.db.transaction(async (tx) => ({
  commission: await readStudioCommission(tx, address),
  production: await tx.get<Production>(hostedProductionPath(address.accountId, productionId)),
 }));
 let stored = snapshot.commission;
 const existing = snapshot.production;
 if (stored === null && existing !== null) {
  if (!isStudioState(existing.state)) throw new StudioViewRefused("not_studio", "the production id belongs to another kind of production");
  conflict();
 }
 if (stored !== null) {
  if (!sameCommission(stored, commission) || existing === null) conflict();
  commission = stored;
  if (await completed(rt.db, address, commission.title)) return { productionId };
 }
 const catalog = loadProviderCatalog();
 const routing = defaultClassRoutingRecords({ productionId, catalog: (operationClass) => catalog.forClass(operationClass) });
 const create = () => commissionStudioProduction(commissionFence(rt.db, address, commission), {
  accountId: address.accountId, productionId, budgetLimitMicros: 0,
  policy: studioCommissionPolicy(productionId, input.person, commission.createdAt, { medium: commission.medium }),
  classRouting: routing.records,
 }, { clock });
 try {
  await create();
 } catch (error) {
  if (!(error instanceof StateConflict)) throw error;
  // Another identical create may have won with a different server timestamp.
  stored = await readStudioCommission(rt.db, address);
  if (stored === null || !sameCommission(stored, commission) || stored.createdAt === commission.createdAt) conflict();
  commission = stored;
  try { await create(); } catch (retryError) {
   if (retryError instanceof StateConflict) conflict();
   throw retryError;
  }
 }
 await ensureStudioTitle(rt.db, address, commission.title);
 await afterStudioAct(rt, address, { kind: "commission" });
 await ensureStudioIndexEntry(rt.db, address.accountId, productionId, commission.createdAt);
 return { productionId };
}
