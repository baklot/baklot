import { describe, expect, test } from "bun:test";
import type { ArtifactRef, ArtifactType } from "../../../core/src/studio/common.ts";
import type { Transcript } from "../../../core/src/studio/documents/transcript.ts";
import { StateConflict, type Json, type StateDatabase } from "../../src/hosted/production-state.ts";
import { canonicalStateJson, publishJsonValue } from "../../src/hosted/state-values.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent } from "../../src/hosted/studio/audio/consent.ts";
import { prepareStudioDecisionConsent } from "../../src/hosted/studio/audio/consent-fence.ts";
import { studioRecordingsThrough } from "../../src/hosted/studio/audio/recording-gate.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { studioCommissionPolicy } from "../../src/hosted/studio/commission.ts";
import { CUT_UNIT, studioArtifactPointerPath, studioDigest, studioHeadPath, studioPolicyPath, studioProductionScope } from "../../src/hosted/studio/contract.ts";
import { loadStudioBindingState, openStudioCutReview, readStudioLiveReviewBindings, readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { readStudioHead } from "../../src/hosted/studio/controller-core.ts";
import { deriveEditDecision } from "../../src/hosted/studio/edit-decision.ts";
import { studioAudioFirstCut, type StudioAudioCutRecording, type StudioAudioCutRelation } from "../../src/hosted/studio/editorial/audio-cut.ts";
import { deriveStudioAudioCaptions, writeStudioCaptions } from "../../src/hosted/studio/editorial/captions.ts";
import { cutModelOf } from "../../src/hosted/studio/editorial/cut-model.ts";
import { studioArtifactInputDigest, studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { checkCaptionTiming } from "../../src/hosted/studio/instruments/caption-timing.ts";
import { STUDIO_RUN_FORMAT } from "../../src/hosted/studio/kind.ts";
import { studioPipelineFor } from "../../src/hosted/studio/pipelines.ts";
import { prepareStudioDecision, recordStudioDecision } from "../../src/hosted/studio/review.ts";
import { AUDIO_CLOCK, audioRecordingFixture } from "./fixtures/audio-recording.ts";
import { passkeyResponse, testPasskeyVerifier } from "./fixtures/greenlight-passkey.ts";
import { f1Release } from "./fixtures/synthetic-production.ts";

const release = f1Release();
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

/** A real recording, transcript, edit and accepted cut, with only the cut unit seeded in the in-memory run. */
async function captionWorld() {
  const w = await audioRecordingFixture({ recordingId: "R01" });
  try {
    await w.grant();
    const added = await addStudioRecording(w.rt, w.address, w.input);
    const file = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
    const transcript: Transcript = {
      schemaVersion: 1, recordingId: "R01", recording: file, text: "A recorded answer.", words: [
        { text: "A", startMs: 0, endMs: 300 }, { text: "recorded", startMs: 300, endMs: 800 }, { text: "answer.", startMs: 800, endMs: 1500 },
      ]
    };
    const transcriptId = "transcript/R01/1";
    const transcriptInput = studioArtifactInputDigest(await loadStudioBindingState(w.db, w.address), transcriptId);
    if (!transcriptInput.ok) throw new Error(transcriptInput.reasons.join("; "));
    const storedTranscript = await writeStudioArtifact(w.db, {
      lineage: { from: "sources", refs: [file] },
      ...w.address, artifactId: transcriptId, type: "transcript", baseRevision: null,
      content: transcript, author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: "Transcribed fixture recording",
      inputs: [file], inputDigest: transcriptInput.digest
    }, { clock: AUDIO_CLOCK });
    const cut = studioAudioFirstCut([{ recordingId: "R01", order: 1, file, frames: 60 }], new Map(), 30)!;
    const writeDoc = async (artifactId: string, type: ArtifactType, content: Json) => {
      const old = await readStudioArtifact(w.db, { ...w.address, artifactId });
      return writeStudioArtifact(w.db, {
        lineage: { from: "sources", refs: [file] },
        ...w.address, artifactId, type, baseRevision: old?.revision.revision ?? null,
        content, author: w.person, origin: "human_edit", summary: "Caption test edit"
      }, { clock: AUDIO_CLOCK });
    };
    const timeline = await writeDoc("timeline", "timeline", cut.timeline as unknown as Json);
    const sound = await writeDoc("sound-edit", "sound-edit", cut.soundEdit as unknown as Json);
    const decisionState = await loadStudioBindingState(w.db, w.address);
    const decisionInput = studioArtifactInputDigest(decisionState, "edit-decision");
    if (!decisionInput.ok) throw new Error(decisionInput.reasons.join("; "));
    const editDecision = await writeStudioArtifact(w.db, {
      lineage: { from: "sources", refs: [ref(timeline), ref(sound), file] },
      ...w.address, artifactId: "edit-decision", type: "edit-decision", baseRevision: null,
      content: deriveEditDecision(cut.timeline, cut.soundEdit, decisionState) as unknown as Json, author: { kind: "system", component: "studio.edit-decision" },
      origin: "transform", summary: "Derived fixture edit", inputs: [ref(timeline), ref(sound)], inputDigest: decisionInput.digest
    }, { clock: AUDIO_CLOCK });

    // Seed a cut-only run as in evaluation.test.ts, with current instrument evidence; the real review records the human acceptance.
    const policy = studioCommissionPolicy(w.address.productionId, w.person, new Date(AUDIO_CLOCK()).toISOString(), { medium: "audio", release, confirmed: {} });
    await w.db.transaction(async (tx) => tx.set(studioPolicyPath(w.address.accountId, w.address.productionId, 1), policy));
    const state = await loadStudioBindingState(w.db, w.address, release);
    const binding = studioGateBinding(state, CUT_UNIT, "cut_lock", "instrument");
    if (!binding.ok) throw new Error(`cut binding: ${binding.reasons.join("; ")}`);
    const pipeline = studioPipelineFor("audio");
    const at = new Date(AUDIO_CLOCK()).toISOString();
    const run = {
      schemaVersion: 1, id: "caption-fixture", pipelineId: pipeline.id, status: "active", activeStationIndex: 1,
      stations: pipeline.stations.map((station) => ({
        slug: station.slug, status: station.slug === "produce" ? "active" : "pending", lockedAt: null,
        units: station.slug === "produce" ? [{ id: "cut", outputs: [], requiredGates: ["cut_lock"], beats: [], gates: { cut_lock: { status: "pass", detail: "Fixture edit validity" } } }] : []
      })),
      createdAt: at, updatedAt: at
    };
    const evidence = [{
      station: "produce", unitId: "cut", gate: "cut_lock", binding: binding.binding,
      evidenceId: "fixture-cut-validity", instrumentAvailable: true, result: "pass", authority: "instrument", recordedAt: at
    }];
    const runRef = await publishJsonValue(w.db, studioProductionScope(w.address.accountId, w.address.productionId), "studio-run", JSON.parse(canonicalStateJson({ format: STUDIO_RUN_FORMAT, run, evidence })));
    const head = await readStudioHead(w.db, w.address);
    if (!head) throw new Error("fixture controller head missing");
    await w.db.transaction(async (tx) => tx.set(studioHeadPath(w.address.accountId, w.address.productionId), { ...head, runRef }));
    const review = await openStudioCutReview(w.db, w.address, {
      release, eligibleReviewersByRole: { owner: [w.person] },
      viewingDigests: [file.digest], workingDocumentsShown: []
    }, { clock: AUDIO_CLOCK });
    const prepared = await prepareStudioDecision(w.db, w.address, { actor: w.person, version: review.version, decision: { value: "approve" } }, { clock: AUDIO_CLOCK });
    const live = await readStudioLiveReviewBindings(w.db, w.address, release, prepared.challengeId);
    const consent = await prepareStudioDecisionConsent(w.rt, w.address, { refs: [ref(editDecision)] });
    await recordStudioDecision(w.db, w.address, { challengeId: prepared.challengeId, actor: w.person, response: passkeyResponse(prepared) },
      { verifier: testPasskeyVerifier, clock: AUDIO_CLOCK, live, consent });
    const lock = (await readStudioProductionView(w.db, w.address, release)).state.qualified?.get("locked")?.get("cut");
    if (!lock || "unavailable" in lock) throw new Error(`fixture cut did not lock: ${JSON.stringify(lock)}`);
    return { ...w, file, transcript, transcriptRef: ref(storedTranscript), cut };
  } catch (error) { await w.close(); throw error; }
}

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
