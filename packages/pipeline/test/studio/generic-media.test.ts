import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { validateReviewSource } from "../../../core/src/studio/review-media.ts";
import type { StudioStageDefinition } from "../../../core/src/studio/stage.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { readStudioArtifact, writeStudioArtifact, type StudioArtifactRead } from "../../src/hosted/studio/artifact-store.ts";
import { createStudioProduction, type StudioRuntime } from "../../src/hosted/studio/front-door.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { genericStage, type StudioStageContext } from "../../src/hosted/studio/stages/generic.ts";
import { STUDIO_STAGE_MODULES } from "../../src/hosted/studio/stages/index.ts";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
const accountId = "acct_generic_media";
const person = { kind: "person" as const, accountId };
const madeBy = { maker: { kind: "system" as const, label: "Studio" }, at: "2026-11-16T00:00:00.000Z" };

async function world() {
  const dir = await mkdtemp(join(tmpdir(), "studio-generic-media-")); dirs.push(dir);
  const db = new MemoryStateDatabase();
  const plain: StudioRuntime = { db, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: createIsProvenFromRegistry(loadControlsRegistry()), interpreter: null };
  const { productionId } = await createStudioProduction(plain, { accountId, person, title: "Generic media", createToken: "generic-media" });
  const address = { accountId, productionId };
  const store = createStudioMediaStore({ db, bucket: "generic-media", driver: new MemoryGcsStorageDriver(), cacheDir: dir, probe: async () => ({ durationSeconds: 6 }) });
  const rt: StudioRuntime = { ...plain, media: { store, tool: null, jobs: { async start() { return true; } }, async notify() {} } };
  async function put(artifactId: "animatic" | "source/second", type: "animatic" | "source", mediaType: string, revision: number) {
    const media = await store.put({ ...address, unitId: "fixture", operation: `${artifactId}-${revision}` }, Buffer.from(`${artifactId}-${revision}`), mediaType);
    await writeStudioArtifact(db, { ...address, artifactId, type, baseRevision: revision === 1 ? null : revision - 1, content: null, digest: media.digest, author: person, origin: "human_edit", summary: "Made." });
    const artifact = await readStudioArtifact(db, { ...address, artifactId });
    if (!artifact) throw new Error("artifact missing");
    return artifact;
  }
  function context(definition: StudioStageDefinition, artifact: StudioArtifactRead, runtime: StudioRuntime = rt): StudioStageContext {
    return { rt: runtime, address, person, reads: { release: STUDIO_GATE_RELEASE, agentGrants: [] }, definition, artifacts: [artifact], primary: artifact, effective: null, madeBy };
  }
  return { db, plain, rt, address, put, context };
}

test("generic picture, sound, image and document projections retain their actual medium", async () => {
  const w = await world(); const definition = loadStudioStageRegistry().byId.animatic;
  const picture = await w.put("animatic", "animatic", "video/mp4", 1);
  const first = await genericStage.made(w.context(definition, picture));
  expect(first.kind).toBe("player");
  if (first.kind !== "player") throw new Error("missing player");
  expect(first.player).toMatchObject({ focus: "picture", title: "Animatic", current: 1, state: "missing" });
  const sound = await w.put("animatic", "animatic", "audio/wav", 2);
  const second = await genericStage.made(w.context(definition, sound));
  expect(second.kind).toBe("player");
  if (second.kind !== "player") throw new Error("missing sound player");
  expect(second.player).toMatchObject({ focus: "sound", current: 2, timelines: [] });
  const image = await w.put("animatic", "animatic", "image/png", 3);
  const third = await genericStage.made(w.context(definition, image));
  expect(third.kind).toBe("document");
  if (third.kind !== "document") throw new Error("missing sketch");
  expect(third.blocks[0]).toMatchObject({ type: "sketch", caption: "Animatic", media: { artifactId: "animatic", revision: 3, digest: image.revision.digest } });
  expect((await genericStage.made(w.context(definition, picture, w.plain))).kind).toBe("document");
  const document = await readStudioArtifact(w.db, { ...w.address, artifactId: "brief" });
  if (!document) throw new Error("starter brief missing");
  const list = await genericStage.made(w.context(loadStudioStageRegistry().byId.brief, document));
  expect(list.kind).toBe("document");
  if (list.kind !== "document") throw new Error("missing document");
  expect(list.blocks[0]?.type).toBe("list");
});

test("the shared hook resolves the requested stage's own primary and validates both sources", async () => {
  const w = await world();
  const picture = await w.put("animatic", "animatic", "video/mp4", 1);
  const sound = await w.put("source/second", "source", "audio/wav", 1);
  const registry = loadStudioStageRegistry();
  const mutable = registry.byId as Record<string, StudioStageDefinition>;
  const old = mutable.sources!;
  mutable.sources = { ...old, artifacts: { ...old.artifacts, primary: "source/second" } };
  try {
    expect(STUDIO_STAGE_MODULES.animatic).toBe(STUDIO_STAGE_MODULES.sources);
    const video = await genericStage.reviewSource!(w.rt, w.address, 1, "animatic");
    const audio = await genericStage.reviewSource!(w.rt, w.address, 1, "sources");
    expect(video?.programs[0]?.digest).toBe(picture.revision.digest);
    expect(audio?.programs[0]?.digest).toBe(sound.revision.digest);
    expect(video).toMatchObject({ stageId: "animatic", version: 1, tracks: [{ id: "V1", label: "Picture" }] });
    expect(audio).toMatchObject({ stageId: "sources", version: 1, tracks: [{ id: "A1", label: "Sound" }] });
    expect(validateReviewSource(video).valid).toBe(true);
    expect(await genericStage.reviewSource!(w.rt, w.address, 1, "brief")).toBeNull();
    expect(validateReviewSource(audio).valid).toBe(true);
    expect(await genericStage.reviewSource!(w.rt, w.address, 1, "voice")).toBeNull();
    expect(await genericStage.reviewSource!(w.rt, w.address, 1, "not-a-stage" as "voice")).toBeNull();
    expect(await genericStage.reviewSource!(w.plain, w.address, 1, "animatic")).toBeNull();
    const specialized = async (_rt: unknown, _address: unknown, version: number) => version;
    expect(await specialized(w.rt, w.address, 1)).toBe(1);
  } finally { mutable.sources = old; }
});
