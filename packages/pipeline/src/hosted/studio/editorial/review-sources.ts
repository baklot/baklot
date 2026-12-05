import type { CreativeStation } from "../../../../../core/src/studio/common.ts";
import type { StudioReviewSource } from "../../../../../core/src/studio/review-media.ts";
import { cutReviewTracks, type StudioCutModel } from "./cut-model.ts";

export { cutReviewTracks } from "./cut-model.ts";

/** The review copy is made from the rendered program; its clips still identify the original media. */
export function cutReviewSource(model: StudioCutModel, render: { readonly productionId: string; readonly digest: string; readonly mediaType?: string; readonly audio?: string }, stageId: CreativeStation, version: number): StudioReviewSource {
  const tracks: StudioReviewSource["tracks"] = cutReviewTracks(model).map((track) => ({
    ...track, items: track.items.map((item, index) => {
      const duration = Math.min(item.duration, model.frames - item.start,
        track.id === "V1" ? (track.items[index + 1]?.start ?? model.frames) - item.start : model.frames);
      if (duration < 1) throw new Error("a dissolve leaves no display span for a picture clip");
      return { id: item.id, label: item.label, description: item.description, start: item.start, duration,
        source: item.source === null ? null : { artifactId: item.source.artifactId, revision: item.source.revision,
          digest: item.source.digest, start: item.source.inFrame, duration } };
    }),
  }));
  const voice = tracks.filter((track) => track.id === "A1" || track.id.startsWith("A1.")).flatMap((track) => track.items);
  const markers = voice.filter((item) => item.description !== null).map((item) => ({
    kind: "line" as const, id: item.id, label: item.label, text: item.description!, start: item.start, duration: item.duration,
  }));
  return { schemaVersion: 1, productionId: render.productionId, stageId, version, label: `Version ${version}`, title: model.medium === "audio" ? "The edit" : "The cut",
    rate: model.fps, frames: model.frames, programs: [
      { key: "DEFAULT_MEDIA", digest: render.digest, mediaType: render.mediaType ?? "video/mp4" },
      ...(render.audio === undefined ? [] : [{ key: "AUDIO" as const, digest: render.audio, mediaType: "audio/mp4" }]),
    ], tracks, markers, joins: null };
}

export { gradeReviewSource, mixReviewSource, titledReviewSource, finishedReviewSource } from "./review-sources-finishing.ts";
