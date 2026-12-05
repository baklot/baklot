import { describe, expect, test } from "bun:test";
import type { ReviewMediaOutcome } from "../../../bridge/src/inspection/review-media.ts";
import { hostedProductionPath } from "../../src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { STUDIO_AUDIO_STAGE_MODULES } from "../../src/hosted/studio/audio/stages/index.ts";
import type { StudioMediaStore, StudioReviewMediaTool } from "../../src/hosted/studio/media-ports.ts";
import { requestStudioReviewMedia, runStudioReviewMedia, studioReviewMediaFor, type StudioReviewRuntime } from "../../src/hosted/studio/review-media.ts";
import { AUDIO_CLOCK, AUDIO_ID, AUDIO_NOW, audioRecordingFixture } from "./fixtures/audio-recording.ts";

async function fixture() {
  const w = await audioRecordingFixture();
  try {
    await w.grant();
    const added = await addStudioRecording(w.rt, w.address, w.input);
    const file = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
    const source = await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(w.rt, w.address, added.setRevision, "voice");
    if (!source) throw new Error("recording review source missing");
    let copyDigest: string | null = null;
    const tool: StudioReviewMediaTool = {
      async derive(input): Promise<ReviewMediaOutcome> {
        await input.send.authorize();
        input.send.signal().throwIfAborted();
        await input.send.complete?.();
        const copy = await w.store.put(input.owner, Buffer.from(`review ${input.program.digest}`), "audio/mp4", input.guard, input.send);
        copyDigest = copy.digest;
        return {
          kind: "review-media", sourceDigest: input.program.digest,
          probe: { frames: 60, rate: 30, width: null, height: null, audio: true, durationSeconds: 2 },
          sound: { durationUs: 2_000_000, loudness: { integratedLufs: -16, loudnessRangeLu: 2, truePeakDbtp: -1 } },
          copy: { digest: copy.digest, bytes: copy.bytes, mediaType: "audio/mp4", frames: 60, keyframeInterval: null, bFrames: 0, moovFirst: true },
          windows: [], preview: null, strip: null, tool: { name: "ffmpeg", version: "fixture" },
        };
      },
      async transcribe() { throw new Error("unexpected transcription"); },
    };
    const runtime = (store: StudioMediaStore = w.store, clock: () => number = AUDIO_CLOCK): StudioReviewRuntime =>
      ({ ...w.rt, clock, media: { ...w.media, store, tool, jobs: { async start() { return true; } } } });
    const transcript = () => writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [file] },
      ...w.address, artifactId: `transcript/${AUDIO_ID}/1`, type: "transcript", baseRevision: null,
      content: { schemaVersion: 1, recordingId: AUDIO_ID, recording: file, words: [{ text: "Hello", startMs: 0, endMs: 300 }], text: "Hello" },
      author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: "Transcribed", inputs: [file], inputDigest: file.digest,
    }, { clock: AUDIO_CLOCK });
    const publishedCopy = async () => copyDigest === null ? null : w.driver.stat(w.bucket, `store-v2/sha256/${copyDigest.slice(7, 9)}/${copyDigest.slice(7)}`);
    return { ...w, source, file, runtime, transcript, copyDigest: () => copyDigest, publishedCopy };
  } catch (error) { await w.close(); throw error; }
}

describe("recording review copy consent commits", () => {
  test("a transcript written after the request snapshot does not fail the copy", async () => {
    const w = await fixture();
    try {
      const staging = w.store.staging!;
      let inserted = false;
      const store: StudioMediaStore = { ...w.store, staging: { ...staging, async stageSource(...args) {
        inserted = true; await w.transcript(); return staging.stageSource!(...args);
      } } };
      const rt = w.runtime(store);
      const requested = await requestStudioReviewMedia(rt, w.address, w.source, null);
      expect(inserted).toBe(true);
      expect(await readStudioArtifact(w.db, { ...w.address, artifactId: `transcript/${AUDIO_ID}/1` })).not.toBeNull();
      const result = await runStudioReviewMedia(rt, w.address, requested.id, { runner: "transcript-during-request" });
      expect(result.state, JSON.stringify(result.failure)).toBe("finished");
      expect(result.failure).toBeNull();
      expect((await studioReviewMediaFor(w.db, w.address, "voice", w.source.version))?.state.state).toBe("finished");
    } finally { await w.close(); }
  }, 60_000);

  test("withdrawal after the request snapshot leaves the copy queued instead of failed", async () => {
    const w = await fixture();
    try {
      const staging = w.store.staging!;
      const store: StudioMediaStore = { ...w.store, staging: { ...staging, async stageSource(...args) {
        await w.withdraw(); return staging.stageSource!(...args);
      } } };
      await expect(requestStudioReviewMedia(w.runtime(store), w.address, w.source, null)).rejects.toMatchObject({ name: "StudioConsentHeld", reason: "rights_withdrawn" });
      const state = await studioReviewMediaFor(w.db, w.address, "voice", w.source.version);
      expect(state?.state).toMatchObject({ state: "queued", attempt: 0, outputs: null, failure: null });
    } finally { await w.close(); }
  }, 60_000);

  test("withdrawal before decoder dispatch returns the attempt without running the tool", async () => {
    const w = await fixture();
    try {
      const rt = w.runtime();
      const requested = await requestStudioReviewMedia(rt, w.address, w.source, null);
      await w.withdraw();
      const result = await runStudioReviewMedia(rt, w.address, requested.id, { runner: "withdraw-before-decode" });
      expect(result).toMatchObject({ state: "queued", attempt: 0, runner: null, leaseUntil: null, outputs: null, failure: null });
      expect(w.copyDigest()).toBeNull();
    } finally { await w.close(); }
  }, 60_000);

  test("withdrawal after decode and before the output commit queues the copy and refunds the attempt", async () => {
    const w = await fixture();
    try {
      const staging = w.store.staging!;
      let withdrawn = false;
      const store: StudioMediaStore = { ...w.store, staging: { ...staging, async source(...args) {
        const slot = await staging.source(...args);
        if (!withdrawn) { withdrawn = true; await w.withdraw(); }
        return slot;
      } } };
      const rt = w.runtime(store);
      const requested = await requestStudioReviewMedia(rt, w.address, w.source, null);
      const result = await runStudioReviewMedia(rt, w.address, requested.id, { runner: "withdraw-before-commit" });
      expect(withdrawn).toBe(true);
      expect(w.copyDigest()).not.toBeNull();
      expect(result).toMatchObject({ state: "queued", attempt: 0, runner: null, leaseUntil: null, outputs: null, failure: null });
      expect((await studioReviewMediaFor(w.db, w.address, "voice", w.source.version))?.state).toMatchObject({ state: "queued", attempt: 0, failure: null });
      const claim = await w.db.get<{ committed?: unknown }>(`${hostedProductionPath(w.address.accountId, w.address.productionId)}/reviewMedia/${requested.id}/claim/current`);
      expect(claim?.committed).toBeUndefined();
      expect(await w.publishedCopy()).toBeNull();
    } finally { await w.close(); }
  }, 60_000);

  test("withdrawal immediately before promotion prevents publication and refunds both initial and recovery attempts", async () => {
    const w = await fixture();
    try {
      const staging = w.store.staging!;
      let withdrawn = false;
      const store: StudioMediaStore = { ...w.store, staging: { ...staging, async promote(...args) {
        if (!withdrawn && args[1] === w.copyDigest()) { withdrawn = true; await w.withdraw(); }
        return staging.promote(...args);
      } } };
      let now = AUDIO_NOW;
      const rt = w.runtime(store, () => now);
      const requested = await requestStudioReviewMedia(rt, w.address, w.source, null);
      const result = await runStudioReviewMedia(rt, w.address, requested.id, { runner: "withdraw-before-promotion" });
      expect(withdrawn).toBe(true);
      expect(result).toMatchObject({ state: "queued", attempt: 0, runner: null, leaseUntil: null, outputs: null, failure: null });
      expect(await w.publishedCopy()).toBeNull();
      now += 700_000;
      const recovery = await runStudioReviewMedia(rt, w.address, requested.id, { runner: "held-recovery" });
      expect(recovery).toMatchObject({ state: "queued", attempt: 0, runner: null, leaseUntil: null, outputs: null, failure: null });
      expect(await w.publishedCopy()).toBeNull();
    } finally { await w.close(); }
  }, 60_000);

  test("withdrawal after promotion but before final settlement prevents a finished copy", async () => {
    const w = await fixture();
    try {
      const staging = w.store.staging!;
      let withdrawn = false;
      const store: StudioMediaStore = { ...w.store, staging: { ...staging, async storedMetadata(...args) {
        const metadata = await staging.storedMetadata(...args);
        if (!withdrawn) { withdrawn = true; await w.withdraw(); }
        return metadata;
      } } };
      const rt = w.runtime(store);
      const requested = await requestStudioReviewMedia(rt, w.address, w.source, null);
      const result = await runStudioReviewMedia(rt, w.address, requested.id, { runner: "withdraw-before-settlement" });
      expect(withdrawn).toBe(true);
      expect(await w.publishedCopy()).not.toBeNull();
      expect(result).toMatchObject({ state: "queued", attempt: 0, runner: null, leaseUntil: null, outputs: null, failure: null });
      expect((await studioReviewMediaFor(w.db, w.address, "voice", w.source.version))?.state.state).toBe("queued");
    } finally { await w.close(); }
  }, 60_000);

  test("a worker error after withdrawal is held, but the same error with consent is failed", async () => {
    const held = await fixture();
    try {
      const base = held.runtime();
      const rt: StudioReviewRuntime = { ...base, media: { ...base.media, tool: {
        async derive(input) { await input.send.authorize(); await held.withdraw(); throw new Error("decoder failed"); },
        async transcribe() { throw new Error("unexpected transcription"); },
      } } };
      const request = await requestStudioReviewMedia(rt, held.address, held.source, null);
      const result = await runStudioReviewMedia(rt, held.address, request.id, { runner: "withdraw-then-fail" });
      expect(result).toMatchObject({ state: "queued", attempt: 0, outputs: null, failure: null });
    } finally { await held.close(); }
    const covered = await fixture();
    try {
      const base = covered.runtime();
      const rt: StudioReviewRuntime = { ...base, media: { ...base.media, tool: {
        async derive() { throw new Error("decoder failed"); },
        async transcribe() { throw new Error("unexpected transcription"); },
      } } };
      const request = await requestStudioReviewMedia(rt, covered.address, covered.source, null);
      const result = await runStudioReviewMedia(rt, covered.address, request.id, { runner: "consent-standing-failure" });
      expect(result).toMatchObject({ state: "failed", attempt: 1, failure: { code: "worker_unavailable", detail: "decoder failed" } });
    } finally { await covered.close(); }
  }, 60_000);
});
