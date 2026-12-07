import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import type { ArtifactRef } from "../../../core/src/studio/common.ts";
import type { ReviewMediaState } from "../../../core/src/studio/review-media.ts";
import { hostedProductionPath, type Json } from "../../src/hosted/production-state.ts";
import { publishJsonValue } from "../../src/hosted/state-values.ts";
import { assembleAgentContext } from "../../src/hosted/studio/agent-context.ts";
import { agentWorkPath } from "../../src/hosted/studio/agent-records.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { STUDIO_RECORDING_HELD_LINE } from "../../src/hosted/studio/audio/consent-fence.ts";
import { addStudioRecording, STUDIO_RECORDING_MEDIA_TYPES } from "../../src/hosted/studio/audio/recordings.ts";
import { stage as recordingStage } from "../../src/hosted/studio/audio/stages/voice.ts";
import { readStudioTranscripts } from "../../src/hosted/studio/audio/transcripts.ts";
import { ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { studioDigest, studioHeadPath, studioProductionScope } from "../../src/hosted/studio/contract.ts";
import { loadStudioRun, readStudioHead } from "../../src/hosted/studio/controller-core.ts";
import { rederiveStudioEditDecision } from "../../src/hosted/studio/edit-decision.ts";
import { studioAudioFirstCut } from "../../src/hosted/studio/editorial/audio-cut.ts";
import { writeMediaFacts } from "../../src/hosted/studio/editorial/facts.ts";
import { studioStageCall } from "../../src/hosted/studio/front-door.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { studioPipelineFor } from "../../src/hosted/studio/pipelines.ts";
import { requestStudioReviewMedia, type StudioReviewRuntime } from "../../src/hosted/studio/review-media.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { recordStudioRights } from "../../src/hosted/studio/rights-ledger.ts";
import { loadStageBindingSource, readStageCalls, stageBindingFrom, studioStageCallPath, studioStageCallsHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { readStudioStageCallView, readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { AUDIO_CLOCK, AUDIO_ID, audioRecordingFixture } from "./fixtures/audio-recording.ts";

// Recording-derived values planted in the take's transcript and the cut's placements. Each is distinctive, so
// a substring match cannot hit an unrelated digest or number.
const SECRET_WORDS = "violet otter private testimony";
const SECRET_START_MS = 4418271;
const SECRET_END_MS = 4502963;
const SECRET_VOLUME = 0.731946;
const options = { hasPasskey: false, timeZone: "UTC", reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] } };
const audioScope = { medium: "audio", form: "podcast", story: "factual essay" } as const;

async function scenario() {
  const w = await audioRecordingFixture();
  try {
    const grant = await w.grant();
    const added = await addStudioRecording(w.rt, w.address, w.input);
    const take: ArtifactRef = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
    await ensureStudioTitle(w.db, w.address, "A recorded conversation");
    const brief = await readStudioArtifact(w.db, { ...w.address, artifactId: "brief" });
    if (!brief?.content || typeof brief.content !== "object" || Array.isArray(brief.content)) throw new Error("brief missing");
    await writeStudioArtifact(w.db, { lineage: { from: "human_input" }, ...w.address, artifactId: "brief", type: "brief", baseRevision: brief.revision.revision,
      content: { ...brief.content, form: "podcast", story: "factual essay", container: "episode" }, author: w.person,
      origin: "human_edit", summary: "Sound-only brief" }, { clock: AUDIO_CLOCK });
    const head = await readStudioHead(w.db, w.address);
    if (!head) throw new Error("head missing");
    const run = await loadStudioRun(w.db, w.address, head);
    const at = new Date(AUDIO_CLOCK()).toISOString();
    const pipeline = studioPipelineFor("audio");
    const stations = pipeline.stations.map((station, index) => ({ slug: station.slug,
      status: index === 0 ? "locked" : "pending", lockedAt: index === 0 ? at : null, units: [] }));
    const runRef = await publishJsonValue(w.db, studioProductionScope(w.address.accountId, w.address.productionId), "studio-run", {
      ...run, run: { schemaVersion: 1, id: `run-${w.address.productionId}`, pipelineId: pipeline.id, status: "active",
        activeStationIndex: 1, stations, createdAt: at, updatedAt: at },
    } as unknown as Json);
    await w.db.transaction(async (tx) => tx.set(studioHeadPath(w.address.accountId, w.address.productionId), { ...head, runRef }));
    const transcript = { schemaVersion: 1, recordingId: AUDIO_ID, recording: take,
      words: [{ text: SECRET_WORDS, startMs: SECRET_START_MS, endMs: SECRET_END_MS }], text: SECRET_WORDS };
    await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [take] }, ...w.address, artifactId: `transcript/${AUDIO_ID}/1`, type: "transcript", baseRevision: null,
      content: transcript as unknown as Json, author: w.person, origin: "human_edit", summary: "Transcript", inputs: [take] }, { clock: AUDIO_CLOCK });
    const cut = studioAudioFirstCut([{ recordingId: AUDIO_ID, order: 1, file: take, frames: 60 }], new Map(), 30);
    if (!cut) throw new Error("cut missing");
    for (const placement of Object.values(cut.soundEdit.placements)) placement.volume = SECRET_VOLUME;
    for (const [artifactId, content] of [["timeline", cut.timeline], ["sound-edit", cut.soundEdit]] as const) {
      await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [take] }, ...w.address, artifactId, type: artifactId, baseRevision: null, inputs: [take],
        content: content as unknown as Json, author: w.person, origin: "human_edit", summary: "Old cut" }, { clock: AUDIO_CLOCK });
    }
    await rederiveStudioEditDecision(w.db, w.address, { clock: AUDIO_CLOCK });
    const program = await w.store.put({ ...w.address, unitId: "cut", operation: "consent-recovery" }, Buffer.from("derived cut audio"), "audio/wav");
    await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [take] }, ...w.address, artifactId: "cut-proxy", type: "cut-proxy", baseRevision: null,
      content: null, digest: program.digest, author: { kind: "system", component: "test" }, origin: "transform",
      summary: "Derived cut", inputs: [take], inputDigest: studioDigest("old cut") }, { clock: AUDIO_CLOCK });
    const facts = async (digest: string) => writeMediaFacts(w.db, w.address, [{ digest, mediaType: "audio/wav", frames: 96000,
      rate: 48000, durationSeconds: 2, width: null, height: null, audio: true }], [],
      "render_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", { probedAt: at, tool: { name: "fixture", version: "1" } });
    await facts(take.digest);
    return { ...w, grantRecord: grant, take, program, facts, at };
  } catch (error) { await w.close(); throw error; }
}

test("a stale Recording accept fails as view_changed, and the reloaded page offers the replacement path", async () => {
  const w = await scenario();
  try {
    const set = await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-set" });
    if (!set || !w.rt.media) throw new Error("recording set or media missing");
    const rt: StudioReviewRuntime = { ...w.rt, media: w.rt.media };
    const source = await recordingStage.reviewSource!(rt, w.address, set.revision.revision, "voice");
    if (!source) throw new Error("Recording review source missing");
    const requested = await requestStudioReviewMedia(rt, w.address, source, null);
    const copy = await w.store.put({ ...w.address, unitId: "review-media/voice", operation: requested.id }, Buffer.from("recording review copy"), "audio/mp4");
    const state: ReviewMediaState = {
      schemaVersion: 1, state: "finished", attempt: 1, runner: null, leaseUntil: null, updatedAt: w.at, failure: null,
      outputs: { rate: 30, frames: 30, timeline: { digest: copy.digest, bytes: copy.bytes },
        proxies: [{ key: "DEFAULT_MEDIA", digest: copy.digest, bytes: copy.bytes, mediaType: "audio/mp4", frames: 30,
          width: null, height: null, audio: true, keyframeInterval: null, bFrames: 0, moovFirst: true }],
        windows: [], tool: { name: "ffmpeg", version: "fixture" }, preview: null, strip: null },
    };
    await w.db.transaction(async (tx) => tx.set(`${hostedProductionPath(w.address.accountId, w.address.productionId)}/reviewMedia/${requested.id}/state/current`, state));

    const before = await readStudioStageView(w.rt, w.address, w.person, "voice", options);
    expect(before.status.stamp).not.toBe("held");
    expect(before.call).toMatchObject({ kind: "decide", accept: { enabled: true } });
    expect((await readStudioTranscripts(w.db, w.address, AUDIO_CLOCK))[0]).toMatchObject({ text: SECRET_WORDS });
    await w.withdraw();
    await expect(studioStageCall(w.rt, w.address, { person: w.person, stageId: "voice", call: "accept", viewDigest: before.viewDigest }, options))
      .rejects.toMatchObject({ code: "view_changed" });
    expect(await readStageCalls(w.db, w.address, "voice")).toEqual([]);

    const page = await readStudioStageView(w.rt, w.address, w.person, "voice", options);
    expect(page.status).toEqual({ stamp: "held", word: "Held", line: STUDIO_RECORDING_HELD_LINE, links: [], engine: null });
    expect(page.call).toEqual({ kind: "waiting", line: STUDIO_RECORDING_HELD_LINE, question: null, target: null, invite: null, links: [] });
    expect(page.made).toEqual({ kind: "document", madeBy: null, blocks: [
      { type: "read", text: STUDIO_RECORDING_HELD_LINE },
      { type: "uploads", items: [{
        id: AUDIO_ID, label: `${AUDIO_ID}: Ana Ruiz`,
        line: "Ana Ruiz's consent was withdrawn on 16 November. Add their consent again, then add the new recording here.",
        action: "replace", path: `/api/studio/productions/${w.address.productionId}/recordings/${AUDIO_ID}/files/sha256/`,
        accept: STUDIO_RECORDING_MEDIA_TYPES,
      }] },
    ] });
    const shown = JSON.stringify(page);
    for (const secret of [SECRET_WORDS, String(SECRET_START_MS), String(SECRET_END_MS), w.take.digest]) expect(shown).not.toContain(secret);

    // Reloading gives a view the call accepts. The act then reaches the consent check and refuses with the held line,
    // so the person is never sent back into view_changed.
    const call = await readStudioStageCallView(w.rt, w.address, w.person, "voice", options);
    expect(page.viewDigest).toBe(call.viewDigest);
    await expect(studioStageCall(w.rt, w.address, { person: w.person, stageId: "voice", call: "accept", viewDigest: page.viewDigest }, options))
      .rejects.toMatchObject({ code: "not_ready", line: STUDIO_RECORDING_HELD_LINE });
    expect(await readStageCalls(w.db, w.address, "voice")).toEqual([]);
  } finally { await w.close(); }
}, 120_000);

test("a make over a held cut base sends a withheld identity, and no recording-derived value reaches the model", async () => {
  const w = await scenario();
  try {
    const timeline = await readStudioArtifact(w.db, { ...w.address, artifactId: "timeline" });
    const sound = await readStudioArtifact(w.db, { ...w.address, artifactId: "sound-edit" });
    if (!timeline || !sound) throw new Error("old cut missing");
    const bases = [timeline, sound].map(({ revision }) => ({ artifactId: revision.artifactId, revision: revision.revision, digest: revision.digest }));
    const work = studioAgentWorkRecordSchema.parse({ ...workFixture, productionId: w.address.productionId,
      stageId: "cut", role: "editor", kind: "make", startedBy: { ...workFixture.startedBy, person: w.person }, bases, from: null });
    const acceptRecording = async () => {
      const source = await loadStageBindingSource(w.db, w.address);
      const stage = effectiveStageDefinition(loadStudioStageRegistry(), "voice", audioScope).definition;
      const binding = await stageBindingFrom(w.db, w.address, source, stage, audioScope);
      const callId = "call_voice_consent_recovery";
      await w.db.transaction(async (tx) => {
        tx.set(studioStageCallPath(w.address, "voice", callId), { schemaVersion: 1, id: callId, productionId: w.address.productionId,
          stageId: "voice", call: "accept", binding, version: 1, noteIds: [], actor: w.person, createdAt: w.at });
        tx.set(studioStageCallsHeadPath(w.address, "voice"), { format: STUDIO_STAGE_CALL_HEAD_FORMAT,
          productionId: w.address.productionId, stageId: "voice", callIds: [callId] });
        tx.set(agentWorkPath(w.address, work.workId), work);
      });
    };

    // Positive control: while consent stands, the same make carries the words, the take digest and the mix value.
    await acceptRecording();
    const standing = await assembleAgentContext(w.rt, w.address, work);
    if (standing.kind !== "ready") throw new Error(`standing context unavailable: ${JSON.stringify(standing)}`);
    const standingSent = JSON.stringify({ context: standing.context, parts: standing.parts });
    expect(standingSent).toContain(SECRET_WORDS);
    expect(standingSent).toContain(w.take.digest);
    expect(standingSent).toContain(String(SECRET_VOLUME));

    await w.withdraw();
    await recordStudioRights(w.db, w.address.accountId, { kind: "project", projectId: "own" }, { ...w.grantRecord, useId: "grant-person-a-fresh" });
    const bytes = Buffer.from("replacement recording after fresh consent");
    const hex = createHash("sha256").update(bytes).digest("hex");
    const replacement = await addStudioRecording(w.rt, w.address, { ...w.input, bytes, hex });
    await w.facts(`sha256:${hex}`);
    await acceptRecording();

    const result = await assembleAgentContext(w.rt, w.address, work);
    if (result.kind !== "ready") throw new Error(`replacement context unavailable: ${JSON.stringify(result)}`);
    const sent = JSON.stringify({ context: result.context, parts: result.parts });
    for (const secret of [SECRET_WORDS, String(SECRET_START_MS), String(SECRET_END_MS), String(SECRET_VOLUME),
      w.take.artifactId, w.take.digest, w.program.digest]) {
      expect(sent).not.toContain(secret);
    }

    const text = result.parts.find((part) => part.kind === "text");
    if (!text || text.kind !== "text") throw new Error("model text missing");
    const material = JSON.parse(text.text) as { material: { items: { kind: string; id: string; digest: string; value: unknown }[] } };
    const pointers = material.material.items.filter((item) => item.kind === "base");
    expect(pointers).toEqual(bases.map((ref) => ({ kind: "base", id: ref.artifactId, digest: ref.digest, value: { ...ref, withheld: true } })));
    expect(material.material.items.find((item) => item.id === "cut-sheet")?.value).toMatchObject({
      base: null, recordings: [{ file: { artifactId: replacement.artifactId, digest: `sha256:${hex}` } }],
    });
  } finally { await w.close(); }
}, 120_000);
