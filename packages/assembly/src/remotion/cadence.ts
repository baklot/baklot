import { interpolate } from "remotion";

/**
 * Cadence: how picture and sound arrive and leave.
 *
 * A cut that simply stops at its last frame reads as a dropped connection rather
 * than an ending, and a music bed severed mid-phrase is the loudest version of
 * that mistake. The same applies at a scene boundary in longer formats: a scene
 * either resolves or hands over deliberately.
 *
 * These helpers are shared by the audio mix and the picture so both resolve on
 * the SAME curve. Fading one without the other is what produces the half-ending
 * where the music is gone but the frame snaps to black, or the reverse.
 */

/** Frames over which a piece settles out at its tail. Roughly a second at 30fps. */
export const DEFAULT_RESOLVE_FRAMES = 30;

/** Frames over which a piece settles in at its head. */
export const DEFAULT_ESTABLISH_FRAMES = 12;

/** Frames before the end at which the resolve lands silent and holds. */
export const LANDING_FRAMES = 4;

/**
 * Multiplier in [0,1] describing how present the piece should be at `frame`.
 *
 * Returns 1 through the body, ramps to 0 across the final `resolveFrames`, and
 * ramps up from 0 across the opening `establishFrames`. Multiply a volume or an
 * opacity by this and the piece resolves instead of stopping.
 */
export function computeCadence(
  frame: number,
  totalFrames: number,
  resolveFrames: number = DEFAULT_RESOLVE_FRAMES,
  establishFrames: number = DEFAULT_ESTABLISH_FRAMES
): number {
  if (totalFrames <= 0) return 0;

  const resolve = Math.max(0, Math.min(resolveFrames, totalFrames));
  const establish = Math.max(0, Math.min(establishFrames, totalFrames - resolve));

  let value = 1;

  if (establish > 0) {
    value = Math.min(
      value,
      interpolate(frame, [0, establish], [0, 1], {
        extrapolateLeft: "clamp",
        extrapolateRight: "clamp",
      })
    );
  }

  if (resolve > 0) {
    // Land silent a few frames early, same as the picture, so the two agree.
    const landing = Math.max(1, totalFrames - LANDING_FRAMES);
    const resolveStart = Math.max(0, landing - resolve);
    value = Math.min(
      value,
      interpolate(frame, [resolveStart, landing], [1, 0], {
        extrapolateLeft: "clamp",
        extrapolateRight: "clamp",
      })
    );
  }

  return Math.max(0, Math.min(1, value));
}

/**
 * The head and tail frames over which the music bed deliberately arrives and
 * settles, exactly as AudioLayers applies `computeCadence`. A check for bed
 * dropouts excludes these regions and nothing else. A score that ends itself
 * (`musicResolveFrames` 0) is neither faded in nor out.
 */
export function bedCadenceRegions(
  totalFrames: number,
  musicResolveFrames: number | undefined,
): { readonly establishFrames: number; readonly resolveFrames: number } {
  if (totalFrames <= 0 || musicResolveFrames === 0) return { establishFrames: 0, resolveFrames: 0 };
  const resolve = Math.max(0, Math.min(musicResolveFrames ?? DEFAULT_RESOLVE_FRAMES, totalFrames));
  const establishFrames = Math.max(0, Math.min(DEFAULT_ESTABLISH_FRAMES, totalFrames - resolve));
  if (resolve === 0) return { establishFrames, resolveFrames: 0 };
  const resolveStart = Math.max(0, Math.max(1, totalFrames - LANDING_FRAMES) - resolve);
  return { establishFrames, resolveFrames: totalFrames - resolveStart };
}

/**
 * Opacity of a black cover laid over the picture so it resolves with the sound.
 *
 * The curve completes a few frames BEFORE the end and then holds. Ramping to 1.0
 * exactly at `totalFrames` means the last rendered frame (totalFrames - 1) is
 * never fully covered, so the picture still cuts from a visible image. Landing
 * early and holding black is what makes the ending read as an ending.
 */
export function computeResolveCover(
  frame: number,
  totalFrames: number,
  resolveFrames: number = DEFAULT_RESOLVE_FRAMES,
  holdFrames: number = LANDING_FRAMES
): number {
  if (totalFrames <= 0 || resolveFrames <= 0) return 0;
  const landing = Math.max(1, totalFrames - Math.max(0, holdFrames));
  const resolveStart = Math.max(0, landing - resolveFrames);
  return interpolate(frame, [resolveStart, landing], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
}
