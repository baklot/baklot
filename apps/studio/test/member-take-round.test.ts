import { afterAll, expect, test } from "bun:test";
import { readStudioReviewChallenge } from "../../../packages/pipeline/src/hosted/studio/review.ts";
import { readStudioProductionView } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { studioReviewMediaFor, studioViewingDigests } from "../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { takesReelReviewSource } from "../../../packages/pipeline/src/hosted/studio/production-stage-support.ts";
import { openStudioRound } from "../../../packages/pipeline/src/hosted/studio/rounds.ts";
import { studioTakeRoundStage } from "../../../packages/pipeline/src/hosted/studio/production-rounds.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { assertionFor } from "./greenlight-support.ts";
import { send } from "./integration-change-support.ts";
import { closeMemberWorlds, fetchCurrentPlayerMedia, prepareCall, recordCall, stagePath, viewOf } from "./member-support.ts";
import { takeReviewWorld } from "./take-review-world.ts";
import { ADDRESS } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";

afterAll(closeMemberWorlds);

test("an invited approver plays the bound shot review and decides with a passkey", async () => {
  const world = await takeReviewWorld({
    beforeShotCopy: async (rt, shots) => {
      await expect(openStudioRound(rt, ADDRESS, studioTakeRoundStage(shots)))
        .rejects.toMatchObject({ code: "not_ready", message: "The review copy is still being prepared." });
    }
  });
  const production = await readStudioProductionView(world.db, world.address, world.release);
  const version = production.review.versions.at(-1)!.version;
  const shotCopy = (await studioReviewMediaFor(world.db, world.address, "shot-review", 1))!;
  expect(version.viewingDigests).toEqual([...studioViewingDigests(shotCopy)]);
  const source = await takesReelReviewSource(studioRuntimeOf(world.stack.deps), world.address, 1, "shot-review");
  expect(source).not.toBeNull();
  expect(shotCopy.record.sourceDigest).toBe(studioDigest(source));
  const ownerView = await viewOf(world, world.owner, "shot-review");
  expect(ownerView.status.stamp).toBe("waiting_human");
  expect(ownerView.call.kind).toBe("decide");
  const view = await viewOf(world, world.member, "shot-review");
  expect(view.call, JSON.stringify(view.call)).toMatchObject({ kind: "decide" });
  expect(view.made.kind).toBe("player");
  if (view.made.kind !== "player") throw new Error("No player");
  expect(view.made.player.stageId).toBe("shot-review");
  const bytes = await fetchCurrentPlayerMedia(world, world.member, view);
  expect(bytes).toEqual([...version.viewingDigests].sort());
  const takesCopy = await studioReviewMediaFor(world.db, world.address, "takes", 1);
  if (takesCopy?.state.state !== "finished" || !takesCopy.state.outputs) throw new Error("Takes copy is not finished");
  const legacy = await send(world.stack, "GET", stagePath(world, "takes", `/media/${takesCopy.state.outputs.timeline.digest.slice(7)}`), { cookie: world.member.cookie });
  expect(legacy.status).toBe(404);
  expect(JSON.parse(legacy.body).error).toBe("not_found");
  const prepared = await prepareCall(world, world.member, "shot-review", { viewDigest: view.viewDigest, call: "accept" });
  expect(prepared.status, prepared.body).toBe(200);
  const { challengeId, webAuthnChallenge } = JSON.parse(prepared.body) as { challengeId: string; webAuthnChallenge: string };
  const challenge = await readStudioReviewChallenge(world.db, world.address, challengeId);
  expect(challenge?.challenge.stage).toBe("take");
  expect(challenge?.challenge.outcome).toBeUndefined();
  const recorded = await recordCall(world, world.member, "shot-review", challengeId, assertionFor(world.stack, world.memberAuth, webAuthnChallenge));
  expect(recorded.status, recorded.body).toBe(200);
  expect(JSON.parse(recorded.body).decisionIds.length).toBeGreaterThan(0);
}, 300_000);
