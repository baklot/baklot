import { STUDIO_AGENT_ROLES } from "../../../../core/src/studio/agent-roles.ts";
import { artifactRefSchema, creativeStationSchema, type ArtifactRef, type Principal, type StudioMedium } from "../../../../core/src/studio/common.ts";
import { validateBrief } from "../../../../core/src/studio/documents/brief.ts";
import { validateRecordingPlan } from "../../../../core/src/studio/documents/recording-plan.ts";
import { validateScript } from "../../../../core/src/studio/documents/script.ts";
import type { StateDatabase } from "../production-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import { StudioAccessRefused, assertStudioAccessCurrent, studioAccessOf, studioMemberProductions, type StudioAccess, type StudioViewer } from "./access.ts";
import { isStudioMediaAnchor } from "./anchors.ts";
import { loadStudioArtifacts, readStudioArtifact } from "./artifact-store.ts";
import { readStudioCommission } from "./commission-store.ts";
import { studioDigest, studioReviewHeadPath, type StudioRuntime } from "./contract.ts";
import { studioDeliveryManifestFiles } from "./delivery/manifest-files.ts";
import { studioMediaUrl } from "./media-store.ts";
import { studioReviewMediaFor, studioReviewMediaFrom, studioViewingDigests, type StudioReviewMediaRead } from "./review-media.ts";
import { studioReviewTargetUrl } from "./review-timeline.ts";
import { loadStudioReviewState, type StudioReviewState } from "./review.ts";
import { readStudioPlacement } from "./projects.ts";
import {
  loadStageBindingSource, noteStates, readStageCalls, readStageCallsHead, readStageNotes, readStageNotesHead, readStageNoteSends,
  readStageSourceFence, stageBindingFrom, StudioStageCallRefused,
  type StudioNoteState, type StudioStageBinding, type StudioStageSourceFence
} from "./stage-calls.ts";
import { effectiveStageDefinition, loadStudioStageRegistry, type StudioStageRegistry } from "./stage-registry.ts";
import { studioStageModuleFor } from "./stages/modules.ts";
import { studioShownDocumentAllowed, studioShownDocuments } from "./shown-documents.ts";
import {
  prepareStudioStageDocumentHold, readStudioHomeView, readStudioProductionFrame, readStudioStageView, STUDIO_DELIVERY_MEMBER_WHY, studioDayMonth, studioNothingMade,
  type StageId, type StageLink, type StudioEscalationChoice, type StudioHomeView, type StudioLoudnessChoice, type StudioMediaRef, type StudioProductionFrameView,
  type StudioStageCall, type StudioStageMade, type StudioMadeBy, type StudioStageNote, type StudioBlock, type StudioStageView, type StudioStageViewOptions, type StudioStageFile, type StudioDeliveryView,
} from "./stage-view.ts";
import type { StudioReads } from "./views.ts";

export type StudioOwnerAgentGrants = (ownerAccountId: string) => Promise<StudioReads["agentGrants"]>;

const APPROVER_STAGES: readonly StageId[] = ["storyboard", "sources", "shot-review", "cut-review", "package", "release"];
const SCREENER_STAGES: readonly StageId[] = ["screening"];

function matches(pattern: string, artifactId: string): boolean {
  const pieces = pattern.split("/");
  const value = artifactId.split("/");
  return pieces.length === value.length && pieces.every((part, index) => part === "*" || part === value[index]);
}

function definitionFor(registry: StudioStageRegistry, stageId: StageId, medium: StudioMedium) {
  return medium === "audio"
    ? effectiveStageDefinition(registry, stageId, { medium, form: null, story: null }).definition
    : registry.byId[stageId];
}

function shownAt(registry: StudioStageRegistry, stageId: StageId, shown: readonly ArtifactRef[], medium: StudioMedium): readonly ArtifactRef[] {
  const artifacts = definitionFor(registry, stageId, medium).artifacts;
  return shown.filter((ref) => ref.artifactId === artifacts.primary || artifacts.patterns.some((pattern) => matches(pattern, ref.artifactId)));
}

/** `shown` is read from this production's eligible current review, never from a request. */
export function studioVisibleStages(registry: StudioStageRegistry, viewer: StudioViewer, shown: readonly ArtifactRef[], medium: StudioMedium = "picture"): ReadonlySet<StageId> {
  if (viewer.kind === "owner" || viewer.role === "delegate") return new Set(registry.inPhaseOrder.map((stage) => stage.id));
  const applicable = (id: StageId) => medium !== "audio"
    || effectiveStageDefinition(registry, id, { medium, form: null, story: null }).notApplicable === null;
  const direct = viewer.role === "approver"
    ? APPROVER_STAGES.map((id) => medium === "audio" && id === "storyboard" ? "shot-plan" as const : id)
    : SCREENER_STAGES;
  const visible = new Set<StageId>(direct.filter(applicable));
  for (const stage of registry.inPhaseOrder) if (applicable(stage.id) && shownAt(registry, stage.id, shown, medium).length > 0) visible.add(stage.id);
  return visible;
}

export interface StudioMemberFrameView {
  readonly viewer: Extract<StudioViewer, { kind: "member" }>;
  readonly productionId: string;
  readonly title: string;
  readonly scope: string;
  readonly waiting: StageId;
  /** Status and count only; held work details remain with the owner. */
  readonly paused: boolean;
  readonly followOn: number;
  readonly phases: StudioProductionFrameView["phases"];
}

/** Projects the frame without copying spend or any future owner-only field. */
export function scopeStudioFrame(frame: StudioProductionFrameView, viewer: Extract<StudioViewer, { kind: "member" }>,
  visible: ReadonlySet<StageId>, restricted: ReadonlySet<StageId> = new Set(), medium: StudioMedium = "picture"): StudioMemberFrameView {
  const phases = frame.phases.map((phase) => ({
    id: phase.id, name: phase.name, number: phase.number,
    stages: phase.stages.filter((stage) => visible.has(stage.id)).map((stage) => ({
      id: stage.id, label: stage.label, purpose: stage.purpose,
      stamp: restricted.has(stage.id) ? "held" as const : stage.stamp, word: restricted.has(stage.id) ? "Held" as const : stage.word,
    })),
  })).filter((phase) => phase.stages.length > 0);
  const stages = phases.flatMap((phase) => phase.stages);
  const waiting = stages.find((stage) => eligible(viewer, stage.id, medium) && stage.stamp === "waiting_human") ?? stages[0];
  if (waiting === undefined) throw new StudioAccessRefused();
  return { viewer: { kind: "member", role: viewer.role }, productionId: frame.productionId, title: frame.title, scope: frame.scope, waiting: waiting.id, paused: frame.paused, followOn: frame.followOn, phases };
}

export interface StudioMemberHomeItem {
  readonly productionId: string;
  readonly title: string;
  readonly form: string | null;
  readonly formWord: string;
  readonly scope: string;
  readonly waiting: StudioHomeView["items"][number]["waiting"];
  readonly followOn: number;
}

/** The caller supplies separately authorized shared entries and the signed-in person's own entries. */
export function scopeStudioHome(canCreate: boolean, own: readonly StudioHomeView["items"][number][],
  shared: readonly StudioMemberHomeItem[]): { readonly canCreate: boolean; readonly items: readonly (StudioHomeView["items"][number] | StudioMemberHomeItem)[] } {
  const sharedItems = shared.map((item) => ({
    productionId: item.productionId, title: item.title, form: item.form, formWord: item.formWord, scope: item.scope,
    waiting: { id: item.waiting.id, label: item.waiting.label, stamp: item.waiting.stamp, word: item.waiting.word }, followOn: item.followOn,
  }));
  return { canCreate, items: [...(canCreate ? own : []), ...sharedItems] };
}

export interface StudioMemberStageView {
  readonly viewer: Extract<StudioViewer, { kind: "member" }>;
  readonly productionId: string;
  readonly productionTitle: string;
  readonly stage: StudioStageView["stage"];
  readonly status: StudioStageView["status"];
  readonly version: number | null;
  readonly call: StudioStageCall;
  readonly made: StudioStageMade;
  /** Mix only: the owner's loudness choice as the owner's view has it, never choosable here (L-EDIT 6.7). */
  readonly loudness?: StudioLoudnessChoice;
  readonly madeWhen: string | null;
  readonly inherited: StudioStageView["inherited"];
  readonly share: null;
  readonly change: null;
  readonly notes: readonly StudioStageNote[];
  readonly tools: StudioStageView["tools"];
  readonly agents: StudioStageView["agents"];
  readonly empty: StudioStageView["empty"];
  readonly detailsNote: StudioStageView["detailsNote"];
  readonly versions: StudioStageView["versions"];
  readonly inputs: Exclude<StudioStageView["inputs"], "every">;
  readonly feeds: readonly [];
  readonly cost: readonly [];
  readonly files: readonly StudioStageFile[];
  /** Destinations and Archive only: a member's delivery area holds no file, link or export and no control, only the sentence that says why. */
  readonly delivery?: StudioDeliveryView;
  readonly next: StageLink | null;
  readonly viewDigest: string;
}

/** Read from this production's review-media records and source stage's note records, not from a request. */
export interface StudioMemberPlayerSource {
  readonly address: StudioAccess["address"];
  readonly stageId: StageId;
  readonly versions: readonly { readonly version: number; readonly recordId: string; readonly digests: readonly string[]; readonly eligible: boolean }[];
  readonly notes: readonly StudioStageNote[];
  readonly noteRecords: readonly StudioNoteState[];
}

/** A review version grants access to the named person in their current role. */
export function studioReviewVersionEligible(version: StudioReviewState["versions"][number]["version"],
  role: "approver" | "screener" | "delegate", accountId: string): boolean {
  return (version.eligibleReviewersByRole[role] ?? []).some((person) => person.kind === "person" && person.accountId === accountId);
}

/** A single review version must name the person and every digest in the media copy. */
export function studioReviewMediaEligible(review: StudioReviewState, role: "approver" | "screener" | "delegate", accountId: string, digests: readonly string[]): boolean {
  return digests.length > 0 && review.versions.some(({ version }) =>
    studioReviewVersionEligible(version, role, accountId) && digests.every((digest) => version.viewingDigests.includes(digest)));
}

/** Suppress note-source reads that are outside the member's review versions. */
export function scopedStudioTimelineOptions(rt: StudioRuntime, access: StudioAccess, options: StudioStageViewOptions): StudioStageViewOptions {
  if (access.viewer.kind !== "member") return options;
  const viewer = access.viewer;
  return {
    ...options, allowTimelineSource: async (stageId, version) => {
      const allowed = await rt.db.transaction(async (tx) => {
        await assertStudioAccessCurrent(tx, access);
        const [state, media, manifest] = await Promise.all([
          loadStudioReviewState(tx, access.address), studioReviewMediaFrom(tx, access.address, stageId, version),
          viewer.role === "approver" && stageId === "package"
            ? readStudioArtifact({ get: tx.get.bind(tx), transaction: (body) => body(tx), listActions: async () => { throw new Error("actions are not read by scoped media"); } }, { ...access.address, artifactId: "delivery-manifest" }) : Promise.resolve(null),
        ]);
        const direct = manifest !== null && manifest.revision.revision === version && studioDeliveryManifestFiles(manifest.content).length > 0;
        return media !== null && (direct || studioReviewMediaEligible(state, viewer.role, access.person.accountId, studioViewingDigests(media)));
      });
      return allowed && (options.allowTimelineSource === undefined || await options.allowTimelineSource(stageId, version));
    }
  };
}

export type StudioMemberPatternMade = Extract<StudioStageMade, { readonly kind: "document" | "table" | "checks" }>;
export interface StudioMemberPatternDocument {
  readonly ref: ArtifactRef;
  readonly made: StudioMemberPatternMade;
}

// Every new block shape needs an explicit security decision before a producer can include it here.
const PATTERN_DOCUMENT_BLOCKS = {
  rows: true, read: true, heading: true, list: true, quote: true, points: true, table: true,
  page: true, shots: true, beats: true, source: true, archive: true,
  sketch: false, release: false, board: false, mark: false, swatches: false,
  stills: false, uploads: false, "shot-details": false,
  // Imported records are the owner's: a member has no access to an import, so no pattern document may carry them.
  records: false,
} as const satisfies Record<StudioBlock["type"], boolean>;

/** A producer calls this with output made from this one stored artifact, never the combined owner view. */
export function studioPatternDocument(ref: ArtifactRef, made: StudioStageMade): StudioMemberPatternDocument {
  const parsed = artifactRefSchema.safeParse(ref);
  if (!parsed.success || (made.kind !== "document" && made.kind !== "table" && made.kind !== "checks")
    || made.blocks.length === 0 || made.blocks.some((block) => block === null || typeof block !== "object"
      || !Object.hasOwn(PATTERN_DOCUMENT_BLOCKS, block.type) || PATTERN_DOCUMENT_BLOCKS[block.type] !== true)) {
    throw new StudioAccessRefused();
  }
  return { ref: parsed.data, made };
}

export interface StudioMemberProjectionInput {
  /** Obtained on this request from studioAccessOf, not from request data. */
  readonly access: StudioAccess & { readonly viewer: Extract<StudioViewer, { kind: "member" }> };
  readonly registry: StudioStageRegistry;
  /** The owner's projection of the production, read under the same binding as the member decision. */
  readonly stage: StudioStageView;
  readonly frame: StudioProductionFrameView;
  readonly binding: StudioStageBinding;
  readonly notes: readonly StudioNoteState[];
  /** Required for a player; sourced from its own stage, not the embedding stage. */
  readonly playerSource?: StudioMemberPlayerSource | null;
  /** Review documents supplied by the review engine, including their exact revisions and digests. */
  readonly shown: readonly ArtifactRef[];
  /** Validated production medium, read by the server, never supplied by the viewer. */
  readonly medium?: StudioMedium;
  /** A sound plan built only from the exact documents shown in this member's current review. */
  readonly audioPlanMade?: StudioStageMade;
  /** Producer-built per-artifact results, never request data or a combined owner projection. */
  readonly patternDocuments?: readonly StudioMemberPatternDocument[];
  /** Files computed from the currently bound, validated handoff manifest. */
  readonly deliveryFiles?: StudioStageView["files"];
  readonly versionAuthors: ReadonlyMap<number, Principal>;
  readonly callActor: Principal | null;
  /** The handler's view of this call for the authenticated member, or null when no handler exists. */
  readonly memberDecision: { readonly ready: boolean; readonly why: string | null; readonly viewDigest: string; readonly choices?: readonly StudioEscalationChoice[] | null } | null;
  readonly hasPasskey: boolean;
  readonly madeAuthor: Principal | null;
  readonly timeZone: string;
  /** Stages whose current reviews include a version this member cannot inspect. */
  readonly restrictedStages?: ReadonlySet<StageId>;
}

function personName(principal: Principal | null, input: StudioMemberProjectionInput, stageId: StageId = input.stage.stage.id): string {
  if (principal?.kind === "person") {
    if (principal.accountId === input.access.person.accountId) return "You";
    return principal.accountId === input.access.address.accountId ? input.access.ownerEmail : "Another reviewer";
  }
  if (principal?.kind === "agent") {
    const definition = input.registry.byId[stageId];
    const role = definition.maker.kind === "agent" ? definition.maker.role : definition.readers[0];
    return role === undefined ? "Agent" : STUDIO_AGENT_ROLES[role].label;
  }
  return principal?.kind === "system" ? "Studio" : "Another reviewer";
}

/** Owner-generated work and hold lines can contain the amount of a priced act. */
function memberWorkLine(line: string): string {
  return /\$\s*\d|\b(?:at most|up to)\b.*\b(?:price|cost|spend|spent|charged?|budget|usd|dollars?|cents?)\b/i.test(line)
    ? "The owner can start this step again." : line;
}

function memberStatus(input: StudioMemberProjectionInput, visible: ReadonlySet<StageId>): StudioStageView["status"] {
  const status = input.stage.status;
  const call = input.stage.call;
  const productionPath = `/studio/${encodeURIComponent(input.access.address.productionId)}`;
  const allowedPaths = new Set([productionPath, ...[...visible].map((id) => `${productionPath}/${encodeURIComponent(id)}`)]);
  const links = status.links.filter((link) => allowedPaths.has(link.path) && memberWorkLine(link.text) === link.text).map((link) => ({ text: link.text, path: link.path }));
  const removedLink = links.length !== status.links.length;
  let line = status.word === "Accepted"
    ? call.kind === "made" && call.outcome === "accepted"
      ? `Accepted by ${personName(input.callActor, input)}, ${studioDayMonth(call.at, input.timeZone)}`
      : "Accepted."
    : status.line;
  if (call.kind === "waiting" && status.line === call.line && (call.priceDigest !== undefined || call.confirmMake === true)) {
    line = "The owner can start this step again.";
  } else if (memberWorkLine(status.line) !== status.line) {
    line = memberWorkLine(status.line);
  } else if (status.engine?.status === "waiting_agent") {
    line = removedLink || status.line === "Connect an assistant to read it."
      ? "Waiting for the owner to connect an assistant." : "Waiting for an agent to read it.";
  } else if (removedLink && status.word !== "Accepted") {
    line = "";
  }
  return {
    stamp: status.stamp, word: status.word, line, links: line === status.line ? links : [],
    engine: status.engine === null ? null : {
      status: status.engine.status, reason: status.engine.reason,
      missing: status.engine.missing === null ? null : memberWorkLine(status.engine.missing),
    },
  };
}

function memberAgentLabel(label: string): string {
  return Object.values(STUDIO_AGENT_ROLES).some((role) => role.label === label) ? label : "Agent";
}

function memberAgentReads(input: StudioMemberProjectionInput): StudioStageView["agents"] {
  return input.stage.agents.map((agent) => {
    const detail = {
      watched: agent.detail.watched, source: agent.detail.source, executor: agent.detail.executor, model: agent.detail.model, client: null,
      ...(agent.detail.decides === undefined ? {} : { decides: agent.detail.decides }),
      ...(agent.detail.confirmations === undefined ? {} : { confirmations: agent.detail.confirmations }),
    };
    if (agent.waiting === null) return { ...agent, role: memberAgentLabel(agent.role), detail };
    const line = agent.waiting.state === "connect"
      ? "Waiting for the owner to connect an assistant." : "Waiting for an agent to read it.";
    return {
      role: memberAgentLabel(agent.role), read: line, status: agent.status, answered: agent.answered, detail,
      waiting: { state: "waiting", text: line, links: [] }
    };
  });
}

function memberNotes(input: StudioMemberProjectionInput, items: readonly StudioStageNote[] = input.stage.notes,
  sourceRecords: readonly StudioNoteState[] = input.notes, stageId: StageId = input.stage.stage.id): readonly StudioStageNote[] {
  const records = new Map(sourceRecords.map((record) => [record.note.id, record]));
  const player = input.stage.made.kind === "player" ? input.stage.made.player : null;
  const source = input.playerSource;
  const shown = new Set(player !== null && source?.stageId === player.stageId ? player.timelines.map((timeline) => timeline.version) : []);
  const permitted = new Set(source?.versions.filter((record) => record.eligible && shown.has(record.version)).map((record) => record.version) ?? []);
  if (records.size !== sourceRecords.length || new Set(items.map((item) => item.id)).size !== items.length) throw new StudioAccessRefused();
  return items.flatMap((item) => {
    const record = records.get(item.id);
    if (record === undefined || record.note.productionId !== input.access.address.productionId || record.note.stageId !== stageId
      || record.note.body !== item.body || record.note.createdAt !== item.createdAt || record.note.madeOn.version !== item.madeOn
      || record.state !== item.state || studioDigest(record.note.anchor) !== studioDigest(item.anchor)
      || (record.answer === null) !== (item.answer === null)
      || (record.answer !== null && (item.answer === null || record.answer.body !== item.answer.body
        || record.answer.createdAt !== item.answer.createdAt || record.answer.version !== item.answer.version))) throw new StudioAccessRefused();
    const mediaAnchor = isStudioMediaAnchor(item.anchor);
    const playerNote = player !== null && player.stageId === stageId;
    if (mediaAnchor && (item.madeOn === null || !permitted.has(item.madeOn))) return [];
    if (mediaAnchor && item.answer?.version !== null && item.answer?.version !== undefined && !permitted.has(item.answer.version)) return [];
    const currentVisible = !playerNote || permitted.has(player.current);
    const madeOnVisible = !playerNote || item.madeOn === null || permitted.has(item.madeOn);
    const answerVisible = !playerNote || item.answer?.version === null || item.answer?.version === undefined || permitted.has(item.answer.version);
    const unansweredVisible = !playerNote || item.unansweredIn === null || permitted.has(item.unansweredIn);
    const open = record.state === "open" || record.state === "sent";
    const own = record.note.author.accountId === input.access.person.accountId;
    return [{
      id: item.id, author: personName(record.note.author, input, stageId), createdAt: item.createdAt, when: item.when,
      body: item.body, madeOn: madeOnVisible ? item.madeOn : null, anchor: item.anchor, anchorWords: item.anchorWords,
      pointsAt: currentVisible ? item.pointsAt : null, pointsAtLine: currentVisible ? item.pointsAtLine : null,
      unansweredIn: unansweredVisible ? item.unansweredIn : null, unansweredLine: unansweredVisible ? item.unansweredLine : null,
      mayAnswer: open && (own || input.access.viewer.role === "delegate"), state: record.state,
      answer: item.answer === null || record.answer === null ? null : {
        author: personName(record.answer.author, input, stageId), body: item.answer.body, createdAt: item.answer.createdAt,
        when: item.answer.when, version: answerVisible ? item.answer.version : null,
      },
      mayWithdraw: open && own,
    }];
  });
}

function eligible(viewer: Extract<StudioViewer, { kind: "member" }>, stageId: StageId, medium: StudioMedium = "picture"): boolean {
  if (viewer.role === "approver") {
    if (medium === "audio" && (stageId === "storyboard" || stageId === "shot-review")) return false;
    return (medium === "audio" && stageId === "shot-plan") || APPROVER_STAGES.includes(stageId);
  }
  return viewer.role === "screener" && stageId === "screening";
}

function nextVisible(registry: StudioStageRegistry, id: StageId, visible: ReadonlySet<StageId>): StageLink | null {
  const index = registry.inPhaseOrder.findIndex((stage) => stage.id === id);
  const next = registry.inPhaseOrder.slice(index + 1).find((stage) => visible.has(stage.id));
  return next === undefined ? null : { id: next.id, label: next.label };
}

export const STUDIO_MEMBER_OWNER_CHOOSES = "The owner chooses how this shot goes on.";
export const STUDIO_MEMBER_NOTHING_OPEN = "Nothing is open for your call here yet.";

function memberCall(input: StudioMemberProjectionInput, visible: ReadonlySet<StageId>,
  notes: readonly StudioStageNote[], hideCurrent: boolean, restricted: boolean): StudioStageCall {
  const { stage, access, registry } = input;
  const stageId = stage.stage.id;
  const waiting = (line: string): StudioStageCall => ({ kind: "waiting", line, question: stage.stage.question, target: null, invite: null, links: [] });
  if (access.viewer.role === "delegate") return waiting("You can read this stage and answer its notes. The owner makes the call.");
  if (!eligible(access.viewer, stageId, input.medium) || definitionFor(registry, stageId, input.medium ?? "picture").decision === null) {
    return waiting("This was shown with a review. The owner makes the call here.");
  }
  const shownNoteIds = new Set(notes.map((note) => note.id));
  const hiddenOpen = input.notes.some((note) => (note.state === "open" || note.state === "sent") && !shownNoteIds.has(note.note.id));
  if (hideCurrent || hiddenOpen) return waiting(STUDIO_MEMBER_NOTHING_OPEN);
  if (input.memberDecision?.choices != null) return waiting(STUDIO_MEMBER_OWNER_CHOOSES);
  const call = stage.call;
  if (input.memberDecision?.ready === true && stage.status.stamp === "waiting_human") {
    const notesOpen = notes.some((note) => note.state === "open" || note.state === "sent");
    const why = notesOpen ? "Each open note needs an answer, or withdraw it, before you accept."
      : input.hasPasskey ? null : "Add a passkey";
    const next = `/studio/${encodeURIComponent(access.address.productionId)}/${stageId}`;
    // A member is never shown an amount: only whether the owner has confirmed the price of what this call would start.
    const owners = stage.call.kind === "decide" ? stage.call.priceConfirmation : undefined;
    const asked = [
      ...(owners?.accept == null ? [] : [{ label: "Accept", state: owners.accept.state }]),
      ...(owners?.sendBack == null ? [] : [{ label: "Send back", state: owners.sendBack.state }]),
      ...Object.entries(owners?.choices ?? {}).map(([label, item]) => ({ label, state: item.state })),
    ];
    const states = new Set(asked.map((item) => item.state));
    const priceNote = asked.length === 0 ? null : states.size === 1
      ? asked[0]!.state === "confirmed" ? "The owner has confirmed the price." : "The owner must confirm the price first."
      : asked.map((item) => `${item.label}: ${item.state === "confirmed" ? "the owner has confirmed the price" : "the owner must confirm the price first"}.`).join(" ");
    return {
      kind: "decide", question: stage.stage.question, starts: null, ...(priceNote === null ? {} : { note: priceNote }),
      accept: {
        label: definitionFor(registry, stageId, input.medium ?? "picture").accept, enabled: why === null, why,
        whyLinks: why === "Add a passkey" ? [{ text: "Add a passkey", path: `/account/passkey?next=${encodeURIComponent(next)}` }] : [],
        passkey: true, hasPasskey: input.hasPasskey
      },
      sendBack: { enabled: input.hasPasskey, passkey: true }, invite: null, links: [],
    };
  }
  if (call.kind === "made" && !restricted) {
    const by = personName(input.callActor, input);
    const action = call.outcome === "accepted" ? "accepted this" : "sent this back";
    return {
      kind: "made", outcome: call.outcome, by, at: call.at,
      line: `${by} ${action}${call.passkey ? " with a passkey" : ""} on ${studioDayMonth(call.at, input.timeZone)}.`,
      passkey: call.passkey, question: call.question,
      next: call.next !== null && visible.has(call.next.id) ? call.next : null, links: [],
    };
  }
  return waiting(STUDIO_MEMBER_NOTHING_OPEN);
}

/** Bind the final projection to its invitation and the work it can change, not to the entire roster. */
export function studioMemberViewDigest(view: Omit<StudioMemberStageView, "viewDigest">,
  { access, stage, binding }: Pick<StudioMemberProjectionInput, "access" | "stage" | "binding">): string {
  if (access.authorization.kind !== "member") throw new StudioAccessRefused();
  // A consent hold with no visible revision must not disclose changes to the withheld document.
  // An older playable timeline still needs the current target of a render or an unanchored note.
  const player = view.made.kind === "player" && stage.made.kind === "player" ? stage.made.player : null;
  const hasSubject = view.version !== null || player !== null || view.call.kind === "decide";
  // The owner can replace a confirmed ceiling without changing the member's "confirmed" label.
  const prices = view.call.kind === "decide" && stage.call.kind === "decide" ? stage.call.priceConfirmation : null;
  const noteOf = (note: StudioStageNote) => ({
    ...note, when: "", answer: note.answer === null ? null : { ...note.answer, when: "" },
  });
  const withoutConfirmationLines = (text: string | null, confirmations: readonly { readonly line: string }[]) =>
    confirmations.reduce((value, confirmation) => value?.replaceAll(confirmation.line, "[confirmation]") ?? null, text);
  const made = view.made.kind === "player" && "pins" in view.made.player && Array.isArray(view.made.player.pins)
    ? { ...view.made, player: { ...view.made.player, pins: (view.made.player.pins as StudioStageNote[]).map(noteOf) } } : view.made;
  const tools = view.tools.map((tool) => {
    const confirmations = tool.detail.confirmations ?? [];
    return {
      ...tool, detail: {
        ...tool.detail, ranWhen: null, note: withoutConfirmationLines(tool.detail.note, confirmations),
        ...(tool.detail.confirmations === undefined ? {} : {
          confirmations: confirmations.map((confirmation) => ({ ...confirmation, line: "" })),
        })
      }
    };
  });
  const agents = view.agents.map((agent) => {
    const confirmations = agent.detail.confirmations ?? [];
    return {
      ...agent, read: withoutConfirmationLines(agent.read, confirmations),
      detail: {
        ...agent.detail, ...(agent.detail.confirmations === undefined ? {} : {
          confirmations: confirmations.map((confirmation) => ({ ...confirmation, line: "" })),
        })
      }
    };
  });
  return studioDigest({
    format: "studio-member-view-v1", accountId: access.person.accountId, invitationId: access.authorization.invitationId,
    subject: hasSubject ? {
      binding: binding.digest, version: stage.version,
      player: player === null ? null : { stageId: player.stageId, current: player.current },
      accept: prices?.accept?.state === "confirmed" ? prices.accept : null,
      sendBack: prices?.sendBack?.state === "confirmed" ? prices.sendBack : null,
    } : null,
    view: {
      ...view, made, madeWhen: null, notes: view.notes.map(noteOf),
      versions: view.versions.map((version) => ({ ...version, when: "" })), tools, agents,
      status: view.status.word === "Accepted" ? { ...view.status, line: "" } : view.status,
      call: view.call.kind === "made" ? { ...view.call, line: "" } : view.call
    }
  });
}

function memberPlayer(made: Extract<StudioStageMade, { kind: "player" }>, input: StudioMemberProjectionInput,
  visible: ReadonlySet<StageId>): StudioStageMade {
  const player = made.player;
  if (!("stageId" in player) || !("title" in player) || typeof player.title !== "string"
    || !("emphasize" in player) || !Array.isArray(player.emphasize) || !player.emphasize.every((item) => typeof item === "string")
    || !("shotDetails" in player) || typeof player.shotDetails !== "boolean"
    || !("pins" in player) || !Array.isArray(player.pins)
    || !("state" in player) || (player.state !== "ready" && player.state !== "preparing" && player.state !== "failed" && player.state !== "missing")
    || !("line" in player) || typeof player.line !== "string"
    || !("records" in player) || !Array.isArray(player.records) || !player.records.every((id) => typeof id === "string")) return studioNothingMade();
  const parsedStage = creativeStationSchema.safeParse(player.stageId);
  const source = input.playerSource;
  if (!parsedStage.success || !visible.has(parsedStage.data) || source === undefined || source === null
    || source.stageId !== parsedStage.data || source.address.accountId !== input.access.address.accountId
    || source.address.productionId !== input.access.address.productionId) return studioNothingMade();
  const byVersion = new Map(source.versions.map((record) => [record.version, record]));
  if (byVersion.size !== source.versions.length || source.versions.some((record) =>
    !Number.isSafeInteger(record.version) || record.version < 1 || !/^rm_[a-f0-9]{40}$/.test(record.recordId) ||
    typeof record.eligible !== "boolean" || record.digests.some((digest) => !/^sha256:[a-f0-9]{64}$/.test(digest)))) return studioNothingMade();
  if (player.records.some((id) => !source.versions.some((record) => record.recordId === id))) return studioNothingMade();
  const validRef = (ref: StudioMediaRef, version: number, kind: StudioMediaRef["kind"]): boolean => {
    const record = byVersion.get(version);
    return record !== undefined && ref.kind === kind && ref.revision === version && ref.artifactId === record.recordId
      && /^sha256:[a-f0-9]{64}$/.test(ref.digest) && record.digests.includes(ref.digest)
      && ref.url === studioMediaUrl(input.access.address.productionId, parsedStage.data, ref.digest);
  };
  const copyRef = (ref: StudioMediaRef): StudioMediaRef =>
    ({ artifactId: ref.artifactId, revision: ref.revision, digest: ref.digest, url: ref.url, kind: ref.kind });
  const timelines: typeof player.timelines[number][] = [];
  const seenVersions = new Set<number>();
  for (const timeline of player.timelines) {
    if (seenVersions.has(timeline.version) || !byVersion.has(timeline.version)) return studioNothingMade();
    seenVersions.add(timeline.version);
    if (byVersion.get(timeline.version)?.eligible !== true) continue;
    if (!validRef(timeline.otio, timeline.version, "timeline")) return studioNothingMade();
    const media: Record<string, StudioMediaRef> = {};
    for (const [target, ref] of Object.entries(timeline.media)) {
      if ((ref.kind !== "audio" && ref.kind !== "video") || !validRef(ref, timeline.version, ref.kind)
        || target !== studioReviewTargetUrl(ref.digest, ref.kind === "audio" ? "audio/mp4" : "video/mp4")) return studioNothingMade();
      media[target] = copyRef(ref);
    }
    timelines.push({ version: timeline.version, label: timeline.label, otio: copyRef(timeline.otio), media });
  }
  if (timelines.length === 0) return studioNothingMade();
  const sourceNotes = memberNotes(input, source.notes, source.noteRecords, parsedStage.data);
  const pageNotes = parsedStage.data === input.stage.stage.id ? [] : memberNotes(input);
  const notesById = new Map([...sourceNotes, ...pageNotes].map((note) => [note.id, note]));
  if (notesById.size !== sourceNotes.length + pageNotes.length) return studioNothingMade();
  const pins: StudioStageNote[] = [];
  const sourcePinIds = new Set([...source.notes, ...input.stage.notes].filter((note) => note.anchor?.kind === "timeline").map((note) => note.id));
  const pinIds = new Set<string>();
  for (const raw of player.pins) {
    if (raw === null || typeof raw !== "object" || !("id" in raw) || typeof raw.id !== "string" || pinIds.has(raw.id)) return studioNothingMade();
    const note = notesById.get(raw.id);
    if (note === undefined) {
      if (sourcePinIds.has(raw.id)) { pinIds.add(raw.id); continue; }
      return studioNothingMade();
    }
    if (note.anchor?.kind !== "timeline") return studioNothingMade();
    pinIds.add(raw.id);
    pins.push(note);
  }
  const selected = timelines.at(-1)!.version;
  const rebuilt = {
    stageId: parsedStage.data, title: player.title, focus: player.focus, emphasize: [...player.emphasize],
    shotDetails: player.shotDetails, range: null, current: selected, timelines, pins,
    state: "ready" as const, line: "",
    records: player.records.filter((id) => source.versions.some((record) => record.recordId === id && record.eligible)),
  };
  return { kind: "player", madeBy: { maker: { kind: "unknown", label: "Maker not recorded" }, at: null }, player: rebuilt, blocks: [] };
}

function memberMedia(ref: StudioMediaRef | null): StudioMediaRef | null {
  return ref === null ? null : { artifactId: ref.artifactId, revision: ref.revision, digest: ref.digest, url: ref.url, kind: ref.kind };
}

function memberBoard(board: Extract<StudioStageMade, { kind: "board" }>["board"]): Extract<StudioStageMade, { kind: "board" }>["board"] {
  return {
    cards: board.cards.map((card) => ({
    shotId: card.shotId, label: card.label, frames: card.frames, textOnly: card.textOnly, exclusion: card.exclusion,
    clauses: [...card.clauses], line: memberWorkLine(card.line), sketch: memberMedia(card.sketch),
    }))
  };
}

/** Only named fields cross this boundary. A new owner field cannot become visible by being added to a block. */
function memberBlock(block: StudioBlock): StudioBlock {
  switch (block.type) {
    case "rows": return { type: "rows", rows: block.rows.map(([label, value]) => [label, memberWorkLine(value)]) };
    case "read": {
      const text = memberWorkLine(block.text);
      return { type: "read", text, ...(block.links === undefined ? {} : { links: text === block.text ? block.links.map(({ text, path }) => ({ text, path })) : [] }) };
    }
    case "heading": return { type: "heading", text: block.text };
    case "list": return { type: "list", items: block.items.map(memberWorkLine) };
    case "quote": return { type: "quote", text: block.text };
    case "points": return { type: "points", items: block.items.map(([label, value]) => [label, memberWorkLine(value)]) };
    case "uploads": return {
      type: "uploads", items: block.items.map(({ id, label, line, action, path, accept }) => ({
      id, label, line: memberWorkLine(line), action, path, accept: [...accept],
      }))
    };
    case "table": return { type: "table", head: [...block.head], rows: block.rows.map((row) => row.map(memberWorkLine)) };
    case "page": return {
      type: "page", artifactId: block.artifactId, revision: block.revision, note: block.note,
      scenes: block.scenes.map((scene) => ({
        id: scene.id, heading: scene.heading, purpose: scene.purpose,
        lines: scene.lines.map((line) => ({
          id: line.id, beatId: line.beatId, text: line.text, path: line.path,
          hold: line.hold === null ? null : { frames: line.hold.frames, intent: line.hold.intent, line: memberWorkLine(line.hold.line) },
        })),
      })),
    };
    case "shots": return { type: "shots", rows: block.rows.map(({ shot, scene, line, seconds, shows }) => ({ shot, scene, line, seconds, shows })) };
    case "beats": return { type: "beats", beats: block.beats.map(({ id, order, purpose, line }) => ({ id, order, purpose, line })) };
    case "sketch": return {
      type: "sketch", shotId: block.shotId,
      media: { artifactId: block.media.artifactId, revision: block.media.revision, digest: block.media.digest, url: block.media.url, kind: block.media.kind },
      caption: memberWorkLine(block.caption),
    };
    case "source": return { type: "source", entries: block.entries.map(({ id, claim, supportingPassage, useLimit, published, note }) => ({ id, claim, supportingPassage, useLimit, published, note })) };
    case "mark": return { type: "mark", media: memberMedia(block.media), background: block.background, caption: memberWorkLine(block.caption) };
    case "swatches": return { type: "swatches", items: block.items.map(({ name, hex, use }) => ({ name, hex, use })) };
    case "stills": return {
      type: "stills", round: block.round === null ? null : { version: block.round.version, line: memberWorkLine(block.round.line) },
      line: memberWorkLine(block.line), cards: block.cards.map((card) => ({
        shotId: card.shotId, says: card.says, still: memberMedia(card.still), sketch: memberMedia(card.sketch),
        contract: card.contract.map(([label, value]) => [label, value]), source: card.source, stamp: card.stamp,
        word: card.word, line: memberWorkLine(card.line), tries: card.tries,
        earlier: card.earlier.map((item) => ({
          still: { artifactId: item.still.artifactId, revision: item.still.revision, digest: item.still.digest, url: item.still.url, kind: item.still.kind },
          reason: item.reason, date: item.date,
        })),
      })),
    };
    case "shot-details": return {
      type: "shot-details", shots: block.shots.map((shot) => ({
      shotId: shot.shotId, still: memberMedia(shot.still), contract: shot.contract.map(([label, value]) => [label, value]),
      checks: shot.checks.map(memberWorkLine), read: shot.read === null ? null : memberWorkLine(shot.read),
      stamp: shot.stamp, word: shot.word, line: memberWorkLine(shot.line), tries: shot.tries,
      }))
    };
    case "archive": return { type: "archive", rows: block.rows.map(({ what, version, date, digest, record }) => ({ what, version, date, digest, record })) };
    case "release": return { type: "release", gates: block.gates.map(({ id, label, stamp, word }) => ({ id, label, stamp, word })) };
    case "board": return { type: "board", board: memberBoard(block.board) };
    case "records": return {
      type: "records", records: block.records.map((record) => ({
      recordId: record.recordId, name: record.name, kind: record.kind, summary: memberWorkLine(record.summary),
      recordedAt: record.recordedAt, held: record.held, media: memberMedia(record.media),
      playbackHold: record.playbackHold === null ? null : memberWorkLine(record.playbackHold),
      durationSeconds: record.durationSeconds, textUrl: record.textUrl,
      }))
    };
  }
}

function memberMadeBy(madeBy: StudioMadeBy, input: StudioMemberProjectionInput): StudioMadeBy {
  if (madeBy.at === null) return { maker: { kind: "unknown", label: "Maker not recorded" }, at: null };
  const source = madeBy.maker;
  const maker = source.kind === "person"
    ? { kind: "person" as const, name: personName(input.madeAuthor, input) }
    : source.kind === "agent"
      ? { kind: "agent" as const, role: source.role, label: memberAgentLabel(source.label), executor: source.executor, model: source.model, client: null }
      : source.kind === "generation"
        ? { kind: "generation" as const, provider: source.provider, model: source.model, technique: source.technique === null ? null : { id: source.technique.id, name: source.technique.name }, providerName: source.providerName, modelName: source.modelName, link: false }
        : source.kind === "tool" ? { kind: "tool" as const, tool: source.tool, label: source.label, version: source.version }
          : { kind: "system" as const, label: source.label, ...(source.line === undefined ? {} : { line: memberWorkLine(source.line) }) };
  return { maker, at: madeBy.at };
}

function memberMade(made: StudioStageMade, input: StudioMemberProjectionInput, visible: ReadonlySet<StageId>): StudioStageMade {
  if (made.kind === "nothing" || made.kind === "not_applicable") return { kind: made.kind, text: made.text };
  switch (made.kind) {
    case "document":
    case "table":
    case "checks": {
      const current = input.stage.versions.find((version) => version.version === input.stage.version);
      const note = current === undefined ? "Script." : current.origin === "change_request"
        ? "Changed as requested." : current.proposalId !== null ? "Updated." : null;
      const blocks = made.blocks.map(memberBlock).map((block) => {
        if (input.stage.stage.id !== "pages" || block.type !== "page") return block;
        if (block.artifactId === null || block.revision === null) return { ...block, note: "" };
        return note === null ? block : { ...block, note };
      });
      return made.kind === "document"
        ? { kind: "document", madeBy: made.madeBy === null ? null : memberMadeBy(made.madeBy, input), blocks }
        : { kind: made.kind, madeBy: memberMadeBy(made.madeBy, input), blocks };
    }
    case "board": return { kind: "board", madeBy: memberMadeBy(made.madeBy, input), board: memberBoard(made.board) };
    case "player": return memberPlayer(made, input, visible);
  }
}

/** Pattern stages can contain several documents; expose only rows tied to the exact shown references. */
function memberPatternMade(input: StudioMemberProjectionInput, visible: ReadonlySet<StageId>,
  currentShown: readonly ArtifactRef[]): StudioStageMade {
  if (currentShown.length === 0) return studioNothingMade();
  if (input.patternDocuments !== undefined) {
    const key = (ref: ArtifactRef): string => JSON.stringify([ref.artifactId, ref.revision, ref.digest]);
    const needed = new Set(currentShown.map(key));
    const selected = new Map<string, StudioMemberPatternDocument>();
    for (const document of input.patternDocuments) {
      const id = key(document.ref);
      if (!needed.has(id)) continue;
      if (selected.has(id)) return studioNothingMade();
      try {
        selected.set(id, studioPatternDocument(document.ref, document.made));
      } catch (error) {
        if (error instanceof StudioAccessRefused) return studioNothingMade();
        throw error;
      }
    }
    if (selected.size !== needed.size) return studioNothingMade();
    const documents = [...selected.values()];
    const first = documents[0];
    if (first === undefined || documents.some((document) => document.made.kind !== first.made.kind)) return studioNothingMade();
    const blocks = documents.flatMap((document) => document.made.blocks);
    const made = first.made;
    return memberMade(made.kind === "document"
      ? { kind: "document", madeBy: made.madeBy, blocks }
      : { kind: made.kind, madeBy: made.madeBy, blocks }, input, visible);
  }
  const made = memberMade(input.stage.made, input, visible);
  if (made.kind !== "document" && made.kind !== "table" && made.kind !== "checks") return studioNothingMade();
  // A shot row's displayed ID comes from document content, not the artifact key.
  // Without the per-artifact producer output above, a row cannot be attributed safely.
  if (input.stage.stage.id === "shot-plan") return studioNothingMade();
  if (made.blocks.some((block) => block.type !== "list")) return studioNothingMade();
  const allowed = new Set(currentShown.map((ref) => `${ref.artifactId}, version ${ref.revision}`));
  const items = made.blocks.flatMap((block) => block.type === "list" ? block.items.filter((item) => allowed.has(item)) : []);
  if (items.length === 0) return studioNothingMade();
  const blocks: StudioBlock[] = [{ type: "list", items }];
  return made.kind === "document"
    ? { kind: "document", madeBy: made.madeBy, blocks }
    : { kind: made.kind, madeBy: made.madeBy, blocks };
}

/**
 * A shot plan row's line ids come from the script and its seconds from the constraints. The stage reads both from the store
 * at their current revisions (stages/shot-plan.ts), not at the revisions a reviewer was shown, so a reviewer gets those two
 * cells only when the review showed exactly that artifact id, revision and digest; otherwise the cell is left empty (CARRY 169).
 */
async function shotPlanInputs(rt: StudioRuntime, address: StudioAccess["address"]): Promise<{ readonly script: ArtifactRef | null; readonly constraints: ArtifactRef | null }> {
  const [script, constraints] = await Promise.all(["script", "constraints"].map(async (artifactId): Promise<ArtifactRef | null> => {
    const artifact = await readStudioArtifact(rt.db, { ...address, artifactId });
    return artifact === null ? null : { artifactId, revision: artifact.revision.revision, digest: artifact.revision.digest };
  }));
  return { script: script ?? null, constraints: constraints ?? null };
}

function isShownRef(ref: ArtifactRef | null, shown: readonly ArtifactRef[]): boolean {
  return ref !== null && shown.some((item) => item.artifactId === ref.artifactId && item.revision === ref.revision && item.digest === ref.digest);
}

function withShownShotPlanCells(made: StudioStageMade, cells: { readonly line: boolean; readonly seconds: boolean }): StudioStageMade {
  if (made.kind !== "table") return made;
  return {
    ...made,
    blocks: made.blocks.map((block) => block.type !== "shots" ? block : {
      ...block, rows: block.rows.map((row) => ({ ...row, line: cells.line ? row.line : "", seconds: cells.seconds ? row.seconds : "" })),
    }),
  };
}

/** What a member's delivery area holds: nothing linkable, nothing exported, no path, and the one sentence that says why. Built from no field of the owner's area. */
function memberDelivery(id: "destinations" | "archive"): StudioDeliveryView {
  return { release: { line: "", current: false }, files: [], links: [], owner: false, timeline: null, again: null, exportable: false, note: null, why: STUDIO_DELIVERY_MEMBER_WHY[id] };
}

/** Project named fields only. Consent can still remove versions before the member sees them. */
export function scopeStudioStageView(input: StudioMemberProjectionInput): Omit<StudioMemberStageView, "viewDigest"> {
  const { access, registry, stage, frame, binding, shown } = input;
  if (stage.productionId !== access.address.productionId || frame.productionId !== access.address.productionId
    || access.person.accountId === access.address.accountId || registry.byId[stage.stage.id] === undefined) throw new StudioAccessRefused();
  const medium = input.medium ?? "picture";
  const visible = studioVisibleStages(registry, access.viewer, shown, medium);
  const id = stage.stage.id;
  if (!visible.has(id)) throw new StudioAccessRefused();
  const documentRefs = shownAt(registry, id, shown, medium);
  const definition = definitionFor(registry, id, medium);
  const primary = definition.artifacts.primary;
  const currentShown = documentRefs.filter((ref) => binding.artifacts.some((current) =>
    current.artifactId === ref.artifactId && current.revision === ref.revision && current.digest === ref.digest));
  const decision = eligible(access.viewer, id, medium) && definition.decision !== null;
  const soundPlan = medium === "audio" && id === "shot-plan" && access.viewer.role === "approver";
  const soundPlanShown = soundPlan && primary !== null && (currentShown.some((ref) => ref.artifactId === primary)
    || (input.memberDecision?.ready === true && input.audioPlanMade !== undefined && input.audioPlanMade.kind !== "nothing"));
  const maySeeInherited = !soundPlan && (access.viewer.role === "delegate" || decision || (binding.artifacts.length > 0
    && binding.artifacts.every((ref) => currentShown.some((shownRef) =>
      shownRef.artifactId === ref.artifactId && shownRef.revision === ref.revision && shownRef.digest === ref.digest))));
  const made = soundPlan ? soundPlanShown && input.audioPlanMade !== undefined ? memberMade(input.audioPlanMade, input, visible) : studioNothingMade()
    : access.viewer.role === "delegate" || decision ? memberMade(stage.made, input, visible)
    : primary === null ? memberPatternMade(input, visible, currentShown)
      : currentShown.some((ref) => ref.artifactId === primary) ? memberMade(stage.made, input, visible) : studioNothingMade();
  const shownStages = new Set(registry.inPhaseOrder.filter((item) => shownAt(registry, item.id, shown, medium).length > 0).map((item) => item.id));
  const inputs = frame.phases.flatMap((phase) => phase.stages)
    .filter((item) => item.id !== id && visible.has(item.id) && shownStages.has(item.id))
    .map((item) => ({
      id: item.id, label: item.label, stamp: input.restrictedStages?.has(item.id) ? "held" as const : item.stamp,
      word: input.restrictedStages?.has(item.id) ? "Held" as const : item.word,
    }));
  const revisions = new Set(documentRefs.map((ref) => ref.revision));
  const mediaVersions = stage.made.kind === "player"
    ? new Set(made.kind === "player" ? made.player.timelines.map((timeline) => timeline.version) : []) : null;
  const restricted = mediaVersions !== null;
  const versions = stage.versions.filter((version) => (mediaVersions === null || mediaVersions.has(version.version))
    && (!soundPlan || (soundPlanShown && (version.version === stage.version || revisions.has(version.version))))
    && (access.viewer.role === "delegate" || decision || revisions.has(version.version)))
    .map((version) => ({
      version: version.version, date: version.date, when: version.when,
      summary: restricted || soundPlan ? "Updated." : version.origin === "change_request" ? "Changed as requested." : version.proposalId !== null ? "Updated." : version.summary,
      by: personName(input.versionAuthors.get(version.version) ?? null, input), origin: version.origin, proposalId: null
    }));
  const hideCurrent = (soundPlan && (!soundPlanShown || made.kind === "nothing"))
    || (mediaVersions !== null && stage.made.kind === "player" && !mediaVersions.has(stage.made.player.current));
  const notes = memberNotes(input).filter((note) => !isStudioMediaAnchor(note.anchor) ||
    (made.kind === "player" && made.player.timelines.some((timeline) => timeline.version === note.madeOn)));
  const call = memberCall(input, visible, notes, hideCurrent, restricted);
  const status = restricted
    ? {
      stamp: call.kind === "decide" ? "waiting_human" as const : "held" as const,
      word: call.kind === "decide" ? "Waiting for you" as const : "Held" as const, line: "", links: [], engine: null
    }
    : memberStatus(input, visible);
  return {
    viewer: { kind: "member", role: access.viewer.role }, productionId: stage.productionId, productionTitle: stage.productionTitle,
    stage: stage.stage, status,
    version: mediaVersions === null ? stage.version : made.kind === "player" && made.player.stageId === id ? made.player.current : null,
    call, made,
    ...(stage.loudness === undefined ? {} : { loudness: { ...stage.loudness, canChoose: false } }),
    madeWhen: mediaVersions !== null || made.kind === "nothing" || made.kind === "not_applicable" || made.madeBy === null || made.madeBy.at === null ? null : stage.madeWhen,
    inherited: (maySeeInherited && !restricted ? stage.inherited : []).flatMap((from) => {
      if (from.links.length === 0) return [{ scope: from.scope, line: from.line, links: [], note: from.note }];
      if (from.links.some((link) => link.text !== "Change it there") || !from.line.endsWith(" Change it there.")) return [];
      return [{ scope: from.scope, line: from.line.slice(0, -" Change it there.".length), links: [], note: from.note }];
    }),
    share: null, change: null, notes,
    tools: restricted || soundPlan ? [] : stage.tools, agents: restricted || soundPlan ? [] : memberAgentReads(input), empty: stage.empty, detailsNote: stage.detailsNote,
    versions, inputs, feeds: [], cost: [], files: access.viewer.role === "approver" && (id === "package" || id === "release") ? [...(input.deliveryFiles ?? [])] : [], next: nextVisible(registry, id, visible),
    ...(stage.delivery !== null && (id === "destinations" || id === "archive") ? { delivery: memberDelivery(id) } : {}),
  };
}

/** Only current reviews of a stage this role can decide can expose their working documents. */
function shownFor(registry: StudioStageRegistry, access: StudioAccess, review: StudioReviewState, medium: StudioMedium): readonly ArtifactRef[] {
  if (access.viewer.kind !== "member") return [];
  const stages = access.viewer.role === "delegate" ? registry.inPhaseOrder
    : registry.inPhaseOrder.filter((stage) => eligible(access.viewer as Extract<StudioViewer, { kind: "member" }>, stage.id, medium));
  const humanStages = new Set(stages.flatMap((stage) => {
    const decision = definitionFor(registry, stage.id, medium).decision;
    return decision === null ? [] : [decision.humanStage];
  }));
  const current = new Set(Object.values(review.head?.current ?? {}));
  const unique = new Map<string, ArtifactRef>();
  for (const record of review.versions) {
    if (!current.has(record.version.version) || !humanStages.has(record.version.stage)
      || !studioReviewVersionEligible(record.version, access.viewer.role, access.person.accountId)) continue;
    for (const ref of record.version.workingDocumentsShown) {
      if (medium === "audio" && !studioShownDocumentAllowed(record.version.stage, ref.artifactId)) continue;
      unique.set(JSON.stringify([ref.artifactId, ref.revision, ref.digest]), ref);
    }
  }
  return [...unique.values()];
}

function restrictedReviewStages(registry: StudioStageRegistry, access: StudioAccess & { readonly viewer: Extract<StudioViewer, { kind: "member" }> },
  review: StudioReviewState, medium: StudioMedium): ReadonlySet<StageId> {
  const current = new Set(Object.values(review.head?.current ?? {}));
  const hidden = new Set(review.versions.filter(({ version }) => current.has(version.version)
    && !studioReviewVersionEligible(version, access.viewer.role, access.person.accountId)).map(({ version }) => version.stage));
  return new Set(registry.inPhaseOrder.filter((stage) => {
    const decision = definitionFor(registry, stage.id, medium).decision;
    return decision !== null && hidden.has(decision.humanStage);
  }).map((stage) => stage.id));
}

async function checkAccess(rt: StudioRuntime, access: StudioAccess): Promise<void> {
  await rt.db.transaction((tx) => assertStudioAccessCurrent(tx, access));
}

type ScopeReader = Pick<StateDatabase, "get">;
type ReviewMediaFence = { readonly stageId: StageId; readonly version: number; readonly read: StudioReviewMediaRead | null };

/** The source checks for a scoped view can run inside its caller's response transaction. */
async function assertScopedReadCurrent(reader: ScopeReader, address: StudioAccess["address"], source: StudioStageSourceFence,
  noteHeads?: ReadonlyMap<StageId, unknown>, callHeads?: ReadonlyMap<StageId, unknown>, mediaFences?: readonly ReviewMediaFence[]): Promise<void> {
  const moved = () => new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
  const current = await readStageSourceFence(reader, address, source.series?.id ?? null);
  if (studioDigest(current) !== studioDigest(source)) throw moved();
  if (noteHeads !== undefined) for (const [stageId, head] of noteHeads) {
    if (studioDigest(await readStageNotesHead(reader, address, stageId)) !== studioDigest(head)) throw moved();
  }
  if (callHeads !== undefined) for (const [stageId, head] of callHeads) {
    if (studioDigest(await readStageCallsHead(reader, address, stageId)) !== studioDigest(head)) throw moved();
  }
  if (mediaFences !== undefined) for (const item of mediaFences) {
    if (studioDigest(await studioReviewMediaFrom(reader, address, item.stageId, item.version)) !== studioDigest(item.read)) throw moved();
  }
}

async function finishScopedRead(rt: StudioRuntime, access: StudioAccess, assertCurrent: (reader: ScopeReader) => Promise<void>): Promise<void> {
  await rt.db.transaction(async (tx) => {
    await assertStudioAccessCurrent(tx, access);
    await assertCurrent(tx);
  });
}

async function scopedFrame(rt: StudioRuntime, access: StudioAccess, options: StudioStageViewOptions): Promise<StudioMemberFrameView> {
  if (access.viewer.kind !== "member") throw new StudioAccessRefused();
  await checkAccess(rt, access);
  const registry = loadStudioStageRegistry();
  const [source, commission] = await Promise.all([
    loadStageBindingSource(rt.db, access.address, options.reads.release), readStudioCommission(rt.db, access.address),
  ]);
  const medium = commission?.medium ?? "picture";
  const owner = { kind: "person" as const, accountId: access.address.accountId };
  const [frame, review] = await Promise.all([
    readStudioProductionFrame(rt, access.address, owner, options), loadStudioReviewState(rt.db, access.address),
  ]).catch(async (error: unknown) => {
    // A failed owner-only count must not reveal details after the member's access was withdrawn.
    await checkAccess(rt, access);
    throw error;
  });
  const result = scopeStudioFrame(frame, access.viewer, studioVisibleStages(registry, access.viewer, shownFor(registry, access, review, medium), medium),
    restrictedReviewStages(registry, access as StudioAccess & { readonly viewer: Extract<StudioViewer, { kind: "member" }> }, review, medium), medium);
  await finishScopedRead(rt, access, (reader) => assertScopedReadCurrent(reader, access.address, source.source));
  return result;
}

export async function readScopedStudioFrame(rt: StudioRuntime, access: StudioAccess,
  options: StudioStageViewOptions, ownerAgentGrants: StudioOwnerAgentGrants): Promise<StudioProductionFrameView | StudioMemberFrameView> {
  if (access.viewer.kind === "member") {
    await checkAccess(rt, access);
    const agentGrants = await ownerAgentGrants(access.address.accountId);
    return scopedFrame(rt, access, { ...options, includeCandidate: false, reads: { ...options.reads, agentGrants } });
  }
  await checkAccess(rt, access);
  const frame = await readStudioProductionFrame(rt, access.address, access.person, options);
  await checkAccess(rt, access);
  return frame;
}

export interface StudioScopedHomeView {
  readonly canCreate: boolean;
  readonly archived?: number;
  readonly items: readonly (StudioHomeView["items"][number] | StudioMemberHomeItem)[];
}

export async function readScopedStudioHome(rt: StudioRuntime,
  session: { readonly accountId: string; readonly email: string; readonly standing: "owner" | "member" },
  options: StudioStageViewOptions, ownerAgentGrants: StudioOwnerAgentGrants): Promise<StudioScopedHomeView> {
  const own = session.standing === "owner"
    ? await readStudioHomeView(rt, session.accountId, { kind: "person", accountId: session.accountId }, options) : null;
  const shared: { readonly access: StudioAccess; readonly item: StudioMemberHomeItem }[] = [];
  for (const entry of await studioMemberProductions(rt.db, session.accountId)) {
    try {
      const access = await studioAccessOf(rt.db, session, entry.productionId);
      if (access.viewer.kind !== "member" || access.address.accountId !== entry.ownerAccountId) continue;
      const agentGrants = await ownerAgentGrants(access.address.accountId);
      const source = await loadStageBindingSource(rt.db, access.address, options.reads.release);
      const frame = await scopedFrame(rt, access, { ...options, reads: { ...options.reads, agentGrants } });
      const content = source.snapshots.find((artifact) => artifact.artifactId === "brief")?.content ?? null;
      const brief = content === null ? null : validateBrief(content);
      if (brief !== null && !brief.valid) throw new StateValueIntegrityError("the production brief is invalid");
      const waiting = frame.phases.flatMap((phase) => phase.stages).find((stage) => stage.id === frame.waiting);
      if (waiting === undefined) continue;
      await finishScopedRead(rt, access, (reader) => assertScopedReadCurrent(reader, access.address, source.source));
      shared.push({
        access, item: {
          productionId: frame.productionId, title: frame.title, form: brief?.value.form ?? null,
          formWord: brief === null ? "" : loadStudioStageRegistry().frame.formWords[brief.value.form],
          scope: frame.scope, waiting: { id: waiting.id, label: waiting.label, stamp: waiting.stamp, word: waiting.word }, followOn: frame.followOn,
        }
      });
    } catch (error) {
      if (!(error instanceof StudioAccessRefused)) throw error;
    }
  }
  const authorized = await rt.db.transaction(async (tx) => {
    const items: StudioMemberHomeItem[] = [];
    for (const { access, item } of shared) {
      try {
        await assertStudioAccessCurrent(tx, access);
        items.push(item);
      } catch (error) {
        if (!(error instanceof StudioAccessRefused)) throw error;
      }
    }
    return items;
  });
  return { ...scopeStudioHome(session.standing === "owner", own?.items ?? [], authorized), ...(own === null ? {} : { archived: own.archived }) };
}

/** A member view and the source check that its consumer runs in the final access snapshot. */
export interface StudioScopedMemberStageRead {
  readonly view: StudioMemberStageView;
  readonly assertCurrent: (reader: ScopeReader) => Promise<void>;
}

type MemberStageRead = StudioScopedMemberStageRead & { readonly handlerDigest: string | null };

/** The recording plan exposed to a reviewer is rebuilt from their exact shown documents. */
export async function studioShownAudioPlanMade(rt: StudioRuntime, address: StudioAccess["address"], binding: StudioStageBinding, shown: readonly ArtifactRef[]): Promise<StudioStageMade> {
  const ref = shown.find((item) => item.artifactId === "recording-plan" && binding.artifacts.some((current) =>
    current.artifactId === item.artifactId && current.revision === item.revision && current.digest === item.digest));
  if (ref === undefined) return studioNothingMade();
  const [plan, script] = await Promise.all([
    readStudioArtifact(rt.db, { ...address, artifactId: ref.artifactId, revision: ref.revision }),
    shown.some((item) => item.artifactId === "script") ? readStudioArtifact(rt.db, { ...address, artifactId: "script" }) : Promise.resolve(null),
  ]);
  if (plan === null || plan.pointer.revision !== ref.revision || plan.pointer.digest !== ref.digest || plan.revision.digest !== ref.digest) return studioNothingMade();
  const recordingPlan = validateRecordingPlan(plan.content);
  if (!recordingPlan.valid) throw new StateValueIntegrityError("the recording plan does not match its document schema");
  const scriptShown = script !== null && shown.some((item) =>
    item.artifactId === "script" && item.revision === script.revision.revision && item.digest === script.revision.digest);
  const parsedScript = scriptShown ? validateScript(script!.content) : null;
  if (parsedScript !== null && !parsedScript.valid) throw new StateValueIntegrityError("the script does not match its document schema");
  const headings = new Map(parsedScript?.valid ? parsedScript.value.scenes.map((scene) => [scene.id, scene.heading] as const) : []);
  const recordings = [...recordingPlan.value.recordings].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  const length = (seconds: number) => {
    const whole = Math.round(seconds);
    return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
  };
  return {
    kind: "table", madeBy: { maker: { kind: "unknown", label: "Maker not recorded" }, at: null },
    blocks: [
      {
        type: "table", head: ["Recording", "Part", "Who is heard", "Where", "Length"], rows: recordings.map((item) =>
          [item.id, headings.get(item.segmentId) ?? item.segmentId, item.speakerIds.join(", "), item.where, length(item.targetSeconds)])
      },
      { type: "rows", rows: [["Total", `${Math.round(recordings.reduce((sum, item) => sum + item.targetSeconds, 0) / 60)} minutes`]] },
    ],
  };
}

async function memberStage(rt: StudioRuntime, access: StudioAccess & { readonly viewer: Extract<StudioViewer, { kind: "member" }> },
  stageId: StageId, personOptions: StudioStageViewOptions, ownerAgentGrants: StudioOwnerAgentGrants): Promise<MemberStageRead> {
  await checkAccess(rt, access);
  const address = access.address;
  const registry = loadStudioStageRegistry();
  if (registry.byId[stageId] === undefined) throw new StudioAccessRefused();
  const [commission, review, manifest] = await Promise.all([
    readStudioCommission(rt.db, address),
    loadStudioReviewState(rt.db, address),
    access.viewer.role === "approver" && (stageId === "package" || stageId === "release")
      ? readStudioArtifact(rt.db, { ...address, artifactId: "delivery-manifest" }) : Promise.resolve(null),
  ]);
  const medium = commission?.medium ?? "picture";
  const deliveryFiles = manifest === null ? [] : studioDeliveryManifestFiles(manifest.content);
  const directManifest = manifest !== null && deliveryFiles.length > 0
    ? { artifactId: "delivery-manifest", revision: manifest.revision.revision, digest: manifest.revision.digest } : null;
  const shown = [...shownFor(registry, access, review, medium), ...(directManifest === null ? [] : [directManifest])];
  const visible = studioVisibleStages(registry, access.viewer, shown, medium);
  if (!visible.has(stageId)) throw new StudioAccessRefused();

  const agentGrants = await ownerAgentGrants(address.accountId);
  const options = { ...scopedStudioTimelineOptions(rt, access, personOptions), includeCandidate: false, reads: { ...personOptions.reads, agentGrants } };
  const [source, notesHead, callsHead] = await Promise.all([
    loadStageBindingSource(rt.db, address, options.reads.release), readStageNotesHead(rt.db, address, stageId), readStageCallsHead(rt.db, address, stageId),
  ]);
  const scope = { medium, form: commission?.form ?? null, story: commission?.story ?? null, seriesId: source.source.series?.id ?? null } as const;
  const definition = medium === "audio" ? effectiveStageDefinition(registry, stageId, scope).definition : registry.byId[stageId];
  const module = studioStageModuleFor(stageId, medium);
  const owner = { kind: "person" as const, accountId: address.accountId };
  const [stage, frame, binding, memberDecision] = await Promise.all([
    readStudioStageView(rt, address, owner, stageId, options),
    readStudioProductionFrame(rt, address, owner, options),
    stageBindingFrom(rt.db, address, source, definition, medium === "audio" ? scope : undefined),
    definition.decision !== null && module.decision !== undefined
      ? module.decision.view(rt, address, access.person, options.reads) : Promise.resolve(null),
  ]);
  const [records, calls] = await Promise.all([
    readStageNotes(rt.db, address, stageId, notesHead), readStageCalls(rt.db, address, stageId),
  ]);
  const notes = noteStates(records.filter(({ note }) => note.target === undefined), await readStageNoteSends(rt.db, address, stageId, calls));
  const heads = new Map<StageId, unknown>([[stageId, notesHead]]);
  const callHeads = new Map<StageId, unknown>([[stageId, callsHead]]);
  const mediaFences: ReviewMediaFence[] = [];
  const primary = definition.artifacts.primary;
  const versions = await Promise.all(stage.versions.map(async (version) => primary === null ? null
    : readStudioArtifact(rt.db, { ...address, artifactId: primary, revision: version.version })));
  const versionAuthors = new Map<number, Principal>();
  for (const artifact of versions) if (artifact !== null) versionAuthors.set(artifact.revision.revision, artifact.revision.author);
  const current = primary === null ? null : await readStudioArtifact(rt.db, { ...address, artifactId: primary });
  const call = stage.call.kind === "made" ? stage.call : null;
  const matchingActors: Principal[] = call === null ? [] : [
    ...calls.filter((item) => item.createdAt === call.at && (item.call === "accept") === (call.outcome === "accepted")).map((item) => item.actor),
    ...review.versions.flatMap((item) => item.decisions).filter((item) => item.createdAt === call.at
      && item.stage === definition.decision?.humanStage && (item.decision === "approve") === (call.outcome === "accepted")).map((item) => item.actor),
  ];
  const callActor = matchingActors.length === 1 ? matchingActors[0]! : null;
  let playerSource: StudioMemberPlayerSource | null = null;
  if (stage.made.kind === "player" && "stageId" in stage.made.player) {
    const parsed = creativeStationSchema.safeParse(stage.made.player.stageId);
    if (parsed.success && visible.has(parsed.data)) {
      const sourceStage = parsed.data;
      const sourceHead = sourceStage === stageId ? notesHead : await readStageNotesHead(rt.db, address, sourceStage);
      const sourceCallsHead = sourceStage === stageId ? callsHead : await readStageCallsHead(rt.db, address, sourceStage);
      const sourceView = sourceStage === stageId ? stage : await readStudioStageView(rt, address, owner, sourceStage, options);
      heads.set(sourceStage, sourceHead);
      callHeads.set(sourceStage, sourceCallsHead);
      const sourceRecords = sourceStage === stageId ? records : await readStageNotes(rt.db, address, sourceStage, sourceHead);
      const sourceCalls = sourceStage === stageId ? calls : await readStageCalls(rt.db, address, sourceStage);
      const sourceNotes = noteStates(sourceRecords.filter(({ note }) => note.target === undefined), await readStageNoteSends(rt.db, address, sourceStage, sourceCalls));
      const player = stage.made.player;
      const numbers = new Set([player.current, ...player.timelines.map((timeline) => timeline.version)]);
      for (const entry of [...notes, ...sourceNotes]) {
        if (isStudioMediaAnchor(entry.note.anchor) && entry.note.madeOn.version !== null) numbers.add(entry.note.madeOn.version);
      }
      for (let offset = 1; offset < 5 && player.current - offset > 0; offset++) numbers.add(player.current - offset);
      const versions = [...numbers];
      const media = await Promise.all(versions.map((version) => studioReviewMediaFor(rt.db, address, sourceStage, version)));
      mediaFences.push(...versions.map((version, index) => ({ stageId: sourceStage, version, read: media[index] ?? null })));
      if ("state" in player) {
        const currentMedia = media[versions.indexOf(player.current)] ?? null;
        const currentState = currentMedia === null ? "missing" : currentMedia.state.state === "finished" ? "ready"
          : currentMedia.state.state === "failed" ? "failed" : "preparing";
        if (player.state !== currentState) throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
      }
      playerSource = {
        address, stageId: sourceStage, notes: sourceView.notes, noteRecords: sourceNotes,
        versions: media.flatMap((item) => {
          if (item === null) return [];
          const digests = studioViewingDigests(item);
          const eligible = (sourceStage === "package" && directManifest !== null && item.record.version === directManifest.revision)
            || studioReviewMediaEligible(review, access.viewer.role, access.person.accountId, digests);
          return [{ version: item.record.version, recordId: item.record.id, digests, eligible }];
        })
      };
    }
  }
  const patternDocuments: StudioMemberPatternDocument[] = [];
  if (primary === null && access.viewer.role !== "delegate" && !eligible(access.viewer, stageId, scope.medium)) {
    const bindingState = (await source.productionView()).state;
    const placement = await readStudioPlacement(rt.db, address);
    const inputs = stageId === "shot-plan" ? await shotPlanInputs(rt, address) : null;
    for (const ref of shownAt(registry, stageId, shown, scope.medium)) {
      if (!binding.artifacts.some((item) => item.artifactId === ref.artifactId && item.revision === ref.revision && item.digest === ref.digest)) continue;
      const artifact = await readStudioArtifact(rt.db, { ...address, artifactId: ref.artifactId, revision: ref.revision });
      if (artifact === null || artifact.revision.digest !== ref.digest || artifact.pointer.revision !== ref.revision) {
        throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
      }
      const made = await module.made({
        rt, address, person: owner, reads: options.reads,
        timeZone: options.timeZone,
        definition, artifacts: [artifact], primary: null, effective: null,
        binding: bindingState, placement,
        madeBy: stage.made.kind === "nothing" || stage.made.kind === "not_applicable" ? null : stage.made.madeBy
      });
      const scoped = inputs === null ? made : withShownShotPlanCells(made, { line: isShownRef(inputs.script, shown), seconds: isShownRef(inputs.constraints, shown) });
      try { patternDocuments.push(studioPatternDocument(ref, scoped)); } catch (error) {
        if (!(error instanceof StudioAccessRefused)) throw error;
      }
    }
    if (inputs !== null && studioDigest(await shotPlanInputs(rt, address)) !== studioDigest(inputs)) {
      throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
    }
  }
  const audioPlanDocuments = scope.medium === "audio" && stageId === "shot-plan" && access.viewer.role === "approver" && memberDecision?.ready === true
    ? studioShownDocuments("plan", await loadStudioArtifacts(rt.db, address)) : shown;
  const projected = scopeStudioStageView({
    access, registry, stage, frame, binding, notes, playerSource, shown, patternDocuments, medium: scope.medium, deliveryFiles,
    ...(scope.medium === "audio" && stageId === "shot-plan" && access.viewer.role === "approver"
      ? { audioPlanMade: await studioShownAudioPlanMade(rt, address, binding, audioPlanDocuments) } : {}),
    versionAuthors, callActor, memberDecision, hasPasskey: options.hasPasskey,
    madeAuthor: current?.revision.author ?? null, timeZone: options.timeZone, restrictedStages: restrictedReviewStages(registry, access, review, scope.medium)
  });
  // The hold may return its own digest. Only the final, consent-filtered view identifies a member's page.
  const consent = await prepareStudioStageDocumentHold(rt, address, { ...projected, viewDigest: "" }, binding,
    (await source.productionView()).state, source.source.artifacts);
  const { viewDigest: _holdDigest, ...shownView } = consent.view;
  const reviewHead = studioDigest(review.head);
  const assertCurrent = async (reader: ScopeReader): Promise<void> => {
    if (studioDigest(await reader.get(studioReviewHeadPath(address.accountId, address.productionId))) !== reviewHead) {
      throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
    }
    await assertScopedReadCurrent(reader, address, source.source, heads, callHeads, mediaFences);
    await consent.assertCurrent(reader);
  };
  return {
    view: { ...shownView, viewDigest: studioMemberViewDigest(shownView, { access, stage, binding }) },
    assertCurrent, handlerDigest: memberDecision?.viewDigest ?? null,
  };
}

/** Pair this projection with assertStudioAccessCurrent and assertCurrent in the same response transaction. */
export async function readScopedStudioMemberStage(rt: StudioRuntime, access: StudioAccess, stageId: StageId,
  options: StudioStageViewOptions, ownerAgentGrants: StudioOwnerAgentGrants): Promise<StudioScopedMemberStageRead> {
  if (access.viewer.kind !== "member") throw new StudioAccessRefused();
  return memberStage(rt, access as StudioAccess & { viewer: Extract<StudioViewer, { kind: "member" }> }, stageId, options, ownerAgentGrants);
}

export async function readScopedStudioStageView(rt: StudioRuntime, access: StudioAccess, stageId: StageId,
  options: StudioStageViewOptions, ownerAgentGrants: StudioOwnerAgentGrants,
  captureFence?: (assertCurrent: (reader: ScopeReader) => Promise<void>) => void): Promise<StudioStageView | StudioMemberStageView> {
  if (access.viewer.kind === "member") {
    const result = await readScopedStudioMemberStage(rt, access, stageId, options, ownerAgentGrants);
    await finishScopedRead(rt, access, result.assertCurrent);
    captureFence?.(result.assertCurrent);
    return result.view;
  }
  await checkAccess(rt, access);
  return readStudioStageView(rt, access.address, access.person, stageId, options, () => checkAccess(rt, access), captureFence);
}

/** Match what the member saw, then pass the handler its own current digest from that same checked read. */
export async function assertStudioMemberDecisionCurrent(rt: StudioRuntime, access: StudioAccess, stageId: StageId,
  presentedDigest: string, options: StudioStageViewOptions, ownerAgentGrants: StudioOwnerAgentGrants): Promise<{ readonly view: StudioMemberStageView; readonly handlerDigest: string }> {
  if (access.viewer.kind !== "member") throw new StudioAccessRefused();
  const result = await memberStage(rt, access as StudioAccess & { viewer: Extract<StudioViewer, { kind: "member" }> }, stageId, options, ownerAgentGrants);
  await finishScopedRead(rt, access, result.assertCurrent);
  if (result.view.viewDigest !== presentedDigest) throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
  if (result.handlerDigest === null) throw new StudioStageCallRefused("not_eligible", "this stage has no decision handler");
  return { view: result.view, handlerDigest: result.handlerDigest };
}
