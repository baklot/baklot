import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { IsolatedMediaClient } from "../../../bridge/src/isolated-media.ts";
import { localInspectionRunner } from "../../../bridge/src/local-inspection.ts";
import { GcsArtifactStore } from "../../../core/src/gcs-store.ts";
import { isolatedReviewMediaTool } from "../../../../apps/studio/server/media-tool.ts";
import { fakeSpeech } from "../../../../apps/studio/test/fake-speech.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { readStudioTranscripts, transcribeStudioRecording } from "../../src/hosted/studio/audio/transcripts.ts";
import { STUDIO_MEDIA_PREFIX } from "../../src/hosted/studio/media-store.ts";
import { audioRecordingFixture } from "./fixtures/audio-recording.ts";

function audioFixture(): Buffer {
 const data = Buffer.alloc(2 * 16_000 * 2);
 const header = Buffer.alloc(44);
 header.write("RIFF", 0); header.writeUInt32LE(data.length + 36, 4); header.write("WAVEfmt ", 8);
 header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
 header.writeUInt32LE(16_000, 24); header.writeUInt32LE(32_000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
 header.write("data", 36); header.writeUInt32LE(data.length, 40);
 return Buffer.concat([header, data]);
}

describe("recording transcripts", () => {
 test("a deployment without a speech tool leaves the recording intact and reports no transcript", async () => {
  const w = await audioRecordingFixture();
  try {
   await w.grant(); await addStudioRecording(w.rt, w.address, w.input);
   expect(await transcribeStudioRecording(w.rt, w.address, "interview")).toBeNull();
   expect(await readStudioTranscripts(w.db, w.address)).toEqual([]);
   expect(await readStudioArtifact(w.db, { ...w.address, artifactId: "recording/interview/1" })).not.toBeNull();
  } finally { await w.close(); }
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
   const client = new IsolatedMediaClient(source, { localRunner: localInspectionRunner({ spawnChild: speech.spawn }) });
   const tool = isolatedReviewMediaTool(client, w.store);
   const rt = { ...w.rt, media: { ...w.media, tool } };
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
   expect(await readStudioTranscripts(w.db, w.address)).toEqual([]);
  } finally { await source.dispose(); await speech.dispose(); await w.close(); }
 });
});
