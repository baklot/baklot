import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { openStudioRound } from "../../../packages/pipeline/src/hosted/studio/rounds.ts";
import type { StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../../packages/pipeline/src/hosted/studio/title.ts";
import { studioTakeRoundStage } from "../../../packages/pipeline/src/hosted/studio/production-rounds.ts";
import { requestStudioReelReviewMedia } from "../../../packages/pipeline/src/hosted/studio/reels.ts";
import { studioReviewMediaFor } from "../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { joinsDocuments, joinsWorldOver, prepareJoinsReviewReel, waitForJoinsReviewReel } from "../../../packages/pipeline/test/studio/fixtures/joins-world.ts";
import { DEPS, acceptStage, passIntentGates, takesMade } from "../../../packages/pipeline/test/studio/fixtures/l-prod-world.ts";
import { ADDRESS, clock, person } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { seedF3 } from "../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { serveMemberWorld, type MemberWorld } from "./member-support.ts";

/** A real rendered takes reel with both scoped review copies and an open take round. */
export async function takeReviewWorld(options: { readonly now?: () => number; readonly beforeShotCopy?: (rt: StudioRuntime, shots: readonly string[], version: number) => Promise<void> } = {}): Promise<MemberWorld> {
  const db = new MemoryStateDatabase();
  const seeded = await seedF3(db, {
    clock, ownerAccountId: ADDRESS.accountId, reviewRoute: "human",
    custom: { address: ADDRESS, documents: joinsDocuments().filter((doc) => doc.type !== "transition" && doc.type !== "passage"), shotIds: ["SH01", "SH02", "SH03", "SH04"], cueIds: ["l1"], mediaDigest: async () => null }
  });
  await passIntentGates(db, seeded.release, person(ADDRESS.accountId));
  const base = joinsWorldOver(db, seeded.release, ADDRESS);
  const made = await takesMade(base, DEPS);
  const shots = made.filter((item) => item.artifact === "take").map((item) => item.shotId);
  if (!shots.length) throw new Error("No takes were made");
  await base.db.transaction(async (tx) => {
    tx.set(`studioAccounts/${ADDRESS.accountId}`, { format: "studio-account-v1", email: "owner@example.test" });
    tx.set(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Take review" });
  });
  const world = await serveMemberWorld(base.db, base.release, { now: options.now ?? clock });
  const media = world.stack.deps.media;
  if (!media) throw new Error("Studio media unavailable");
  const { rt, version } = await prepareJoinsReviewReel(base, media, options.now);
  await waitForJoinsReviewReel(base, version);
  await options.beforeShotCopy?.(rt, shots, version);
  await withArtifactScope({ untilMs: Date.now() + 600_000 }, () => requestStudioReelReviewMedia(rt, ADDRESS, "takes", null, undefined, "shot-review"));
  const deadline = Date.now() + 60_000;
  while (true) {
    const copy = await studioReviewMediaFor(base.db, ADDRESS, "shot-review", version);
    if (copy?.state.state === "finished") break;
    if (copy?.state.state === "failed" || Date.now() >= deadline) throw new Error(`Shot review copy failed: ${JSON.stringify(copy?.state ?? null)}`);
    await Bun.sleep(100);
  }
  await acceptStage(base.db, "takes", base.release);
  await openStudioRound(rt, ADDRESS, studioTakeRoundStage(shots));
  return world;
}
