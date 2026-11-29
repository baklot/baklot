import { randomBytes } from "node:crypto";
import { withArtifactScope } from "../../../../packages/core/src/gcs-store.ts";
import type { ArtifactRef } from "../../../../packages/core/src/studio/common.ts";
import type { StudioGateRelease } from "../../../../packages/core/src/studio/gate-release.ts";
import type { Json } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { MemoryStateDatabase } from "../../../../packages/pipeline/src/hosted/memory-state.ts";
import { readStudioArtifact } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { renderStudioReel } from "../../../../packages/pipeline/src/hosted/studio/reels.ts";
import type { StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { runtimeOver } from "../../../../packages/pipeline/test/studio/fixtures/change-harness.ts";
import { localStudioToolPort } from "../../../../packages/pipeline/test/studio/fixtures/local-tool-port.ts";
import { ensureStudioIndexEntry, ensureStudioTitle, studioProductionIdOf } from "../../../../packages/pipeline/src/hosted/studio/commission.ts";
import { acceptStage, spend } from "../../../../packages/pipeline/test/studio/fixtures/l-prod-world.ts";
import { clock, lockIntent, passAllShots, passAudio, person, RecordingTakeTransport, RoutedTransport, runtimeOf, takeRefs } from "../../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { f3Documents, seedF3 } from "../../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import type { LaneStack } from "../lanes.ts";
import { EDITORIAL_LINE_IDS, EDITORIAL_SHOT_IDS, type EditorialFixture, type EditorialFixtureFile, type EditorialLineId, type EditorialShotId } from "./editorial.ts";

export interface SeededEditorialProduction {
  readonly accountId: string;
  readonly productionId: string;
  readonly release: StudioGateRelease;
  readonly shotIds: typeof EDITORIAL_SHOT_IDS;
  readonly lineIds: typeof EDITORIAL_LINE_IDS;
  readonly takes: Readonly<Record<EditorialShotId, ArtifactRef>>;
  readonly voices: Readonly<Record<EditorialLineId, ArtifactRef>>;
  readonly score: ArtifactRef;
  readonly bed: ArtifactRef;
  /** Kept separate: recording a newer candidate would invalidate the accepted SH002 take. */
  readonly alternateSH002: EditorialFixtureFile;
}

/** Adapt F3's authored documents, rather than bypassing its commission, compilation and production flow. */
function editorialDocuments() {
  const source = f3Documents({ generatedTakeFrames: 90 });
  const shotTemplates = ["SH02", "SH03", "SH04"].map((id) => {
    const doc = source.find((item) => item.artifactId === `shot-contract/${id}`);
    if (doc === undefined || doc.content === null || typeof doc.content !== "object" || Array.isArray(doc.content)) throw new Error(`F3 has no shot ${id}`);
    return doc.content as Record<string, Json>;
  });
  const docs = source.filter((doc) => doc.type !== "shot-contract").map(({ artifactId, type, content }) => {
    if (content === null || typeof content !== "object" || Array.isArray(content)) throw new Error(`${artifactId} is not a document`);
    const value = content as Record<string, Json>;
    if (artifactId === "constraints") {
      const timebase = value.timebase as Record<string, Json>;
      return { artifactId, type, content: { ...value, timebase: { ...timebase, fps: 30 } } as Json };
    }
    if (artifactId === "deliverables") {
      const outputs = value.outputs as Record<string, Json>;
      return { artifactId, type, content: { ...value, outputs: { ...outputs, "film/picture": { ...(outputs["film/picture"] as Record<string, Json>), fps: 30 } } } as Json };
    }
    if (artifactId === "script") return { artifactId, type, content: { ...value, lines: [
      { id: "L1", beatId: "b1", text: "The room opens in the morning light." },
      { id: "L2", beatId: "b2", text: "The light crosses the floor, and the room grows quiet." },
      { id: "L3", beatId: "b3", text: "The room holds the last of the light." },
    ] } as Json };
    if (artifactId === "voice-direction") return { artifactId, type, content: { ...value, lines: EDITORIAL_LINE_IDS.map((lineId) => ({ lineId, speakerId: "narrator", delivery: "Calm." })) } as Json };
    if (artifactId === "claims") return { artifactId, type, content: { ...value, claims: [{ id: "c1", lineIds: [...EDITORIAL_LINE_IDS], assertion: "The room is bright.", sourceIds: ["src-1"] }] } as Json };
    return { artifactId, type, content };
  });
  for (const [index, shotId] of EDITORIAL_SHOT_IDS.entries()) {
    docs.push({ artifactId: `shot-contract/${shotId}`, type: "shot-contract", content: {
      ...shotTemplates[index]!, id: shotId, sceneId: index === 2 ? "s2" : "s1", ordinal: index === 2 ? 1 : index + 1,
      targetFrames: 90, narration: { start: { beatId: `b${index + 1}`, anchor: "start", offsetMs: 0 }, end: "programEnd" },
      ...(index === 0 ? { sound: "Quiet room tone." } : {}),
    } });
  }
  return docs;
}

/** Creates the production only inside the lane's in-memory stack, with actual local fixture bytes. */
export async function seedEditorialProduction(stack: LaneStack, fixture: EditorialFixture): Promise<SeededEditorialProduction> {
  let mark = Date.now();
  const leg = (name: string) => {
    if (process.env["STUDIO_LANE_TIMINGS"] === "1") console.error(`L_EDIT_TIMING seed:${name} ${(Date.now() - mark) / 1000}`);
    mark = Date.now();
  };
  const { db, media } = stack.local.deps;
  if (!(db instanceof MemoryStateDatabase)) throw new Error("the editorial fixture writes only to an in-memory stack");
  if (media === undefined) throw new Error("the editorial fixture requires the stack's media store");
  const accountId = stack.accountId;
  const productionId = studioProductionIdOf(accountId, randomBytes(16).toString("hex"));
  const address = { accountId, productionId };
  const actor = person(accountId);
  const audio: Readonly<Record<string, EditorialFixtureFile>> = {
    "voice-take/L1/1": fixture.narration.L1,
    "voice-take/L2/1": fixture.narration.L2,
    "voice-take/L3/1": fixture.narration.L3,
    "score-take/1": fixture.score,
    "sound/s1/1": fixture.bed,
  };
  const put = async (file: { readonly bytes: Uint8Array; readonly mediaType: string; readonly digest: string }, unitId: string): Promise<string> => {
    const stored = await withArtifactScope({ untilMs: Date.now() + 10 * 60 * 1000 }, () => media.store.put({ ...address, unitId, operation: "editorial-fixture" }, file.bytes, file.mediaType));
    if (stored.digest !== file.digest) throw new Error("fixture bytes do not match their digest");
    return stored.digest;
  };
  const seeded = await seedF3(db, {
    clock, ownerAccountId: accountId, editorialPolicy: true,
    custom: {
      address, documents: editorialDocuments(), shotIds: EDITORIAL_SHOT_IDS, cueIds: EDITORIAL_LINE_IDS, soundId: "sound/s1/1",
      mediaDigest: async (artifactId) => audio[artifactId] === undefined ? null : put(audio[artifactId]!, "audio"),
    },
  });
  leg("seed-f3");
  await ensureStudioTitle(db, address, "Editorial fixture");
  await ensureStudioIndexEntry(db, accountId, productionId, new Date(clock()).toISOString());
  await lockIntent(db, seeded.release, actor, address);
  leg("lock-intent");
  const transport = new RoutedTransport(spend, undefined, new RecordingTakeTransport(Object.fromEntries(EDITORIAL_SHOT_IDS.map((id) => [id, fixture.takes[id].bytes]))));
  const runtime = runtimeOf(seeded.release, spend, transport, accountId);
  await passAllShots(db, runtime, seeded.release, { address, shotIds: EDITORIAL_SHOT_IDS });
  leg("pass-shots");
  await passAudio(db, seeded.release, address);
  leg("pass-audio");

  const refs = await takeRefs(db, EDITORIAL_SHOT_IDS, address);
  for (const shotId of EDITORIAL_SHOT_IDS) {
    for (const artifactId of [`shot-still/${shotId}/1`, refs[shotId]!.artifactId]) {
      const artifact = await readStudioArtifact(db, { ...address, artifactId });
      if (artifact === null) throw new Error(`${artifactId} is missing`);
      const bytes = runtime.artifacts.bytesOf(artifact.revision.digest);
      const digest = await put({ bytes: bytes.bytes, mediaType: bytes.mediaType, digest: artifact.revision.digest }, `shot/${shotId}`);
      if (digest !== artifact.revision.digest) throw new Error(`${artifactId} was not stored`);
    }
  }
  const ref = async (artifactId: string): Promise<ArtifactRef> => {
    const record = await readStudioArtifact(db, { ...address, artifactId });
    if (record === null) throw new Error(`${artifactId} is missing`);
    return { artifactId, revision: record.revision.revision, digest: record.revision.digest };
  };
  const voices = Object.fromEntries(await Promise.all(EDITORIAL_LINE_IDS.map(async (id) => [id, await ref(`voice-take/${id}/1`)] as const))) as Record<EditorialLineId, ArtifactRef>;
  leg("store-media");
  const reelRuntime: StudioRuntime = { ...runtimeOver(db, null), release: seeded.release, media, tools: localStudioToolPort(media.store) };
  for (const stage of ["takes", "voice", "score", "sound"] as const) {
    await withArtifactScope({ untilMs: Date.now() + 10 * 60 * 1000 }, () => renderStudioReel(reelRuntime, address, stage, null));
    leg(`render-reel:${stage}`);
  }
  for (const stage of ["takes", "voice", "score", "sound", "direction-book", "pages"] as const) {
    await acceptStage(db, stage, seeded.release, address, actor);
    leg(`accept:${stage}`);
  }
  return {
    ...address, release: seeded.release, shotIds: EDITORIAL_SHOT_IDS, lineIds: EDITORIAL_LINE_IDS,
    takes: refs as Record<EditorialShotId, ArtifactRef>, voices,
    score: await ref("score-take/1"), bed: await ref("sound/s1/1"), alternateSH002: fixture.alternateSH002,
  };
}
