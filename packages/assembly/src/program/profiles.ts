/**
 * Encode profiles of the editorial renderer (L-EDIT 5.4). Every picture piece and dissolve of one render uses the
 * same profile, so the joined pieces can be stream-copied by the concat demuxer.
 */
export type ProgramProfile = "probe-v1" | "cut-v1" | "mix-v1" | "finished-v1";

export interface PictureEncode {
  readonly preset: "veryfast" | "medium";
  readonly crf: number;
  readonly audioBitrate: "256k" | "320k";
}

export const PROGRAM_PICTURE_PROFILES: Readonly<Record<"cut-v1" | "finished-v1", PictureEncode>> = {
  "cut-v1": { preset: "veryfast", crf: 18, audioBitrate: "256k" },
  "finished-v1": { preset: "medium", crf: 14, audioBitrate: "320k" },
};

/** The group of pictures equals the frame rate, so each second starts with a key frame. */
export function gopFor(fps: number): number {
  return fps;
}

/** A timescale of one thousandth of a frame keeps every frame's time exact for any integer rate. */
export function timescaleFor(fps: number): number {
  return fps * 1000;
}

/** Fixed sample rate of every sound this renderer makes. */
export const PROGRAM_SAMPLE_RATE = 48000;
