/**
 * The studio service facade (Phase D slice B11, milestones M1 to M4): the functions the studio server calls, over the
 * starter (starter.ts), the views (views.ts), the greenlight (greenlight.ts) and the loop (loop.ts). M1 exports `createStudioProduction`, `studioHomeItem`,
 * `studioHomeList`, `studioNewView`, `studioPagesView` and `studioProductionIdOf`. M2 adds `studioRequestChange`,
 * `studioProposalView`, `studioAcceptProposal`, `studioRejectProposal`, `studioKeysView` and `studioLimitsView`. M3 adds
 * `studioAgentsView`. M4 adds `studioGreenlightView`, `studioPrepareGreenlight` and `studioRecordGreenlight`. Create and accept advance the intent after their writes. isolation.test.ts and front-door.test.ts pin this list.
 *
 * Every call that names a production refuses an outbox-v2 production before it reads a view or writes a record. The
 * import closure of this module excludes admission.ts, generation.ts and every media transport: a studio production is
 * only ever created, shown and read here.
 */
import { createHash } from "node:crypto";
import type { IsProvenPredicate } from "../../../../core/src/measurability.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import { hostedProductionPath, type Json, type Production, type StateDatabase } from "../production-state.ts";
import type { StudioAssertionVerifier, StudioChangeInterpreter, StudioPerson } from "./contract.ts";
import type { StudioAddress, StudioClockOptions } from "./controller-core.ts";
import { recompileStudioPlan } from "./controller.ts";
import { isStudioState } from "./kind.ts";
import { seedStudioStarter } from "./starter.ts";
import { acceptStudioProposal, loadStudioProposal, rejectStudioProposal, requestStudioChange, studioProposalPreview, type DecideStudioProposalInput, type RequestStudioChangeInput, type RequestStudioChangeResult } from "./change.ts";
import { advanceStudio } from "./loop.ts";
import { prepareStudioGreenlight, recordStudioGreenlight, type PrepareStudioGreenlightInput, type PreparedStudioGreenlight } from "./greenlight.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import {
 parseStudioIndex,
 parseStudioTitle,
 readStudioHomeItem,
 readStudioHomeList,
 readStudioKeysView,
 readStudioLimitsView,
 readStudioPagesView,
 studioAgentsViewOf,
 StudioViewRefused,
 STUDIO_PRODUCTION_INDEX_FORMAT,
 STUDIO_TITLE_FORMAT,
 studioIndexPath,
 studioProposalViewOf,
 studioTitlePath,
 type StudioAgentGrant,
 type StudioAgentsView,
 type StudioHomeItem,
 type StudioHomeList,
 type StudioKeysView,
 type StudioLimitsView,
 type StudioPagesView,
 type StudioProposalView,
 type StudioReads,
} from "./views.ts";
import { readStudioGreenlightScreen, studioProductionOf, type StudioGreenlightScreen } from "./views.ts";

export { studioNewView } from "./views.ts";
export type { StudioAgentGrant, StudioAgentsView, StudioHomeItem, StudioHomeList, StudioKeysView, StudioLimitsView, StudioNewView, StudioPagesView, StudioProposalView } from "./views.ts";
export type { StudioDeciderView, StudioGreenlightCard, StudioGreenlightDecisionView, StudioGreenlightRow, StudioGreenlightScreen, StudioGreenlightState, StudioShownDocument } from "./views.ts";
export type { PreparedStudioGreenlight, PrepareStudioGreenlightInput } from "./greenlight.ts";

/**
 * The runtime the server builds once per process (spec section 5). `interpreter` is the hosted change interpreter, or null
 * when Change is unavailable. `isProven`, the lease fields and `release` are the loop's (loop.ts): create and accept advance
 * the intent with them.
 */
export interface StudioRuntime {
 readonly db: StateDatabase;
 readonly clock?: () => number;
 readonly leaseMs: number;
 readonly maxClockSkewMs: number;
 readonly isProven: IsProvenPredicate;
 /** Null means Change is unavailable for this account. */
 readonly interpreter: StudioChangeInterpreter | null;
 /** The gate release the bindings read. Absent: the generated release (release-data.ts). */
 readonly release?: StudioGateRelease;
}

/** The options a view call takes: the account's agent grants, which the server reads (oauth.ts listAgentGrants). */
export interface StudioViewOptions {
 readonly agentGrants?: readonly StudioAgentGrant[];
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
 await advanceIntent(rt, address);
 return { productionId };
}

/** The studio home row of one production. Refuses an outbox-v2 production. */
export async function studioHomeItem(rt: StudioRuntime, address: StudioAddress, options: StudioViewOptions = {}): Promise<StudioHomeItem> {
 return readStudioHomeItem(rt.db, address, readsOf(rt, options));
}

/** The studio home list of an account, newest first. Lists only the account's studio productions. */
export async function studioHomeList(rt: StudioRuntime, accountId: string, options: StudioViewOptions = {}): Promise<StudioHomeList> {
 return readStudioHomeList(rt.db, accountId, readsOf(rt, options));
}

/** The pages screen of one production for a signed-in person. Refuses an outbox-v2 production and another account's person. */
export async function studioPagesView(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, options: StudioViewOptions = {}): Promise<StudioPagesView> {
 return readStudioPagesView(rt.db, address, person, { interpreter: rt.interpreter !== null, reads: readsOf(rt, options) });
}

/** The gate release and the account's grants a view reads. The release is the runtime's, else the generated release. */
function readsOf(rt: StudioRuntime, options: StudioViewOptions): StudioReads {
 return { release: rt.release ?? STUDIO_GATE_RELEASE, agentGrants: options.agentGrants ?? [] };
}

/** Advances the production's intent after a write (loop.ts): the plan and board instruments run, and the agent assessment is enqueued. */
async function advanceIntent(rt: StudioRuntime, address: StudioAddress): Promise<void> {
 await advanceStudio(rt.db, address, { isProven: rt.isProven, clock: rt.clock, release: rt.release ?? STUDIO_GATE_RELEASE, leaseMs: rt.leaseMs, maxClockSkewMs: rt.maxClockSkewMs });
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

/** Requests a change to the script at a revision the person saw (L78 to L82). A held interpretation returns its hold and writes nothing. */
export async function studioRequestChange(rt: StudioRuntime, address: StudioAddress, input: RequestStudioChangeInput): Promise<RequestStudioChangeResult> {
 return requestStudioChange(rt, address, input);
}

/** The proposal screen (screen 8) for a signed-in person. Reads the record, the current revisions and the operations; writes nothing. */
export async function studioProposalView(
 rt: StudioRuntime,
 address: StudioAddress,
 input: { readonly person: StudioPerson; readonly proposalId: string; readonly readingId?: string; readonly release?: StudioGateRelease | null },
): Promise<StudioProposalView> {
 const record = await loadStudioProposal(rt.db, address, input.proposalId);
 if (record === null) throw new StudioViewRefused("not_found", "proposal not found");
 const preview = await studioProposalPreview(rt, address, input);
 return studioProposalViewOf(preview, record);
}

/** Accepts a proposal (L59). A replay returns the revision it wrote. */
export async function studioAcceptProposal(rt: StudioRuntime, address: StudioAddress, input: DecideStudioProposalInput): Promise<{ readonly revision: number }> {
 const accepted = await acceptStudioProposal(rt, address, input);
 await advanceIntent(rt, address);
 return accepted;
}

/** Rejects a proposal. It writes only the decision marker. */
export async function studioRejectProposal(rt: StudioRuntime, address: StudioAddress, input: DecideStudioProposalInput & { readonly reason?: string }): Promise<void> {
 return rejectStudioProposal(rt, address, input);
}

/** The keys screen of a signed-in person's account. Records only: no key, no digest of a key, no write. */
export async function studioKeysView(rt: StudioRuntime, person: StudioPerson): Promise<StudioKeysView> {
 return readStudioKeysView(rt.db, accountOf(person));
}

/** The limits screen of a signed-in person's account. Records only: no write. */
export async function studioLimitsView(rt: StudioRuntime, person: StudioPerson): Promise<StudioLimitsView> {
 return readStudioLimitsView(rt.db, accountOf(person));
}

/** The Connected agents screen (screen 10) of a signed-in person's account. Reads nothing: the server passes the account's grants. */
export function studioAgentsView(person: StudioPerson, grants: readonly StudioAgentGrant[]): StudioAgentsView {
 accountOf(person);
 return studioAgentsViewOf(grants);
}

function accountOf(person: StudioPerson): string {
 if (person.kind !== "person") throw new StudioViewRefused("forbidden", "only a person of the account sees its keys and limits");
 return person.accountId;
}

/** The greenlight screen (screen 11) for a signed-in person. Reads the gates, the board card and the decision; writes nothing. */
export async function studioGreenlightView(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, options: StudioViewOptions = {}): Promise<StudioGreenlightScreen> {
 return readStudioGreenlightScreen(rt.db, address, person, readsOf(rt, options));
}

/** The input a passkey decision is prepared with: the person, the viewing digest the screen showed, and the decision (approve by default; a reject carries its reason). */
export interface StudioPrepareGreenlightInput {
 readonly person: StudioPerson;
 /** The `viewDigest` of the screen the person was shown. The server refuses view_changed when the live view differs. */
 readonly viewDigest: string;
 readonly decision?: PrepareStudioGreenlightInput["decision"];
}

/** Prepares the passkey challenge of one greenlight decision (L55, L56). It refuses, writing nothing, the cases greenlight.ts lists. */
export async function studioPrepareGreenlight(rt: StudioRuntime, address: StudioAddress, input: StudioPrepareGreenlightInput): Promise<PreparedStudioGreenlight> {
 await assertStudioPerson(rt.db, address, input.person);
 const clock: StudioClockOptions = rt.clock === undefined ? {} : { clock: rt.clock };
 return prepareStudioGreenlight(rt.db, address, { actor: input.person, release: rt.release ?? STUDIO_GATE_RELEASE, viewingDigest: input.viewDigest, ...(input.decision === undefined ? {} : { decision: input.decision }) }, clock);
}

/** The input a passkey response is recorded with: the person, the challenge and the browser's response. */
export interface StudioRecordGreenlightInput {
 readonly person: StudioPerson;
 readonly challengeId: string;
 /** The passkey response. The verifier decides what it must name. */
 readonly response: Json;
}

/** Records one passkey response to a greenlight challenge with the injected verifier (L55, L56). The decision is written once, or nothing is. */
export async function studioRecordGreenlight(rt: StudioRuntime, address: StudioAddress, input: StudioRecordGreenlightInput, options: { readonly verifier: StudioAssertionVerifier }): Promise<{ readonly decisionIds: readonly string[] }> {
 await assertStudioPerson(rt.db, address, input.person);
 const clock: StudioClockOptions = rt.clock === undefined ? {} : { clock: rt.clock };
 const decisions = await recordStudioGreenlight(rt.db, address, { challengeId: input.challengeId, actor: input.person, response: input.response }, { verifier: options.verifier, release: rt.release ?? STUDIO_GATE_RELEASE, ...clock });
 return { decisionIds: decisions.map((decision) => decision.id) };
}

/** Refuses an outbox-v2 or missing production, and a person outside its account, before any read or write. */
async function assertStudioPerson(db: StateDatabase, address: StudioAddress, person: StudioPerson): Promise<void> {
 await studioProductionOf(db, address);
 if (person.accountId !== address.accountId) throw new StudioViewRefused("not_found", "studio production not found");
}

