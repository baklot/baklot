import { expect, test } from "bun:test";
import type { StudioEditorialRender } from "../../../core/src/studio/editorial-render.ts";
import { hostedProductionPath, StateConflict, type Json } from "../../src/hosted/production-state.ts";
import { publishJsonValue } from "../../src/hosted/state-values.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { studioRecordingsThrough } from "../../src/hosted/studio/audio/recording-gate.ts";
import { ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { studioHeadPath, studioProductionScope } from "../../src/hosted/studio/contract.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { loadStudioRun, readStudioHead } from "../../src/hosted/studio/controller-core.ts";
import { rederiveStudioEditDecision } from "../../src/hosted/studio/edit-decision.ts";
import { studioAudioFirstCut } from "../../src/hosted/studio/editorial/audio-cut.ts";
import { completeFinishingRender } from "../../src/hosted/studio/editorial/finishing-advance.ts";
import { finishingStageAcceptances } from "../../src/hosted/studio/editorial/finishing-candidates.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { studioAudioReviewSourceScope } from "../../src/hosted/studio/audio/consent.ts";
import { finishingReviewSource } from "../../src/hosted/studio/editorial/review-sources-finishing.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { lockStudioProduce, resolveStudioUnits } from "../../src/hosted/studio/lock.ts";
import { studioPipelineFor } from "../../src/hosted/studio/pipelines.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { runStudioReviewMedia, studioPlayerMade, studioReviewMediaFor, studioViewMediaDigests, type StudioReviewRuntime } from "../../src/hosted/studio/review-media.ts";
import { readStageBinding, readStageCalls, readStageCallsHead, studioStageCallPath, studioStageCallsHeadPath, type StageId } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { readStudioStageCallView, readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { assertStudioConsentFence, prepareStudioDecisionConsent, STUDIO_RECORDING_HELD_LINE, StudioConsentHeld } from "../../src/hosted/studio/audio/consent-fence.ts";
import { studioStageDecisionSubject } from "../../src/hosted/studio/stage-calls.ts";
import { studioStageCall } from "../../src/hosted/studio/front-door.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import type { StateTransaction } from "../../src/hosted/production-state.ts";
import { AUDIO_CLOCK, AUDIO_ID, audioRecordingFixture } from "./fixtures/audio-recording.ts";
import { ADDRESS, OWNER, clock, committedFixture, lockIntent, passAllShots, passAssembly, passAudio, passCutLock, runtimeOf, seedWorld, takeRefs, writeCut } from "./fixtures/produce-flow.ts";
import { spend } from "./fixtures/l-prod-world.ts";

test("audio Final checks requires the current Sound edit, Mix and Chapters calls", async () => {
  const w = await audioRecordingFixture();
  try {
    // This fixture is for stage-call reads; its shortened engine run is not evaluable.
    await w.db.transaction(async (tx) => tx.delete(studioHeadPath(w.address.accountId, w.address.productionId)));
    for (const artifactId of ["sound-edit", "mix", "titles"] as const) {
      await writeStudioArtifact(w.db, {
        lineage: { from: "human_input" },
        ...w.address, artifactId, type: artifactId, baseRevision: null,
        content: committedFixture(artifactId), author: w.person, origin: "human_edit", summary: "Finishing fixture"
      }, { clock: AUDIO_CLOCK });
    }
    const state = await loadStudioBindingState(w.db, w.address);
    const call = async (stageId: "sound-edit" | "mix" | "titles-captions", decision: "accept" | "send_back", id: string) => {
      const { binding } = await readStageBinding(w.db, w.address, loadStudioStageRegistry().byId[stageId]);
      const head = await readStageCallsHead(w.db, w.address, stageId);
      await w.db.transaction(async (tx) => {
        tx.set(studioStageCallPath(w.address, stageId, id), {
          schemaVersion: 1, id, productionId: w.address.productionId,
          stageId, call: decision, binding, version: 1, noteIds: decision === "send_back" ? ["note_sound_changes"] : [], actor: w.person, createdAt: new Date(AUDIO_CLOCK()).toISOString()
        });
        tx.set(studioStageCallsHeadPath(w.address, stageId), {
          format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: w.address.productionId,
          stageId, callIds: [...(head?.callIds ?? []), id]
        });
      });
    };
    await call("mix", "accept", "call_mix_accept");
    await call("titles-captions", "accept", "call_chapters_accept");
    const refused = { ok: false, line: "Accept Sound edit, Mix and Chapters & transcript first." };
    expect(await finishingStageAcceptances(w.rt, w.address, state)).toMatchObject(refused);
    await call("sound-edit", "accept", "call_sound_accept");
    expect(await finishingStageAcceptances(w.rt, w.address, state)).toEqual({ ok: true });
    await call("sound-edit", "send_back", "call_sound_send_back");
    expect(await finishingStageAcceptances(w.rt, w.address, state)).toMatchObject(refused);
    await call("sound-edit", "accept", "call_sound_reaccepted");
    expect(await finishingStageAcceptances(w.rt, w.address, state)).toEqual({ ok: true });
    const previous = await readStudioArtifact(w.db, { ...w.address, artifactId: "sound-edit" });
    if (!previous || !previous.content || typeof previous.content !== "object" || Array.isArray(previous.content)) throw new Error("sound edit missing");
    await writeStudioArtifact(w.db, {
      lineage: { from: "human_input" },
      ...w.address, artifactId: "sound-edit", type: "sound-edit", baseRevision: previous.revision.revision,
      content: { ...previous.content, duckRampFrames: 4 }, author: w.person, origin: "human_edit", summary: "Revised sound edit"
    }, { clock: AUDIO_CLOCK });
    expect(await finishingStageAcceptances(w.rt, w.address, await loadStudioBindingState(w.db, w.address))).toMatchObject(refused);
  } finally { await w.close(); }
});

test("produce lock refuses when the accepted Sound edit call moves or is sent back", async () => {
  // The commit guard is medium-independent; this complete F3 picture production reaches the real lock transaction.
  const { db, release } = await seedWorld();
  await lockIntent(db, release);
  await passAllShots(db, runtimeOf(release, spend), release);
  await passAudio(db, release);
  const takes = await takeRefs(db, ["SH01", "SH02", "SH03", "SH04"]);
  await writeCut(db, takes);
  await passCutLock(db, release, takes);
  await passAssembly(db, release);
  await resolveStudioUnits(db, ADDRESS, { clock, maxClockSkewMs: 1000, release });
  const registry = loadStudioStageRegistry();
  const qc = await readStageBinding(db, ADDRESS, registry.byId.qc, release);
  const sound = await readStageBinding(db, ADDRESS, registry.byId["sound-edit"], release);
  const setCall = async (stageId: StageId, id: string, decision: "accept" | "send_back", binding: typeof qc.binding) => {
    const head = await readStageCallsHead(db, ADDRESS, stageId);
    await db.transaction(async (tx) => {
      tx.set(studioStageCallPath(ADDRESS, stageId, id), {
        schemaVersion: 1, id, productionId: ADDRESS.productionId,
        stageId, call: decision, binding, version: 1, noteIds: decision === "send_back" ? ["note_sound_changes"] : [], actor: OWNER, createdAt: new Date(clock()).toISOString()
      });
      tx.set(studioStageCallsHeadPath(ADDRESS, stageId), {
        format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: ADDRESS.productionId,
        stageId, callIds: [...(head?.callIds ?? []), id]
      });
    });
  };
  await setCall("qc", "call_qc_accept", "accept", qc.binding);
  await setCall("sound-edit", "call_sound_accept", "accept", sound.binding);
  const qcHead = await readStageCallsHead(db, ADDRESS, "qc");
  const soundHead = await readStageCallsHead(db, ADDRESS, "sound-edit");
  if (!qcHead || !soundHead) throw new Error("missing acceptance head");
  const productionBefore = await db.get(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId));
  await setCall("sound-edit", "call_sound_send_back", "send_back", sound.binding);
  const lock = (callsHead: typeof soundHead) => lockStudioProduce(db, ADDRESS, {
    clock, maxClockSkewMs: 1000, release,
    finalAcceptance: { binding: qc, callsHead: qcHead, inputs: [{ stageId: "sound-edit", binding: sound, callsHead }] }
  });
  await expect(lock(soundHead)).rejects.toBeInstanceOf(StateConflict);
  await expect(lock(soundHead)).rejects.toThrow("the sound-edit call moved");
  const newHead = await readStageCallsHead(db, ADDRESS, "sound-edit");
  if (!newHead) throw new Error("missing send-back head");
  await expect(lock(newHead)).rejects.toThrow("the sound-edit acceptance was withdrawn");
  expect(await db.get(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId))).toEqual(productionBefore);
}, 120_000);

test("audio Final checks plays the exact mixed program and holds it after consent is withdrawn", async () => {
  const w = await audioRecordingFixture();
  try {
    await w.grant();
    const added = await addStudioRecording(w.rt, w.address, w.input);
    await ensureStudioTitle(w.db, w.address, "A recorded conversation");
    const recording = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
    const cut = studioAudioFirstCut([{ recordingId: AUDIO_ID, order: 1, file: recording, frames: 60 }], new Map(), 30);
    if (!cut) throw new Error("audio cut missing");
    for (const [artifactId, content] of [["timeline", cut.timeline], ["sound-edit", cut.soundEdit]] as const) {
      await writeStudioArtifact(w.db, {
        lineage: { from: "sources", refs: [recording] },
        ...w.address, artifactId, type: artifactId, baseRevision: null,
        content: content as unknown as Json, author: w.person, origin: "human_edit", summary: "The audio cut"
      }, { clock: AUDIO_CLOCK });
    }
    await rederiveStudioEditDecision(w.db, w.address, { clock: AUDIO_CLOCK });
    const edit = await readStudioArtifact(w.db, { ...w.address, artifactId: "edit-decision" });
    if (!edit) throw new Error("edit decision missing");
    const editRef = { artifactId: "edit-decision", revision: edit.revision.revision, digest: edit.revision.digest };
    const owner = { ...w.address, unitId: "audio", operation: "program-fixture" };
    const mp3 = await w.store.put(owner, Buffer.from("not a WAV"), "audio/mpeg");
    const wav = await w.store.put(owner, Buffer.from("mixed program WAV"), "audio/wav");
    const writeProgram = async (baseRevision: number | null, digest: string, inputs: typeof editRef[]) => writeStudioArtifact(w.db, {
      lineage: { from: "sources", refs: inputs },
      ...w.address, artifactId: "program-mix", type: "program-mix", baseRevision, content: null, digest,
      author: { kind: "system", component: "test" }, origin: "transform", summary: "Mixed program", inputs, inputDigest: editRef.digest,
    }, { clock: AUDIO_CLOCK });
    await writeProgram(null, wav.digest, [recording]);
    expect(await finishingReviewSource(w.rt, w.address, 1, "qc")).toBeNull();
    await writeProgram(1, mp3.digest, [editRef, recording]);
    expect(await finishingReviewSource(w.rt, w.address, 2, "qc")).toBeNull();
    const program = await writeProgram(2, wav.digest, [editRef, recording]);
    const source = await finishingReviewSource(w.rt, w.address, program.revision, "qc");
    expect(source).toMatchObject({
      stageId: "qc", version: program.revision, title: "The final program",
      programs: [{ key: "DEFAULT_MEDIA", digest: wav.digest, mediaType: "audio/wav" }]
    });
    if (!source) throw new Error("final program has no review source");

    // Captions mark the copy only when they were made from the edit the program was mixed from: a Mix that finishes before the captions are made
    // again must not carry the words of a take the new edit no longer has.
    const captionMarkers = async () => (await finishingReviewSource(w.rt, w.address, program.revision, "qc"))?.markers.filter((marker) => marker.kind === "caption").map((marker) => marker.text) ?? [];
    const captions = (words: string, inputs: typeof editRef[], baseRevision: number | null) => writeStudioArtifact(w.db, {
      lineage: { from: "sources", refs: inputs },
      ...w.address, artifactId: "captions", type: "captions", baseRevision, content: { schemaVersion: 1, timingSource: "narration_cues", cues: [{ cueId: "interview-1", text: words, fromFrame: 0, toFrame: 30 }] },
      author: { kind: "system", component: "test" }, origin: "transform", summary: "Captions", inputs, inputDigest: editRef.digest,
    }, { clock: AUDIO_CLOCK });
    expect(await captionMarkers()).toEqual([]);
    await captions("The removed take's words", [{ ...editRef, revision: editRef.revision + 1, digest: studioDigest("an earlier or later edit") }], null);
    expect(await captionMarkers()).toEqual([]);
    await captions("The words of this edit", [editRef], 1);
    expect(await captionMarkers()).toEqual(["The words of this edit"]);
    // The captions revision the copy carries is part of the consent scope the copy is held by.
    const bound = await readStudioArtifact(w.db, { ...w.address, artifactId: "captions" });
    const scoped = studioAudioReviewSourceScope((await finishingReviewSource(w.rt, w.address, program.revision, "qc"))!);
    expect(scoped.refs).toContainEqual({ artifactId: "captions", revision: bound!.revision.revision, digest: bound!.revision.digest });

    // The recording fixture's short run is enough for intake, not the stage-view evaluator.
    const head = await readStudioHead(w.db, w.address);
    if (!head) throw new Error("studio head missing");
    const run = await loadStudioRun(w.db, w.address, head);
    const pipeline = studioPipelineFor("audio");
    const at = new Date(AUDIO_CLOCK()).toISOString();
    const stations = pipeline.stations.map((station, index) => ({
      slug: station.slug, status: index === 0 ? "locked" : "pending",
      lockedAt: index === 0 ? at : null, units: []
    }));
    const runRef = await publishJsonValue(w.db, studioProductionScope(w.address.accountId, w.address.productionId), "studio-run",
      {
        ...run, run: {
          schemaVersion: 1, id: `run-${w.address.productionId}`, pipelineId: pipeline.id, status: "active",
          activeStationIndex: 1, stations, createdAt: at, updatedAt: at
        }
      } as unknown as Json);
    await w.db.transaction(async (tx) => tx.set(studioHeadPath(w.address.accountId, w.address.productionId), { ...head, runRef }));

    // The finishing handoff requests QC for the actual written mix revision, not the Mix document version.
    const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.media, jobs: { async start() { return true; } } } };
    const render = {
      kind: "mix", state: "finished", workEpoch: null, subject: { stageId: "mix", version: 1, candidateId: null },
      writes: { artifactId: "program-mix" }, outcome: { status: "ok", outputs: [{ name: "program", digest: wav.digest, mediaType: "audio/wav" }] }
    } as StudioEditorialRender;
    await completeFinishingRender(rt, w.address, render);
    const requested = await studioReviewMediaFor(w.db, w.address, "qc", program.revision);
    if (!requested) throw new Error("finishing did not request the Final checks review copy");
    expect(requested.state.state).toBe("queued");

    const called: string[] = [];
    const tool: NonNullable<StudioReviewRuntime["media"]["tool"]> = {
      async derive(input) {
        called.push(input.program.digest);
        await input.send.authorize(); input.send.signal().throwIfAborted(); await input.send.complete?.();
        const copy = await w.store.put(input.owner, Buffer.from(`review copy ${input.program.digest}`), "audio/mp4", input.guard, input.send);
        return {
          kind: "review-media", sourceDigest: input.program.digest,
          probe: { frames: 60, rate: 30, width: null, height: null, audio: true, durationSeconds: 2 },
          sound: { durationUs: 2_000_000, loudness: { integratedLufs: -16, loudnessRangeLu: 2, truePeakDbtp: -1 } },
          copy: { digest: copy.digest, bytes: copy.bytes, mediaType: "audio/mp4", frames: 60, keyframeInterval: null, bFrames: 0, moovFirst: true },
          windows: [], preview: null, strip: null, tool: { name: "ffmpeg", version: "fixture" }
        };
      },
      async transcribe() { throw new Error("transcription is not part of this review"); },
    };
    const finished = await runStudioReviewMedia({ ...rt, media: { ...rt.media, tool } }, w.address, requested.record.id, { runner: "qc-fixture" });
    expect(finished.state, JSON.stringify(finished.failure)).toBe("finished");
    expect(called).toEqual([wav.digest]);
    const options = { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: false, timeZone: "UTC" };
    const view = await readStudioStageView(rt, w.address, w.person, "qc", options);
    expect(view.made.kind).toBe("player");
    if (view.made.kind !== "player") throw new Error("Final checks did not expose a player");
    expect(view.made.player).toMatchObject({ title: "The final program", current: program.revision, state: "ready" });
    expect(view.made.player.timelines.map((timeline) => timeline.version)).toEqual([program.revision]);
    expect(Object.values(view.made.player.timelines[0]!.media).map((media) => media.kind)).toEqual(["audio"]);
    expect(Object.values(view.made.player.timelines[0]!.media).map((media) => media.digest)).toEqual([finished.outputs!.proxies[0]!.digest]);
    // The player was read, then consent is withdrawn before the call commits: the acceptance is refused inside its own transaction.
    const shown = await readStudioStageCallView(rt, w.address, w.person, "qc", options);
    // The Recording set and final program each carry their own take lineage.
    const fences = await Promise.all((["voice", "qc"] as const).map(async (stageId) => {
      const { binding } = await readStageBinding(w.db, w.address, loadStudioStageRegistry().byId[stageId]);
      const subject = await studioStageDecisionSubject(rt, w.address, { stageId, binding });
      const fence = await prepareStudioDecisionConsent(rt, w.address, subject);
      await assertStudioConsentFence(w.db, w.address, new Date(AUDIO_CLOCK()).toISOString(), fence);
      return fence;
    }));
    let armed = true;
    const racing: StudioRuntime = {
      ...rt, db: {
        get: <T>(path: string) => rt.db.get<T>(path),
        listActions: (account, production) => rt.db.listActions(account, production),
        transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
          // The commit is the transaction opened by recordStageCall; every read before it is a view or a snapshot.
          if (armed && new Error().stack?.includes("recordStageCall")) { armed = false; await w.withdraw(); }
          return rt.db.transaction(body);
        },
      }
    };
    studioRecordingsThrough(racing.db, rt.db);
    await expect(studioStageCall(racing, w.address, { person: w.person, stageId: "qc", call: "accept", viewDigest: shown.viewDigest }, options))
      .rejects.toMatchObject({ code: "not_ready", line: STUDIO_RECORDING_HELD_LINE });
    expect(armed).toBe(false);
    for (const fence of fences) await expect(assertStudioConsentFence(w.db, w.address, new Date(AUDIO_CLOCK()).toISOString(), fence)).rejects.toBeInstanceOf(StudioConsentHeld);
    expect(await readStageCalls(w.db, w.address, "qc")).toEqual([]);
    const held = await readStudioStageView(rt, w.address, w.person, "qc", options);
    expect(held.status).toMatchObject({ stamp: "held", line: STUDIO_RECORDING_HELD_LINE });
    expect(held.made).toMatchObject({ kind: "document", blocks: [{ type: "read", text: STUDIO_RECORDING_HELD_LINE }] });
    expect(studioViewMediaDigests(held).size).toBe(0);
    const heldPlayer = await studioPlayerMade(rt, w.address, {
      stageId: "qc", title: "The final program", focus: "review", versions: [program.revision], madeBy: view.made.madeBy,
    });
    expect(heldPlayer.player).toMatchObject({ state: "failed", timelines: [], records: [] });
    expect(heldPlayer.player.line).toContain("consent is unavailable");
  } finally { await w.close(); }
}, 120_000);

test("the Recording decision follows the current recording set", async () => {
  const w = await audioRecordingFixture();
  try {
    await w.grant();
    await addStudioRecording(w.rt, w.address, w.input);
    await w.db.transaction(async (tx) => tx.delete(studioHeadPath(w.address.accountId, w.address.productionId)));
    const { binding } = await readStageBinding(w.db, w.address, loadStudioStageRegistry().byId.voice);
    const subject = await studioStageDecisionSubject(w.rt, w.address, { stageId: "voice", binding });
    const fence = await prepareStudioDecisionConsent(w.rt, w.address, subject);
    await assertStudioConsentFence(w.db, w.address, new Date(AUDIO_CLOCK()).toISOString(), fence);
    await w.withdraw();
    await expect(assertStudioConsentFence(w.db, w.address, new Date(AUDIO_CLOCK()).toISOString(), fence)).rejects.toBeInstanceOf(StudioConsentHeld);
  } finally { await w.close(); }
});

test("a picture decision fence performs no transaction reads", async () => {
  const w = await audioRecordingFixture({ picture: true });
  try {
    const fence = await prepareStudioDecisionConsent(w.rt, w.address, { refs: [] });
    await assertStudioConsentFence({ get: async () => { throw new Error("picture fence read state"); } }, w.address, new Date(AUDIO_CLOCK()).toISOString(), fence);
  } finally { await w.close(); }
});
