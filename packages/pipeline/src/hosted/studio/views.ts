/**
 * View models of the studio screens M1 builds (Phase D slice B10, milestone M1): studio home (screen 5), new production
 * (screen 6) and pages (screen 7), as plain serialisable JSON. Reads only: every function here calls `db.get` and
 * `db.listActions` and nothing else, so a recording store sees no write. No view carries a key, a code, a token or an
 * email. The client sets every string a person reads through textContent.
 *
 * M1 reads productions whose intent has not started, so the gate statuses are `not_started` and no run, review or
 * evaluation is read. M2 adds the proposal and the Change availability, M3 the plan checks and the agent row, M4 the
 * greenlight. Each addition is a new field or a new view, never a change to a field M1 already names.
 */
import { hostedAccountKey, hostedProductionPath, type Json, type Production, type StateDatabase } from "../production-state.ts";
import { readStudioArtifact, type StudioArtifactRead } from "./artifact-store.ts";
import type { StudioPerson } from "./contract.ts";
import { outstandingStudioActions, readStudioPlanPointer, type StudioAddress } from "./controller-core.ts";
import { isStudioState } from "./kind.ts";
import { STUDIO_STARTER } from "./starter.ts";
import type { Principal } from "../../../../core/src/studio/common.ts";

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

/** One check of a plan gate's latest evidence. M1 has no evidence, so every checks list is empty. */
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

/** An intent gate as M1 shows it. M1 never starts intent, so the status is always `not_started`. */
export interface StudioGateView {
 /** The gate: the plan gate or the board gate. */
 readonly gate: "plan" | "board";
 /** The gate's status. */
 readonly status: "not_started";
 /** The reason code for the status. */
 readonly reason: "intent_not_started";
 /** The current plan revision, or null when no plan exists yet. */
 readonly planRevision: number | null;
 /** The checks of the latest evidence for the live binding. Always empty in M1. */
 readonly checks: readonly StudioCheckView[];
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

/** The Change control of the pages screen. Unavailable in M1: no interpreter is configured. */
export interface StudioChangeControl {
 /** True when a change can be requested. */
 readonly available: boolean;
 /** The line the disabled control shows, or null when available. */
 readonly hold: string | null;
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
export async function readStudioHomeItem(db: StateDatabase, address: StudioAddress): Promise<StudioHomeItem> {
 const core = await readCore(db, address);
 return {
  productionId: address.productionId,
  title: core.title,
  scriptRevision: core.script.pointer.revision,
  planRevision: core.planRevision,
  planGate: intentGate("plan", core.planRevision),
  boardGate: intentGate("board", core.planRevision),
  greenlight: notDecided(),
 };
}

/** The studio home list of an account, newest first. */
export async function readStudioHomeList(db: StateDatabase, accountId: string): Promise<StudioHomeList> {
 const items: StudioHomeItem[] = [];
 for (const entry of await readStudioIndexNewestFirst(db, accountId)) {
  items.push(await readStudioHomeItem(db, { accountId, productionId: entry.productionId }));
 }
 return { items };
}

/** The pages screen of one production, for the person who signs in to see it. */
export async function readStudioPagesView(
 db: StateDatabase,
 address: StudioAddress,
 person: StudioPerson,
 options: { readonly interpreter: boolean },
): Promise<StudioPagesView> {
 if (person.accountId !== address.accountId) throw new StudioViewRefused("not_found", "studio production not found");
 const core = await readCore(db, address);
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
  change: options.interpreter ? { available: true, hold: null } : { available: false, hold: STUDIO_COPY.changeUnavailable },
  intent: {
   planGate: intentGate("plan", core.planRevision),
   boardGate: intentGate("board", core.planRevision),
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

/** What every M1 view reads. Refuses a started production: M1 shows no run, review or evaluation. */
async function readCore(db: StateDatabase, address: StudioAddress): Promise<StudioCore> {
 const production = await studioProductionOf(db, address);
 const engine = objectOf(production.state, "production state").engine;
 if (engine !== null && engine !== undefined) {
  throw new StudioViewRefused("unsupported_in_m1", "intent has started; M1 shows productions before intent");
 }
 const title = await readStudioTitle(db, address);
 if (title === null) throw new Error("studio production has no title record");
 const script = await readStudioArtifact(db, { accountId: address.accountId, productionId: address.productionId, artifactId: SCRIPT_ARTIFACT });
 if (script === null) throw new Error("studio production has no script");
 const plan = await readStudioPlanPointer(db, address);
 return { title, script, planRevision: plan === null ? null : plan.revision };
}

function intentGate(gate: "plan" | "board", planRevision: number | null): StudioGateView {
 return { gate, status: "not_started", reason: "intent_not_started", planRevision, checks: [] };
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
