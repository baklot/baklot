export const REVIEW_PROFILE_ID = "review-h264-v1";
export const REVIEW_MAX_FRAMES = 216_000;
export const REVIEW_MAX_WINDOWS = 200;
export const REVIEW_MAX_WINDOW_FRAMES = 150;
export const REVIEW_AUDIO_RATE = 25;
export const MEDIA_PROBE_TIMEOUT_MS = 120_000;

export type ReviewProgramMediaType = "video/mp4" | "audio/mp4" | "audio/mpeg" | "audio/wav";
export interface ReviewWindow { readonly start: number; readonly duration: number }

export function reviewInputOptions(mediaType: ReviewProgramMediaType): string[] {
 const format = mediaType === "audio/mpeg" ? "mp3" : mediaType === "audio/wav" ? "wav" : "mov";
 const options = ["-protocol_whitelist", "file", "-format_whitelist", format, "-f", format];
 if (format === "mov") options.push("-enable_drefs", "0", "-use_absolute_path", "0");
 return options;
}

export function reviewKeyframeInterval(rate: number): number {
 return Math.max(1, Math.round(rate / 2));
}

// The review copy and each window replace their first 1,024 sound samples
// (21.33 ms at 48 kHz) with AAC priming silence, then preserve alignment with
// the picture. The tail is padded by the same duration.
function pictureEncodingOptions(rate: number): string[] {
 const keyframeInterval = String(reviewKeyframeInterval(rate));
 return [
  "-vf", `fps=${rate},scale=w='min(1280,iw)':h=-2:flags=bicubic,format=yuv420p`,
  "-fps_mode", "cfr", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-profile:v", "high",
  "-g", keyframeInterval, "-keyint_min", keyframeInterval, "-sc_threshold", "0", "-bf", "0", "-x264-params", "open-gop=0",
  "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2", "-af", "aresample=async=1:first_pts=0,atrim=start_sample=1024,asetpts=PTS-STARTPTS,apad=pad_dur=0.021333333",
  "-avoid_negative_ts", "disabled", "-movflags", "+faststart", "-use_editlist", "0",
 ];
}

export function reviewPictureArgs(source: string, output: string, rate: number): string[] {
 return ["-nostdin", "-y", "-v", "error", "-xerror", ...reviewInputOptions("video/mp4"), "-i", source,
  "-map", "0:v:0", "-map", "0:a:0?", ...pictureEncodingOptions(rate), "-f", "mp4", output];
}

export function reviewAudioArgs(source: string, output: string, mediaType: ReviewProgramMediaType): string[] {
 return ["-nostdin", "-y", "-v", "error", "-xerror", ...reviewInputOptions(mediaType), "-i", source,
  "-map", "0:a:0", "-vn", "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2",
  "-af", "aresample=async=1:first_pts=0", "-movflags", "+faststart", "-f", "mp4", output];
}

export function reviewWindowArgs(source: string, output: string, rate: number, window: ReviewWindow): string[] {
 return ["-nostdin", "-y", "-v", "error", "-xerror", "-ss", (window.start / rate).toFixed(6),
  ...reviewInputOptions("video/mp4"), "-i", source, "-t", (window.duration / rate).toFixed(6),
  "-map", "0:v:0", "-map", "0:a:0?", "-frames:v", String(window.duration),
  ...pictureEncodingOptions(rate), "-f", "mp4", output];
}
