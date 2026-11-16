/**
 * The studio service facade: production, account and stage operations used by the server.
 * Create and proposal acceptance advance the production's intent after their writes.
 */
import type { IsProvenPredicate } from "../../../../core/src/measurability.ts";
import { creativeStationSchema } from "../../../../core/src/studio/common.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { StageNoteAnchor } from "../../../../core/src/studio/stage-note.ts";
import { hostedProductionPath, type Json, type Production, type StateDatabase } from "../production-state.ts";
import { studioDigest, type StudioAssertionVerifier, type StudioChangeInterpreter, type StudioPerson } from "./contract.ts";
import type { StudioHostedExecutor, StudioToolPort, StudioWorkDispatcher } from "./agent-ports.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { changeScopeOf } from "./change-scope.ts";
import { createStudioCommission, ensureStudioIndexEntry, ensureStudioTitle, studioProductionIdOf, type CreateStudioCommissionInput } from "./commission.ts";
import { readStudioCommission } from "./commission-store.ts";
import { afterStudioAct } from "./after-act.ts";
import type { StudioAddress } from "./controller-core.ts";
import { recompileStudioPlan } from "./controller.ts";
import { isStudioState } from "./kind.ts";
import { seedStudioStarter } from "./starter.ts";
import { acceptStudioProposal, loadStudioProposal, rejectStudioProposal, requestStudioChange, studioProposalPreview, type DecideStudioProposalInput, type RequestStudioChangeInput, type RequestStudioChangeResult } from "./change.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { assertStageNotesCanAccept, assertStageNotesCanSendBack, noteStates, openNoteBodies, pinStageNote, readStageCalls, readStageCallsHead, readStageNoteSends, readStageNotes, readStageNotesHead, readStageSourceFence, recordStageCall, stageCallFence, StudioStageCallRefused, withdrawStageNote, type StudioNoteState, type StudioStageCallView, type StudioStageDecisionHandler } from "./stage-calls.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { readStudioHomeView, readStudioProductionFrame, readStudioStageCallView, readStudioStageView, type StageId, type StudioHomeView, type StudioProductionFrameView, type StudioStageView, type StudioStageViewOptions } from "./stage-view.ts";
import { STUDIO_STAGE_MODULES } from "./stages/index.ts";
import type { PreparedStudioDecision } from "./review.ts";
import {
 
 parseStudioTitle,
 readStudioKeysView,
 readStudioLimitsView,
 studioAgentsViewOf,
 studioProductionOf,
 StudioViewRefused,
 studioProposalViewOf,
 studioTitlePath,
 type StudioAgentGrant,
 type StudioAgentsView,
 type StudioKeysView,
 type StudioLimitsView,
 type StudioProposalView,
} from "./views.ts";

export { studioNewView } from "./views.ts";
export { studioProductionIdOf } from "./commission.ts";
export type { StudioAgentGrant, StudioAgentsView, StudioKeysView, StudioLimitsView, StudioNewView, StudioProposalView } from "./views.ts";
export type { StageId, StudioHomeView, StudioProductionFrameView, StudioStageView, StudioStageViewOptions } from "./stage-view.ts";
export type { PreparedStudioDecision } from "./review.ts";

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
 readonly agentExecutor?: StudioHostedExecutor;
 readonly workDispatcher?: StudioWorkDispatcher;
 readonly tools?: StudioToolPort;
}


export type CreateStudioProductionInput = {
 readonly accountId: string;
 readonly person: StudioPerson;
 readonly title: string;
 readonly createToken: string;
} & ({ readonly from?: "example" } | ({ readonly from: "brief" } & Pick<CreateStudioCommissionInput, "form" | "medium" | "story" | "ask">));

/**
 * Creates the studio production from the starter (L42 to L46), or replays a create with the same account and token. Writes
 * the starter, then the title and the account's index entry; a replay writes nothing it has already written. Refuses an
 * outbox-v2 production with the same id, a title that differs from the stored one, and a person outside the account.
 */
export async function createStudioProduction(rt: StudioRuntime, input: CreateStudioProductionInput): Promise<{ readonly productionId: string }> {
 if (input.from === "brief") return createStudioCommission(rt, input);
 const title = input.title.trim();
 if (!boundedText(title)) throw new StudioViewRefused("invalid_input", "a title is 1 to 200 bytes");
 if (!boundedText(input.createToken)) throw new StudioViewRefused("invalid_input", "a create token is 1 to 200 bytes");
 if (input.person.accountId !== input.accountId) throw new StudioViewRefused("forbidden", "only the account's own person creates its productions");
 const productionId = studioProductionIdOf(input.accountId, input.createToken);
 const address: StudioAddress = { accountId: input.accountId, productionId };
 const existing = await rt.db.get<Production>(hostedProductionPath(input.accountId, productionId));
 if (existing !== null && !isStudioState(existing.state)) throw new StudioViewRefused("not_studio", "the production id belongs to another kind of production");
 if (await readStudioCommission(rt.db, address) !== null) throw new StudioViewRefused("conflict", "the create token already names a commission");
 const storedTitle = await rt.db.get<Json>(studioTitlePath(input.accountId, productionId));
 if (storedTitle !== null && parseStudioTitle(storedTitle) !== title) throw new StudioViewRefused("conflict", "the production already has a different title");
 const clock = rt.clock ?? Date.now;
 await seedStudioStarter(rt.db, address, input.person, { clock });
 const compiled = await recompileStudioPlan(rt.db, address, { clock });
 if (compiled.failures.length > 0) throw new StudioViewRefused("conflict", "the starter does not compile");
 await ensureStudioTitle(rt.db, address, title);
 await ensureStudioIndexEntry(rt.db, input.accountId, productionId, new Date(clock()).toISOString());
 await afterStudioAct(rt, address, { kind: "commission" });
 return { productionId };
}

export function studioHomeView(rt: StudioRuntime, accountId: string, person: StudioPerson, options: StudioStageViewOptions): Promise<StudioHomeView> {
 return readStudioHomeView(rt, accountId, person, options);
}

export async function studioProductionFrame(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, options: StudioStageViewOptions): Promise<StudioProductionFrameView> {
 await assertStudioPerson(rt.db, address, person);
 return readStudioProductionFrame(rt, address, person, options);
}

export async function studioStageView(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, stageId: StageId, options: StudioStageViewOptions): Promise<StudioStageView> {
 await assertStudioPerson(rt.db, address, person);
 return readStudioStageView(rt, address, person, stageId, options);
}

export interface StudioStageCallInput { readonly person: StudioPerson; readonly stageId: StageId; readonly call: "accept" | "send_back"; readonly viewDigest: string }
export async function studioStageCall(rt: StudioRuntime, address: StudioAddress, input: StudioStageCallInput, options: StudioStageViewOptions): Promise<{ readonly callId: string }> {
 const view = await readStudioStageCallView(rt, address, input.person, input.stageId, options);
 if (view.viewDigest !== input.viewDigest) throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
 return recordStageCall(rt, address, { person: input.person, call: input.call, clientViewDigest: input.viewDigest, view });
}

export interface StudioPinStageNoteInput { readonly person: StudioPerson; readonly stageId: StageId; readonly viewDigest: string; readonly body: string; readonly anchor?: StageNoteAnchor }
export async function studioPinStageNote(rt: StudioRuntime, address: StudioAddress, input: StudioPinStageNoteInput, options: StudioStageViewOptions): Promise<{ readonly noteId: string }> {
 const view = await readStudioStageCallView(rt, address, input.person, input.stageId, options);
 if (view.viewDigest !== input.viewDigest) throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
 return pinStageNote(rt, address, { person: input.person, clientViewDigest: input.viewDigest, view, body: input.body, ...(input.anchor === undefined ? {} : { anchor: input.anchor }) });
}

export async function studioWithdrawStageNote(rt: StudioRuntime, address: StudioAddress, input: { readonly person: StudioPerson; readonly stageId: StageId; readonly noteId: string }): Promise<{ readonly noteId: string }> {
 await assertStudioPerson(rt.db, address, input.person);
 return withdrawStageNote(rt, address, input);
}


function boundedText(value: string): boolean {
 return value.length > 0 && Buffer.byteLength(value, "utf8") <= 200;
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
 const previewInput = { ...input, release: input.release ?? rt.release ?? STUDIO_GATE_RELEASE };
 const preview = await studioProposalPreview(rt, address, previewInput);
 const readings = await Promise.all((preview.clarification?.readings ?? []).map(async (reading) =>
  [reading.id, await studioProposalPreview(rt, address, { ...previewInput, readingId: reading.id })] as const));
 return studioProposalViewOf(preview, record, input.person, Object.fromEntries(readings));
}

/** Accepts a proposal (L59). A replay returns the revision it wrote. */
export async function studioAcceptProposal(rt: StudioRuntime, address: StudioAddress, input: DecideStudioProposalInput): Promise<{ readonly revision: number }> {
 if (input.person.kind !== "person" || input.person.accountId !== address.accountId) return acceptStudioProposal(rt, address, input);
 const record = await loadStudioProposal(rt.db, address, input.proposalId);
 const target = record?.request.target;
 const recordedStage = creativeStationSchema.safeParse(record?.context.items.find((item) => item.kind === "station-scope")?.id);
 const base = recordedStage.success || target === undefined ? null : await readStudioArtifact(rt.db, { ...address, artifactId: target.artifactId, revision: target.baseRevision });
 const stageId = recordedStage.success ? recordedStage.data : (base === null ? null : changeScopeOf(base.revision.type)?.stageId ?? null);
 const accepted = await acceptStudioProposal(rt, address, input);
 await afterStudioAct(rt, address, target !== undefined && stageId !== null
  ? { kind: "version", stageId, artifactId: target.artifactId, revision: accepted.revision }
  : { kind: "work_finished" });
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

export interface StudioPrepareStageDecisionInput { readonly person: StudioPerson; readonly stageId: StageId; readonly call: "accept" | "send_back"; readonly viewDigest: string }
export async function studioPrepareStageDecision(rt: StudioRuntime, address: StudioAddress, input: StudioPrepareStageDecisionInput, options: StudioStageViewOptions): Promise<PreparedStudioDecision> {
 await assertStudioPerson(rt.db, address, input.person);
 const definition = loadStudioStageRegistry().byId[input.stageId];
 const handler = decisionHandler(input.stageId);
 if (definition.decision?.applies === "when_open" && !(await handler.view(rt, address, input.person, options.reads)).ready) {
  throw new StudioStageCallRefused("not_a_decision", "this stage has no decision open");
 }
 const view = await readStudioStageCallView(rt, address, input.person, input.stageId, options);
 if (!view.decisionStage) throw new StudioStageCallRefused("not_a_decision", "this stage has no decision open");
 if (view.viewDigest !== input.viewDigest) throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
 const notes = await decisionNotes(rt.db, address, input.stageId, view);
 let reason: string | null = null;
 if (input.call === "accept") assertStageNotesCanAccept(notes);
 else {
  assertStageNotesCanSendBack(notes);
  reason = openNoteBodies(notes).join("\n\n");
 }
 const shown = await handler.view(rt, address, input.person, options.reads);
 await assertDecisionFence(rt.db, address, view);
 return handler.prepare(rt, address, { person: input.person, viewDigest: shown.viewDigest, call: input.call, reason });
}

export interface StudioRecordStageDecisionInput { readonly person: StudioPerson; readonly stageId: StageId; readonly challengeId: string; readonly response: Json }
export async function studioRecordStageDecision(rt: StudioRuntime, address: StudioAddress, input: StudioRecordStageDecisionInput, options: { readonly verifier: StudioAssertionVerifier }): Promise<{ readonly decisionIds: readonly string[] }> {
 await assertStudioPerson(rt.db, address, input.person);
 const handler = decisionHandler(input.stageId);
 const prepared = await handler.prepared(rt, address, input.challengeId);
 if (prepared?.call === "accept") {
  const notes = await decisionNotes(rt.db, address, input.stageId);
  // A note pinned between this check and the handler's transaction is not caught.
  assertStageNotesCanAccept(notes);
 }
 // The handler preserves its own unknown, expired and consumed challenge refusals.
 return handler.record(rt, address, { person: input.person, challengeId: input.challengeId, response: input.response }, options);
}

function decisionHandler(stageId: StageId): StudioStageDecisionHandler {
 const definition = loadStudioStageRegistry().byId[stageId];
 if (definition === undefined) throw new StudioStageCallRefused("not_found", "stage not found");
 const handler = STUDIO_STAGE_MODULES[stageId].decision;
 if (definition.decision === null || handler === undefined || handler.id !== definition.decision.handler) {
  throw new StudioStageCallRefused("not_a_decision", "this stage has no decision handler");
 }
 return handler;
}

async function decisionNotes(db: StateDatabase, address: StudioAddress, stageId: StageId, view?: StudioStageCallView): Promise<readonly StudioNoteState[]> {
 if (view !== undefined) await assertDecisionFence(db, address, view);
 const [callsHead, notesHead] = await Promise.all([readStageCallsHead(db, address, stageId), readStageNotesHead(db, address, stageId)]);
 const [calls, records] = await Promise.all([readStageCalls(db, address, stageId, callsHead), readStageNotes(db, address, stageId, notesHead)]);
 const sends = await readStageNoteSends(db, address, stageId, calls);
 if (view !== undefined) await assertDecisionFence(db, address, view);
 return noteStates(records, sends);
}

async function assertDecisionFence(db: StateDatabase, address: StudioAddress, view: StudioStageCallView): Promise<void> {
 const [calls, notes, source] = await Promise.all([
  readStageCallsHead(db, address, view.stageId), readStageNotesHead(db, address, view.stageId),
  readStageSourceFence(db, address, view.fence.source.series?.id ?? null),
 ]);
 if (studioDigest(stageCallFence(view.binding, calls, notes, source)) !== studioDigest(view.fence)) {
  throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
 }
}

/** Refuses another account before reading the production. */
async function assertStudioPerson(db: StateDatabase, address: StudioAddress, person: StudioPerson): Promise<void> {
 if (person.kind !== "person" || person.accountId !== address.accountId) throw new StudioStageCallRefused("not_found", "studio production not found");
 await studioProductionOf(db, address);
}

