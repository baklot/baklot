/**
 * The studio service facade (Phase D slice B11, milestone M1): the functions the studio server calls, over the starter
 * (starter.ts) and the views (views.ts). M1 exports `createStudioProduction`, `studioHomeItem`, `studioHomeList`,
 * `studioNewView`, `studioPagesView` and `studioProductionIdOf`. Later milestones add exports; isolation.test.ts and
 * front-door.test.ts pin this list.
 *
 * Every call that names a production refuses an outbox-v2 production before it reads a view or writes a record. The
 * import closure of this module excludes admission.ts, generation.ts and every media transport: a studio production is
 * only ever created, shown and read here.
 */
import { createHash } from "node:crypto";
import type { IsProvenPredicate } from "../../../../core/src/measurability.ts";
import { hostedProductionPath, type Json, type Production, type StateDatabase } from "../production-state.ts";
import type { StudioChangeInterpreter, StudioPerson } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { recompileStudioPlan } from "./controller.ts";
import { isStudioState } from "./kind.ts";
import { seedStudioStarter } from "./starter.ts";
import {
 parseStudioIndex,
 parseStudioTitle,
 readStudioHomeItem,
 readStudioHomeList,
 readStudioPagesView,
 StudioViewRefused,
 STUDIO_PRODUCTION_INDEX_FORMAT,
 STUDIO_TITLE_FORMAT,
 studioIndexPath,
 studioTitlePath,
 type StudioHomeItem,
 type StudioHomeList,
 type StudioPagesView,
} from "./views.ts";

export { studioNewView } from "./views.ts";
export type { StudioHomeItem, StudioHomeList, StudioNewView, StudioPagesView } from "./views.ts";

/**
 * The runtime the server builds once per process (spec section 5). M1 reads the database and the clock, and the change
 * interpreter slot is null until M2. `isProven` and the lease fields are carried for M2's controller and unused here.
 */
export interface StudioRuntime {
 readonly db: StateDatabase;
 readonly clock?: () => number;
 readonly leaseMs: number;
 readonly maxClockSkewMs: number;
 readonly isProven: IsProvenPredicate;
 /** Null means Change is unavailable for this account. */
 readonly interpreter: StudioChangeInterpreter | null;
}

export interface CreateStudioProductionInput {
 /** The account the production belongs to. Opaque; minted by the identity layer, never read from the request body. */
 readonly accountId: string;
 /** The person who creates it. Must hold the account. */
 readonly person: StudioPerson;
 /** The title the create form carries. Trimmed; 1 to 200 bytes. */
 readonly title: string;
 /** A random value the create form carries, so a double submit replays to the same production. 1 to 200 bytes. */
 readonly createToken: string;
}

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/**
 * The production id of a create: `studio-` plus the first 26 base32 characters of sha256(accountId, newline, createToken)
 * (decision L43). The same account and token always name the same production.
 */
export function studioProductionIdOf(accountId: string, createToken: string): string {
 const digest = createHash("sha256").update(`${accountId}\n${createToken}`, "utf8").digest();
 return `studio-${base32(digest).slice(0, 26)}`;
}

/**
 * Creates the studio production from the starter (L42 to L46), or replays a create with the same account and token. Writes
 * the starter, then the title and the account's index entry; a replay writes nothing it has already written. Refuses an
 * outbox-v2 production with the same id, a title that differs from the stored one, and a person outside the account.
 */
export async function createStudioProduction(rt: StudioRuntime, input: CreateStudioProductionInput): Promise<{ readonly productionId: string }> {
 const title = input.title.trim();
 if (!boundedText(title)) throw new StudioViewRefused("invalid_input", "a title is 1 to 200 bytes");
 if (!boundedText(input.createToken)) throw new StudioViewRefused("invalid_input", "a create token is 1 to 200 bytes");
 if (input.person.accountId !== input.accountId) throw new StudioViewRefused("forbidden", "only the account's own person creates its productions");
 const productionId = studioProductionIdOf(input.accountId, input.createToken);
 const address: StudioAddress = { accountId: input.accountId, productionId };
 const existing = await rt.db.get<Production>(hostedProductionPath(input.accountId, productionId));
 if (existing !== null && !isStudioState(existing.state)) throw new StudioViewRefused("not_studio", "the production id belongs to another kind of production");
 const clock = rt.clock ?? Date.now;
 await seedStudioStarter(rt.db, address, input.person, { clock });
 const compiled = await recompileStudioPlan(rt.db, address, { clock });
 if (compiled.failures.length > 0) throw new StudioViewRefused("conflict", "the starter does not compile");
 await ensureTitle(rt.db, address, title);
 await ensureIndexEntry(rt.db, input.accountId, productionId, new Date(clock()).toISOString());
 return { productionId };
}

/** The studio home row of one production. Refuses an outbox-v2 production. */
export async function studioHomeItem(rt: StudioRuntime, address: StudioAddress): Promise<StudioHomeItem> {
 return readStudioHomeItem(rt.db, address);
}

/** The studio home list of an account, newest first. Lists only the account's studio productions. */
export async function studioHomeList(rt: StudioRuntime, accountId: string): Promise<StudioHomeList> {
 return readStudioHomeList(rt.db, accountId);
}

/** The pages screen of one production for a signed-in person. Refuses an outbox-v2 production and another account's person. */
export async function studioPagesView(rt: StudioRuntime, address: StudioAddress, person: StudioPerson): Promise<StudioPagesView> {
 return readStudioPagesView(rt.db, address, person, { interpreter: rt.interpreter !== null });
}

function boundedText(value: string): boolean {
 return value.length > 0 && Buffer.byteLength(value, "utf8") <= 200;
}

/** Writes the production's title once. A replay with the same title writes nothing; a different one refuses. */
async function ensureTitle(db: StateDatabase, address: StudioAddress, title: string): Promise<void> {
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

/** Appends the production to the account's index once, in creation order. */
async function ensureIndexEntry(db: StateDatabase, accountId: string, productionId: string, createdAt: string): Promise<void> {
 const path = studioIndexPath(accountId);
 await db.transaction(async (tx) => {
  const stored = await tx.get<Json>(path);
  const entries = stored === null ? [] : [...parseStudioIndex(stored)];
  if (entries.some((entry) => entry.productionId === productionId)) return;
  tx.set(path, { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [...entries, { productionId, createdAt }] });
 });
}

function base32(bytes: Uint8Array): string {
 let buffered = 0;
 let bits = 0;
 let out = "";
 for (const byte of bytes) {
  buffered = ((buffered << 8) | byte) & 0xffffff;
  bits += 8;
  while (bits >= 5) {
   out += BASE32_ALPHABET[(buffered >>> (bits - 5)) & 31];
   bits -= 5;
  }
 }
 if (bits > 0) out += BASE32_ALPHABET[(buffered << (5 - bits)) & 31];
 return out;
}
