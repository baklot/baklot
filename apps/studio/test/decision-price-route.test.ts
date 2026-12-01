import { describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import type { StudioPolicySnapshot } from "../../../packages/core/src/studio/policy.ts";
import { hostedProductionPath, type Production } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioAccessOf, studioInvitationPath, studioMemberIndexPath } from "../../../packages/pipeline/src/hosted/studio/access.ts";
import { studioPolicyPath } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { readStudioDecisionPrice } from "../../../packages/pipeline/src/hosted/studio/decision-price.ts";
import { planStudioInvitation, studioInvitationIndexPath, studioInviteeIndexPath } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { ACCOUNT, ADDRESS, APPROVER, clock } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { DEPS, acceptStage, makeAll, ownedWorld } from "../../../packages/pipeline/test/studio/fixtures/l-prod-world.ts";
import { createStudioRequestListener } from "../server/app.ts";
import { attachLocalReleaseScope, createLocalReleaseScope } from "../server/local-release.ts";
import { signIn } from "./agent-support.ts";
import { closeServer, listenLoopback, loopbackRequest, testDeps } from "./support.ts";

describe("owner decision price route", () => {
  test("the real server requires an owner session, fences the shown page and price, and records a finite confirmation", async () => {
    const world = await ownedWorld();
    await acceptStage(world.db, "references");
    await acceptStage(world.db, "shot-plan");
    expect((await makeAll(world, DEPS)).filter((item) => item.artifact === "shot-still")).toHaveLength(4);
    const deps = testDeps({ db: world.db, clock: { now: clock } });
    const releaseScope = createLocalReleaseScope(world.db, world.release);
    attachLocalReleaseScope(deps, releaseScope);
    const owner = await signIn(deps, ACCOUNT);
    const other = await signIn(deps, "decision-price-other");
    // The invited member is not on the owner list: the invitation below is what admits them.
    const member = await signIn(deps, APPROVER.accountId, { listed: false });
    const email = `${APPROVER.accountId}@example.test`;
    const production = await world.db.get<Production>(hostedProductionPath(ACCOUNT, ADDRESS.productionId));
    const version = (production?.state as Record<string, unknown> | undefined)?.["policyVersion"];
    if (typeof version !== "number") throw new Error("policy version missing");
    const policyPath = studioPolicyPath(ACCOUNT, ADDRESS.productionId, version);
    const stored = await world.db.get<StudioPolicySnapshot>(policyPath);
    if (stored === null) throw new Error("policy missing");
    const policy = { ...stored, memberships: stored.memberships.filter((grant) => grant.principal.kind !== "person" || grant.principal.accountId !== APPROVER.accountId) };
    const id = "inv_price_route";
    const at = new Date(clock()).toISOString();
    const plan = planStudioInvitation({ address: ADDRESS, owner: { kind: "person", accountId: ACCOUNT }, ownerEmail: "owner@example.test", email, role: "approver", accountId: APPROVER.accountId, invitationId: id, policy, invitations: [], createdAt: at });
    await world.db.transaction(async (tx) => {
      tx.set(policyPath, { ...policy, memberships: plan.memberships });
      tx.set(studioInvitationPath(ADDRESS, id), plan.invitation);
      tx.set(studioInvitationIndexPath(ADDRESS), { ids: [id] });
      tx.set(studioInviteeIndexPath(email), { format: "studio-invitee-v1", entries: [{ ownerAccountId: ACCOUNT, productionId: ADDRESS.productionId, invitationId: id }] });
      tx.set(studioMemberIndexPath(APPROVER.accountId), { format: "studio-member-v1", productions: [{ ownerAccountId: ACCOUNT, productionId: ADDRESS.productionId, invitationId: id, role: "approver" }] });
    });
    expect((await studioAccessOf(world.db, { accountId: APPROVER.accountId, email }, ADDRESS.productionId)).viewer).toEqual({ kind: "member", role: "approver" });
    const server = createServer(createStudioRequestListener(deps));
    const port = await listenLoopback(server);
    const stage = `/api/studio/productions/${ADDRESS.productionId}/stages/sources`;
    const post = (body: unknown, session?: typeof owner, authorization?: string) => loopbackRequest(port, {
      method: "POST", path: `${stage}/price`, body: Buffer.from(JSON.stringify(body)),
      headers: { origin: deps.config.publicOrigin, "content-type": "application/json", ...(session === undefined ? {} : { cookie: session.cookie, "x-csrf-token": session.csrf }), ...(authorization === undefined ? {} : { authorization }) },
    });
    try {
      const loaded = await loopbackRequest(port, { method: "GET", path: stage, headers: { cookie: owner.cookie } });
      expect(loaded.status).toBe(200);
      const view = JSON.parse(loaded.body) as { viewDigest: string; call: { startsDigest?: string } };
      if (view.call.startsDigest === undefined) throw new Error("owner page has no priced decision");
      const body = { viewDigest: view.viewDigest, startsDigest: view.call.startsDigest, call: "accept" };
      expect(await post(body)).toMatchObject({ status: 401 });
      expect(await post(body, owner, "Bearer fake")).toMatchObject({ status: 401 });
      expect(await post(body, other)).toMatchObject({ status: 404 });
      const memberRefusal = await post(body, member);
      expect([memberRefusal.status, JSON.parse(memberRefusal.body)]).toEqual([403, { error: "not_an_owner" }]);
      const staleView = await post({ ...body, viewDigest: "sha256:stale" }, owner);
      expect([staleView.status, JSON.parse(staleView.body)]).toEqual([409, { error: "view_changed" }]);
      const stalePrice = await post({ ...body, startsDigest: "sha256:stale" }, owner);
      expect([stalePrice.status, JSON.parse(stalePrice.body)]).toEqual([409, { error: "price_changed" }]);
      const noPrice = await post({ ...body, call: "choose", choice: "not-offered" }, owner);
      expect([noPrice.status, JSON.parse(noPrice.body)]).toEqual([409, { error: "not_a_decision" }]);
      expect(await readStudioDecisionPrice(world.db, ADDRESS, "sources", "accept")).toBeNull();
      const confirmed = await post(body, owner);
      expect(confirmed.status).toBe(200);
      const amount = JSON.parse(confirmed.body) as { ceilingMicros: number };
      expect(Number.isSafeInteger(amount.ceilingMicros)).toBe(true);
      expect(await readStudioDecisionPrice(world.db, ADDRESS, "sources", "accept")).toMatchObject({ ceilingMicros: amount.ceilingMicros, person: { kind: "person", accountId: ACCOUNT } });
    } finally {
      releaseScope.close();
      await closeServer(server);
    }
  });
});
