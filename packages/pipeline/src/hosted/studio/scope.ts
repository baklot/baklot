import { STUDIO_AGENT_ROLES } from "../../../../core/src/studio/agent-roles.ts";
import { artifactRefSchema, creativeStationSchema, type ArtifactRef, type Principal } from "../../../../core/src/studio/common.ts";
import { StudioAccessRefused, type StudioAccess, type StudioViewer } from "./access.ts";
import { studioDigest } from "./contract.ts";
import { studioMediaUrl } from "./media-store.ts";
import { studioReviewTargetUrl } from "./review-timeline.ts";
import type { StudioNoteState, StudioStageBinding } from "./stage-calls.ts";
import type { StudioStageRegistry } from "./stage-registry.ts";
import {
  studioDayMonth, studioNothingMade, type StageId, type StageLink, type StudioHomeView,
  type StudioMediaRef, type StudioProductionFrameView, type StudioStageCall, type StudioStageMade, type StudioStageNote,
  type StudioBlock, type StudioStageView,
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

/** Read from this production's review-media records and source stage's note records, not from a request. */
export interface StudioMemberPlayerSource {
  readonly address: StudioAccess["address"];
  readonly stageId: StageId;
  readonly versions: readonly { readonly version: number; readonly recordId: string; readonly digests: readonly string[] }[];
  readonly notes: readonly StudioStageNote[];
  readonly noteRecords: readonly StudioNoteState[];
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
  /** Producer-built per-artifact results, never request data or a combined owner projection. */
  readonly patternDocuments?: readonly StudioMemberPatternDocument[];
  readonly versionAuthors: ReadonlyMap<number, Principal>;
  readonly callActor: Principal | null;
  /** The handler's view of this call for the authenticated member, or null when no handler exists. */
  readonly memberDecision: { readonly ready: boolean; readonly why: string | null; readonly viewDigest: string } | null;
  readonly hasPasskey: boolean;
  readonly madeAuthor: Principal | null;
  readonly timeZone: string;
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

function memberStatus(input: StudioMemberProjectionInput, visible: ReadonlySet<StageId>): StudioStageView["status"] {
  const status = input.stage.status;
  const call = input.stage.call;
  const productionPath = `/studio/${encodeURIComponent(input.access.address.productionId)}`;
  const allowedPaths = new Set([productionPath, ...[...visible].map((id) => `${productionPath}/${encodeURIComponent(id)}`)]);
  const links = status.links.filter((link) => allowedPaths.has(link.path)).map((link) => ({ text: link.text, path: link.path }));
  const removedLink = links.length !== status.links.length;
  let line = status.word === "Accepted"
    ? call.kind === "made" && call.outcome === "accepted"
      ? `Accepted by ${personName(input.callActor, input)}, ${studioDayMonth(call.at, input.timeZone)}`
      : "Accepted."
    : status.line;
  if (status.engine?.status === "waiting_agent") {
    line = removedLink || status.line === "Connect an assistant to read it."
      ? "Waiting for the owner to connect an assistant." : "Waiting for an agent to read it.";
  } else if (removedLink && status.word !== "Accepted") {
    line = "";
  }
  return {
    stamp: status.stamp, word: status.word, line, links,
    engine: status.engine === null ? null : {
      status: status.engine.status, reason: status.engine.reason, missing: status.engine.missing,
    },
  };
}

function memberAgentReads(input: StudioMemberProjectionInput): StudioStageView["agents"] {
  return input.stage.agents.map((agent) => {
    if (agent.waiting === null) return agent;
    const line = agent.waiting.state === "connect"
      ? "Waiting for the owner to connect an assistant." : "Waiting for an agent to read it.";
    return { role: agent.role, read: line, status: agent.status, answered: agent.answered, detail: agent.detail,
      waiting: { state: "waiting", text: line, links: [] } };
  });
}

function memberNotes(input: StudioMemberProjectionInput, items: readonly StudioStageNote[] = input.stage.notes,
  sourceRecords: readonly StudioNoteState[] = input.notes, stageId: StageId = input.stage.stage.id): readonly StudioStageNote[] {
  const records = new Map(sourceRecords.map((record) => [record.note.id, record]));
  if (records.size !== sourceRecords.length || new Set(items.map((item) => item.id)).size !== items.length) throw new StudioAccessRefused();
  return items.map((item) => {
    const record = records.get(item.id);
    if (record === undefined || record.note.productionId !== input.access.address.productionId || record.note.stageId !== stageId
      || record.note.body !== item.body || record.note.createdAt !== item.createdAt || record.note.madeOn.version !== item.madeOn
      || record.state !== item.state || studioDigest(record.note.anchor) !== studioDigest(item.anchor)
      || (record.answer === null) !== (item.answer === null)
      || (record.answer !== null && (item.answer === null || record.answer.body !== item.answer.body
        || record.answer.createdAt !== item.answer.createdAt || record.answer.version !== item.answer.version))) throw new StudioAccessRefused();
    const open = record.state === "open" || record.state === "sent";
    const own = record.note.author.accountId === input.access.person.accountId;
    return {
      id: item.id, author: personName(record.note.author, input, stageId), createdAt: item.createdAt, when: item.when,
      body: item.body, madeOn: item.madeOn, anchor: item.anchor, anchorWords: item.anchorWords,
      pointsAt: item.pointsAt, unansweredIn: item.unansweredIn,
      mayAnswer: open && (own || input.access.viewer.role === "delegate"), state: record.state,
      answer: item.answer === null || record.answer === null ? null : {
        author: personName(record.answer.author, input, stageId), body: item.answer.body, createdAt: item.answer.createdAt,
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
      kind: "decide", question: stage.stage.question, starts: null,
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

function memberPlayer(made: Extract<StudioStageMade, { kind: "player" }>, input: StudioMemberProjectionInput,
  visible: ReadonlySet<StageId>, madeBy: Extract<StudioStageMade, { kind: "player" }>["madeBy"]): StudioStageMade {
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
    !Number.isSafeInteger(record.version) || record.version < 1 || !/^rm_[a-f0-9]{40}$/.test(record.recordId)
    || record.digests.some((digest) => !/^sha256:[a-f0-9]{64}$/.test(digest)))) return studioNothingMade();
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
    if (seenVersions.has(timeline.version) || !validRef(timeline.otio, timeline.version, "timeline")) return studioNothingMade();
    seenVersions.add(timeline.version);
    const media: Record<string, StudioMediaRef> = {};
    for (const [target, ref] of Object.entries(timeline.media)) {
      if ((ref.kind !== "audio" && ref.kind !== "video") || !validRef(ref, timeline.version, ref.kind)
        || target !== studioReviewTargetUrl(ref.digest, ref.kind === "audio" ? "audio/mp4" : "video/mp4")) return studioNothingMade();
      media[target] = copyRef(ref);
    }
    timelines.push({ version: timeline.version, label: timeline.label, otio: copyRef(timeline.otio), media });
  }
  const sourceNotes = memberNotes(input, source.notes, source.noteRecords, parsedStage.data);
  const notesById = new Map(sourceNotes.map((note) => [note.id, note]));
  const pins: StudioStageNote[] = [];
  const pinIds = new Set<string>();
  for (const raw of player.pins) {
    if (raw === null || typeof raw !== "object" || !("id" in raw) || typeof raw.id !== "string" || pinIds.has(raw.id)) return studioNothingMade();
    const note = notesById.get(raw.id);
    if (note === undefined || note.anchor?.kind !== "timeline") return studioNothingMade();
    pinIds.add(raw.id);
    pins.push(note);
  }
  const rebuilt = {
    stageId: parsedStage.data, title: player.title, focus: player.focus, emphasize: [...player.emphasize],
    shotDetails: player.shotDetails, range: player.range, current: player.current, timelines, pins,
    state: player.state, line: player.line, records: [...player.records],
  };
  return { kind: "player", madeBy, player: rebuilt };
}

function memberMade(made: StudioStageMade, input: StudioMemberProjectionInput, visible: ReadonlySet<StageId>): StudioStageMade {
  if (made.kind === "nothing" || made.kind === "not_applicable") return made;
  const maker = made.madeBy.maker.kind === "person"
    ? { kind: "person" as const, name: personName(input.madeAuthor, input) }
    : made.madeBy.maker;
  const madeBy = { maker, at: made.madeBy.at };
  switch (made.kind) {
    case "document":
    case "table":
    case "checks": {
      const current = input.stage.versions.find((version) => version.version === input.stage.version);
      const note = current === undefined ? "Script." : current.origin === "change_request"
        ? "Changed as requested." : current.proposalId !== null ? "Updated." : null;
      const blocks = input.stage.stage.id === "pages" && note !== null
        ? made.blocks.map((block) => block.type === "page" ? { type: "page" as const, note, scenes: block.scenes } : block)
        : made.blocks;
      return { kind: made.kind, madeBy, blocks };
    }
    case "board": return { kind: "board", madeBy, board: made.board };
    case "player": return memberPlayer(made, input, visible, madeBy);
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
    return memberMade({ kind: first.made.kind, madeBy: first.made.madeBy,
      blocks: documents.flatMap((document) => document.made.blocks) }, input, visible);
  }
  const made = memberMade(input.stage.made, input, visible);
  if (made.kind !== "document" && made.kind !== "table" && made.kind !== "checks") return studioNothingMade();
  // A shot row's displayed ID comes from document content, not the artifact key.
  // Without the per-artifact producer output above, a row cannot be attributed safely.
  if (input.stage.stage.id === "shot-plan") return studioNothingMade();
  if (made.blocks.some((block) => block.type !== "list")) return studioNothingMade();
  const allowed = new Set(currentShown.map((ref) => `${ref.artifactId}, version ${ref.revision}`));
  const items = made.blocks.flatMap((block) => block.type === "list" ? block.items.filter((item) => allowed.has(item)) : []);
  return items.length === 0 ? studioNothingMade() : { kind: made.kind, madeBy: made.madeBy, blocks: [{ type: "list", items }] };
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
  const currentShown = documentRefs.filter((ref) => binding.artifacts.some((current) =>
    current.artifactId === ref.artifactId && current.revision === ref.revision && current.digest === ref.digest));
  const decision = eligible(access.viewer, id) && registry.byId[id].decision !== null;
  const made = access.viewer.role === "delegate" || decision ? memberMade(stage.made, input, visible)
    : primary === null ? memberPatternMade(input, visible, currentShown)
      : currentShown.some((ref) => ref.artifactId === primary) ? memberMade(stage.made, input, visible) : studioNothingMade();
  const shownStages = new Set(registry.inPhaseOrder.filter((item) => shownAt(registry, item.id, shown).length > 0).map((item) => item.id));
  const inputs = frame.phases.flatMap((phase) => phase.stages)
    .filter((item) => item.id !== id && visible.has(item.id) && shownStages.has(item.id))
    .map((item) => ({ id: item.id, label: item.label, stamp: item.stamp, word: item.word }));
  const revisions = new Set(documentRefs.map((ref) => ref.revision));
  const versions = stage.versions.filter((version) => access.viewer.role === "delegate" || decision || revisions.has(version.version))
    .map((version) => ({ version: version.version, date: version.date, when: version.when,
      summary: version.origin === "change_request" ? "Changed as requested." : version.proposalId !== null ? "Updated." : version.summary,
      by: personName(input.versionAuthors.get(version.version) ?? null, input), origin: version.origin, proposalId: null }));
  const result: Omit<StudioMemberStageView, "viewDigest"> = {
    viewer: { kind: "member", role: access.viewer.role }, stage: stage.stage, status: memberStatus(input, visible),
    version: stage.version, call: memberCall(input, visible), made, change: null, notes: memberNotes(input),
    tools: stage.tools, agents: memberAgentReads(input), empty: stage.empty, detailsNote: stage.detailsNote,
    versions, inputs, feeds: [], cost: [], files: [], next: nextVisible(registry, id, visible),
  };
  return { ...result, viewDigest: studioMemberViewDigest(result, {
    accountId: access.person.accountId, sourceViewDigest: stage.viewDigest, decisionViewDigest: input.memberDecision?.viewDigest ?? null,
  }) };
}
