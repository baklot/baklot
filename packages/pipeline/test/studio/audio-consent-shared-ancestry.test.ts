import { describe, expect, test } from "bun:test";
import type { ArtifactRef } from "../../../core/src/studio/common.ts";
import type { StudioRevision } from "../../../core/src/studio/revision.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent } from "../../src/hosted/studio/audio/consent.ts";
import { studioArtifactRevisionPath, studioDigest } from "../../src/hosted/studio/contract.ts";
import { studioLayerArtifactRevisionPath } from "../../src/hosted/studio/scope-store.ts";
import { AUDIO_NOW, audioRecordingFixture } from "./fixtures/audio-recording.ts";
import { inheritedRecordingPlan } from "./fixtures/audio-plan-lineage.ts";

const at = new Date(AUDIO_NOW).toISOString();

describe("shared audio cut ancestry", () => {
 test("checks twelve revisions once each, detects a cycle, and holds a withdrawn root take", async () => {
  const w = await audioRecordingFixture();
  try {
   const { recording } = await inheritedRecordingPlan(w);
   const paths = new Set<string>();
   let previous: ArtifactRef[] = [];
   for (let revision = 1; revision <= 13; revision++) {
    const refs = ["timeline", "sound-edit"].map((artifactId) => ({ artifactId, revision, digest: studioDigest(`${artifactId}-${revision}`) }));
    await w.db.transaction(async (tx) => {
     for (const [index, ref] of refs.entries()) {
      const path = studioArtifactRevisionPath(w.address.accountId, w.address.productionId, ref.artifactId, revision);
      paths.add(path);
      tx.set(path, {
       ...ref, type: ref.artifactId, parentRevision: revision === 1 ? null : revision - 1,
       baseDigest: revision === 1 ? null : previous[index]!.digest, schemaVersion: null, createdAt: at,
       author: w.person, origin: "human_edit", summary: "Audio cut", inputs: revision === 1 ? [recording] : previous,
      });
     }
    });
    previous = refs;
   }
   const scope = { refs: previous, digests: [] };
   const snapshot = await captureStudioAudioConsent(w.db, w.address, scope);
   const reads = new Map<string, number>();
   const reader = { get: async <T>(path: string): Promise<T | null> => {
    if (paths.has(path)) reads.set(path, (reads.get(path) ?? 0) + 1);
    return w.db.get<T>(path);
   } };
   expect(await studioAudioReviewConsent(reader, w.address, at, snapshot, scope)).toEqual({ covered: true });
   expect(reads.size).toBe(26);
   expect([...reads.values()].every((count) => count === 1)).toBe(true);

   const firstPath = studioArtifactRevisionPath(w.address.accountId, w.address.productionId, "timeline", 1);
   const first = await w.db.get<StudioRevision>(firstPath);
   if (!first) throw new Error("first timeline missing");
   await w.db.transaction(async (tx) => tx.set(firstPath, { ...first, inputs: [recording, previous[0]!] }));
   expect(await studioAudioReviewConsent(w.db, w.address, at, snapshot, scope)).toEqual({ covered: false, reason: "rights_missing", withdrawnAt: null });
   await w.db.transaction(async (tx) => tx.set(firstPath, first));

   await w.withdraw("ana-ruiz");
   expect(await studioAudioReviewConsent(w.db, w.address, at, snapshot, scope)).toEqual({
    covered: false, reason: "rights_withdrawn", withdrawnAt: new Date(AUDIO_NOW - 1000).toISOString(),
   });
  } finally { await w.close(); }
 });

 test("a reused source still validates every declared copy identity", async () => {
  const w = await audioRecordingFixture();
  try {
   await inheritedRecordingPlan(w);
   const layer = { kind: "project" as const, projectId: "own" };
   const record = await w.db.get<StudioRevision>(studioLayerArtifactRevisionPath(w.address.accountId, layer, "cast", 1));
   if (!record?.copiedFrom) throw new Error("project copy missing");
   const row = { layer, artifactId: "cast", revision: 1, digest: record.digest, copies: [record.copiedFrom], complete: true };
   const wrong = { ...row, copies: [{ ...record.copiedFrom, digest: studioDigest("not the copied source") }] };
   const scope = { refs: [], digests: [], sources: [wrong, row] };
   const snapshot = await captureStudioAudioConsent(w.db, w.address, scope);
   expect(await studioAudioReviewConsent(w.db, w.address, at, snapshot, scope)).toEqual({ covered: false, reason: "rights_missing", withdrawnAt: null });
  } finally { await w.close(); }
 });
});
