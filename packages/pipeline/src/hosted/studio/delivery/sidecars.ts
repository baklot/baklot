import type { Captions } from "../../../../../core/src/studio/documents/captions.ts";
import type { Script } from "../../../../../core/src/studio/documents/script.ts";
import { StudioDeliveryFailure } from "./failure.ts";

export function studioDeliverySlug(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "") || "production";
}

export function studioMasterFilename(title: string, id: string, extension: "mp4" | "m4a" | "mp3" | "wav"): string {
  return `${studioDeliverySlug(title)}-${id}.${extension}`;
}
export function studioSidecarFilename(title: string, id: string, kind: "captions" | "transcript" | "chapters"): string {
  return `${studioDeliverySlug(title)}-${id}-${kind}.${kind === "chapters" ? "json" : "vtt"}`;
}
export function studioHandoffFilename(title: string, revision: number): string { return `${studioDeliverySlug(title)}-v${revision}.otioz`; }
export function studioTimelineFilename(title: string, revision: number): string { return `${studioDeliverySlug(title)}-v${revision}.otio`; }
export function studioExportFilename(title: string, number: number): string { return `${studioDeliverySlug(title)}-audit-${number}.json`; }

function milliseconds(frame: number, rate: number): number {
  if (!Number.isFinite(rate) || rate <= 0) throw new RangeError("frame rate must be positive");
  return Math.floor(frame * 1000 / rate);
}
function timestamp(frame: number, rate: number): string {
  const ms = milliseconds(frame, rate);
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor(ms / 60000) % 60;
  const seconds = Math.floor(ms / 1000) % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
}
export function studioWebVtt(cues: Captions["cues"], rate: number): string {
  return "WEBVTT\n\n" + [...cues].sort((a, b) => a.fromFrame - b.fromFrame).map((cue) =>
    `${timestamp(cue.fromFrame, rate)} --> ${timestamp(cue.toFrame, rate)}\n${cue.text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}\n\n`).join("");
}
/**
 * The caption cues that speak a script line: a cue named for the line itself, or for a numbered piece of it (`L01-2`), or, in a sound-only
 * cut, a numbered piece of a recording that carries the line (`R01-1`), the cut's own cue ids being its recording ids.
 */
function cuesOfLine(cues: Captions["cues"], lineId: string, recordings: readonly { readonly id: string; readonly lineIds: readonly string[] }[]): Captions["cues"] {
  const owners = [lineId, ...recordings.filter((recording) => recording.lineIds.includes(lineId)).map((recording) => recording.id)];
  return cues.filter((cue) => owners.some((owner) => cue.cueId === owner || (cue.cueId.startsWith(`${owner}-`) && /^\d+$/.test(cue.cueId.slice(owner.length + 1)))));
}
export function studioPodcastChapters(script: Script, cues: Captions["cues"], rate: number, recordings: readonly { readonly id: string; readonly lineIds: readonly string[] }[] = []): string {
  const chapters = script.scenes.map((scene) => {
    const line = script.lines.find((item) => scene.beatIds.includes(item.beatId));
    if (!line) throw new StudioDeliveryFailure("spec_missing", `chapters need a line for scene ${scene.id}`);
    const cue = [...cuesOfLine(cues, line.id, recordings)].sort((a, b) => a.fromFrame - b.fromFrame)[0];
    if (!cue) throw new StudioDeliveryFailure("spec_missing", `chapters need a caption cue for line ${line.id}`);
    return `{"startTime":${(milliseconds(cue.fromFrame, rate) / 1000).toFixed(3)},"title":${JSON.stringify(scene.heading)}}`;
  });
  return `{"version":"1.2.0","chapters":[${chapters.join(",")}]}`;
}
