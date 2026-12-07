/**
 * Reading an OpenTimelineIO timeline for the player (otio-player.js:97-220): its tracks with their clips and gaps, its
 * markers by `metadata.backlot.kind`, the windows at its joins, and the file its picture plays. A review timeline (L-F
 * section 5.2) names each item in `metadata.backlot.item`, each marker's words in `metadata.backlot.label` and each
 * track by its source id; a timeline without them is read the mock's way, from the names. Every time is read in frames
 * at the timeline's rate. The JSON is untrusted: a value of the wrong type is read as absent, never trusted.
 */

import { CLIP, IN_THE_STACK, lineLabel, MARKER, onTrackAt, PICTURE, sentenceCase, shotSound, SOUND, UNKNOWN_SCHEMA, UNSUPPORTED_ITEM } from "./words.ts";

export type PlayerTrackKind = "Video" | "Audio";

/** A range in frames at the timeline's rate. */
export interface PlayerFrameRange {
  readonly start: number;
  readonly duration: number;
}

/**
 * What the review media record holds about one file (L-F 10.1 `outputs.proxies`, with `outputs.rate`), when the timeline
 * carries it in the reference's `metadata.backlot`. A fact the timeline does not carry is null.
 */
export interface PlayerMediaFacts {
  readonly digest: string | null;
  readonly bytes: number | null;
  readonly mediaType: string | null;
  readonly frames: number | null;
  readonly rate: number | null;
  readonly keyframeInterval: number | null;
}

/** One of a clip's media references, by its key (`DEFAULT_MEDIA`, `AS_CUT`, `GRADED`). */
export interface PlayerReference {
  readonly key: string;
  readonly schema: string;
  readonly targetUrl: string;
  readonly available: PlayerFrameRange | null;
  readonly facts: PlayerMediaFacts | null;
}

/** Where a clip's picture or sound came from: shown in the Inspector, never fetched. */
export interface PlayerOriginal {
  readonly targetUrl: string;
  readonly range: PlayerFrameRange | null;
  readonly track: string | null;
}

interface PlayerItemBase {
  readonly schema: string;
  readonly name: string;
  /** The item's id: `metadata.backlot.item.id`, or the clip's name. */
  readonly item: string;
  /** The item's label: `metadata.backlot.item.label`, or the short name the mock reads from the clip's name. */
  readonly short: string;
  readonly desc: string;
  readonly track: string;
  readonly trackLabel: string;
  readonly trackKind: PlayerTrackKind;
  readonly start: number;
  readonly end: number;
}

export interface PlayerClip extends PlayerItemBase {
  readonly kind: "clip";
  /** A narration line's number read from a clip name, such as `SHOT-B078`, or null. */
  readonly line: number | null;
  readonly sourceRange: PlayerFrameRange | null;
  readonly refs: readonly PlayerReference[];
  /** The active reference's key. */
  readonly key: string;
  readonly peaks: readonly number[] | null;
  readonly original: PlayerOriginal | null;
}

export interface PlayerUnsupported extends PlayerItemBase {
  readonly kind: "unsupported";
}

export type PlayerItem = PlayerClip | PlayerUnsupported;

export interface PlayerTrack {
  readonly id: string;
  readonly kind: PlayerTrackKind;
  readonly label: string;
  readonly name: string;
  readonly schema: string;
  readonly items: readonly PlayerItem[];
  readonly length: number;
}

export interface PlayerMarker {
  readonly schema: string;
  readonly name: string;
  readonly color: string;
  /** `metadata.backlot.kind`: `line`, `caption`, or another kind the player lists only in the Inspector. */
  readonly kind: string;
  readonly comment: string;
  readonly label: string;
  readonly start: number;
  readonly end: number;
}

/** A window at a join (L-F 5.2 `metadata.backlot.windows`): the cut at `at`, cut from the review copy as its own clip. */
export interface PlayerWindow {
  readonly at: number;
  readonly before: string;
  readonly after: string;
  readonly label: string;
  readonly start: number;
  readonly duration: number;
  readonly targetUrl: string;
}

export interface PlayerUnsupportedEntry {
  readonly schema: string;
  readonly name: string;
  readonly where: string;
}

/**
 * What a timeline says about itself in `metadata.backlot`, for the Inspector: a review timeline's production, stage,
 * version, source digest and profile (L-F 5.2), or the mock's source file, its digest and the episode frames it excerpts.
 */
export interface PlayerTimelineInfo {
  readonly version: string | null;
  readonly production: string | null;
  readonly stage: string | null;
  readonly source: string | null;
  readonly documentSha256: string | null;
  readonly sourceDigest: string | null;
  readonly profile: string | null;
  readonly excerpt: { readonly start: number; readonly end: number; readonly rate: number } | null;
}

export interface PlayerTimelineModel {
  readonly schema: string;
  readonly name: string;
  /** Frames a second, read from the timeline's own times. */
  readonly rate: number;
  /** The timeline's global start, in frames: the timecode shown adds it. */
  readonly start: number;
  readonly info: PlayerTimelineInfo;
  readonly tracks: readonly PlayerTrack[];
  /** Every marker, in time order. */
  readonly markers: readonly PlayerMarker[];
  readonly lines: readonly PlayerMarker[];
  readonly captions: readonly PlayerMarker[];
  readonly windows: readonly PlayerWindow[];
  readonly unsupported: readonly PlayerUnsupportedEntry[];
  /** The longest track, or the stack's own range when it is longer (a timeline with no clips states its length there), at least one frame. */
  readonly duration: number;
}

/** The file the player plays: the active reference of the first clip of the first Video track. */
export interface PlayerProgram {
  readonly clip: PlayerClip;
  readonly key: string;
  readonly url: string;
  readonly ref: PlayerReference;
  /** True when another clip's active reference names another file. */
  readonly mixed: boolean;
  readonly keys: readonly string[];
  /** True when the program is sound with no picture: no Video track has a clip with media. */
  readonly audioOnly: boolean;
}

type Json = Readonly<Record<string, unknown>>;

function record(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
}

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function wholeAtLeast(value: unknown, least: number): number | null {
  const n = finite(value);
  return n !== null && Number.isInteger(n) && n >= least ? n : null;
}

function backlot(metadata: unknown): Json {
  return record(record(metadata)?.backlot) ?? {};
}

/** A RationalTime in frames at `rate` (otio-player.js:62-65). */
function framesOf(time: unknown, rate: number): number {
  const t = record(time);
  const value = finite(t?.value);
  if (value === null) return 0;
  const own = finite(t?.rate);
  return Math.round((value * rate) / (own !== null && own > 0 ? own : rate));
}

function rangeOf(range: unknown, rate: number): PlayerFrameRange | null {
  const r = record(range);
  if (r === null) return null;
  return { start: framesOf(r.start_time, rate), duration: Math.max(0, framesOf(r.duration, rate)) };
}

/**
 * The timeline's rate: its global start time's, or else the first rate any of its times states. A review timeline has no
 * global start, and every time it holds is at the source's rate.
 */
function rateOf(otio: Json): number {
  const start = finite(record(otio.global_start_time)?.rate);
  if (start !== null && start > 0) return start;
  const found = firstRate(otio.tracks, 0);
  if (found === null) throw new Error("This timeline states no frame rate.");
  return found;
}

function firstRate(value: unknown, depth: number): number | null {
  if (depth > 12) return null;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = firstRate(entry, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }
  const node = record(value);
  if (node === null) return null;
  if (/^RationalTime\./.test(text(node.OTIO_SCHEMA))) {
    const rate = finite(node.rate);
    return rate !== null && rate > 0 ? rate : null;
  }
  for (const key of Object.keys(node)) {
    if (key === "metadata") continue;
    const found = firstRate(node[key], depth + 1);
    if (found !== null) return found;
  }
  return null;
}

function factsOf(metadata: unknown): PlayerMediaFacts | null {
  const md = backlot(metadata);
  const facts: PlayerMediaFacts = {
    digest: text(md.digest) || null,
    bytes: wholeAtLeast(md.bytes, 0),
    mediaType: text(md.mediaType) || null,
    frames: wholeAtLeast(md.frames, 0),
    rate: finite(md.rate),
    keyframeInterval: wholeAtLeast(md.keyframeInterval, 1),
  };
  return Object.values(facts).some((value) => value !== null) ? facts : null;
}

function referencesOf(clip: Json, rate: number): PlayerReference[] {
  const read = (key: string, value: unknown): PlayerReference => {
    const ref = record(value) ?? {};
    return { key, schema: text(ref.OTIO_SCHEMA), targetUrl: text(ref.target_url), available: rangeOf(ref.available_range, rate), facts: factsOf(ref.metadata) };
  };
  const keyed = record(clip.media_references);
  if (keyed !== null) return Object.keys(keyed).map((key) => read(key, keyed[key]));
  if (record(clip.media_reference) !== null) return [read("DEFAULT_MEDIA", clip.media_reference)];
  return [];
}

/**
 * A clip's id, label and description. A review clip names them in `metadata.backlot.item` and its name is
 * `label: description`; any other clip is read from its name the mock's way (otio-player.js:109-122).
 */
function namesOf(name: string, kind: PlayerTrackKind, trackLabel: string, md: Json): { readonly item: string; readonly short: string; readonly desc: string; readonly line: number | null } {
  const item = record(md.item);
  const id = text(item?.id);
  const label = text(item?.label);
  if (id !== "" && label !== "") {
    return { item: id, short: label, desc: name.startsWith(`${label}: `) ? name.slice(label.length + 2) : "", line: null };
  }
  const cut = name.indexOf(": ");
  const head = cut >= 0 ? name.slice(0, cut) : name;
  const desc = cut >= 0 ? name.slice(cut + 2) : "";
  const shot = /SH\d{2,4}(?:-P\d+)?/.exec(head);
  const line = /(?:^|-)B(\d{2,4})(?:-|$)/.exec(head);
  const role = trackLabel.toLowerCase();
  if (kind === "Video") return { item: name, short: shot ? shot[0] : head || CLIP, desc, line: null };
  if (line !== null && shot === null) return { item: name, short: lineLabel(Number(line[1])), desc, line: Number(line[1]) };
  if (/music|score/.test(role)) return { item: name, short: sentenceCase(trackLabel), desc, line: null };
  if (shot !== null) return { item: name, short: shotSound(shot[0]), desc, line: null };
  return { item: name, short: head || sentenceCase(trackLabel) || CLIP, desc, line: null };
}

function readMarker(value: unknown, rate: number, offset: number): PlayerMarker {
  const m = record(value) ?? {};
  const range = record(m.marked_range);
  const md = backlot(m.metadata);
  const kind = text(md.kind);
  const name = text(m.name);
  const number = /\bB(\d{2,4})\b/.exec(name);
  const start = framesOf(range?.start_time, rate) + offset;
  return {
    schema: text(m.OTIO_SCHEMA) || "Marker.2",
    name,
    color: text(m.color),
    kind,
    comment: text(m.comment),
    label: text(md.label) || (kind === "line" && number !== null ? lineLabel(Number(number[1])) : name || MARKER),
    start,
    end: start + Math.max(0, framesOf(range?.duration, rate)),
  };
}

function readWindow(value: unknown): PlayerWindow | null {
  const w = record(value);
  if (w === null) return null;
  const at = wholeAtLeast(w.at, 0);
  const start = wholeAtLeast(w.start, 0);
  const duration = wholeAtLeast(w.duration, 1);
  const before = text(w.before);
  const after = text(w.after);
  const label = text(w.label);
  const targetUrl = text(w.target_url);
  if (at === null || start === null || duration === null || before === "" || after === "" || label === "" || targetUrl === "") return null;
  return { at, before, after, label, start, duration, targetUrl };
}

function infoOf(md: Json): PlayerTimelineInfo {
  const asText = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : finite(value) === null ? null : String(value));
  const excerpt = record(md.excerpt);
  const start = finite(excerpt?.start);
  const end = finite(excerpt?.end);
  const rate = finite(excerpt?.rate);
  return {
    version: asText(md.version),
    production: asText(md.production),
    stage: asText(md.stage),
    source: asText(md.source),
    documentSha256: asText(md.documentSha256),
    sourceDigest: asText(md.sourceDigest),
    profile: asText(md.profile),
    excerpt: start !== null && end !== null && rate !== null ? { start, end, rate } : null,
  };
}

/** Reads a parsed OpenTimelineIO document. Anything that is not a `Timeline` is refused with an error. */
export function readTimeline(json: unknown): PlayerTimelineModel {
  const otio = record(json);
  if (otio === null || !/^Timeline\./.test(text(otio.OTIO_SCHEMA))) throw new Error("This file is not an OpenTimelineIO timeline.");
  const rate = rateOf(otio);
  const stack = record(otio.tracks) ?? {};
  const globalStart = record(otio.global_start_time);
  const tracks: PlayerTrack[] = [];
  const markers: PlayerMarker[] = [];
  const unsupported: PlayerUnsupportedEntry[] = [];
  const ids = new Set<string>();
  const counted = { Video: 0, Audio: 0 };

  for (const child of list(stack.children)) {
    const track = record(child);
    const schema = text(track?.OTIO_SCHEMA) || UNKNOWN_SCHEMA;
    if (track === null || !/^Track\./.test(schema)) {
      unsupported.push({ schema, name: text(track?.name), where: IN_THE_STACK });
      continue;
    }
    const kind: PlayerTrackKind = track.kind === "Audio" ? "Audio" : "Video";
    const name = text(track.name);
    const md = backlot(track.metadata);
    const named = text(md.label);
    // A review track's name is its source id; any other track is counted, V1 and A1 first, as the mock counts them.
    let id = named !== "" && name !== "" && !ids.has(name) ? name : "";
    while (id === "" || ids.has(id)) {
      counted[kind] += 1;
      id = `${kind === "Video" ? "V" : "A"}${counted[kind]}`;
    }
    ids.add(id);
    const label = named || (name !== "" && !/^[VA]\d+$/.test(name) ? name : kind === "Video" ? PICTURE : SOUND);
    const items: PlayerItem[] = [];
    let at = 0;
    for (const entry of list(track.children)) {
      const item = record(entry);
      const itemSchema = text(item?.OTIO_SCHEMA) || UNKNOWN_SCHEMA;
      const family = itemSchema.split(".")[0];
      let length = item === null ? 0 : Math.max(0, framesOf(record(item.source_range)?.duration, rate));
      if (item !== null && family === "Clip") {
        const refs = referencesOf(item, rate);
        // A clip with keyed references plays its active one; a clip with a single reference plays DEFAULT_MEDIA.
        const key = (record(item.media_references) !== null ? text(item.active_media_reference_key) : "") || "DEFAULT_MEDIA";
        const sourceRange = rangeOf(item.source_range, rate);
        if (sourceRange === null) length = refs.find((ref) => ref.key === key)?.available?.duration ?? 0;
        const itemMd = backlot(item.metadata);
        const clipName = text(item.name);
        const names = namesOf(clipName, kind, label, itemMd);
        const source = record(itemMd.source);
        const peaks = list(itemMd.peaks);
        items.push({
          kind: "clip", schema: itemSchema, name: clipName, item: names.item, short: names.short, desc: names.desc, line: names.line,
          track: id, trackLabel: label, trackKind: kind, start: at, end: at + length, sourceRange, refs, key,
          peaks: peaks.length > 0 && peaks.every((peak): peak is number => finite(peak) !== null) ? peaks : null,
          original: source === null ? null : { targetUrl: text(source.target_url), range: rangeOf(source.source_range, rate), track: text(source.track) || null },
        });
        const offset = at - (sourceRange?.start ?? 0);
        for (const marker of list(item.markers)) markers.push(readMarker(marker, rate, offset));
      } else if (family !== "Gap") {
        const itemName = text(item?.name);
        items.push({ kind: "unsupported", schema: itemSchema, name: itemName, item: itemName, short: UNSUPPORTED_ITEM, desc: "", track: id, trackLabel: label, trackKind: kind, start: at, end: at + length });
        unsupported.push({ schema: itemSchema, name: itemName, where: onTrackAt(id, at) });
      }
      at += length;
    }
    tracks.push({ id, kind, label, name, schema, items, length: at });
  }

  for (const marker of list(stack.markers)) markers.push(readMarker(marker, rate, 0));
  markers.sort((a, b) => a.start - b.start);
  const windows: PlayerWindow[] = [];
  for (const entry of list(backlot(stack.metadata).windows)) {
    const join = readWindow(entry);
    if (join !== null) windows.push(join);
  }
  windows.sort((a, b) => a.at - b.at);

  return {
    schema: text(otio.OTIO_SCHEMA),
    name: text(otio.name),
    rate,
    start: globalStart === null ? 0 : framesOf(globalStart, rate),
    info: infoOf(backlot(otio.metadata)),
    tracks,
    markers,
    lines: markers.filter((marker) => marker.kind === "line"),
    captions: markers.filter((marker) => marker.kind === "caption"),
    windows,
    unsupported,
    duration: Math.max(1, rangeOf(stack.source_range, rate)?.duration ?? 0, ...tracks.map((track) => track.length)),
  };
}

/**
 * The program file (otio-player.js:191-215): the active reference of the first clip with media on the first Video
 * track, or on any track when no Video track has one. `key` chooses another reference of that clip when it has one
 * (the grade's `AS_CUT` and `GRADED`).
 */
export function programOf(model: PlayerTimelineModel, key: string | null): PlayerProgram | null {
  const withMedia = (track: PlayerTrack): PlayerClip | null => track.items.find((item): item is PlayerClip => item.kind === "clip" && item.refs.length > 0) ?? null;
  const picture = model.tracks.find((track) => track.kind === "Video");
  let first = picture === undefined ? null : withMedia(picture);
  if (first === null) {
    for (const track of model.tracks) {
      first = withMedia(track);
      if (first !== null) break;
    }
  }
  if (first === null) return null;
  const clip = first;
  const chosenKey = key !== null && clip.refs.some((ref) => ref.key === key) ? key : clip.key;
  const ref = clip.refs.find((candidate) => candidate.key === chosenKey) ?? clip.refs[0];
  if (ref === undefined) return null;
  const url = ref.targetUrl;
  let mixed = false;
  for (const track of model.tracks) {
    for (const item of track.items) {
      if (item.kind !== "clip" || item.refs.length === 0) continue;
      const k = item === clip ? chosenKey : item.key;
      const active = item.refs.find((candidate) => candidate.key === k) ?? item.refs[0];
      if ((active?.targetUrl ?? "") !== url) mixed = true;
    }
  }
  return { clip, key: ref.key, url, ref, mixed, keys: clip.refs.map((candidate) => candidate.key), audioOnly: clip.trackKind === "Audio" };
}
