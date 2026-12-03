/**
 * Every word the player shows: the approved mock's (docs/plans/identity/otio-player.js), kept exactly, and the words L-F
 * section 6.6 adds for the waiting state and the joins. A sentence that carries a value is a function of that value. The
 * player counts frames and bytes and writes timecode itself; it formats no money and no date.
 */

/** HH:MM:SS:FF at a whole number of frames a second (otio-player.js:67-72). */
export function timecode(frame: number, rate: number): string {
  const fps = Math.max(1, Math.round(rate));
  const f = Math.max(0, Math.floor(frame));
  const s = Math.floor(f / fps);
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60, f % fps].map((n) => String(n).padStart(2, "0")).join(":");
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The first letter capitalised and the rest in lower case: "Music" from "music", "Green" from "GREEN". */
export function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();
}

/** Text with its whitespace folded and a full stop added when it ends without one. */
export function sentence(text: string): string {
  const folded = text.replace(/\s+/g, " ").trim();
  return folded !== "" && !/[.!?]$/.test(folded) ? `${folded}.` : folded;
}

/** A version's label inside a sentence: "version 2" for "Version 2". */
function inSentence(label: string): string {
  return label.replace(/^Version/, "version");
}

// ---- Reading a timeline ----------------------------------------------------------------------------------------------
export const PICTURE = "Picture";
export const SOUND = "Sound";
export const CLIP = "Clip";
export const MARKER = "Marker";
export const UNKNOWN_SCHEMA = "Unknown";
export const UNSUPPORTED_ITEM = "Unsupported item";
export const IN_THE_STACK = "in the stack";
export function onTrackAt(track: string, frame: number): string {
  return `on ${track} at ${frame}`;
}
export function lineLabel(n: number): string {
  return `Line ${n}`;
}
export function shotSound(shot: string): string {
  return `${shot} sound`;
}

// ---- The bar ----------------------------------------------------------------------------------------------------------
export const VERSION = "Version";
export const INSPECTOR = "Inspector";
export const AS_CUT = "As cut";
export const GRADED = "Graded";
export const SHOWING_GRADED = "Showing the graded picture";
export const SHOWING_AS_CUT = "Showing the picture as cut";
export function showing(label: string): string {
  return `Showing ${inSentence(label)}`;
}
export function backTo(label: string): string {
  return `Back to ${inSentence(label)}`;
}
export function playerName(title: string, label: string): string {
  return `Player: ${title}, ${inSentence(label)}`;
}
export function inspectorName(title: string): string {
  return `Inspector: ${title}`;
}

// ---- The picture and the waiting state (L-F 6.4) ---------------------------------------------------------------------
export const LOADING_PICTURE = "Loading picture";
export const PICTURE_DID_NOT_LOAD = "This picture did not load.";
export const NO_PICTURE_FILE = "No picture file in this timeline.";
export const STARTING_PLAYBACK = "Starting playback";
export const WAITING_FOR_PICTURE = "Waiting for the picture";
export const STILL_WAITING = "Still waiting for the picture. Check your connection.";
export const PLAYBACK_DID_NOT_START = "Playback did not start. Press Play again.";
export function playingFrom(tc: string): string {
  return `Playing from ${tc}`;
}
export function pausedAt(tc: string): string {
  return `Paused at ${tc}`;
}

// ---- The transport ----------------------------------------------------------------------------------------------------
export const PLAYBACK = "Playback";
export const PREVIOUS = "Previous";
export const NEXT = "Next";
export const FRAME_WORD = " frame";
export const PLAY = "Play";
export const PAUSE = "Pause";
export const TIMECODE = "Timecode";
export const POSITION = "Position";
export const ADD_NOTE = "Add note";

// ---- Joins: the loop and side by side (L-F 6.5) ----------------------------------------------------------------------
export const JOIN = "Join";
export const JOINS = "Joins";
export const AT = "At";
export const WINDOW = "Window";
export const LOOP_THIS_JOIN = "Loop this join";
export const STOP_LOOPING = "Stop looping";
export const ONE_AT_A_TIME = "One at a time";
export function loopingJoin(before: string, after: string): string {
  return `Looping the join from ${before} to ${after}`;
}
export function selectedJoin(before: string, after: string): string {
  return `Selected the join from ${before} to ${after}`;
}
export function sideBySideWith(version: number): string {
  return `Side by side with version ${version}`;
}
export function noJoinHere(version: number): string {
  return `Version ${version} has no join here.`;
}
/** A join's mark, in words: "Join shot-a to shot-b, 00:00:10:00". */
export function joinMark(label: string, tc: string): string {
  return `Join ${label}, ${tc}`;
}

// ---- The timeline -----------------------------------------------------------------------------------------------------
export const TIMELINE = "Timeline";
export const NOTES_ON_THE_TIMELINE = "Notes on the timeline";
export const NOTES = "Notes";
export const LINES = "Lines";
export const CAPTIONS = "Captions";
export const CAPTION = "Caption";
export const SELECTION_CLEARED = "Selection cleared";
export function timelineName(rate: number): string {
  return `Timeline, ${Math.round(rate)} frames a second`;
}
export function trackName(id: string, label: string, clips: number): string {
  return `${id}, ${label}, ${plural(clips, "clip", "clips")}`;
}
/** A span of frames: "00:00:05:04 to 00:00:07:07". */
export function spanWords(from: string, to: string): string {
  return `${from} to ${to}`;
}
export function trackWords(id: string, label: string): string {
  return `${id} ${label}`;
}
export function selected(what: string): string {
  return `Selected ${what}`;
}
export function markerAt(tc: string): string {
  return ` At ${tc}.`;
}
export function markerAtBrief(tc: string): string {
  return `, at ${tc}`;
}
export function captionAt(tc: string): string {
  return ` Caption at ${tc}.`;
}

// ---- Notes on the timeline: the stamps are the note card's (W1 stage/notes.ts) ----------------------------------------
export const NOTE_OPEN = "Open";
export const NOTE_SENT = "Sent";
export const NOTE_WITHDRAWN = "Withdrawn";
export const NOTE_ANSWERED = "Answered";
export const NOTE_ADDRESSED = "Addressed";
export function addressedIn(version: number): string {
  return `Addressed in version ${version}`;
}
export function noteOn(where: string): string {
  return `Note on ${where}`;
}
export function noteAt(tc: string): string {
  return `Note at ${tc}`;
}

// ---- The note form ----------------------------------------------------------------------------------------------------
export const ADD_A_NOTE = "Add a note";
export const PIN_IT_TO = "Pin it to";
export const WHAT_SHOULD_CHANGE = "What should change?";
export const NOTE_HINT = "Say it in your own words. The agents make the change and bring back a new version.";
export const PIN_NOTE = "Pin note";
export const CANCEL = "Cancel";
export const THIS_MOMENT = "This moment";
export const THIS_SHOT = "This shot";
export const THIS_TRACK = "This track";
export const NOT_PINNED = "Not pinned";
export const NOTE_ADDED_NOT_PINNED = "Note added, not pinned";
export function notePinnedTo(what: string): string {
  return `Note pinned to ${what}`;
}

// ---- The shot, on Shot review (the mock's shot aside) -----------------------------------------------------------------
export const SELECT_A_CLIP = "Select a clip in the timeline to see what its shot has to show.";
export const SHOT_WITHOUT_DESCRIPTION = "This shot has no description.";
export function whatTheShotHasToShow(label: string): string {
  return `${label}: what the shot has to show`;
}

// ---- The Inspector ----------------------------------------------------------------------------------------------------
export const SELECTION = "Selection";
export const MARKERS = "Markers";
export const MEDIA = "Media";
export const NONE = "None";
export const UNTITLED = "Untitled";
export const SCHEMA = "Schema";
export const NAME = "Name";
export const LENGTH = "Length";
export const STARTS_AT = "Starts at";
export const RATE = "Rate";
export const SHOWN_HERE = "Shown here";
export const TRACKS = "Tracks";
export const CUTS = "Cuts";
export const NO_CUT = "No cut in this passage";
export const PRODUCTION = "Production";
export const STAGE = "Stage";
export const SOURCE_FILE = "Source file";
export const SOURCE_SHA256 = "Source SHA-256";
export const SOURCE_DIGEST = "Source digest";
export const REVIEW_PROFILE = "Review profile";
export const EPISODE_FRAMES = "Episode frames";
export const UNSUPPORTED = "Unsupported";
export const TRACK = "Track";
export const IN_THE_TIMELINE = "In the timeline";
export const SOURCE_RANGE = "Source range";
export const REFERENCE = "Reference";
export const ORIGINAL_MEDIA = "Original media";
export const ORIGINAL_RANGE = "Original range";
export const ORIGINAL_TRACK = "Original track";
export const PEAKS = "Peaks";
export const KIND = "Kind";
export const CLIPS = "Clips";
export const MOMENT = "Moment";
export const FRAME = "Frame";
export const SHOT = "Shot";
export const LINE = "Line";
export const ANCHOR_LABEL = "A note pinned here carries this anchor";
export const NO_MARKERS = "This timeline has no markers.";
export const NO_PICTURE_NAMED = "This timeline names no picture file.";
export const PLAYS = "Plays";
export const REFERENCES = "References";
export const NOTE = "Note";
export const DIGEST = "Digest";
export const SIZE = "Size";
export const TYPE = "Type";
export const FRAMES = "Frames";
export const KEY_FRAMES = "Key frames";
export function framesASecond(rate: number): string {
  return `${Math.round(rate)} frames a second`;
}
export function trackSummary(id: string, label: string, kind: string, clips: number): string {
  return `${id} ${label} (${kind}, ${plural(clips, "clip", "clips")})`;
}
export function cutAt(tc: string): string {
  return `Cut at ${tc}`;
}
export function markerCounts(lines: number, captions: number, others: number): string {
  const counted = `${plural(lines, "line", "lines")}, ${plural(captions, "caption", "captions")}`;
  return others > 0 ? `${counted}, ${plural(others, "other", "others")}` : counted;
}
export function mixedPicturePlays(url: string): string {
  return `Mixed media references: the picture plays ${url}.`;
}
export function mixedOtherFiles(url: string): string {
  return `Mixed media references: other clips name other files; the picture plays ${url}.`;
}
export function unsupportedItem(schema: string, name: string, where: string): string {
  return `${UNSUPPORTED_ITEM} ${schema}${name !== "" ? ` (${name})` : ""} ${where}`;
}
/** A range as frames at a rate: "154 @ 30, duration 64 @ 30". */
export function rangeWords(start: number, duration: number, rate: number): string {
  return `${start} @ ${rate}, duration ${duration} @ ${rate}`;
}
export function framesAt(frames: number, rate: number): string {
  return `${frames} @ ${rate}`;
}
export function startsAtWords(start: number, rate: number, tc: string): string {
  return `${start} @ ${rate} (${tc})`;
}
export function excerptWords(start: number, end: number, rate: number): string {
  return `${start} to ${end} @ ${rate}`;
}
/** A clip's reference in the Selection tab: its schema, its file and the range the file holds. */
export function referenceWords(schema: string, target: string, available: string | null): string {
  return `${schema} ${target}${available !== null ? `, available ${available}` : ""}`;
}
/** The program's reference in the Media tab: its schema, its key and the range the file holds. */
export function programReference(schema: string, key: string, available: string | null): string {
  return `${schema}, ${key}${available !== null ? `, available ${available}` : ""}`;
}
export function plays(key: string): string {
  return `Plays ${key}`;
}
export function peaksMeasured(frames: number): string {
  return `${plural(frames, "frame", "frames")} measured`;
}
export function frameIn(local: number, episode: number): string {
  return `${local} in this timeline, ${episode} in the episode`;
}
export function colourWords(color: string): string {
  return color !== "" ? `colour ${sentenceCase(color)}` : "no colour";
}
export function bytesWords(bytes: number): string {
  return `${bytes.toLocaleString("en-US")} bytes`;
}
export function keyFrameEvery(frames: number): string {
  return frames === 1 ? "Every frame" : `Every ${frames} frames`;
}
