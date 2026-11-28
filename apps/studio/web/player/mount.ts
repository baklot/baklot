/**
 * The player on the stage page (L-F 6.1, 6.6, 7.4). A stage whose view carries a player source shows in What was made
 * either the player or, while the review copy is made, the server's line. Waiting, the page asks for the copy again at
 * least once a minute (a copy left queued is started again only when it is asked for) and polls the records it knows;
 * a finished or failed copy makes it read the stage again, and after 20 minutes it stops and says so. A request refused
 * because the production has no room for another copy, while waiting or from Try again, says so and is asked again on
 * the same schedule; once one is accepted, the page reads the stage again. The wait outlives the stage drawn again (read
 * again by the wait, after a note, or opened again soon after): it keeps its schedule, its 20 minutes and, for a copy not
 * being made, a request still owed for room, so the stage drawn again neither asks at once nor drops it. Ready, it reads
 * each version's timeline from the media route and mounts the player with the media table the server sent: a file is
 * loaded only from this production's media route, never from an address a timeline names. The player's pins go to the
 * stage's note route; a refused pin opens the note form again with what was typed, and a pin made while the stage
 * changed reads the stage again first and then opens the form with it.
 */

import { api, ApiError, type StudioMediaRef, type StudioPlayerSource, type StudioStageNote, type StudioStageView } from "../api.ts";
import { h, replaceChildren } from "../dom.ts";
import { stageRefusal } from "../refusals.ts";
import type { StageScreenActions } from "../screens/stage.ts";
import { readTimeline, type PlayerTimelineModel } from "./otio.ts";
import { createPlayer, type Player, type PlayerAnchor, type PlayerPinDetail, type PlayerTimeline, type PlayerWholeProgramme } from "./player.ts";
import { PICTURE_DID_NOT_LOAD, PLAY, timecode } from "./words.ts";

/** The made region's own words (6.6). The preparing and failed lines are the server's `line`. */
export const TAKING_LONGER = "This is taking longer than expected. Reload to check again.";
/** Why the copy has not started while the production has as many review copies being made as it may. */
export const WAITING_FOR_ROOM = "The review copy limit has been reached. The studio will try again.";
/** Notes on a stage with a player, when there are none (7.4). */
export const NO_NOTES_FROM_PLAYER = "No notes yet. Add one from the player.";
export const TRY_AGAIN = "Try again";

/** A pinned note's actions on a stage with a player (7.4, the mock's). */
export const PLAY_BEFORE = "Play before";
export const PLAY_AFTER = "Play after";
export function goTo(tc: string): string {
  return `Go to ${tc}`;
}
export function playAt(anchorWords: string): string {
  return `Play ${anchorWords}`;
}
export function playBeforeAt(version: number, anchorWords: string): string {
  return `Play before: version ${version} at ${anchorWords}`;
}
export function playAfterAt(version: number, anchorWords: string): string {
  return `Play after: version ${version} at ${anchorWords}`;
}

/** The engine starts a copy left queued again only when it is asked for more than a minute after it was queued. */
const ASK_EVERY_MS = 50_000;
const POLL_EVERY_MS = 3_000;
/** How long the page waits for a copy before it stops and says so (6.6). */
const WAIT_LIMIT_MS = 20 * 60_000;
/** The studio's refusal while the production has as many review copies being made as it may. It passes, so the page asks again. */
const NO_ROOM = "review_work_full";
/** A file the studio serves: this production's media route, one stage, one digest. */
const MEDIA_PATH = /^\/api\/studio\/productions\/[^/]+\/stages\/[a-z][a-z0-9-]*\/media\/[a-f0-9]{64}$/;

/** What the page knows of the player on a stage it drew, for the notes and the call region beside it. */
export interface StagePlayer {
  /** True while this stage's notes are pinned from the player: its copy is ready and the player is mounted or mounting. */
  readonly pinsFromPlayer: boolean;
  /** Opens the player's note form once the player is mounted. False when the stage has no player to open it in. */
  openNote(): Promise<boolean>;
  /** The actions of a note pinned to the timeline (Go to, Play, Play before, Play after), filled in when the player is mounted. Null for any other note. */
  noteActions(note: StudioStageNote): HTMLElement | null;
}

/** What a pin leaves for the next mount of the same stage: where the playhead was and, after a stage changed, what was typed. */
interface Kept {
  readonly frame: number;
  readonly draft: { readonly body: string; readonly anchor: PlayerAnchor | null } | null;
  /** When it was left: words nobody has put back for this long are not waited for. */
  readonly at: number;
}

/** How long a page waits for the player drawn after a refused pin to put the kept words back before a live redraw may draw over it. */
const KEPT_WAIT_MS = 30_000;

const mounts = new WeakMap<StudioStageView, StagePlayer>();
const kept = new Map<string, Kept>();

/**
 * Whether words a refused pin kept are still waiting for the player of the reread to put them back. Until it has, the page has no text field
 * to show they exist, so a live redraw that took the page for empty would draw a player without them over the one about to receive them.
 */
export function keptWordsWaiting(productionId: string, stageId: string, now = Date.now()): boolean {
  const waiting = kept.get(`${productionId}\n${stageId}`);
  return waiting !== undefined && waiting.draft !== null && now - waiting.at < KEPT_WAIT_MS;
}

/** The player the made region of this stage view drew, or null when it drew none. */
export function stagePlayerOf(view: StudioStageView): StagePlayer | null {
  return mounts.get(view) ?? null;
}


/**
 * The whole programme of a version from its media table: the one file that is not a window at a join. A table naming two
 * programme files (as cut and graded) leaves it unnamed, because nothing in it says which is which.
 */
function programmeOf(model: PlayerTimelineModel, media: Readonly<Record<string, StudioMediaRef>>): PlayerWholeProgramme | null {
  const windows = new Set(model.windows.map((join) => join.targetUrl));
  const files = Object.entries(media).filter(([url, ref]) => !windows.has(url) && (ref.kind === "video" || ref.kind === "audio"));
  const only = files.length === 1 ? files[0] : undefined;
  return only === undefined ? null : { url: only[0], audioOnly: only[1].kind === "audio" };
}

/**
 * Reads each version's timeline from the media route, newest last, with its media table mapped to the addresses the
 * server sent. A version whose timeline cannot be read is left out; the current one must be read.
 */
async function readTimelines(view: StudioStageView, source: StudioPlayerSource): Promise<PlayerTimeline[]> {
  const onRoute = (url: string): boolean => url.startsWith(`/api/studio/productions/${encodeURIComponent(view.productionId)}/stages/`) && MEDIA_PATH.test(url);
  const read = await Promise.all(source.timelines.map(async (timeline): Promise<PlayerTimeline | null> => {
    try {
      if (!onRoute(timeline.otio.url)) return null;
      const response = await fetch(timeline.otio.url, { credentials: "same-origin", cache: "no-store" });
      if (!response.ok) return null;
      const model = readTimeline(await response.json());
      const media: Record<string, string> = {};
      for (const [targetUrl, ref] of Object.entries(timeline.media)) {
        if ((ref.kind === "video" || ref.kind === "audio") && onRoute(ref.url)) media[targetUrl] = ref.url;
      }
      return { version: timeline.version, label: timeline.label, model, media, programme: programmeOf(model, timeline.media) };
    } catch {
      return null;
    }
  }));
  const timelines = read.filter((timeline): timeline is PlayerTimeline => timeline !== null).sort((a, b) => a.version - b.version);
  if (!timelines.some((timeline) => timeline.version === source.current)) throw new Error("The current version's timeline could not be read.");
  return timelines;
}

/** Asks for the review copy of the source's stage, with that stage's view digest: the page's own, or the source stage's read now. */
async function askForCopy(view: StudioStageView, source: StudioPlayerSource): Promise<readonly string[]> {
  const digest = source.stageId === view.stage.id ? view.viewDigest : (await api.stage(view.productionId, source.stageId)).viewDigest;
  return (await api.requestReviewMedia(view.productionId, source.stageId, { viewDigest: digest })).ids;
}

/**
 * The page's wait for one review copy: the current version of the source stage, in one production. It outlives the made
 * region that drew it, so the stage drawn again goes on from where it was: the 20 minutes count from `since`, the next
 * request goes the usual interval after `askedAt`, and `full` says the last request for a copy not being made (failed, or
 * never asked for) was refused for room, so the line still says so and the request is still owed. A wait no made region
 * has held for the request interval is over.
 */
interface CopyWait {
  readonly since: number;
  askedAt: number;
  full: boolean;
  /** The made regions waiting on it now, and when the last of them stopped. */
  holders: number;
  releasedAt: number;
}

/** This page's waits, one for each copy, by production, source stage and current version. */
const waits = new Map<string, CopyWait>();

/** The wait still held for this copy, or null. Each wait no made region has held for the request interval is dropped. */
function heldWait(copy: string, now: number): CopyWait | null {
  for (const [key, wait] of waits) if (wait.holders <= 0 && now - wait.releasedAt > ASK_EVERY_MS) waits.delete(key);
  return waits.get(copy) ?? null;
}

/** A wait for this copy that begins now, its last request at `askedAt` (negative infinity: none yet). */
function beginWait(copy: string, now: number, askedAt: number): CopyWait {
  const wait: CopyWait = { since: now, askedAt, full: false, holders: 0, releasedAt: now };
  waits.set(copy, wait);
  return wait;
}

/**
 * The made region while the copy is made: the server's line, the request repeated while it waits, and the records polled.
 * A record that finished or failed reads the stage again. The page stops 20 minutes after the wait began, or once the
 * region is no longer shown; an answer that comes after that reads nothing again. A request refused for room shows why and
 * is asked again on the same schedule until the studio answers otherwise, which reads the stage again.
 */
function waitForCopy(host: HTMLElement, view: StudioStageView, source: StudioPlayerSource, actions: StageScreenActions, copy: string, wait: CopyWait): void {
  // A copy being made is owed no request, so a refusal for room (its comparison's) does not outlast this region.
  const owed = source.state !== "preparing";
  if (!owed) wait.full = false;
  let shown = wait.full;
  const line = h("p", { role: "status" }, shown ? WAITING_FOR_ROOM : source.line);
  host.append(h("div", { class: "made-wait glass-pane" }, line));
  // A copy the stage shows as made has nothing new to say: polling it would only read the stage again.
  const made = new Set(source.timelines.map((timeline) => timeline.otio.artifactId));
  const records = new Set(source.records);
  let asking = true;
  let stopped = false;
  let next: number | null = null;
  wait.holders++;
  const live = (): boolean => !stopped && host.isConnected;
  const stop = (): void => {
    if (next !== null) window.clearTimeout(next);
    window.clearTimeout(limit);
    if (stopped) return;
    stopped = true;
    wait.holders--;
    wait.releasedAt = Date.now();
  };
  const reload = (): Promise<void> => {
    stop();
    return actions.reload();
  };
  const limit = window.setTimeout(() => {
    stop();
    if (waits.get(copy) === wait) waits.delete(copy);
    line.textContent = TAKING_LONGER;
  }, Math.max(0, wait.since + WAIT_LIMIT_MS - Date.now()));
  const tick = async (): Promise<void> => {
    next = null;
    if (!live()) return stop();
    if (owed && shown !== wait.full) {
      // A request sent before the stage was drawn again was answered since: no room is said here, and any other answer
      // reads the stage again, which says where the copy stands.
      if (shown) return reload();
      shown = true;
      line.textContent = WAITING_FOR_ROOM;
    }
    const now = Date.now();
    if (asking && now - wait.askedAt >= ASK_EVERY_MS) {
      const before = wait.askedAt;
      wait.askedAt = now;
      try {
        const ids = await askForCopy(view, source);
        wait.full = false;
        if (!live()) return stop();
        // Room opened after a refusal: the stage read again shows the copy this request started.
        if (shown) return reload();
        for (const id of ids) if (!made.has(id)) records.add(id);
      } catch (error) {
        const refusal = error instanceof ApiError ? error.code : null;
        if (refusal === "view_changed") {
          // Nothing was asked for: the stage read again asks at once, and still for room if it was waiting for it.
          if (wait.askedAt === now) wait.askedAt = before;
        } else if (refusal === NO_ROOM) {
          if (owed) wait.full = true;
        } else if (refusal !== null) wait.full = false;
        if (!live()) return stop();
        if (refusal === NO_ROOM) {
          shown = true;
          line.textContent = WAITING_FOR_ROOM;
        } else if (refusal !== null && (shown || (refusal === "view_changed" && source.stageId === view.stage.id))) {
          // The stage changed, or the line about room no longer holds: the stage read again says where the copy stands.
          return reload();
        } else if (refusal !== null) {
          // A request the studio refuses for another reason is not asked again; one that did not arrive is.
          asking = false;
        }
      }
    }
    for (const id of records) {
      const read = await api.reviewMedia(view.productionId, source.stageId, id).catch(() => null);
      if (!live()) return stop();
      if (read !== null && (read.state === "finished" || read.state === "failed")) return reload();
    }
    next = window.setTimeout(() => void tick(), POLL_EVERY_MS);
  };
  next = window.setTimeout(() => void tick(), 0);
}

/**
 * The made region when the copy could not be made: the server's line and `Try again`, which asks for it again and begins
 * a wait of its own. Refused for room, the page waits for room as above instead.
 */
function showFailed(host: HTMLElement, view: StudioStageView, source: StudioPlayerSource, actions: StageScreenActions, copy: string): void {
  const line = h("p", { role: "alert" }, source.line);
  const again = h("button", { type: "button", class: "quiet", "data-action": "review-again" }, TRY_AGAIN);
  const pane = h("div", { class: "made-error glass-pane" }, line, h("div", { class: "toolbar" }, again));
  again.addEventListener("click", async () => {
    again.disabled = true;
    // The stage drawn after this request asks again only the usual interval after it.
    const now = Date.now();
    const wait = beginWait(copy, now, now);
    try {
      await askForCopy(view, source);
    } catch (error) {
      const refusal = error instanceof ApiError ? error.code : null;
      if (refusal === NO_ROOM) wait.full = true;
      // Refused for a stage that changed, nothing was asked for.
      else if (refusal === "view_changed") wait.askedAt = Number.NEGATIVE_INFINITY;
      if (!host.isConnected) return;
      if (refusal === NO_ROOM) {
        pane.remove();
        return waitForCopy(host, view, source, actions, copy, wait);
      }
      // The stage read again says where the copy stands after any other refusal; only a request that did not arrive says so here.
      if (refusal === null) {
        line.textContent = stageRefusal(error);
        again.disabled = false;
        return;
      }
    }
    if (host.isConnected) await actions.reload();
  });
  host.append(pane);
}

/**
 * Go to, Play, and Play before and Play after on a note an agent answered with a new version (the mock's): each scrolls
 * the player into view and plays from a second before the note's moment to its end, or two seconds past a single frame.
 */
function actionsFor(player: Player, models: ReadonlyMap<number, PlayerTimelineModel>, current: number, note: StudioStageNote, anchor: PlayerAnchor): HTMLElement[] {
  const model = models.get(current);
  if (model === undefined) return [];
  const factor = model.rate / anchor.rate;
  const start = Math.round(anchor.start * factor);
  const length = Math.max(1, Math.round(anchor.duration * factor));
  const second = Math.round(model.rate);
  const end = length > 1 ? start + length : start + 2 * second;
  const action = (text: string, name: string, attributes: Readonly<Record<string, string>>, run: () => void): HTMLElement => {
    const button = h("button", { type: "button", "data-action": name, "data-note-id": note.id, ...attributes }, text);
    button.addEventListener("click", () => {
      player.element.scrollIntoView({ block: "start" });
      run();
    });
    return button;
  };
  const actions = [action(goTo(timecode(model.start + start, model.rate)), "note-go", { class: "quiet" }, () => {
    player.pause();
    player.seek(start);
  })];
  const answeredIn = note.answer?.version ?? null;
  if (answeredIn === null) {
    actions.push(action(PLAY, "note-play", { "aria-label": playAt(note.anchorWords) }, () => player.playRange(note.madeOn, start - second, end)));
    return actions;
  }
  // Only a version the player holds is offered: the player would otherwise play the one it shows under the other's name.
  if (models.has(answeredIn - 1)) actions.push(action(PLAY_BEFORE, "note-before", { "aria-label": playBeforeAt(answeredIn - 1, note.anchorWords) }, () => player.playRange(answeredIn - 1, start - second, end)));
  if (models.has(answeredIn)) actions.push(action(PLAY_AFTER, "note-after", { "aria-label": playAfterAt(answeredIn, note.anchorWords) }, () => player.playRange(answeredIn, start - second, end)));
  return actions;
}

/**
 * What was made on a stage whose view carries a player source: the element that carries `data-artifact`, holding the
 * player, the waiting line or the failure. The stage's notes and call region reach the player through `stagePlayerOf`.
 */
export function mountStagePlayer(view: StudioStageView, actions: StageScreenActions): HTMLElement {
  const host = h("div", { class: "made-player", "data-artifact": true });
  const source = view.made.kind === "player" ? view.made.player : null;
  if (source === null) {
    host.append(h("p", { class: "made-error glass-pane", role: "alert" }, PICTURE_DID_NOT_LOAD));
    return host;
  }
  const key = `${view.productionId}\n${view.stage.id}`;
  const models = new Map<number, PlayerTimelineModel>();
  let mounting = source.state === "ready";
  let mounted: Player | null = null;

  const pin = async (player: Player, detail: PlayerPinDetail): Promise<void> => {
    let draft: Kept["draft"] = null;
    try {
      await api.pinStageNote(view.productionId, view.stage.id, detail.anchor === null ? { viewDigest: view.viewDigest, body: detail.body } : { viewDigest: view.viewDigest, body: detail.body, anchor: detail.anchor });
    } catch (error) {
      if (!(error instanceof ApiError && error.code === "view_changed")) {
        player.openNote({ body: detail.body, anchor: detail.anchor, refusal: stageRefusal(error) });
        return;
      }
      // The stage changed: it is read again, and the player drawn for it opens the note form with what was typed.
      draft = { body: detail.body, anchor: detail.anchor };
    }
    kept.set(key, { frame: player.state().frame, draft, at: Date.now() });
    await actions.reload();
    player.destroy();
  };

  const mount = async (): Promise<Player | null> => {
    try {
      const timelines = await readTimelines(view, source);
      for (const timeline of timelines) models.set(timeline.version, timeline.model);
      const keep = kept.get(key) ?? null;
      kept.delete(key);
      const player = createPlayer(host, {
        id: view.stage.id, title: source.title, timelines, current: source.current, focus: source.focus, range: source.range,
        notes: source.pins, frame: keep?.frame ?? null, emphasize: source.emphasize, shotDetails: source.shotDetails,
      });
      host.addEventListener("player:pin", (event) => void pin(player, (event as CustomEvent<PlayerPinDetail>).detail));
      const draft = keep?.draft ?? null;
      if (draft !== null) player.openNote({ body: draft.body, anchor: draft.anchor, refusal: null });
      mounted = player;
      return player;
    } catch {
      replaceChildren(host, h("p", { class: "made-error glass-pane", role: "alert" }, PICTURE_DID_NOT_LOAD));
      return null;
    } finally {
      mounting = false;
    }
  };

  const ready: Promise<Player | null> = mounting ? mount() : Promise.resolve(null);
  const copy = `${view.productionId}\n${source.stageId}\n${source.current}`;
  const now = Date.now();
  const held = heldWait(copy, now);
  if (source.state === "ready") waits.delete(copy);
  // A failed copy offers Try again, unless a request for it still waits for room.
  else if (source.state === "failed" && held?.full !== true) showFailed(host, view, source, actions, copy);
  else waitForCopy(host, view, source, actions, copy, held ?? beginWait(copy, now, Number.NEGATIVE_INFINITY));

  mounts.set(view, {
    get pinsFromPlayer() {
      return mounting || mounted !== null;
    },
    async openNote() {
      const player = await ready;
      if (player === null) return false;
      player.openNote();
      return true;
    },
    noteActions(note) {
      const anchor = note.anchor?.kind === "timeline" ? note.anchor : null;
      if (anchor === null || !(mounting || mounted !== null)) return null;
      const slot = h("span", { class: "note-player-actions" });
      void ready.then((player) => {
        if (player !== null) replaceChildren(slot, actionsFor(player, models, source.current, note, anchor));
      });
      return slot;
    },
  });
  return host;
}
