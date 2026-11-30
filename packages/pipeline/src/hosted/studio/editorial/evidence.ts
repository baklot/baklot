import { createHash } from "node:crypto";
import { deserializeOtio, extractMediaReferences, type OtioTimeline, type OtioTrack, type OtioTrackChild } from "../../../../../assembly/src/otio/index.ts";
import { withArtifactScope } from "../../../../../core/src/gcs-store.ts";
import { TRANSITION_EFFECT_KINDS } from "../../../../../core/src/studio/documents/transition-intent.ts";
import type { StudioBindingState, StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import { studioArtifactCurrency } from "../graph.ts";
import { editorialRenderFor } from "./renders.ts";

type Evidence = NonNullable<StudioBindingState["editorialEvidence"]>;

/** Interpret the actual OTIO video track, restoring both sides of every overlap. */
export function finishedTimelineOf(timeline: OtioTimeline): Evidence["timeline"] {
  const fps = timeline.metadata?.backlot?.fps;
  if (typeof fps !== "number" || !Number.isSafeInteger(fps) || fps <= 0 || !Array.isArray(timeline.tracks?.children)) throw new Error("invalid timeline rate or tracks");
  const video = timeline.tracks.children.filter((track): track is OtioTrack => track.OTIO_SCHEMA === "Track.1" && track.kind === "Video");
  if (video.length !== 1 || !Array.isArray(video[0]!.children)) throw new Error("the finished timeline needs one video track");
  const children: readonly OtioTrackChild[] = video[0]!.children;
  const refs = new Map(extractMediaReferences(timeline).map((item) => [item.targetUrl, item.digest]));
  const takes: { digest: string; inFrame: number; outFrame: number }[] = [];
  const transitions: Evidence["timeline"]["transitions"][number][] = [];
  let pending: Evidence["timeline"]["transitions"][number] | null = null;
  for (let index = 0; index < children.length; index++) {
    const item = children[index]!;
    if (item.OTIO_SCHEMA === "Transition.1") {
      if (!takes.length || pending || item.in_offset.rate !== fps || item.out_offset.rate !== fps
        || !Number.isSafeInteger(item.in_offset.value) || !Number.isSafeInteger(item.out_offset.value) || item.in_offset.value < 0 || item.out_offset.value < 0
        || item.in_offset.value + item.out_offset.value < 1) throw new Error("invalid timeline transition");
      const backlot = item.metadata?.["backlot"];
      const effect = typeof backlot === "object" && backlot !== null && "effect" in backlot ? backlot.effect : undefined;
      const frames = item.in_offset.value + item.out_offset.value;
      if (item.transition_type === "SMPTE_Dissolve" && effect === undefined) pending = { method: "dissolve", frames };
      else if (item.transition_type === "Custom_Transition" && typeof effect === "string" && item.name === effect
        && TRANSITION_EFFECT_KINDS.some((kind) => kind === effect)) pending = { method: "effect", frames, effect };
      else throw new Error("invalid timeline transition");
      continue;
    }
    if (item.OTIO_SCHEMA !== "Clip.2" || item.source_range === null) throw new Error("the picture track contains an unsupported item");
    const range = item.source_range, source = item.media_references?.[item.active_media_reference_key];
    const digest = source && refs.get(source.target_url);
    if (!digest || range.start_time.rate !== fps || range.duration.rate !== fps || !Number.isSafeInteger(range.start_time.value)
      || !Number.isSafeInteger(range.duration.value) || range.start_time.value < 0 || range.duration.value < 1) throw new Error("invalid picture clip source");
    const before = children[index - 1], after = children[index + 1];
    const incoming = before?.OTIO_SCHEMA === "Transition.1" ? before.in_offset.value : 0;
    const outgoing = after?.OTIO_SCHEMA === "Transition.1" ? after.out_offset.value : 0;
    const inFrame = range.start_time.value - incoming;
    const outFrame = inFrame + range.duration.value + incoming + outgoing;
    if (inFrame < 0 || outFrame <= inFrame) throw new Error("invalid picture clip handles");
    if (takes.length) transitions.push(pending ?? { method: "cut", frames: 0 });
    takes.push({ digest, inFrame, outFrame });
    pending = null;
  }
  if (!takes.length || pending || transitions.length !== takes.length - 1) throw new Error("invalid picture track order");
  return { takes, transitions };
}

/** Read only bytes granted to this production; an absent or moved render never supplies evidence. */
export async function readFinishedEvidence(rt: StudioRuntime, address: StudioAddress, state: StudioBindingState): Promise<Evidence | undefined> {
  if (!rt.media) return undefined;
  const finished = state.artifacts.get("finished-cut"), edit = state.artifacts.get("edit-decision"), lock = state.qualified?.get("locked")?.get("cut");
  if (!finished || !edit || !lock || "unavailable" in lock || lock.digest !== edit.digest || !studioArtifactCurrency(state, "finished-cut").current) return undefined;
  const record = await editorialRenderFor(rt.db, address, "qc", finished.revision);
  if (!record || record.kind !== "finished" || record.state !== "finished" || record.outcome?.status !== "ok" || !record.timeline
    || !record.inputs.some((input) => input.artifactId === edit.artifactId && input.revision === edit.revision && input.digest === edit.digest)) return undefined;
  const program = record.outcome.outputs.find((output) => output.name === "program"), archive = record.outcome.outputs.find((output) => output.name === "archive");
  if (!program || program.digest !== finished.digest || !archive || archive.mediaType !== "application/zip") return undefined;
  const [timelineFile, archiveFile] = await Promise.all([rt.media.store.stat(address, record.timeline.digest), rt.media.store.stat(address, archive.digest)]);
  if (!timelineFile || timelineFile.mediaType !== "application/json" || timelineFile.bytes < 1 || timelineFile.bytes > 4 * 1024 * 1024
    || !archiveFile || archiveFile.mediaType !== "application/zip" || archiveFile.bytes !== archive.bytes) return undefined;
  const bytes = await withArtifactScope({ untilMs: Date.now() + rt.leaseMs }, () => rt.media!.store.readRange(address, record.timeline!.digest, { start: 0, end: timelineFile.bytes - 1 }));
  if (!bytes || `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== record.timeline.digest) return undefined;
  try {
    const timeline = deserializeOtio(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return { finishedCutDigest: finished.digest, editDecisionDigest: edit.digest, timelineDigest: record.timeline.digest,
      archiveDigest: archive.digest, mediaDigests: [...new Set(extractMediaReferences(timeline).map((item) => item.digest))].sort(), timeline: finishedTimelineOf(timeline) };
  } catch { return undefined; }
}
