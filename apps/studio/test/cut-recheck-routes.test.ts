import { expect, test } from "bun:test";
import queued from "../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentWorkRecordSchema } from "../../../packages/core/src/studio/agent-work.ts";
import { agentWorkIndexPath, agentWorkOpenPath, agentWorkPath, readAgentWork, readAgentWorkIndex, readAgentWorkOpen } from "../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { studioEditorialMakeBudgetId } from "../../../packages/pipeline/src/hosted/studio/call-budget.ts";
import { STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { readStudioResumeAct, readStudioResumeHold, studioResumeActPath, studioResumeHoldPath } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { studioStageNotesHeadPath } from "../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { pauseProduction } from "../../../packages/pipeline/test/studio/fixtures/hold.ts";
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

test("a stale or successful recheck leaves an unconfirmed editorial make and both indexes alone", async () => {
  const db = new MemoryStateDatabase();
  const deps = testDeps({ db, clock: { now: clock } });
  const owner = await signIn(deps, "cut-owner");
  const { address, releaseB } = await seedRecheckableCut(db, { ownerAccountId: "cut-owner", hold: "resumed", prior: true });
  await ensureStudioTitle(db, address, "Queued work");
  const rt = { ...studioRuntimeOf(deps), release: releaseB };
  await withServer(deps, [stageRoutes(rt), editorialRoutes(rt)], async (port) => {
    const stage = `/api/studio/productions/${address.productionId}/stages/cut-review`;
    const view = await request(port, "GET", stage, owner);
    const offer = view.body.recheck as StudioCutRecheckOffer;
    const work = studioAgentWorkRecordSchema.parse({
      ...queued, productionId: address.productionId, stageId: "continuity",
      budgetId: studioEditorialMakeBudgetId(queued.workId),
      startedBy: { ...queued.startedBy, person: { kind: "person", accountId: address.accountId } },
    });
    const { workId, productionId, stageId, kind, executor, state } = work;
    const indexPath = agentWorkIndexPath(address);
    const openPath = agentWorkOpenPath(address.accountId);
    await db.transaction(async (tx) => {
      const index = await readAgentWorkIndex(tx, address);
      const open = await readAgentWorkOpen(tx, address.accountId);
      tx.create(agentWorkPath(address, workId), work);
      tx.set(indexPath, { ...index, open: [...index.open, { workId, stageId, kind, executor, state }] });
      tx.set(openPath, { ...open, items: [...open.items, { productionId, workId }] });
    });
    const before = db.exportDocuments();
    const post = (viewDigest: unknown) => request(port, "POST", `${stage}/recheck-cut`, owner, { viewDigest, recheckDigest: offer.digest });
    expect(await post("stale")).toMatchObject({ status: 409, body: { error: "view_changed" } });
    expect(db.exportDocuments()).toEqual(before);
    expect((await post(view.body.viewDigest)).status).toBe(200);
    expect(await readAgentWork(db, address, workId)).toEqual(work);
    expect(await db.get(indexPath)).toEqual(before.get(indexPath));
    expect(await db.get(openPath)).toEqual(before.get(openPath));
    // The normal page read still performs its price hold on this exact queue.
    expect((await request(port, "GET", stage, owner)).status).toBe(200);
    expect((await readAgentWork(db, address, workId))?.state).toBe("held");
  });
}, 60_000);

test("a missing, legacy or mismatched Resume act hides the offer and refuses an old press without writing", async () => {
  const db = new MemoryStateDatabase();
  const deps = testDeps({ db, clock: { now: clock } });
  const owner = await signIn(deps, "cut-owner");
  const { address, releaseB } = await seedRecheckableCut(db, { ownerAccountId: "cut-owner", hold: "resumed", prior: true });
  await ensureStudioTitle(db, address, "Resumed cut");
  const hold = await readStudioResumeHold(db, address);
  if (hold?.state !== "released") throw new Error("fixture has no released hold");
  const reviewed = await readStudioResumeAct(db, address, hold.holdId);
  if (reviewed?.format !== "studio-resume-act-v2") throw new Error("fixture has no reviewed Resume");
  const { act, holdId, previewDigest, at, by, instrumentGates } = reviewed;
  const path = studioResumeActPath(address, holdId);
  const rt = { ...studioRuntimeOf(deps), release: releaseB };
  await withServer(deps, [stageRoutes(rt), editorialRoutes(rt)], async (port) => {
    const stage = `/api/studio/productions/${address.productionId}/stages/cut-review`;
    const view = await request(port, "GET", stage, owner);
    expect(view.body.recheck).toMatchObject({ state: "offered" });
    const body = { viewDigest: view.body.viewDigest, recheckDigest: (view.body.recheck as StudioCutRecheckOffer).digest };
    for (const record of [
      null,
      { format: "studio-resume-act-v1" as const, act, holdId, previewDigest, at, by, instrumentGates },
      { ...reviewed, previewDigest: `sha256:${"b".repeat(64)}` },
    ]) {
      await db.transaction(async (tx) => record === null ? tx.delete(path) : tx.set(path, record));
      expect(await readStudioResumeAct(db, address, holdId)).toEqual(record);
      const visible = await request(port, "GET", stage, owner);
      expect(visible.status).toBe(200);
      expect(visible.body.recheck).toBeUndefined();
      const before = db.exportDocuments();
      expect(await request(port, "POST", `${stage}/recheck-cut`, owner, body)).toMatchObject({
        status: 409, body: { error: "not_offered", reason: "not_ready" },
      });
      expect(db.exportDocuments()).toEqual(before);
    }
  });
}, 60_000);

test("a moving projection returns view_changed and a pause during the read keeps the Resume link", async () => {
  const db = new MemoryStateDatabase();
  const deps = testDeps({ db, clock: { now: clock } });
  const owner = await signIn(deps, "cut-owner");
  const { address, releaseB } = await seedRecheckableCut(db, { ownerAccountId: "cut-owner", hold: "resumed", prior: true });
  await ensureStudioTitle(db, address, "Changing cut");
  const notes = studioStageNotesHeadPath(address, "cut-review");
  const hold = studioResumeHoldPath(address);
  const get = db.get.bind(db);
  let changing = false;
  let noteReads = 0;
  let pause = false;
  db.get = async <T>(path: string) => {
    const value = await get<T>(path);
    if (changing && path === notes && ++noteReads % 2 === 0) {
      return { format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: address.productionId, stageId: "cut-review", notes: [] } as T;
    }
    if (pause && path === hold) {
      pause = false;
      await db.transaction(async (tx) => tx.delete(hold));
      await pauseProduction(db, address);
    }
    return value;
  };
  const rt = { ...studioRuntimeOf(deps), release: releaseB };
  await withServer(deps, [stageRoutes(rt), editorialRoutes(rt)], async (port) => {
    const stage = `/api/studio/productions/${address.productionId}/stages/cut-review`;
    const view = await request(port, "GET", stage, owner);
    const body = { viewDigest: view.body.viewDigest, recheckDigest: (view.body.recheck as StudioCutRecheckOffer).digest };
    const before = db.exportDocuments();
    changing = true;
    expect(await request(port, "POST", `${stage}/recheck-cut`, owner, body)).toMatchObject({ status: 409, body: { error: "view_changed" } });
    expect(noteReads).toBeGreaterThanOrEqual(4);
    expect(db.exportDocuments()).toEqual(before);
    changing = false;
    pause = true;
    expect(await request(port, "POST", `${stage}/recheck-cut`, owner, body)).toMatchObject({
      status: 409, body: { error: "production_paused", links: [{ path: `/studio/${address.productionId}/resume` }] },
    });
    expect(pause).toBe(false);
  });
}, 60_000);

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
}, 60_000);
