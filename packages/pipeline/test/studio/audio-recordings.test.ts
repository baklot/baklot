import { describe, expect, spyOn, test } from "bun:test";
import { studioRecordingsThrough } from "../../src/hosted/studio/audio/recording-gate.ts";
import { createHash } from "node:crypto";
import { hostedArtifactPath } from "../../src/hosted/artifact-grants.ts";
import type { StateDatabase, StateTransaction } from "../../src/hosted/production-state.ts";
import type { StudioAddress } from "../../src/hosted/studio/controller-core.ts";
import { studioDigest, studioPolicyPath } from "../../src/hosted/studio/contract.ts";
import { readStudioPolicy } from "../../src/hosted/studio/production.ts";
import { readStudioRightsHold } from "../../src/hosted/studio/production-rights.ts";
import { loadStudioArtifacts, readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { addStudioRecording, STUDIO_RECORDING_MAX_BYTES } from "../../src/hosted/studio/audio/recordings.ts";
import { readStudioTranscriptionJobs, studioTranscriptionJobsPath } from "../../src/hosted/studio/audio/transcription-work.ts";
import { listStudioRights, recordStudioRights } from "../../src/hosted/studio/rights-ledger.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { AUDIO_HEX, AUDIO_NOW, audioRecordingFixture } from "./fixtures/audio-recording.ts";
import { countingWrites } from "./fixtures/change-harness.ts";

async function unchanged(w: { db: StateDatabase; address: StudioAddress }) {
 expect(await loadStudioArtifacts(w.db, w.address, ["recording", "recording-set"])).toEqual([]);
 expect(await listStudioRights(w.db, w.address.accountId, [{ kind: "production", productionId: w.address.productionId }])).toEqual([]);
 expect(await readStudioTranscriptionJobs(w.db, w.address)).toBeNull();
}

describe("recording intake", () => {
 test("a picture production refuses before the store and rights are touched", async () => {
  const w = await audioRecordingFixture({ picture: true });
  try { const put = spyOn(w.store, "put"); await expect(addStudioRecording(w.rt, w.address, w.input)).rejects.toMatchObject({ code: "not_audio" }); expect(put).not.toHaveBeenCalled(); await unchanged(w); }
  finally { await w.close(); }
 });
 test("unlocked intent refuses before the store and rights are touched", async () => {
  const w = await audioRecordingFixture({ locked: false });
  try { const put = spyOn(w.store, "put"); await expect(addStudioRecording(w.rt, w.address, w.input)).rejects.toMatchObject({ code: "not_started" }); expect(put).not.toHaveBeenCalled(); await unchanged(w); }
  finally { await w.close(); }
 });
 test("a different owner or unknown recording cannot write", async () => {
  const w = await audioRecordingFixture();
  try {
   const put = spyOn(w.store, "put");
   await expect(addStudioRecording(w.rt, w.address, { ...w.input, person: { kind: "person", accountId: "someone-else" } })).rejects.toMatchObject({ code: "not_found" });
   await expect(addStudioRecording(w.rt, w.address, { ...w.input, recordingId: "missing" })).rejects.toMatchObject({ code: "not_found" });
   expect(put).not.toHaveBeenCalled(); await unchanged(w);
  } finally { await w.close(); }
 });
 test("digest mismatch stores neither bytes nor any recording or consent use", async () => {
  const w = await audioRecordingFixture();
  try {
   await w.grant(); const put = spyOn(w.store, "put");
   await expect(addStudioRecording(w.rt, w.address, { ...w.input, hex: "f".repeat(64) })).rejects.toMatchObject({ code: "digest_mismatch" });
   expect(put).not.toHaveBeenCalled();
   expect(await w.db.get(hostedArtifactPath(w.address.accountId, `sha256:${AUDIO_HEX}`))).toBeNull();
   await unchanged(w);
  } finally { await w.close(); }
 });
 test("too large and unsupported media types refuse before the store", async () => {
  const w = await audioRecordingFixture();
  try {
   const put = spyOn(w.store, "put");
   const large = Buffer.from(w.input.bytes);
   Object.defineProperty(large, "byteLength", { value: STUDIO_RECORDING_MAX_BYTES + 1 });
   await expect(addStudioRecording(w.rt, w.address, { ...w.input, bytes: large })).rejects.toMatchObject({ code: "too_large" });
   await expect(addStudioRecording(w.rt, w.address, { ...w.input, mediaType: "video/mp4" })).rejects.toMatchObject({ code: "not_audio_file" });
   expect(put).not.toHaveBeenCalled(); await unchanged(w);
  } finally { await w.close(); }
 });
 test("one uncovered speaker refuses the whole two-speaker recording", async () => {
  const w = await audioRecordingFixture({ twoSpeakers: true });
  try {
   await w.grant("person-a"); const put = spyOn(w.store, "put");
   await expect(addStudioRecording(w.rt, w.address, w.input)).rejects.toMatchObject({ code: "consent_missing", line: "Ben Reed has no consent on record for this recording. Add their consent in the shared library first." });
   expect(put).not.toHaveBeenCalled(); await unchanged(w);
  } finally { await w.close(); }
 });
 test("a production-only grant cannot substitute for shared-library consent", async () => {
  const w = await audioRecordingFixture();
  try {
   const layer = { kind: "production" as const, productionId: w.address.productionId };
   await recordStudioRights(w.db, w.address.accountId, layer, {
    schemaVersion: 1, useId: "direct-grant", kind: "consent", subject: "person-a", scope: "production", scopeId: w.address.productionId,
    evidenceDigest: studioDigest("release"), terms: { commercialUse: "allowed", territory: "worldwide" },
    recordedBy: w.person, recordedAt: new Date(AUDIO_NOW - 60_000).toISOString(), status: "active", withdrawnAt: null, withdrawnBy: null, cites: null,
   });
   const put = spyOn(w.store, "put");
   await expect(addStudioRecording(w.rt, w.address, w.input)).rejects.toMatchObject({ code: "consent_missing" });
   expect(put).not.toHaveBeenCalled();
   expect(await loadStudioArtifacts(w.db, w.address, ["recording", "recording-set"])).toEqual([]);
   expect((await listStudioRights(w.db, w.address.accountId, [layer])).filter((record) => record.cites !== null)).toEqual([]);
  } finally { await w.close(); }
 });
 test("a withdrawn grant refuses without an artifact or consent use", async () => {
  const w = await audioRecordingFixture();
  try {
   await w.grant(); await w.withdraw(); const put = spyOn(w.store, "put");
   await expect(addStudioRecording(w.rt, w.address, w.input)).rejects.toMatchObject({ code: "consent_withdrawn", line: "Ana Ruiz's consent was withdrawn on 16 November." });
   expect(put).not.toHaveBeenCalled(); await unchanged(w);
  } finally { await w.close(); }
 });
 test("a withdrawal after media storage refuses the atomic artifact, set and uses", async () => {
  const w = await audioRecordingFixture();
  try {
   await w.grant();
   const store = { ...w.store, async put(...args: Parameters<typeof w.store.put>) { const saved = await w.store.put(...args); await w.withdraw(); return saved; } };
   const rt = { ...w.rt, media: { ...w.media, store } };
   await expect(addStudioRecording(rt, w.address, w.input)).rejects.toMatchObject({ code: "consent_withdrawn" });
   await unchanged(w);
   // The content-addressed bytes may already be in the media store, but no studio artifact refers to them.
   expect(await w.store.stat(w.address, `sha256:${AUDIO_HEX}`)).not.toBeNull();
  } finally { await w.close(); }
 });
 test("a second active grant cannot hide withdrawal of the grant selected before storage", async () => {
  const w = await audioRecordingFixture();
  try {
   const first = await w.grant();
   await recordStudioRights(w.db, w.address.accountId, { kind: "project", projectId: "own" }, { ...first, useId: "alternate-consent" });
   let withdrawn = false;
   const store = { ...w.store, async put(...args: Parameters<typeof w.store.put>) { const saved = await w.store.put(...args); if (!withdrawn) { await w.withdraw(); withdrawn = true; } return saved; } };
   await expect(addStudioRecording({ ...w.rt, media: { ...w.media, store } }, w.address, w.input)).rejects.toMatchObject({ code: "consent_withdrawn" });
   await unchanged(w);
  } finally { await w.close(); }
 });
 test("a grant that expires while the file is stored cannot authorize a use", async () => {
  const w = await audioRecordingFixture();
  try {
   await w.grant("person-a", "2026-11-17");
   let now = AUDIO_NOW;
   const store = { ...w.store, async put(...args: Parameters<typeof w.store.put>) { const saved = await w.store.put(...args); now = Date.UTC(2026, 10, 17); return saved; } };
   const rt = { ...w.rt, clock: () => now, media: { ...w.media, store } };
   await expect(addStudioRecording(rt, w.address, w.input)).rejects.toMatchObject({ code: "consent_missing" });
   await unchanged(w);
  } finally { await w.close(); }
 });
 test("a pause after storage prevents the recording, set and uses from committing", async () => {
  const w = await audioRecordingFixture();
  try {
   await w.grant();
   const store = { ...w.store, async put(...args: Parameters<typeof w.store.put>) {
    const saved = await w.store.put(...args);
    await w.db.transaction(async (tx) => {
     tx.create(studioResumeHoldPath(w.address), { format: STUDIO_RESUME_HOLD_FORMAT, holdId: "11111111-1111-4111-8111-111111111111", archivedAt: new Date(AUDIO_NOW).toISOString(), archivedBy: w.person, source: { kind: "legacy_archive_entry" }, state: "held" });
    });
    return saved;
   } };
   await expect(addStudioRecording({ ...w.rt, media: { ...w.media, store } }, w.address, w.input)).rejects.toThrow("production_paused");
   await unchanged(w);
  } finally { await w.close(); }
 });
 test("noncommercial consent records its terms and holds a later commercial use", async () => {
  const w = await audioRecordingFixture();
  try {
   const policy = await readStudioPolicy(w.db, w.address);
   const policyPath = studioPolicyPath(w.address.accountId, w.address.productionId, policy.version);
   await w.db.transaction(async (tx) => tx.set(policyPath, { ...policy, nonCommercial: true }));
   const grant = await w.grant("person-a", undefined, "prohibited");
   const result = await addStudioRecording(w.rt, w.address, w.input);
   expect(result.artifactId).toBe("recording/interview/1");
   const uses = await listStudioRights(w.db, w.address.accountId, [{ kind: "production", productionId: w.address.productionId }]);
   expect(uses[0]).toMatchObject({ cites: grant.useId, terms: grant.terms });
   expect(await readStudioRightsHold(w.db, w.address, new Date(AUDIO_NOW).toISOString())).toBeNull();
   await w.db.transaction(async (tx) => tx.set(policyPath, policy));
   expect(await readStudioRightsHold(w.db, w.address, new Date(AUDIO_NOW).toISOString())).toMatchObject({ reason: "rights_missing", use: { useId: uses[0]!.useId } });
  } finally { await w.close(); }
 });
 test("a failed transcription job write rolls back the recording, set and consent uses", async () => {
  const w = await audioRecordingFixture();
  try {
   await w.grant();
   const db: StateDatabase = {
    get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
    transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
     return w.db.transaction((tx) => body({
      ...tx,
      create(path, value) {
       if (path === studioTranscriptionJobsPath(w.address)) throw new Error("transcription write failed");
       tx.create(path, value);
      },
     }));
    },
   };
   studioRecordingsThrough(db, w.db);
   await expect(addStudioRecording({ ...w.rt, db }, w.address, w.input)).rejects.toThrow("transcription write failed");
   await unchanged(w);
  } finally { await w.close(); }
 });
 test("success records both cited grants, the recording and the set in one transaction", async () => {
  const w = await audioRecordingFixture({ twoSpeakers: true });
  try {
   const a = await w.grant("person-a"), b = await w.grant("person-b");
   const result = await addStudioRecording(w.rt, w.address, w.input);
   expect(result).toEqual({ artifactId: "recording/interview/1", revision: 1, setRevision: 1 });
   expect((await readStudioArtifact(w.db, { ...w.address, artifactId: result.artifactId }))?.revision).toMatchObject({ digest: `sha256:${AUDIO_HEX}`, author: w.person, origin: "human_edit" });
   expect((await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-set" }))?.content).toEqual({ schemaVersion: 1, items: [{ recordingId: "interview", file: { artifactId: result.artifactId, revision: 1, digest: `sha256:${AUDIO_HEX}` } }] });
   const uses = await listStudioRights(w.db, w.address.accountId, [{ kind: "production", productionId: w.address.productionId }]);
   expect(uses.map((use) => ({ useId: use.useId, cites: use.cites, evidenceDigest: use.evidenceDigest, terms: use.terms }))).toEqual([
    { useId: "consent-interview-1-guest-a", cites: a.useId, evidenceDigest: a.evidenceDigest, terms: a.terms },
    { useId: "consent-interview-1-guest-b", cites: b.useId, evidenceDigest: b.evidenceDigest, terms: b.terms },
   ]);
  } finally { await w.close(); }
 });
 test("two tabs adding identical bytes return the same revision and do not add another use", async () => {
  const w = await audioRecordingFixture();
  try {
   await w.grant();
   const [first, second] = await Promise.all([addStudioRecording(w.rt, w.address, w.input), addStudioRecording(w.rt, w.address, w.input)]);
   expect(second).toEqual(first);
   expect((await loadStudioArtifacts(w.db, w.address, ["recording"])).length).toBe(1);
   expect((await listStudioRights(w.db, w.address.accountId, [{ kind: "production", productionId: w.address.productionId }])).length).toBe(1);
   expect((await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-set" }))?.pointer.revision).toBe(1);
   const counted = countingWrites(w.db), put = spyOn(w.store, "put");
   expect(await addStudioRecording({ ...w.rt, db: counted.db }, w.address, w.input)).toEqual(first);
   expect(counted.writes()).toBe(0); expect(put).not.toHaveBeenCalled();
  } finally { await w.close(); }
 });
 test("replaying an earlier file after a replacement returns its original set revision without changing the current set", async () => {
  const w = await audioRecordingFixture();
  try {
   await w.grant();
   const first = await addStudioRecording(w.rt, w.address, w.input);
   const bytes = Buffer.from("a different recording");
   const second = await addStudioRecording(w.rt, w.address, { ...w.input, bytes, hex: createHash("sha256").update(bytes).digest("hex") });
   expect(second).toEqual({ artifactId: "recording/interview/2", revision: 1, setRevision: 2 });
   expect(await addStudioRecording(w.rt, w.address, w.input)).toEqual(first);
   expect((await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-set" }))?.pointer.revision).toBe(2);
   expect((await listStudioRights(w.db, w.address.accountId, [{ kind: "production", productionId: w.address.productionId }])).length).toBe(2);
  } finally { await w.close(); }
 });
 test("each permitted audio content type can be added", async () => {
  const w = await audioRecordingFixture();
  try {
   await w.grant();
   const types = ["audio/wav", "audio/x-wav", "audio/mpeg", "audio/mp4", "audio/flac", "audio/x-flac"];
   for (const [index, mediaType] of types.entries()) {
    const bytes = Buffer.from(`file ${mediaType}`);
    const added = await addStudioRecording(w.rt, w.address, { ...w.input, bytes, mediaType, hex: createHash("sha256").update(bytes).digest("hex") });
    expect(added.setRevision).toBe(index + 1);
   }
  } finally { await w.close(); }
 });
 test("an identifier that cannot form a ledger use id fails closed", async () => {
  const w = await audioRecordingFixture({ recordingId: "guest.interview" });
  try {
   await w.grant(); const put = spyOn(w.store, "put");
   await expect(addStudioRecording(w.rt, w.address, w.input)).rejects.toThrow();
   expect(put).not.toHaveBeenCalled(); await unchanged(w);
  } finally { await w.close(); }
 });
});
