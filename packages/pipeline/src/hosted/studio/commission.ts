import { createHash } from "node:crypto";
import { defaultClassRoutingRecords } from "../../../../core/src/default-class-routing.ts";
import { routingArtifactId } from "../../../../core/src/routing-record.ts";
import { validateStudioCommission, type StudioCommission } from "../../../../core/src/studio/commission.ts";
import { briefSchema, type Brief } from "../../../../core/src/studio/documents/brief.ts";
import { studioPlacementFormAllowed, studioProjectChain, type StudioProjects } from "../../../../core/src/studio/projects.ts";
import { studioMediumSchema, type StudioMedium } from "../../../../core/src/studio/common.ts";
import type { StudioCheckConfirmationRef, StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import { validateStudioPolicySnapshot, type StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import { hostedProductionPath, StateConflict, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { loadProviderCatalog } from "../provider-catalog.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import { afterStudioAct } from "./after-act.ts";
import { loadStudioArtifacts } from "./artifact-store.ts";
import { STUDIO_AUDIO_INTENT_GATE_RECORDS } from "./audio/policy.ts";
import { postCutoverCreateReceipt, writeStudioChangeSendReadiness, type StudioChangeSendReadiness } from "./change-send-index.ts";
import { readStudioCommission, studioCommissionPath, type StudioCommissionRecord } from "./commission-store.ts";
import { studioDigest, studioPolicyPath, type StudioPerson, type StudioRuntime } from "./contract.ts";
import { loadStudioCheckCalls, studioCheckArming, type StudioJudgeCatalogOffer } from "./control-standing.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioEvidenceNode } from "./dependency-graph.ts";
import { STUDIO_COMMISSION_FORMAT, isStudioState } from "./kind.ts";
import { commissionStudioProduction } from "./production.ts";
import { STUDIO_PRODUCE_STILL_ATTEMPT_BUDGET, studioProducePolicyGates, type StudioProduceConfirmations } from "./production-policy.ts";
import { calculateStudioPlacement, parseStudioPlacementChoice, placeStudioProduction, readStudioProjectChoices, readStudioProjects, StudioProjectRefused, studioNearestContinuity, studioProjectsPath, type StudioPlacementChoice } from "./projects.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { studioStarterPolicy } from "./starter.ts";
import { parseStudioTitle, STUDIO_TITLE_FORMAT, studioTitlePath } from "./title.ts";
import { parseStudioIndex, STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "./production-index.ts";
import { readStudioListedProductions } from "./production-listing.ts";
import { StudioViewRefused } from "./views.ts";

export interface CreateStudioCommissionInput {
 readonly accountId: string;
 readonly person: StudioPerson;
 readonly title: string;
 readonly createToken: string;
 readonly form: string;
 readonly medium: string;
 readonly story: string;
 readonly ask: string;
 readonly choice: StudioPlacementChoice;
}

/** A create token was already bound to different commission input or a different placement. */
export class StudioCommissionMismatch extends StudioViewRefused {
 constructor() {
  super("conflict", "the create token already names a different production");
  this.name = "StudioCommissionMismatch";
 }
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

/** Build the immutable initial policy from the released policy suppliers. */
export function studioCommissionPolicy(productionId: string, owner: StudioPerson, createdAt: string, input: {
 readonly medium: "picture" | "audio";
 readonly release: StudioGateRelease;
 readonly confirmed: StudioProduceConfirmations;
}): StudioPolicySnapshot {
 const starter = studioStarterPolicy(productionId, owner, createdAt);
 const intentGates = input.medium === "picture" ? starter.gates.filter((gate) => gate.station === "intent") : STUDIO_AUDIO_INTENT_GATE_RECORDS;
 const checked = validateStudioPolicySnapshot({
  ...starter,
  gates: [...intentGates, ...studioProducePolicyGates(input)],
  stillAttemptBudget: STUDIO_PRODUCE_STILL_ATTEMPT_BUDGET,
  animaticSound: { music: null, effects: [], ambientBeds: [] },
 });
 if (!checked.valid) throw new Error(`the commission policy does not validate: ${JSON.stringify(checked.failures)}`);
 return checked.value;
}

/** Only accepted, release-bound control calls can select an agent for the take round. */
export async function studioProduceConfirmations(db: StateDatabase, release: StudioGateRelease, catalog: readonly StudioJudgeCatalogOffer[]): Promise<StudioProduceConfirmations> {
 const calls = await loadStudioCheckCalls(db, release, catalog);
 const evidence = STUDIO_DEPENDENCY_GRAPH().evidence as unknown as readonly StudioEvidenceNode[];
 const confirmed: Partial<Record<"cel_animation" | "photoreal", StudioCheckConfirmationRef>> = {};
 for (const medium of ["cel_animation", "photoreal"] as const) {
  const node = evidence.find((entry) => entry.instrument === "produce-assessment" && entry.media.includes(medium));
  if (node === undefined) throw new StateValueIntegrityError(`the production assessment has no ${medium} graph node`);
  const armed = studioCheckArming({ node, medium, release, confirmed: calls, catalog });
  if (armed !== null) confirmed[medium] = armed.confirmation;
 }
 return confirmed;
}

/** The medium and story a new production starts from, read from its nearest sibling (see siblingDefaultsOf). */
export interface StudioSiblingDefaults {
 readonly picture: StudioMedium;
 readonly story: Brief["story"];
}

/**
 * The real account hierarchy and form choices for the New production page. With the place it opens in, it also gives that
 * place's sibling defaults; the place must be one of the person's own projects.
 */
export async function studioNewProductionChoices(rt: StudioRuntime, person: StudioPerson, part: string | null = null) {
 const projects = await readStudioProjects(rt.db, person.accountId);
 const choices = readStudioProjectChoices(projects);
 const forms = briefSchema.shape.form.options;
 return {
  ...choices,
  formsByContinuity: {
   series: forms.filter((form) => studioPlacementFormAllowed(form, "series") === null),
   campaign: forms.filter((form) => studioPlacementFormAllowed(form, "campaign") === null),
   none: forms.filter((form) => studioPlacementFormAllowed(form, null) === null),
  },
  siblingDefaults: part === null ? null : await siblingDefaultsOf(rt.db, person.accountId, projects, part),
 };
}

/**
 * The earliest listed production that New production made in the place's nearest series (an episode) or campaign (a piece).
 * Only this account's projects, placements and commissions are read. A place outside the account, or one with no series or
 * campaign above it, has no sibling, so nothing from another account can reach the form.
 */
async function siblingDefaultsOf(db: StateDatabase, accountId: string, projects: StudioProjects, projectId: string): Promise<StudioSiblingDefaults | null> {
 if (!projects.projects.some((project) => project.projectId === projectId)) return null;
 const continuity = studioNearestContinuity(studioProjectChain(projects, projectId));
 if (continuity === null) return null;
 const placedIn = new Map(projects.placements.map((entry) => [entry.productionId, entry.projectId]));
 for (const entry of [...await readStudioListedProductions(db, accountId)].reverse()) {
  const place = placedIn.get(entry.productionId);
  if (place === undefined || studioNearestContinuity(studioProjectChain(projects, place))?.projectId !== continuity.projectId) continue;
  const commission = await readStudioCommission(db, { accountId, productionId: entry.productionId });
  if (commission === null || (continuity.kind === "series" && commission.form !== "episodic" && commission.form !== "podcast")) continue;
  const picture = studioMediumSchema.safeParse(commission.medium);
  const story = briefSchema.shape.story.safeParse(commission.story);
  if (picture.success && story.success) return { picture: picture.data, story: story.data };
 }
 return null;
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

type CommissionEnvelope = {
 readonly commission: StudioCommission;
 readonly createChoiceDigest: string | null;
};

type BoundCommissionRecord = StudioCommissionRecord & { readonly createChoiceDigest: string };

async function readCommissionEnvelope(reader: StudioReader, address: StudioAddress): Promise<CommissionEnvelope | null> {
 const commission = await readStudioCommission(reader, address);
 if (commission === null) return null;
 if (commission.createdBy.accountId !== address.accountId) throw new StateValueIntegrityError("the commission belongs to another account");
 const value = await reader.get<unknown>(studioCommissionPath(address));
 if (value === null || typeof value !== "object" || Array.isArray(value)) throw new StateValueIntegrityError("the commission envelope is invalid");
 if (!Object.hasOwn(value, "createChoiceDigest")) return { commission, createChoiceDigest: null };
 const digest: unknown = Reflect.get(value, "createChoiceDigest");
 if (typeof digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(digest)) throw new StateValueIntegrityError("the commission choice digest is invalid");
 return { commission, createChoiceDigest: digest };
}

function sameCommissionInput(a: StudioCommission, b: StudioCommission): boolean {
 return a.productionId === b.productionId && a.title === b.title && a.form === b.form && a.medium === b.medium
  && a.story === b.story && a.ask === b.ask && a.createdBy.accountId === b.createdBy.accountId;
}

function choiceDigest(address: StudioAddress, commission: StudioCommission, choice: StudioPlacementChoice): string {
 const parent = choice.part === null ? choice.client : "newProject" in choice.part
  ? choice.part.newProject.parent === "client" ? choice.client : choice.part.newProject.parent
  : choice.part;
 return studioDigest({ schema: "studio-create-choice-v1", productionId: address.productionId, form: commission.form, choice, effectiveParent: parent });
}

function conflict(): never {
 throw new StudioViewRefused("conflict", "the create token already names a different production");
}

function mismatch(): never {
 throw new StudioCommissionMismatch();
}

function preflightPlacement(projects: unknown, address: StudioAddress, commission: StudioCommission, choice: StudioPlacementChoice, at: number, replay: boolean) {
 try {
  return calculateStudioPlacement(projects, address, commission.createdBy, choice, commission.form, { clock: () => at });
 } catch (error) {
  if (replay && error instanceof StudioProjectRefused && error.code === "already_placed") mismatch();
  throw error;
 }
}

/** Fence the choice with production, budget, policy and commission in their first transaction. A new production's readiness receipt commits there too. */
function commissionFence(db: StateDatabase, address: StudioAddress, commission: StudioCommission, choice: StudioPlacementChoice, digest: string, at: number, receipt: StudioChangeSendReadiness | null): StateDatabase {
 let first = true;
 return {
  get: <T>(path: string) => db.get<T>(path),
  listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
  transaction: async <T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> => {
   if (!first) return db.transaction(body);
   const result = await db.transaction(async (tx) => {
    const stored = await readCommissionEnvelope(tx, address);
    const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
    const projects = await tx.get<unknown>(studioProjectsPath(address.accountId));
    if (stored === null && production !== null) conflict();
    if (stored !== null && (production === null || stored.createChoiceDigest === null)) conflict();
    if (stored !== null && (stored.createChoiceDigest !== digest || !sameCommissionInput(stored.commission, commission))) mismatch();
    if (stored !== null && stored.commission.container !== commission.container) conflict();
    if (stored !== null && stored.commission.createdAt !== commission.createdAt) throw new StateConflict("the commission was created concurrently");
    const placement = preflightPlacement(projects, address, commission, choice, at, stored !== null);
    const continuity = studioNearestContinuity(studioProjectChain(placement.projects, placement.placement.projectId));
    const container = continuity?.kind === "series" ? "episode" : continuity?.kind === "campaign" ? "campaign" : "standalone";
    if (container !== commission.container) conflict();
    const committed = await body(tx);
    if (stored === null) {
     tx.create<BoundCommissionRecord>(studioCommissionPath(address), { format: STUDIO_COMMISSION_FORMAT, commission, createChoiceDigest: digest });
     // The receipt commits with the production, so a production this process creates is never without one.
     if (receipt !== null) writeStudioChangeSendReadiness(tx, address, receipt);
    }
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

/** Creates the immutable commission under the authenticated account, or resumes the same creation. */
export async function createStudioCommission(rt: StudioRuntime, input: CreateStudioCommissionInput): Promise<{ readonly productionId: string }> {
 if (input.person.kind !== "person" || input.person.accountId !== input.accountId) throw new StudioViewRefused("forbidden", "only the account's own person creates its productions");
 if (typeof input.title !== "string" || !input.title.trim() || Buffer.byteLength(input.title.trim(), "utf8") > 200) throw new StudioViewRefused("invalid_input", "a title is 1 to 200 bytes");
 if (typeof input.createToken !== "string" || !input.createToken || Buffer.byteLength(input.createToken, "utf8") > 200) throw new StudioViewRefused("invalid_input", "a create token is 1 to 200 bytes");
 if (input.form === "podcast" && input.medium === "picture") throw new StudioViewRefused("invalid_input", "A podcast is sound only.");
 const productionId = studioProductionIdOf(input.accountId, input.createToken);
 const address = { accountId: input.accountId, productionId };
 const now = (rt.clock ?? Date.now)();
 if (!Number.isSafeInteger(now) || now < 0 || !Number.isFinite(new Date(now).getTime())) throw new Error("invalid server clock");
 const candidate = validateStudioCommission({
  schemaVersion: 1, productionId, title: input.title.trim(), form: input.form, medium: input.medium, story: input.story,
  container: input.form === "film" || input.form === "commercial" ? "standalone" : "episode",
  ask: input.ask, createdAt: new Date(now).toISOString(), createdBy: input.person,
 });
 if (!candidate.valid) throw new StudioViewRefused("invalid_input", "the commission is invalid");
 const choice = parseStudioPlacementChoice(input.choice);
 const digest = choiceDigest(address, candidate.value, choice);

 for (let attempt = 0; attempt < 3; attempt++) {
  const snapshot = await rt.db.transaction(async (tx) => ({
   envelope: await readCommissionEnvelope(tx, address),
   production: await tx.get<Production>(hostedProductionPath(address.accountId, productionId)),
  }));
  const { envelope, production } = snapshot;
  if (production !== null && !isStudioState(production.state)) throw new StudioViewRefused("not_studio", "the production id belongs to another kind of production");
  if ((envelope === null) !== (production === null)) conflict();
  if (envelope !== null && (!sameCommissionInput(envelope.commission, candidate.value)
   || (envelope.createChoiceDigest !== null && envelope.createChoiceDigest !== digest))) mismatch();
  const isComplete = envelope !== null && await completed(rt.db, address, envelope.commission.title);
  if (envelope !== null && envelope.createChoiceDigest === null && !isComplete) conflict();

  const originalAt = envelope === null ? now : Date.parse(envelope.commission.createdAt);
  if (!Number.isSafeInteger(originalAt) || originalAt < 0) throw new StateValueIntegrityError("the commission timestamp is invalid");
  const clock = () => originalAt;
  // Only the process that creates a production writes its receipt. A creation an earlier revision began has none, and the operator's inventory covers it.
  const receipt = envelope === null && rt.identity !== undefined ? postCutoverCreateReceipt(rt.identity.sourceRevision, originalAt) : null;
  const projects = await rt.db.get<unknown>(studioProjectsPath(address.accountId));
  const placement = preflightPlacement(projects, address, candidate.value, choice, originalAt, envelope !== null);
  if (isComplete && placement.changed) throw new StateValueIntegrityError("the listed production has no matching project placement");
  const continuity = studioNearestContinuity(studioProjectChain(placement.projects, placement.placement.projectId));
  const container = continuity?.kind === "series" ? "episode" : continuity?.kind === "campaign" ? "campaign" : "standalone";
  const checked = validateStudioCommission({ ...candidate.value, container });
  if (!checked.valid) throw new StudioViewRefused("invalid_input", "the commission is invalid");
  if (envelope !== null && envelope.commission.container !== container) conflict();
  const commission = envelope?.commission ?? checked.value;
  if (isComplete) return { productionId };

  const storedPolicy = await rt.db.get<unknown>(studioPolicyPath(address.accountId, productionId, 1));
  let policy: StudioPolicySnapshot;
  if (storedPolicy === null) {
   if (envelope !== null) throw new StateValueIntegrityError("the commission policy is missing");
   const release = rt.release ?? STUDIO_GATE_RELEASE();
   const confirmed = await studioProduceConfirmations(rt.db, release, rt.catalog ?? []);
   policy = studioCommissionPolicy(productionId, input.person, commission.createdAt, { medium: commission.medium, release, confirmed });
  } else {
   const validated = validateStudioPolicySnapshot(storedPolicy);
   if (!validated.valid || validated.value.productionId !== productionId || validated.value.version !== 1) {
    throw new StateValueIntegrityError("the commission policy is invalid");
   }
   policy = validated.value;
  }
  const catalog = rt.catalog ?? loadProviderCatalog().entries;
  const defaults = defaultClassRoutingRecords({ productionId, catalog });
  const routes = new Map<string, unknown>(defaults.records.map((record) => [routingArtifactId(record.scope), record]));
  for (const artifact of await loadStudioArtifacts(rt.db, address)) {
   if (artifact.type !== "routing" || !artifact.artifactId.startsWith("routing/class/")) continue;
   if (artifact.content === null) throw new StateValueIntegrityError("a class routing record has no content");
   routes.set(artifact.artifactId, artifact.content);
  }
  try {
   await commissionStudioProduction(commissionFence(rt.db, address, commission, choice, digest, originalAt, receipt), {
    accountId: address.accountId, productionId, budgetLimitMicros: 0, policy, classRouting: [...routes.values()],
   }, { clock });
  } catch (error) {
   if (!(error instanceof StateConflict)) throw error;
   if (attempt === 2) conflict();
   continue;
  }
  await ensureStudioTitle(rt.db, address, commission.title);
  await placeStudioProduction(rt.db, address, input.person, choice, commission.form, { clock });
  await afterStudioAct(rt, address, { kind: "commission" });
  await ensureStudioIndexEntry(rt.db, address.accountId, productionId, commission.createdAt);
  return { productionId };
 }
 throw new StateValueIntegrityError("the commission retry did not settle");
}
