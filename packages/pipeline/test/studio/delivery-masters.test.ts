import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { ArtifactType } from "../../../core/src/studio/common.ts";
import type { DeliveryWork } from "../../../core/src/studio/delivery-work.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { studioDigest, studioHeadPath, studioProductionScope } from "../../src/hosted/studio/contract.ts";
import { loadStudioRun, readStudioHead } from "../../src/hosted/studio/controller-core.ts";
import { studioPipelineFor } from "../../src/hosted/studio/pipelines.ts";
import { publishJsonValue } from "../../src/hosted/state-values.ts";
import { readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { runStudioMastersWork, studioMastersStart } from "../../src/hosted/studio/delivery/masters.ts";
import { studioRecordingsOpen } from "../../src/hosted/studio/audio/recording-gate.ts";
import { readStudioMasterWork, studioDeliveryFencedDatabase, StudioDeliverySuperseded, type StudioDeliveryLease } from "../../src/hosted/studio/delivery/work.ts";
import { rederiveStudioEditDecision } from "../../src/hosted/studio/edit-decision.ts";
import { studioAudioFirstCut } from "../../src/hosted/studio/editorial/audio-cut.ts";
import { graphStateOf } from "../../src/hosted/studio/evaluation.ts";
import { studioArtifactCurrency, studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { readStageBinding, readStageCallsHead, studioStageCallPath, studioStageCallsHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import soundSpec from "../../../../contracts/studio/documents/master-spec/valid-podcast-sound.json";
import { AUDIO_CLOCK, AUDIO_ID, audioRecordingFixture } from "./fixtures/audio-recording.ts";
import { studioDeliverySlug, studioExportFilename, studioHandoffFilename, studioMasterFilename, studioPodcastChapters, studioSidecarFilename, studioTimelineFilename, studioWebVtt } from "../../src/hosted/studio/delivery/sidecars.ts";
import { StudioDeliveryFailure } from "../../src/hosted/studio/delivery/failure.ts";
import type { Script } from "../../../core/src/studio/documents/script.ts";
import type { PictureMasterSpec } from "../../../core/src/studio/documents/master-spec.ts";
import { MASTER_MP3_SAMPLE_ALLOWANCE, masterSoundLengthDifference, type MasterOutcome } from "../../../bridge/src/inspection/master-contract.ts";
import type { ArtifactDigest } from "../../../core/src/domain.ts";
import type { DeliveryFailureCode } from "../../../core/src/studio/delivery-work.ts";
import { assertStudioMasterOutcome } from "../../src/hosted/studio/delivery/master-check.ts";
import { masterSpecConstraint } from "../../src/hosted/studio/delivery/master-spec-constraints.ts";

const cues = [
  { cueId: "line-two", fromFrame: 30, toFrame: 48, text: "Second" },
  { cueId: "line-one", fromFrame: 1, toFrame: 25, text: "A & B < C > D" },
];
const script: Script = { schemaVersion: 1, scenes: [
  { id: "one", heading: "First scene", argumentPurpose: "one", beatIds: ["beat-one"] },
  { id: "two", heading: 'Second "scene"', argumentPurpose: "two", beatIds: ["beat-two"] },
], lines: [ { id: "line-one", beatId: "beat-one", text: "first" }, { id: "line-two", beatId: "beat-two", text: "second" } ] };

describe("delivery sidecars", () => {
  test("writes sorted and escaped WebVTT byte for byte", () => {
    expect(studioWebVtt(cues, 24)).toBe(readFileSync(new URL("./fixtures/delivery-sidecar.vtt", import.meta.url), "utf8"));
  });
  test("writes chapters byte for byte and refuses a missing cue", () => {
    expect(studioPodcastChapters(script, cues, 24)).toBe(readFileSync(new URL("./fixtures/delivery-chapters.json", import.meta.url), "utf8"));
    try { studioPodcastChapters(script, cues.slice(0, 1), 24); throw new Error("accepted missing cue"); }
    catch (error) { expect(error).toBeInstanceOf(StudioDeliveryFailure); expect((error as StudioDeliveryFailure).code).toBe("spec_missing"); expect((error as Error).message).toBe("chapters need a caption cue for line line-one"); }
  });
  test("names files from a bounded production slug", () => {
    expect(studioDeliverySlug("  The Work & Life! ")).toBe("the-work-life");
    expect(studioDeliverySlug("!!!")).toBe("production");
    expect(studioDeliverySlug("x".repeat(80))).toHaveLength(48);
    expect(studioMasterFilename("My Film", "16x9", "mp4")).toBe("my-film-16x9.mp4");
    expect(studioSidecarFilename("My Film", "16x9", "captions")).toBe("my-film-16x9-captions.vtt");
    expect(studioSidecarFilename("My Film", "sound", "chapters")).toBe("my-film-sound-chapters.json");
    expect(studioHandoffFilename("My Film", 2)).toBe("my-film-v2.otioz");
    expect(studioTimelineFilename("My Film", 2)).toBe("my-film-v2.otio");
    expect(studioExportFilename("My Film", 2)).toBe("my-film-audit-2.json");
  });
});

describe("master output guards", () => {
  const spec: PictureMasterSpec = { schemaVersion: 1, deliverableId: "16x9", kind: "picture", container: "mp4", codec: "h264", colour: "bt709",
    raster: { width: 1920, height: 1080 }, fps: 24, audio: { codec: "aac", sampleRate: 48000, channels: 2 }, captionFormat: "none",
    loudness: { targetLufs: -16, toleranceLu: 1, maxLoudnessRangeLu: 10, maxTruePeakDbfs: -1 } };
  const source = { container: "mp4", videoCodec: "h264", audioCodec: "aac", width: 1920, height: 1080, fps: 24, frames: 100,
    sampleRate: 48000, channels: 2, sampleCount: 200000, integratedLufs: -18, loudnessRangeLu: 5, truePeakDbfs: -4 };
  const output = { ...source, integratedLufs: -16, truePeakDbfs: -2 };
  const outcome: MasterOutcome = { kind: "master", gainDb: 2, probe: source,
    loudness: { integratedLufs: -18, loudnessRangeLu: 5, truePeakDbfs: -4 },
    output: { digest: `sha256:${"a".repeat(64)}` as ArtifactDigest, bytes: 1, facts: output, loudness: { integratedLufs: -16, loudnessRangeLu: 5, truePeakDbfs: -2 } },
    commands: { encode: "encode", probe: "probe", loudness: "loudness" }, tool: { name: "ffmpeg", version: "1" } };
  function rejected(value: MasterOutcome, code: DeliveryFailureCode, format = spec): void {
    try { assertStudioMasterOutcome(format, value, 100); throw new Error("accepted invalid output"); }
    catch (error) { expect(error).toBeInstanceOf(StudioDeliveryFailure); expect((error as StudioDeliveryFailure).code).toBe(code); expect((error as StudioDeliveryFailure).deliverableId).toBe("16x9"); }
  }
  test("accepts a measured conforming master", () => { expect(() => assertStudioMasterOutcome(spec, outcome, 100)).not.toThrow(); });
  test("checks each picture deliverable constraint and kind", () => {
    const picture = { kind: "picture" as const, aspect: "16:9" as const, resolution: { width: 1920, height: 1080 }, fps: 24 };
    expect(masterSpecConstraint(spec, picture)).toBeNull();
    expect(masterSpecConstraint({ ...spec, raster: { width: 1280, height: 800 } }, picture)).toBe("aspect_differs");
    expect(masterSpecConstraint({ ...spec, raster: { width: 3840, height: 2160 } }, picture)).toBe("cannot_upscale");
    expect(masterSpecConstraint({ ...spec, fps: 30 }, picture)).toBe("rate_differs");
    expect(masterSpecConstraint(spec, { kind: "sound", mixTarget: "stereo" })).toBe("format_differs");
  });
  test("rejects upscaling", () => { rejected({ ...outcome, probe: { ...source, width: 1280, height: 720 } }, "cannot_upscale"); });
  test("rejects source true peak after gain", () => { rejected({ ...outcome, loudness: { ...outcome.loudness, truePeakDbfs: -2 } }, "true_peak"); });
  test("rejects wrong output loudness", () => { rejected({ ...outcome, output: { ...outcome.output, loudness: { ...outcome.output.loudness, integratedLufs: -20 } } }, "loudness"); });
  test("rejects a frame count change", () => { rejected({ ...outcome, output: { ...outcome.output, facts: { ...output, frames: 99 } } }, "frames_differ"); });
  test("rejects a master whose playable sound is shorter than the program's", () => { rejected({ ...outcome, output: { ...outcome.output, facts: { ...output, sampleCount: 100000 } } }, "frames_differ"); });
  test("rejects a master or a program whose playable sound was not measured", () => {
    rejected({ ...outcome, output: { ...outcome.output, facts: { ...output, sampleCount: null } } }, "source_unreadable");
    rejected({ ...outcome, probe: { ...source, sampleCount: null } }, "source_unreadable");
  });
  test("lets only an MP3 differ by a frame, and a rate conversion by the sample it rounds", () => {
    const pair = (container: string, rate: number, count: number) => masterSoundLengthDifference({ sampleCount: 144000, sampleRate: 48000 }, { sampleCount: count, sampleRate: rate, container });
    expect(pair("mp3", 44100, 132300)).toEqual({ expected: 132300, actual: 132300, allowed: MASTER_MP3_SAMPLE_ALLOWANCE });
    expect(pair("wav", 48000, 144000)).toEqual({ expected: 144000, actual: 144000, allowed: 0 });
    expect(pair("m4a", 44100, 132300)?.allowed).toBe(1);
    expect(masterSoundLengthDifference({ sampleCount: null, sampleRate: 48000 }, { sampleCount: 1, sampleRate: 48000, container: "wav" })).toBeNull();
  });
  test("rejects a different output format", () => { rejected({ ...outcome, output: { ...outcome.output, facts: { ...output, container: "wav" } } }, "format_differs"); });
  test("rejects a gain the worker did not compute from the measured loudness", () => { rejected({ ...outcome, gainDb: 1 }, "loudness"); });
});

describe("an audio-medium production", () => {
  /** A locked sound-only podcast: one granted recording, its cut, the program mix, Master format written and accepted by the owner, and (unless left out) its captions. */
  async function soundProduction(options: { readonly captions: boolean; readonly staleMix?: boolean }) {
    const w = await audioRecordingFixture();
    await w.grant();
    const added = await addStudioRecording(w.rt, w.address, w.input);
    await ensureStudioTitle(w.db, w.address, "A recorded conversation");
    const recording = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
    const cut = studioAudioFirstCut([{ recordingId: AUDIO_ID, order: 1, file: recording, frames: 60 }], new Map(), 30);
    if (!cut) throw new Error("audio cut missing");
    for (const [artifactId, content] of [["timeline", cut.timeline], ["sound-edit", cut.soundEdit]] as const) {
      await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [recording] }, ...w.address, artifactId, type: artifactId, baseRevision: null,
        content: content as unknown as Json, author: w.person, origin: "human_edit", summary: "The audio cut" }, { clock: AUDIO_CLOCK });
    }
    await rederiveStudioEditDecision(w.db, w.address, { clock: AUDIO_CLOCK });
    // The recording fixture's short run is enough for intake, not the evaluator: give it the audio pipeline's stations.
    const studioHead = await readStudioHead(w.db, w.address);
    if (!studioHead) throw new Error("studio head missing");
    const run = await loadStudioRun(w.db, w.address, studioHead);
    const pipeline = studioPipelineFor("audio");
    const at = new Date(AUDIO_CLOCK()).toISOString();
    const stations = pipeline.stations.map((station, index) => ({ slug: station.slug, status: index === 0 ? "locked" : "pending", lockedAt: index === 0 ? at : null, units: [] }));
    const runRef = await publishJsonValue(w.db, studioProductionScope(w.address.accountId, w.address.productionId), "studio-run",
      { ...run, run: { schemaVersion: 1, id: `run-${w.address.productionId}`, pipelineId: pipeline.id, status: "active", activeStationIndex: 1, stations, createdAt: at, updatedAt: at } } as unknown as Json);
    await w.db.transaction(async (tx) => tx.set(studioHeadPath(w.address.accountId, w.address.productionId), { ...studioHead, runRef }));
    const stateOf = async () => (await readStudioProductionView(w.db, w.address, STUDIO_GATE_RELEASE)).state;
    const edit = (await stateOf()).artifacts.get("edit-decision");
    if (!edit) throw new Error("edit decision missing");
    const sources = [{ artifactId: "edit-decision", revision: edit.revision, digest: edit.digest }, recording];
    // Each artifact is recorded under the inputs the graph reads now, as the studio's own writers record it; a stale one is recorded under an earlier edit's.
    const made = async (artifactId: string, type: ArtifactType, content: Json | null, digest: string | undefined, stale = false) => {
      const state = await stateOf();
      const input = studioArtifactInputDigest(state, artifactId);
      if (!input.ok) throw new Error(`${artifactId} has no binding: ${input.reasons.join("; ")}`);
      await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: sources }, ...w.address, artifactId, type, baseRevision: state.artifacts.get(artifactId)?.revision ?? null,
        content, ...(digest === undefined ? {} : { digest }), author: { kind: "system", component: "test" }, origin: "transform", summary: "Made for the masters test", inputs: sources,
        inputDigest: stale ? studioDigest("an earlier edit") : input.digest }, { clock: AUDIO_CLOCK });
    };
    const owner = { ...w.address, unitId: "audio", operation: "masters-fixture" };
    const wav = await w.store.put(owner, Buffer.from("mixed program WAV"), "audio/wav");
    if (options.captions) await made("captions", "captions", { schemaVersion: 1, timingSource: "narration_cues", cues: [{ cueId: `${AUDIO_ID}-1`, text: "Hello", fromFrame: 0, toFrame: 30 }] }, undefined);
    await made("program-mix", "program-mix", null, wav.digest, options.staleMix);
    const before = await stateOf();
    const deliverables = before.artifacts.get("deliverables");
    const binding = studioArtifactInputDigest(before, "master-spec/audio");
    if (!deliverables || !binding.ok) throw new Error(`master-spec/audio has no binding: ${binding.ok ? "no deliverables" : binding.reasons.join("; ")}`);
    await writeStudioArtifact(w.db, { lineage: { from: "human_input" }, ...w.address, artifactId: "master-spec/audio", type: "master-spec", baseRevision: null,
      content: { ...soundSpec, deliverableId: "audio" } as unknown as Json, author: w.person, origin: "human_edit", inputDigest: binding.digest,
      inputs: [{ artifactId: "deliverables", revision: deliverables.revision, digest: deliverables.digest }], summary: "The podcast sound format" }, { clock: AUDIO_CLOCK });
    // The owner accepts Master format: a call by a person on the binding the stage reads now.
    const { binding: stage } = await readStageBinding(w.db, w.address, loadStudioStageRegistry().byId["master-spec"]!, STUDIO_GATE_RELEASE);
    const head = await readStageCallsHead(w.db, w.address, "master-spec");
    await w.db.transaction(async (tx) => {
      tx.set(studioStageCallPath(w.address, "master-spec", "call_format_accept"), { schemaVersion: 1, id: "call_format_accept", productionId: w.address.productionId, stageId: "master-spec",
        call: "accept", binding: stage, version: 1, noteIds: [], actor: w.person, createdAt: new Date(AUDIO_CLOCK()).toISOString() });
      tx.set(studioStageCallsHeadPath(w.address, "master-spec"), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: w.address.productionId, stageId: "master-spec", callIds: [...(head?.callIds ?? []), "call_format_accept"] });
    });
    return { w, stateOf };
  }

  test("masters start for a podcast whose captions, script and current program mix are in place and whose Master format the owner accepted", async () => {
    const { w, stateOf } = await soundProduction({ captions: true });
    try {
      const state = await stateOf();
      expect(state.artifacts.get("captions")).toBeDefined();
      expect(state.artifacts.get("script")).toBeDefined();
      expect(studioArtifactCurrency(graphStateOf(state), "program-mix").current).toBe(true);
      expect(studioArtifactCurrency(graphStateOf(state), "master-spec/audio").current).toBe(true);
      expect(await studioMastersStart(w.rt, w.address)).toMatchObject({ inputDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) });
    } finally { await w.close(); }
  }, 120_000);

  test("without captions the masters never start, and the stage names the captions as what it waits for", async () => {
    const { w, stateOf } = await soundProduction({ captions: false });
    try {
      const state = await stateOf();
      expect(state.artifacts.get("captions")).toBeUndefined();
      expect(studioArtifactCurrency(graphStateOf(state), "program-mix").current).toBe(true);
      expect(await studioMastersStart(w.rt, w.address)).toBeNull();
      expect((await readStudioMasterWork(w.db, w.address, "UTC", AUDIO_CLOCK())).line).toContain("Titles & captions");
    } finally { await w.close(); }
  }, 120_000);

  test("a program mix made under an earlier edit is refused: masters neither start nor run", async () => {
    const { w, stateOf } = await soundProduction({ captions: true, staleMix: true });
    try {
      expect(studioArtifactCurrency(graphStateOf(await stateOf()), "program-mix").current).toBe(false);
      expect(await studioMastersStart(w.rt, w.address)).toBeNull();
      const lease: StudioDeliveryLease = { epoch: null, renew: async () => {}, assertHeld: async () => {} };
      const record = { inputDigest: studioDigest("masters of an earlier mix") } as DeliveryWork;
      await expect(runStudioMastersWork(w.rt, w.address, record, lease)).rejects.toBeInstanceOf(StudioDeliverySuperseded);
      expect(await readStudioArtifact(w.db, { ...w.address, artifactId: "master/audio" })).toBeNull();
    } finally { await w.close(); }
  }, 120_000);

  test("the delivery fence answers for recording as the store under it does, so the package review of a sound-only production is not held as closed", async () => {
    const w = await audioRecordingFixture();
    try {
      const lease: StudioDeliveryLease = { epoch: null, renew: async () => {}, assertHeld: async () => {} };
      expect(studioRecordingsOpen(w.db)).toBe(true);
      expect(studioRecordingsOpen(studioDeliveryFencedDatabase(w.db, lease))).toBe(true);
    } finally { await w.close(); }
    const closed = await audioRecordingFixture({ recordings: "closed" });
    try { expect(studioRecordingsOpen(studioDeliveryFencedDatabase(closed.db, { epoch: null, renew: async () => {}, assertHeld: async () => {} }))).toBe(false); }
    finally { await closed.close(); }
  });

  test("chapters find a scene's line through the recording that carries it, as a sound-only cut names its cues", () => {
    const cues = [{ cueId: "R02-1", fromFrame: 90, toFrame: 120, text: "Second" }, { cueId: "R01-2", fromFrame: 40, toFrame: 80, text: "Later" }, { cueId: "R01-1", fromFrame: 1, toFrame: 39, text: "First" }];
    const recordings = [{ id: "R01", lineIds: ["line-one"] }, { id: "R02", lineIds: ["line-two"] }];
    expect(studioPodcastChapters(script, cues, 24, recordings)).toBe('{"version":"1.2.0","chapters":[{"startTime":0.041,"title":"First scene"},{"startTime":3.750,"title":"Second \\"scene\\""}]}');
    try { studioPodcastChapters(script, cues, 24); throw new Error("accepted cues no recording explains"); }
    catch (error) { expect(error).toBeInstanceOf(StudioDeliveryFailure); expect((error as Error).message).toBe("chapters need a caption cue for line line-one"); }
  });
});
