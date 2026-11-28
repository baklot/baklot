import { describe, expect, test } from "bun:test";
import type { StudioArtifactSnapshot } from "../../src/hosted/studio/contract.ts";
import { STUDIO_LIPSYNC_WAITS_FOR_CHECKS, studioLipSyncReadiness } from "../../src/hosted/studio/production-lipsync.ts";
import { studioLipSyncBinding, studioLipSyncInputDigest } from "../../src/hosted/studio/production-lipsync-binding.ts";
import { ADDRESS } from "./fixtures/produce-flow.ts";
import { audioWorld, bytesOf, writeMedia } from "./fixtures/l-prod-audio-world.ts";

const GRAPH = `sha256:${"1".repeat(64)}`;

async function joined() {
  const world = await audioWorld();
  const video = await writeMedia(world, "take/SH02/5", "take", bytesOf("the source take"), false, GRAPH);
  const voice = await writeMedia(world, "voice-take/l1/5", "voice-take", bytesOf("the line's voice"));
  const inputs = [
    { artifactId: "take/SH02/5", revision: video.revision, digest: video.digest },
    { artifactId: "voice-take/l1/5", revision: voice.revision, digest: voice.digest },
  ];
  return { world, video, voice, inputs, result: { artifactId: "take/SH02/6", inputs } };
}

describe("P5: a lip sync is bound to the video and the voice it joins", () => {
  test("the digest names the graph's inputs and both files, and moves when either does", async () => {
    const { world, inputs, result } = await joined();
    const bound = await studioLipSyncBinding(world.db, ADDRESS, GRAPH, result);
    expect(bound).toEqual({ digest: studioLipSyncInputDigest(GRAPH, inputs) });
    expect(studioLipSyncInputDigest(GRAPH, inputs)).not.toBe(GRAPH);
    expect(studioLipSyncInputDigest(GRAPH, [inputs[0]!, { ...inputs[1]!, digest: `sha256:${"2".repeat(64)}` }])).not.toBe(studioLipSyncInputDigest(GRAPH, inputs));
  });

  test("a voice take recorded after the job was planned makes the old one unsendable", async () => {
    const { world, result } = await joined();
    await writeMedia(world, "voice-take/l1/6", "voice-take", bytesOf("a newer voice"));
    expect(await studioLipSyncBinding(world.db, ADDRESS, GRAPH, result)).toEqual({ refusal: expect.stringContaining("newer voice take") });
  });

  test("a take or a voice replaced by a new revision is not the file the make was planned on", async () => {
    const { world, result } = await joined();
    await writeMedia(world, "take/SH02/5", "take", bytesOf("the take, again"), false, GRAPH);
    expect(await studioLipSyncBinding(world.db, ADDRESS, GRAPH, result)).toEqual({ refusal: expect.stringContaining("replaced") });
    const second = await joined();
    await writeMedia(second.world, "voice-take/l1/5", "voice-take", bytesOf("the voice, again"));
    expect(await studioLipSyncBinding(second.world.db, ADDRESS, GRAPH, second.result)).toEqual({ refusal: expect.stringContaining("replaced") });
  });

  test("a result that is not the shot's next take of a take and a voice take is refused", async () => {
    const { world, inputs } = await joined();
    for (const result of [
      { artifactId: "take/SH02/7", inputs },
      { artifactId: "take/SH01/6", inputs },
      { artifactId: "take/SH02/6", inputs: [inputs[1]!, inputs[0]!] },
      { artifactId: "take/SH02/6", inputs: [inputs[0]!] },
    ]) expect(await studioLipSyncBinding(world.db, ADDRESS, GRAPH, result)).toEqual({ refusal: expect.stringContaining("not the shot's take") });
  });
});

describe("P5: lip sync waits for the audio checks", () => {
  const snapshot = (artifactId: string, digest: string) => ({ artifactId, digest, revision: 1 }) as unknown as StudioArtifactSnapshot;
  const take = snapshot("take/SH02/1", `sha256:${"a".repeat(64)}`);
  const voice = snapshot("voice-take/l1/1", `sha256:${"b".repeat(64)}`);
  const ready = { take, unit: { key: "line/l1", take: voice, current: true }, inputAudioDigest: voice.digest };

  test("nothing is due until the checks have passed, then the line is due with its own voice", () => {
    expect(studioLipSyncReadiness({ ...ready, audioChecksPassed: false })).toEqual({ kind: "held", reason: "not_started", detail: STUDIO_LIPSYNC_WAITS_FOR_CHECKS });
    expect(studioLipSyncReadiness({ ...ready, audioChecksPassed: true })).toEqual({ kind: "due", take, voice, lineId: "l1", speakerId: null });
  });

  test("a voice that is not current, or not the file the shot list names, is held for its own reason first", () => {
    expect(studioLipSyncReadiness({ ...ready, unit: { ...ready.unit, current: false }, audioChecksPassed: true })).toMatchObject({ kind: "held", detail: expect.stringContaining("no current voice take") });
    expect(studioLipSyncReadiness({ ...ready, inputAudioDigest: `sha256:${"c".repeat(64)}`, audioChecksPassed: true })).toMatchObject({ kind: "held", reason: "decision_required" });
  });
});
