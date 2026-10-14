/**
 * Speech on a timeline, wherever it comes from.
 *
 * Two voices audible at once is talk-over. It does not matter whether the
 * second voice is a narration cue, a character's line, or a generated shot's
 * own dialogue: the audience hears both and understands neither. So every
 * source of speech is reduced to the same span shape and checked by one rule,
 * instead of each layout helper and each gate carrying its own copy of it.
 */

/** Where a span's speech comes from. */
export type SpeechSource =
  /** A separately recorded cue file (narration or a character line). */
  | "cue"
  /** The native audio of a generated shot, e.g. dialogue with lip sync generated directly by the video model. */
  | "native";

export interface SpeechSpan {
  /** Cue id, or `shot:<shotId>` for a shot's native dialogue. Unique per timeline. */
  readonly id: string;
  /** Who is speaking. Null only when the source genuinely carries no speaker. */
  readonly speakerId: string | null;
  readonly source: SpeechSource;
  /** First timeline frame of the span, inclusive. */
  readonly startFrame: number;
  /** Timeline frame after the last frame of the span, exclusive. */
  readonly endFrame: number;
  /** The words the audience must hear. Required by anything that judges intelligibility. */
  readonly text?: string | undefined;
}

export interface SpeechConflict {
  /** The span that starts first (ties broken by input order). */
  readonly first: string;
  readonly second: string;
  /** Overlap region on the timeline, start inclusive, end exclusive. */
  readonly startFrame: number;
  readonly endFrame: number;
  readonly overlapFrames: number;
}

/**
 * A generated shot whose own audio carries a spoken line (the video model owns character
 * audio). Frames are SOURCE frames of the shot's media; omitted bounds default
 * to the whole trimmed range, which reserves the entire shot for the speaker.
 */
export interface NativeSpeech {
  readonly speakerId: string;
  readonly text?: string | undefined;
  readonly fromFrame?: number | undefined;
  readonly toFrame?: number | undefined;
  /** Playback gain inside the window. Default 1. */
  readonly volume?: number | undefined;
}

/**
 * The source-frame window in which a shot speaks, resolved against the trim
 * the composition actually plays. Refuses a window outside the trim or a gain
 * that would silence or blow out the line, naming the shot.
 */
export function resolveNativeSpeechWindow(
  shotId: string,
  speech: NativeSpeech,
  inFrame: number,
  outFrame: number,
): { readonly fromFrame: number; readonly toFrame: number; readonly volume: number } {
  const volume = speech.volume ?? 1;
  if (!Number.isFinite(volume) || volume <= 0 || volume > 2) {
    throw new Error(`Invalid nativeSpeech volume for shot '${shotId}': must be in (0, 2], got ${speech.volume}`);
  }
  const fromFrame = speech.fromFrame ?? inFrame;
  const toFrame = speech.toFrame ?? outFrame;
  if (!Number.isInteger(fromFrame) || !Number.isInteger(toFrame) || fromFrame < inFrame || toFrame > outFrame || fromFrame >= toFrame) {
    throw new Error(
      `Invalid nativeSpeech window for shot '${shotId}': fromFrame ${fromFrame} and toFrame ${toFrame} must be whole frames within [${inFrame}, ${outFrame}] with fromFrame < toFrame`,
    );
  }
  return { fromFrame, toFrame, volume };
}

/**
 * Every pair of spans whose frames intersect. Abutting spans (one ends on the
 * frame the next starts) do not conflict. Spans are compared pairwise, so a
 * long span that swallows two short ones reports both collisions.
 */
export function findSpeechConflicts(spans: readonly SpeechSpan[]): SpeechConflict[] {
  const ordered = spans
    .map((span, index) => ({ span, index }))
    .sort((a, b) => a.span.startFrame - b.span.startFrame || a.index - b.index);

  const conflicts: SpeechConflict[] = [];
  for (let i = 0; i < ordered.length; i++) {
    const a = ordered[i]!.span;
    for (let j = i + 1; j < ordered.length; j++) {
      const b = ordered[j]!.span;
      if (b.startFrame >= a.endFrame) break;
      const startFrame = b.startFrame;
      const endFrame = Math.min(a.endFrame, b.endFrame);
      if (endFrame <= startFrame) continue;
      conflicts.push({
        first: a.id,
        second: b.id,
        startFrame,
        endFrame,
        overlapFrames: endFrame - startFrame,
      });
    }
  }
  return conflicts;
}

/** One line a human can act on, naming both voices and where they collide. */
export function describeSpeechConflict(conflict: SpeechConflict, fps: number): string {
  const seconds = (conflict.overlapFrames / fps).toFixed(2);
  return (
    `TALK_OVER: '${conflict.first}' and '${conflict.second}' are both speaking for ` +
    `${conflict.overlapFrames} frames (${seconds}s), frames ${conflict.startFrame}-${conflict.endFrame}`
  );
}
