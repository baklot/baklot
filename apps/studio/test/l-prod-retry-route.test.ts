import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Server } from "node:http";
import { outstandingStudioActions } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { openStudioIntentReview } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { readStudioActJournal } from "../../../packages/pipeline/src/hosted/studio/act-journal-store.ts";
import { studioActPaths } from "../../../packages/pipeline/src/hosted/studio/production-authority.ts";
import type { StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { ACCOUNT, ADDRESS, OPTIONS, opening } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { DEPS, acceptStage, driveStudioProduction, leaveHeldCheck, ownedWorld, payloadOf, releaseHold, runAction, served, setOperationCaps, stillsHeldWorld } from "../../../packages/pipeline/test/studio/fixtures/l-prod-world.ts";
import { createStudioServer } from "../server/app.ts";
import { accountPath, identityPath, normalizeEmail, readIdentity, type StudioIdentityRecord } from "../server/identity.ts";
import { stageRoutes } from "../server/routes/stages.ts";
import { csrfTokenFor, openSession, sessionCookieName } from "../server/session.ts";
import { closeServer, listenLoopback, loopbackRequest, testDeps, type LoopbackResponse } from "./support.ts";

/*
 * A person's Try again on a held step, through the stage route (L-PROD 7.3). The production is F3 with the picture cap taken away, so the
 * first still of three shots was held with no still and no try charged; the cap is back, which starts nothing by itself. The route is
 * the production's own (`stageRoutes`) over the world's runtime, whose driver is the production port with its checks stood in.
 */

const STRANGER = "acct_STRANGERABCDEFGHIJKLMNOPQ";

describe("Try again through the stage route", () => {
  let server: Server;
  let port = 0;
  let held: Awaited<ReturnType<typeof stillsHeldWorld>>;
  const deps = testDeps();
  const owner = { token: "", csrf: "" };
  const stranger = { token: "", csrf: "" };

  beforeAll(async () => {
    held = await stillsHeldWorld();
    const { world } = held;
    const live = testDeps({ db: world.db });
    Object.assign(deps, live);
    const now = Date.now();
    const ownerAccount = await world.db.get<{ readonly email: string }>(accountPath(ACCOUNT));
    if (ownerAccount === null) throw new Error("the world has no owner account");
    const ownerIdentity = await readIdentity(world.db, ownerAccount.email);
    await world.db.transaction(async (tx) => {
      tx.create(accountPath(STRANGER), { format: "studio-account-v1", email: "stranger@example.test", createdAt: now });
      // The address must map back to the account (the one admission rule).
      tx.create<StudioIdentityRecord>(identityPath("stranger@example.test"), { format: "studio-identity-v1", accountId: STRANGER, email: "stranger@example.test", createdAt: now });
      if (ownerIdentity === null) tx.create<StudioIdentityRecord>(identityPath(ownerAccount.email), { format: "studio-identity-v1", accountId: ACCOUNT, email: normalizeEmail(ownerAccount.email), createdAt: now });
      owner.token = openSession(tx, { accountId: ACCOUNT, email: "owner@example.test", origin: "email_code", now, fresh: true });
      stranger.token = openSession(tx, { accountId: STRANGER, email: "stranger@example.test", origin: "email_code", now, fresh: true });
    });
    // A person's session is honoured only while its address is admitted: both people are on the owner list of this world's config.
    const owners: string[] = live.config.accounts as string[];
    owners.push(ownerAccount.email, "stranger@example.test");
    owner.csrf = csrfTokenFor(owner.token);
    stranger.csrf = csrfTokenFor(stranger.token);
    server = createStudioServer(live, [stageRoutes(served(world))]);
    port = await listenLoopback(server);
  });

  afterAll(async () => {
    if (server !== undefined) await closeServer(server);
  });

  function call(method: string, path: string, input: { readonly who?: { readonly token: string; readonly csrf: string }; readonly csrf?: string; readonly origin?: string; readonly json?: unknown } = {}): Promise<LoopbackResponse> {
    const headers: Record<string, string> = { origin: input.origin ?? deps.config.publicOrigin };
    if (input.who !== undefined) headers["cookie"] = `${sessionCookieName(deps.config)}=${input.who.token}`;
    const csrf = input.csrf ?? input.who?.csrf;
    if (csrf !== undefined) headers["x-csrf-token"] = csrf;
    const body = input.json === undefined ? undefined : Buffer.from(JSON.stringify(input.json), "utf8");
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(body.length);
    }
    return loopbackRequest(port, { method, path, headers, body });
  }


  /** The retry acts the journal holds. The world's own earlier decisions stay in it, delivered, so the journal is never empty here. */
  const retriesKept = async () => Object.values((await readStudioActJournal(held.world.db, ADDRESS))?.entries ?? {}).filter((entry) => entry.act.kind === "retry");
  const retryPath = (stage: string) => `/api/studio/productions/${ADDRESS.productionId}/stages/${stage}/retry`;

  /** The Try again the Sources page offers on each shot's card, read through the stage route. */
  async function offered(): Promise<ReadonlyMap<string, { readonly stageId: string; readonly retryId: string; readonly price: { readonly kind: string; readonly line: string; readonly digest?: string } } | null | undefined>> {
    const reply = await call("GET", `/api/studio/productions/${ADDRESS.productionId}/stages/sources?tz=UTC`, { who: owner });
    expect(reply.status).toBe(200);
    const view = JSON.parse(reply.body) as StudioStageView;
    const block = view.made.kind === "table" ? view.made.blocks.find((item) => item.type === "stills") : undefined;
    if (block === undefined || block.type !== "stills") throw new Error("Sources shows no stills");
    return new Map(block.cards.map((card) => [card.shotId, card.retry] as const));
  }

  const refused = (reply: LoopbackResponse, status: number, code: string) => {
    expect({ status: reply.status, body: JSON.parse(reply.body) as unknown }).toEqual({ status, body: { error: code } });
  };

  test("the page offers a Try again on each held still and on no other, and only the owner's signed-in press is heard", async () => {
    const cards = await offered();
    expect(cards.get("SH01")).toBeNull();
    // Read apart from any match: an asymmetric matcher inside a match overwrites the value it matched in the received object.
    for (const shotId of ["SH02", "SH03", "SH04"]) {
      expect(cards.get(shotId)?.stageId).toBe("sources");
      expect(cards.get(shotId)?.retryId).toMatch(/^retry_[0-9a-f]{32}$/);
    }
    const retryId = cards.get("SH03")!.retryId;
    const json = { shotId: "SH03", retryId };
    refused(await call("POST", retryPath("sources"), { json }), 401, "unauthenticated");
    refused(await call("POST", retryPath("sources"), { who: owner, csrf: "wrong", json }), 403, "csrf_refused");
    refused(await call("POST", retryPath("sources"), { who: owner, origin: "https://elsewhere.example", json }), 403, "origin_refused");
    // Another account's person has no such production.
    refused(await call("POST", retryPath("sources"), { who: stranger, json }), 404, "not_found");
    // Bodies that name something other than a shot and a retry, and a stage that makes no still or take.
    for (const bad of [{ shotId: "SH03" }, { retryId }, { ...json, extra: true }, { shotId: "../SH03", retryId }, { shotId: "SH03", retryId: "retry_x" }, [json]]) {
      refused(await call("POST", retryPath("sources"), { who: owner, json: bad }), 400, "invalid_body");
    }
    refused(await call("POST", retryPath("storyboard"), { who: owner, json }), 400, "invalid_body");
    // Another shot's hold, a step that is not held, and the other stage's step.
    refused(await call("POST", retryPath("sources"), { who: owner, json: { shotId: "SH02", retryId } }), 409, "view_changed");
    refused(await call("POST", retryPath("sources"), { who: owner, json: { shotId: "SH01", retryId } }), 409, "not_open");
    refused(await call("POST", retryPath("takes"), { who: owner, json }), 409, "not_open");
    // Nothing was recorded or started by any of these.
    expect(await held.world.db.get(studioActPaths.retry(ADDRESS, retryId))).toBeNull();
    expect(await retriesKept()).toEqual([]);
    expect(await outstandingStudioActions(held.world.db, ADDRESS)).toEqual([]);
  });

  test("the owner's press records the retry, starts that shot's still and no other, and a second press finds the step made", async () => {
    const cards = await offered();
    const retryId = cards.get("SH03")!.retryId;
    const price = cards.get("SH03")!.price;
    // The card prints the most the retry can cost, and the press must name the digest of that price (spec C5): without it, or with another, nothing starts.
    expect(price.kind).toBe("priced");
    expect(price.line).toMatch(/^Try again starts the still: at most \$\d/);
    refused(await call("POST", retryPath("sources"), { who: owner, json: { shotId: "SH03", retryId } }), 409, "price_changed");
    refused(await call("POST", retryPath("sources"), { who: owner, json: { shotId: "SH03", retryId, priceDigest: "sha256:stale" } }), 409, "price_changed");
    expect(await held.world.db.get(studioActPaths.retry(ADDRESS, retryId))).toBeNull();
    expect(await outstandingStudioActions(held.world.db, ADDRESS)).toEqual([]);
    const reply = await call("POST", retryPath("sources"), { who: owner, json: { shotId: "SH03", retryId, priceDigest: price.digest } });
    expect({ status: reply.status, body: JSON.parse(reply.body) as unknown }).toEqual({ status: 200, body: { retryId } });
    expect(await held.world.db.get(studioActPaths.retry(ADDRESS, retryId))).toMatchObject({ format: "studio-retry-v1", id: retryId, stageId: "sources", shotId: "SH03", kind: "still", actor: { kind: "person", accountId: ACCOUNT } });
    const open = await outstandingStudioActions(held.world.db, ADDRESS);
    expect(open).toHaveLength(1);
    expect(await payloadOf(held.world.db, open[0]!.id)).toMatchObject({ shotId: "SH03", artifact: "shot-still", authority: { kind: "retry", stageId: "sources", retryId } });
    expect(await retriesKept()).toEqual([]);
    expect((await runAction(held.world.db, held.world.runtime, open[0]!.id)).outcome.outcome).toBe("result");
    // SH03's still is made; the others are as they were, each with its own Try again.
    const after = await offered();
    expect(after.get("SH03")).toBeNull();
    expect(after.get("SH02")).not.toBeNull();
    expect(after.get("SH04")).not.toBeNull();
    refused(await call("POST", retryPath("sources"), { who: owner, json: { shotId: "SH03", retryId } }), 409, "not_open");
  });

  test("a press while work a Resume left held blocks the production is answered 409 not_ready with the line that says what to do, and records nothing", async () => {
    const card = (await offered()).get("SH04")!;
    const retryId = card.retryId;
    const left = await leaveHeldCheck(held.world);
    await releaseHold(held.world);
    const reply = await call("POST", retryPath("sources"), { who: owner, json: { shotId: "SH04", retryId, priceDigest: card.price.digest } });
    const body = JSON.parse(reply.body) as { readonly error?: unknown; readonly line?: unknown };
    expect({ status: reply.status, error: body.error }).toEqual({ status: 409, error: "not_ready" });
    expect(typeof body.line === "string" ? body.line : "").toContain("Resume");
    expect(await held.world.db.get(studioActPaths.retry(ADDRESS, retryId))).toBeNull();
    expect(await retriesKept()).toEqual([]);
    expect((await outstandingStudioActions(held.world.db, ADDRESS)).map((action) => action.id)).toEqual([left.id]);
  });
});

test("the local transform's Sources card posts Try again without a price digest", async () => {
  const world = await ownedWorld();
  await acceptStage(world.db, "references");
  await acceptStage(world.db, "shot-plan");
  await setOperationCaps(world.db, {}, 2);
  const first = await driveStudioProduction(world, DEPS);
  expect(await payloadOf(world.db, first.enqueued[0]!)).toMatchObject({ shotId: "SH01", mode: "transform" });
  expect((await runAction(world.db, { ...world.runtime, renderer: undefined }, first.enqueued[0]!)).outcome).toMatchObject({ outcome: "held", reason: "renderer_unavailable" });
  const deps = testDeps({ db: world.db });
  const now = Date.now();
  let token = "";
  const ownerAccount = await world.db.get<{ readonly email: string }>(accountPath(ACCOUNT));
  if (ownerAccount === null) throw new Error("the world has no owner account");
  const ownerIdentity = await readIdentity(world.db, ownerAccount.email);
  await world.db.transaction(async (tx) => {
    // The address must map back to the account, and a person's session is honoured only while the address is admitted (the one admission rule).
    if (ownerIdentity === null) tx.create<StudioIdentityRecord>(identityPath(ownerAccount.email), { format: "studio-identity-v1", accountId: ACCOUNT, email: normalizeEmail(ownerAccount.email), createdAt: now });
    token = openSession(tx, { accountId: ACCOUNT, email: "owner@example.test", origin: "email_code", now, fresh: true });
  });
  (deps.config.accounts as string[]).push(ownerAccount.email);
  const server = createStudioServer(deps, [stageRoutes(served(world))]);
  const port = await listenLoopback(server);
  try {
    const headers = { origin: deps.config.publicOrigin, cookie: `${sessionCookieName(deps.config)}=${token}`, "x-csrf-token": csrfTokenFor(token) };
    const page = await loopbackRequest(port, { method: "GET", path: `/api/studio/productions/${ADDRESS.productionId}/stages/sources?tz=UTC`, headers });
    expect(page.status).toBe(200);
    const view = JSON.parse(page.body) as StudioStageView;
    const block = view.made.kind === "table" ? view.made.blocks.find((item) => item.type === "stills") : undefined;
    if (block?.type !== "stills") throw new Error("Sources shows no still cards");
    const retry = block.cards.find((card) => card.shotId === "SH01")?.retry;
    expect(retry?.price.kind).toBe("free");
    if (retry === undefined || retry === null) throw new Error("no local retry");
    const body = Buffer.from(JSON.stringify({ shotId: "SH01", retryId: retry.retryId }));
    const response = await loopbackRequest(port, { method: "POST", path: `/api/studio/productions/${ADDRESS.productionId}/stages/sources/retry`, headers: { ...headers, "content-type": "application/json", "content-length": String(body.length) }, body });
    expect({ status: response.status, body: JSON.parse(response.body) }).toEqual({ status: 200, body: { retryId: retry.retryId } });
    const [action] = await outstandingStudioActions(world.db, ADDRESS);
    expect(await payloadOf(world.db, action!.id)).toMatchObject({ shotId: "SH01", mode: "transform", operationClass: null });
    expect((await runAction(world.db, world.runtime, action!.id)).outcome).toMatchObject({ outcome: "result", operationId: null });
  } finally {
    await closeServer(server);
  }
});

test("a changed board removes the retry and refuses its old price through the stage route", async () => {
  const { world } = await stillsHeldWorld();
  const deps = testDeps({ db: world.db });
  const now = Date.now();
  let token = "";
  const account = await world.db.get<{ readonly email: string }>(accountPath(ACCOUNT));
  if (account === null) throw new Error("the world has no owner account");
  const identity = await readIdentity(world.db, account.email);
  await world.db.transaction(async (tx) => {
    if (identity === null) tx.create<StudioIdentityRecord>(identityPath(account.email), { format: "studio-identity-v1", accountId: ACCOUNT, email: normalizeEmail(account.email), createdAt: now });
    token = openSession(tx, { accountId: ACCOUNT, email: account.email, origin: "email_code", now, fresh: true });
  });
  (deps.config.accounts as string[]).push(account.email);
  const server = createStudioServer(deps, [stageRoutes(served(world))]);
  const port = await listenLoopback(server);
  try {
    const headers = { origin: deps.config.publicOrigin, cookie: `${sessionCookieName(deps.config)}=${token}`, "x-csrf-token": csrfTokenFor(token) };
    const path = `/api/studio/productions/${ADDRESS.productionId}/stages/sources`;
    const card = async () => {
      const response = await loopbackRequest(port, { method: "GET", path: `${path}?tz=UTC`, headers });
      expect(response.status).toBe(200);
      const view = JSON.parse(response.body) as StudioStageView;
      const block = view.made.kind === "table" ? view.made.blocks.find((item) => item.type === "stills") : undefined;
      if (block?.type !== "stills") throw new Error("Sources shows no still cards");
      return block.cards.find((item) => item.shotId === "SH03");
    };
    const retry = (await card())?.retry;
    if (retry?.price.kind !== "priced") throw new Error("the fixture has no priced retry");
    await openStudioIntentReview(world.db, ADDRESS, "board", opening(world.release, world.owner), OPTIONS);
    expect((await card())?.retry).toBeNull();
    const body = Buffer.from(JSON.stringify({ shotId: "SH03", retryId: retry.retryId, priceDigest: retry.price.digest }));
    const response = await loopbackRequest(port, { method: "POST", path: `${path}/retry`, headers: { ...headers, "content-type": "application/json", "content-length": String(body.length) }, body });
    expect({ status: response.status, body: JSON.parse(response.body) }).toEqual({ status: 409, body: { error: "not_ready", line: "Approve the current sketch on Storyboard before retrying." } });
    expect(await world.db.get(studioActPaths.retry(ADDRESS, retry.retryId))).toBeNull();
    expect(await outstandingStudioActions(world.db, ADDRESS)).toEqual([]);
  } finally {
    await closeServer(server);
  }
});
