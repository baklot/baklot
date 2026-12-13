import { createHash } from "node:crypto";
import {
  STUDIO_LIVE_KINDS, STUDIO_LIVE_RING, STUDIO_PRESENCE_LIMIT, STUDIO_PRESENCE_MS, studioLiveRingsOf,
  validateStudioLiveHead, validateStudioPresence,
  type StudioLiveEvent, type StudioLiveHead, type StudioLiveKind, type StudioLivePositions, type StudioLiveWireEvent, type StudioPresence,
} from "../../../../core/src/studio/live.ts";
import { hostedProductionPath, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { inheritStrictAdmission } from "./admission-reader.ts";
import type { StudioAddress } from "./controller-core.ts";
import type { CreativeStation as StageId } from "../../../../core/src/studio/common.ts";
import { STUDIO_LIVE_WRAPPED, studioLiveInner } from "./live-inner.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";

export type { StudioLiveEvent, StudioLiveKind };

/**
 * The change log a production keeps for the pages open on it (L-K 4.2). Every write a studio process makes to a
 * production's records leaves entries in the log at `<production>/live/head`; a page reads it to learn that something it shows
 * may have changed, never what changed. Nothing here is read by the engine or enters a digest, and an entry carries no record
 * content, only the stages and kinds of what was written.
 *
 * The log's numbers belong to the production, not to the people who read it. A person is told only the entries that concern
 * a stage they may see, and is given cursors of their own (live-cursor.ts), so a write they may not see changes nothing they
 * are sent. That holds past retention too: an entry is kept while it is among the newest 20 of any place it names (each stage,
 * every stage, the owner alone), and a person who has missed more than 20 entries that concern them reads afresh, so what they
 * are sent, and when they are told to read again, depends on the entries that concern them alone however many others are written.
 * The head also records, for every place, the newest entry that has left the log.
 */
export interface StudioLiveDatabase extends StateDatabase {
  /** The database the feed was put around. */
  readonly inner: StateDatabase;
  /** Resolves when every change the feed scheduled has been written, or given up on. */
  flushLive(): Promise<void>;
}

type Reader = Pick<StateTransaction, "get">;

export { studioLiveInner };

export function studioLiveHeadPath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/live/head`;
}

/** Who is on a production's stages. One small record per production, outside its state. */
export function studioPresencePath(address: StudioAddress): string {
  return `studioPresence/${createHash("sha256").update(`${address.accountId}\n${address.productionId}`).digest("hex")}`;
}

const PRODUCTION_PATH = /^hostedAccounts\/([A-Za-z0-9_-]+)\/productions\/([A-Za-z0-9_-]+)(?:\/(.+))?$/;
const PRESENCE_PATH = /^studioPresence\/[0-9a-f]{64}$/;

/**
 * Whether `path` is one of the feed's own records: a production's change log (`<production>/live/head`) or who is on its stages
 * (`studioPresence/<hash>`). They are written after, and apart from, what a person or the engine did, nothing reads them but the
 * pages, and they are no part of what the engine holds: a proof that names the engine's writes, or says the engine's records did not
 * change, leaves them out.
 */
export function isStudioLiveRecord(path: string): boolean {
  if (PRESENCE_PATH.test(path)) return true;
  const match = PRODUCTION_PATH.exec(path);
  return match !== null && match[3] === "live/head";
}

function decodeKey(key: string): string | null {
  const text = Buffer.from(key, "base64url").toString("utf8");
  return Buffer.from(text, "utf8").toString("base64url") === key ? text : null;
}

function patternMatches(pattern: string, artifactId: string): boolean {
  const pieces = pattern.split("/");
  const value = artifactId.split("/");
  return pieces.length === value.length && pieces.every((part, index) => part === "*" || part === value[index]);
}

function isStage(value: string): value is StageId {
  return Object.hasOwn(loadStudioStageRegistry().byId, value);
}

export interface StudioLiveTouch {
  readonly production: StudioAddress;
  readonly stages: "all" | "owner" | readonly StageId[];
  readonly kind: StudioLiveKind;
}

/**
 * Who is told of a write to a record under a production, by the record's family (the first segment of its path under the
 * production):
 *  - `stage`: the stage the path names (`<family>/<stage>/...`);
 *  - `value`: the stage the record itself names (`stageId`);
 *  - `artifact`: the stages whose artifact patterns claim it;
 *  - `all`: everyone who may open the production: its own lifecycle and what decides what each person may see;
 *  - `owner`: only people who may see every stage;
 *  - `none`: nobody.
 * A family that is not listed, a stage that cannot be found where one should be named, and an artifact no stage claims are the
 * owner's alone: nobody who may not see a stage is told that something happened on it because the record was not understood.
 */
export type StudioLiveScope = "stage" | "value" | "artifact" | "all" | "owner" | "none";

export interface StudioLiveFamily {
  readonly scope: StudioLiveScope;
  readonly kind: StudioLiveKind;
  readonly reason: string;
}

const family = (scope: StudioLiveScope, kind: StudioLiveKind, reason: string, names: readonly string[]): ReadonlyArray<readonly [string, StudioLiveFamily]> =>
  names.map((name) => [name, { scope, kind, reason }] as const);

const MEMBERLESS = "A member's stage view carries no cost, feeds, files, change or share (scope.ts), so no member's page shows it.";
const OPERATING = "An operating record of the engine that no member's page reads; the owner's pages may show it.";

/** Every family of record a studio process writes under a production, and who is told of a write to it. */
export const STUDIO_LIVE_FAMILIES: Readonly<Record<string, StudioLiveFamily>> = Object.fromEntries([
  ...family("stage", "call", "The path names the stage the call was made on.", ["stageCalls"]),
  ...family("stage", "note", "The path names the stage the note is on.", ["stageNotes"]),
  ...family("stage", "work", "The path names the stage the work is for.", ["studyRequests", "agentCandidateHeads", "agentReadHeads", "reviewMediaIndex"]),
  ...family("value", "work", "The record names its stage, and a claim or a finish on a stage is that stage's.", ["agentWork", "agentCandidates", "agentReads"]),
  ...family("artifact", "artifact", "The stages whose artifact patterns claim the artifact; one no stage claims is the owner's.", ["artifacts", "artifactIndex"]),
  ...family("all", "team", "The team decides who may open the production and what each person may see.", ["policy"]),
  ...family("all", "import", "An import's own records; an import has no members, so only its owner reads the feed.", ["imported"]),
  ...family("all", "work", "The title is in every frame.", ["title"]),
  ...family("all", "work", "The production's own lifecycle: it names no stage and every frame may show it.", ["commission", "resume", "archiveActs"]),
  ...family("all", "work", "The controller head is part of every stage's binding (stage-calls.ts), so any person's stage view can change when it moves.", ["controller"]),
  ...family("all", "work", "The review flow's versions and decisions decide which working documents each member may see (scope.ts), so any person's frame can change.",
    ["review", "reviewVersions", "reviewVersionStates", "reviewDecisions"]),
  ...family("none", "work", "An actor-bound passkey challenge, the marker that consumes it, and the price fence written with it (price-fence.ts): a person's private preparation, which changes nothing anyone sees. The decision it leads to is written to reviewDecisions, reviewVersionStates and review, which tell everyone.", ["reviewChallenges", "priceFences"]),
  ...family("owner", "work", "The owner's confirmed price for what a member's decision starts (decision-price.ts): the owner's page says whether it is confirmed, and a member's page shows no price or amount.", ["decisionPrices"]),
  ...family("owner", "work", "The animatic price wake contains owner-confirmed allocations and is visible only on the owner's pages.", ["animaticPrices"]),
  ...family("owner", "work", "The shot-list acceptance holds the owner's confirmed quote and pending work, which member views do not expose.", ["shotAcceptances"]),
  ...family("none", "work", "The feed's own record of what changed.", ["live"]),
  ...family("none", "work", "An index of open agent work, written in the same transaction as the work records it lists, which name their stages.", ["agentWorkIndex"]),
  ...family("none", "work", "History entries and their event indexes are created with the controller head, whose write tells every stage.", ["history", "historyEventIds"]),
  ...family("none", "work", "The act journal and the scheduling records no page reads; `studioWork/resumeHold`, which a page shows as paused, is everyone's.", ["studioWork"]),
  ...family("none", "work", "A recovery marker retains a stale result digest; the completed action updates the production.", ["stalePictureResults"]),
  ...family("none", "work", "A call-to-acceptance index is written with the stage call and owner acceptance, which notify their audiences.", ["shotAcceptanceCalls"]),
  ...family("none", "work", "The shot acceptance read fence is written with the owner's acceptance record, which already notifies the owner.", ["shotAcceptanceState"]),
  ...family("none", "work", "A shot-call executor fence is written in the same commit as its stage call, which already notifies its audience.", ["callExecutors"]),
  ...family("owner", "team", "Invitations are the owner's to send and to read; a member's page shows none.", ["invitations", "invitationIndex"]),
  ...family("owner", "work", "Final checks can report a production refusal whose details are intended for the owner.", ["editorialStatus"]),
  ...family("owner", "work", "Delivery work reports mastering and package progress and failures to the owner.", ["deliveryWork"]),
  ...family("owner", "work", "Delivery destinations, links and exports are owner-scoped records.", ["delivery", "deliveryLinks", "destinations"]),
  ...family("owner", "work", MEMBERLESS, [
    "accounting", "assetFees", "assetMakes", "libraryFiles", "changeRequests", "changeAnswers", "changeSends", "proposals",
    "sharedProposals", "sharedProposalDecisions", "sharedProposalIndex", "sharedRecompiles", "assetNotes", "assetNoteAnswers",
    "assetNoteIndex", "assetNoteWithdrawals", "studioSharedFreeze", "studioProviderAssets", "studioProviderAssetVersions", "libraryRights", "sharedRequests",
  ]),
  ...family("owner", "work", OPERATING, [
    "calls", "callHeads", "challenges", "runs", "runHeads", "techniqueRuns", "editorialRenders", "editorialRenderIndex", "mediaFacts", "animaticWork",
    "reviewMedia", "reviewMediaLaunchPermits", "reviewMediaWork", "escalationApplied", "escalationClaim", "releaseRefresh", "releaseRefreshAttempts", "sourceLedger", "callBudgets", "loopAnswers",
  ]),
]);

const UNLISTED: StudioLiveFamily = { scope: "owner", kind: "work", reason: "A family that is not listed is the owner's alone." };

function stageNamedBy(value: unknown): StageId | null {
  if (typeof value !== "object" || value === null) return null;
  const stageId = (value as { readonly stageId?: unknown }).stageId;
  return typeof stageId === "string" && isStage(stageId) ? stageId : null;
}

/**
 * What a write to `path` (with the record `value` it writes, when there is one) changes for the pages open on its production, or
 * null when it changes nothing any page shows: a path outside a production, the feed's own, and the production's internal
 * bookkeeping. A record that is not understood tells the owner alone (see `StudioLiveScope`).
 */
export function studioLiveTouchOf(path: string, value?: unknown): StudioLiveTouch | null {
  const match = PRODUCTION_PATH.exec(path);
  if (match === null) return null;
  const accountId = decodeKey(match[1]!);
  const productionId = decodeKey(match[2]!);
  if (accountId === null || productionId === null) return null;
  const production = { accountId, productionId };
  const [head = "", second = ""] = (match[3] ?? "").split("/");
  const registry = loadStudioStageRegistry();
  const touch = (stages: StudioLiveTouch["stages"], kind: StudioLiveKind): StudioLiveTouch => ({ production, stages, kind });
  if (head === "studioWork" && second === "resumeHold") return touch("all", "work");
  const listed = Object.hasOwn(STUDIO_LIVE_FAMILIES, head) ? STUDIO_LIVE_FAMILIES[head]! : UNLISTED;
  switch (listed.scope) {
    case "none": return null;
    case "all": return touch("all", listed.kind);
    case "owner": return touch("owner", listed.kind);
    case "stage": return touch(isStage(second) ? [second] : "owner", listed.kind);
    case "value": {
      const stage = stageNamedBy(value);
      return touch(stage === null ? "owner" : [stage], listed.kind);
    }
    case "artifact": {
      const stages = head === "artifacts"
        ? (() => {
          const artifactId = decodeKey(second);
          return artifactId === null ? [] : registry.inPhaseOrder
            .filter((stage) => stage.artifacts.primary === artifactId || stage.artifacts.patterns.some((pattern) => patternMatches(pattern, artifactId)))
            .map((stage) => stage.id);
        })()
        : registry.inPhaseOrder.filter((stage) => stage.artifacts.patterns.some((pattern) => pattern.split("/")[0] === second)).map((stage) => stage.id);
      return touch(stages.length === 0 ? "owner" : stages, "artifact");
    }
  }
}

function emptyHead(): StudioLiveHead {
  return { schemaVersion: 1, format: "studio-live-head-v1", seq: 0, evicted: { all: 0, owner: 0, stages: {} }, events: [] };
}

/** The ring, or an empty one for a production nothing has written to. A ring that is not valid is an error, never an empty one. */
export async function readStudioLiveHead(reader: Reader, address: StudioAddress): Promise<StudioLiveHead> {
  const value = await reader.get<unknown>(studioLiveHeadPath(address));
  if (value === null) return emptyHead();
  const result = validateStudioLiveHead(value);
  if (!result.valid) throw new Error("the live head is invalid");
  return result.value;
}

function timestampOf(ms: number): string {
  return new Date(ms).toISOString();
}

export interface StudioLiveClock {
  readonly clock: () => number;
}

/** One kind of change, or several, to the same stages. An empty list of stages means every stage. */
export interface StudioLiveChange {
  readonly stages: "all" | "owner" | readonly StageId[];
  readonly kinds: readonly StudioLiveKind[];
}

function evictedAfter(positions: StudioLivePositions, dropped: readonly StudioLiveEvent[]): StudioLivePositions {
  let all = positions.all;
  let owner = positions.owner;
  const stages: Partial<Record<StageId, number>> = { ...positions.stages };
  for (const event of dropped) {
    if (event.stages === "all") all = Math.max(all, event.seq);
    else if (event.stages === "owner") owner = Math.max(owner, event.seq);
    else for (const stage of event.stages) stages[stage] = Math.max(stages[stage] ?? 0, event.seq);
  }
  return { all, owner, stages };
}

/**
 * The entries still held once the newest are in: an entry stays while it is among the newest `STUDIO_LIVE_RING` of any place it
 * names. Every person's newest `STUDIO_LIVE_RING` entries are therefore held, whatever else is written, and an entry that leaves
 * is one that `STUDIO_LIVE_RING` newer entries of each of its places followed.
 */
function retention(events: readonly StudioLiveEvent[]): { readonly held: readonly StudioLiveEvent[]; readonly dropped: readonly StudioLiveEvent[] } {
  const newer = new Map<string, number>();
  const held = new Set<StudioLiveEvent>();
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!;
    let inside = false;
    for (const place of studioLiveRingsOf(event)) {
      const count = (newer.get(place) ?? 0) + 1;
      newer.set(place, count);
      if (count <= STUDIO_LIVE_RING) inside = true;
    }
    if (inside) held.add(event);
  }
  return { held: events.filter((event) => held.has(event)), dropped: events.filter((event) => !held.has(event)) };
}

/**
 * Appends one entry for each change, in one transaction, to the ring. Kinds that changed different stages are different
 * entries: an entry is shown to a person with only the stages they may see, so it may carry only kinds that all of those
 * stages changed. A lane whose records live outside the production's path calls this after its write.
 */
export async function bumpStudioLive(db: StateDatabase, address: StudioAddress,
  input: StudioLiveChange | readonly StudioLiveChange[], options: StudioLiveClock): Promise<void> {
  const changes: readonly StudioLiveChange[] = Array.isArray(input) ? input : [input as StudioLiveChange];
  const order = loadStudioStageRegistry().inPhaseOrder.map((stage) => stage.id);
  const entries = changes.map((change) => {
    const kinds = STUDIO_LIVE_KINDS.filter((kind) => change.kinds.includes(kind));
    if (kinds.length === 0) throw new Error("a live change names at least one kind");
    const wanted = change.stages;
    const stages = wanted === "owner" ? "owner" as const
      : wanted === "all" || wanted.length === 0 ? "all" as const
        : order.filter((id) => wanted.includes(id));
    return { stages, kinds };
  });
  if (entries.length === 0) return;
  const path = studioLiveHeadPath(address);
  await db.transaction(async (tx) => {
    const head = await readStudioLiveHead(tx, address);
    const at = timestampOf(options.clock());
    let seq = head.seq;
    const added = entries.map((entry): StudioLiveEvent => ({ seq: ++seq, at, stages: entry.stages, kinds: entry.kinds }));
    const { held, dropped } = retention([...head.events, ...added]);
    const next: StudioLiveHead = { schemaVersion: 1, format: "studio-live-head-v1", seq, evicted: evictedAfter(head.evicted, dropped), events: [...held] };
    tx.set(path, next);
  });
}

/** The stages a person may see, or every stage. */
export type StudioLiveVisible = "all" | ReadonlySet<StageId>;

function concerns(event: StudioLiveEvent, visible: StudioLiveVisible): boolean {
  if (visible === "all" || event.stages === "all") return true;
  return event.stages !== "owner" && event.stages.some((stage) => visible.has(stage));
}

/** An entry as a person is told it: the stages they may see of it, or every stage when it names them all. */
export type StudioLiveSeen = Omit<StudioLiveWireEvent, "seq"> & { readonly seq: number };

/**
 * An entry as a person who may see `visible` is told it: its stages cut to theirs, or null when none of them is. An entry for the
 * owner alone is told, as one that names every stage, to people who may see every stage, and to nobody else.
 */
export function cutStudioLiveEvent(event: StudioLiveEvent, visible: StudioLiveVisible): StudioLiveSeen | null {
  if (event.stages === "owner") return visible === "all" ? { ...event, stages: "all" } : null;
  if (visible === "all" || event.stages === "all") return { ...event, stages: event.stages };
  const stages = event.stages.filter((stage) => visible.has(stage));
  return stages.length === 0 ? null : { ...event, stages };
}

function positionOf(positions: StudioLivePositions, visible: StudioLiveVisible): number {
  let position = positions.all;
  if (visible === "all") {
    position = Math.max(position, positions.owner);
    for (const value of Object.values(positions.stages)) position = Math.max(position, value);
  } else {
    for (const stage of visible) position = Math.max(position, positions.stages[stage] ?? 0);
  }
  return position;
}

/** The position of the newest entry that concerns a person: the one their cursor stands at once they are told everything. */
export function studioLiveLastVisible(head: StudioLiveHead, visible: StudioLiveVisible): number {
  if (visible === "all") return head.seq;
  let last = positionOf(head.evicted, visible);
  for (const event of head.events) if (concerns(event, visible)) last = Math.max(last, event.seq);
  return last;
}

export interface StudioLiveRead {
  /** The entries that concern the person after their cursor, cut to their stages, oldest first. */
  readonly events: readonly StudioLiveSeen[];
  /** Where the person stands after them: the later of their cursor and the newest entry that concerns them. A write they may not see never moves it. */
  readonly position: number;
  /** They missed more than a ring's worth of entries that concern them, or one was lost before they were told it, or their cursor is not one the log could have given: read the production afresh. */
  readonly reset: boolean;
}

/**
 * What a person who may see `visible` is told, after `after`. A null cursor is a page that has been told nothing: it stands at the
 * newest entry that concerns it and is sent none. Otherwise the answer is a function of the entries that concern the person
 * alone: they are sent those after their cursor, or told to read afresh when those are more than `STUDIO_LIVE_RING`, however many
 * entries that do not concern them the log holds or has dropped.
 */
export function studioLiveRead(head: StudioLiveHead, after: number | null, visible: StudioLiveVisible): StudioLiveRead {
  const last = studioLiveLastVisible(head, visible);
  if (after === null) return { events: [], position: last, reset: false };
  if (after > head.seq) return { events: [], position: last, reset: true };
  if (after >= last) return { events: [], position: after, reset: false };
  const missed = head.events.filter((event) => event.seq > after && concerns(event, visible));
  if (positionOf(head.evicted, visible) > after || missed.length > STUDIO_LIVE_RING) return { events: [], position: last, reset: true };
  return { events: missed.flatMap((event) => cutStudioLiveEvent(event, visible) ?? []), position: last, reset: false };
}

export async function readStudioLiveChanges(reader: Reader, address: StudioAddress, after: number | null, visible: StudioLiveVisible): Promise<StudioLiveRead> {
  return studioLiveRead(await readStudioLiveHead(reader, address), after, visible);
}

function presenceOf(value: unknown, address: StudioAddress): StudioPresence {
  const result = validateStudioPresence(value);
  return result.valid ? result.value : { schemaVersion: 1, format: "studio-presence-v1", productionId: address.productionId, viewers: [] };
}

/**
 * Says that `accountId` is on `stageId` (or on the production's front page, null) for the next 75 seconds. Entries that
 * ran out are dropped, and when more than 20 people are on it the ones whose time runs out first are dropped.
 */
export async function writeStudioPresence(db: StateDatabase, address: StudioAddress,
  input: { readonly accountId: string; readonly stageId: StageId | null }, options: StudioLiveClock): Promise<void> {
  const path = studioPresencePath(address);
  await db.transaction(async (tx) => {
    const now = options.clock();
    const present = presenceOf(await tx.get<unknown>(path), address);
    const kept = present.viewers.filter((viewer) => viewer.accountId !== input.accountId && Date.parse(viewer.until) > now);
    const viewers = [...kept, { accountId: input.accountId, stageId: input.stageId, until: timestampOf(now + STUDIO_PRESENCE_MS) }]
      .sort((a, b) => Date.parse(a.until) - Date.parse(b.until))
      .slice(-STUDIO_PRESENCE_LIMIT);
    tx.set(path, { schemaVersion: 1, format: "studio-presence-v1", productionId: address.productionId, viewers } satisfies StudioPresence);
  });
}

/** The people on the production's stages at `now`. A record that is not valid names nobody: presence is never worth a failed page. */
export async function readStudioPresence(reader: Reader, address: StudioAddress, now: number): Promise<readonly { readonly accountId: string; readonly stageId: StageId | null }[]> {
  const present = presenceOf(await reader.get<unknown>(studioPresencePath(address)), address);
  return present.viewers.filter((viewer) => Date.parse(viewer.until) > now).map((viewer) => ({ accountId: viewer.accountId, stageId: viewer.stageId }));
}

interface Touched {
  readonly address: StudioAddress;
  readonly kinds: Map<StudioLiveKind, { all: boolean; owner: boolean; readonly stages: Set<StageId> }>;
}

function noteTouch(touched: Map<string, Touched>, path: string, value?: unknown): void {
  const touch = studioLiveTouchOf(path, value);
  if (touch === null) return;
  const key = JSON.stringify([touch.production.accountId, touch.production.productionId]);
  let entry = touched.get(key);
  if (entry === undefined) {
    entry = { address: touch.production, kinds: new Map() };
    touched.set(key, entry);
  }
  let kind = entry.kinds.get(touch.kind);
  if (kind === undefined) {
    kind = { all: false, owner: false, stages: new Set() };
    entry.kinds.set(touch.kind, kind);
  }
  if (touch.stages === "all") kind.all = true;
  else if (touch.stages === "owner") kind.owner = true;
  else for (const stage of touch.stages) kind.stages.add(stage);
  // The record remains owner-only. Its stage alone invalidates the member's amount-free confirmation note.
  // Parse the path rather than the value so replacement and deletion invalidate the same stage.
  const relative = PRODUCTION_PATH.exec(path)?.[3];
  const price = relative === undefined ? null : /^decisionPrices\/(.+)-(?:accept|send_back|choose)$/.exec(relative);
  if (price !== null && isStage(price[1]!)) kind.stages.add(price[1]!);
}

function recording(tx: StateTransaction, touched: Map<string, Touched>): StateTransaction {
  return {
    get: <T>(path: string) => tx.get<T>(path),
    ...(tx.queryOutstandingActions === undefined ? {} : {
      queryOutstandingActions: (accountKey: string, productionId: string) => tx.queryOutstandingActions!(accountKey, productionId),
    }),
    create: <T>(path: string, value: T): void => { tx.create(path, value); noteTouch(touched, path, value); },
    set: <T>(path: string, value: T): void => { tx.set(path, value); noteTouch(touched, path, value); },
    delete: (path: string): void => { tx.delete(path); noteTouch(touched, path); },
  };
}

/** What one transaction changed in one production: each kind with its own stages, kinds that changed the same stages together. */
function changesOf(entry: Touched): readonly StudioLiveChange[] {
  const order = loadStudioStageRegistry().inPhaseOrder.map((stage) => stage.id);
  const groups = new Map<string, { readonly stages: "all" | "owner" | readonly StageId[]; readonly kinds: StudioLiveKind[] }>();
  const add = (stages: "all" | "owner" | readonly StageId[], kind: StudioLiveKind): void => {
    const key = typeof stages === "string" ? stages : stages.join(",");
    const group = groups.get(key) ?? { stages, kinds: [] };
    group.kinds.push(kind);
    groups.set(key, group);
  };
  for (const kind of STUDIO_LIVE_KINDS) {
    const touched = entry.kinds.get(kind);
    if (touched === undefined) continue;
    // Every stage includes the owner's, and the stages a kind changed are told to the people who may see them.
    if (touched.all) {
      add("all", kind);
      continue;
    }
    if (touched.stages.size > 0) add(order.filter((id) => touched.stages.has(id)), kind);
    if (touched.owner) add("owner", kind);
  }
  return [...groups.values()];
}

const BUMP_ATTEMPTS = 3;

async function bumpOrGiveUp(db: StateDatabase, entry: Touched, options: StudioLiveClock): Promise<void> {
  const changes = changesOf(entry);
  for (let attempt = 1; attempt <= BUMP_ATTEMPTS; attempt++) {
    try {
      await bumpStudioLive(db, entry.address, changes, options);
      return;
    } catch {
      if (attempt === BUMP_ATTEMPTS) {
        const path = hostedProductionPath(entry.address.accountId, entry.address.productionId);
        console.log(JSON.stringify({ event: "live_bump_failed", production: createHash("sha256").update(path).digest("hex").slice(0, 12) }));
      }
    }
  }
}

/**
 * Puts the feed around `db`. `get` and `listActions` pass through. A transaction that commits schedules entries for each
 * production it wrote to, naming the stages and kinds of the attempt that committed, and does not wait for them:
 * a page learning of a change late costs less than a write that waited. The entries go to the database underneath, so
 * they never record themselves. A database that already has the feed is returned as it is, so a store is wrapped once however
 * many layers are given it. The body a caller passes keeps its name when it reaches the store: a store, or a test that holds
 * one, tells transactions apart by it.
 */
export function withStudioLiveFeed(db: StateDatabase, options: StudioLiveClock): StudioLiveDatabase {
  if (STUDIO_LIVE_WRAPPED.has(db)) return db as StudioLiveDatabase;
  const pending = new Set<Promise<void>>();
  const wrapped: StudioLiveDatabase = {
    inner: db,
    get: <T>(path: string) => db.get<T>(path),
    listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
    transaction: async <T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> => {
      let touched = new Map<string, Touched>();
      const attempt = async (tx: StateTransaction): Promise<T> => {
        // The store may run the body again; only the attempt that commits is kept.
        touched = new Map();
        return body(inheritStrictAdmission(tx, recording(tx, touched)));
      };
      Object.defineProperty(attempt, "name", { value: body.name, configurable: true });
      const result = await db.transaction(attempt);
      for (const entry of touched.values()) {
        const run: Promise<void> = bumpOrGiveUp(db, entry, options).finally(() => { pending.delete(run); });
        pending.add(run);
      }
      return result;
    },
    flushLive: async () => {
      while (pending.size > 0) await Promise.all([...pending]);
    },
  };
  STUDIO_LIVE_WRAPPED.add(wrapped);
  return inheritStrictAdmission(db, wrapped);
}
