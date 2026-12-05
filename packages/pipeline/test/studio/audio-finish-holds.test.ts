import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { jobDirectory, toneWav } from "../../../assembly/test/program-fixtures.ts";
import { localProgramRunner } from "../../../bridge/src/program-client.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioAudioFirstCut } from "../../src/hosted/studio/editorial/audio-cut.ts";
import { cutModelOf } from "../../src/hosted/studio/editorial/cut-model.ts";
import { cutPlan } from "../../src/hosted/studio/editorial/plans.ts";
import { requestEditorialRender, runStudioEditorialRender } from "../../src/hosted/studio/editorial/renders.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { AUDIO_CLOCK, audioRecordingFixture } from "./fixtures/audio-recording.ts";

const FPS = 30;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("a sound-only production's renders hold for recording consent", () => {
  test("a render of a recording whose consent was withdrawn waits, writes no revision and does not count as an attempt", async () => {
    const w = await audioRecordingFixture({ recordingId: "R01" });
    try {
      const dir = jobDirectory();
      dirs.push(dir);
      const path = join(dir, "r01.wav");
      toneWav(path, 2, 440, -18);
      const bytes = readFileSync(path);
      await w.grant();
      const added = await addStudioRecording(w.rt, w.address, { ...w.input, bytes, hex: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") });
      const file = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}` };
      const cut = studioAudioFirstCut([{ recordingId: "R01", order: 1, file, frames: 2 * FPS }], new Map(), FPS)!;
      const model = cutModelOf(cut.timeline, cut.soundEdit, new Map(), null, null, "audio");
      const planFor = (duckRampFrames: number) => cutPlan({ model, width: null, height: null, duckRampFrames, inputs: [{ digest: file.digest, mediaType: "audio/wav", bytes: bytes.length }] });
      const request = { db: w.db, clock: AUDIO_CLOCK, media: { store: w.store }, editorial: { worker: null, jobs: { async start() { return true; } } } };
      const render = (candidateId: string, duckRampFrames: number) => requestEditorialRender(request, w.address, {
        kind: "cut", subject: { stageId: "cut", version: null, candidateId }, plan: planFor(duckRampFrames), inputs: [file], writes: null, timeline: null });
      const run = (renderId: string) => runStudioEditorialRender({ db: w.db, clock: AUDIO_CLOCK, media: { store: w.store }, editorial: { worker: localProgramRunner() } }, w.address, renderId, { runner: "audio-consent" });

      // With consent on record the recording is rendered into a WAV program.
      const first = await render("candidate-1", 10);
      const rendered = await run(first.renderId);
      expect(rendered.disposition).toBe("finished");
      expect(rendered.record?.outcome?.outputs.find((item) => item.name === "program")?.mediaType).toBe("audio/wav");

      // Once the recording's consent is withdrawn, a render that reads it is held: nothing is rendered and the attempt is not spent.
      await w.withdraw();
      const second = await render("candidate-2", 5);
      expect(second.renderId).not.toBe(first.renderId);
      const held = await run(second.renderId);
      expect(held.disposition).toBe("held");
      expect(held.detail).toBe("recording consent is rights_withdrawn");
      expect(held.record).toMatchObject({ state: "queued" });
      expect(held.record?.outcome ?? null).toBeNull();
      expect((held.record?.attempt ?? 0)).toBeLessThanOrEqual(0);
      expect(await readStudioArtifact(w.db, { ...w.address, artifactId: "program-mix" })).toBeNull();
      expect(studioDigest(held.record?.planDigest ?? null)).not.toBe(studioDigest(rendered.record?.planDigest ?? null));
    } finally { await w.close(); }
  }, 120_000);
});
