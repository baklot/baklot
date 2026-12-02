import { validateCurrentDeliveryManifest } from "../../../../../core/src/studio/documents/delivery-manifest.ts";
import { validateMasterSpec } from "../../../../../core/src/studio/documents/master-spec.ts";
import { deserializeOtio } from "../../../../../assembly/src/otio/convert.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { studioDeliveryManifestFiles } from "../delivery/manifest-files.ts";
import { studioPlayerMade, type StudioReviewRuntime } from "../review-media.ts";
import { studioNothingMade } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async made(ctx) {
  const manifest = validateCurrentDeliveryManifest(ctx.primary?.content);
  if (!manifest.valid || !ctx.primary || !ctx.rt.media) return studioNothingMade();
  const revision = ctx.primary.revision.revision;
  const madeBy = { maker: { kind: "system" as const, label: "the master tool, from the locked cut" }, at: ctx.primary.revision.createdAt };
  const player = await studioPlayerMade(ctx.rt as StudioReviewRuntime, ctx.address, { stageId: "package", madeBy, title: "The handoff", focus: "handoff", versions: revision > 1 ? [revision - 1, revision] : [revision] });
  const output = manifest.value.outputs[manifest.value.handoff.deliverableId]!;
  const specification = validateMasterSpec((await readStudioArtifact(ctx.rt.db, { ...ctx.address, artifactId: output.specification.artifactId, revision: output.specification.revision }))?.content);
  if (output.kind === "sound" && (!specification.valid || specification.value.kind !== "sound")) throw new Error("the handoff sound specification is missing");
  const sound = output.kind === "picture" ? "Picture and sound: MP4 (H.264, AAC)" : `Sound: ${{ m4a: "M4A (AAC)", mp3: "MP3", wav: "WAV" }[(specification.valid && specification.value.kind === "sound") ? specification.value.container : "m4a"]}`;
  const timeline = manifest.value.handoff.name.replace(/\.otioz$/, ".otio");
  return { ...player, blocks: [{ type: "list", items: [`Timeline: OpenTimelineIO, ${timeline}`, sound, "Notes: every note with its timecode"] }] };
 },
 async reviewSource(rt, address, version, stageId) {
  const artifact = await readStudioArtifact(rt.db, { ...address, artifactId: "delivery-manifest", revision: version });
  const result = validateCurrentDeliveryManifest(artifact?.content);
  if (!result.valid || !rt.media) return null;
  const manifest = result.value;
  const output = manifest.outputs[manifest.handoff.deliverableId]!;
  const [media, timelineFile] = await Promise.all([rt.media.store.stat(address, output.master.digest), rt.media.store.stat(address, manifest.handoff.contentDigest)]);
  if (!media || !timelineFile || timelineFile.bytes < 1 || timelineFile.bytes > 16 * 1024 * 1024) return null;
  const bytes = await rt.media.store.readRange(address, timelineFile.digest, { start: 0, end: timelineFile.bytes - 1 });
  if (!bytes || bytes.byteLength !== timelineFile.bytes) return null;
  const timeline = deserializeOtio(new TextDecoder().decode(bytes));
  const sourceRate = output.kind === "picture" ? output.fps : output.sampleRate;
  const rate = output.kind === "picture" ? output.fps : 30;
  const scale = rate / sourceRate;
  const frames = Math.max(1, Math.round((output.kind === "picture" ? output.frameCount : output.sampleCount) * scale));
  const tracks = timeline.tracks.children.filter((track) => track.OTIO_SCHEMA === "Track.1").map((track) => {
   const id = track.kind === "Video" ? "V1" : "A1";
   return { id, kind: track.kind, label: track.kind === "Video" ? "Picture" : "Sound",
    items: track.children.flatMap((clip, index) => clip.OTIO_SCHEMA !== "Clip.2" || !clip.source_range ? [] : [{
     id: `${id}-${index + 1}`, label: clip.name, description: null,
     start: Math.round(clip.source_range.start_time.value * scale), duration: Math.max(1, Math.round(clip.source_range.duration.value * scale)), source: null,
    }]) };
  });
  const markers = (timeline.tracks.markers ?? []).filter((marker) => marker.color === "GREEN").map((marker, index) => ({
   kind: "caption" as const, id: marker.name, label: `Caption ${index + 1}`, text: marker.comment ?? marker.name,
   start: Math.round(marker.marked_range.start_time.value * scale), duration: Math.max(1, Math.round(marker.marked_range.duration.value * scale)),
  }));
  return { schemaVersion: 1, productionId: address.productionId, stageId, version, label: `Version ${version}`, title: "The handoff", rate, frames,
   programs: [{ key: "DEFAULT_MEDIA", digest: output.master.digest, mediaType: media.mediaType }], tracks, markers, joins: null };
 },
 async status(ctx) {
  // Delivery work imports the stage registry, so loading it eagerly creates a registry cycle.
  const { readLatestStudioDeliveryWork, readStudioDeliveryWorkView } = await import("../delivery/work.ts");
  const [work, workView] = await Promise.all([
   readLatestStudioDeliveryWork(ctx.db, ctx.address, "package"),
   readStudioDeliveryWorkView(ctx.db, ctx.address, "package", { now: ctx.now, timeZone: ctx.timeZone }),
  ]);
  if (!work || !["queued", "running", "failed", "superseded"].includes(work.state)) return null;
  if (workView.state === "stale") return { stamp: "held", word: "Held", line: workView.line, links: [], engine: null };
  if (work.state !== "failed") return { stamp: "pending", word: "In progress", line: "The handoff is being made.", links: [], engine: null };
  const failure = work.failure;
  const line = failure?.code === "handoff_invalid" ? "The timeline did not pass its check." : failure?.code === "handoff_too_large" ? "The handoff would be larger than 2 GB, which the studio cannot pack yet." : failure?.code === "gate_unavailable" ? "The package check could not run." : failure?.code === "store_failed" ? "The studio could not store a file." : failure?.detail ?? "The handoff could not be made.";
  return { stamp: "held", word: "Held", line: `The handoff could not be made: ${line}`, links: [], engine: null };
 },
 async details(ctx) {
  // Delivery work imports the stage registry, so loading it eagerly creates a registry cycle.
  const { readLatestStudioDeliveryWork, readStudioDeliveryWorkView, studioDeliveryWorkRetryable } = await import("../delivery/work.ts");
  const now = (ctx.rt.clock ?? Date.now)();
  const [work, workView] = await Promise.all([
   readLatestStudioDeliveryWork(ctx.rt.db, ctx.address, "package"),
   readStudioDeliveryWorkView(ctx.rt.db, ctx.address, "package", { now, timeZone: ctx.timeZone }),
  ]);
  let retryable = workView.again && work !== null && work.workId === workView.workId;
  if (retryable && work?.state === "superseded") {
   const { studioPackageStart } = await import("../delivery/package.ts");
   retryable = studioDeliveryWorkRetryable(work, now, null, (await studioPackageStart(ctx.rt, ctx.address))?.inputDigest ?? null);
  }
  const delivery = retryable && workView.workId !== null ? { release: { line: "", current: false }, files: [], links: [], owner: true, timeline: null, again: { kind: "package" as const, line: workView.line, workId: workView.workId }, exportable: false, note: null, why: null } : null;
  const parsed = validateCurrentDeliveryManifest(ctx.primary?.content);
  if (!parsed.valid || work?.outputs?.kind !== "package") return { tools: [], files: [], delivery };
  const output = work.outputs;
  const files = studioDeliveryManifestFiles(ctx.primary?.content);
  return { tools: [{ lead: "OTIO check", value: "The timeline opens and every clip's media is found.", tool: "Checked with the studio's timeline archive check", status: "passed", detail: { command: null, input: [`handoff of delivery-manifest revision ${output.manifest.revision}`], sha256: output.handoff.digest, values: { tracks: output.handoff.tracks, clips: output.handoff.clips, media: output.handoff.media }, ran: work.finishedAt, ranWhen: null, note: null, record: { instrument: "timeline-archive", check: null, planRevision: null, notRequiredFor: null } } }], files, delivery };
 },
};
