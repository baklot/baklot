import { afterAll, expect, test } from "bun:test";
import { studioReviewConsumedPath } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { readStudioReviewChallenge } from "../../../packages/pipeline/src/hosted/studio/review.ts";
import { CLOCK_MS } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { assertionFor, type PreparedShown } from "./greenlight-support.ts";
import { send } from "./integration-change-support.ts";
import { changedBetween, closeMemberWorlds, counterOf, errorOf, prepareCall, recordCall, stagePath, storeOf, viewOf, type MemberWorld } from "./member-support.ts";
import { takeReviewWorld } from "./take-review-world.ts";

afterAll(closeMemberWorlds);

async function prepareTake(world: MemberWorld) {
  const view = await viewOf(world, world.member, "shot-review");
  expect(view.call.kind).toBe("decide");
  const reply = await prepareCall(world, world.member, "shot-review", { viewDigest: view.viewDigest, call: "accept" });
  expect(reply.status, reply.body).toBe(200);
  const { challengeId, webAuthnChallenge } = JSON.parse(reply.body) as PreparedShown;
  const stored = await readStudioReviewChallenge(world.db, world.address, challengeId);
  if (stored?.challenge.stage !== "take") throw new Error("Shot review did not prepare a take decision");
  const response = assertionFor(world.stack, world.memberAuth, webAuthnChallenge);
  const consumed = studioReviewConsumedPath(world.address.accountId, world.address.productionId, challengeId);
  expect(await world.db.get(consumed)).toBeNull();
  return { challengeId, response, consumed, expires: Date.parse(stored.expiresAt) };
}

test("the invited approver's take decision works on Shot review once, and nowhere else", async () => {
  const world = await takeReviewWorld();
  const { db, member, memberAuth } = world;
  const { challengeId, response, consumed } = await prepareTake(world);
  const before = storeOf(db);
  const counter = await counterOf(world, member, memberAuth);
  const wrongStage = await recordCall(world, member, "cut-review", challengeId, response);
  expect(wrongStage.status, wrongStage.body).toBe(409);
  expect(errorOf(wrongStage)).toBe("not_ready");
  const otherPath = stagePath(world, "shot-review", "/calls/record").replace(`/${world.address.productionId}/`, "/unrelated-production/");
  const wrongProduction = await send(world.stack, "POST", otherPath, { ...member, json: { challengeId, response } });
  expect(wrongProduction.status, wrongProduction.body).toBe(404);
  expect(errorOf(wrongProduction)).toBe("not_found");
  expect(await counterOf(world, member, memberAuth)).toBe(counter);
  expect(changedBetween(before, storeOf(db))).toEqual([]);

  const record = () => recordCall(world, member, "shot-review", challengeId, response);
  const accepted = await record();
  expect(accepted.status, accepted.body).toBe(200);
  expect(JSON.parse(accepted.body).decisionIds.length).toBeGreaterThan(0);
  expect(await db.get(consumed)).not.toBeNull();
  const after = storeOf(db);
  const usedCounter = await counterOf(world, member, memberAuth);
  expect(usedCounter).toBeGreaterThan(counter);
  const replay = await record();
  expect(replay.status, replay.body).toBe(409);
  expect(errorOf(replay)).toBe("challenge_consumed");
  expect(await counterOf(world, member, memberAuth)).toBe(usedCounter);
  expect(changedBetween(after, storeOf(db))).toEqual([]);
}, 75000);

test("an expired take decision does not consume the challenge or the approver's passkey counter", async () => {
  let now = CLOCK_MS;
  const world = await takeReviewWorld({ now: () => now });
  const { db, member, memberAuth } = world;
  const { challengeId, response, consumed, expires } = await prepareTake(world);
  expect(expires).toBeGreaterThan(now);
  now = expires;
  const before = storeOf(db);
  const counter = await counterOf(world, member, memberAuth);
  const refused = await recordCall(world, member, "shot-review", challengeId, response);
  expect(refused.status, refused.body).toBe(410);
  expect(errorOf(refused)).toBe("challenge_expired");
  expect(await db.get(consumed)).toBeNull();
  expect(await counterOf(world, member, memberAuth)).toBe(counter);
  expect(changedBetween(before, storeOf(db))).toEqual([]);
}, 75000);
