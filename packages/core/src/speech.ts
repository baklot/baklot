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
  /** The native audio of a generated shot, e.g. Kling dialogue with lip sync. */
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
