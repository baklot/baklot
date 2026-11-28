import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ArtifactDigest } from "../../core/src/domain.ts";
import type { StudioProgramPlan } from "../../core/src/studio/program-render.ts";
import { createTimeRange, mediaRelativePath, serializeOtio, verifyTimelineArchive, type OtioTimeline } from "../../assembly/src/otio/index.ts";
import { flatTake, FPS, H, jobDirectory, stage, W } from "../../assembly/test/program-fixtures.ts";
import { localProgramRunner } from "../src/program-client.ts";

describe("program worker archive", () => {
  test("streams a verified timeline archive back from the worker", async () => {
    const dir = jobDirectory(), takePath = join(dir, "take.mp4"), timelinePath = join(dir, "timeline.otio");
    flatTake(takePath, 1, 90);
    const take = stage(dir, takePath, "video/mp4");
    const timeline: OtioTimeline = { OTIO_SCHEMA: "Timeline.1", name: "The cut", metadata: { backlot: { schemaVersion: 1, productionId: "p1", width: W, height: H, fps: FPS, seed: "fixture" } },
      tracks: { OTIO_SCHEMA: "Stack.1", children: [{ OTIO_SCHEMA: "Track.1", name: "Picture", kind: "Video", children: [{
        OTIO_SCHEMA: "Clip.2", name: "s1", source_range: createTimeRange(0, FPS, FPS), metadata: { backlot: { schemaVersion: 1, role: "shot", shotId: "s1" } },
        media_references: { DEFAULT_MEDIA: { OTIO_SCHEMA: "ExternalReference.1", target_url: mediaRelativePath(take.digest as ArtifactDigest, "video/mp4"), metadata: { backlot: { schemaVersion: 1, mediaType: "video/mp4" } } } }, active_media_reference_key: "DEFAULT_MEDIA",
      }] }] } };
    writeFileSync(timelinePath, serializeOtio(timeline));
    const input = stage(dir, timelinePath, "application/json");
    const plan: StudioProgramPlan = { schemaVersion: 1, kind: "finished", profile: "finished-v1", fps: FPS, width: W, height: H, frames: FPS,
      picture: { items: [{ id: "s1", input: take.digest, inFrame: 0, outFrame: FPS, grade: null }], joins: [], titles: [] }, sound: null, textFree: true,
      measure: { frames: true, loudness: false, stems: false, levels: false, joins: false, spans: [], pauses: [], probe: [] },
      archive: { timeline: input.digest }, inputs: [take, input] };
    const result = await localProgramRunner().render(plan, [
      { ...take, open: async () => Bun.file(takePath).stream() }, { ...input, open: async () => Bun.file(timelinePath).stream() },
    ]);
    try {
      expect(result.outcome.status).toBe("ok");
      const archive = result.outputs.find((item) => item.name === "archive");
      expect(archive?.mediaType).toBe("application/zip");
      const verified = await verifyTimelineArchive(archive!.path);
      expect(verified.valid).toBe(true);
      expect(verified.contentDigest === input.digest).toBe(true);
      expect(verified.mediaCount).toBe(1);
    } finally { await result.release(); }
  }, 120_000);
});
