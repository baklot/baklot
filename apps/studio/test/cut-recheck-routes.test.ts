import { expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { ensureStudioTitle } from "../../../packages/pipeline/src/hosted/studio/commission.ts";
import type { StudioCutRecheckOffer } from "../../../packages/pipeline/src/hosted/studio/editorial/cut-recheck.ts";
import { seedRecheckableCut } from "../../../packages/pipeline/test/studio/fixtures/cut-recheck.ts";
import { clock } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { editorialRoutes } from "../server/routes/editorial.ts";
import { stageRoutes } from "../server/routes/stages.ts";
import { admitMember, signIn, withServer, type SignedIn } from "./agent-support.ts";
import { loopbackRequest, testDeps } from "./support.ts";

async function request(port: number, method: "GET" | "POST", path: string, session: SignedIn, body?: unknown) {
  const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  const result = await loopbackRequest(port, {
    method, path, headers: {
      cookie: session.cookie, "x-csrf-token": session.csrf,
      ...(method === "POST" ? { origin: "http://localhost:4317" } : {}),
      ...(bytes ? { "content-type": "application/json", "content-length": String(bytes.length) } : {})
    }, body: bytes
  });
  return { status: result.status, body: JSON.parse(result.body) as Record<string, unknown> };
}

test("the owner can request one focused recheck and other callers cannot", async () => {
  const db = new MemoryStateDatabase();
  const deps = testDeps({ db, clock: { now: clock } });
  const owner = await signIn(deps, "cut-owner");
  const foreign = await signIn(deps, "cut-foreign");
  const member = await signIn(deps, "cut-member", { listed: false });
  const seed = await seedRecheckableCut(db, { ownerAccountId: "cut-owner", hold: "resumed", prior: true });
  await ensureStudioTitle(db, seed.address, "Cut recheck");
  await admitMember(db, seed.address, { ownerEmail: "cut-owner@example.test", accountId: "cut-member", role: "delegate" });
  const rt = { ...studioRuntimeOf(deps), release: seed.releaseB };
  await withServer(deps, [stageRoutes(rt), editorialRoutes(rt)], async (port) => {
    const stages = `/api/studio/productions/${seed.address.productionId}/stages`;
    const stage = `${stages}/cut-review`;
    const view = await request(port, "GET", stage, owner);
    expect(view.status).toBe(200);
    const offer = view.body.recheck as StudioCutRecheckOffer;
    expect(offer.state).toBe("offered");
    expect(offer.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const body = { viewDigest: view.body.viewDigest, recheckDigest: offer.digest };
    // This pack places its only cut instrument on Cut review, not Continuity.
    const unplaced = await request(port, "GET", `${stages}/continuity`, owner);
    expect(unplaced.status, JSON.stringify(unplaced.body)).toBe(200);
    expect(typeof unplaced.body.viewDigest).toBe("string");
    expect(unplaced.body.recheck).toBeUndefined();
    expect(await request(port, "POST", `${stages}/continuity/recheck-cut`, owner, {
      ...body, viewDigest: unplaced.body.viewDigest,
    })).toMatchObject({ status: 409, body: { error: "not_offered" } });
    const memberView = await request(port, "GET", stage, member);
    expect(memberView.status).toBe(200);
    expect(memberView.body.recheck).toBeUndefined();
    const cutView = await request(port, "GET", `/api/studio/productions/${seed.address.productionId}/stages/cut`, owner);
    expect(cutView.status).toBe(200);
    expect(cutView.body.recheck).toBeUndefined();
    expect((await request(port, "POST", `${stage}/recheck-cut`, member, body)).status).toBe(404);
    expect((await request(port, "POST", `${stage}/recheck-cut`, foreign, body)).status).toBe(404);
    expect((await request(port, "POST", `${stage}/recheck-cut`, owner, { ...body, unexpected: true })).status).toBe(400);
    expect(await request(port, "POST", `${stage}/recheck-cut`, owner, { ...body, viewDigest: "old" })).toMatchObject({ status: 409, body: { error: "view_changed" } });
    expect(await request(port, "POST", `${stage}/recheck-cut`, owner, { ...body, recheckDigest: "old" })).toMatchObject({ status: 409, body: { error: "view_changed" } });
    expect((await request(port, "POST", `/api/studio/productions/${seed.address.productionId}/stages/cut/recheck-cut`, owner, body)).status).toBe(404);
    const before = db.exportDocuments();
    const answers = await Promise.all([request(port, "POST", `${stage}/recheck-cut`, owner, body), request(port, "POST", `${stage}/recheck-cut`, owner, body)]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    expect(answers.find((answer) => answer.status === 200)?.body.result).toBe("env_blocked");
    const after = db.exportDocuments();
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter((key) => JSON.stringify(before.get(key)) !== JSON.stringify(after.get(key)));
    expect(changed.filter((key) => /operations|budgets|reservations|agentWork|renders|stageCalls|policy|resumeHold/i.test(key))).toEqual([]);
    const refreshed = await request(port, "GET", stage, owner);
    expect(await request(port, "POST", `${stage}/recheck-cut`, owner, { viewDigest: refreshed.body.viewDigest, recheckDigest: offer.digest })).toMatchObject({ status: 409, body: { error: "not_offered", reason: "current" } });
  });
}, 15000);
