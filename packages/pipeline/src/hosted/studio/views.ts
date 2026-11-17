/** Read models for production creation, account settings and change proposals. */
import { hostedAccountKey, hostedProductionPath, type Json, type Production, type StateDatabase } from "../production-state.ts";
import type { StudioPerson, StudioProposalRecord } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { isStudioState } from "./kind.ts";
import { STUDIO_STARTER } from "./starter.ts";
import type { ChangeProposal } from "../../../../core/src/studio/change-proposal.ts";
import { operationCapFor, validateOperationClassSettings, type OperationClassSettings } from "../../../../core/src/operation-class-settings.ts";
import { BudgetRepository, type Budget } from "../budget-state.ts";
import { hostedCredentialDocumentId } from "../credential-identity.ts";
import { operationClassSettingsPath } from "../operation-class-settings.ts";
import type { StudioProposalPreview } from "./change.ts";
import { INTERPRETATION_CLASS, PAGES_STATION } from "./interpretation-availability.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { AgentExecutorChoice } from "./agent-executor.ts";
import type { CreativeStation } from "../../../../core/src/studio/common.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { changeScopeOf } from "./change-scope.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { studioDayMonth, studioMoney, type StudioLineLink } from "./stage-view.ts";

/** `format` of a production's title record at `<production>/title/current`. */
export const STUDIO_TITLE_FORMAT = "studio-title-v1";
/** `format` of an account's production index at `hostedAccounts/<acct>/studioProductions/index`, oldest first. */
export const STUDIO_PRODUCTION_INDEX_FORMAT = "studio-production-index-v1";

const SCRIPT_ARTIFACT = "script";

/** The copy the M1 screens show that does not come from a document. */
export const STUDIO_COPY = {
 defaultTitle: "Battery storage card",
 spend: "Spend: none. This production's budget is $0.00.",
 creating: "Creating spends nothing. Changes you ask for are paid from your own model key, within your limits.",
 generatedImageryProhibited: "Generated imagery prohibited: the frame is set type and deterministic shapes",
 changeUnavailable: "No interpreter is available for this account yet.",
} as const;

/** Why a view or a facade call refused. `not_found` also answers for another account's production, so nothing is disclosed. */
export type StudioViewRefusalCode = "not_found" | "not_studio" | "unsupported_in_m1" | "forbidden" | "invalid_input" | "conflict";

/** A refusal. It writes nothing and carries no record. */
export class StudioViewRefused extends Error {
 constructor(readonly code: StudioViewRefusalCode, message: string) {
  super(message);
  this.name = "StudioViewRefused";
 }
}

/** One check of a gate's newest instrument evidence on the live binding. */
export interface StudioCheckView {
 /** The instrument that ran the check, as its id. */
 readonly instrument: string;
 /** The check's id within the instrument. */
 readonly check: string;
 /** The check's result. */
 readonly result: "pass" | "fail" | "held";
 /** The reason codes the check holds or fails with. Empty on a pass. */
 readonly reasons: readonly string[];
}


/** One agent grant of the account, as the server reads it from the grant records (oauth.ts listAgentGrants). */
export interface StudioAgentGrant {
 readonly grantId: string;
 /** The OAuth client the grant names. An assessment carries the same id. */
 readonly clientId: string;
 /** The client's registered name. */
 readonly clientName: string;
 /** The scope recorded when the person granted access. */
 readonly scope: string;
 /** When the grant was made, as epoch milliseconds. */
 readonly createdAt: number;
 /** When the grant was revoked, as epoch milliseconds, or null while it is connected. */
 readonly revokedAt: number | null;
}

/** What a view that shows an intent gate reads beyond the store: the gate release the bindings read and the account's grants. */
export interface StudioReads {
 readonly release: StudioGateRelease;
 readonly agentGrants: readonly StudioAgentGrant[];
}

/** One connected agent on the Connected agents screen (screen 10). */
export interface StudioAgentView {
 readonly grantId: string;
 readonly clientId: string;
 /** The client's registered name. */
 readonly client: string;
 /** When the grant was made, as an ISO timestamp. */
 readonly grantedAt: string;
 /** The grant date in the reader's time zone. */
 readonly granted: string;
 readonly scope: "studio:work" | "studio:assess";
 readonly status: "connected" | "revoked";
 /** The revoke control's request, or null when the grant is already revoked. */
 readonly revoke: { readonly method: "POST"; readonly path: string } | null;
}

/** The Connected agents screen (screen 10): every grant of the account, in the order the server supplies them. */
export interface StudioAgentsView {
 readonly agents: readonly StudioAgentView[];
 readonly executor: AgentExecutorChoice;
 readonly openWork: { readonly count: number; readonly line: string };
 readonly keyNotice: { readonly line: string; readonly links: readonly StudioLineLink[] } | null;
}

/** Inputs read by the server for the Connected agents screen. */
export interface StudioAgentsViewInput {
 readonly executor: AgentExecutorChoice;
 readonly openWorkCount: number;
 readonly hasModelKey: boolean;
 readonly timeZone: string;
}


/** The new production screen (screen 6): the starter, shown before the create. */
export interface StudioNewView {
 /** The episode's title. */
 readonly episode: string;
 /** The shot's id. */
 readonly shotId: string;
 /** The shot's label: its type, its source and its visual status, as one phrase. */
 readonly shotLabel: string;
 /** The shot's exact frame count. */
 readonly frames: number;
 /** The frame rate. */
 readonly fps: number;
 /** The aspect ratio, as "W:H". */
 readonly aspect: string;
 /** The frame width in pixels. */
 readonly width: number;
 /** The frame height in pixels. */
 readonly height: number;
 /** The line that states the shot prohibits generated imagery, or null when it does not. */
 readonly generatedImagery: string | null;
 /** The scene's id and heading. */
 readonly scene: { readonly id: string; readonly heading: string };
 /** The line's id, its beat id and its text. */
 readonly line: { readonly id: string; readonly beatId: string; readonly text: string };
 /** The title field's default. */
 readonly defaultTitle: string;
 /** The production's budget in micro-dollars: zero, so nothing can be spent. */
 readonly budgetMicros: number;
 /** The spend line, verbatim. */
 readonly spend: string;
 /** The line that states creating spends nothing, verbatim. */
 readonly creating: string;
}


/** One account production index entry. */
export interface StudioIndexEntry {
 /** The production's id. */
 readonly productionId: string;
 /** When the production was created, as an ISO timestamp. */
 readonly createdAt: string;
}

/** The path of a production's title record. */
export function studioTitlePath(accountId: string, productionId: string): string {
 return `${hostedProductionPath(accountId, productionId)}/title/current`;
}

/** The path of an account's production index. */
export function studioIndexPath(accountId: string): string {
 return `hostedAccounts/${hostedAccountKey(accountId)}/studioProductions/index`;
}

/** Reads a title record, checking its format. Throws on any other value. */
export function parseStudioTitle(value: unknown): string {
 const fields = objectOf(value, "title record");
 if (fields.format !== STUDIO_TITLE_FORMAT) throw new Error("title record has an unknown format");
 return textOf(fields.title, "title");
}

/** Reads an account's production index, checking its format, oldest first. Throws on any other value. */
export function parseStudioIndex(value: unknown): readonly StudioIndexEntry[] {
 const fields = objectOf(value, "production index");
 if (fields.format !== STUDIO_PRODUCTION_INDEX_FORMAT) throw new Error("production index has an unknown format");
 return listOf(fields.productions, "productions").map((entry) => {
  const record = objectOf(entry, "production index entry");
  return { productionId: textOf(record.productionId, "productionId"), createdAt: textOf(record.createdAt, "createdAt") };
 });
}

/** Reads a production and refuses anything that is not a studio production. Other accounts get the same answer as a miss. */
export async function studioProductionOf(db: StateDatabase, address: StudioAddress): Promise<Production> {
 const production = await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
 if (production === null) throw new StudioViewRefused("not_found", "studio production not found");
 if (!isStudioState(production.state)) throw new StudioViewRefused("not_studio", "not a studio production");
 return production;
}

/** The title the create screen set, or null when the production has none. */
export async function readStudioTitle(db: StateDatabase, address: StudioAddress): Promise<string | null> {
 const stored = await db.get<Json>(studioTitlePath(address.accountId, address.productionId));
 return stored === null ? null : parseStudioTitle(stored);
}

/** The account's productions, newest first. */
export async function readStudioIndexNewestFirst(db: StateDatabase, accountId: string): Promise<readonly StudioIndexEntry[]> {
 const stored = await db.get<Json>(studioIndexPath(accountId));
 return stored === null ? [] : [...parseStudioIndex(stored)].reverse();
}


/** The new production screen: the starter, read from the committed starter content. Reads nothing from the store. */
export function studioNewView(): StudioNewView {
 const constraints = objectOf(starterDocument("constraints"), "constraints");
 const timebase = objectOf(constraints.timebase, "timebase");
 const resolution = objectOf(timebase.resolution, "resolution");
 const envelope = objectOf(timebase.envelope, "envelope");
 const frames = countOf(envelope.minFrames, "minFrames");
 if (frames !== countOf(envelope.maxFrames, "maxFrames")) throw new Error("the starter's frame envelope is not exact");
 const contract = objectOf(starterDocument(shotArtifactId()), "shot contract");
 const script = objectOf(starterDocument(SCRIPT_ARTIFACT), "script");
 const scene = sceneOf(script, STUDIO_STARTER.sceneId);
 return {
  episode: STUDIO_STARTER.title,
  shotId: STUDIO_STARTER.shotId,
  shotLabel: shotLabelOf(contract),
  frames,
  fps: countOf(timebase.fps, "fps"),
  aspect: textOf(timebase.aspect, "aspect"),
  width: countOf(resolution.width, "width"),
  height: countOf(resolution.height, "height"),
  generatedImagery: generatedImageryProhibited(contract) ? STUDIO_COPY.generatedImageryProhibited : null,
  scene: { id: scene.id, heading: scene.heading },
  line: lineOf(script, STUDIO_STARTER.beatId),
  defaultTitle: STUDIO_COPY.defaultTitle,
  budgetMicros: 0,
  spend: STUDIO_COPY.spend,
  creating: STUDIO_COPY.creating,
 };
}


function shotArtifactId(): string {
 return `shot-contract/${STUDIO_STARTER.shotId}`;
}

function starterDocument(artifactId: string): Json {
 const doc = STUDIO_STARTER.documents.find((candidate) => candidate.artifactId === artifactId);
 if (doc === undefined) throw new Error(`the starter has no ${artifactId}`);
 return doc.content;
}

function generatedImageryProhibited(contract: Record<string, unknown>): boolean {
 return listOf(contract.prohibitions, "prohibitions").some((entry) => objectOf(entry, "prohibition").kind === "generated_imagery");
}

const SOURCE_WORDS: Readonly<Record<string, string>> = { composite: "composited" };

function shotLabelOf(contract: Record<string, unknown>): string {
 const grammar = objectOf(contract.grammarRequest, "grammarRequest");
 const shotType = textOf(grammar.shotType, "shotType").replace(/_/g, " ");
 const source = objectOf(objectOf(contract.performance, "performance").source, "source");
 const kind = textOf(source.kind, "source kind");
 const sourceWord = SOURCE_WORDS[kind];
 if (sourceWord === undefined) throw new Error(`the starter's source kind ${kind} has no label`);
 return `${shotType}, ${sourceWord}, ${textOf(contract.visualStatus, "visualStatus")}`;
}

function sceneOf(script: Record<string, unknown>, sceneId: string): { readonly id: string; readonly heading: string; readonly argumentPurpose: string } {
 const scene = listOf(script.scenes, "scenes").map((entry) => objectOf(entry, "scene")).find((entry) => entry.id === sceneId);
 if (scene === undefined) throw new Error(`the script has no scene ${sceneId}`);
 return { id: textOf(scene.id, "scene id"), heading: textOf(scene.heading, "heading"), argumentPurpose: textOf(scene.argumentPurpose, "argumentPurpose") };
}

function lineOf(script: Record<string, unknown>, beatId: string): { readonly id: string; readonly beatId: string; readonly text: string } {
 const line = listOf(script.lines, "lines").map((entry) => objectOf(entry, "line")).find((entry) => entry.beatId === beatId);
 if (line === undefined) throw new Error(`the script has no line for beat ${beatId}`);
 return { id: textOf(line.id, "line id"), beatId: textOf(line.beatId, "beatId"), text: textOf(line.text, "line text") };
}


function objectOf(value: unknown, what: string): Record<string, unknown> {
 if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${what} is not an object`);
 return value as Record<string, unknown>;
}

function listOf(value: unknown, what: string): unknown[] {
 if (!Array.isArray(value)) throw new Error(`${what} is not a list`);
 return value;
}

function textOf(value: unknown, what: string): string {
 if (typeof value !== "string") throw new Error(`${what} is not a string`);
 return value;
}

function countOf(value: unknown, what: string): number {
 if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error(`${what} is not an integer`);
 return value;
}


/** The copy the keys screen shows above its rows (screen 3), verbatim. */
export const STUDIO_KEYS_TEXT = "Keys belong to this account: every run uses the account's own provider keys, never a shared platform key. A saved key is sealed and never shown again.";
/** The copy the disabled Change control shows when no OpenAI or Gemini key is saved (L80), verbatim. */
export const STUDIO_NO_KEY_TEXT = "No key is saved for OpenAI or Gemini.";

/** One provider row of the keys screen (screen 3). Records only: never a key, a digest of a key, or a probe's detail. */
export interface StudioKeyRow {
 /** The provider's id. */
 readonly provider: "openai" | "gemini";
 /** The provider's name as the screen shows it. */
 readonly label: "OpenAI" | "Gemini";
 /** `saved` when an active key is stored; `not_saved` otherwise. */
 readonly status: "saved" | "not_saved";
 /** The stored key's revision, or null when not saved. */
 readonly revision: number | null;
 /** When the key was saved, as an ISO timestamp, or null when the stored record carries no date. */
 readonly savedAt: string | null;
}

/** The keys screen (screen 3): one row per provider, then the copy. Account-level. */
export interface StudioKeysView {
 /** The rows, OpenAI then Gemini. */
 readonly rows: readonly StudioKeyRow[];
 /** The copy above the rows, verbatim. */
 readonly text: string;
}

/** One budget as the limits screen shows it (screen 4): its limit, spent and reserved. Null fields when no budget is set. */
export interface StudioBudgetRow {
 /** The limit in micro-USD, or null when no budget is set. */
 readonly limitMicros: number | null;
 /** Spent in micro-USD, or null when no budget is set. */
 readonly spentMicros: number | null;
 /** Reserved in micro-USD, or null when no budget is set. */
 readonly reservedMicros: number | null;
 /** True when the budget is breached. */
 readonly breached: boolean;
}

/** One production's budgets on the limits screen: its budget and its pages station budget. */
export interface StudioLimitsProduction {
 /** The production's id. */
 readonly productionId: string;
 /** The production's title, or null when it has none. */
 readonly title: string | null;
 /** The production budget. */
 readonly budget: StudioBudgetRow;
 /** The pages station budget. */
 readonly pages: StudioBudgetRow;
}

/** The limits screen (screen 4): the account budget, the change-interpretation cap per request and each production. Account-level. */
export interface StudioLimitsView {
 /** The account budget. */
 readonly account: StudioBudgetRow;
 /** The change-interpretation cap per request in micro-USD, or null when unset. */
 readonly changeCapMicros: number | null;
 /** The account's productions, newest first. */
 readonly productions: readonly StudioLimitsProduction[];
}

/** A proposal's status as the proposal screen shows it: the change pipeline's status, or the decision once one is made. */
export type StudioProposalStatus = ChangeProposal["status"] | "accepted" | "rejected";

/** One operation of a proposal's diff: the path it changes, and the value before and after. */
export interface StudioDiffRow {
 /** The operation's name. */
 readonly op: string;
 /** The JSON pointer the operation changes. */
 readonly path: string;
 /** The value before the change, or null when there is none. */
 readonly before: Json | null;
 /** The value after the change, or null for a removal. */
 readonly after: Json | null;
}

/** The interpreter operation summary of a proposal, read from its operation records. */
export interface StudioProposalInterpreterView {
 readonly operationId: string | null;
 readonly provider: string | null;
 readonly model: string | null;
 readonly reservedMaximumMicros: number;
 readonly settledMicros: number | null;
 readonly provisional: boolean;
 readonly quotedCandidates?: number;
 readonly operationCount: number;
}

/** The proposal screen (screen 8). Built from the change preview and the record on read; nothing is stored. */
export interface StudioProposalView {
 /** The proposal's id. */
 readonly proposalId: string;
 /** The status: proposed, needs_clarification, refused, expired, or the decision (accepted, rejected). */
 readonly status: StudioProposalStatus;
 /** The person's request text and the revision it names. */
 readonly request: { readonly text: string; readonly baseRevision: number };
 /** Hosted interpreter, with the current reservation or cost and a listed-rate qualifier when provisional; null without an operation. */
 readonly interpreterLine: string | null;
 /** The interpreter operation summary (operation id and exact micro-USD settlement), or null when the proposal records no operation. */
 readonly interpreter?: StudioProposalInterpreterView | null;
 /** The refusal's code and message, or null. */
 readonly refusal: { readonly code: string; readonly message: string } | null;
 /** The clarification question and its readings, or null when none is needed. */
 readonly clarification: { readonly question: string; readonly readings: readonly { readonly id: string; readonly summary: string; readonly operations: readonly StudioDiffRow[] }[] } | null;
 /** The operations the proposal would apply, with the value before and after. */
 readonly diff: readonly StudioDiffRow[];
 /** The four plan preflight checks on the proposed plan, or null when the proposed plan does not compile. */
 readonly preflight: readonly StudioCheckView[] | null;
 readonly goesOutOfDate: readonly string[];
 readonly paidRegeneration: "none";
 readonly decision: { readonly outcome: "accepted" | "rejected"; readonly by: string; readonly at: string; readonly reason: string | null; readonly revision: number | null } | null;
}

/** The proposal page's stage and server-printed navigation. */
export interface StudioProposalPageView extends StudioProposalView {
 readonly stageId: CreativeStation;
 readonly revisionLine: string;
 readonly stageLink: { readonly text: string; readonly path: string };
}

export async function studioProposalPageView(db: StateDatabase, address: StudioAddress, record: StudioProposalRecord, view: StudioProposalView): Promise<StudioProposalPageView> {
 const target = record.request.target;
 const base = await readStudioArtifact(db, { ...address, artifactId: target.artifactId, revision: target.baseRevision });
 const scope = base === null ? null : changeScopeOf(base.revision.type);
 if (scope === null) throw new StudioViewRefused("not_found", "proposal stage not found");
 const label = loadStudioStageRegistry().byId[scope.stageId].label;
 return {
  ...view,
  stageId: scope.stageId,
  revisionLine: `${label.toLowerCase()} revision ${target.baseRevision}`,
  stageLink: { text: `${label} revision ${view.decision?.revision ?? target.baseRevision}`, path: `/studio/${encodeURIComponent(address.productionId)}/${encodeURIComponent(scope.stageId)}` },
 };
}

const KEY_ROWS = [
 { provider: "openai", label: "OpenAI" },
 { provider: "gemini", label: "Gemini" },
] as const;

/** The revision of an active credential record, or null when the record is not an active one. Reads no key material. */
function activeRevisionOf(value: Json): number | null {
 const fields = objectOf(value, "credential record");
 const { revision } = fields;
 if (fields.schema !== 1 || fields.state !== "active" || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) return null;
 return revision;
}

/** The save date a credential record carries, or null when it carries none. */
function savedAtOf(value: Json): string | null {
 const { savedAt } = objectOf(value, "credential record");
 return typeof savedAt === "string" ? savedAt : null;
}

/** The keys screen, read from the credential records only. Never reads or returns a key, a digest of a key, or a probe's detail. */
export async function readStudioKeysView(db: StateDatabase, accountId: string): Promise<StudioKeysView> {
 const rows: StudioKeyRow[] = [];
 for (const { provider, label } of KEY_ROWS) {
  const record = await db.get<Json>(`providerCredentials/${hostedCredentialDocumentId(accountId, provider)}`);
  const revision = record === null ? null : activeRevisionOf(record);
  rows.push({
   provider,
   label,
   status: revision === null ? "not_saved" : "saved",
   revision,
   savedAt: record === null || revision === null ? null : savedAtOf(record),
  });
 }
 return { rows, text: STUDIO_KEYS_TEXT };
}

function budgetRowOf(budget: Budget | null): StudioBudgetRow {
 if (budget === null) return { limitMicros: null, spentMicros: null, reservedMicros: null, breached: false };
 return { limitMicros: budget.limitMicros, spentMicros: budget.spentMicros, reservedMicros: budget.reservedMicros, breached: budget.breached };
}

/** The change-interpretation cap per request, or null when unset. Throws when the stored settings are invalid. */
async function readChangeCap(db: StateDatabase, accountId: string): Promise<number | null> {
 const stored = await db.get<OperationClassSettings>(operationClassSettingsPath(accountId));
 const checked = stored === null ? null : validateOperationClassSettings(stored);
 if (checked !== null && !checked.valid) throw new Error("operation class settings are invalid");
 const cap = operationCapFor(checked?.valid ? checked.settings : null, INTERPRETATION_CLASS);
 return cap.kind === "set" ? cap.maxOperationMicroUsd : null;
}

/** The limits screen, read from the budget and settings records only. Writes nothing. */
export async function readStudioLimitsView(db: StateDatabase, accountId: string): Promise<StudioLimitsView> {
 const budgets = new BudgetRepository(db, accountId);
 const productions: StudioLimitsProduction[] = [];
 for (const entry of await readStudioIndexNewestFirst(db, accountId)) {
  const address = { accountId, productionId: entry.productionId };
  productions.push({
   productionId: entry.productionId,
   title: await readStudioTitle(db, address),
   budget: budgetRowOf(await budgets.getProductionBudget(entry.productionId)),
   pages: budgetRowOf(await budgets.getStationBudget(entry.productionId, PAGES_STATION)),
  });
 }
 return { account: budgetRowOf(await budgets.getAccountBudget()), changeCapMicros: await readChangeCap(db, accountId), productions };
}


const usd = studioMoney;

/** The interpreter line of a proposal, read from its operations. Null when the proposal records none. */
function interpreterLineOf(interpreter: StudioProposalPreview["interpreter"]): string | null {
 if (interpreter.operationCount === 0 || interpreter.provider === null || interpreter.model === null) return null;
 const amount = interpreter.settledMicros === null
  ? `reserved up to ${usd(interpreter.reservedMaximumMicros)}`
  : `cost ${usd(interpreter.settledMicros)}${interpreter.provisional ? " (provisional, from the listed rate)" : ""}`;
 const quoted = interpreter.quotedCandidates === undefined ? "" : ` · cheapest of ${interpreter.quotedCandidates} quoted`;
 return `Hosted · ${interpreter.provider} ${interpreter.model}${quoted} · ${amount}`;
}

/** The interpreter operation summary of a proposal, or null when no operation was recorded. */
function interpreterViewOf(preview: StudioProposalPreview, record: StudioProposalRecord): StudioProposalInterpreterView | null {
 if (preview.interpreter.operationCount === 0) return null;
 return {
  operationId: record.operationIds[0] ?? null,
  provider: preview.interpreter.provider,
  model: preview.interpreter.model,
  reservedMaximumMicros: preview.interpreter.reservedMaximumMicros,
  settledMicros: preview.interpreter.settledMicros,
  provisional: preview.interpreter.provisional,
  ...(preview.interpreter.quotedCandidates === undefined ? {} : { quotedCandidates: preview.interpreter.quotedCandidates }),
  operationCount: preview.interpreter.operationCount,
 };
}

/** The proposal view of a change preview and its record (screen 8). Pure: reads nothing and writes nothing. */
export function studioProposalViewOf(preview: StudioProposalPreview, record: StudioProposalRecord, viewer: StudioPerson, readings: Readonly<Record<string, StudioProposalPreview>>): StudioProposalView {
 const refusal = preview.refusal ?? (preview.validation.ok ? null : preview.validation.refusal);
 const status: StudioProposalStatus =
  preview.decision !== null ? (preview.decision.outcome === "accepted" ? "accepted" : "rejected") : preview.expired ? "expired" : preview.status;
 const decision = preview.decision;
 const namesOf = (stale: StudioProposalPreview["stale"]): string[] => stale.map((item) =>
  item.kind === "decision" && item.name.startsWith("the greenlight by ")
   ? `the greenlight by ${item.name.slice("the greenlight by ".length) === viewer.accountId ? "you" : "a person"}` : item.name);
 let goesOutOfDate = namesOf(preview.stale);
 if (preview.clarification !== null && preview.readingId === null) {
  const alternatives = preview.clarification.readings.map((reading) => namesOf(readings[reading.id]!.stale));
  const first = alternatives[0];
  if (first !== undefined) {
   goesOutOfDate = alternatives.every((items) => items.length === first.length && items.every((item, index) => item === first[index]))
    ? first : ["What goes out of date depends on the reading."];
  }
 }
 if (goesOutOfDate.length === 0) goesOutOfDate = ["Nothing goes out of date."];
 return {
  proposalId: preview.proposalId,
  status,
  request: { text: record.request.text, baseRevision: record.request.target.baseRevision },
  interpreterLine: interpreterLineOf(preview.interpreter),
  interpreter: interpreterViewOf(preview, record),
  refusal: refusal === null ? null : { code: refusal.code, message: refusal.detail },
  clarification: preview.clarification === null ? null : {
   question: preview.clarification.question,
   readings: preview.clarification.readings.map((reading) => ({ ...reading, operations: readings[reading.id]!.diff })),
  },
  diff: preview.diff,
  preflight: preview.preflight === null ? null : preview.preflight.checks.map((check) => ({ instrument: check.instrument, check: check.check, result: check.result, reasons: check.reasons })),
  goesOutOfDate,
  paidRegeneration: preview.paidRegeneration,
  decision: decision === null ? null : {
   outcome: decision.outcome, by: decision.actor.accountId === viewer.accountId ? "you" : "a person",
   at: decision.at, reason: decision.reason ?? null, revision: decision.outcome === "accepted" ? decision.revision.revision : null,
  },
 };
}

/** The Connected agents screen, built from records the server has read. */
export function studioAgentsViewOf(grants: readonly StudioAgentGrant[], input: StudioAgentsViewInput): StudioAgentsView {
 const count = input.openWorkCount;
 const line = count === 0 ? "No agent work is open."
  : count === 1 ? "1 piece of agent work is open."
   : `${count.toLocaleString("en-US")} pieces of agent work are open.`;
 return {
  executor: input.executor,
  openWork: { count, line },
  keyNotice: input.executor.choice === "studio" && !input.hasModelKey
   ? { line: STUDIO_NO_KEY_TEXT, links: [{ text: "Keys", path: "/account/keys" }] }
   : null,
  agents: grants.map((grant): StudioAgentView => {
   const connected = grant.revokedAt === null;
   if (grant.scope !== "studio:work" && grant.scope !== "studio:assess") throw new Error("invalid agent grant scope");
   const grantedAt = new Date(grant.createdAt).toISOString();
   return {
    grantId: grant.grantId,
    clientId: grant.clientId,
    client: grant.clientName,
    grantedAt,
    granted: studioDayMonth(grantedAt, input.timeZone),
    scope: grant.scope,
    status: connected ? "connected" : "revoked",
    revoke: connected ? { method: "POST", path: `/account/agents/${encodeURIComponent(grant.grantId)}/revoke` } : null,
   };
  }),
 };
}
