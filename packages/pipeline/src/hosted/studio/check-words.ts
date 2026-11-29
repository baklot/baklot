import type { StudioInstrumentCheck } from "./contract.ts";

// These are presentation words for checks not registered until their lane's instrument ships.
export const CHECK_WORDS: Readonly<Record<string, { readonly name: string; readonly labels: Readonly<Record<string, string>> }>> = {
 "still-decode-dimensions": { name: "Checked with ffprobe", labels: { decodes: "Opens", size: "Size", shape: "Shape", blank: "Not blank" } },
 "still-forbidden-text": { name: "Read with Tesseract, then a vision model", labels: { text: "Text in the picture" } },
 "container-facts-ffprobe": { name: "Checked with ffprobe on the take", labels: { frames: "Length", rate: "Frame rate", size: "Size", sound: "Sound" } },
 "shot-inspection": { name: "Measured with ffmpeg", labels: { motion: "Movement", continuity: "No jumps", camera: "Steady camera", text: "Text in the picture", state: "What happens", eyes: "Eyes", orbit: "Circling", dissolve: "No melting" } },
 "audio-duration-transcript-continuity": { name: "Measured with ffmpeg and speech recognition", labels: { duration: "Length", words: "Heard back", continuity: "No clicks or cuts" } },
 "narration-overlap": { name: "Checked against the cue sheet", labels: { overlap: "Talk-over", truncation: "Cut off", crowding: "Room to breathe", order: "Order" } },
 "audio-cohesion-rendered-mix": { name: "The studio's audio check, with speech recognition", labels: { talk_over: "Talk-over", lines: "Lines heard back", bed: "Bed check", seams: "Joins", ending: "Ending" } },
 "loudness-measured": { name: "Measured with ffmpeg ebur128", labels: { integrated: "How loud it plays", true_peak: "Loudest peak" } },
 "animatic-render-otio": { name: "Checked with ffprobe and the timeline file", labels: { frames: "Frame timing", bundle: "Timeline file" } },
 "animatic-currency": { name: "Checked against the plan", labels: { current: "Made from the current plan" } },
 "edit-validity-buildtimeline": { name: "Built from the edit", labels: { builds: "Builds", handles: "Footage to spare", placed: "Every shot accepted" } },
 "conformance-to-locked-edit": { name: "Compared with the locked edit", labels: { order: "Order", timing: "Timing" } },
 "archive-matches-request": { name: "Checked with SHA-256 over each file", labels: { files: "Every file", request: "As asked" } },
 "caption-timing-vs-narration-cues": { name: "Checked against the narration cues", labels: { timing: "Captions on cue" } },
 "technique-starts-on-still": { name: "Frame match", labels: { start: "Starts on its still" } },
 "package-inspection": { name: "Checked the package", labels: { manifest: "Manifest", files: "Every file", sizes: "Sizes", spec: "As specified" } },
 "claim-integrity": { name: "Checked for banned claims", labels: { claims: "Banned claims" } },
 "text-integrity-titled-windows": { name: "Read with Tesseract, then a vision model", labels: { text: "Titles read cleanly" } },
 "passage-join-instruments": { name: "Measured with ffmpeg at each join", labels: { continuity: "No visible cut", light: "Light holds", camera: "Camera holds" } },
 "bridge-continuity-composite": { name: "Measured with ffmpeg at both joins", labels: { start: "Starts on the shot before", end: "Ends on the shot after", continuity_in: "No visible cut going in", continuity_out: "No visible cut coming out" } },
};

export function measurementReason(reason: string, values: Readonly<Record<string, string | number>>): string | null {
 const words: Readonly<Record<string, string>> = {
  does_not_decode: "It does not open.", wrong_shape: "Its shape does not match the plan.", blank: "It is blank.",
  text_present: "There is text where the shot allows none.", abrupt_end: "The sound stops abruptly.",
  overlap: "Two lines overlap.", digest_mismatch: "A file does not match its recorded digest.",
  handle_deficit: "A clip needs more footage than its take has.", off_cue: "A caption is off its line.",
  sound_missing: "The take has no sound, but the plan requires it.", measurement_unavailable: "The measurement is not available.",
  visible_cut: "There is a visible cut at the join.", light_jump: "The light jumps at the join.", camera_jump: "The camera jumps at the join.",
  bridge_start_moved: "The bridge does not start on the shot before it.", bridge_end_moved: "The bridge does not end on the shot after it.",
  not_moving: "The picture barely moves; it reads as a still.", camera_shake: "The camera shakes.", // W2-MEASURE picture slice
  // W2-MEASURE sound slice.
  silent: "The sound is silent.", dropout: "The sound drops out partway through.", abrupt_cut: "The sound is cut off suddenly while it is loud.",
  truncation: "A line runs past the end of the program.", crowding: "Two lines are too close together.", order: "The lines are not in the order they play.",
  masked_line: "A planned line cannot be heard.", unplanned_sound: "Speech is heard where none is planned.", bed_dropout: "The music bed drops out.",
  seam_step: "The level jumps at a cut.", abrupt_ending: "The program ends loud instead of settling.", short_audio: "The audio is shorter than the program.",
  talk_over: "Two voices talk over each other.", peak_exceeded: "A peak is louder than the loudness standard allows.", range_exceeded: "The loudness swings more than the standard allows.",
  // W2-MEASURE delivery slice.
  request_mismatch: "The archive does not hold exactly the files that were asked for.", manifest_invalid: "The delivery manifest cannot be read as a manifest.",
  manifest_mismatch: "The delivery manifest does not match the current documents.", file_missing: "A file the manifest names is not in the package.",
  handoff_invalid: "The handoff does not hold the timeline and the one master it should.", archive_invalid: "The archive does not open as a timeline archive.",
 };
 if (words[reason] !== undefined) return words[reason];
 if (reason === "wrong_size" && values.w !== undefined && values.h !== undefined && values.W !== undefined && values.H !== undefined) return `It is ${values.w} by ${values.h}; the plan asks for ${values.W} by ${values.H}.`;
 if (reason === "wrong_rate" && values.f !== undefined && values.F !== undefined) return `It runs at ${values.f} frames a second; the plan asks for ${values.F}.`;
 if (reason === "too_few_frames" && values.n !== undefined && values.N !== undefined) return `It has ${values.n} frames; the shot needs ${values.N}.`;
 // W2-MEASURE picture slice.
 if (reason === "jump_cut") return values.peakAtFrame !== undefined ? `The picture jumps at frame ${values.peakAtFrame}.` : "The picture jumps partway through.";
 if (reason === "start_moved" && values.ssim !== undefined && values.min !== undefined) return `The take does not start on its still: they match at ${values.ssim}, below ${values.min}.`;
 if (reason === "wrong_state" && values.subject !== undefined && values.found !== undefined && values.expected !== undefined) return `The still shows ${values.subject} as ${values.found}, not ${values.expected}.`;
 if (reason === "words_missing" && values.words !== undefined) return `Speech recognition did not hear: ${values.words}.`;
 if ((reason === "too_loud" || reason === "too_quiet") && values.x !== undefined && values.t !== undefined) return `It plays at ${values.x} LUFS; the target is ${values.t}.`;
 if (reason === "too_short") return values.seconds !== undefined && values.minSeconds !== undefined ? `It runs ${values.seconds} seconds; it should run at least ${values.minSeconds}.` : "It is shorter than it should be.";
 if (reason === "too_long") return values.seconds !== undefined && values.maxSeconds !== undefined ? `It runs ${values.seconds} seconds; it should run at most ${values.maxSeconds}.` : "It is longer than it should be.";
 if (reason === "size_mismatch") return values.expected !== undefined && values.actual !== undefined ? `A file holds ${values.actual} bytes; the manifest says ${values.expected}.` : "A file is not the size the manifest says.";
 if (reason === "spec_mismatch") return values.first !== undefined ? `A master does not meet its specification: ${values.first}.` : "A master does not meet its specification.";
 return null;
}

/** Only a measured, deciding technical failure may steer a paid repair. */
export function studioRepairSteering(checks: readonly StudioInstrumentCheck[]): readonly string[] {
 const technical = ["still-decode-dimensions", "still-forbidden-text", "container-facts-ffprobe", "shot-inspection", "technique-starts-on-still"];
 const lines: string[] = [];
 for (const check of checks) {
  if (!technical.includes(check.instrument) || check.result !== "fail" || check.decides === false) continue;
  const label = CHECK_WORDS[check.instrument]?.labels[check.check];
  if (label === undefined || check.reasons.length === 0 || check.measured == null) throw new Error("the failed check has no repair wording");
  for (const reason of check.reasons) {
   const words = measurementReason(reason, check.measured.values);
   if (words === null) throw new Error("the failed check has no repair wording");
   lines.push(`${label}: ${words}`);
  }
 }
 return lines;
}
