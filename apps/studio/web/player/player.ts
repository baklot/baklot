/**
 * The player (L-F section 6; the approved mock's otio-player.js): one timeline at a time, its picture and its sound, for
 * looking at the work and saying what should change. Nothing in it moves, trims or changes a clip. The page gives it each
 * timeline already read (`readTimeline`) and the address each of its files is served at, a path on the studio's own
 * origin; the player loads those into its video elements and fetches nothing else. Its state follows the media element's
 * events, never its buttons (6.4). It writes geometry only through the CSSOM.
 */

import { studioAnchorLabel } from "../../../../packages/core/src/studio/review-anchor.ts";
import { h, replaceChildren } from "../dom.ts";
import { NOTE_REQUIRED } from "../refusals.ts";
import { programOf, type PlayerClip, type PlayerItem, type PlayerMarker, type PlayerProgram, type PlayerTimelineModel, type PlayerTrack, type PlayerWindow } from "./otio.ts";
import * as words from "./words.ts";

/** The eight foci of the mock (otio-player.js:23-32): which lanes a stage shows and what its player does. */
export type PlayerFocus = "picture" | "sound" | "screening" | "review" | "captions" | "takes" | "handoff" | "grade";
/** The root's `data-state` (6.4). */
export type PlayerPhase = "loading" | "ready" | "starting" | "playing" | "waiting" | "paused" | "error";
export type PlayerInspectorTab = "timeline" | "selection" | "markers" | "media";
export type PlayerLayout = "lanes" | "list";

/** A note anchor of kind `timeline` (L-F 7.1): a moment, a shot or a track, as frames at the timeline's rate. */
export interface PlayerAnchor {
  readonly kind: "timeline";
  readonly start: number;
  readonly duration: number;
  readonly rate: number;
  readonly track: string | null;
  readonly trackLabel: string | null;
  readonly item: string | null;
  readonly itemLabel: string | null;
}

/** What the player reads of a stage note; W1's `StudioStageNote` is one. A note not pinned to the timeline is not drawn. */
export interface PlayerNote {
  readonly id: string;
  readonly body: string;
  readonly state: "open" | "sent" | "answered" | "withdrawn";
  readonly madeOn: number | null;
  readonly anchor: { readonly kind: string } | null;
  readonly answer: { readonly version: number | null } | null;
}

/** One version's timeline, read, and the address of each file it names: its `target_url`, to a path on this origin. */
export interface PlayerTimeline {
  readonly version: number;
  readonly label: string;
  readonly model: PlayerTimelineModel;
  readonly media: Readonly<Record<string, string>>;
  /** The whole programme the page names from its media table, played only when no clip names a file; null when it names none. */
  readonly programme: PlayerWholeProgramme | null;
}

/**
 * The review copy of a version's whole programme, which the page names from the server's media table: its `target_url`
 * and whether it is sound only. It plays only when no clip of the timeline names a file (a review source with no items),
 * from the timeline's first frame to its last.
 */
export interface PlayerWholeProgramme {
  readonly url: string;
  readonly audioOnly: boolean;
}

export interface PlayerOptions {
  /** Names the player's elements: the root is `p-<id>`. */
  readonly id: string;
  readonly title: string;
  readonly timelines: readonly PlayerTimeline[];
  /** The version shown first; the bar offers the way back to it. */
  readonly current: number;
  readonly focus: PlayerFocus;
  /** The frames shown, end exclusive, or null for the whole timeline. */
  readonly range: readonly [number, number] | null;
  readonly notes: readonly PlayerNote[];
  /** Where the playhead starts, or null for the first frame shown. */
  readonly frame: number | null;
  /** On focus `sound`, the track ids drawn tall; empty draws every sound lane tall. */
  readonly emphasize: readonly string[];
  /** Shot review: the selected shot's description beside the timeline. */
  readonly shotDetails: boolean;
}

/** A note to show again in the note form, with the line that says why it was not pinned. */
export interface PlayerNoteDraft {
  readonly body: string;
  readonly anchor: PlayerAnchor | null;
  readonly refusal: string | null;
}

/** The detail of `player:play` and `player:pause`. */
export interface PlayerPlaybackDetail {
  readonly version: number;
  readonly frame: number;
}

/** The detail of `player:pin`. A null anchor is a note added without a pin. */
export interface PlayerPinDetail {
  readonly anchor: PlayerAnchor | null;
  readonly body: string;
}

export interface PlayerStateView {
  readonly id: string;
  readonly state: PlayerPhase;
  readonly focus: PlayerFocus;
  readonly version: number;
  readonly current: number;
  readonly frame: number;
  readonly timecode: string;
  readonly playing: boolean;
  readonly selection: PlayerAnchor | null;
  readonly inspector: PlayerInspectorTab | null;
  readonly range: { readonly start: number; readonly end: number };
  /** The `target_url` of the file the picture plays. */
  readonly media: string | null;
  readonly layout: PlayerLayout;
  /** The join being looped, by its index in the timeline's windows. */
  readonly looping: number | null;
  /** The version shown side by side with the loop. */
  readonly side: number | null;
}

/**
 * The mock's player (`play`, `pause`, `seek`, `select`, `showVersion`, `playRange`, `openInspector`, `openNote`,
 * `setNotes`, `state`, `destroy`) and the loop of a join. Events on the host, bubbling: `player:play` and `player:pause`
 * (PlayerPlaybackDetail), `player:select` (PlayerAnchor or null) and `player:pin` (PlayerPinDetail).
 */
export interface Player {
  readonly element: HTMLElement;
  play(): void;
  pause(): void;
  seek(frame: number): void;
  select(anchor: PlayerAnchor | null): void;
  showVersion(version: number): boolean;
  /** Plays frames `start` to `end` (exclusive) of a version, or of the version shown when it is null. */
  playRange(version: number | null, start: number, end: number): void;
  openInspector(tab: PlayerInspectorTab | false): void;
  /** Opens the note form; a draft fills it again with what was typed and why it was not pinned. */
  openNote(draft?: PlayerNoteDraft): void;
  setNotes(notes: readonly PlayerNote[]): void;
  loopJoin(index: number): void;
  stopLoop(): void;
  state(): PlayerStateView;
  destroy(): void;
}

interface FocusRules {
  readonly lanes: "all" | "picture";
  readonly sound: boolean;
  readonly folded: boolean;
  readonly noLines: boolean;
  readonly captions: boolean;
  readonly noPins: boolean;
  readonly playsTake: boolean;
  readonly grade: boolean;
  readonly inspector: PlayerInspectorTab | null;
}

const PLAIN: FocusRules = { lanes: "all", sound: false, folded: false, noLines: false, captions: false, noPins: false, playsTake: false, grade: false, inspector: null };

/** What each focus draws. The mock's `openFile` on `handoff` is the Handoff stage's own link (reconcile N23). */
const FOCI: Readonly<Record<PlayerFocus, FocusRules>> = {
  picture: PLAIN,
  sound: { ...PLAIN, sound: true },
  screening: { ...PLAIN, folded: true },
  review: { ...PLAIN, lanes: "picture", noLines: true },
  captions: { ...PLAIN, captions: true },
  takes: { ...PLAIN, lanes: "picture", noLines: true, noPins: true, playsTake: true },
  handoff: { ...PLAIN, inspector: "timeline" },
  grade: { ...PLAIN, grade: true },
};

const TABS: readonly (readonly [PlayerInspectorTab, string])[] = [["timeline", words.TIMELINE], ["selection", words.SELECTION], ["markers", words.MARKERS], ["media", words.MEDIA]];
/** At this width or less the timeline is drawn as lists, one row per clip. */
const NARROW = 760;
/** The width of a lane's head, where its track is named. */
const HEAD = 140;
/** How long a start or a wait stands before the player says it is still waiting (6.4). */
const STILL_WAITING_MS = 10_000;
const SVG_NS = "http://www.w3.org/2000/svg";

type Selection =
  | { readonly type: "point" }
  | { readonly type: "moment"; readonly anchor: number; readonly start: number; readonly end: number }
  | { readonly type: "clip"; readonly track: string; readonly item: string }
  | { readonly type: "track"; readonly track: string }
  | { readonly type: "join"; readonly index: number };

interface Span {
  readonly start: number;
  readonly end: number;
}

interface Box {
  readonly left: number;
  readonly width: number;
}

interface Pin {
  readonly note: PlayerNote;
  readonly anchor: PlayerAnchor;
}

interface Choice {
  readonly value: "moment" | "shot" | "track" | "none";
  readonly text: string;
  readonly detail: string;
  readonly selection: Selection | null;
}

type CaptionPart = readonly [className: string, text: string];

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/** A stage note's anchor when it is a timeline anchor the player can draw, else null. */
function timelineAnchor(anchor: { readonly kind: string } | null): PlayerAnchor | null {
  if (anchor === null || anchor.kind !== "timeline") return null;
  const start = "start" in anchor ? anchor.start : null;
  const duration = "duration" in anchor ? anchor.duration : null;
  const rate = "rate" in anchor ? anchor.rate : null;
  if (typeof start !== "number" || typeof duration !== "number" || typeof rate !== "number" || !(start >= 0) || !(duration >= 1) || !(rate > 0)) return null;
  const id = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
  return {
    kind: "timeline",
    start,
    duration,
    rate,
    track: id("track" in anchor ? anchor.track : null),
    trackLabel: id("trackLabel" in anchor ? anchor.trackLabel : null),
    item: id("item" in anchor ? anchor.item : null),
    itemLabel: id("itemLabel" in anchor ? anchor.itemLabel : null),
  };
}

/** A note's stamp, in the note card's words (W1 stage/notes.ts): the short word on a lane, the long one in a list. */
function noteStatus(note: PlayerNote): { readonly status: string; readonly word: string; readonly long: string } {
  switch (note.state) {
    case "open":
      return { status: "waiting_human", word: words.NOTE_OPEN, long: words.NOTE_OPEN };
    case "sent":
      return { status: "pending", word: words.NOTE_SENT, long: words.NOTE_SENT };
    case "withdrawn":
      return { status: "pending", word: words.NOTE_WITHDRAWN, long: words.NOTE_WITHDRAWN };
    case "answered": {
      const version = note.answer?.version ?? null;
      return version === null ? { status: "passed", word: words.NOTE_ANSWERED, long: words.NOTE_ANSWERED } : { status: "passed", word: words.NOTE_ADDRESSED, long: words.addressedIn(version) };
    }
  }
}

function svgNode<K extends keyof SVGElementTagNameMap>(tag: K, attributes: Readonly<Record<string, string>>): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

/** A join's mark: the cut, and the two shots meeting at it. */
function joinGlyph(): SVGSVGElement {
  const glyph = svgNode("svg", { width: "20", height: "20", viewBox: "0 0 20 20", "aria-hidden": "true", focusable: "false" });
  glyph.append(svgNode("path", { d: "M10 2v16M3 6l4 4-4 4M17 6l-4 4 4 4", fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "square" }));
  return glyph;
}

function isTextField(node: Element): boolean {
  if (node instanceof HTMLTextAreaElement || (node instanceof HTMLElement && node.isContentEditable)) return true;
  return node instanceof HTMLInputElement && !/^(?:range|radio|checkbox|button|submit|reset)$/i.test(node.type);
}

/** True for an address on the page's own origin over http or https. A data, blob or foreign address is never loaded. */
function onOrigin(address: string): boolean {
  try {
    const url = new URL(address, document.baseURI);
    return url.origin === window.location.origin && (url.protocol === "http:" || url.protocol === "https:");
  } catch {
    return false;
  }
}

/** Intervals placed on as few rows as possible so nothing in a row overlaps (otio-player.js:820-831). */
function stackRows<T extends Span>(list: readonly T[], toBox: (item: T) => Box): { readonly rows: number; readonly placed: readonly { readonly item: T; readonly row: number; readonly box: Box }[] } {
  const ends: number[] = [];
  const placed = [...list].sort((a, b) => a.start - b.start || b.end - a.end).map((item) => {
    const box = toBox(item);
    let row = 0;
    while ((ends[row] ?? -Infinity) > box.left + 0.5) row += 1;
    ends[row] = box.left + box.width;
    return { item, row, box };
  });
  return { rows: Math.max(1, ends.length), placed };
}

/** Mounts a player in `host`. The timelines are read already; the player loads only the files their media tables name. */
export function createPlayer(host: HTMLElement, options: PlayerOptions): Player {
  const entries = [...options.timelines].sort((a, b) => a.version - b.version);
  const newest = entries.at(-1);
  if (newest === undefined) throw new Error("The player needs at least one timeline.");
  const byVersion = new Map(entries.map((entry) => [entry.version, entry] as const));
  const pid = `p-${options.id}`;
  const title = options.title;
  const focus = options.focus;
  const mode = FOCI[focus];
  const current = byVersion.has(options.current) ? options.current : newest.version;
  const emphasize = options.emphasize.length > 0 ? new Set(options.emphasize) : null;
  const frameCallbacks = "requestVideoFrameCallback" in HTMLVideoElement.prototype;

  let notes = options.notes;
  let shown = current;
  let frame = 0;
  let phase: PlayerPhase = "loading";
  /** The source has loaded and shows the frame asked for. */
  let mediaReady = false;
  let played = false;
  /** What a press of Play asked for: play to `end` (exclusive), or loop a join without end. Null when nothing is asked. */
  let intent: { readonly end: number | null } | null = null;
  /** A play waiting for the media: the next `seeked`, `loadeddata` or `canplay` tries again. */
  let deferred = false;
  /** Counts the calls to play() and every stop, so the answer to an earlier call is ignored. */
  let attempt = 0;
  let retried = false;
  let announced = false;
  let pendingFrame: number | null = null;
  /** A line the caption keeps while the player rests, such as a play that did not start. */
  let notice: string | null = null;
  let still = false;
  let stillTimer: number | null = null;
  let gradeKey: string | null = null;
  let program: PlayerProgram | null = null;
  /** The whole programme playing because no clip names a file; null whenever `program` is set. */
  let whole: PlayerWholeProgramme | null = null;
  let looping: number | null = null;
  let side: { readonly version: number; readonly window: PlayerWindow } | null = null;
  let selection: Selection = { type: "point" };
  let formOpen = false;
  let opener: HTMLElement | null = null;
  let inspectorTab: PlayerInspectorTab | null = mode.inspector;
  let layout: PlayerLayout = "lanes";
  let scale = 1;
  let rvfc: number | null = null;
  let raf: number | null = null;
  let viaFrames = false;
  let lastCaption = "";
  let lastWidth = 0;
  let resizeFrame: number | null = null;
  /** The media time at a `playing` event: the state moves to playing once the media clock is seen past it (6.4). */
  let armedFrom: number | null = null;
  let armedFrame: number | null = null;
  let destroyed = false;
  const itemOf = new WeakMap<Element, PlayerItem>();
  const pinOf = new WeakMap<Element, Pin>();
  const markerOf = new WeakMap<Element, PlayerMarker>();
  const choiceOf = new WeakMap<Element, Selection | null>();
  /** What each pin choice resolved to when the form was built: the timeline version and the anchor (kind, in and out frames, track and item ids). */
  const resolvedOf = new WeakMap<Element, string>();

  function entryOf(version: number): PlayerTimeline {
    const entry = byVersion.get(version);
    if (entry === undefined) throw new Error(`The player has no version ${version}.`);
    return entry;
  }
  function model(): PlayerTimelineModel {
    return entryOf(shown).model;
  }
  function rangeOf(): Span {
    const m = model();
    if (options.range === null) return { start: 0, end: m.duration };
    const start = clamp(Math.floor(options.range[0]), 0, m.duration - 1);
    const end = clamp(Math.floor(options.range[1]), start + 1, m.duration);
    return Number.isFinite(start) && Number.isFinite(end) ? { start, end } : { start: 0, end: m.duration };
  }
  function tc(f: number): string {
    const m = model();
    return words.timecode(m.start + f, m.rate);
  }
  function span(a: number, b: number): string {
    return words.spanWords(tc(a), tc(Math.max(a, b - 1)));
  }

  // ---- The DOM ---------------------------------------------------------------------------------------------------------
  const section = h("section", { class: "player", id: pid, "data-focus": focus, "data-state": "loading", "data-layout": "lanes" });
  const versionsGroup = h("div", { class: "player-versions", role: "group", "aria-label": words.VERSION });
  const gradeGroup = h("div", { class: "player-grade", role: "group", "aria-label": words.PICTURE });
  const inspectorButton = h("button", { type: "button", class: "quiet", "data-player": "inspector", "aria-expanded": "false", "aria-controls": `${pid}-inspector` }, words.INSPECTOR);
  const comparingText = h("span");
  const backButton = h("button", { type: "button", "data-player": "back" });
  const comparing = h("p", { class: "player-comparing", hidden: true }, comparingText, backButton);
  const bar = h("div", { class: "player-bar glass-pane" }, h("h3", { id: `${pid}-title` }, title), versionsGroup, gradeGroup, inspectorButton, comparing);

  const video = h("video", { class: "frame", preload: "auto", playsinline: true });
  video.playsInline = true;
  const screenLabel = h("p", { class: "player-screen-label", hidden: true });
  const sideVideo = h("video", { class: "frame", preload: "auto", playsinline: true });
  sideVideo.playsInline = true;
  sideVideo.muted = true;
  sideVideo.loop = true;
  const sideLabel = h("p", { class: "player-screen-label" });
  const sideScreen = h("div", { class: "player-screen", hidden: true }, sideVideo, sideLabel);
  const caption = h("p", { class: "viewer-caption" });
  const viewer = h("div", { class: "viewer player-viewer" }, h("div", { class: "player-screens" }, h("div", { class: "player-screen" }, video, screenLabel), sideScreen), caption);

  const prevButton = h("button", { type: "button", "data-player": "prev" }, words.PREVIOUS, h("span", { class: "player-word" }, words.FRAME_WORD));
  const playButton = h("button", { type: "button", "data-player": "play" }, words.PLAY);
  const nextButton = h("button", { type: "button", "data-player": "next" }, words.NEXT, h("span", { class: "player-word" }, words.FRAME_WORD));
  const readout = h("output", { class: "player-tc", "aria-label": words.TIMECODE });
  const scrub = h("input", { id: `${pid}-scrub`, class: "player-scrub", type: "range", min: 0, max: 0, step: 1, value: 0 });
  const noteButton = h("button", { type: "button", "data-player": "note", "aria-controls": `${pid}-note-form`, "aria-expanded": "false" }, words.ADD_NOTE);
  const joinName = h("span", { class: "player-join-name" });
  const loopButton = h("button", { type: "button", "data-player": "loop" }, words.LOOP_THIS_JOIN);
  const sideButton = h("button", { type: "button", "data-player": "side", hidden: true });
  const joinWhy = h("span", { class: "player-join-why", id: `${pid}-join-why`, hidden: true });
  const joinRow = h("div", { class: "player-join", role: "group", "aria-label": words.JOIN, hidden: true }, joinName, loopButton, sideButton, joinWhy);
  const transport = h(
    "div",
    { class: "player-transport glass-pane", role: "group", "aria-label": words.PLAYBACK },
    prevButton, playButton, nextButton, readout, h("label", { for: `${pid}-scrub`, class: "visually-hidden" }, words.POSITION), scrub, noteButton, joinRow,
  );

  const content = h("div", { class: "player-content" });
  const scroller = h("div", { class: "player-scroll" }, content);
  const timeline = h("div", { class: "player-timeline", role: "group", "aria-label": words.timelineName(model().rate) }, scroller);
  const fold = mode.folded ? h("details", { class: "player-fold glass-pane" }, h("summary", null, words.TIMELINE), timeline) : null;
  if (fold === null) timeline.classList.add("glass-pane");
  else fold.addEventListener("toggle", () => {
    if (fold.open) drawTimeline();
  });

  const refusal = h("p", { class: "player-refusal", role: "alert" });
  const choiceList = h("div", { class: "player-choices" });
  const textarea = h("textarea", { id: `${pid}-note`, "data-note-field": true, rows: 3, "aria-describedby": `${pid}-note-hint` });
  const form = h(
    "form",
    { class: "player-note-form glass-pane", id: `${pid}-note-form`, hidden: true, "aria-labelledby": `${pid}-note-title`, novalidate: true },
    h("p", { class: "player-note-title", id: `${pid}-note-title` }, words.ADD_A_NOTE),
    h("fieldset", null, h("legend", null, words.PIN_IT_TO), choiceList),
    h("div", { class: "player-note-field" }, h("label", { for: `${pid}-note` }, words.WHAT_SHOULD_CHANGE), h("p", { class: "hint", id: `${pid}-note-hint` }, words.NOTE_HINT), textarea),
    refusal,
    h("div", { class: "player-note-actions" }, h("button", { type: "submit", "data-player": "pin" }, words.PIN_NOTE), h("button", { type: "button", "data-player": "cancel-note" }, words.CANCEL)),
  );

  const tablist = h("div", { class: "player-tabs", role: "tablist", "aria-label": words.INSPECTOR });
  const tabButtons = new Map<PlayerInspectorTab, HTMLButtonElement>();
  for (const [tab, label] of TABS) {
    const button = h("button", { type: "button", role: "tab", id: `${pid}-tab-${tab}`, "aria-controls": `${pid}-panel`, "aria-selected": "false", "data-player": `tab:${tab}` }, label);
    tabButtons.set(tab, button);
    tablist.append(button);
  }
  const panel = h("div", { class: "player-panel", id: `${pid}-panel`, role: "tabpanel", tabindex: 0 });
  const inspector = h("aside", { class: "player-inspector glass-pane", id: `${pid}-inspector`, hidden: true, "aria-label": words.inspectorName(title) }, tablist, panel);
  const shotPanel = options.shotDetails ? h("div", { class: "player-shot-details glass-page", "aria-live": "polite" }) : null;
  const status = h("p", { class: "player-status visually-hidden", role: "status", "aria-live": "polite" });

  section.append(bar, viewer, transport, fold ?? timeline, form, inspector);
  if (shotPanel !== null) section.append(shotPanel);
  section.append(status);
  host.append(section);
  const captionTrack = video.addTextTrack("captions", words.CAPTIONS, "en");

  // ---- Output: the live region, the events and the state --------------------------------------------------------------
  function announce(text: string): void {
    if (status.textContent === text) status.textContent = "";
    status.textContent = text;
  }
  function emit(name: string, detail: unknown): void {
    host.dispatchEvent(new CustomEvent(name, { detail, bubbles: true }));
  }
  function setPhase(next: PlayerPhase): void {
    phase = next;
    section.setAttribute("data-state", next);
    playButton.textContent = intent === null ? words.PLAY : words.PAUSE;
  }
  function restingPhase(): PlayerPhase {
    return mediaReady ? (played ? "paused" : "ready") : "loading";
  }

  // ---- Where the playhead is: the shot, the line and the join under it --------------------------------------------------
  function pictureTrack(): PlayerTrack | null {
    return model().tracks.find((track) => track.kind === "Video") ?? null;
  }
  function shotAt(f: number): PlayerClip | null {
    return pictureTrack()?.items.find((item): item is PlayerClip => item.kind === "clip" && item.start <= f && f < item.end) ?? null;
  }
  function lineAt(f: number): { readonly label: string; readonly text: string } | null {
    const m = model();
    const marker = m.lines.find((line) => line.start <= f && f < line.end);
    if (marker !== undefined) return { label: marker.label, text: marker.comment };
    for (const track of m.tracks) {
      if (track.kind !== "Audio") continue;
      const hit = track.items.find((item) => item.kind === "clip" && item.line !== null && item.start <= f && f < item.end);
      if (hit !== undefined) return { label: hit.short, text: "" };
    }
    return null;
  }
  function whereWords(f: number): string {
    return [tc(f), shotAt(f)?.short, lineAt(f)?.label.toLowerCase()].filter((part): part is string => part !== undefined).join(", ");
  }
  function trackById(id: string): PlayerTrack | null {
    return model().tracks.find((track) => track.id === id) ?? null;
  }
  function findItem(trackId: string | null, id: string): PlayerItem | null {
    for (const track of model().tracks) {
      if (trackId !== null && track.id !== trackId) continue;
      const hit = track.items.find((item) => item.item === id);
      if (hit !== undefined) return hit;
    }
    return null;
  }
  /** An item id named by a join, in words: its label when the timeline has the item. */
  function itemWords(id: string): string {
    return findItem(null, id)?.short ?? id;
  }
  function loopWindow(): PlayerWindow | null {
    return looping === null ? null : (model().windows[looping] ?? null);
  }
  /** The `target_url` of the file the main picture plays. */
  function currentFile(): string | null {
    return loopWindow()?.targetUrl ?? program?.url ?? whole?.url ?? null;
  }

  function captionParts(): readonly CaptionPart[] {
    if (phase === "error") return [["", words.PICTURE_DID_NOT_LOAD], ["player-file", currentFile() ?? words.NO_PICTURE_FILE]];
    if (phase === "starting" || phase === "waiting") {
      const head: CaptionPart = ["player-wait", phase === "starting" ? words.STARTING_PLAYBACK : words.WAITING_FOR_PICTURE];
      return still ? [head, ["player-still", words.STILL_WAITING]] : [head];
    }
    if (phase === "loading") return [["", words.LOADING_PICTURE]];
    if (notice !== null) return [["player-wait", notice]];
    const joined = loopWindow();
    if (joined !== null) return [["player-line", words.loopingJoin(itemWords(joined.before), itemWords(joined.after))]];
    const parts: CaptionPart[] = (program ?? whole)?.audioOnly === true ? [["", words.NO_PICTURE_FILE]] : [];
    const shot = shotAt(frame);
    const line = lineAt(frame);
    if (shot !== null) parts.push(["player-shot", shot.short]);
    if (shot !== null && shot.desc !== "") parts.push(["player-shot-desc", shot.desc]);
    if (shot !== null && line !== null) parts.push(["player-dot", "\u00b7"]);
    if (line !== null) parts.push(["player-line", line.label]);
    if (parts.length === 0) parts.push(["", tc(frame)]);
    return parts;
  }
  function drawCaption(): void {
    const parts = captionParts();
    const key = JSON.stringify(parts);
    if (key === lastCaption) return;
    lastCaption = key;
    replaceChildren(caption, parts.map(([className, text], index) => [index > 0 ? " " : null, h("span", { class: className === "" ? null : className, "aria-hidden": className === "player-dot" ? "true" : null }, text)]));
  }

  // ---- The bar --------------------------------------------------------------------------------------------------------
  function drawBar(): void {
    versionsGroup.hidden = entries.length < 2;
    replaceChildren(versionsGroup, entries.length < 2 ? null : entries.map((entry) => h("button", { type: "button", "data-version": entry.version, "aria-pressed": String(entry.version === shown) }, entry.label)));
    const keys = program?.keys ?? [];
    const grading = mode.grade && keys.includes("AS_CUT") && keys.includes("GRADED");
    gradeGroup.hidden = !grading;
    replaceChildren(
      gradeGroup,
      grading ? h("button", { type: "button", "data-player": "grade:as-cut", "aria-pressed": String(program?.key === "AS_CUT") }, words.AS_CUT) : null,
      grading ? h("button", { type: "button", "data-player": "grade:graded", "aria-pressed": String(program?.key === "GRADED") }, words.GRADED) : null,
    );
    comparing.hidden = shown === current;
    comparingText.textContent = words.showing(entryOf(shown).label);
    backButton.textContent = words.backTo(entryOf(current).label);
    section.setAttribute("aria-label", words.playerName(title, entryOf(shown).label));
  }

  // ---- The picture: which file plays, at which frame --------------------------------------------------------------------
  function mediaAddress(url: string, version: number): string | null {
    const own = entryOf(version).media;
    const table = Object.hasOwn(own, url) ? own : entries.find((entry) => Object.hasOwn(entry.media, url))?.media;
    const address = table === undefined ? undefined : table[url];
    return address !== undefined && onOrigin(address) ? address : null;
  }
  /** The frame of the timeline the main picture's first frame is: a window starts at its own `start`. */
  function offset(): number {
    return loopWindow()?.start ?? 0;
  }
  function seekVideo(f: number): void {
    video.currentTime = Math.max(0, (f - offset() + 0.5) / model().rate);
  }
  function seekOrPend(f: number): void {
    if (pendingFrame === null && video.readyState >= HTMLMediaElement.HAVE_METADATA) seekVideo(f);
    else pendingFrame = f;
  }
  /** Points the main picture at a file (or at none), at a frame of the timeline. */
  function useSource(address: string | null, at: number): void {
    attempt += 1;
    mediaReady = false;
    deferred = false;
    notice = null;
    stopClock();
    video.loop = looping !== null;
    frame = at;
    if (address === null) {
      pendingFrame = null;
      intent = null;
      clearStill();
      video.removeAttribute("src");
      video.load();
      setPhase("error");
      drawCaption();
      return;
    }
    pendingFrame = at;
    if (intent === null) setPhase("loading");
    if (video.getAttribute("src") !== address) {
      video.setAttribute("src", address);
    } else if (video.error !== null) {
      video.load();
    } else if (video.readyState >= HTMLMediaElement.HAVE_METADATA) {
      pendingFrame = null;
      seekVideo(at);
    }
    drawCaption();
  }
  /** Loads the program of the version shown, at a frame: the file its clips name or, when they name none, the whole programme. */
  function load(at: number): void {
    program = programOf(model(), gradeKey);
    whole = program === null ? entryOf(shown).programme : null;
    const file = program ?? whole;
    if (file?.audioOnly === true) section.setAttribute("data-picture", "none");
    else section.removeAttribute("data-picture");
    const r = rangeOf();
    useSource(file === null ? null : mediaAddress(file.url, shown), clamp(at, r.start, r.end - 1));
  }
  /** The media has the frame asked for: a load is done, and a play waiting for it goes on. */
  function settle(): void {
    if (destroyed || phase === "error") return;
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || video.seeking || pendingFrame !== null) return;
    if (!mediaReady) {
      mediaReady = true;
      if (phase === "loading") setPhase(restingPhase());
      drawCaption();
    }
    if (deferred) proceed();
  }
  video.addEventListener("loadedmetadata", () => {
    if (destroyed) return;
    const r = rangeOf();
    frame = clamp(pendingFrame ?? frame, r.start, r.end - 1);
    pendingFrame = null;
    seekVideo(frame);
    update();
  });
  video.addEventListener("loadeddata", settle);
  video.addEventListener("canplay", settle);
  video.addEventListener("seeked", () => {
    settle();
    if (side !== null && phase === "playing") syncSide();
  });
  video.addEventListener("playing", onPlaying);
  video.addEventListener("timeupdate", () => {
    if (armedFrom !== null) confirmPlaying();
  });
  video.addEventListener("waiting", onWaiting);
  video.addEventListener("stalled", () => {
    if (video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) onWaiting();
  });
  video.addEventListener("pause", () => {
    // Every pause the player makes rests the state first; a pause from elsewhere (the system's media keys) stops here.
    if (phase === "playing" || phase === "waiting") stopPlayback(true);
  });
  video.addEventListener("ended", () => {
    if (phase === "playing" || phase === "waiting") finish();
  });
  video.addEventListener("error", () => {
    if (destroyed) return;
    halt();
    mediaReady = false;
    pendingFrame = null;
    setPhase("error");
    drawCaption();
    announce(`${words.PICTURE_DID_NOT_LOAD} ${currentFile() ?? ""}`.trim());
  });
  sideVideo.addEventListener("error", () => {
    if (side === null) return;
    closeSide();
    announce(words.PICTURE_DID_NOT_LOAD);
  });

  function startStill(): void {
    if (stillTimer !== null) return;
    still = false;
    stillTimer = window.setTimeout(() => {
      stillTimer = null;
      if (phase !== "starting" && phase !== "waiting") return;
      still = true;
      drawCaption();
    }, STILL_WAITING_MS);
  }
  function clearStill(): void {
    if (stillTimer !== null) window.clearTimeout(stillTimer);
    stillTimer = null;
    still = false;
  }

  // ---- Playback: the frame clock runs only between `playing` and the next stop or wait ----------------------------------
  function startClock(): void {
    stopClock();
    viaFrames = frameCallbacks && (program ?? whole)?.audioOnly !== true;
    if (viaFrames) rvfc = video.requestVideoFrameCallback(onVideoFrame);
    raf = requestAnimationFrame(tick);
  }
  function stopClock(): void {
    if (rvfc !== null) video.cancelVideoFrameCallback(rvfc);
    if (raf !== null) cancelAnimationFrame(raf);
    rvfc = null;
    raf = null;
  }
  function presented(f: number): void {
    const r = rangeOf();
    const next = clamp(f, r.start, r.end - 1);
    if (next === frame) return;
    frame = next;
    update();
  }
  function atEnd(f: number): boolean {
    return looping === null && intent !== null && intent.end !== null && f >= intent.end - 1;
  }
  function onVideoFrame(_now: number, meta: VideoFrameCallbackMetadata): void {
    rvfc = null;
    if (phase !== "playing") return;
    presented(Math.round(meta.mediaTime * model().rate) + offset());
    if (atEnd(frame)) {
      finish();
      return;
    }
    rvfc = video.requestVideoFrameCallback(onVideoFrame);
  }
  function tick(): void {
    raf = null;
    if (phase !== "playing") return;
    const t = Math.floor(video.currentTime * model().rate + 1e-4) + offset();
    if (!viaFrames) presented(t);
    if (atEnd(t)) {
      finish();
      return;
    }
    raf = requestAnimationFrame(tick);
  }
  /** Stops what plays without saying so: the start of every stop. */
  function halt(): void {
    intent = null;
    deferred = false;
    attempt += 1;
    disarm();
    stopClock();
    clearStill();
    if (!video.paused) video.pause();
    if (side !== null) sideVideo.pause();
  }
  function begin(end: number | null): void {
    intent = { end };
    retried = false;
    announced = false;
    notice = null;
    if (end !== null && frame >= end - 1) {
      frame = rangeOf().start;
      seekOrPend(frame);
      update();
    }
    setPhase("starting");
    startStill();
    drawCaption();
    proceed();
  }
  /** Calls play() once the media can play from the frame asked for (6.4); until then the play waits. */
  function proceed(): void {
    if (destroyed || intent === null) return;
    if (!mediaReady || pendingFrame !== null || video.seeking || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
      deferred = true;
      return;
    }
    deferred = false;
    attempt += 1;
    const asked = attempt;
    video.play().catch(() => {
      if (asked === attempt) refused();
    });
  }
  /** play() was refused: one retry once the media can play, then the player rests and says so. */
  function refused(): void {
    if (intent === null) return;
    if (!retried) {
      retried = true;
      if (video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) proceed();
      else deferred = true;
      return;
    }
    halt();
    notice = words.PLAYBACK_DID_NOT_START;
    setPhase("paused");
    drawCaption();
    announce(words.PLAYBACK_DID_NOT_START);
  }
  /**
   * The `playing` event is the only way to the playing state, and the state follows it once the media clock moves: a
   * browser fires `playing` a moment before the time advances, and whenever the root reads playing, the element is not
   * paused and its time is moving (6.4's invariant). Until then Starting playback (or Waiting for the picture) stands.
   */
  function onPlaying(): void {
    if (destroyed) return;
    if (intent === null) {
      if (!video.paused) video.pause();
      return;
    }
    deferred = false;
    if (phase === "playing" || armedFrom !== null) return;
    armedFrom = video.currentTime;
    confirmPlaying();
  }
  function confirmPlaying(): void {
    if (armedFrame !== null) cancelAnimationFrame(armedFrame);
    armedFrame = null;
    if (armedFrom === null) return;
    if (destroyed || intent === null || video.paused) {
      armedFrom = null;
      return;
    }
    if (video.currentTime === armedFrom) {
      armedFrame = requestAnimationFrame(confirmPlaying);
      return;
    }
    armedFrom = null;
    played = true;
    clearStill();
    setPhase("playing");
    startClock();
    drawCaption();
    if (!announced) {
      announced = true;
      announce(words.playingFrom(tc(frame)));
      emit("player:play", { version: shown, frame } satisfies PlayerPlaybackDetail);
    }
    if (side !== null) {
      syncSide();
      sideVideo.play().catch(() => {
        // Refused only when a stop or a close interrupts it; the second picture then stays on its frame.
      });
    }
  }
  function disarm(): void {
    if (armedFrame !== null) cancelAnimationFrame(armedFrame);
    armedFrame = null;
    armedFrom = null;
  }
  function onWaiting(): void {
    if (destroyed || phase !== "playing") return;
    stopClock();
    setPhase("waiting");
    startStill();
    drawCaption();
    if (side !== null) sideVideo.pause();
  }
  function stopPlayback(say: boolean): void {
    if (intent === null) return;
    const moving = phase === "playing" || phase === "waiting";
    halt();
    if (moving) {
      const r = rangeOf();
      frame = clamp(Math.floor(video.currentTime * model().rate + 1e-4) + offset(), r.start, r.end - 1);
      seekVideo(frame);
    }
    setPhase(restingPhase());
    update();
    if (say) announce(words.pausedAt(tc(frame)));
    emit("player:pause", { version: shown, frame } satisfies PlayerPlaybackDetail);
  }
  /** The end of what was asked for: the picture rests on its last frame. */
  function finish(): void {
    if (intent === null) return;
    const r = rangeOf();
    const end = intent.end ?? r.end;
    halt();
    frame = clamp(end - 1, r.start, r.end - 1);
    seekVideo(frame);
    played = true;
    setPhase("paused");
    update();
    announce(words.pausedAt(tc(frame)));
    emit("player:pause", { version: shown, frame } satisfies PlayerPlaybackDetail);
  }
  function play(): void {
    if (destroyed || intent !== null || phase === "error") return;
    begin(looping === null ? rangeOf().end : null);
  }
  function pause(): void {
    stopPlayback(true);
  }
  function seek(f: number): void {
    if (destroyed) return;
    const r = rangeOf();
    const target = clamp(Number.isFinite(f) ? Math.round(f) : r.start, r.start, r.end - 1);
    notice = null;
    if (looping !== null) {
      endLoop();
      load(target);
      drawCues();
      drawJoinRow();
      update();
      return;
    }
    if (intent !== null) stopPlayback(false);
    frame = target;
    seekOrPend(frame);
    update();
  }
  function showVersion(version: number): boolean {
    if (destroyed || !byVersion.has(version)) return false;
    if (version === shown) return true;
    endLoop();
    if (intent !== null) stopPlayback(false);
    shown = version;
    clearSelection(true);
    load(frame);
    drawBar();
    drawCues();
    drawTimeline();
    drawInspector();
    drawJoinRow();
    announce(words.showing(entryOf(version).label));
    return true;
  }
  function playRange(version: number | null, start: number, end: number): void {
    if (destroyed) return;
    if (version !== null && byVersion.has(version) && version !== shown) {
      showVersion(version);
    } else if (looping !== null) {
      endLoop();
      load(frame);
      drawCues();
      drawJoinRow();
    } else if (intent !== null) {
      stopPlayback(false);
    }
    const r = rangeOf();
    const from = clamp(Number.isFinite(start) ? Math.round(start) : r.start, r.start, r.end - 1);
    const to = clamp(Number.isFinite(end) ? Math.round(end) : r.end, from + 1, r.end);
    frame = from;
    seekOrPend(from);
    update();
    begin(to);
  }
  function setGrade(key: string): void {
    if (program === null || program.key === key) return;
    const resumeTo = looping === null && intent !== null ? intent.end : null;
    endLoop();
    if (intent !== null) stopPlayback(false);
    gradeKey = key;
    load(frame);
    drawBar();
    drawInspector();
    announce(key === "GRADED" ? words.SHOWING_GRADED : words.SHOWING_AS_CUT);
    if (resumeTo !== null) begin(resumeTo);
  }

  // ---- Joins: the loop and side by side (6.5) ---------------------------------------------------------------------------
  /** The version a join is compared with: the current one while another is shown, else the one before (or after) it. */
  function otherVersion(): number | null {
    if (shown !== current) return current;
    const at = entries.findIndex((entry) => entry.version === shown);
    return entries[at - 1]?.version ?? entries[at + 1]?.version ?? null;
  }
  function windowIn(version: number, join: PlayerWindow): PlayerWindow | null {
    return entryOf(version).model.windows.find((candidate) => candidate.before === join.before && candidate.after === join.after) ?? null;
  }
  function loopJoin(index: number): void {
    const join = model().windows[index];
    if (destroyed || join === undefined) return;
    const address = mediaAddress(join.targetUrl, shown);
    if (address === null) return;
    endLoop();
    if (intent !== null) stopPlayback(false);
    looping = index;
    if (selection.type !== "join" || selection.index !== index) choose({ type: "join", index }, false);
    const r = rangeOf();
    useSource(address, clamp(join.start, r.start, r.end - 1));
    drawCues();
    begin(null);
    drawJoinRow();
  }
  /** Forgets the loop and what plays in it; the caller loads the program again. */
  function endLoop(): void {
    if (looping === null) return;
    closeSide();
    if (intent !== null) stopPlayback(false);
    looping = null;
  }
  function stopLoop(): void {
    const join = loopWindow();
    if (destroyed || join === null) return;
    endLoop();
    load(join.at);
    drawCues();
    drawJoinRow();
    update();
    announce(words.pausedAt(tc(frame)));
  }
  function openSide(): void {
    const join = loopWindow();
    const other = otherVersion();
    if (join === null || other === null) return;
    const match = windowIn(other, join);
    const address = match === null ? null : mediaAddress(match.targetUrl, other);
    if (match === null || address === null) return;
    side = { version: other, window: match };
    sideVideo.setAttribute("src", address);
    sideLabel.textContent = entryOf(other).label;
    screenLabel.textContent = entryOf(shown).label;
    sideScreen.hidden = false;
    screenLabel.hidden = false;
    section.setAttribute("data-side", "true");
    // Both pictures start again from their first frame, the second on the first's next `playing` event.
    if (intent !== null) stopPlayback(false);
    const r = rangeOf();
    frame = clamp(join.start, r.start, r.end - 1);
    seekOrPend(frame);
    begin(null);
    drawJoinRow();
  }
  /** Sets the second picture to the first's time in its window: at each start and each wrap of the loop. */
  function syncSide(): void {
    if (side === null || sideVideo.readyState < HTMLMediaElement.HAVE_METADATA) return;
    sideVideo.currentTime = Math.min(video.currentTime, Math.max(0, sideVideo.duration - 1 / model().rate));
  }
  function closeSide(): void {
    if (side === null) return;
    side = null;
    sideVideo.pause();
    sideVideo.removeAttribute("src");
    sideVideo.load();
    sideScreen.hidden = true;
    screenLabel.hidden = true;
    section.removeAttribute("data-side");
    drawJoinRow();
  }
  /** The join the row under the transport is about: the one looping, else the one selected. */
  function rowJoin(): number | null {
    return looping ?? (selection.type === "join" ? selection.index : null);
  }
  function drawJoinRow(): void {
    const index = rowJoin();
    const join = index === null ? undefined : model().windows[index];
    joinRow.hidden = join === undefined;
    if (join === undefined || index === null) return;
    replaceChildren(joinName, h("strong", null, words.JOIN), ` ${join.label}`);
    const active = looping === index;
    loopButton.textContent = active ? words.STOP_LOOPING : words.LOOP_THIS_JOIN;
    loopButton.disabled = !active && mediaAddress(join.targetUrl, shown) === null;
    const other = active ? otherVersion() : null;
    sideButton.hidden = other === null;
    joinWhy.hidden = true;
    sideButton.removeAttribute("aria-describedby");
    if (other === null) return;
    if (side !== null) {
      sideButton.textContent = words.ONE_AT_A_TIME;
      sideButton.disabled = false;
      return;
    }
    sideButton.textContent = words.sideBySideWith(other);
    const match = windowIn(other, join);
    const able = match !== null && mediaAddress(match.targetUrl, other) !== null;
    sideButton.disabled = !able;
    if (!able) {
      joinWhy.textContent = words.noJoinHere(other);
      joinWhy.hidden = false;
      sideButton.setAttribute("aria-describedby", joinWhy.id);
    }
  }

  // ---- Captions: a text track named Captions, shown on focus captions ---------------------------------------------------
  function drawCues(): void {
    const old = captionTrack.cues;
    if (old !== null) for (const cue of Array.from(old)) captionTrack.removeCue(cue);
    const m = model();
    const join = loopWindow();
    const from = join === null ? 0 : join.start;
    const to = join === null ? Infinity : join.start + join.duration;
    for (const cue of m.captions) {
      const start = Math.max(cue.start, from);
      const end = Math.min(cue.end, to);
      if (end > start) captionTrack.addCue(new VTTCue((start - from) / m.rate, (end - from) / m.rate, cue.comment || cue.name));
    }
    captionTrack.mode = mode.captions ? "showing" : "hidden";
  }

  // ---- Selection --------------------------------------------------------------------------------------------------------
  function selectionRange(sel: Selection): Span {
    const r = rangeOf();
    switch (sel.type) {
      case "clip": {
        const item = findItem(sel.track, sel.item);
        if (item !== null) return { start: Math.max(item.start, r.start), end: Math.min(item.end, r.end) };
        break;
      }
      case "track": {
        const track = trackById(sel.track);
        if (track !== null) return { start: r.start, end: Math.min(track.length || r.end, r.end) };
        break;
      }
      case "moment":
        return { start: sel.start, end: sel.end };
      case "join": {
        const join = model().windows[sel.index];
        if (join !== undefined) return { start: clamp(join.start, r.start, r.end - 1), end: clamp(join.start + join.duration, r.start + 1, r.end) };
        break;
      }
      case "point":
        break;
    }
    return { start: frame, end: frame + 1 };
  }
  function anchorOf(sel: Selection): PlayerAnchor {
    const r = selectionRange(sel);
    const onTrack = sel.type === "clip" || sel.type === "track" ? sel.track : null;
    const item = sel.type === "clip" ? sel.item : null;
    return {
      kind: "timeline",
      start: r.start,
      duration: Math.max(1, r.end - r.start),
      rate: model().rate,
      track: onTrack,
      trackLabel: onTrack === null ? null : studioAnchorLabel(trackById(onTrack)?.label ?? onTrack),
      item,
      itemLabel: item === null ? null : studioAnchorLabel(findItem(onTrack, item)?.short ?? item),
    };
  }
  function selectionWords(sel: Selection): string {
    const r = selectionRange(sel);
    if (sel.type === "clip") {
      const item = findItem(sel.track, sel.item);
      if (item !== null) return `${item.short}${item.desc !== "" ? `, ${item.desc}` : ""}, ${item.trackLabel.toLowerCase()}, ${span(r.start, r.end)}`;
    }
    if (sel.type === "track") {
      const track = trackById(sel.track);
      if (track !== null) return `${words.trackWords(track.id, track.label)}, ${span(r.start, r.end)}`;
    }
    if ((sel.type === "moment" || sel.type === "join") && r.end > r.start + 1) return span(r.start, r.end);
    return tc(r.start);
  }
  function markSelection(): void {
    const sel = selection;
    section.querySelectorAll("button.clip").forEach((button) => {
      button.setAttribute("aria-pressed", String(sel.type === "clip" && button.getAttribute("data-item") === sel.item && button.getAttribute("data-track") === sel.track));
    });
    section.querySelectorAll("button.track-head").forEach((button) => {
      button.setAttribute("aria-pressed", String(sel.type === "track" && button.getAttribute("data-player") === `track:${sel.track}`));
    });
    section.querySelectorAll('button[data-player="join"]').forEach((button) => {
      button.setAttribute("aria-pressed", String(sel.type === "join" && button.getAttribute("data-join") === String(sel.index)));
    });
    const moment = content.querySelector<HTMLElement>(".player-moment");
    if (moment !== null) {
      const show = (sel.type === "moment" || sel.type === "join") && layout === "lanes";
      moment.hidden = !show;
      if (show) {
        const r = rangeOf();
        const s = selectionRange(sel);
        moment.style.setProperty("transform", `translateX(${HEAD + (s.start - r.start) * scale}px)`);
        moment.style.setProperty("width", `${Math.max(2, (s.end - s.start) * scale)}px`);
      }
    }
    if (inspectorTab === "selection") drawInspector();
  }
  function choose(sel: Selection, say: boolean): void {
    selection = sel;
    markSelection();
    drawJoinRow();
    drawShot();
    if (say) announce(words.selected(selectionWords(sel)));
    emit("player:select", anchorOf(sel));
  }
  function clearSelection(quiet: boolean): boolean {
    if (selection.type === "point") return false;
    selection = { type: "point" };
    markSelection();
    drawJoinRow();
    drawShot();
    if (!quiet) {
      announce(words.SELECTION_CLEARED);
      emit("player:select", null);
    }
    return true;
  }
  function selectItem(item: PlayerItem): void {
    choose({ type: "clip", track: item.track, item: item.item }, true);
    if (mode.playsTake) playRange(shown, item.start, item.end);
    else seek(Math.max(item.start, rangeOf().start));
  }
  function selectJoin(index: number): void {
    const join = model().windows[index];
    if (join === undefined) return;
    choose({ type: "join", index }, false);
    announce(words.selectedJoin(itemWords(join.before), itemWords(join.after)));
    if (looping !== index) seek(join.at);
  }
  function extend(delta: number): void {
    const r = rangeOf();
    const from = selection.type === "moment" ? selection.anchor : frame;
    const next = clamp(frame + delta, r.start, r.end - 1);
    seek(next);
    choose({ type: "moment", anchor: from, start: Math.min(from, next), end: Math.max(from, next) + 1 }, true);
  }
  function selectAnchor(anchor: PlayerAnchor | null): void {
    if (anchor === null) {
      clearSelection(false);
      return;
    }
    const factor = model().rate / anchor.rate;
    const start = Math.round(anchor.start * factor);
    const length = Math.round(anchor.duration * factor);
    if (anchor.item !== null) {
      const item = findItem(anchor.track, anchor.item) ?? findItem(null, anchor.item);
      if (item !== null) {
        choose({ type: "clip", track: item.track, item: item.item }, true);
        seek(Math.max(item.start, rangeOf().start));
        return;
      }
    }
    if (anchor.track !== null && anchor.item === null && trackById(anchor.track) !== null) {
      choose({ type: "track", track: anchor.track }, true);
      seek(start);
      return;
    }
    seek(start);
    if (length > 1) {
      const r = rangeOf();
      const from = clamp(start, r.start, r.end - 1);
      choose({ type: "moment", anchor: from, start: from, end: clamp(start + length, from + 1, r.end) }, true);
    } else {
      clearSelection(true);
    }
  }

  // ---- The shot on Shot review ------------------------------------------------------------------------------------------
  function drawShot(): void {
    if (shotPanel === null) return;
    const item = selection.type === "clip" ? findItem(selection.track, selection.item) : null;
    if (item === null || item.trackKind !== "Video") {
      replaceChildren(shotPanel, h("p", null, words.SELECT_A_CLIP));
      return;
    }
    replaceChildren(shotPanel, h("h3", null, words.whatTheShotHasToShow(item.short)), h("p", null, item.desc !== "" ? item.desc : words.SHOT_WITHOUT_DESCRIPTION));
  }

  // ---- Notes on the timeline --------------------------------------------------------------------------------------------
  function pins(): Pin[] {
    if (mode.noPins) return [];
    const out: Pin[] = [];
    for (const note of notes) {
      const anchor = timelineAnchor(note.anchor);
      if (anchor !== null && (note.madeOn === null || note.madeOn <= shown)) out.push({ note, anchor });
    }
    return out;
  }
  function pinRange(anchor: PlayerAnchor): Span {
    const factor = model().rate / anchor.rate;
    const start = Math.round(anchor.start * factor);
    return { start, end: start + Math.max(1, Math.round(anchor.duration * factor)) };
  }
  function noteTarget(anchor: PlayerAnchor): string | null {
    if (anchor.item !== null) return findItem(anchor.track, anchor.item)?.short ?? anchor.itemLabel ?? anchor.item;
    if (anchor.track === null) return null;
    const track = trackById(anchor.track);
    return track !== null ? words.trackWords(track.id, track.label) : words.trackWords(anchor.track, anchor.trackLabel ?? "").trim();
  }
  function noteLabel(pin: Pin): string {
    const r = pinRange(pin.anchor);
    const target = noteTarget(pin.anchor);
    const where = target !== null ? words.noteOn(`${target}, ${tc(r.start)}`) : words.noteAt(tc(r.start));
    return `${where}: ${words.sentence(pin.note.body)} ${noteStatus(pin.note).long}.`;
  }

  // ---- The timeline -----------------------------------------------------------------------------------------------------
  function shownTracks(): PlayerTrack[] {
    return model().tracks.filter((track) => mode.lanes === "all" || track.kind === "Video");
  }
  function laneKind(track: PlayerTrack): "picture" | "names" | "tall" {
    if (track.kind === "Video") return mode.sound ? "names" : "picture";
    return mode.sound && (emphasize === null || emphasize.has(track.id)) ? "tall" : "names";
  }
  function computeScale(tracks: readonly PlayerTrack[], lines: readonly PlayerMarker[], cues: readonly PlayerMarker[], pinList: readonly Pin[]): number {
    const r = rangeOf();
    const fit = Math.max(240, scroller.clientWidth - 14 - HEAD) / (r.end - r.start);
    let shortest = Infinity;
    const consider = (a: number, b: number): void => {
      const s = Math.max(a, r.start);
      const e = Math.min(b, r.end);
      if (e > s) shortest = Math.min(shortest, e - s);
    };
    for (const track of tracks) for (const item of track.items) consider(item.start, item.end);
    for (const marker of [...lines, ...cues]) consider(marker.start, marker.end);
    for (const pin of pinList) {
      const p = pinRange(pin.anchor);
      // A note at one frame is a point, drawn at its least width; only a span sets the scale.
      if (p.end > p.start + 1) consider(p.start, p.end);
    }
    return shortest < Infinity && shortest * fit < 44 ? 44 / shortest : fit;
  }
  function laneWidth(): number {
    const r = rangeOf();
    return (r.end - r.start) * scale;
  }
  function boxFor(start: number, end: number): Box {
    const r = rangeOf();
    const s = Math.max(start, r.start);
    const e = Math.min(end, r.end);
    if (e <= s) return { left: clamp((clamp(start, r.start, r.end) - r.start) * scale - 22, 0, Math.max(0, laneWidth() - 44)), width: 44 };
    return { left: (s - r.start) * scale, width: Math.max(44, (e - s) * scale - 2) };
  }
  function place(node: HTMLElement, box: Box): void {
    node.style.setProperty("left", `${box.left}px`);
    node.style.setProperty("width", `${box.width}px`);
  }
  function visibleIn(item: Span): boolean {
    const r = rangeOf();
    return (item.end > r.start && item.start < r.end) || (item.end === item.start && item.start >= r.start && item.start <= r.end);
  }

  function clipButton(item: PlayerItem, brief: boolean): HTMLButtonElement {
    const r = rangeOf();
    const a = Math.max(item.start, r.start);
    const b = Math.min(Math.max(item.end, item.start + 1), r.end);
    const visible = item.desc !== "" ? `${item.short} ${item.desc}` : item.short;
    const kind = item.kind === "unsupported" ? item.schema : item.trackLabel.toLowerCase() === item.short.toLowerCase() ? "" : item.trackLabel.toLowerCase();
    const list = layout === "list";
    const button = h(
      "button",
      {
        type: "button", class: item.kind === "unsupported" ? "clip is-unsupported" : "clip", "data-player": "clip", "data-item": item.item, "data-track": item.track, "aria-pressed": "false",
        "aria-label": list ? null : `${visible}${kind !== "" ? `, ${kind}` : ""}, ${span(a, b)}`,
      },
      h("span", { class: "clip-name" }, item.short),
      item.desc !== "" ? h("span", { class: "clip-desc" }, item.desc) : null,
      list && kind !== "" ? h("span", { class: "visually-hidden" }, `, ${kind}, `) : null,
      list ? h("span", { class: "clip-time" }, brief ? tc(a) : span(a, b)) : null,
    );
    itemOf.set(button, item);
    return button;
  }
  function waveform(item: PlayerClip, peaks: readonly number[]): SVGSVGElement | null {
    const r = rangeOf();
    const slice = peaks.slice(Math.max(item.start, r.start) - item.start, Math.min(item.end, r.end) - item.start);
    if (slice.length === 0) return null;
    const d = slice.map((peak, i) => {
      const height = Math.max(1, clamp(peak, 0, 100) * 0.48);
      return `M${i} ${(50 - height).toFixed(1)}h0.86v${(2 * height).toFixed(1)}h-0.86z`;
    }).join("");
    const drawing = svgNode("svg", { class: "clip-wave", viewBox: `0 0 ${slice.length} 100`, preserveAspectRatio: "none", "aria-hidden": "true", focusable: "false" });
    drawing.append(svgNode("path", { d }));
    return drawing;
  }
  /** A join's mark on the picture lane, at the cut. */
  function joinMarkButton(join: PlayerWindow, index: number): HTMLButtonElement {
    return h("button", { type: "button", class: "join", "data-player": "join", "data-join": index, "aria-pressed": "false" }, joinGlyph(), h("span", { class: "visually-hidden" }, words.joinMark(join.label, tc(join.at))));
  }
  /** A join in a list: its label and its timecode. */
  function joinListButton(join: PlayerWindow, index: number): HTMLButtonElement {
    return h("button", { type: "button", class: "marker join", "data-player": "join", "data-join": index, "aria-pressed": "false" }, h("span", { class: "clip-name" }, join.label), h("span", { class: "clip-time" }, tc(join.at)));
  }
  function notePin(pin: Pin): HTMLButtonElement {
    const r = pinRange(pin.anchor);
    const s = noteStatus(pin.note);
    const target = noteTarget(pin.anchor);
    const where = `${target !== null ? `${target}, ` : ""}${r.end > r.start + 1 ? span(r.start, r.end) : tc(r.start)}`;
    const body = pin.note.body.replace(/\s+/g, " ").trim();
    const close = /[.!?]$/.test(body) ? "" : ".";
    const list = layout === "list";
    const said = list ? close : `${close} ${words.sentence(words.noteOn(where))}${s.word === words.NOTE_ADDRESSED ? ` ${s.long}.` : ""}`;
    const button = h(
      "button",
      { type: "button", class: "pin", "data-player": "note-pin", "data-note": pin.note.id },
      h("span", { class: "stamp", "data-status": s.status }, h("span", { class: "pin-word" }, list ? s.long : s.word, h("span", { class: "visually-hidden" }, ":"))),
      h("span", { class: "pin-body" }, body, h("span", { class: "visually-hidden" }, said)),
      list ? h("span", { class: "clip-time" }, where) : null,
    );
    pinOf.set(button, pin);
    return button;
  }
  function markerButton(marker: PlayerMarker): HTMLButtonElement {
    const text = marker.comment.replace(/\s+/g, " ").trim();
    const list = layout === "list";
    const at = list ? "" : text !== "" ? words.markerAt(tc(marker.start)) : words.markerAtBrief(tc(marker.start));
    const button = h(
      "button",
      { type: "button", class: "marker", "data-player": "marker", "data-marker": marker.name, "data-start": marker.start },
      h("span", { class: "clip-name" }, marker.label, h("span", { class: "visually-hidden" }, text !== "" ? ":" : at)),
      text !== "" ? h("span", { class: "clip-desc" }, text, at !== "" ? h("span", { class: "visually-hidden" }, at) : null) : null,
      list ? h("span", { class: "clip-time" }, tc(marker.start)) : null,
    );
    markerOf.set(button, marker);
    return button;
  }
  function cueButton(cue: PlayerMarker): HTMLButtonElement {
    const text = (cue.comment || cue.name).replace(/\s+/g, " ").trim();
    const list = layout === "list";
    const button = h(
      "button",
      { type: "button", class: "marker cue", "data-player": "cue", "data-marker": cue.name, "data-start": cue.start },
      h("span", { class: "clip-name" }, text, list ? null : h("span", { class: "visually-hidden" }, words.captionAt(tc(cue.start)))),
      list ? h("span", { class: "clip-time" }, span(cue.start, cue.end)) : null,
    );
    markerOf.set(button, cue);
    return button;
  }
  function drawRuler(): HTMLElement {
    const m = model();
    const r = rangeOf();
    const ruler = h("div", { class: "player-ruler", "aria-hidden": "true" });
    ruler.style.setProperty("width", `${laneWidth()}px`);
    const perSecond = m.rate * scale;
    const major = [1, 2, 5, 10, 15, 30, 60, 120, 300].find((seconds) => seconds * perSecond >= 132) ?? 600;
    const minor = perSecond >= 9 ? 1 : major / 5;
    for (let k = Math.ceil((m.start + r.start) / (m.rate * minor)); k * m.rate * minor < m.start + r.end; k += 1) {
      const global = Math.round(k * m.rate * minor);
      const x = (global - m.start - r.start) * scale;
      const seconds = global / m.rate / major;
      const isMajor = Math.abs(seconds - Math.round(seconds)) < 1e-6;
      const tick = h("span", { class: isMajor ? "player-tick is-major" : "player-tick" });
      tick.style.setProperty("left", `${x}px`);
      ruler.append(tick);
      if (isMajor && x + 100 < (r.end - r.start) * scale + 2) {
        const label = h("span", { class: "player-tick-label" }, words.timecode(global, m.rate));
        label.style.setProperty("left", `${x}px`);
        ruler.append(label);
      }
    }
    return ruler;
  }
  function listGroup(className: string, label: string, head: string, buttons: readonly HTMLButtonElement[]): HTMLElement {
    return h("div", { class: className, role: "group", "aria-label": label }, h("span", { class: "player-row-head", "aria-hidden": "true" }, head), h("div", { class: "track-lane" }, buttons));
  }
  function laneRow<T>(className: string, label: string, head: string, list: readonly T[], make: (item: T) => HTMLButtonElement, rangeFor: (item: T) => Span, tall = 44): HTMLElement {
    const lane = h("div", { class: "player-lane" });
    const { rows, placed } = stackRows(list.map((value) => ({ value, ...rangeFor(value) })), (entry) => boxFor(entry.start, entry.end));
    for (const { item, row, box } of placed) {
      const button = make(item.value);
      place(button, box);
      button.style.setProperty("top", `${row * (tall + 6)}px`);
      button.style.setProperty("height", `${tall}px`);
      if (button.classList.contains("pin")) button.classList.add(box.width < 118 ? "is-compact" : box.width < 250 ? "is-brief" : "is-full");
      lane.append(button);
    }
    lane.style.setProperty("height", `${rows * (tall + 6) - 6}px`);
    lane.style.setProperty("width", `${laneWidth()}px`);
    return h("div", { class: `${className} player-row`, role: "group", "aria-label": label }, h("span", { class: "player-row-head", "aria-hidden": "true" }, head), lane);
  }
  function trackGroup(track: PlayerTrack, joins: readonly { readonly join: PlayerWindow; readonly index: number }[]): HTMLElement {
    const kind = laneKind(track);
    const items = track.items.filter(visibleIn);
    const lane = h("div", { class: "track-lane" });
    if (layout === "lanes") lane.style.setProperty("width", `${laneWidth()}px`);
    for (const item of items) {
      const button = clipButton(item, kind === "names");
      const wave = kind === "tall" && item.kind === "clip" && item.peaks !== null ? waveform(item, item.peaks) : null;
      if (wave !== null) button.append(wave);
      if (layout === "lanes") place(button, boxFor(item.start, item.end));
      lane.append(button);
    }
    const r = rangeOf();
    for (const { join, index } of joins) {
      const mark = joinMarkButton(join, index);
      mark.style.setProperty("left", `${clamp((join.at - r.start) * scale - 22, 0, Math.max(0, laneWidth() - 44))}px`);
      lane.append(mark);
    }
    return h(
      "div",
      { class: "player-track", role: "group", tabindex: 0, "data-track": track.id, "data-lane": kind, "data-joins": joins.length > 0, "aria-label": words.trackName(track.id, track.label, items.length) },
      h("button", { type: "button", class: "track-head", "data-player": `track:${track.id}`, "aria-pressed": "false" }, h("span", { class: "track-id" }, track.id), " ", h("span", { class: "track-label" }, track.label)),
      lane,
    );
  }
  /** A key that finds the same control after the timeline is drawn again, so focus stays where it was. */
  function keyOf(node: Element): string | null {
    const what = node.getAttribute("data-player");
    if (what === null) return node.classList.contains("player-track") ? JSON.stringify(["track-group", node.getAttribute("data-track")]) : null;
    return JSON.stringify(["control", what, node.getAttribute("data-track"), node.getAttribute("data-item"), node.getAttribute("data-note"), node.getAttribute("data-join"), node.getAttribute("data-marker"), node.getAttribute("data-start")]);
  }
  function drawTimeline(): void {
    const active = document.activeElement;
    const keep = active !== null && section.contains(active) ? keyOf(active) : null;
    const m = model();
    const r = rangeOf();
    content.replaceChildren();
    scrub.min = String(r.start);
    scrub.max = String(r.end - 1);
    layout = section.clientWidth > 0 && section.clientWidth <= NARROW ? "list" : "lanes";
    section.setAttribute("data-layout", layout);
    const formAfter = layout === "list" ? transport : (fold ?? timeline);
    if (form.previousElementSibling !== formAfter) formAfter.after(form);
    const tracks = shownTracks();
    const pinList = pins();
    const lines = mode.noLines ? [] : m.lines.filter(visibleIn);
    const cues = mode.captions ? m.captions.filter(visibleIn) : [];
    const joins = m.windows.map((join, index) => ({ join, index })).filter(({ join }) => join.at >= r.start && join.at <= r.end);
    const picture = tracks.find((track) => track.kind === "Video") ?? null;
    timeline.setAttribute("aria-label", words.timelineName(m.rate));
    if (layout === "list") {
      scale = 1;
      if (pinList.length > 0) content.append(listGroup("player-pins", words.NOTES_ON_THE_TIMELINE, words.NOTES, pinList.map(notePin)));
      if (lines.length > 0) content.append(listGroup("player-markers", words.LINES, words.LINES, lines.map(markerButton)));
      const joinList = joins.map(({ join, index }) => joinListButton(join, index));
      for (const track of tracks) {
        content.append(trackGroup(track, []));
        if (track === picture && joinList.length > 0) content.append(listGroup("player-joins", words.JOINS, words.JOINS, joinList));
      }
      if (picture === null && joinList.length > 0) content.append(listGroup("player-joins", words.JOINS, words.JOINS, joinList));
      if (cues.length > 0) content.append(listGroup("player-cues", words.CAPTIONS, words.CAPTIONS, cues.map(cueButton)));
    } else {
      scale = computeScale(tracks, lines, cues, pinList);
      content.style.setProperty("--player-head", `${HEAD}px`);
      content.append(drawRuler());
      if (pinList.length > 0) content.append(laneRow("player-pins", words.NOTES_ON_THE_TIMELINE, words.NOTES, pinList, notePin, (pin) => pinRange(pin.anchor)));
      if (lines.length > 0) content.append(laneRow("player-markers", words.LINES, words.LINES, lines, markerButton, (marker) => marker, 60));
      for (const track of tracks) {
        content.append(trackGroup(track, track === picture ? joins : []));
        if (track.kind === "Video" && cues.length > 0) content.append(laneRow("player-cues", words.CAPTIONS, words.CAPTIONS, cues, cueButton, (cue) => cue));
      }
      if (picture === null && joins.length > 0) content.append(laneRow("player-joins", words.JOINS, words.JOINS, joins, ({ join, index }) => joinListButton(join, index), ({ join }) => ({ start: join.at, end: join.at })));
      if (picture === null && cues.length > 0) content.append(laneRow("player-cues", words.CAPTIONS, words.CAPTIONS, cues, cueButton, (cue) => cue));
      content.append(h("div", { class: "player-moment", "aria-hidden": "true", hidden: true }), h("div", { class: "playhead", "aria-hidden": "true" }));
    }
    scroller.classList.toggle("is-scrolling", layout === "lanes" && scroller.scrollWidth > scroller.clientWidth + 1);
    markSelection();
    update();
    if (keep !== null) Array.from(section.querySelectorAll<HTMLElement>("[data-player], .player-track")).find((node) => keyOf(node) === keep)?.focus({ preventScroll: true });
  }

  // ---- Per frame: the readout, the scrubber, the playhead and the caption ---------------------------------------------
  function update(): void {
    const r = rangeOf();
    readout.value = tc(frame);
    scrub.value = String(frame);
    if (phase !== "playing") scrub.setAttribute("aria-valuetext", whereWords(frame));
    const head = content.querySelector<HTMLElement>(".playhead");
    if (head !== null && layout === "lanes") {
      const x = HEAD + (frame - r.start) * scale;
      head.style.setProperty("transform", `translateX(${x}px)`);
      if (scroller.scrollWidth > scroller.clientWidth + 1) {
        const left = scroller.scrollLeft;
        if (x < left + HEAD + 12 || x > left + scroller.clientWidth - 24) scroller.scrollLeft = Math.max(0, x - HEAD - (scroller.clientWidth - HEAD) * 0.25);
      }
    }
    if (layout === "list") {
      content.querySelectorAll("button.clip").forEach((button) => {
        const item = itemOf.get(button);
        if (item !== undefined && item.start <= frame && frame < item.end) button.setAttribute("aria-current", "true");
        else button.removeAttribute("aria-current");
      });
    }
    if (selection.type === "point" && inspectorTab === "selection" && phase !== "playing") drawInspector();
    drawCaption();
  }

  // ---- The note form ----------------------------------------------------------------------------------------------------
  /**
   * What a pin choice resolves to right now, as a key: the timeline version shown and the anchor it would pin (kind, in and out frames, track and item
   * ids). A point is its frame, not a constant. Not pinned has no timeline, so it is the same in every version. A remembered choice is compared with
   * this and never turned back into an anchor: what is sent is always what the rebuilt, selected choice resolves to at submit.
   */
  function resolvedKey(sel: Selection | null): string {
    if (sel === null) return "none";
    const a = anchorOf(sel);
    return [shown, a.kind, a.start, a.start + a.duration, a.track ?? "", a.item ?? ""].join("|");
  }
  function choices(): Choice[] {
    const r = rangeOf();
    const moment = selection.type === "moment" || selection.type === "join" ? selectionRange(selection) : { start: frame, end: frame + 1 };
    const spanned = moment.end > moment.start + 1;
    const out: Choice[] = [{
      value: "moment",
      text: words.THIS_MOMENT,
      detail: spanned ? span(moment.start, moment.end) : tc(moment.start),
      selection: spanned ? { type: "moment", anchor: moment.start, start: moment.start, end: moment.end } : { type: "point" },
    }];
    const item = selection.type === "clip" ? findItem(selection.track, selection.item) : shotAt(frame);
    if (item !== null) {
      out.push({
        value: "shot",
        text: words.THIS_SHOT,
        detail: `${item.short}${item.desc !== "" ? `, ${item.desc}` : ""}, ${span(Math.max(item.start, r.start), Math.min(item.end, r.end))}`,
        selection: { type: "clip", track: item.track, item: item.item },
      });
    }
    const trackId = selection.type === "track" || selection.type === "clip" ? selection.track : (pictureTrack()?.id ?? null);
    const track = trackId === null ? null : trackById(trackId);
    if (track !== null) out.push({ value: "track", text: words.THIS_TRACK, detail: words.trackWords(track.id, track.label), selection: { type: "track", track: track.id } });
    out.push({ value: "none", text: words.NOT_PINNED, detail: "", selection: null });
    return out;
  }
  function openNote(draft?: PlayerNoteDraft): void {
    if (destroyed) return;
    if (intent !== null) stopPlayback(true);
    if (draft !== undefined && draft.anchor !== null) selectAnchor(draft.anchor);
    const want = draft !== undefined && draft.anchor === null ? "none" : selection.type === "clip" ? "shot" : selection.type === "track" ? "track" : "moment";
    // A note typed, or a pin chosen, and then collapsed is reopened as it was left: the words stay, and so does the pin choice, as the anchor it
    // resolved to when the form was built and the timeline version it was resolved in. Only Cancel resets it.
    const left = Array.from(choiceList.querySelectorAll<HTMLInputElement>('input[name="pin"]'));
    const leftChecked = left.find((radio) => radio.checked);
    const kept = draft === undefined && leftChecked !== undefined && (textarea.value !== textarea.defaultValue || left.some((radio) => radio.checked !== radio.defaultChecked)) ? (resolvedOf.get(leftChecked) ?? null) : null;
    const radios: HTMLInputElement[] = [];
    replaceChildren(choiceList, choices().map((choice) => {
      const input = h("input", { type: "radio", name: "pin", value: choice.value });
      input.defaultChecked = choice.value === want;
      choiceOf.set(input, choice.selection);
      resolvedOf.set(input, resolvedKey(choice.selection));
      radios.push(input);
      return h(
        "label",
        { class: "pin-choice" },
        input,
        h("span", { class: "pin-choice-text" }, h("span", { class: "pin-choice-name" }, choice.text), choice.detail !== "" ? [" ", h("span", { class: "pin-choice-detail" }, choice.detail)] : null),
      );
    }));
    // The choice kept is the rebuilt one that resolves to exactly the anchor, in exactly the timeline version, the person chose. Another version, moved
    // bounds, another frame for a point or an item that is gone match nothing, and the form opens as it always did, on This moment.
    const again = kept === null ? undefined : radios.find((radio) => resolvedOf.get(radio) === kept);
    if (again !== undefined) again.checked = true;
    // One stop in the Tab order for the choices, as the browser gives native radios and the invite page's roles keep: the
    // chosen one. The arrow keys move between them.
    const tabStop = (): void => {
      const stop = radios.find((radio) => radio.checked) ?? radios[0];
      for (const radio of radios) radio.tabIndex = radio === stop ? 0 : -1;
    };
    for (const radio of radios) radio.addEventListener("change", tabStop);
    tabStop();
    refusal.textContent = draft?.refusal ?? "";
    if (draft !== undefined) textarea.value = draft.body;
    const active = document.activeElement;
    opener = active instanceof HTMLElement && section.contains(active) ? active : noteButton;
    form.hidden = false;
    formOpen = true;
    noteButton.setAttribute("aria-expanded", "true");
    form.scrollIntoView({ block: "nearest" });
    textarea.focus({ preventScroll: true });
  }
  function closeNote(restore: boolean): void {
    if (!formOpen) return;
    form.hidden = true;
    formOpen = false;
    refusal.textContent = "";
    noteButton.setAttribute("aria-expanded", "false");
    if (restore) (opener !== null && section.contains(opener) && !form.contains(opener) ? opener : noteButton).focus({ preventScroll: true });
    opener = null;
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const body = textarea.value.trim();
    if (body === "") {
      refusal.textContent = NOTE_REQUIRED;
      textarea.focus({ preventScroll: true });
      return;
    }
    const checked = form.querySelector<HTMLInputElement>('input[name="pin"]:checked');
    const sel = checked === null ? { type: "point" as const } : (choiceOf.get(checked) ?? null);
    const anchor = sel === null ? null : anchorOf(sel);
    const pinned = sel === null || anchor === null ? null
      : sel.type === "clip" ? (findItem(sel.track, sel.item)?.short ?? sel.item)
        : sel.type === "track" ? (noteTarget(anchor) ?? sel.track)
          : tc(anchor.start);
    textarea.value = "";
    closeNote(true);
    announce(pinned === null ? words.NOTE_ADDED_NOT_PINNED : words.notePinnedTo(pinned));
    emit("player:pin", { anchor, body } satisfies PlayerPinDetail);
  });

  // ---- The Inspector: the depth, one press away -------------------------------------------------------------------------
  function rows(pairs: readonly (readonly [string, string | Node] | null)[]): HTMLElement {
    return h("dl", { class: "player-record" }, pairs.map((pair) => (pair === null ? null : h("div", null, h("dt", null, pair[0]), h("dd", null, typeof pair[1] === "string" ? h("span", null, pair[1]) : pair[1])))));
  }
  function code(text: string): HTMLElement {
    return h("code", null, text);
  }
  function rangeText(range: { readonly start: number; readonly duration: number } | null, rate: number): string | null {
    return range === null ? null : words.rangeWords(range.start, range.duration, rate);
  }
  function drawInspector(): void {
    if (inspectorTab === null) return;
    const tab = inspectorTab;
    const m = model();
    const r = rangeOf();
    panel.replaceChildren();
    panel.setAttribute("aria-labelledby", `${pid}-tab-${tab}`);
    tabButtons.forEach((button, key) => button.setAttribute("aria-selected", String(key === tab)));
    if (tab === "timeline") {
      const picture = pictureTrack();
      const cuts = picture === null ? [] : picture.items.filter((item) => item.start > r.start && item.start < r.end).map((item) => words.cutAt(tc(item.start)));
      const info = m.info;
      panel.append(rows([
        [words.SCHEMA, code(m.schema)],
        [words.NAME, m.name || words.UNTITLED],
        [words.LENGTH, code(words.framesAt(m.duration, m.rate))],
        [words.STARTS_AT, code(words.startsAtWords(m.start, m.rate, words.timecode(m.start, m.rate)))],
        [words.RATE, words.framesASecond(m.rate)],
        options.range === null ? null : [words.SHOWN_HERE, span(r.start, r.end)],
        [words.TRACKS, m.tracks.map((track) => words.trackSummary(track.id, track.label, track.kind, track.items.filter((item) => item.kind === "clip").length)).join("; ") || words.NONE],
        [words.CUTS, cuts.join("; ") || words.NO_CUT],
        [words.MARKERS, words.markerCounts(m.lines.length, m.captions.length, m.markers.length - m.lines.length - m.captions.length)],
        m.windows.length === 0 ? null : [words.JOINS, m.windows.map((join) => words.joinMark(join.label, tc(join.at))).join("; ")],
        info.version === null ? null : [words.VERSION, info.version],
        info.production === null ? null : [words.PRODUCTION, code(info.production)],
        info.stage === null ? null : [words.STAGE, code(info.stage)],
        info.source === null ? null : [words.SOURCE_FILE, code(info.source)],
        info.documentSha256 === null ? null : [words.SOURCE_SHA256, code(info.documentSha256)],
        info.sourceDigest === null ? null : [words.SOURCE_DIGEST, code(info.sourceDigest)],
        info.profile === null ? null : [words.REVIEW_PROFILE, code(info.profile)],
        info.excerpt === null ? null : [words.EPISODE_FRAMES, code(words.excerptWords(info.excerpt.start, info.excerpt.end, info.excerpt.rate))],
        program?.mixed === true ? [words.MEDIA, words.mixedPicturePlays(program.url)] : null,
        m.unsupported.length === 0 ? null : [words.UNSUPPORTED, m.unsupported.map((entry) => words.unsupportedItem(entry.schema, entry.name, entry.where)).join("; ")],
      ]));
    } else if (tab === "selection") {
      const pairs: (readonly [string, string | Node] | null)[] = [];
      if (selection.type === "clip") {
        const item = findItem(selection.track, selection.item);
        if (item !== null) {
          pairs.push([words.SCHEMA, code(item.schema)], [words.NAME, item.name || words.UNTITLED], [words.TRACK, words.trackWords(item.track, item.trackLabel)]);
          pairs.push([words.IN_THE_TIMELINE, code(words.rangeWords(item.start, item.end - item.start, m.rate))], [words.TIMECODE, span(item.start, item.end)]);
          if (item.kind === "clip") {
            const source = rangeText(item.sourceRange, m.rate);
            if (source !== null) pairs.push([words.SOURCE_RANGE, code(source)]);
            for (const ref of item.refs) pairs.push([ref.key === item.key ? words.plays(ref.key) : ref.key, code(words.referenceWords(ref.schema || words.REFERENCE, ref.targetUrl, rangeText(ref.available, m.rate)))]);
            if (item.original !== null) {
              pairs.push([words.ORIGINAL_MEDIA, code(item.original.targetUrl)]);
              const original = rangeText(item.original.range, m.rate);
              if (original !== null) pairs.push([words.ORIGINAL_RANGE, code(original)]);
              if (item.original.track !== null) pairs.push([words.ORIGINAL_TRACK, code(item.original.track)]);
            }
            if (item.peaks !== null) pairs.push([words.PEAKS, words.peaksMeasured(item.peaks.length)]);
          }
        }
      } else if (selection.type === "track") {
        const track = trackById(selection.track);
        if (track !== null) {
          pairs.push([words.SCHEMA, code(track.schema || "Track.1")], [words.TRACK, `${words.trackWords(track.id, track.label)}${track.name !== "" && track.name !== track.id ? ` (${track.name})` : ""}`], [words.KIND, track.kind]);
          pairs.push([words.CLIPS, track.items.filter((item) => item.kind === "clip").map((item) => item.short).join("; ") || words.NONE], [words.LENGTH, code(words.framesAt(track.length, m.rate))]);
        }
      } else if (selection.type === "join") {
        const join = m.windows[selection.index];
        if (join !== undefined) pairs.push([words.JOIN, join.label], [words.AT, tc(join.at)], [words.WINDOW, span(join.start, join.start + join.duration)]);
      } else {
        const moment = selectionRange(selection);
        pairs.push([words.MOMENT, moment.end > moment.start + 1 ? span(moment.start, moment.end) : tc(moment.start)], [words.FRAME, code(words.frameIn(moment.start, m.start + moment.start))]);
        const under = shotAt(moment.start);
        if (under !== null) pairs.push([words.SHOT, under.desc !== "" ? `${under.short}, ${under.desc}` : under.short]);
        const line = lineAt(moment.start);
        if (line !== null) pairs.push([words.LINE, line.text !== "" ? `${line.label}: ${line.text}` : line.label]);
      }
      panel.append(rows(pairs), h("p", { class: "player-panel-label" }, words.ANCHOR_LABEL), h("pre", { class: "player-json" }, code(JSON.stringify(anchorOf(selection), null, 2))));
    } else if (tab === "markers") {
      if (m.markers.length === 0) panel.append(h("p", null, words.NO_MARKERS));
      else panel.append(h("ol", { class: "player-marker-list" }, m.markers.map((marker) => h(
        "li",
        null,
        h("p", { class: "player-marker-head" }, h("strong", null, marker.kind === "caption" ? words.CAPTION : marker.label), " ", h("span", { class: "player-marker-time" }, marker.end > marker.start + 1 ? span(marker.start, marker.end) : tc(marker.start))),
        marker.comment !== "" ? h("p", { class: "player-marker-text" }, marker.comment.replace(/\s+/g, " ")) : null,
        h("p", { class: "player-marker-meta" }, code(marker.schema), ` ${marker.name !== "" ? `${marker.name}, ` : ""}${words.colourWords(marker.color)}`),
      ))));
    } else if (program === null) {
      panel.append(whole === null ? h("p", null, words.NO_PICTURE_NAMED) : rows([[words.PLAYS, code(whole.url)]]));
    } else {
      const p = program;
      const pairs: (readonly [string, string | Node] | null)[] = [
        [words.PLAYS, code(p.url)],
        [words.REFERENCE, code(words.programReference(p.ref.schema || "ExternalReference.1", p.key, rangeText(p.ref.available, m.rate)))],
        p.keys.length > 1 ? [words.REFERENCES, p.keys.join("; ")] : null,
        p.mixed ? [words.NOTE, words.mixedOtherFiles(p.url)] : null,
      ];
      // What the review media record holds about the file, when the timeline carries it (L-F 6.3).
      const facts = p.ref.facts;
      if (facts !== null) {
        if (facts.digest !== null) pairs.push([words.DIGEST, code(facts.digest)]);
        if (facts.bytes !== null) pairs.push([words.SIZE, words.bytesWords(facts.bytes)]);
        if (facts.mediaType !== null) pairs.push([words.TYPE, code(facts.mediaType)]);
        if (facts.frames !== null) pairs.push([words.FRAMES, code(words.framesAt(facts.frames, facts.rate ?? m.rate))]);
        if (facts.keyframeInterval !== null) pairs.push([words.KEY_FRAMES, words.keyFrameEvery(facts.keyframeInterval)]);
      }
      panel.append(rows(pairs));
    }
  }
  function openInspector(tab: PlayerInspectorTab | false): void {
    if (tab === false) {
      inspector.hidden = true;
      inspectorTab = null;
      inspectorButton.setAttribute("aria-expanded", "false");
      return;
    }
    inspectorTab = tab;
    inspector.hidden = false;
    inspectorButton.setAttribute("aria-expanded", "true");
    drawInspector();
  }

  // ---- Input: presses and the keyboard map (otio-player.js:1291-1343) ---------------------------------------------------
  section.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("button") : null;
    if (target === null || !section.contains(target)) return;
    const version = target.getAttribute("data-version");
    if (version !== null) {
      showVersion(Number(version));
      return;
    }
    const what = target.getAttribute("data-player") ?? "";
    if (what === "play") toggle();
    else if (what === "prev") seek(frame - 1);
    else if (what === "next") seek(frame + 1);
    else if (what === "note") {
      if (formOpen) closeNote(true);
      else openNote();
    } else if (what === "cancel-note") {
      // Cancel drops the note: its words and its pin choice go back to what the form was rendered with, so it stops holding a live refresh.
      textarea.value = textarea.defaultValue;
      for (const radio of Array.from(form.querySelectorAll<HTMLInputElement>('input[name="pin"]'))) radio.checked = radio.defaultChecked;
      closeNote(true);
    } else if (what === "inspector") {
      if (inspector.hidden) {
        openInspector(inspectorTab ?? "timeline");
        inspector.scrollIntoView({ block: "nearest" });
      } else openInspector(false);
    } else if (what === "back") showVersion(current);
    else if (what === "clip") {
      const item = itemOf.get(target);
      if (item !== undefined) selectItem(item);
    } else if (what.startsWith("track:")) {
      const id = what.slice(6);
      if (trackById(id) !== null) choose({ type: "track", track: id }, true);
    } else if (what === "note-pin") {
      const pin = pinOf.get(target);
      if (pin !== undefined) {
        selectAnchor(pin.anchor);
        announce(noteLabel(pin));
      }
    } else if (what === "marker" || what === "cue") {
      const marker = markerOf.get(target);
      if (marker !== undefined) {
        clearSelection(true);
        seek(marker.start);
      }
    } else if (what === "join") selectJoin(Number(target.getAttribute("data-join")));
    else if (what === "loop") {
      const index = rowJoin();
      if (index !== null && looping === index) stopLoop();
      else if (index !== null) loopJoin(index);
    } else if (what === "side") {
      if (side !== null) closeSide();
      else openSide();
    } else if (what.startsWith("tab:")) {
      const tab = TABS.find(([key]) => key === what.slice(4));
      if (tab !== undefined) openInspector(tab[0]);
    } else if (what === "grade:as-cut") setGrade("AS_CUT");
    else if (what === "grade:graded") setGrade("GRADED");
  });
  function toggle(): void {
    if (intent !== null) pause();
    else play();
  }
  scrub.addEventListener("input", () => seek(Number(scrub.value)));
  section.addEventListener("keydown", (event) => {
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target === null) return;
    const key = event.key;
    if (key === "Escape") {
      if (formOpen && (form.contains(target) || !isTextField(target))) {
        event.preventDefault();
        closeNote(true);
        return;
      }
      if (!isTextField(target) && clearSelection(false)) event.preventDefault();
      return;
    }
    if (isTextField(target) || event.altKey || event.ctrlKey || event.metaKey) return;
    if (key === "k" || key === "K") {
      event.preventDefault();
      toggle();
      return;
    }
    const inTrack = target.closest(".player-track") !== null;
    const inTransport = target.closest(".player-transport") !== null;
    if (target.getAttribute("role") === "tab" && (key === "ArrowLeft" || key === "ArrowRight" || key === "Home" || key === "End")) {
      event.preventDefault();
      const order = TABS.map(([tab]) => tab);
      const at = inspectorTab === null ? 0 : order.indexOf(inspectorTab);
      const next = order[key === "Home" ? 0 : key === "End" ? order.length - 1 : (at + (key === "ArrowRight" ? 1 : -1) + order.length) % order.length];
      if (next !== undefined) {
        openInspector(next);
        tabButtons.get(next)?.focus();
      }
      return;
    }
    if (target === scrub) return;
    if (key === "ArrowLeft" || key === "ArrowRight") {
      const delta = key === "ArrowRight" ? 1 : -1;
      if (inTrack && event.shiftKey) {
        event.preventDefault();
        extend(delta);
        return;
      }
      if (inTrack || inTransport) {
        event.preventDefault();
        seek(frame + delta);
      }
      return;
    }
    if ((key === "Home" || key === "End") && inTrack) {
      event.preventDefault();
      const r = rangeOf();
      seek(key === "Home" ? r.start : r.end - 1);
      return;
    }
    if (key === "Enter" && target.classList.contains("player-track")) {
      event.preventDefault();
      openNote();
    }
  });

  const observer = new ResizeObserver(() => {
    if (resizeFrame !== null) return;
    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = null;
      const width = section.clientWidth;
      if (destroyed || Math.abs(width - lastWidth) < 1) return;
      lastWidth = width;
      drawTimeline();
    });
  });

  // ---- Start ------------------------------------------------------------------------------------------------------------
  const first = rangeOf();
  load(options.frame !== null && Number.isFinite(options.frame) ? Math.round(options.frame) : first.start);
  drawBar();
  drawCues();
  lastWidth = section.clientWidth;
  drawTimeline();
  if (inspectorTab !== null) openInspector(inspectorTab);
  drawShot();
  drawJoinRow();
  observer.observe(section);

  return {
    element: section,
    play,
    pause,
    seek,
    select: selectAnchor,
    showVersion,
    playRange,
    openInspector,
    openNote,
    setNotes(list: readonly PlayerNote[]): void {
      notes = list;
      drawTimeline();
      if (inspectorTab !== null) drawInspector();
    },
    loopJoin,
    stopLoop,
    state(): PlayerStateView {
      const r = rangeOf();
      return {
        id: options.id, state: phase, focus, version: shown, current, frame, timecode: tc(frame), playing: phase === "playing",
        selection: selection.type === "point" ? null : anchorOf(selection), inspector: inspectorTab, range: { start: r.start, end: r.end },
        media: currentFile(), layout, looping, side: side?.version ?? null,
      };
    },
    destroy(): void {
      if (destroyed) return;
      if (intent !== null) stopPlayback(false);
      destroyed = true;
      observer.disconnect();
      stopClock();
      clearStill();
      if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
      for (const media of [video, sideVideo]) {
        media.pause();
        media.removeAttribute("src");
        media.load();
      }
      section.remove();
    },
  };
}
