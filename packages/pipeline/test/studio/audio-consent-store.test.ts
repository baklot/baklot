import { describe, expect, test } from "bun:test";
import type { ArtifactDigest } from "../../../core/src/domain.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { audioRecordingFixture } from "./fixtures/audio-recording.ts";

describe("recording consent at the media store", () => {
 test("withdrawal blocks raw recording ranges and artifact-store inputs without blocking unrelated files", async () => {
  const w = await audioRecordingFixture();
  try {
   await w.grant();
   await addStudioRecording(w.rt, w.address, w.input);
   const digest = `sha256:${w.input.hex}` as ArtifactDigest;
   const owner = { ...w.address, unitId: "audio", operation: "agent-input" };
   const unrelated = await w.store.put(owner, Buffer.from("unrelated"), "image/png");
   expect(await w.store.readRange(w.address, digest, { start: 0, end: w.input.bytes.length - 1 })).toEqual(w.input.bytes);
   expect(await w.store.artifactStore(owner).get(digest)).not.toBeNull();
   await w.withdraw();
   expect(await w.store.readRange(w.address, digest, { start: 0, end: w.input.bytes.length - 1 })).toBeNull();
   expect(await w.store.artifactStore(owner).get(digest)).toBeNull();
   expect(await w.store.readRange(w.address, unrelated.digest, { start: 0, end: 8 })).toEqual(Buffer.from("unrelated"));
  } finally { await w.close(); }
 });

 test("withdrawal blocks historical indexed media derived from the recorded take", async () => {
  const w = await audioRecordingFixture();
  try {
   await w.grant();
   const added = await addStudioRecording(w.rt, w.address, w.input);
   const ref = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
   const owner = { ...w.address, unitId: "audio", operation: "derived" };
   const first = await w.store.put(owner, Buffer.from("derived one"), "audio/wav");
   const second = await w.store.put(owner, Buffer.from("derived two"), "audio/wav");
   await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [ref] }, ...w.address, artifactId: "voice-take/line/1", type: "voice-take", baseRevision: null, content: null, digest: first.digest, author: { kind: "system", component: "consent-test" }, origin: "transform", summary: "Derived take", inputs: [ref], inputDigest: ref.digest });
   await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [ref] }, ...w.address, artifactId: "voice-take/line/1", type: "voice-take", baseRevision: 1, content: null, digest: second.digest, author: { kind: "system", component: "consent-test" }, origin: "transform", summary: "Newer take", inputs: [ref], inputDigest: ref.digest });
   expect(await w.store.readRange(w.address, first.digest, { start: 0, end: first.bytes - 1 })).toEqual(Buffer.from("derived one"));
   await w.withdraw();
   expect(await w.store.readRange(w.address, first.digest, { start: 0, end: first.bytes - 1 })).toBeNull();
   expect(await w.store.artifactStore(owner).get(second.digest as ArtifactDigest)).toBeNull();
  } finally { await w.close(); }
 });

 test("withdrawal while storage is downloading refuses the response", async () => {
  const w = await audioRecordingFixture();
  try {
   await w.grant();
   await addStudioRecording(w.rt, w.address, w.input);
   const digest = `sha256:${w.input.hex}`;
   const download = w.driver.downloadRange.bind(w.driver);
   let withdrawn = false;
   w.driver.downloadRange = async (...args: Parameters<typeof w.driver.downloadRange>) => {
    const bytes = await download(...args);
    if (!withdrawn) { withdrawn = true; await w.withdraw(); }
    return bytes;
   };
   expect(await w.store.readRange(w.address, digest, { start: 0, end: w.input.bytes.length - 1 })).toBeNull();
  } finally { await w.close(); }
 });
});
