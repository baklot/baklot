export const REVIEW_PROFILE_ID = "review-h264-v2";
export const REVIEW_MAX_FRAMES = 216_000;
export const REVIEW_MAX_WINDOWS = 200;
export const REVIEW_MAX_WINDOW_FRAMES = 150;
export const REVIEW_AUDIO_RATE = 25;
export const MEDIA_PROBE_TIMEOUT_MS = 120_000;

export type ReviewProgramMediaType = "video/mp4" | "audio/mp4" | "audio/mpeg" | "audio/wav" | "audio/x-wav" | "audio/flac" | "audio/x-flac";
export interface ReviewWindow { readonly start: number; readonly duration: number }

export function reviewInputOptions(mediaType: ReviewProgramMediaType): string[] {
 const format = mediaType === "audio/mpeg" ? "mp3" : mediaType === "audio/wav" || mediaType === "audio/x-wav" ? "wav" : mediaType === "audio/flac" || mediaType === "audio/x-flac" ? "flac" : "mov";
 const options = ["-protocol_whitelist", "file", "-format_whitelist", format, "-f", format];
 if (format === "mov") options.push("-enable_drefs", "0", "-use_absolute_path", "0");
 return options;
}

export function reviewKeyframeInterval(rate: number): number {
 return Math.max(1, Math.round(rate / 2));
}

// The first 1,024 decoded samples (21.33 ms at 48 kHz) of every picture copy
// and window are not source sound. A copy or window of 21.33 ms or less is
// silent. A short track's declared duration is rounded to the nearest 48 kHz
// sample, within one sample period (20.83 microseconds) of the picture.
// On longer tracks AAC priming may decode to nonzero residue, not silence. In the
// FFmpeg 8.1.2 boundary fixture, the first 1,024 samples peaked at 0.053695 FS
// for the copy and 0.087489 FS for the window. A 0.7 FS tone began at the
// first sample after the window; its last 1,024 in-picture samples peaked at
// 0.038121 FS; the 256 decoded samples past the declared end peaked at 0.036179 FS.
// These are fixture measurements, not limits. The later source samples remain
// aligned; input is bounded to the picture interval before trimming and padded
// when short. The declared sound and picture durations matched in the fixture.
function pictureEncodingOptions(rate: number, frames: number): string[] {
 const keyframeInterval = String(reviewKeyframeInterval(rate));
 const audioSamples = Math.round(frames * 48000 / rate);
 const audioFilter = audioSamples <= 1024
  ? `aresample=async=1:first_pts=0,atrim=end_sample=${audioSamples},volume=0,asetpts=PTS-STARTPTS,apad=whole_len=${audioSamples}`
  : `aresample=async=1:first_pts=0,atrim=end_sample=${audioSamples},atrim=start_sample=1024,asetpts=PTS-STARTPTS,apad=whole_len=${audioSamples - 1024}`;
 return [
  "-vf", `fps=${rate},scale=w='min(1280,iw)':h=-2:flags=bicubic,format=yuv420p`,
  "-fps_mode", "cfr", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-profile:v", "high",
  "-g", keyframeInterval, "-keyint_min", keyframeInterval, "-sc_threshold", "0", "-bf", "0", "-x264-params", "open-gop=0",
  "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2", "-af", audioFilter,
  // Keep one silent AAC packet and set its duration; noise only drops packets.
  ...(audioSamples <= 1024 ? ["-bsf:a", `noise=drop='gte(n\\,1)',setts=pts=0:dts=0:duration=${audioSamples}`] : []),
  "-avoid_negative_ts", "disabled", "-movflags", "+faststart", "-use_editlist", "0",
 ];
}

export function reviewPictureArgs(source: string, output: string, rate: number, frames: number): string[] {
 return ["-nostdin", "-y", "-v", "error", "-xerror", ...reviewInputOptions("video/mp4"), "-i", source,
  ...(Math.round(frames * 48000 / rate) <= 1024 ? ["-t", (frames / rate).toFixed(6)] : []),
  "-map", "0:v:0", "-map", "0:a:0?", ...pictureEncodingOptions(rate, frames), "-f", "mp4", output];
}

export function reviewAudioArgs(source: string, output: string, mediaType: ReviewProgramMediaType): string[] {
 return ["-nostdin", "-y", "-v", "error", "-xerror", ...reviewInputOptions(mediaType), "-i", source,
  "-map", "0:a:0", "-vn", "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2",
  "-af", "aresample=async=1:first_pts=0", "-movflags", "+faststart", "-f", "mp4", output];
}

/** Closed graph: each input is normalized before concatenation in source order. */
export function reviewAudioConcatGraph(count: number): string {
 if (!Number.isSafeInteger(count) || count < 2 || count > 500) throw new Error("Invalid sound part count");
 const inputs = Array.from({ length: count }, (_, index) => `[${index}:a:0]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS[a${index}]`);
 return `${inputs.join(";")};${inputs.map((_, index) => `[a${index}]`).join("")}concat=n=${count}:v=0:a=1[out]`;
}

export function reviewWindowArgs(source: string, output: string, rate: number, window: ReviewWindow, kind: "video/mp4" | "audio/mp4" = "video/mp4"): string[] {
 if (kind === "audio/mp4") return ["-nostdin", "-y", "-v", "error", "-xerror",
  "-ss", (window.start / rate).toFixed(6), "-t", (window.duration / rate).toFixed(6),
  ...reviewInputOptions("audio/mp4"), "-i", source, "-map", "0:a:0", "-vn",
  "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", "-f", "mp4", output];
 return ["-nostdin", "-y", "-v", "error", "-xerror", "-ss", (window.start / rate).toFixed(6),
  ...reviewInputOptions("video/mp4"), "-i", source, "-t", (window.duration / rate).toFixed(6),
  "-map", "0:v:0", "-map", "0:a:0?", "-frames:v", String(window.duration),
  ...pictureEncodingOptions(rate, window.duration), "-f", "mp4", output];
}
