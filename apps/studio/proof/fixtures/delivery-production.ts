import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { withArtifactScope } from "../../../../packages/core/src/gcs-store.ts";
import { validateEditDecision } from "../../../../packages/core/src/studio/documents/edit-decision.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { readStudioProductionView } from "../../../../packages/pipeline/src/hosted/studio/controller.ts";
import { studioArtifactInputDigest } from "../../../../packages/pipeline/src/hosted/studio/graph.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../../../packages/pipeline/src/hosted/studio/kind.ts";
import { readStageBinding, studioStageCallPath, studioStageCallsHeadPath, type StageId } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import { F3_SHOT_IDS } from "../../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { spend } from "../../../../packages/pipeline/test/studio/fixtures/l-prod-world.ts";
import { ADDRESS, OWNER, clock, committedFixture, lockIntent, passAllShots, passAudio, passCutLock, runtimeOf, seedWorld, takeRefs, writeCut, writeNamedDocument, type Seeded } from "../../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import type { StudioLocalStack } from "../../server/local-stack.ts";

const exec = promisify(execFile);

/** Seed earlier production and editorial work through the existing fixture drivers. */
export async function seedDeliveryCut() {
  const world = await seedWorld();
  await lockIntent(world.db, world.release);
  await passAllShots(world.db, runtimeOf(world.release, spend), world.release);
  await passAudio(world.db, world.release);
  const takes = await takeRefs(world.db, F3_SHOT_IDS);
  await writeCut(world.db, takes);
  await passCutLock(world.db, world.release, takes);
  for (const id of ["picture-treatment", "mix", "titles", "captions"] as const) {
    await writeNamedDocument(world.db, id, committedFixture(id));
  }
  return world;
}

/** Stand in for editorial stage calls already covered by the editorial lane. */
export async function acceptDeliveryFixtureStage(world: Seeded, stageId: StageId): Promise<void> {
  const { binding } = await readStageBinding(world.db, ADDRESS, loadStudioStageRegistry().byId[stageId], world.release);
  const id = `call_delivery_fixture_${stageId}`;
  await world.db.transaction(async (tx) => {
    tx.set(studioStageCallPath(ADDRESS, stageId, id), { schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId, call: "accept", binding, version: 1, noteIds: [], actor: OWNER, createdAt: new Date(clock()).toISOString() });
    tx.set(studioStageCallsHeadPath(ADDRESS, stageId), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId, callIds: [id] });
  });
}

/** Store genuine picture and sound bytes and bind their revisions to the current editorial inputs. */
export async function writeDeliveryFixturePrograms(world: Seeded, local: StudioLocalStack): Promise<{ frames: number; fps: number }> {
  const media = local.deps.media;
  if (!media) throw new Error("delivery fixture needs the local media store");
  const edit = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "edit-decision" });
  const parsed = validateEditDecision(edit?.content);
  if (!parsed.valid) throw new Error("delivery fixture has no valid edit decision");
  const frames = parsed.value.takes.reduce((sum, take) => sum + take.outFrame - take.inFrame, 0)
    - parsed.value.transitions.filter((item) => item.method === "dissolve").reduce((sum, item) => sum + item.frames, 0);
  const timeline = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "timeline" });
  const content = timeline?.content;
  if (!content || typeof content !== "object" || Array.isArray(content) || typeof content.fps !== "number" || frames <= 0) throw new Error("delivery fixture has no valid timeline");
  const fps = content.fps;
  const directory = await mkdtemp(join(tmpdir(), "delivery-fixture-"));
  try {
    const picture = join(directory, "finished.mp4"), sound = join(directory, "mix.wav");
    await exec("ffmpeg", ["-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", `testsrc=size=1280x720:rate=${fps}`, "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-frames:v", String(frames), "-af", "volume=0.25", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "2", "-shortest", picture]);
    await exec("ffmpeg", ["-nostdin", "-v", "error", "-y", "-i", picture, "-vn", "-c:a", "pcm_s16le", sound]);
    for (const [artifactId, file, mime, sources] of [
      ["program-mix", sound, "audio/wav", ["edit-decision", "mix"]],
      ["finished-cut", picture, "video/mp4", ["edit-decision", "picture-treatment", "titles", "program-mix"]],
    ] as const) {
      const state = (await readStudioProductionView(world.db, ADDRESS, world.release)).state;
      const binding = studioArtifactInputDigest(state, artifactId);
      if (!binding.ok) throw new Error(`${artifactId}: ${binding.reasons.join("; ")}`);
      const inputs = sources.map((id) => {
        const item = state.artifacts.get(id);
        if (!item) throw new Error(`${artifactId} needs ${id}`);
        return { artifactId: id, revision: item.revision, digest: item.digest };
      });
      const bytes = new Uint8Array(await readFile(file));
      const actual = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () => media.store.put({ ...ADDRESS, unitId: "cut", operation: "delivery-fixture" }, bytes, mime));
      const previous = await readStudioArtifact(world.db, { ...ADDRESS, artifactId });
      await writeStudioArtifact(world.db, { ...ADDRESS, artifactId, type: artifactId, baseRevision: previous?.revision.revision ?? null, content: null, digest: actual.digest, author: { kind: "system", component: "delivery-fixture" }, origin: "transform", inputs, inputDigest: binding.digest, summary: `Fixture ${artifactId}` }, { clock });
    }
    return { frames, fps };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
