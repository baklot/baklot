import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { readStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { readStudioProductionView } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { acceptedEditorialMedia } from "../../../packages/pipeline/src/hosted/studio/editorial/timing.ts";
import { createStudioMediaStore } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import type { StudioMediaStore } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import type { StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { readStudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { runtimeOver } from "../../../packages/pipeline/test/studio/fixtures/change-harness.ts";
import { clock } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { seedStarterFixture } from "../../../packages/pipeline/test/studio/fixtures/starter-production.ts";
import { EDITORIAL_LINE_IDS, EDITORIAL_SHOT_IDS, makeEditorialFixture, type EditorialFixture } from "../proof/fixtures/editorial.ts";
import { seedEditorialProduction, type SeededEditorialProduction } from "../proof/fixtures/editorial-seed.ts";
import type { LaneStack } from "../proof/lanes.ts";

const accountId = "editorial-seed-test";
let dir: string;
let db: MemoryStateDatabase;
let store: StudioMediaStore;
let fixture: EditorialFixture;
let seeded: SeededEditorialProduction;
let starterId: string;
let starterBriefDigest: string | undefined;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "studio-editorial-seed-"));
  fixture = await makeEditorialFixture(join(dir, "media"));
  db = new MemoryStateDatabase();
  store = createStudioMediaStore({
    db, bucket: "editorial-seed-test", driver: new MemoryGcsStorageDriver(), cacheDir: join(dir, "cache"),
    probe: async ({ path }) => {
      const result = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path]);
      if (result.error || result.status !== 0) throw new Error(`ffprobe failed: ${result.error?.message ?? result.stderr.toString()}`);
      return { durationSeconds: Number(result.stdout.toString().trim()) };
    },
  });
  starterId = await seedStarterFixture(runtimeOver(db, null), accountId, "Shared starter", "editorial-seed-starter");
  starterBriefDigest = (await readStudioArtifact(db, { accountId, productionId: starterId, artifactId: "brief" }))?.revision.digest;
  const stack = { accountId, productionId: starterId, local: { deps: { db, media: { store }, clock: { now: clock } } } } as unknown as LaneStack;
  seeded = await seedEditorialProduction(stack, fixture);
}, 120_000);

afterAll(async () => {
  await store?.dispose?.();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("editorial production seed", () => {
  test("a non-memory database is refused before it can be written", async () => {
    let writes = 0;
    const nonMemory = {
      get: async () => null,
      listActions: async () => [],
      transaction: async () => { writes++; throw new Error("unexpected write"); },
    };
    const stack = { accountId, local: { deps: { db: nonMemory, media: { store } } } } as unknown as LaneStack;
    await expect(seedEditorialProduction(stack, fixture)).rejects.toThrow("only to an in-memory stack");
    expect(writes).toBe(0);
  });

  test("a stack without a media store is refused before commissioning", async () => {
    const otherDb = new MemoryStateDatabase();
    const before = structuredClone(Reflect.get(otherDb, "documents"));
    const stack = { accountId, local: { deps: { db: otherDb } } } as unknown as LaneStack;
    await expect(seedEditorialProduction(stack, fixture)).rejects.toThrow("requires the stack's media store");
    expect(Reflect.get(otherDb, "documents")).toEqual(before);
  });

  test("a fixture whose bytes do not match its digest is refused", async () => {
    const otherDb = new MemoryStateDatabase();
    const otherStore = createStudioMediaStore({
      db: otherDb, bucket: "editorial-digest-negative", driver: new MemoryGcsStorageDriver(), cacheDir: join(dir, "negative-cache"),
      probe: async () => ({ durationSeconds: 1.5 }),
    });
    const stack = { accountId, local: { deps: { db: otherDb, media: { store: otherStore } } } } as unknown as LaneStack;
    const changed = fixture.score.digest.replace(/^sha256:(.)/, (_, digit: string) => `sha256:${digit === "0" ? "1" : "0"}`);
    try {
      await expect(seedEditorialProduction(stack, { ...fixture, score: { ...fixture.score, digest: changed } })).rejects.toThrow("fixture bytes do not match their digest");
    } finally {
      await otherStore.dispose?.();
    }
  });

  test("the compiled production has three shots with one placed narration line each", async () => {
    expect(seeded.productionId).not.toBe(starterId);
    expect(starterBriefDigest).toBeDefined();
    expect((await readStudioArtifact(db, { accountId, productionId: starterId, artifactId: "brief" }))?.revision.digest).toBe(starterBriefDigest);
    const state = (await readStudioProductionView(db, seeded, seeded.release)).state;
    expect(state.plan.ok).toBe(true);
    if (!state.plan.ok) throw new Error(JSON.stringify(state.plan.failures));
    expect(state.plan.plan.fps).toBe(30);
    expect(state.plan.plan.shots.map((shot) => shot.id)).toEqual([...EDITORIAL_SHOT_IDS]);
    const expected = EDITORIAL_LINE_IDS.map((id, i) => {
      const shotId = EDITORIAL_SHOT_IDS[i];
      if (shotId === undefined) throw new Error(`line ${id} has no shot`);
      return [id, shotId, 0];
    });
    expect(state.plan.plan.narration.map((cue) => [cue.id, cue.placement.shotId, cue.placement.offsetFrames])).toEqual(expected);
  });

  test("all three shot units actually pass and resolve their accepted takes", async () => {
    const view = await readStudioProductionView(db, seeded, seeded.release);
    for (const shotId of EDITORIAL_SHOT_IDS) {
      const accepted = view.evaluation?.qualified.get("accepted")?.get(`shot/${shotId}`);
      expect(accepted).toMatchObject({ artifactId: seeded.takes[shotId].artifactId, digest: fixture.takes[shotId].digest });
      const unit = view.evaluation?.graph.stations.flatMap((station) => station.units).find((candidate) => candidate.id === `shot/${shotId}`);
      for (const gate of ["still", "technical", "review"]) expect(unit?.gates.find((item) => item.id === gate)?.status).toBe("passed");
    }
    const media = acceptedEditorialMedia(view.state);
    expect([...media.takes.keys()]).toEqual([...EDITORIAL_SHOT_IDS]);
    expect([...media.voice.keys()].sort()).toEqual([...EDITORIAL_LINE_IDS]);
    for (const id of EDITORIAL_LINE_IDS) expect(media.voice.get(id)).toEqual(seeded.voices[id]);
    expect(media.music).toEqual([seeded.score]);
    expect(media.sounds.map((item) => item.ref)).toEqual([seeded.bed]);
  });

  test("the take, narration, score and sound records resolve to the generated media bytes", async () => {
    const items = [
      ...EDITORIAL_SHOT_IDS.map((id) => [seeded.takes[id], fixture.takes[id]] as const),
      ...EDITORIAL_LINE_IDS.map((id) => [seeded.voices[id], fixture.narration[id]] as const),
      [seeded.score, fixture.score] as const, [seeded.bed, fixture.bed] as const,
    ];
    for (const [ref, file] of items) {
      const artifact = await readStudioArtifact(db, { ...seeded, artifactId: ref.artifactId });
      expect(artifact?.revision.revision).toBe(ref.revision);
      expect(artifact?.revision.digest).toBe(file.digest);
      const stored = await store.stat(seeded, ref.digest);
      expect(stored).not.toBeNull();
      expect(stored?.bytes).toBe(file.bytes.byteLength);
      expect(await store.readRange(seeded, ref.digest, { start: 0, end: file.bytes.byteLength - 1 })).toEqual(file.bytes);
    }
    expect(seeded.alternateSH002.digest).toBe(fixture.alternateSH002.digest);
    expect(seeded.alternateSH002.digest).not.toBe(seeded.takes.SH002.digest);
  });

  test("First cut reads all four inputs as accepted", async () => {
    const rt: StudioRuntime = { ...runtimeOver(db, null), release: seeded.release,
      media: { store, notify: async () => {}, tool: null, jobs: { start: async () => false } } };
    const page = await readStudioStageView(rt, seeded, { kind: "person", accountId }, "cut", { reads: { release: seeded.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
    if (page.inputs === "every") throw new Error("First cut has no explicit inputs");
    expect(page.inputs.map(({ id, stamp }) => ({ id, stamp }))).toEqual([
      { id: "takes", stamp: "passed" }, { id: "voice", stamp: "passed" },
      { id: "score", stamp: "passed" }, { id: "sound", stamp: "passed" },
    ]);
  });

  test("Color and Titles start from accepted authored direction and pages", async () => {
    const rt: StudioRuntime = { ...runtimeOver(db, null), release: seeded.release,
      media: { store, notify: async () => {}, tool: null, jobs: { start: async () => false } } };
    const options = { reads: { release: seeded.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
    const person = { kind: "person" as const, accountId };
    const color = await readStudioStageView(rt, seeded, person, "picture", options);
    const titles = await readStudioStageView(rt, seeded, person, "titles-captions", options);
    if (color.inputs === "every" || titles.inputs === "every") throw new Error("finishing inputs are not explicit");
    expect(color.inputs.find((item) => item.id === "direction-book")?.stamp).toBe("passed");
    expect(titles.inputs.find((item) => item.id === "pages")?.stamp).toBe("passed");
  });
});
