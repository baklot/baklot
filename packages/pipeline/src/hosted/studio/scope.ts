import { STUDIO_AGENT_ROLES } from "../../../../core/src/studio/agent-roles.ts";
import { creativeStationSchema, type ArtifactRef, type Principal } from "../../../../core/src/studio/common.ts";
import { StudioAccessRefused, type StudioAccess, type StudioViewer } from "./access.ts";
import { studioDigest } from "./contract.ts";
import type { StudioNoteState, StudioStageBinding } from "./stage-calls.ts";
import type { StudioStageRegistry } from "./stage-registry.ts";
import {
  studioDayMonth, studioNothingMade, type StageId, type StageLink, type StudioHomeView,
  type StudioProductionFrameView, type StudioStageCall, type StudioStageMade, type StudioStageNote,
  type StudioStageView,
} from "./stage-view.ts";

const APPROVER_STAGES: readonly StageId[] = ["storyboard", "sources", "shot-review", "cut-review", "release"];
const SCREENER_STAGES: readonly StageId[] = ["screening"];

function matches(pattern: string, artifactId: string): boolean {
  const pieces = pattern.split("/");
  const value = artifactId.split("/");
  return pieces.length === value.length && pieces.every((part, index) => part === "*" || part === value[index]);
}

function shownAt(registry: StudioStageRegistry, stageId: StageId, shown: readonly ArtifactRef[]): readonly ArtifactRef[] {
  const artifacts = registry.byId[stageId].artifacts;
  return shown.filter((ref) => ref.artifactId === artifacts.primary || artifacts.patterns.some((pattern) => matches(pattern, ref.artifactId)));
}

/** `shown` is read from the review versions the person may see, never from a request. */
export function studioVisibleStages(registry: StudioStageRegistry, viewer: StudioViewer, shown: readonly ArtifactRef[]): ReadonlySet<StageId> {
  if (viewer.kind === "owner" || viewer.role === "delegate") return new Set(registry.inPhaseOrder.map((stage) => stage.id));
  const visible = new Set<StageId>(viewer.role === "approver" ? APPROVER_STAGES : SCREENER_STAGES);
  for (const stage of registry.inPhaseOrder) if (shownAt(registry, stage.id, shown).length > 0) visible.add(stage.id);
  return visible;
}

export interface StudioMemberFrameView {
  readonly viewer: Extract<StudioViewer, { kind: "member" }>;
  readonly productionId: string;
  readonly title: string;
  readonly scope: string;
  readonly waiting: StageId;
  readonly phases: StudioProductionFrameView["phases"];
}

/** Projects the frame without copying spend or any future owner-only field. */
export function scopeStudioFrame(frame: StudioProductionFrameView, viewer: Extract<StudioViewer, { kind: "member" }>,
  visible: ReadonlySet<StageId>): StudioMemberFrameView {
  const phases = frame.phases.map((phase) => ({
    id: phase.id, name: phase.name, number: phase.number,
    stages: phase.stages.filter((stage) => visible.has(stage.id)).map((stage) => ({
      id: stage.id, label: stage.label, purpose: stage.purpose, stamp: stage.stamp, word: stage.word,
    })),
  })).filter((phase) => phase.stages.length > 0);
  const stages = phases.flatMap((phase) => phase.stages);
  const waiting = stages.find((stage) => eligible(viewer, stage.id) && stage.stamp === "waiting_human") ?? stages[0];
  if (waiting === undefined) throw new StudioAccessRefused();
  return { viewer: { kind: "member", role: viewer.role }, productionId: frame.productionId, title: frame.title, scope: frame.scope, waiting: waiting.id, phases };
}

export interface StudioMemberHomeItem {
  readonly productionId: string;
  readonly title: string;
  readonly form: string | null;
  readonly formWord: string;
  readonly scope: string;
  readonly waiting: StudioHomeView["items"][number]["waiting"];
}

/** The caller supplies separately authorized shared entries and the signed-in person's own entries. */
export function scopeStudioHome(canCreate: boolean, own: readonly StudioHomeView["items"][number][],
  shared: readonly StudioMemberHomeItem[]): { readonly canCreate: boolean; readonly items: readonly (StudioHomeView["items"][number] | StudioMemberHomeItem)[] } {
  const sharedItems = shared.map((item) => ({
    productionId: item.productionId, title: item.title, form: item.form, formWord: item.formWord, scope: item.scope,
    waiting: { id: item.waiting.id, label: item.waiting.label, stamp: item.waiting.stamp, word: item.waiting.word },
  }));
  return { canCreate, items: [...(canCreate ? own : []), ...sharedItems] };
}

export interface StudioMemberStageView {
  readonly viewer: Extract<StudioViewer, { kind: "member" }>;
  readonly stage: StudioStageView["stage"];
  readonly status: StudioStageView["status"];
  readonly version: number | null;
  readonly call: StudioStageCall;
  readonly made: StudioStageMade;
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
  readonly files: readonly [];
  readonly next: StageLink | null;
  readonly viewDigest: string;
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
  /** Review documents supplied by the review engine, including their exact revisions and digests. */
  readonly shown: readonly ArtifactRef[];
  readonly versionAuthors: ReadonlyMap<number, Principal>;
  readonly callActor: Principal | null;
  /** The handler's view of this call for the authenticated member, or null when no handler exists. */
  readonly memberDecision: { readonly ready: boolean; readonly why: string | null; readonly viewDigest: string } | null;
  readonly hasPasskey: boolean;
  readonly madeAuthor: Principal | null;
  readonly timeZone: string;
}

function personName(principal: Principal | null, input: StudioMemberProjectionInput): string {
  if (principal?.kind === "person") {
    if (principal.accountId === input.access.person.accountId) return "You";
    return principal.accountId === input.access.address.accountId ? input.access.ownerEmail : "Another reviewer";
  }
  if (principal?.kind === "agent") {
    const definition = input.registry.byId[input.stage.stage.id];
    const role = definition.maker.kind === "agent" ? definition.maker.role : definition.readers[0];
    return role === undefined ? "Agent" : STUDIO_AGENT_ROLES[role].label;
  }
  return principal?.kind === "system" ? "Studio" : "Another reviewer";
}

function memberNotes(input: StudioMemberProjectionInput): readonly StudioStageNote[] {
  const records = new Map(input.notes.map((record) => [record.note.id, record]));
  return input.stage.notes.map((item) => {
    const record = records.get(item.id);
    if (record === undefined || (record.answer === null) !== (item.answer === null)) throw new StudioAccessRefused();
    const open = record.state === "open" || record.state === "sent";
    const own = record.note.author.accountId === input.access.person.accountId;
    return {
      id: item.id, author: personName(record.note.author, input), createdAt: item.createdAt, when: item.when,
      body: item.body, madeOn: item.madeOn, anchor: item.anchor, anchorWords: item.anchorWords,
      pointsAt: item.pointsAt, unansweredIn: item.unansweredIn,
      mayAnswer: open && (own || input.access.viewer.role === "delegate"), state: record.state,
      answer: item.answer === null || record.answer === null ? null : {
        author: personName(record.answer.author, input), body: item.answer.body, createdAt: item.answer.createdAt,
        when: item.answer.when, version: item.answer.version,
      },
      mayWithdraw: open && own,
    };
  });
}

function eligible(viewer: Extract<StudioViewer, { kind: "member" }>, stageId: StageId): boolean {
  return viewer.role === "approver" ? APPROVER_STAGES.includes(stageId)
    : viewer.role === "screener" && stageId === "screening";
}

function nextVisible(registry: StudioStageRegistry, id: StageId, visible: ReadonlySet<StageId>): StageLink | null {
  const index = registry.inPhaseOrder.findIndex((stage) => stage.id === id);
  const next = registry.inPhaseOrder.slice(index + 1).find((stage) => visible.has(stage.id));
  return next === undefined ? null : { id: next.id, label: next.label };
}

function memberCall(input: StudioMemberProjectionInput, visible: ReadonlySet<StageId>): StudioStageCall {
  const { stage, access, registry } = input;
  const stageId = stage.stage.id;
  const waiting = (line: string): StudioStageCall => ({ kind: "waiting", line, question: stage.stage.question, target: null, invite: null, links: [] });
  if (access.viewer.role === "delegate") return waiting("You can read this stage and answer its notes. The owner makes the call.");
  if (!eligible(access.viewer, stageId) || registry.byId[stageId].decision === null) {
    return waiting("This was shown with a review. The owner makes the call here.");
  }
  const call = stage.call;
  if (input.memberDecision?.ready === true && stage.status.stamp === "waiting_human") {
    const notesOpen = input.notes.some((note) => note.state === "open" || note.state === "sent");
    const why = notesOpen ? "Each open note needs an answer, or withdraw it, before you accept."
      : input.hasPasskey ? null : "Add a passkey";
    const next = `/studio/${encodeURIComponent(access.address.productionId)}/${stageId}`;
    return {
      kind: "decide", question: stage.stage.question,
      accept: { label: registry.byId[stageId].accept, enabled: why === null, why,
        whyLinks: why === "Add a passkey" ? [{ text: "Add a passkey", path: `/account/passkey?next=${encodeURIComponent(next)}` }] : [],
        passkey: true, hasPasskey: input.hasPasskey },
      sendBack: { enabled: input.hasPasskey, passkey: true }, invite: null, links: [],
    };
  }
  if (call.kind === "made") {
    const by = personName(input.callActor, input);
    const action = call.outcome === "accepted" ? "accepted this" : "sent this back";
    return {
      kind: "made", outcome: call.outcome, by, at: call.at,
      line: `${by} ${action}${call.passkey ? " with a passkey" : ""} on ${studioDayMonth(call.at, input.timeZone)}.`,
      passkey: call.passkey, question: call.question,
      next: call.next !== null && visible.has(call.next.id) ? call.next : null, links: [],
    };
  }
  return waiting("Nothing is open for your call here yet.");
}

export interface StudioMemberDigestFence {
  readonly accountId: string;
  readonly sourceViewDigest: string;
  readonly decisionViewDigest: string | null;
}

/** Covers the member's projection and its source and decision fences without exposing the latter. */
export function studioMemberViewDigest(view: Omit<StudioMemberStageView, "viewDigest">, fence: StudioMemberDigestFence): string {
  return studioDigest({ view, fence });
}

function memberMade(made: StudioStageMade, input: StudioMemberProjectionInput): StudioStageMade {
  if (made.kind === "nothing" || made.kind === "not_applicable") return made;
  const maker = made.madeBy.maker.kind === "person"
    ? { kind: "person" as const, name: personName(input.madeAuthor, input) }
    : made.madeBy.maker;
  const madeBy = { maker, at: made.madeBy.at };
  switch (made.kind) {
    case "document":
    case "table":
    case "checks": return { kind: made.kind, madeBy, blocks: made.blocks };
    case "board": return { kind: "board", madeBy, board: made.board };
    case "player": return { kind: "player", madeBy, player: made.player };
  }
}

/** Rebuilds a member view from named fields. It never copies the owner view wholesale. */
export function scopeStudioStageView(input: StudioMemberProjectionInput): StudioMemberStageView {
  const { access, registry, stage, frame, binding, shown } = input;
  if (stage.productionId !== access.address.productionId || frame.productionId !== access.address.productionId
    || access.person.accountId === access.address.accountId || registry.byId[stage.stage.id] === undefined) throw new StudioAccessRefused();
  const visible = studioVisibleStages(registry, access.viewer, shown);
  const id = stage.stage.id;
  if (!visible.has(id)) throw new StudioAccessRefused();
  const documentRefs = shownAt(registry, id, shown);
  const primary = registry.byId[id].artifacts.primary;
  const shownCurrent = primary !== null && documentRefs.some((ref) => ref.artifactId === primary
    && binding.artifacts.some((current) => current.artifactId === ref.artifactId && current.revision === ref.revision && current.digest === ref.digest));
  const decision = eligible(access.viewer, id) && registry.byId[id].decision !== null;
  let made = access.viewer.role === "delegate" || decision || shownCurrent ? memberMade(stage.made, input) : studioNothingMade();
  if (made.kind === "player") {
    const sourceStage = "stageId" in made.player ? made.player.stageId : undefined;
    if (sourceStage !== undefined) {
      const parsed = creativeStationSchema.safeParse(sourceStage);
      if (!parsed.success || !visible.has(parsed.data)) made = studioNothingMade();
    }
  }
  const shownStages = new Set(registry.inPhaseOrder.filter((item) => shownAt(registry, item.id, shown).length > 0).map((item) => item.id));
  const inputs = frame.phases.flatMap((phase) => phase.stages)
    .filter((item) => item.id !== id && visible.has(item.id) && shownStages.has(item.id))
    .map((item) => ({ id: item.id, label: item.label, stamp: item.stamp, word: item.word }));
  const revisions = new Set(documentRefs.map((ref) => ref.revision));
  const versions = stage.versions.filter((version) => access.viewer.role === "delegate" || decision || revisions.has(version.version))
    .map((version) => ({ version: version.version, date: version.date, when: version.when, summary: version.summary,
      by: personName(input.versionAuthors.get(version.version) ?? null, input), origin: version.origin, proposalId: version.proposalId }));
  const result: Omit<StudioMemberStageView, "viewDigest"> = {
    viewer: { kind: "member", role: access.viewer.role }, stage: stage.stage, status: stage.status,
    version: stage.version, call: memberCall(input, visible), made, change: null, notes: memberNotes(input),
    tools: stage.tools, agents: stage.agents, empty: stage.empty, detailsNote: stage.detailsNote,
    versions, inputs, feeds: [], cost: [], files: [], next: nextVisible(registry, id, visible),
  };
  return { ...result, viewDigest: studioMemberViewDigest(result, {
    accountId: access.person.accountId, sourceViewDigest: stage.viewDigest, decisionViewDigest: input.memberDecision?.viewDigest ?? null,
  }) };
}
