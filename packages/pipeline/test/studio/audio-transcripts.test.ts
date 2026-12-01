import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { IsolatedMediaClient } from "../../../bridge/src/isolated-media.ts";
import { localInspectionRunner } from "../../../bridge/src/local-inspection.ts";
import { GcsArtifactStore } from "../../../core/src/gcs-store.ts";
import { isolatedReviewMediaTool } from "../../../../apps/studio/server/media-tool.ts";
import { fakeSpeech } from "../../../../apps/studio/test/fake-speech.ts";
import { hostedProductionPath } from "../../src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { closeStudioRecordingsForTest, openStudioRecordingsForTest } from "../../src/hosted/studio/audio/recording-gate.ts";
import { readStudioTranscriptionJobs, resumeStudioTranscriptions } from "../../src/hosted/studio/audio/transcription-work.ts";
import { readStudioTranscripts, transcribeStudioRecording } from "../../src/hosted/studio/audio/transcripts.ts";
import { studioPolicyPath, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { readStudioPolicy } from "../../src/hosted/studio/production.ts";
import { readStudioOpenWork, sweepStudioWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { recordStudioRights } from "../../src/hosted/studio/rights-ledger.ts";
import { STUDIO_MEDIA_PREFIX } from "../../src/hosted/studio/media-store.ts";
import { STUDIO_STARTER } from "../../src/hosted/studio/starter.ts";
import { AUDIO_NOW, audioRecordingFixture } from "./fixtures/audio-recording.ts";

function audioFixture(): Buffer {
 const data = Buffer.alloc(2 * 16_000 * 2);
 const header = Buffer.alloc(44);
 header.write("RIFF", 0); header.writeUInt32LE(data.length + 36, 4); header.write("WAVEfmt ", 8);
 header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
 header.writeUInt32LE(16_000, 24); header.writeUInt32LE(32_000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
 header.write("data", 36); header.writeUInt32LE(data.length, 40);
 return Buffer.concat([header, data]);
}

function sweepRuntime(rt: StudioRuntime): StudioWorkRuntime {
 return {
  db: rt.db, clock: rt.clock ?? Date.now, maxClockSkewMs: rt.maxClockSkewMs, workerId: "transcription-test", leaseMs: 60_000, releaseKey: "fixture",
  async stepMedia() { return "nothing"; }, async stepGeneration() { return "nothing"; }, async afterWork() { return "delivered"; },
  async reconcileUnknown() { return "not_applicable"; }, async settle() { return 0; }, async productions() { return []; }, log() {},
  resumeTranscriptions: (address, epoch, untilMs) => resumeStudioTranscriptions(rt, address, epoch, untilMs),
 };
}

describe("recording transcripts", () => {
 test("adding a recording durably queues its transcription in the artifact transaction", async () => {
  const w = await audioRecordingFixture();
  try {
   const workPath = `${hostedProductionPath(w.address.accountId, w.address.productionId)}/studioWork/transcriptions`;
   await expect(addStudioRecording(w.rt, w.address, w.input)).rejects.toMatchObject({ code: "consent_missing" });
   expect(await w.db.get(workPath)).toBeNull();
   await w.grant();
   const added = await addStudioRecording(w.rt, w.address, w.input);
   expect(await w.db.get(workPath)).toMatchObject({ format: "studio-transcriptions-v1", jobs: { interview: { state: "held", reason: "speech_unavailable", file: { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` } } } });
  } finally { await w.close(); }
 });
 test("a deployment without a speech tool leaves the recording intact and reports no transcript", async () => {
  const w = await audioRecordingFixture();
  try {
   await w.grant(); await addStudioRecording(w.rt, w.address, w.input);
   expect((await readStudioOpenWork(w.db)).some((entry) => entry.productionId === w.address.productionId)).toBe(true);
   expect((await sweepStudioWork(sweepRuntime(w.rt), { budgetMs: 60_000 })).productions).toBe(1);
   expect((await readStudioTranscriptionJobs(w.db, w.address))?.jobs.interview).toMatchObject({ state: "held", reason: "speech_unavailable" });
   expect(await transcribeStudioRecording(w.rt, w.address, "interview")).toBeNull();
   expect(await readStudioTranscripts(w.db, w.address)).toEqual([]);
   expect(await readStudioArtifact(w.db, { ...w.address, artifactId: "recording/interview/1" })).not.toBeNull();
  } finally { await w.close(); }
 });
 test("a paused production cannot claim or settle its queued transcript", async () => {
  const w = await audioRecordingFixture();
  try {
   const tool = { async derive() { throw new Error("unexpected review work"); }, async transcribe() { throw new Error("unexpected transcription"); } };
   const ready = { ...w.rt, media: { ...w.media, tool } };
   await w.grant(); await addStudioRecording(ready, w.address, w.input);
   await w.db.transaction(async (tx) => tx.set(studioResumeHoldPath(w.address), {
    format: STUDIO_RESUME_HOLD_FORMAT, holdId: "11111111-1111-4111-8111-111111111111", archivedAt: new Date(AUDIO_NOW).toISOString(),
    archivedBy: w.person, source: { kind: "legacy_archive_entry" }, state: "held",
   }));
   await expect(resumeStudioTranscriptions(ready, w.address, null, AUDIO_NOW + 60_000)).rejects.toThrow("production_paused");
   expect((await readStudioTranscriptionJobs(w.db, w.address))?.jobs.interview?.state).toBe("pending");
   expect(await readStudioArtifact(w.db, { ...w.address, artifactId: "transcript/interview/1" })).toBeNull();
  } finally { await w.close(); }
 });
 test("closed recording leaves a queued transcription queued, and the same ticket finishes when recording reopens", async () => {
  const w = await audioRecordingFixture();
  const speech = await fakeSpeech();
  const source = new GcsArtifactStore({ bucket: w.bucket, storageDriver: w.driver, localCacheDir: w.dir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true });
  try {
   const client = new IsolatedMediaClient(source, { localRunner: localInspectionRunner({ spawnChild: speech.spawn }) });
   const real = isolatedReviewMediaTool(client, w.store);
   let sent = 0;
   const tool = { ...real, async transcribe(input: Parameters<typeof real.transcribe>[0]) { sent += 1; return real.transcribe(input); } };
   const rt = { ...w.rt, media: { ...w.media, tool } };
   const bytes = audioFixture(), hex = createHash("sha256").update(bytes).digest("hex");
   await w.grant();
   const added = await addStudioRecording(rt, w.address, { ...w.input, bytes, hex });
   const queued = (await readStudioTranscriptionJobs(w.db, w.address))?.jobs.interview;
   expect(queued).toMatchObject({ state: "pending", reason: null });

   closeStudioRecordingsForTest(w.db);
   await sweepStudioWork(sweepRuntime(rt), { budgetMs: 60_000 });
   expect(sent).toBe(0);
   expect((await readStudioTranscriptionJobs(w.db, w.address))?.jobs.interview).toEqual(queued);
   expect(await readStudioArtifact(w.db, { ...w.address, artifactId: "transcript/interview/1" })).toBeNull();
   await expect(transcribeStudioRecording(rt, w.address, "interview")).rejects.toThrow("recording consent unavailable");
   expect(sent).toBe(0);

   openStudioRecordingsForTest(w.db);
   await sweepStudioWork(sweepRuntime(rt), { budgetMs: 60_000 });
   expect(sent).toBe(1);
   expect((await readStudioTranscriptionJobs(w.db, w.address))?.jobs.interview).toMatchObject({ state: "done", reason: null, file: { artifactId: added.artifactId, digest: `sha256:${hex}` } });
   expect(await readStudioTranscripts(w.db, w.address)).toMatchObject([{ recordingId: "interview", text: "Hello, world!" }]);
  } finally { await source.dispose(); await speech.dispose(); await w.close(); }
 });
 test("withdrawal withholds saved transcript text from direct readers", async () => {
  const w = await audioRecordingFixture();
  try {
   await w.grant();
   const added = await addStudioRecording(w.rt, w.address, w.input);
   const file = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
   const content = { schemaVersion: 1 as const, recordingId: "interview", recording: file, words: [{ text: "Secret", startMs: 0, endMs: 20 }], text: "Secret" };
   await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [file] }, ...w.address, artifactId: "transcript/interview/1", type: "transcript", baseRevision: null, content, author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: "Transcribed.", inputs: [file], inputDigest: file.digest });
   expect(await readStudioTranscripts(w.db, w.address)).toEqual([content]);
   await w.withdraw();
   const withheld = await readStudioTranscripts(w.db, w.address);
   expect(withheld).toEqual([{ recordingId: "interview", withheld: "rights_withdrawn" }]);
   expect(JSON.stringify(withheld)).not.toContain("Secret");
   await expect(transcribeStudioRecording(w.rt, w.address, "interview")).rejects.toThrow("recording consent unavailable");
  } finally { await w.close(); }
 });
 test("removing a speaker from the plan cannot expose a withdrawn take's transcript", async () => {
  const w = await audioRecordingFixture({ twoSpeakers: true });
  try {
   await w.grant("person-a"); await w.grant("person-b");
   const added = await addStudioRecording(w.rt, w.address, w.input);
   const file = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
   const content = { schemaVersion: 1 as const, recordingId: "interview", recording: file, words: [{ text: "Private", startMs: 0, endMs: 20 }], text: "Private" };
   await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [file] }, ...w.address, artifactId: "transcript/interview/1", type: "transcript", baseRevision: null, content, author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: "Transcribed.", inputs: [file], inputDigest: file.digest });
   const set = await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-set" });
   const plan = await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-plan" });
   if (!set || !plan) throw new Error("recording or plan missing");
   await writeStudioArtifact(w.db, { lineage: { from: "human_input" }, ...w.address, artifactId: "recording-plan", type: "recording-plan", baseRevision: plan.pointer.revision,
    content: { schemaVersion: 1, recordings: [{ id: "interview", order: 1, segmentId: STUDIO_STARTER.sceneId, where: "Studio", speakerIds: ["guest-a"], lineIds: [STUDIO_STARTER.beatId], targetSeconds: 30 }] },
    author: w.person, origin: "human_edit", summary: "Removed a speaker from the plan." });
   const cast = await readStudioArtifact(w.db, { ...w.address, artifactId: "cast" });
   if (!cast) throw new Error("cast missing");
   await writeStudioArtifact(w.db, { lineage: { from: "human_input" }, ...w.address, artifactId: "cast", type: "cast", baseRevision: cast.pointer.revision,
    content: { schemaVersion: 1, members: [
     { role: "narrator", id: "narrator", name: "Narrator", voiceId: "voice-1" },
     { role: "known_person", id: "guest-a", name: "Ana Ruiz", personId: "person-a", rightsRequired: { likeness: false, voice: true } },
    ] }, author: w.person, origin: "human_edit", summary: "Removed a speaker from the cast." });
   expect((await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-set" }))?.pointer).toEqual(set.pointer);
   expect(await readStudioTranscripts(w.db, w.address)).toEqual([content]);
   await w.withdraw("person-b");
   expect(await readStudioTranscripts(w.db, w.address)).toEqual([{ recordingId: "interview", withheld: "rights_withdrawn" }]);
   await expect(transcribeStudioRecording(w.rt, w.address, "interview")).rejects.toThrow("recording consent unavailable");
  } finally { await w.close(); }
 });
 test("adding a speaker to the current plan withholds an existing transcript until that speaker has a recorded use", async () => {
  const w = await audioRecordingFixture({ twoSpeakers: true });
  try {
   const existing = await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-plan" });
   if (!existing) throw new Error("recording plan missing");
   const plan = { schemaVersion: 1, recordings: [{ id: "interview", order: 1, segmentId: STUDIO_STARTER.sceneId, where: "Studio", speakerIds: ["guest-a"], lineIds: [STUDIO_STARTER.beatId], targetSeconds: 30 }] };
   const first = await writeStudioArtifact(w.db, { lineage: { from: "human_input" }, ...w.address, artifactId: "recording-plan", type: "recording-plan", baseRevision: existing.pointer.revision, content: plan, author: w.person, origin: "human_edit", summary: "One speaker." });
   await w.grant("person-a"); const secondGrant = await w.grant("person-b");
   const added = await addStudioRecording(w.rt, w.address, w.input);
   const file = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
   const content = { schemaVersion: 1 as const, recordingId: "interview", recording: file, words: [{ text: "Private", startMs: 0, endMs: 20 }], text: "Private" };
   await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [file] }, ...w.address, artifactId: "transcript/interview/1", type: "transcript", baseRevision: null, content, author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: "Transcribed.", inputs: [file], inputDigest: file.digest });
   expect(await readStudioTranscripts(w.db, w.address)).toEqual([content]);
   await writeStudioArtifact(w.db, { lineage: { from: "human_input" }, ...w.address, artifactId: "recording-plan", type: "recording-plan", baseRevision: first.revision, content: { ...plan, recordings: [{ ...plan.recordings[0]!, speakerIds: ["guest-a", "guest-b"] }] }, author: w.person, origin: "human_edit", summary: "Two speakers." });
   expect(await readStudioTranscripts(w.db, w.address)).toEqual([{ recordingId: "interview", withheld: "rights_missing" }]);
   await recordStudioRights(w.db, w.address.accountId, { kind: "production", productionId: w.address.productionId }, {
    ...secondGrant, useId: "consent-interview-1-guest-b", scope: "cue", scopeId: "interview", cites: secondGrant.useId,
   });
   expect(await readStudioTranscripts(w.db, w.address)).toEqual([content]);
  } finally { await w.close(); }
 });
 test("noncommercial consent permits transcription of a noncommercial recording", async () => {
  const w = await audioRecordingFixture();
  const speech = await fakeSpeech();
  const source = new GcsArtifactStore({ bucket: w.bucket, storageDriver: w.driver, localCacheDir: w.dir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true });
  try {
   const policy = await readStudioPolicy(w.db, w.address);
   await w.db.transaction(async (tx) => tx.set(studioPolicyPath(w.address.accountId, w.address.productionId, policy.version), { ...policy, nonCommercial: true }));
   await w.grant("person-a", undefined, "prohibited");
   const bytes = audioFixture();
   const hex = createHash("sha256").update(bytes).digest("hex");
   await addStudioRecording(w.rt, w.address, { ...w.input, bytes, hex });
   const client = new IsolatedMediaClient(source, { localRunner: localInspectionRunner({ spawnChild: speech.spawn }) });
   const tool = isolatedReviewMediaTool(client, w.store);
   const result = await transcribeStudioRecording({ ...w.rt, media: { ...w.media, tool } }, w.address, "interview");
   if (result === null) throw new Error("the speech worker returned no transcript");
   expect(result.text).toBe("Hello, world!");
   expect(await readStudioTranscripts(w.db, w.address)).toEqual([result]);
  } finally { await source.dispose(); await speech.dispose(); await w.close(); }
 });
 for (const withdrawn of [false, true]) test(`a concurrent transcript winner is ${withdrawn ? "withheld after withdrawal" : "returned while consent remains"}`, async () => {
  const w = await audioRecordingFixture();
  const speech = await fakeSpeech();
  const source = new GcsArtifactStore({ bucket: w.bucket, storageDriver: w.driver, localCacheDir: w.dir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true });
  try {
   await w.grant();
   const bytes = audioFixture(), hex = createHash("sha256").update(bytes).digest("hex");
   const added = await addStudioRecording(w.rt, w.address, { ...w.input, bytes, hex });
   const file = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${hex}` };
   const client = new IsolatedMediaClient(source, { localRunner: localInspectionRunner({ spawnChild: speech.spawn }) });
   const tool = isolatedReviewMediaTool(client, w.store);
   const racing = { ...tool, async transcribe(input: Parameters<typeof tool.transcribe>[0]) {
    const result = await tool.transcribe(input);
    const content = { schemaVersion: 1 as const, recordingId: "interview", recording: file, words: [{ text: "Private", startMs: 0, endMs: 20 }], text: "Private" };
    await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [file] }, ...w.address, artifactId: "transcript/interview/1", type: "transcript", baseRevision: null, content, author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: "Transcribed.", inputs: [file], inputDigest: file.digest });
    if (withdrawn) await w.withdraw();
    return result;
   } };
   const result = transcribeStudioRecording({ ...w.rt, media: { ...w.media, tool: racing } }, w.address, "interview");
   if (withdrawn) await expect(result).rejects.toThrow("recording consent unavailable");
   else await expect(result).resolves.toMatchObject({ text: "Private" });
  } finally { await source.dispose(); await speech.dispose(); await w.close(); }
 });
 test("the speech worker writes timed words as a validated transform of the recording", async () => {
  const w = await audioRecordingFixture();
  const speech = await fakeSpeech();
  const source = new GcsArtifactStore({ bucket: w.bucket, storageDriver: w.driver, localCacheDir: w.dir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true });
  try {
   await w.grant();
   const bytes = audioFixture();
   const hex = createHash("sha256").update(bytes).digest("hex");
   await addStudioRecording(w.rt, w.address, { ...w.input, bytes, hex });
   await sweepStudioWork(sweepRuntime(w.rt), { budgetMs: 60_000 });
   expect((await readStudioTranscriptionJobs(w.db, w.address))?.jobs.interview).toMatchObject({ state: "held", reason: "speech_unavailable" });
   expect((await readStudioOpenWork(w.db)).some((entry) => entry.productionId === w.address.productionId)).toBe(true);
   const client = new IsolatedMediaClient(source, { localRunner: localInspectionRunner({ spawnChild: speech.spawn }) });
   const tool = isolatedReviewMediaTool(client, w.store);
   const rt = { ...w.rt, media: { ...w.media, tool } };
   expect((await sweepStudioWork(sweepRuntime(rt), { budgetMs: 60_000 })).productions).toBe(1);
   expect((await readStudioTranscriptionJobs(w.db, w.address))?.jobs.interview?.state).toBe("done");
   const transcript = await transcribeStudioRecording(rt, w.address, "interview");
   if (transcript === null) throw new Error("the speech worker returned no transcript");
   expect(transcript).toMatchObject({ recordingId: "interview", text: "Hello, world!", recording: { artifactId: "recording/interview/1", revision: 1, digest: `sha256:${hex}` } });
   expect(transcript?.words.length).toBeGreaterThan(0);
   const stored = await readStudioArtifact(w.db, { ...w.address, artifactId: "transcript/interview/1" });
   expect(stored?.revision).toMatchObject({ origin: "transform", author: { kind: "system", component: "studio.transcribe" }, inputs: [transcript?.recording] });
   expect(stored?.revision.summary).toContain("whisper.cpp");
   expect(await readStudioTranscripts(w.db, w.address)).toEqual([transcript]);
   expect(await transcribeStudioRecording(rt, w.address, "interview")).toEqual(transcript);
   expect((await readStudioArtifact(w.db, { ...w.address, artifactId: "transcript/interview/1" }))?.pointer.revision).toBe(1);
   const replacement = Buffer.from(bytes); replacement[44] = 1;
   await addStudioRecording(w.rt, w.address, { ...w.input, bytes: replacement, hex: createHash("sha256").update(replacement).digest("hex") });
   const withdrawing = { ...tool, async transcribe(input: Parameters<typeof tool.transcribe>[0]) { const result = await tool.transcribe(input); await w.withdraw(); return result; } };
   await expect(transcribeStudioRecording({ ...rt, media: { ...w.media, tool: withdrawing } }, w.address, "interview")).rejects.toThrow("recording consent unavailable");
   expect(await readStudioArtifact(w.db, { ...w.address, artifactId: "transcript/interview/2" })).toBeNull();
   expect(await readStudioTranscripts(w.db, w.address)).toEqual([{ recordingId: "interview", withheld: "rights_withdrawn" }]);
  } finally { await source.dispose(); await speech.dispose(); await w.close(); }
 });
});
