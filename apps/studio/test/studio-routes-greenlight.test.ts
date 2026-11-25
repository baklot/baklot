import { afterEach, describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath, type Json, type StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { readStudioPolicy } from "../../../packages/pipeline/src/hosted/studio/production.ts";
import { readStudioLiveHead, studioLiveHeadPath } from "../../../packages/pipeline/src/hosted/studio/live-feed.ts";
import { readStudioReviewRefusals, studioReviewRefusalHeadPath, studioReviewRefusalPath } from "../../../packages/pipeline/src/hosted/studio/review-refusals.ts";
import { studioPolicyPath, studioReviewChallengePath } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import type { StudioLocalStack } from "../server/local-stack.ts";
import { pathsWithPrefix } from "./browser-acts.ts";
import { acceptedProduction, assertionFor, greenlightOf, preparedOf, prepareWith, recordWith, SECOND_TEXT, STALE_VIEW_DIGEST } from "./greenlight-support.ts";
import { enrollPasskey, jsonOf, LISTED, OTHER_LISTED, requestChange, send, signIn, startChangeStack, textOf, type Session } from "./integration-change-support.ts";
import type { SoftwareAuthenticator } from "./software-authenticator.ts";

/**
 * The greenlight routes of M4 (Phase D) on the production table, over the local stack. Each refusal is checked for its
 * status and code, and for the production's records: a refused request writes nothing to the production.
 */

const started: StudioLocalStack[] = [];

afterEach(async () => {
  for (const stack of started.splice(0)) await stack.close();
});

async function start(db: MemoryStateDatabase, accounts: readonly string[]): Promise<StudioLocalStack> {
  const stack = await startChangeStack({ db, accounts });
  started.push(stack);
  return stack;
}

/** Every record under the production's path, with its value: the production's whole state, which a greenlight must not move. */
async function productionSnapshot(db: MemoryStateDatabase, accountId: string, productionId: string): Promise<string> {
  const paths = pathsWithPrefix(db, hostedProductionPath(accountId, productionId)).sort();
  const pairs = await Promise.all(paths.map(async (path) => [path, await db.get<Json>(path)] as const));
  return JSON.stringify(pairs);
}

/**
 * The same records as a map from path to value, so a test can name exactly which records a refused request changed. The live feed's own
 * record, which it writes after any committed write to the production, is not one of the engine's: nothing reads it but the pages.
 */
async function productionRecords(db: MemoryStateDatabase, accountId: string, productionId: string): Promise<ReadonlyMap<string, string>> {
  const feed = studioLiveHeadPath({ accountId, productionId });
  const paths = pathsWithPrefix(db, hostedProductionPath(accountId, productionId)).filter((path) => path !== feed).sort();
  return new Map(await Promise.all(paths.map(async (path) => [path, JSON.stringify(await db.get<Json>(path))] as const)));
}

/** The paths that were added, removed or changed between two reads of the production, in order. */
function changedPaths(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path)).sort();
}

interface Owner {
  readonly stack: StudioLocalStack;
  readonly db: MemoryStateDatabase;
  readonly session: Session;
  readonly auth: SoftwareAuthenticator;
  readonly productionId: string;
}

/** An owner with an accepted change whose plan the proof agent has assessed: the greenlight is ready. */
async function owner(token: string, accounts: readonly string[] = [LISTED]): Promise<Owner> {
  const db = new MemoryStateDatabase();
  const stack = await start(db, accounts);
  const session = await signIn(stack, LISTED);
  const auth = await enrollPasskey(stack, session);
  const productionId = await acceptedProduction(stack, session, auth, token);
  return { stack, db, session, auth, productionId };
}

describe("the greenlight routes need a session, the Origin and the CSRF token", () => {
  test("no session answers 401 on every greenlight route, and nothing is written", async () => {
    const { stack, db, session, productionId } = await owner("greenlight-401");
    const before = await productionSnapshot(db, session.accountId, productionId);
    const stage = `/api/studio/productions/${productionId}/stages/storyboard`;
    const base = `${stage}/calls`;

    const read = await send(stack, "GET", stage);
    expect(read.status).toBe(401);
    expect(jsonOf(read)).toEqual({ error: "unauthenticated" });
    const prepared = await send(stack, "POST", `${base}/prepare`, { json: { viewDigest: STALE_VIEW_DIGEST, call: "accept" } });
    expect(prepared.status).toBe(401);
    expect(jsonOf(prepared)).toEqual({ error: "unauthenticated" });
    const recorded = await send(stack, "POST", `${base}/record`, { json: { challengeId: "challenge-none", response: {} } });
    expect(recorded.status).toBe(401);
    expect(jsonOf(recorded)).toEqual({ error: "unauthenticated" });
    expect(await productionSnapshot(db, session.accountId, productionId)).toBe(before);
  });

  test("a wrong Origin or CSRF token is refused before anything is written", async () => {
    const { stack, db, session, productionId } = await owner("greenlight-origin");
    const before = await productionSnapshot(db, session.accountId, productionId);
    const base = `/api/studio/productions/${productionId}/stages/storyboard/calls`;

    const prepared = await send(stack, "POST", `${base}/prepare`, { ...session, origin: "https://evil.example", json: { viewDigest: STALE_VIEW_DIGEST } });
    expect(prepared.status).toBe(403);
    expect(jsonOf(prepared)).toEqual({ error: "origin_refused" });
    const preparedCsrf = await send(stack, "POST", `${base}/prepare`, { ...session, csrf: "not-the-token", json: { viewDigest: STALE_VIEW_DIGEST } });
    expect(preparedCsrf.status).toBe(403);
    expect(jsonOf(preparedCsrf)).toEqual({ error: "csrf_refused" });
    const recorded = await send(stack, "POST", `${base}/record`, { ...session, origin: "https://evil.example", json: { challengeId: "challenge-none", response: {} } });
    expect(recorded.status).toBe(403);
    expect(jsonOf(recorded)).toEqual({ error: "origin_refused" });
    const recordedCsrf = await send(stack, "POST", `${base}/record`, { ...session, csrf: "not-the-token", json: { challengeId: "challenge-none", response: {} } });
    expect(recordedCsrf.status).toBe(403);
    expect(jsonOf(recordedCsrf)).toEqual({ error: "csrf_refused" });

    expect(await productionSnapshot(db, session.accountId, productionId)).toBe(before);
  });

  test("a body that is not a greenlight request answers 400 and writes nothing", async () => {
    const { stack, db, session, productionId } = await owner("greenlight-body");
    const before = await productionSnapshot(db, session.accountId, productionId);
    const base = `/api/studio/productions/${productionId}/stages/storyboard/calls`;

    const missingDigest = await prepareWith(stack, session, productionId, "");
    expect(missingDigest.status).toBe(400);
    expect(jsonOf(missingDigest)).toEqual({ error: "invalid_body" });
    const badDecision = await send(stack, "POST", `${base}/prepare`, { ...session, json: { viewDigest: STALE_VIEW_DIGEST, call: "maybe" } });
    expect(badDecision.status).toBe(400);
    const notAnObject = await send(stack, "POST", `${base}/record`, { ...session, json: ["challenge-none"] });
    expect(notAnObject.status).toBe(400);
    expect(jsonOf(notAnObject)).toEqual({ error: "invalid_body" });

    expect(await productionSnapshot(db, session.accountId, productionId)).toBe(before);
  });
});

describe("another account's production answers 404", () => {
  test("the greenlight, its prepare and its record answer not_found to a stranger, and the owner's production is unchanged", async () => {
    const { stack, db, session, productionId } = await owner("greenlight-isolated", [LISTED, OTHER_LISTED]);
    const stranger = await signIn(stack, OTHER_LISTED);
    const before = await productionSnapshot(db, session.accountId, productionId);

    const read = await send(stack, "GET", `/api/studio/productions/${productionId}/stages/storyboard`, { cookie: stranger.cookie });
    expect(read.status).toBe(404);
    expect(jsonOf(read)).toEqual({ error: "not_found" });
    const prepared = await prepareWith(stack, stranger, productionId, STALE_VIEW_DIGEST);
    expect(prepared.status).toBe(404);
    expect(jsonOf(prepared)).toEqual({ error: "not_found" });
    const recorded = await recordWith(stack, stranger, productionId, "challenge-none", {});
    expect(recorded.status).toBe(404);
    expect(jsonOf(recorded)).toEqual({ error: "not_found" });

    // The owner still reads the same screen, and the stranger's refusals wrote nothing.
    expect((await greenlightOf(stack, session, productionId)).call).toMatchObject({ kind: "decide" });
    expect(await productionSnapshot(db, session.accountId, productionId)).toBe(before);
  });

  test("a production id that is not an id answers 404 on each route", async () => {
    const { stack, session } = await owner("greenlight-bad-id");
    for (const id of ["studio-missing", "bad.id"]) {
      const read = await send(stack, "GET", `/api/studio/productions/${id}/stages/storyboard`, { cookie: session.cookie });
      expect(read.status).toBe(404);
      const prepared = await prepareWith(stack, session, id, STALE_VIEW_DIGEST);
      expect(prepared.status).toBe(404);
    }
  });
});

describe("a refused greenlight writes nothing to the production", () => {
  test("a stale viewing digest answers view_changed; a correct one prepares, and that write is visible to the snapshot", async () => {
    const { stack, db, session, productionId } = await owner("greenlight-view");
    const before = await productionSnapshot(db, session.accountId, productionId);

    const stale = await prepareWith(stack, session, productionId, STALE_VIEW_DIGEST);
    expect(stale.status).toBe(409);
    expect(jsonOf(stale)).toEqual({ error: "view_changed" });
    expect(await productionSnapshot(db, session.accountId, productionId)).toBe(before);

    // The snapshot would see a prepare: a correct viewing digest writes the version and the challenge.
    const shown = await greenlightOf(stack, session, productionId);
    expect(shown.call).toMatchObject({ kind: "decide", accept: { enabled: true, passkey: true, hasPasskey: true } });
    preparedOf(await prepareWith(stack, session, productionId, shown.viewDigest));
    expect(await productionSnapshot(db, session.accountId, productionId)).not.toBe(before);
  });

  test("a prepare writes a passkey challenge that tells the live feed nothing: a person's private preparation is no change anyone should see", async () => {
    const { stack, db, session, productionId } = await owner("greenlight-private");
    const address = { accountId: session.accountId, productionId };
    const shown = await greenlightOf(stack, session, productionId);
    // The first prepare opens the review version, which is a change everyone with the production may see, and writes a challenge.
    const first = preparedOf(await prepareWith(stack, session, productionId, shown.viewDigest));
    const settled = async () => {
      await Bun.sleep(100);
      return readStudioLiveHead(db, address);
    };
    const before = await settled();
    expect(before.events.length).toBeGreaterThan(0);
    // The second writes only another challenge, bound to the same person: the production's own records change, and the feed is told nothing.
    const second = preparedOf(await prepareWith(stack, session, productionId, shown.viewDigest));
    expect(second.challengeId).not.toBe(first.challengeId);
    expect(await db.get(studioReviewChallengePath(address.accountId, address.productionId, second.challengeId))).not.toBeNull();
    expect(await settled()).toEqual(before);
  });

  test("an owner whose grant is revoked answers not_eligible on prepare, and nothing is written", async () => {
    const { stack, db, session, productionId } = await owner("greenlight-eligible");
    const shown = await greenlightOf(stack, session, productionId);
    expect(shown.call).toMatchObject({ kind: "decide", accept: { enabled: true } });
    const address = { accountId: session.accountId, productionId };
    const policy = await readStudioPolicy(db, address);
    const revokedAt = new Date(Date.now()).toISOString();
    const revoked = { ...policy, memberships: policy.memberships.map((membership) => (membership.role === "owner" ? { ...membership, revokedAt } : membership)) };
    await db.transaction(async (tx) => {
      tx.set(studioPolicyPath(session.accountId, productionId, policy.version), revoked as unknown as Json);
    });
    const current = await greenlightOf(stack, session, productionId);
    const before = await productionSnapshot(db, session.accountId, productionId);

    const refused = await prepareWith(stack, session, productionId, current.viewDigest);
    expect(refused.status).toBe(403);
    expect(jsonOf(refused)).toEqual({ error: "not_eligible" });
    expect(await productionSnapshot(db, session.accountId, productionId)).toBe(before);
  });

  test("a record after the script moved answers binding_moved, decides nothing and adds only the owner's refusal history to the production", async () => {
    const { stack, db, session, auth, productionId } = await owner("greenlight-moved");
    const shown = await greenlightOf(stack, session, productionId);
    const prepared = preparedOf(await prepareWith(stack, session, productionId, shown.viewDigest));

    // A second change accepted after the prepare moves the plan, so the live greenlight binding no longer matches.
    const second = await requestChange(stack, session, productionId, "script", 2, SECOND_TEXT);
    expect(second.status).toBe(200);
    const accepted = await send(stack, "POST", `/api/studio/productions/${productionId}/proposals/${textOf(second, "proposalId")}/accept`, { ...session, json: {} });
    expect(accepted.status).toBe(200);
    const before = await productionRecords(db, session.accountId, productionId);

    // The assertion is valid. The verifier advances the passkey's counter before the decision refuses; that record lives
    // under the passkey path, outside the production, so only the production's own records are compared.
    const assertion = assertionFor(stack, auth, prepared.webAuthnChallenge);
    const recorded = await recordWith(stack, session, productionId, prepared.challengeId, assertion);
    expect(recorded.status).toBe(409);
    expect(jsonOf(recorded)).toEqual({ error: "binding_moved" });

    // What the refusal protects: no decision, no consumed challenge, and no gate, artifact, review version or greenlight moved.
    // The one thing the production gains is the owner-only history of the refused call (08 section 8 row 1): its record and the
    // head that lists it.
    const address = { accountId: session.accountId, productionId };
    const kept = (await readStudioReviewRefusals(db, address)).refusals;
    expect(kept.map(({ code, authority, challengeId }) => [code, authority, challengeId])).toEqual([["binding_moved", "none", prepared.challengeId]]);
    expect(changedPaths(before, await productionRecords(db, session.accountId, productionId)))
      .toEqual([studioReviewRefusalPath(address, kept[0]!.id), studioReviewRefusalHeadPath(address)].sort());
    expect((await greenlightOf(stack, session, productionId)).call.kind).not.toBe("made");
  });

  test("a record of a challenge that does not exist answers not_found and writes nothing", async () => {
    const { stack, db, session, auth, productionId } = await owner("greenlight-no-challenge");
    const before = await productionSnapshot(db, session.accountId, productionId);
    const assertion = assertionFor(stack, auth, "not-a-challenge");
    const recorded = await recordWith(stack, session, productionId, "challenge-missing", assertion);
    expect(recorded.status).toBe(404);
    expect(jsonOf(recorded)).toEqual({ error: "not_found" });
    expect(await productionSnapshot(db, session.accountId, productionId)).toBe(before);
  });

  test("the greenlight screen reads ready for the owner with the account's own names in it and no secret", async () => {
    const { stack, session, productionId } = await owner("greenlight-screen");
    const reply = await send(stack, "GET", `/api/studio/productions/${productionId}/stages/storyboard`, { cookie: session.cookie });
    expect(reply.status).toBe(200);
    expect(reply.body).not.toContain("@");
    expect(reply.body).not.toContain(session.csrf);
    const textOfTitle = textOf(reply, "productionTitle");
    expect(textOfTitle.length).toBeGreaterThan(0);
  });
});
