import { studioGateControlsDir } from '../../src/hosted/studio/pack/load.ts';
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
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
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import type { StudioRuntime } from "../../src/hosted/studio/front-door.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { readStudioPlacement } from "../../src/hosted/studio/projects.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { readStudioStageCallView, readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { genericStage, type StudioStageContext } from "../../src/hosted/studio/stages/generic.ts";
import { STUDIO_STAGE_MODULES } from "../../src/hosted/studio/stages/index.ts";
import { seedStarterFixture } from "./fixtures/starter-production.ts";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
const accountId = "acct_generic_media";
const person = { kind: "person" as const, accountId };
const madeBy = { maker: { kind: "system" as const, label: "Studio" }, at: "2026-11-16T00:00:00.000Z" };

async function world() {
  const dir = await mkdtemp(join(tmpdir(), "studio-generic-media-")); dirs.push(dir);
  const db = new MemoryStateDatabase();
  const plain: StudioRuntime = { db, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir())), agentReadiness: fixedAgentReadiness(), interpreter: null };
  const productionId = await seedStarterFixture(plain, accountId, "Generic media", "generic-media");
  const address = { accountId, productionId };
  const store = createStudioMediaStore({ db, bucket: "generic-media", driver: new MemoryGcsStorageDriver(), cacheDir: dir, probe: async () => ({ durationSeconds: 6 }) });
  const rt: StudioRuntime = { ...plain, media: { store, tool: null, jobs: { async start() { return true; } }, async notify() { } } };
  async function put(artifactId: "animatic" | "source/second" | "shot-still/SH001/1" | "shot-still/SH002/1", type: "animatic" | "source" | "shot-still", mediaType: string, revision: number) {
    const media = await store.put({ ...address, unitId: "fixture", operation: `${artifactId}-${revision}` }, Buffer.from(`${artifactId}-${revision}`), mediaType);
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...address, artifactId, type, baseRevision: revision === 1 ? null : revision - 1, content: null, digest: media.digest, author: person, origin: "human_edit", summary: "Made." });
    const artifact = await readStudioArtifact(db, { ...address, artifactId });
    if (!artifact) throw new Error("artifact missing");
    return artifact;
  }
  async function context(definition: StudioStageDefinition, artifact: StudioArtifactRead, runtime: StudioRuntime = rt): Promise<StudioStageContext> {
    return {
      rt: runtime, address, person, reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, definition,
      timeZone: "UTC",
      artifacts: [artifact], primary: artifact, effective: null, madeBy,
      binding: await loadStudioBindingState(db, address, STUDIO_GATE_RELEASE()), placement: await readStudioPlacement(db, address),
    };
  }
  return { db, plain, rt, address, put, context };
}

test("generic picture, sound, image and document projections retain their actual medium", async () => {
  const w = await world(); const definition = loadStudioStageRegistry().byId.animatic;
  const picture = await w.put("animatic", "animatic", "video/mp4", 1);
  const first = await genericStage.made(await w.context(definition, picture));
  expect(first.kind).toBe("player");
  if (first.kind !== "player") throw new Error("missing player");
  expect(first.player).toMatchObject({ focus: "picture", title: "Animatic", current: 1, state: "missing" });
  const sound = await w.put("animatic", "animatic", "audio/wav", 2);
  const second = await genericStage.made(await w.context(definition, sound));
  expect(second.kind).toBe("player");
  if (second.kind !== "player") throw new Error("missing sound player");
  expect(second.player).toMatchObject({ focus: "sound", current: 2, timelines: [] });
  const image = await w.put("animatic", "animatic", "image/png", 3);
  const third = await genericStage.made(await w.context(definition, image));
  expect(third.kind).toBe("document");
  if (third.kind !== "document") throw new Error("missing sketch");
  expect(third.blocks[0]).toMatchObject({ type: "sketch", caption: "Animatic", media: { artifactId: "animatic", revision: 3, digest: image.revision.digest } });
  expect((await genericStage.made(await w.context(definition, picture, w.plain))).kind).toBe("document");
  const document = await readStudioArtifact(w.db, { ...w.address, artifactId: "brief" });
  if (!document) throw new Error("starter brief missing");
  const list = await genericStage.made(await w.context(loadStudioStageRegistry().byId.brief, document));
  expect(list.kind).toBe("document");
  if (list.kind !== "document") throw new Error("missing document");
  expect(list.blocks[0]?.type).toBe("list");
});

test("primary-less stages list non-images and show every owned bound still", async () => {
  const w = await world();
  const first = await w.put("shot-still/SH001/1", "shot-still", "image/png", 1);
  const second = await w.put("shot-still/SH002/1", "shot-still", "image/png", 1);
  const document = await readStudioArtifact(w.db, { ...w.address, artifactId: "brief" });
  if (document === null) throw new Error("starter document missing");
  const sources = loadStudioStageRegistry().byId.sources;
  const definition = { ...sources, artifacts: { ...sources.artifacts, patterns: [...sources.artifacts.patterns, "brief"] } };
  const context = { ...(await w.context(definition, document)), primary: null, artifacts: [first, document, second] };
  const made = await genericStage.made(context);
  if (made.kind !== "document") throw new Error("missing document");
  expect(made.blocks).toEqual([
    { type: "list", items: ["brief, version 1"] },
    {
      type: "sketch", shotId: "SH001", caption: "The still for SH001, version 1",
      media: {
        artifactId: first.revision.artifactId, revision: 1, digest: first.revision.digest,
        kind: "image", url: `/api/studio/productions/${w.address.productionId}/stages/sources/media/${first.revision.digest.slice(7)}`
      }
    },
    {
      type: "sketch", shotId: "SH002", caption: "The still for SH002, version 1",
      media: {
        artifactId: second.revision.artifactId, revision: 1, digest: second.revision.digest,
        kind: "image", url: `/api/studio/productions/${w.address.productionId}/stages/sources/media/${second.revision.digest.slice(7)}`
      }
    },
  ]);
  const noMedia = await genericStage.made({ ...context, rt: w.plain });
  expect(noMedia).toEqual({
    kind: "document", madeBy, blocks: [{
      type: "list", items: [
        "shot-still/SH001/1, version 1", "brief, version 1", "shot-still/SH002/1, version 1",
      ]
    }]
  });
  const unowned = { ...first, revision: { ...first.revision, artifactId: "source/unowned", digest: `sha256:${"f".repeat(64)}` } };
  const denied = await genericStage.made({ ...context, artifacts: [first, document, second, unowned] });
  if (denied.kind !== "document") throw new Error("missing document");
  expect(denied.blocks[0]).toEqual({ type: "list", items: ["brief, version 1", "source/unowned, version 1"] });
  expect(denied.blocks.filter((block) => block.type === "sketch")).toHaveLength(2);
});

test("the shared hook resolves the requested stage's own primary and validates both sources", async () => {
  const w = await world();
  const picture = await w.put("animatic", "animatic", "video/mp4", 1);
  const sound = await w.put("source/second", "source", "audio/wav", 1);
  const registry = loadStudioStageRegistry();
  const mutable = registry.byId as Record<string, StudioStageDefinition>;
  const old = mutable.sound!;
  mutable.sound = { ...old, artifacts: { ...old.artifacts, primary: "source/second" } };
  try {
    // Sound effects has its own module now (L-PROD 7.3); the shared hook is still read directly below with the stage id it is asked for.
    expect(STUDIO_STAGE_MODULES.sound).not.toBe(genericStage);
    const video = await genericStage.reviewSource!(w.rt, w.address, 1, "animatic");
    const audio = await genericStage.reviewSource!(w.rt, w.address, 1, "sound");
    // The animatic stage reads its own evidence first. A revision that carries none (this one is a bare video) is read as the shared hook reads it.
    expect(await STUDIO_STAGE_MODULES.animatic.reviewSource!(w.rt, w.address, 1, "animatic")).toEqual(video);
    expect(await STUDIO_STAGE_MODULES.animatic.reviewSource!(w.plain, w.address, 1, "animatic")).toBeNull();
    expect(video?.programs[0]).toMatchObject({ digest: picture.revision.digest });
    expect(audio?.programs[0]).toMatchObject({ digest: sound.revision.digest });
    expect(video).toMatchObject({ stageId: "animatic", version: 1, tracks: [{ id: "V1", label: "Picture" }] });
    expect(audio).toMatchObject({ stageId: "sound", version: 1, tracks: [{ id: "A1", label: "Sound" }] });
    expect(validateReviewSource(video).valid).toBe(true);
    expect(await genericStage.reviewSource!(w.rt, w.address, 1, "brief")).toBeNull();
    expect(validateReviewSource(audio).valid).toBe(true);
    expect(await genericStage.reviewSource!(w.rt, w.address, 1, "voice")).toBeNull();
    expect(await genericStage.reviewSource!(w.rt, w.address, 1, "not-a-stage" as "voice")).toBeNull();
    expect(await genericStage.reviewSource!(w.plain, w.address, 1, "animatic")).toBeNull();
    const specialized = async (_rt: unknown, _address: unknown, version: number) => version;
    expect(await specialized(w.rt, w.address, 1)).toBe(1);
  } finally { mutable.sound = old; }
});

test("all stage and call view digests agree with and without media", async () => {
  const w = await world();
  const registry = loadStudioStageRegistry();
  expect(registry.inPhaseOrder).toHaveLength(44);
  const options = { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
  for (const rt of [w.plain, w.rt]) for (const stage of registry.inPhaseOrder) {
    const page = await readStudioStageView(rt, w.address, person, stage.id, options);
    const call = await readStudioStageCallView(rt, w.address, person, stage.id, options);
    expect({ stage: stage.id, digest: call.viewDigest }).toEqual({ stage: stage.id, digest: page.viewDigest });
  }
}, 300_000);
