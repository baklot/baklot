import { describe, expect, test } from "bun:test";
import type { ArtifactRef } from "../../../core/src/studio/common.ts";
import type { Transcript } from "../../../core/src/studio/documents/transcript.ts";
import { StateConflict, type StateDatabase } from "../../src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent } from "../../src/hosted/studio/audio/consent.ts";
import { studioRecordingsThrough } from "../../src/hosted/studio/audio/recording-gate.ts";
import { studioArtifactPointerPath, studioDigest } from "../../src/hosted/studio/contract.ts";
import { readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { studioAudioFirstCut, type StudioAudioCutRecording, type StudioAudioCutRelation } from "../../src/hosted/studio/editorial/audio-cut.ts";
import { deriveStudioAudioCaptions, writeStudioCaptions } from "../../src/hosted/studio/editorial/captions.ts";
import { cutModelOf } from "../../src/hosted/studio/editorial/cut-model.ts";
import { studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { checkCaptionTiming } from "../../src/hosted/studio/instruments/caption-timing.ts";
import { AUDIO_CLOCK } from "./fixtures/audio-recording.ts";
import { captionWorld, release } from "./fixtures/audio-locked-cut.ts";

const options = { clock: AUDIO_CLOCK, release };
const ref = ({ artifactId, revision, digest }: ArtifactRef): ArtifactRef => ({ artifactId, revision, digest });

describe("sound-only captions", () => {
  test("overlapping recordings have captions in program order and pass timing", () => {
    const recordings: StudioAudioCutRecording[] = [
      { recordingId: "R01", order: 1, file: { artifactId: "recording/R01/1", revision: 1, digest: studioDigest("first recording") }, frames: 180 },
      { recordingId: "R02", order: 2, file: { artifactId: "recording/R02/1", revision: 1, digest: studioDigest("second recording") }, frames: 180 },
    ];
    const relation: StudioAudioCutRelation = { from: "R01", to: "R02", relation: "j_cut", overlapFrames: 45, intent: "Carry the answer into the next recording." };
    const cut = studioAudioFirstCut(recordings, new Map([["R01~R02", relation]]), 30)!;
    const model = cutModelOf(cut.timeline, cut.soundEdit, new Map(), null, null, "audio");
    const transcripts = new Map<string, Transcript>([
      ["R01", {
        schemaVersion: 1, recordingId: "R01", recording: recordings[0]!.file, text: "Early. Late.", words: [
          { text: "Early.", startMs: 0, endMs: 1000 }, { text: "Late.", startMs: 5000, endMs: 6000 },
        ]
      }],
      ["R02", {
        schemaVersion: 1, recordingId: "R02", recording: recordings[1]!.file, text: "Overlap.", words: [
          { text: "Overlap.", startMs: 0, endMs: 1000 },
        ]
      }],
    ]);
    const captions = deriveStudioAudioCaptions(model, transcripts);
    expect(captions).not.toBeNull();
    expect(captions!.cues.map(({ cueId, fromFrame }) => [cueId, fromFrame])).toEqual([["R01-1", 0], ["R02-1", 135], ["R01-2", 150]]);
    expect(checkCaptionTiming({ captions, soundEdit: cut.soundEdit, timeline: cut.timeline }).result).toBe("pass");
  });
});

/** Interpose only after the consent-filtered transcript transaction has committed. */
function afterTranscriptRead(w: { db: StateDatabase; address: { accountId: string; productionId: string } }, effect: () => Promise<void>): { db: StateDatabase; didRun: () => boolean } {
  let fired = false;
  const setPointer = studioArtifactPointerPath(w.address.accountId, w.address.productionId, "recording-set");
  const result = {
    didRun: () => fired,
    db: {
      get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
      async transaction<T>(body: Parameters<StateDatabase["transaction"]>[0]): Promise<T> {
        let touchedSet = false;
        const result = await w.db.transaction((tx) => body({
          ...tx, get: async <V>(path: string) => {
            if (path === setPointer) touchedSet = true;
            return tx.get<V>(path);
          }
        })) as T;
        if (!fired && touchedSet && Array.isArray(result) && result.some((entry) => entry && typeof entry === "object" && "words" in entry)) {
          fired = true;
          await effect();
        }
        return result;
      },
    },
  };
  studioRecordingsThrough(result.db, w.db);
  return result;
}

describe("caption recording consent", () => {
  test("captions cite their exact transcript and become held on withdrawal", async () => {
    const w = await captionWorld();
    try {
      expect(await writeStudioCaptions(w.db, w.address, options)).toEqual({ changed: true, waiting: false });
      const stored = await readStudioArtifact(w.db, { ...w.address, artifactId: "captions" });
      expect(stored?.content).toMatchObject({ timingSource: "narration_cues", cues: [{ text: "A recorded answer." }] });
      expect(stored?.revision.inputs).toContainEqual(w.transcriptRef);
      const before = studioArtifactInputDigest((await readStudioProductionView(w.db, w.address, release)).state, "captions");
      if (!before.ok) throw new Error(before.reasons.join("; "));
      expect(stored?.revision.inputDigest).toBe(before.digest);
      await writeStudioArtifact(w.db, {
        lineage: { from: "sources", refs: [w.file] },
        ...w.address, artifactId: w.transcriptRef.artifactId, type: "transcript", baseRevision: w.transcriptRef.revision,
        content: { ...w.transcript, text: "A corrected answer.", words: [{ text: "A corrected answer.", startMs: 0, endMs: 1500 }] },
        author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: "Corrected fixture transcript",
        inputs: [w.file], inputDigest: w.file.digest
      }, { clock: AUDIO_CLOCK });
      const after = studioArtifactInputDigest((await readStudioProductionView(w.db, w.address, release)).state, "captions");
      if (!after.ok) throw new Error(after.reasons.join("; "));
      expect(after.digest).not.toBe(before.digest);
      await w.withdraw();
      const scope = { refs: [ref(stored!.revision)], digests: [] };
      const snapshot = await captureStudioAudioConsent(w.db, w.address, scope);
      const hold = await w.db.transaction((tx) => studioAudioReviewConsent(tx, w.address, new Date(AUDIO_CLOCK()).toISOString(), snapshot, scope));
      expect(hold).toMatchObject({ covered: false, reason: "rights_withdrawn" });
    } finally { await w.close(); }
  });

  test("withdrawal after reading transcripts refuses the caption transaction", async () => {
    const w = await captionWorld();
    try {
      const race = afterTranscriptRead(w, () => w.withdraw());
      let failure: unknown;
      try { await writeStudioCaptions(race.db, w.address, options); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(StateConflict);
      expect((failure as Error).message).toMatch(/captions are held: recording consent is rights_withdrawn/);
      expect(race.didRun()).toBe(true);
      expect(await readStudioArtifact(w.db, { ...w.address, artifactId: "captions" })).toBeNull();
    } finally { await w.close(); }
  });

  test("a transcript pointer changed after its read refuses the caption transaction", async () => {
    const w = await captionWorld();
    try {
      let armed = false;
      const race = afterTranscriptRead(w, async () => { armed = true; });
      const pointer = studioArtifactPointerPath(w.address.accountId, w.address.productionId, w.transcriptRef.artifactId);
      const racedDb: StateDatabase = {
        ...race.db, get: async <T>(path: string): Promise<T | null> => {
          const value = await race.db.get<T>(path);
          if (armed && path === pointer) {
            armed = false;
            await writeStudioArtifact(w.db, {
              lineage: { from: "sources", refs: [w.file] },
              ...w.address, artifactId: w.transcriptRef.artifactId, type: "transcript", baseRevision: w.transcriptRef.revision,
              content: { ...w.transcript, text: "A changed answer.", words: [{ text: "A changed answer.", startMs: 0, endMs: 1500 }] },
              author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: "Corrected fixture transcript",
              inputs: [w.file], inputDigest: w.file.digest
            }, { clock: AUDIO_CLOCK });
          }
          return value;
        }
      };
      studioRecordingsThrough(racedDb, race.db);
      await expect(writeStudioCaptions(racedDb, w.address, options)).rejects.toThrow("a transcript changed while captions were made");
      expect(race.didRun()).toBe(true);
      expect(armed).toBe(false);
      expect(await readStudioArtifact(w.db, { ...w.address, artifactId: "captions" })).toBeNull();
    } finally { await w.close(); }
  });
});
