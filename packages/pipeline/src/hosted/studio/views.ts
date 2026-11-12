/**
 * View models of the studio screens M1 builds (Phase D slice B10, milestone M1): studio home (screen 5), new production
 * (screen 6) and pages (screen 7), as plain serialisable JSON. Reads only: every function here calls `db.get` and
 * `db.listActions` and nothing else, so a recording store sees no write. No view carries a key, a code, a token or an
 * email. The client sets every string a person reads through textContent.
 *
 * M1 reads productions whose intent has not started. From M3 the intent gates are read from the run and the evaluation, on the
 * live binding only: each gate's status, its checks, the instruments the form does not require, and the plan gate's agent row.
 * M2 adds the Change availability on the pages view, the keys and limits views and the proposal view. M3 adds the connected
 * agents view. M4 adds the greenlight. Each addition is a new field or a new view, never a change to a field an earlier
 * milestone names; the one widening is the gate status, which before intent started was always `not_started`.
 */
import { hostedAccountKey, hostedActionPath, hostedProductionPath, type Action, type Json, type Production, type StateDatabase } from "../production-state.ts";
import { readStudioArtifact, type StudioArtifactRead } from "./artifact-store.ts";
import { INTENT_UNIT, studioDigest, type StudioGateActionPayload, type StudioGateOutcome, type StudioPerson, type StudioProposalRecord, type StudioRunValue } from "./contract.ts";
import { outstandingStudioActions, readStudioPlanPointer, type StudioAddress } from "./controller-core.ts";
import { isStudioState } from "./kind.ts";
import { STUDIO_STARTER } from "./starter.ts";
import type { Principal } from "../../../../core/src/studio/common.ts";
import type { ChangeProposal } from "../../../../core/src/studio/change-proposal.ts";
import { operationCapFor, validateOperationClassSettings, type OperationClassSettings } from "../../../../core/src/operation-class-settings.ts";
import { BudgetRepository, type Budget } from "../budget-state.ts";
import { hostedCredentialDocumentId } from "../credential-identity.ts";
import { operationClassSettingsPath } from "../operation-class-settings.ts";
import type { StudioProposalPreview } from "./change.ts";
import { INTERPRETATION_CLASS, PAGES_STATION, studioInterpretationAvailability } from "./interpretation-availability.ts";
import { readStudioProductionView, unitViewOf, type StudioProductionView } from "./controller.ts";
import { studioGateBinding } from "./graph.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { WorkflowBinding, WorkflowGraphView, WorkflowStatus } from "../workflow-graph.ts";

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

/** A gate's status as the graph reports it, or `not_started` while intent has not started. */
export type StudioGateStatus = "not_started" | WorkflowStatus;

/** An instrument the form does not require. It is listed and never counted as passed (L84). */
export interface StudioNotRequiredView {
 /** The instrument's id. */
 readonly instrument: string;
 /** The form the production takes, which does not require the instrument. */
 readonly form: string;
}

/** The plan gate's agent row (screen 7): waiting for a connected agent, connect one, or the agent's finished assessment. */
export interface StudioAgentRowView {
 /** `waiting`: an agent is connected and has not assessed the live plan. `connect`: no agent is connected. `assessed`: an agent finished an assessment on the live binding. */
 readonly state: "waiting" | "connect" | "assessed";
 /** Whether the finished assessment passed. Null unless `state` is `assessed`. */
 readonly passed: boolean | null;
 /** The row's line, verbatim. */
 readonly text: string;
}

/** An intent gate as the screens show it (screens 5 and 7). Read from the run and the evaluation, on the live binding only. */
export interface StudioGateView {
 /** The gate: the plan gate or the board gate. */
 readonly gate: "plan" | "board";
 /** The gate's status. */
 readonly status: StudioGateStatus;
 /** The reason code for the status. */
 readonly reason: string;
 /** The current plan revision, or null when no plan exists yet. */
 readonly planRevision: number | null;
 /** The checks of the newest instrument evidence on the live binding. Empty when none sits on it. */
 readonly checks: readonly StudioCheckView[];
 /** The instruments the form does not require. Listed, never counted as passed. */
 readonly notRequired: readonly StudioNotRequiredView[];
 /** The agent row of the plan gate. Null on the board gate and before intent starts. */
 readonly agent: StudioAgentRowView | null;
}

/** One agent grant of the account, as the server reads it from the grant records (oauth.ts listAgentGrants). */
export interface StudioAgentGrant {
 readonly grantId: string;
 /** The OAuth client the grant names. An assessment carries the same id. */
 readonly clientId: string;
 /** The client's registered name. */
 readonly clientName: string;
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
 readonly status: "connected" | "revoked";
 /** The revoke control's request, or null when the grant is already revoked. */
 readonly revoke: { readonly method: "POST"; readonly path: string } | null;
}

/** The Connected agents screen (screen 10): every grant of the account, in the order the server supplies them. */
export interface StudioAgentsView {
 readonly agents: readonly StudioAgentView[];
}

/** The greenlight row of a production. M1 cannot open a review, so it is always not decided. */
export interface StudioGreenlightRow {
 /** The greenlight's status. */
 readonly status: "not_decided";
 /** Who decided. Null while not decided. */
 readonly decidedBy: null;
}

/** One row of the studio home list (screen 5). */
export interface StudioHomeItem {
 /** The production's id. */
 readonly productionId: string;
 /** The production's title, as the create screen set it. */
 readonly title: string;
 /** The revision of the script artifact. */
 readonly scriptRevision: number;
 /** The current plan revision, or null when no plan exists yet. */
 readonly planRevision: number | null;
 /** The plan gate row: status, reason and plan revision. */
 readonly planGate: StudioGateView;
 /** The board gate row: status, reason and plan revision. */
 readonly boardGate: StudioGateView;
 /** The greenlight row. */
 readonly greenlight: StudioGreenlightRow;
}

/** The studio home list (screen 5): the account's productions, newest first. */
export interface StudioHomeList {
 /** The rows, newest first. Empty shows "No studio productions yet.". */
 readonly items: readonly StudioHomeItem[];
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

/** The Change control of the pages screen (L80). `hold` is the disabled control's line; `link` is the page that clears it. */
export interface StudioChangeControl {
 /** True when a change can be requested. */
 readonly available: boolean;
 /** The line the disabled control shows, or null when available. */
 readonly hold: string | null;
 /** The page that clears the hold, or null when no page does or the control is available. */
 readonly link: StudioHoldLink | null;
}

/** The pages screen (screen 7): the script revision the person sees, its scene and line, and the intent strip. */
export interface StudioPagesView {
 /** The production's id. */
 readonly productionId: string;
 /** The production's title. */
 readonly title: string;
 /** The current plan revision: the plan gate's revision, or null when no plan exists. Screen 7 shows "plan revision n". */
 readonly planRevision: number | null;
 /** The artifact line: "Script · revision n · <origin> by <you or a person> · <time>". */
 readonly artifact: {
  /** The artifact's id. Always "script" in M1. */
  readonly artifactId: string;
  /** The script's current revision. */
  readonly revision: number;
  /** How the revision was made, as the store records it. */
  readonly origin: string;
  /** "you" when the signed-in person made the revision, otherwise "a person". */
  readonly by: "you" | "a person";
  /** When the revision was made, as an ISO timestamp. */
  readonly createdAt: string;
 };
 /** The scene: its id, its heading and its argument purpose. */
 readonly scene: { readonly id: string; readonly heading: string; readonly argumentPurpose: string };
 /** The line: its id, its beat id and its text. */
 readonly line: { readonly id: string; readonly beatId: string; readonly text: string };
 /** The Change control. */
 readonly change: StudioChangeControl;
 /** The intent strip. */
 readonly intent: {
  /** The plan gate row. */
  readonly planGate: StudioGateView;
  /** The board gate row. */
  readonly boardGate: StudioGateView;
  /** Whether the shot is text-only: it prohibits generated imagery. */
  readonly boardText: { readonly shotId: string; readonly textOnly: boolean };
  /** The greenlight row. */
  readonly greenlight: StudioGreenlightRow;
 };
 /** Work not finished: the pending and running actions. "Continue" shows when the count is above zero. */
 readonly outstanding: { readonly count: number };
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

/** The studio home row of one production. */
export async function readStudioHomeItem(db: StateDatabase, address: StudioAddress, reads: StudioReads): Promise<StudioHomeItem> {
 const core = await readCore(db, address);
 const intent = await readIntent(db, address, reads);
 return {
  productionId: address.productionId,
  title: core.title,
  scriptRevision: core.script.pointer.revision,
  planRevision: core.planRevision,
  planGate: intent.planGate,
  boardGate: intent.boardGate,
  greenlight: notDecided(),
 };
}

/** The studio home list of an account, newest first. */
export async function readStudioHomeList(db: StateDatabase, accountId: string, reads: StudioReads): Promise<StudioHomeList> {
 const items: StudioHomeItem[] = [];
 for (const entry of await readStudioIndexNewestFirst(db, accountId)) {
  items.push(await readStudioHomeItem(db, { accountId, productionId: entry.productionId }, reads));
 }
 return { items };
}

/** The pages screen of one production, for the person who signs in to see it. */
export async function readStudioPagesView(
 db: StateDatabase,
 address: StudioAddress,
 person: StudioPerson,
 options: { readonly interpreter: boolean; readonly reads: StudioReads },
): Promise<StudioPagesView> {
 if (person.accountId !== address.accountId) throw new StudioViewRefused("not_found", "studio production not found");
 const core = await readCore(db, address);
 const intent = await readIntent(db, address, options.reads);
 const script = objectOf(core.script.content, "script content");
 const scene = sceneOf(script, STUDIO_STARTER.sceneId);
 const line = lineOf(script, STUDIO_STARTER.beatId);
 const shot = await readStudioArtifact(db, { accountId: address.accountId, productionId: address.productionId, artifactId: shotArtifactId() });
 if (shot === null || shot.content === null) throw new Error("the starter's shot contract is missing");
 const outstanding = await outstandingStudioActions(db, address);
 const revision = core.script.revision;
 return {
  productionId: address.productionId,
  title: core.title,
  planRevision: core.planRevision,
  artifact: {
   artifactId: SCRIPT_ARTIFACT,
   revision: core.script.pointer.revision,
   origin: revision.origin,
   by: byOf(revision.author, person),
   createdAt: revision.createdAt,
  },
  scene,
  line,
  change: await changeControl(db, address, options.interpreter),
  intent: {
   planGate: intent.planGate,
   boardGate: intent.boardGate,
   boardText: { shotId: STUDIO_STARTER.shotId, textOnly: generatedImageryProhibited(objectOf(shot.content, "shot contract")) },
   greenlight: notDecided(),
  },
  outstanding: { count: outstanding.length },
 };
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

interface StudioCore {
 readonly title: string;
 readonly script: StudioArtifactRead;
 readonly planRevision: number | null;
}

/** What every view reads: the title, the script and the plan pointer. Refuses anything that is not a studio production. */
async function readCore(db: StateDatabase, address: StudioAddress): Promise<StudioCore> {
 await studioProductionOf(db, address);
 const title = await readStudioTitle(db, address);
 if (title === null) throw new Error("studio production has no title record");
 const script = await readStudioArtifact(db, { accountId: address.accountId, productionId: address.productionId, artifactId: SCRIPT_ARTIFACT });
 if (script === null) throw new Error("studio production has no script");
 const plan = await readStudioPlanPointer(db, address);
 return { title, script, planRevision: plan === null ? null : plan.revision };
}

/** The gate read from the run: the view it sits in, its evidence, its graph and the account's grants. */
interface GateRead {
 readonly view: StudioProductionView;
 readonly run: StudioRunValue;
 readonly graph: WorkflowGraphView;
 readonly planRevision: number | null;
 readonly agentGrants: readonly StudioAgentGrant[];
}

/** Both intent gates of a production. */
interface StudioIntentGates {
 readonly planGate: StudioGateView;
 readonly boardGate: StudioGateView;
}

/** The two intent gates. Before intent starts both read `not_started`; after, each reads from the run and the evaluation. */
async function readIntent(db: StateDatabase, address: StudioAddress, reads: StudioReads): Promise<StudioIntentGates> {
 const plan = await readStudioPlanPointer(db, address);
 const planRevision = plan === null ? null : plan.revision;
 const view = await readStudioProductionView(db, address, reads.release);
 if (view.run === null || view.evaluation === null) {
  return {
   planGate: { gate: "plan", status: "not_started", reason: "intent_not_started", planRevision, checks: [], notRequired: [], agent: null },
   boardGate: { gate: "board", status: "not_started", reason: "intent_not_started", planRevision, checks: [], notRequired: [], agent: null },
  };
 }
 const read: GateRead = { view, run: view.run, graph: view.evaluation.graph, planRevision, agentGrants: reads.agentGrants };
 return { planGate: await gateViewOf(db, address, read, "plan"), boardGate: await gateViewOf(db, address, read, "board") };
}

/** One intent gate: its status from the evaluation, its checks and not-required rows from the newest instrument evidence on the live binding, and the plan gate's agent row. */
async function gateViewOf(db: StateDatabase, address: StudioAddress, read: GateRead, gate: "plan" | "board"): Promise<StudioGateView> {
 const node = gateNodeOf(read.graph, gate);
 const bound = studioGateBinding(read.view.state, INTENT_UNIT, gate);
 const instrument = bound.ok ? await finishedOn(db, address.accountId, read.run, gate, "instrument", bound.binding) : null;
 return {
  gate,
  status: node.status,
  reason: node.reason,
  planRevision: read.planRevision,
  checks: (instrument?.outcome.checks ?? []).map((check) => ({ instrument: check.instrument, check: check.check, result: check.result, reasons: [...check.reasons] })),
  notRequired: (instrument?.outcome.notRequired ?? []).map((item) => ({ instrument: item.instrument, form: item.form })),
  agent: gate === "plan" ? await agentRowOf(db, address, read, bound.ok ? bound.binding : null) : null,
 };
}

/** The agent row (screen 7): the agent's finished assessment on the live binding, else whether an agent is connected. */
async function agentRowOf(db: StateDatabase, address: StudioAddress, read: GateRead, binding: WorkflowBinding | null): Promise<StudioAgentRowView> {
 const assessed = binding === null ? null : await finishedOn(db, address.accountId, read.run, "plan", "agent", binding);
 const actor = assessed?.outcome.actor;
 if (assessed !== null && actor?.kind === "agent") {
  const passed = assessed.outcome.result === "pass";
  const client = read.agentGrants.find((grant) => grant.clientId === actor.clientId)?.clientName ?? actor.clientId;
  const person = actor.onBehalfOf === address.accountId ? "you" : "a person";
  return { state: "assessed", passed, text: `Assessed by ${client} for ${person}: ${passed ? "passed" : "not passed"} on plan revision ${assessed.payload.planRevision}` };
 }
 if (read.agentGrants.some((grant) => grant.revokedAt === null)) return { state: "waiting", passed: null, text: "Waiting for a connected agent" };
 return { state: "connect", passed: null, text: "Connect an agent" };
}

/** A gate's status and reason in the evaluation's graph. */
function gateNodeOf(graph: WorkflowGraphView, gate: "plan" | "board"): { readonly status: WorkflowStatus; readonly reason: string } {
 const node = unitViewOf(graph, INTENT_UNIT.id)?.gates.find((item) => item.id === gate);
 if (node === undefined) throw new Error(`the evaluation holds no ${gate} gate on the intent unit`);
 return { status: node.status, reason: node.reason };
}

/** A finished gate action read from its record: its payload and its recorded outcome. */
interface FinishedGate {
 readonly payload: StudioGateActionPayload;
 readonly outcome: StudioGateOutcome;
}

/** The newest evidence of one gate, authority and binding, read with its action's record. Null when no evidence sits on that binding. */
async function finishedOn(db: StateDatabase, accountId: string, run: StudioRunValue, gate: "plan" | "board", authority: "instrument" | "agent", binding: WorkflowBinding): Promise<FinishedGate | null> {
 const key = studioDigest(binding);
 const matches = run.evidence.filter((item) => item.unitId === INTENT_UNIT.id && item.gate === gate && item.authority === authority && studioDigest(item.binding) === key);
 const newest = matches[matches.length - 1];
 if (newest === undefined) return null;
 const action = await db.get<Action>(hostedActionPath(accountId, newest.evidenceId));
 if (action === null || action.result === null) throw new Error(`the finished action of the ${gate} gate is absent`);
 return { payload: action.payload as unknown as StudioGateActionPayload, outcome: action.result as unknown as StudioGateOutcome };
}

function notDecided(): StudioGreenlightRow {
 return { status: "not_decided", decidedBy: null };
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

function byOf(author: Principal, person: StudioPerson): "you" | "a person" {
 return author.kind === "person" && author.accountId === person.accountId ? "you" : "a person";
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

/** The page a Change hold links to (L80). */
export type StudioHoldLink = "/account/keys" | "/account/limits";

/** The copy the keys screen shows above its rows (screen 3), verbatim. */
export const STUDIO_KEYS_TEXT = "Change runs on your own model key. A saved key is sealed and used only for the changes you ask for.";
/** The copy the disabled Change control shows when no OpenAI or Gemini key is saved (L80), verbatim. */
export const STUDIO_NO_KEY_TEXT = "Change runs on your own model key. Save an OpenAI or Gemini key to use it.";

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

/** The proposal screen (screen 8). Built from the change preview and the record on read; nothing is stored. */
export interface StudioProposalView {
 /** The proposal's id. */
 readonly proposalId: string;
 /** The status: proposed, needs_clarification, refused, expired, or the decision (accepted, rejected). */
 readonly status: StudioProposalStatus;
 /** The person's request text and the revision it names. */
 readonly request: { readonly text: string; readonly baseRevision: number };
 /** "Hosted · <provider> <model> · reserved up to $<max> · cost $<settled> (provisional, from the provider's reported usage)", or null when the proposal records no operation. */
 readonly interpreterLine: string | null;
 /** The refusal's code and message, or null. */
 readonly refusal: { readonly code: string; readonly message: string } | null;
 /** The clarification question and its readings, or null when none is needed. */
 readonly clarification: { readonly question: string; readonly readings: readonly { readonly id: string; readonly summary: string }[] } | null;
 /** The operations the proposal would apply, with the value before and after. */
 readonly diff: readonly StudioDiffRow[];
 /** The four plan preflight checks on the proposed plan, or null when the proposed plan does not compile. */
 readonly preflight: readonly StudioCheckView[] | null;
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

/** The Change control of the pages screen (L80): available, or held with the copy and the page that clears it. Reads only. */
async function changeControl(db: StateDatabase, address: StudioAddress, interpreter: boolean): Promise<StudioChangeControl> {
 if (!interpreter) return { available: false, hold: STUDIO_COPY.changeUnavailable, link: null };
 const availability = await studioInterpretationAvailability(db, address, PAGES_STATION);
 if (availability.status === "available") return { available: true, hold: null, link: null };
 const { hold } = availability;
 return {
  available: false,
  hold: hold.reason === "credential_unavailable" ? STUDIO_NO_KEY_TEXT : `${hold.why} ${hold.clears}`,
  link: hold.link === "keys" ? "/account/keys" : hold.link === "limits" ? "/account/limits" : null,
 };
}

const usd = (micros: number): string => `$${(micros / 1_000_000).toFixed(4)}`;

/** The interpreter line of a proposal, read from its operations. Null when the proposal records none. */
function interpreterLineOf(interpreter: StudioProposalPreview["interpreter"]): string | null {
 if (interpreter.operationCount === 0 || interpreter.provider === null || interpreter.model === null) return null;
 const cost = interpreter.settledMicros === null ? "cost pending" : `cost ${usd(interpreter.settledMicros)}`;
 const quoted = interpreter.quotedCandidates === undefined ? "" : ` · cheapest of ${interpreter.quotedCandidates} quoted`;
 return `Hosted · ${interpreter.provider} ${interpreter.model}${quoted} · reserved up to ${usd(interpreter.reservedMaximumMicros)} · ${cost} (provisional, from the provider's reported usage)`;
}

/** The proposal view of a change preview and its record (screen 8). Pure: reads nothing and writes nothing. */
export function studioProposalViewOf(preview: StudioProposalPreview, record: StudioProposalRecord): StudioProposalView {
 const refusal = preview.refusal ?? (preview.validation.ok ? null : preview.validation.refusal);
 const status: StudioProposalStatus =
  preview.decision !== null ? (preview.decision.outcome === "accepted" ? "accepted" : "rejected") : preview.expired ? "expired" : preview.status;
 return {
  proposalId: preview.proposalId,
  status,
  request: { text: record.request.text, baseRevision: record.request.target.baseRevision },
  interpreterLine: interpreterLineOf(preview.interpreter),
  refusal: refusal === null ? null : { code: refusal.code, message: refusal.detail },
  clarification: preview.clarification,
  diff: preview.diff.map((row) => ({ op: row.op, path: row.path, before: row.before, after: row.after })),
  preflight: preview.preflight === null ? null : preview.preflight.checks.map((check) => ({ instrument: check.instrument, check: check.check, result: check.result, reasons: check.reasons })),
 };
}

/** The Connected agents screen (screen 10), built from the account's grants. Pure: the server reads the grants. */
export function studioAgentsViewOf(grants: readonly StudioAgentGrant[]): StudioAgentsView {
 return {
  agents: grants.map((grant): StudioAgentView => {
   const connected = grant.revokedAt === null;
   return {
    grantId: grant.grantId,
    clientId: grant.clientId,
    client: grant.clientName,
    grantedAt: new Date(grant.createdAt).toISOString(),
    status: connected ? "connected" : "revoked",
    revoke: connected ? { method: "POST", path: `/account/agents/${encodeURIComponent(grant.grantId)}/revoke` } : null,
   };
  }),
 };
}
