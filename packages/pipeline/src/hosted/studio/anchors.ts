import { anchorSchema, type ArtifactRef } from "../../../../core/src/studio/common.ts";
import { compareStudioReviewItemStart, studioAnchorLabel, studioReviewItemDuration } from "../../../../core/src/studio/review-anchor.ts";
import { validateReviewSource, type StudioReviewSource } from "../../../../core/src/studio/review-media.ts";
import type { StageNoteAnchor } from "../../../../core/src/studio/stage-note.ts";
import type { Json } from "../production-state.ts";
import { studioArtifactPointerPath, studioDigest } from "./contract.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import type { StageId, StudioStageBinding } from "./stage-calls.ts";

export interface StudioAnchorText {
  readonly lineText: (artifactId: string, revision: number, path: string) => string | null;
}

export interface StudioAnchorComparison extends StudioAnchorText {
  readonly currentRevision: (artifactId: string) => number | null;
  readonly currentArtifacts: readonly ArtifactRef[];
}

/** Target data is obtained from the fenced stage projection, never from the request. */
export interface StudioAnchorTargets {
  readonly stageId: StageId;
  readonly version: number | null;
  readonly source: StudioReviewSource | null;
  /** The finished review copy's measured duration and rate, read by the caller from its fenced record. */
  readonly measured?: { readonly rate: number; readonly frames: number };
  readonly images: readonly { readonly ref: ArtifactRef; readonly objectId: string }[];
  readonly documents: readonly { readonly ref: ArtifactRef; readonly content: Json }[];
}

export class StudioAnchorRefused extends Error {
  readonly code = "invalid_body" as const;
  constructor() { super("The note does not point to something shown on this stage."); this.name = "StudioAnchorRefused"; }
}

const sameRef = (a: ArtifactRef, b: ArtifactRef): boolean => a.artifactId === b.artifactId && a.revision === b.revision && a.digest === b.digest;

/** These anchors name a specific review-media version rather than a general stage note. */
export function isStudioMediaAnchor(anchor: StageNoteAnchor | null | undefined): anchor is Extract<StageNoteAnchor, { kind: "timeline" | "frame" | "time" }> {
  return anchor?.kind === "timeline" || anchor?.kind === "frame" || anchor?.kind === "time";
}
const includesRef = (items: readonly ArtifactRef[], ref: ArtifactRef): boolean => items.some((item) => sameRef(item, ref));

/** The player resolves duplicate item ids to the first item in timeline order. */
function firstTimelineItem(track: StudioReviewSource["tracks"][number] | undefined, id: string) {
  if (track === undefined) return undefined;
  let first: StudioReviewSource["tracks"][number]["items"][number] | undefined;
  for (const item of track.items) {
    if (item.id === id && (first === undefined || compareStudioReviewItemStart(item, first) < 0)) first = item;
  }
  return first;
}

function timecode(count: bigint, rate: number): string {
  const fps = BigInt(rate), seconds = count / fps;
  const pad = (value: bigint): string => String(value).padStart(2, "0");
  return `${pad(seconds / 3600n)}:${pad(seconds / 60n % 60n)}:${pad(seconds % 60n)}:${pad(count % fps)}`;
}

function lineNumber(path: string): string {
  const match = /(?:^|\/)lines\/(\d+)(?:\/text)?\/?$/.exec(path);
  return match === null ? path : String(Number(match[1]) + 1);
}

export function textAt(content: Json, pointer: string): string | null {
  if (!pointer.startsWith("/")) return null;
  let value: Json = content;
  for (const segment of pointer.slice(1).split("/")) {
    if (/~(?:[^01]|$)/.test(segment)) return null;
    const key = segment.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(value)) {
      if (!/^(0|[1-9][0-9]*)$/.test(key)) return null;
      const item: Json | undefined = value[Number(key)];
      if (item === undefined) return null;
      value = item;
    } else if (value !== null && typeof value === "object" && Object.hasOwn(value, key)) {
      const item: Json | undefined = value[key];
      if (item === undefined) return null;
      value = item;
    } else return null;
  }
  return typeof value === "string" ? value : null;
}

function selectedLine(text: string, range: { readonly from: number; readonly to: number }): string | null {
  if (range.from >= range.to || range.to > text.length) return null;
  return text.slice(range.from, range.to);
}

export function studioAnchorWords(anchor: StageNoteAnchor | null, context: StudioAnchorText): string {
  if (anchor === null) return "Not pinned";
  switch (anchor.kind) {
    case "frame": return `Frame ${anchor.frame}`;
    case "time": {
      const seconds = Math.floor(anchor.ms / 1000);
      return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    }
    case "timeline": {
      const start = timecode(BigInt(anchor.start), anchor.rate);
      const end = timecode(BigInt(anchor.start) + BigInt(anchor.duration) - 1n, anchor.rate);
      const span = `${start} to ${end}`;
      if (anchor.itemLabel !== null && anchor.trackLabel !== null) return `${anchor.itemLabel}, ${anchor.trackLabel.toLowerCase()}, ${span}`;
      if (anchor.trackLabel !== null) return `${anchor.trackLabel} track, ${span}`;
      return anchor.duration === 1 ? start : span;
    }
    case "region": {
      const id = anchor.artifact?.artifactId;
      if (id === undefined) return "Part of the picture";
      const [type, shot] = id.split("/");
      if (shot !== undefined && type === "shot-still") return `Part of the still for ${shot}`;
      if (shot !== undefined && type === "board-study") return `Part of the sketch for ${shot}`;
      return "Part of the picture";
    }
    case "line": {
      const label = `Line ${lineNumber(anchor.path)}`;
      const source = context.lineText(anchor.artifactId, anchor.revision, anchor.path);
      const selected = source === null ? null : selectedLine(source, anchor.range);
      if (selected === null) return label;
      const chars = [...selected];
      return `${label}: "${chars.length > 60 ? `${chars.slice(0, 57).join("")}...` : selected}"`;
    }
    case "object": return anchor.objectId;
  }
}

export function studioAnchorShot(anchor: StageNoteAnchor): string | null {
  switch (anchor.kind) {
    case "timeline": return anchor.item;
    case "frame": case "time": return anchor.sourceShotId ?? null;
    case "region": return anchor.artifact?.artifactId.split("/")[1] ?? null;
    case "object": return anchor.objectId;
    case "line": return null;
  }
}

/** The optional comparison supplies the artifact and document facts not carried by a timeline source. */
export function studioAnchorPointsAt(anchor: StageNoteAnchor, madeOn: StudioReviewSource | null, current: StudioReviewSource | null,
  comparison?: StudioAnchorComparison): "same" | "changed" | null {
  if (anchor.kind === "timeline" && anchor.track !== null && anchor.item !== null) {
    const itemId = anchor.item;
    const find = (source: StudioReviewSource | null) => firstTimelineItem(source?.tracks.find((track) => track.id === anchor.track), itemId);
    const before = find(madeOn), after = find(current);
    if (before?.source === null || after?.source === null || before === undefined || after === undefined) return "changed";
    return before.source.digest === after.source.digest && before.source.start === after.source.start && before.source.duration === after.source.duration
      && before.start === after.start && before.duration === after.duration ? "same" : "changed";
  }
  if (anchor.kind === "line" && comparison !== undefined) {
    const revision = comparison.currentRevision(anchor.artifactId);
    const before = comparison.lineText(anchor.artifactId, anchor.revision, anchor.path);
    const after = revision === null ? null : comparison.lineText(anchor.artifactId, revision, anchor.path);
    return before !== null && before === after ? "same" : "changed";
  }
  if (anchor.kind === "region" && anchor.artifact !== undefined && comparison !== undefined) {
    return comparison.currentArtifacts.some((ref) => ref.artifactId === anchor.artifact!.artifactId && ref.digest === anchor.artifact!.digest) ? "same" : "changed";
  }
  if (anchor.kind === "object" && comparison !== undefined) {
    return comparison.currentArtifacts.some((ref) => ref.digest === anchor.digest) ? "same" : "changed";
  }
  return null;
}

/** Validate targets inside the same transaction that persists the note. The caller also fences the stage view and source. */
export async function validateStudioAnchor(reader: StudioReader, address: StudioAddress, binding: StudioStageBinding,
  anchor: StageNoteAnchor | null, targets: StudioAnchorTargets): Promise<StageNoteAnchor | null> {
  if (anchor === null) return null;
  const parsed = anchorSchema.safeParse(anchor);
  if (!parsed.success) throw new StudioAnchorRefused();
  const value = parsed.data;
  const refs = [...targets.images.map((image) => image.ref), ...targets.documents.map((document) => document.ref)];
  for (const ref of refs) {
    if (!includesRef(binding.artifacts, ref)) throw new StudioAnchorRefused();
    const pointer = await reader.get<{ readonly revision: number; readonly digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, ref.artifactId));
    if (pointer === null || pointer.revision !== ref.revision || pointer.digest !== ref.digest) throw new StudioAnchorRefused();
  }
  const source = targets.source;
  if (source !== null && (!validateReviewSource(source).valid || source.productionId !== address.productionId || source.stageId !== targets.stageId || source.version !== targets.version)) throw new StudioAnchorRefused();
  if (value.kind === "line") {
    const document = targets.documents.find(({ ref }) => ref.artifactId === value.artifactId && ref.revision === value.revision);
    if (document === undefined || studioDigest(document.content) !== document.ref.digest) throw new StudioAnchorRefused();
    if (!/^\/lines\/(0|[1-9][0-9]*)\/text$/.test(value.path)) throw new StudioAnchorRefused();
    const text = textAt(document.content, value.path);
    if (text === null || selectedLine(text, value.range) === null) throw new StudioAnchorRefused();
  } else if (value.kind === "region") {
    if (value.x + value.width > 1 || value.y + value.height > 1) throw new StudioAnchorRefused();
    const image = value.artifact === undefined ? (targets.images.length === 1 ? targets.images[0] : undefined)
      : targets.images.find((item) => sameRef(item.ref, value.artifact!));
    if (image === undefined || value.frame !== 0) throw new StudioAnchorRefused();
    return { ...value, artifact: image.ref };
  } else if (value.kind === "object") {
    if (!targets.images.some((image) => image.objectId === value.objectId && image.ref.digest === value.digest)) throw new StudioAnchorRefused();
  } else {
    if (source === null) throw new StudioAnchorRefused();
    const rate = source.rate ?? targets.measured?.rate;
    const frames = source.frames ?? targets.measured?.frames;
    if (rate === undefined || !Number.isSafeInteger(rate) || rate < 1 || rate > 120
      || frames === undefined || !Number.isSafeInteger(frames) || frames < 1) throw new StudioAnchorRefused();
    if (value.kind === "timeline") {
      if (value.rate !== rate || value.start >= frames || value.duration > frames - value.start) throw new StudioAnchorRefused();
      if (value.track !== null) {
        const track = source.tracks.find((item) => item.id === value.track);
        if (track === undefined || studioAnchorLabel(track.label) !== value.trackLabel) throw new StudioAnchorRefused();
        if (value.item !== null) {
          const item = firstTimelineItem(track, value.item);
          if (item === undefined || studioAnchorLabel(item.label) !== value.itemLabel || value.start < item.start
            || value.duration > item.start + studioReviewItemDuration(source.frames, frames, item.duration) - value.start) throw new StudioAnchorRefused();
        }
      }
    } else if (value.kind === "frame") {
      if (value.frame >= frames) throw new StudioAnchorRefused();
      if (value.sourceShotId !== undefined) {
        const item = source.tracks.flatMap((track) => track.items).find((entry) => entry.id === value.sourceShotId && value.frame >= entry.start
          && value.frame < entry.start + studioReviewItemDuration(source.frames, frames, entry.duration));
        if (item === undefined || (value.sourceFrame !== undefined && (item.source === null || value.sourceFrame !== item.source.start + value.frame - item.start))) throw new StudioAnchorRefused();
      } else if (value.sourceFrame !== undefined) throw new StudioAnchorRefused();
    } else {
      const frame = value.ms * rate / 1000;
      if (!Number.isFinite(frame) || frame >= frames) throw new StudioAnchorRefused();
      if (value.sourceShotId !== undefined && !source.tracks.some((track) => track.items.some((item) => item.id === value.sourceShotId
        && frame >= item.start && frame < item.start + studioReviewItemDuration(source.frames, frames, item.duration)))) throw new StudioAnchorRefused();
      if (value.sourceCueId !== undefined && !source.markers.some((marker) => marker.id === value.sourceCueId && frame >= marker.start && frame < marker.start + marker.duration)) throw new StudioAnchorRefused();
    }
  }
  return value;
}
