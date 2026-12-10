/** Read models for production creation, account settings and change proposals. */
import { hostedProductionPath, type Json, type Production, type StateDatabase } from "../production-state.ts";
import type { StudioPerson, StudioProposalRecord } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { isStudioState } from "./kind.ts";
import type { ChangeProposal } from "../../../../core/src/studio/change-proposal.ts";
import type { StudioProposalPreview } from "./change.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { AgentExecutorChoice } from "./agent-executor.ts";
import { parseStudioTitle, studioTitlePath } from "./title.ts";
import type { CreativeStation } from "../../../../core/src/studio/common.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent } from "./audio/consent.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { changeScopeOf } from "./change-scope.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "./stage-registry.ts";
import { productionMedium } from "./commission-store.ts";
import { studioDayMonth, studioMoney, type StudioLineLink } from "./stage-view.ts";



/** The copy the M1 screens show that does not come from a document. */
export const STUDIO_COPY = {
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
 readonly effectiveStatus?: "connected" | "reconnect_required" | "revoked";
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
 readonly status: "connected" | "reconnect_required" | "revoked";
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



/** Shown when no supported language-model provider key is saved. */
export const STUDIO_NO_KEY_TEXT = "No language-model provider key is saved.";

/**
 * A proposal's status as the proposal screen shows it: the change pipeline's status, the decision once one is made, or
 * `applied` when its revision was written but its decision never recorded.
 */
export type StudioProposalStatus = ChangeProposal["status"] | "accepted" | "rejected" | "applied";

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
 /** The status: proposed, needs_clarification, refused, expired, the decision (accepted, rejected), or applied. */
 readonly status: StudioProposalStatus;
 /** The person's request text and the revision it names. */
 readonly request: { readonly text: string; readonly baseRevision: number };
 /** Hosted interpreter, with the current reservation or cost and a listed-rate qualifier when provisional; null without an operation. */
 readonly interpreterLine: string | null;
 /** The interpreter operation summary (operation id and exact micro-USD settlement), or null when the proposal records no operation. */
 readonly interpreter?: StudioProposalInterpreterView | null;
 /** The refusal's code and message, or null. */
 readonly refusal: { readonly code: string; readonly message: string } | null;
 readonly inherited?: { readonly title: string; readonly href: string };
 /** The clarification question and its readings, or null when none is needed. */
 readonly clarification: { readonly question: string; readonly readings: readonly { readonly id: string; readonly summary: string; readonly operations: readonly StudioDiffRow[] }[] } | null;
 /** The operations the proposal would apply, with the value before and after. */
 readonly diff: readonly StudioDiffRow[];
 /** The four plan preflight checks on the proposed plan, or null when the proposed plan does not compile. */
 readonly preflight: readonly StudioCheckView[] | null;
 readonly goesOutOfDate: readonly string[];
 readonly paidRegeneration: "none";
 readonly decision: { readonly outcome: "accepted" | "rejected"; readonly by: string; readonly at: string; readonly reason: string | null; readonly revision: number | null } | null;
 /**
  * Present only while `applied`: the revision the proposal wrote, the reading that finishing sends (the clarification
  * then lists only the readings that give that revision), and whether anything in the proposal can finish it.
  */
 readonly applied?: { readonly revision: number; readonly readingId: string | null; readonly completes: boolean };
}

/** The proposal page's stage and server-printed navigation. */
export interface StudioProposalPageView extends StudioProposalView {
 readonly stageId: CreativeStation;
 readonly revisionLine: string;
 readonly stageLink: { readonly text: string; readonly path: string };
}

/** A proposal's diff may quote the exact base revision, including its recorded input lineage. */
export async function assertStudioProposalConsent(db: StateDatabase, address: StudioAddress, record: StudioProposalRecord, clock: () => number = Date.now): Promise<void> {
 const target = record.request.target;
 const base = await readStudioArtifact(db, { ...address, artifactId: target.artifactId, revision: target.baseRevision });
 if (base === null) {
  if (target.artifactId.startsWith("recording/") || target.artifactId.startsWith("transcript/")) throw new StudioViewRefused("not_found", "Recording consent is unavailable.");
  return;
 }
 const snapshot = await captureStudioAudioConsent(db, address);
 const ref = { artifactId: base.revision.artifactId, revision: base.revision.revision, digest: base.revision.digest };
 if (!(await db.transaction((tx) => studioAudioReviewConsent(tx, address, new Date(clock()).toISOString(), snapshot, { refs: [ref], digests: [] }))).covered) {
  throw new StudioViewRefused("not_found", "Recording consent is unavailable.");
 }
}

export async function studioProposalPageView(db: StateDatabase, address: StudioAddress, record: StudioProposalRecord, view: StudioProposalView): Promise<StudioProposalPageView> {
 const target = record.request.target;
 const base = await readStudioArtifact(db, { ...address, artifactId: target.artifactId, revision: target.baseRevision });
 const medium = await productionMedium(db, address);
 const scope = base === null ? null : changeScopeOf(base.revision.type, medium);
 if (scope === null) throw new StudioViewRefused("not_found", "proposal stage not found");
 const registry = loadStudioStageRegistry();
 const label = effectiveStageDefinition(registry, scope.stageId, { medium, form: null, story: null }).definition.label;
 await assertStudioProposalConsent(db, address, record);
 return {
  ...view,
  stageId: scope.stageId,
  revisionLine: `${label.toLowerCase()} revision ${target.baseRevision}`,
  stageLink: { text: `${label} revision ${view.decision?.revision ?? view.applied?.revision ?? target.baseRevision}`, path: `/studio/${encodeURIComponent(address.productionId)}/${encodeURIComponent(scope.stageId)}` },
 };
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
  preview.decision !== null ? (preview.decision.outcome === "accepted" ? "accepted" : "rejected") : preview.expired ? "expired" : preview.applied !== null ? "applied" : preview.status;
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
  ...(preview.inherited === undefined ? {} : { inherited: { title: preview.inherited.title, href: preview.inherited.href } }),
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
  ...(preview.applied === null ? {} : { applied: preview.applied }),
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
   ? { line: STUDIO_NO_KEY_TEXT, links: [{ text: "Providers", path: "/account/providers" }] }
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
    status: grant.effectiveStatus ?? (connected ? "connected" : "revoked"),
    revoke: connected ? { method: "POST", path: `/account/agents/${encodeURIComponent(grant.grantId)}/revoke` } : null,
   };
  }),
 };
}
