import { afterEach, describe, expect, test } from "bun:test";
import workFixture from "../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentWorkRecordSchema, type StudioAgentWorkRecord } from "../../../packages/core/src/studio/agent-work.ts";
import type { CreativeStation } from "../../../packages/core/src/studio/common.ts";
import { studioActJournalPath } from "../../../packages/pipeline/src/hosted/studio/act-journal-store.ts";
import { hostedProductionPath, type Production, type StateDatabase, type StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { parseStudioIndex, STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../../packages/pipeline/src/hosted/studio/production-index.ts";
import {
  agentExecutorPath, agentWorkIndexPath, agentWorkOpenFits, agentWorkOpenPath, agentWorkPath, emptyAgentWorkIndex, emptyAgentWorkOpen, readAgentWork, readAgentWorkIndex,
} from "../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { studioDigest, type StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import type { StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { requestAgentWorkDispatch } from "../../../packages/pipeline/src/hosted/studio/agent-dispatch.ts";
import { claimAgentRunner, releaseAgentRunner } from "../../../packages/pipeline/src/hosted/studio/agent-work.ts";
import { clearStudioOpenWork, readStudioOpenWork, sweepStudioWork } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeActPath, studioResumeHoldPath } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../server/local-stack.ts";
import { studioWorkRuntime } from "../server/runtime.ts";
import { agentWorkRoutes } from "../server/routes/agent-work.ts";
import { member } from "./agent-support.ts";
import { testBundleDirectory } from "./bundle.ts";
import { commissionBody } from "./support.ts";
import { createProduction, jsonOf, LISTED, OTHER_LISTED, send, signIn, type Session } from "./integration-change-support.ts";

/**
 * The account's choice of who does the agent work, and Make again, through the server routes on the local stack (L-AGENTS
 * 3.4, 5.1). The routes are mounted as app.ts will mount them (the wiring), over the same runtime the production table
 * uses, with a recording dispatcher where a test needs one. Every refusal writes nothing.
 */

const EXECUTOR = "/account/agents/executor";
const PAGES: CreativeStation = "pages";


interface World {
  readonly stack: StudioLocalStack;
  /** The runtime the routes act over; a test sets its dispatcher. */
  readonly rt: StudioRuntime;
  readonly owner: Session;
}

const started: StudioLocalStack[] = [];

afterEach(async () => {
  for (const stack of started.splice(0)) await stack.close();
});

async function world(): Promise<World> {
  // The routes read the runtime at call time, so it is filled in once the stack's dependencies exist.
  const rt = {} as StudioRuntime;
  const stack = await startStudioLocalStack({ accounts: [LISTED, OTHER_LISTED], bundleDir: await testBundleDirectory(), routes: [agentWorkRoutes(rt)] });
  started.push(stack);
  Object.assign(rt, studioRuntimeOf(stack.deps));
  return { stack, rt, owner: await signIn(stack, LISTED) };
}

/** A second production in one account is a real commission: the account's one seeded starter is made by createProduction. */
async function commissionProduction(w: World, title: string, createToken: string): Promise<string> {
  const created = await send(w.stack, "POST", "/api/studio/productions", { ...w.owner, json: commissionBody(title, createToken) });
  expect(created.status).toBe(200);
  const productionId = member(jsonOf(created), "productionId");
  if (typeof productionId !== "string") throw new Error("the commission reply has no productionId");
  return productionId;
}

/** A dispatcher that records each start, and refuses the productions it is told to. */
function recordingDispatcher(refuse: readonly string[] = []) {
  const started: StudioAddress[] = [];
  return {
    started,
    dispatch: async (address: StudioAddress) => {
      started.push(address);
      if (refuse.includes(address.productionId)) throw new Error("Cloud Run job refused (503)");
    },
  };
}

async function executorOf(world: World, session: Session): Promise<unknown> {
  const reply = await send(world.stack, "GET", "/api/studio/account/agents", { cookie: session.cookie });
  expect(reply.status).toBe(200);
  return member(jsonOf(reply), "executor");
}

function saveExecutor(world: World, session: Session, body: unknown, overrides: { readonly csrf?: string; readonly origin?: string; readonly authorization?: string } = {}) {
  return send(world.stack, "POST", EXECUTOR, { cookie: session.cookie, csrf: session.csrf, json: body, ...overrides });
}

function againPath(productionId: string, stageId: string): string {
  return `/api/studio/productions/${productionId}/stages/${stageId}/work/again`;
}

async function viewDigestOf(world: World, session: Session, productionId: string): Promise<string> {
  const reply = await send(world.stack, "GET", `/api/studio/productions/${productionId}/stages/${PAGES}`, { cookie: session.cookie });
  expect(reply.status).toBe(200);
  const digest = member(jsonOf(reply), "viewDigest");
  if (typeof digest !== "string") throw new Error("the stage view has no digest");
  return digest;
}

/**
 * Work on Pages as the work store leaves it after a hold (agent-work.ts holdAgentWork): held with its reason, no executor
 * and no lease, listed in the production's index and not in the account's, which holds queued and claimed work only.
 */
async function heldWork(world: World, address: StudioAddress, changes: Record<string, unknown> = {}): Promise<StudioAgentWorkRecord> {
  const work = studioAgentWorkRecordSchema.parse({
    ...workFixture,
    productionId: address.productionId,
    startedBy: { ...workFixture.startedBy, person: { kind: "person", accountId: address.accountId } },
    state: "held",
    hold: { reason: "spend_refused", detail: "cap" },
    ...changes,
  });
  await world.rt.db.transaction(async (tx) => {
    tx.set(agentWorkPath(address, work.workId), work);
    tx.set(agentWorkIndexPath(address), { ...emptyAgentWorkIndex(), open: [{ workId: work.workId, stageId: work.stageId, kind: work.kind, executor: work.executor, state: work.state }] });
    tx.set(agentWorkOpenPath(address.accountId), emptyAgentWorkOpen());
  });
  return work;
}

async function readOfCurrentScript(world: World, address: StudioAddress): Promise<Record<string, unknown>> {
  const script = await readStudioArtifact(world.rt.db, { ...address, artifactId: "script" });
  if (script === null) throw new Error("the starter has no script");
  const subject = { kind: "revision" as const, artifactId: "script", revision: script.revision.revision, digest: script.revision.digest };
  return { kind: "read", subject, inputBindingDigest: studioDigest({ subject, role: "story-editor" }) };
}

describe("who does the agent work (L-AGENTS 3.4, 5.4)", () => {
  test("the connected-agents count excludes an incomplete production until its listing commits", async () => {
    const w = await world();
    const listed = await createProduction(w.stack, w.owner, "agent-listing-complete");
    const partial = "partial-production";
    const path = studioIndexPath(w.owner.accountId);
    const production = await w.rt.db.get<Production>(hostedProductionPath(w.owner.accountId, listed));
    const index = parseStudioIndex(await w.rt.db.get(path));
    if (production === null) throw new Error("production missing");
    await w.rt.db.transaction(async (tx) => {
      tx.set(hostedProductionPath(w.owner.accountId, partial), { ...production, id: partial });
      tx.set(agentWorkOpenPath(w.owner.accountId), {
        ...emptyAgentWorkOpen(), items: [
          { productionId: listed, workId: `work_${"1".repeat(64)}` },
          { productionId: partial, workId: `work_${"2".repeat(64)}` },
        ]
      });
    });
    const count = async () => {
      const response = await send(w.stack, "GET", "/api/studio/account/agents", { cookie: w.owner.cookie });
      expect(response.status).toBe(200);
      return member(member(jsonOf(response), "openWork"), "count");
    };
    expect(await count()).toBe(1);
    await w.rt.db.transaction(async (tx) => {
      tx.set(path, { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [...index, { productionId: partial, createdAt: new Date().toISOString() }] });
    });
    expect(await count()).toBe(2);
  });
  test("with nothing set the assistant does it; saving the studio returns the next revision and the view reads it back", async () => {
    const w = await world();
    expect(await executorOf(w, w.owner)).toEqual({ choice: "assistant", revision: 0 });
    const saved = await saveExecutor(w, w.owner, { executor: "studio", expectedRevision: 0 });
    expect(saved.status).toBe(200);
    expect(jsonOf(saved)).toEqual({ revision: 1 });
    expect(await executorOf(w, w.owner)).toEqual({ choice: "studio", revision: 1 });
  });

  test("the revision fence: a save made from an earlier read is refused 409 executor_changed and changes nothing", async () => {
    const w = await world();
    expect((await saveExecutor(w, w.owner, { executor: "studio", expectedRevision: 0 })).status).toBe(200);
    const stale = await saveExecutor(w, w.owner, { executor: "assistant", expectedRevision: 0 });
    expect(stale.status).toBe(409);
    expect(jsonOf(stale)).toEqual({ error: "executor_changed" });
    expect(await executorOf(w, w.owner)).toEqual({ choice: "studio", revision: 1 });
  });

  test("a bearer token, a missing CSRF token, a wrong Origin and no session are each refused before anything is written", async () => {
    const w = await world();
    const body = { executor: "studio", expectedRevision: 0 };
    const bearer = await saveExecutor(w, w.owner, body, { authorization: "Bearer agent-token" });
    expect([bearer.status, jsonOf(bearer)]).toEqual([403, { error: "bearer_refused" }]);
    const noCsrf = await send(w.stack, "POST", EXECUTOR, { cookie: w.owner.cookie, json: body });
    expect([noCsrf.status, jsonOf(noCsrf)]).toEqual([403, { error: "csrf_refused" }]);
    const wrongOrigin = await saveExecutor(w, w.owner, body, { origin: "http://127.0.0.1:9" });
    expect([wrongOrigin.status, jsonOf(wrongOrigin)]).toEqual([403, { error: "origin_refused" }]);
    const signedOut = await send(w.stack, "POST", EXECUTOR, { json: body });
    expect([signedOut.status, jsonOf(signedOut)]).toEqual([401, { error: "unauthenticated" }]);
    expect(await executorOf(w, w.owner)).toEqual({ choice: "assistant", revision: 0 });
  });

  test("the body is the choice and the revision only: another account, an unknown choice or a bad revision is invalid_body", async () => {
    const w = await world();
    const other = await signIn(w.stack, OTHER_LISTED);
    for (const body of [
      { executor: "studio", expectedRevision: 0, accountId: other.accountId },
      { executor: "robot", expectedRevision: 0 },
      { executor: "studio", expectedRevision: -1 },
      { executor: "studio", expectedRevision: 0.5 },
      { executor: "studio" },
      ["studio", 0],
    ]) {
      const refused = await saveExecutor(w, w.owner, body);
      expect([refused.status, jsonOf(refused)]).toEqual([400, { error: "invalid_body" }]);
    }
    expect(await executorOf(w, w.owner)).toEqual({ choice: "assistant", revision: 0 });
    expect(await executorOf(w, other)).toEqual({ choice: "assistant", revision: 0 });
  });

  test("one account's choice is its own: another account saving the studio leaves this one with the assistant", async () => {
    const w = await world();
    const other = await signIn(w.stack, OTHER_LISTED);
    expect((await saveExecutor(w, other, { executor: "studio", expectedRevision: 0 })).status).toBe(200);
    expect(await executorOf(w, other)).toEqual({ choice: "studio", revision: 1 });
    expect(await executorOf(w, w.owner)).toEqual({ choice: "assistant", revision: 0 });
  });

  test("choosing the studio starts the runner once for each production with open work, and a failed start does not fail the switch", async () => {
    const w = await world();
    const first = await createProduction(w.stack, w.owner, "agent-work-dispatch-1");
    const second = await commissionProduction(w, "Second production", "agent-work-dispatch-2");
    const open = [first, first, second].map((productionId, index) => ({ productionId, workId: `work_${String(index + 1).repeat(64)}` }));
    await w.rt.db.transaction(async (tx) => {
      for (const productionId of [first, second]) {
        const address = { accountId: w.owner.accountId, productionId };
        const works = open.filter((item) => item.productionId === productionId).map((item) => studioAgentWorkRecordSchema.parse({
          ...workFixture, ...item, kind: "revise", startedBy: { ...workFixture.startedBy, person: { kind: "person", accountId: w.owner.accountId } },
        }));
        for (const work of works) tx.set(agentWorkPath(address, work.workId), work);
        tx.set(agentWorkIndexPath(address), { ...emptyAgentWorkIndex(), open: works.map(({ workId, stageId, kind, executor, state }) => ({ workId, stageId, kind, executor, state })) });
      }
      tx.set(agentWorkOpenPath(w.owner.accountId), { ...emptyAgentWorkOpen(), items: open });
    });
    const dispatcher = recordingDispatcher([first]);
    w.rt.workDispatcher = dispatcher;
    const saved = await saveExecutor(w, w.owner, { executor: "studio", expectedRevision: 0 });
    expect([saved.status, jsonOf(saved)]).toEqual([200, { revision: 1 }]);
    expect(dispatcher.started.map((address) => address.productionId).sort()).toEqual([first, second].sort());
    expect(dispatcher.started.every((address) => address.accountId === w.owner.accountId)).toBe(true);
    expect(await executorOf(w, w.owner)).toEqual({ choice: "studio", revision: 1 });
    // Choosing the assistant starts nothing: its work waits for the assistant to list it.
    expect((await saveExecutor(w, w.owner, { executor: "assistant", expectedRevision: 1 })).status).toBe(200);
    expect(dispatcher.started).toHaveLength(2);
  });

  test("a switch prepared before a hold cycle cannot dispatch into the resumed epoch", async () => {
    const w = await world();
    const productionId = await createProduction(w.stack, w.owner, "agent-switch-stale-epoch");
    const address = { accountId: w.owner.accountId, productionId };
    const work = studioAgentWorkRecordSchema.parse({
      ...workFixture, productionId, kind: "revise",
      startedBy: { ...workFixture.startedBy, person: { kind: "person", accountId: w.owner.accountId } }
    });
    await w.rt.db.transaction(async (tx) => {
      tx.set(agentWorkPath(address, work.workId), work);
      tx.set(agentWorkIndexPath(address), { ...emptyAgentWorkIndex(), open: [{ workId: work.workId, stageId: work.stageId, kind: work.kind, executor: null, state: "queued" }] });
      tx.set(agentWorkOpenPath(address.accountId), { ...emptyAgentWorkOpen(), items: [{ productionId, workId: work.workId }] });
    });
    const actual = w.rt.db;
    const holdId = "12345678-1234-4123-8123-123456789abc";
    let injected = false, subsequentWrites = 0, requests = 0;
    const db: StateDatabase = {
      get: <T>(path: string) => actual.get<T>(path),
      listActions: (accountKey, id) => actual.listActions(accountKey, id),
      async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
        let saved = false;
        const value = await actual.transaction((tx) => body({
          get: <V>(path: string) => tx.get<V>(path),
          create: (path, data) => { if (injected) subsequentWrites++; tx.create(path, data); },
          set: (path, data) => { if (path === agentExecutorPath(address.accountId)) saved = true; else if (injected) subsequentWrites++; tx.set(path, data); },
          delete: (path) => { if (injected) subsequentWrites++; tx.delete(path); },
        }));
        if (saved && !injected) {
          const at = new Date().toISOString();
          const person = { kind: "person" as const, accountId: address.accountId };
          const previewDigest = studioDigest("reviewed");
          await actual.transaction(async (tx) => {
            tx.set(studioResumeHoldPath(address), {
              format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at,
              archivedBy: person, source: { kind: "legacy_archive_entry" },
              state: "released", release: { previewDigest, at, by: person }, wake: "done",
            });
            tx.set(studioResumeActPath(address, holdId), {
              format: "studio-resume-act-v2", act: "resume", holdId, previewDigest, at, by: person,
              approvedHeadroomMicros: 0, instrumentGates: [], journal: [], afterWork: [], rendererWaits: [],
              agentWork: [{ workId: work.workId, inputBindingDigest: work.inputBindingDigest, executor: "studio" }],
            });
          });
          injected = true;
        }
        return value;
      },
    };
    w.rt.db = db;
    w.rt.workDispatcher = { async dispatch() { requests++; } };
    const saved = await saveExecutor(w, w.owner, { executor: "studio", expectedRevision: 0 });
    expect([saved.status, jsonOf(saved)]).toEqual([200, { revision: 1 }]);
    expect(requests).toBe(0);
    expect(subsequentWrites).toBe(0);
    expect((await readAgentWorkIndex(actual, address)).launch).toBeUndefined();
    expect((await requestAgentWorkDispatch(w.rt, address, holdId, 1)).ok).toBe(true);
    expect(requests).toBe(1);
  });

  test("with no dispatcher bound the switch still saves, and the queued work waits for the next act", async () => {
    const w = await world();
    const productionId = await createProduction(w.stack, w.owner, "agent-work-no-dispatcher");
    await w.rt.db.transaction(async (tx) => { tx.set(agentWorkOpenPath(w.owner.accountId), { ...emptyAgentWorkOpen(), items: [{ productionId, workId: `work_${"7".repeat(64)}` }] }); });
    const saved = await saveExecutor(w, w.owner, { executor: "studio", expectedRevision: 0 });
    expect([saved.status, jsonOf(saved)]).toEqual([200, { revision: 1 }]);
  });
});

describe("Make again (L-AGENTS 3.4 item 4, addenda 81 and 84)", () => {
  test("on a held make it queues the same work as the next attempt, and starts the runner when the studio does the work", async () => {
    const w = await world();
    const productionId = await createProduction(w.stack, w.owner, "agent-work-again-make");
    const address = { accountId: w.owner.accountId, productionId };
    const held = await heldWork(w, address);
    expect((await saveExecutor(w, w.owner, { executor: "studio", expectedRevision: 0 })).status).toBe(200);
    const dispatcher = recordingDispatcher();
    w.rt.workDispatcher = dispatcher;
    const again = await send(w.stack, "POST", againPath(productionId, PAGES), { ...w.owner, json: { viewDigest: await viewDigestOf(w, w.owner, productionId), tz: "Europe/London" } });
    expect(again.status).toBe(200);
    const workId = member(jsonOf(again), "workId");
    expect(typeof workId === "string" && workId.startsWith("work_") && workId !== held.workId).toBe(true);
    const queued = await readAgentWork(w.rt.db, address, String(workId));
    expect([queued?.state, queued?.attempt, queued?.kind, queued?.startedBy.kind, queued?.startedBy.stageId]).toEqual(["queued", 2, "make", "make_again", PAGES]);
    expect((await readAgentWork(w.rt.db, address, held.workId))?.state).toBe("superseded");
    expect(dispatcher.started).toEqual([address]);
  });

  test("a no-hold Make again requests the Studio runner with a fenced launch record", async () => {
    const w = await world();
    const productionId = await createProduction(w.stack, w.owner, "agent-work-again-launch-record");
    const address = { accountId: w.owner.accountId, productionId };
    await heldWork(w, address);
    expect((await saveExecutor(w, w.owner, { executor: "studio", expectedRevision: 0 })).status).toBe(200);
    const launches: { address: StudioAddress; attemptId: string; epoch: string | null }[] = [];
    w.rt.workDispatcher = {
      async dispatch(target, permit) {
        await permit.authorize();
        launches.push({ address: target, attemptId: permit.attemptId, epoch: permit.epoch });
      },
    };
    const reply = await send(w.stack, "POST", againPath(productionId, PAGES), { ...w.owner, json: { viewDigest: await viewDigestOf(w, w.owner, productionId) } });
    expect(reply.status).toBe(200);
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({ address, epoch: null });
    const launch = (await readAgentWorkIndex(w.rt.db, address)).launch;
    expect(launch).toMatchObject({ attemptId: launches[0]!.attemptId, state: "requested", epoch: null, executorRevision: 1, consumed: false });
    expect(launch?.sendPermit?.expiresAtMs).toBeGreaterThan(Date.now());
  });

  for (const kind of ["legacy", "expired-unconsumed", "expired-consumed"] as const) {
    test(`a fresh no-hold Make again skips only the expired ${kind} launch backoff`, async () => {
      const w = await world();
      const productionId = await createProduction(w.stack, w.owner, `agent-again-${kind}`);
      const address = { accountId: w.owner.accountId, productionId };
      await heldWork(w, address);
      expect((await saveExecutor(w, w.owner, { executor: "studio", expectedRevision: 0 })).status).toBe(200);
      const now = Date.now(), previousAt = now - 40_000;
      w.rt.clock = () => now;
      await w.rt.db.transaction(async (tx) => {
        const index = await readAgentWorkIndex(tx, address);
        tx.set(agentWorkIndexPath(address), {
          ...index, launch: {
            attemptId: "a".repeat(32), state: "requested", at: new Date(previousAt).toISOString(),
            ...(kind === "legacy" ? {} : {
              epoch: null, executorRevision: 1, sendPermit: { expiresAtMs: now - 10_000, nonce: "b".repeat(32) },
              nextAttemptAtMs: now + 20_000, consumed: kind === "expired-consumed",
            }),
          }
        });
      });
      const launches: { address: StudioAddress; attemptId: string }[] = [];
      w.rt.workDispatcher = { async dispatch(target, permit) { await permit.authorize(); launches.push({ address: target, attemptId: permit.attemptId }); } };
      const path = againPath(productionId, PAGES);
      const first = await send(w.stack, "POST", path, { ...w.owner, json: { viewDigest: await viewDigestOf(w, w.owner, productionId) } });
      expect(first.status).toBe(200);
      const workId = member(jsonOf(first), "workId");
      expect(launches).toHaveLength(1);
      expect(launches[0]?.address).toEqual(address);
      if (kind === "expired-unconsumed") expect(launches[0]?.attemptId).toBe("a".repeat(32));
      else expect(launches[0]?.attemptId).not.toBe("a".repeat(32));
      const launch = (await readAgentWorkIndex(w.rt.db, address)).launch;
      expect(launch).toMatchObject({ state: "requested", epoch: null, nextAttemptAtMs: now + 60_000, attemptId: launches[0]!.attemptId });
      const again = await send(w.stack, "POST", path, { ...w.owner, json: { viewDigest: await viewDigestOf(w, w.owner, productionId) } });
      expect(again.status).toBe(200);
      expect(member(jsonOf(again), "workId")).toBe(workId);
      expect(launches).toHaveLength(1);
    });
  }

  for (const consumed of [false, true]) {
    test(`a repeat Make again after permit expiry matches main with a ${consumed ? "consumed" : "pending"} ticket`, async () => {
      const w = await world();
      const productionId = await createProduction(w.stack, w.owner, `agent-again-expired-${consumed}`);
      const address = { accountId: w.owner.accountId, productionId };
      await heldWork(w, address);
      expect((await saveExecutor(w, w.owner, { executor: "studio", expectedRevision: 0 })).status).toBe(200);
      let now = Date.now();
      w.rt.clock = () => now;
      const launches: StudioAddress[] = [];
      w.rt.workDispatcher = { async dispatch(target, permit) { await permit.authorize(); launches.push(target); } };
      const path = againPath(productionId, PAGES);
      const first = await send(w.stack, "POST", path, { ...w.owner, json: { viewDigest: await viewDigestOf(w, w.owner, productionId) } });
      expect(first.status).toBe(200);
      const workId = member(jsonOf(first), "workId");
      expect(typeof workId).toBe("string");
      expect(launches).toEqual([address]);
      const launch = (await readAgentWorkIndex(w.rt.db, address)).launch;
      if (!launch?.sendPermit || launch.nextAttemptAtMs === undefined) throw new Error("launch permit missing");
      if (consumed) {
        const runner = await claimAgentRunner(w.rt, address, { attemptId: launch.attemptId, epoch: null });
        if (!runner) throw new Error("runner did not claim the ticket");
        await releaseAgentRunner(w.rt, address, runner);
      }
      now = Math.max(launch.nextAttemptAtMs, launch.sendPermit.expiresAtMs + w.rt.maxClockSkewMs) + 1;
      const again = await send(w.stack, "POST", path, { ...w.owner, json: { viewDigest: await viewDigestOf(w, w.owner, productionId) } });
      expect(again.status).toBe(409);
      expect(jsonOf(again)).toEqual({ error: "nothing_to_make_again" });
      expect((await readAgentWork(w.rt.db, address, String(workId)))?.state).toBe("queued");
      expect(launches).toEqual([address]);
    });
  }

  test("a deferred no-hold Make again stays discoverable until the sweep launches it once", async () => {
    const w = await world();
    const productionId = await createProduction(w.stack, w.owner, "agent-again-deferred-sweep");
    const address = { accountId: w.owner.accountId, productionId };
    await heldWork(w, address);
    expect((await saveExecutor(w, w.owner, { executor: "studio", expectedRevision: 0 })).status).toBe(200);
    let now = Date.now();
    w.rt.clock = () => now;
    await clearStudioOpenWork(w.rt.db, address);
    expect((await readStudioOpenWork(w.rt.db)).some((entry) => entry.productionId === productionId)).toBe(false);
    const due = now + 60_000;
    await w.rt.db.transaction(async (tx) => {
      const index = await readAgentWorkIndex(tx, address);
      tx.set(agentWorkIndexPath(address), {
        ...index, launch: {
          attemptId: "a".repeat(32), state: "requested", at: new Date(now - 1_000).toISOString(),
          epoch: null, executorRevision: 1, sendPermit: { expiresAtMs: now + 30_000, nonce: "b".repeat(32) },
          nextAttemptAtMs: due, consumed: false,
        }
      });
    });
    const launches: StudioAddress[] = [];
    w.rt.workDispatcher = { async dispatch(target, permit) { await permit.authorize(); launches.push(target); } };
    const path = againPath(productionId, PAGES);
    const first = await send(w.stack, "POST", path, { ...w.owner, json: { viewDigest: await viewDigestOf(w, w.owner, productionId) } });
    expect(first.status).toBe(200);
    const workId = member(jsonOf(first), "workId");
    expect(typeof workId).toBe("string");
    expect(launches).toEqual([]);
    expect((await readAgentWork(w.rt.db, address, String(workId)))?.state).toBe("queued");
    expect((await readStudioOpenWork(w.rt.db)).some((entry) => entry.productionId === productionId)).toBe(true);
    const again = await send(w.stack, "POST", path, { ...w.owner, json: { viewDigest: await viewDigestOf(w, w.owner, productionId) } });
    expect(again.status).toBe(200);
    expect(member(jsonOf(again), "workId")).toBe(workId);
    expect(launches).toEqual([]);
    const sweep = studioWorkRuntime(w.stack.deps, w.rt, { log: () => undefined });
    now = due - 1;
    await sweepStudioWork(sweep, { budgetMs: 45_000 });
    expect(launches).toEqual([]);
    expect((await readStudioOpenWork(w.rt.db)).some((entry) => entry.productionId === productionId)).toBe(true);
    now = due;
    await sweepStudioWork(sweep, { budgetMs: 45_000 });
    expect(launches).toEqual([address]);
    await sweepStudioWork(sweep, { budgetMs: 45_000 });
    expect(launches).toEqual([address]);
  });

  test("a live permit replay does not hide another held Make-again candidate", async () => {
    const w = await world();
    const productionId = await createProduction(w.stack, w.owner, "agent-again-another-held");
    const address = { accountId: w.owner.accountId, productionId };
    await heldWork(w, address);
    expect((await saveExecutor(w, w.owner, { executor: "studio", expectedRevision: 0 })).status).toBe(200);
    const now = Date.now();
    w.rt.clock = () => now;
    await w.rt.db.transaction(async (tx) => {
      const index = await readAgentWorkIndex(tx, address);
      tx.set(agentWorkIndexPath(address), {
        ...index, launch: {
          attemptId: "a".repeat(32), state: "requested", at: new Date(now - 1_000).toISOString(),
          epoch: null, executorRevision: 1, sendPermit: { expiresAtMs: now + 30_000, nonce: "b".repeat(32) },
          nextAttemptAtMs: now + 60_000, consumed: false,
        }
      });
    });
    const dispatcher = recordingDispatcher();
    w.rt.workDispatcher = dispatcher;
    const path = againPath(productionId, PAGES);
    const first = await send(w.stack, "POST", path, { ...w.owner, json: { viewDigest: await viewDigestOf(w, w.owner, productionId) } });
    expect(first.status).toBe(200);
    const firstId = member(jsonOf(first), "workId");
    const other = studioAgentWorkRecordSchema.parse({
      ...workFixture, workId: `work_${"d".repeat(64)}`, productionId, inputBindingDigest: studioDigest("another held work"),
      startedBy: { ...workFixture.startedBy, person: { kind: "person", accountId: address.accountId } },
      state: "held", hold: { reason: "spend_refused", detail: "cap" },
    });
    await w.rt.db.transaction(async (tx) => {
      const index = await readAgentWorkIndex(tx, address);
      tx.set(agentWorkPath(address, other.workId), other);
      tx.set(agentWorkIndexPath(address), {
        ...index, open: [...index.open, {
          workId: other.workId, stageId: other.stageId, kind: other.kind, executor: other.executor, state: other.state,
        }]
      });
    });
    const second = await send(w.stack, "POST", path, { ...w.owner, json: { viewDigest: await viewDigestOf(w, w.owner, productionId) } });
    expect(second.status).toBe(200);
    expect(member(jsonOf(second), "workId")).not.toBe(firstId);
    expect((await readAgentWork(w.rt.db, address, other.workId))?.state).toBe("superseded");
    expect(dispatcher.started).toEqual([]);
  });

  for (const state of ["held", "released"] as const) test(`a ${state} epoch that wins after Make again queues work prevents the direct dispatch`, async () => {
    const w = await world();
    const productionId = await createProduction(w.stack, w.owner, "agent-work-again-pause-race");
    const address = { accountId: w.owner.accountId, productionId };
    await heldWork(w, address);
    expect((await saveExecutor(w, w.owner, { executor: "studio", expectedRevision: 0 })).status).toBe(200);
    const actual = w.rt.db, dispatcher = recordingDispatcher();
    const holdId = "12345678-1234-4123-8123-123456789abc";
    let injected = false, queuedWork: StudioAgentWorkRecord | undefined;
    w.rt.db = {
      get: <T>(path: string) => actual.get<T>(path),
      listActions: (accountKey, id) => actual.listActions(accountKey, id),
      async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
        let queued = false;
        const value = await actual.transaction((tx) => body({
          get: <V>(path: string) => tx.get<V>(path),
          create: (path, data) => {
            const parsed = studioAgentWorkRecordSchema.safeParse(data);
            if (path.startsWith(`${hostedProductionPath(address.accountId, address.productionId)}/agentWork/`)
              && parsed.success && parsed.data.startedBy.kind === "make_again") { queued = true; queuedWork = parsed.data; }
            tx.create(path, data);
          },
          set: (path, data) => tx.set(path, data),
          delete: (path) => tx.delete(path),
        }));
        if (queued && !injected) {
          injected = true;
          if (!queuedWork) throw new Error("queued retry missing");
          const at = new Date().toISOString(), person = { kind: "person" as const, accountId: address.accountId };
          const previewDigest = studioDigest("concurrent reviewed release");
          await actual.transaction(async (tx) => {
            tx.set(studioResumeHoldPath(address), {
              format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: person, source: { kind: "legacy_archive_entry" },
              ...(state === "held" ? { state: "held" } : { state: "released", release: { previewDigest, at, by: person }, wake: "done" }),
            });
            if (state === "released") tx.set(studioResumeActPath(address, holdId), {
              format: "studio-resume-act-v2", act: "resume", holdId, previewDigest, at, by: person,
              approvedHeadroomMicros: 0, instrumentGates: [], journal: [], afterWork: [], rendererWaits: [],
              agentWork: [{ workId: queuedWork!.workId, inputBindingDigest: queuedWork!.inputBindingDigest, executor: "studio" }],
            });
          });
        }
        return value;
      },
    };
    w.rt.workDispatcher = dispatcher;
    const reply = await send(w.stack, "POST", againPath(productionId, PAGES), { ...w.owner, json: { viewDigest: await viewDigestOf(w, w.owner, productionId) } });
    expect(injected).toBe(true);
    expect(reply.status).toBe(409);
    expect(dispatcher.started).toEqual([]);
    expect((await readAgentWorkIndex(actual, address)).launch).toBeUndefined();
  });

  test("Make again on a released epoch goes through its held journal continuation", async () => {
    const w = await world();
    const productionId = await createProduction(w.stack, w.owner, "agent-work-again-released");
    const address = { accountId: w.owner.accountId, productionId };
    const previous = await heldWork(w, address);
    expect((await saveExecutor(w, w.owner, { executor: "studio", expectedRevision: 0 })).status).toBe(200);
    const holdId = "12345678-1234-4123-8123-123456789abc", at = new Date().toISOString();
    const person = { kind: "person" as const, accountId: address.accountId }, previewDigest = studioDigest("released Make again");
    await w.rt.db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(address), {
        format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: person,
        source: { kind: "legacy_archive_entry" }, state: "released", release: { previewDigest, at, by: person }, wake: "done"
      });
      tx.set(studioResumeActPath(address, holdId), {
        format: "studio-resume-act-v2", act: "resume", holdId, previewDigest, at, by: person,
        approvedHeadroomMicros: 0, instrumentGates: [], journal: [], afterWork: [], rendererWaits: [],
        agentWork: [{ workId: previous.workId, inputBindingDigest: previous.inputBindingDigest, executor: "studio" }]
      });
    });
    const actual = w.rt.db, dispatcher = recordingDispatcher();
    let journaled = false;
    w.rt.db = {
      get: <T>(path: string) => actual.get<T>(path),
      listActions: (accountKey, id) => actual.listActions(accountKey, id),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => actual.transaction((tx) => body({
        get: <V>(path: string) => tx.get<V>(path),
        create: (path, data) => { if (path === studioActJournalPath(address)) journaled = true; tx.create(path, data); },
        set: (path, data) => { if (path === studioActJournalPath(address)) journaled = true; tx.set(path, data); },
        delete: (path) => tx.delete(path),
      })),
    };
    w.rt.workDispatcher = dispatcher;
    const reply = await send(w.stack, "POST", againPath(productionId, PAGES), { ...w.owner, json: { viewDigest: await viewDigestOf(w, w.owner, productionId) } });
    expect(reply.status).toBe(200);
    expect(journaled).toBe(true);
    expect(dispatcher.started).toEqual([]);
  });

  test("a failed launch keeps the existing queued work while the retry delay is live", async () => {
    const w = await world();
    const productionId = await createProduction(w.stack, w.owner, "agent-work-start-retry");
    const address = { accountId: w.owner.accountId, productionId };
    await heldWork(w, address);
    expect((await saveExecutor(w, w.owner, { executor: "studio", expectedRevision: 0 })).status).toBe(200);
    let attempts = 0;
    w.rt.workDispatcher = { async dispatch() { if (++attempts === 1) throw new Error("launch failed"); } };
    const first = await send(w.stack, "POST", againPath(productionId, PAGES), { ...w.owner, json: { viewDigest: await viewDigestOf(w, w.owner, productionId) } });
    expect(first.status).toBe(200);
    const workId = member(jsonOf(first), "workId");
    if (typeof workId !== "string") throw new Error("queued work id missing");
    expect((await readAgentWork(w.rt.db, address, workId))?.state).toBe("queued");
    const second = await send(w.stack, "POST", againPath(productionId, PAGES), { ...w.owner, json: { viewDigest: await viewDigestOf(w, w.owner, productionId) } });
    expect(second.status).toBe(200);
    expect(member(jsonOf(second), "workId")).toBe(workId);
    expect((await readAgentWork(w.rt.db, address, workId))?.attempt).toBe(2);
    expect(attempts).toBe(1);
  });

  test("on a held read of the current version it queues the read again; with the assistant choosing, no runner is started", async () => {
    const w = await world();
    const productionId = await createProduction(w.stack, w.owner, "agent-work-again-read");
    const address = { accountId: w.owner.accountId, productionId };
    const held = await heldWork(w, address, await readOfCurrentScript(w, address));
    const dispatcher = recordingDispatcher();
    w.rt.workDispatcher = dispatcher;
    const again = await send(w.stack, "POST", againPath(productionId, PAGES), { ...w.owner, json: { viewDigest: await viewDigestOf(w, w.owner, productionId) } });
    expect(again.status).toBe(200);
    const queued = await readAgentWork(w.rt.db, address, String(member(jsonOf(again), "workId")));
    expect([queued?.kind, queued?.attempt, queued?.state]).toEqual(["read", 2, "queued"]);
    expect((await readAgentWork(w.rt.db, address, held.workId))?.state).toBe("superseded");
    expect(dispatcher.started).toEqual([]);
  });

  test("on a held read whose version moved on it closes the read and says so in the server's words", async () => {
    const w = await world();
    const productionId = await createProduction(w.stack, w.owner, "agent-work-again-moved");
    const address = { accountId: w.owner.accountId, productionId };
    const held = await heldWork(w, address, await readOfCurrentScript(w, address));
    const script = await readStudioArtifact(w.rt.db, { ...address, artifactId: "script" });
    await writeStudioArtifact(w.rt.db, { lineage: { from: "human_input" }, ...address, artifactId: "script", type: "script", baseRevision: script!.pointer.revision, content: script!.content, author: { kind: "person", accountId: address.accountId }, origin: "human_edit", summary: "Replace the script" });
    const again = await send(w.stack, "POST", againPath(productionId, PAGES), { ...w.owner, json: { viewDigest: await viewDigestOf(w, w.owner, productionId) } });
    expect([again.status, jsonOf(again)]).toEqual([200, { workId: null, line: "The version this read was for is no longer current, so the read was closed." }]);
    expect((await readAgentWork(w.rt.db, address, held.workId))?.state).toBe("superseded");
  });

  test("with the account's open work at its most, nothing is queued and the server's line says how much is open", async () => {
    const w = await world();
    const productionId = await createProduction(w.stack, w.owner, "agent-work-again-full");
    const address = { accountId: w.owner.accountId, productionId };
    const held = await heldWork(w, address);
    const items: { productionId: string; workId: string }[] = [];
    let next = 0;
    const entry = () => ({ productionId, workId: `work_${(next++).toString(16).padStart(64, "0")}` });
    for (const step of [100, 1]) {
      for (; ;) {
        const batch = Array.from({ length: step }, entry);
        if (!agentWorkOpenFits({ ...emptyAgentWorkOpen(), items: [...items, ...batch] })) break;
        items.push(...batch);
      }
    }
    await w.rt.db.transaction(async (tx) => { tx.set(agentWorkOpenPath(address.accountId), { ...emptyAgentWorkOpen(), items }); });
    const again = await send(w.stack, "POST", againPath(productionId, PAGES), { ...w.owner, json: { viewDigest: await viewDigestOf(w, w.owner, productionId) } });
    expect([again.status, jsonOf(again)]).toEqual([200, {
      workId: null,
      line: `This account has ${items.length.toLocaleString("en-US")} pieces of work open, the most it can hold. New work starts when some of it finishes.`,
    }]);
    expect((await readAgentWork(w.rt.db, address, held.workId))?.state).toBe("held");
  });

  test("refusals: a stale view, nothing held, another account's production, an unknown stage, a bearer token and a missing CSRF token", async () => {
    const w = await world();
    const productionId = await createProduction(w.stack, w.owner, "agent-work-again-refusals");
    const path = againPath(productionId, PAGES);
    const digest = await viewDigestOf(w, w.owner, productionId);
    const nothing = await send(w.stack, "POST", path, { ...w.owner, json: { viewDigest: digest } });
    expect([nothing.status, jsonOf(nothing)]).toEqual([409, { error: "nothing_to_make_again" }]);
    const held = await heldWork(w, { accountId: w.owner.accountId, productionId });
    const stale = await send(w.stack, "POST", path, { ...w.owner, json: { viewDigest: "sha256:stale" } });
    expect([stale.status, jsonOf(stale)]).toEqual([409, { error: "view_changed" }]);
    const other = await signIn(w.stack, OTHER_LISTED);
    const foreign = await send(w.stack, "POST", path, { ...other, json: { viewDigest: digest } });
    expect([foreign.status, jsonOf(foreign)]).toEqual([404, { error: "not_found" }]);
    const unknown = await send(w.stack, "POST", againPath(productionId, "not-a-stage"), { ...w.owner, json: { viewDigest: digest } });
    expect([unknown.status, jsonOf(unknown)]).toEqual([404, { error: "not_found" }]);
    const bearer = await send(w.stack, "POST", path, { ...w.owner, authorization: "Bearer agent-token", json: { viewDigest: digest } });
    expect([bearer.status, jsonOf(bearer)]).toEqual([401, { error: "bearer_refused" }]);
    const noCsrf = await send(w.stack, "POST", path, { cookie: w.owner.cookie, json: { viewDigest: digest } });
    expect([noCsrf.status, jsonOf(noCsrf)]).toEqual([403, { error: "csrf_refused" }]);
    const extra = await send(w.stack, "POST", path, { ...w.owner, json: { viewDigest: digest, workId: held.workId } });
    expect([extra.status, jsonOf(extra)]).toEqual([400, { error: "invalid_body" }]);
    expect((await readAgentWork(w.rt.db, { accountId: w.owner.accountId, productionId }, held.workId))?.state).toBe("held");
  });
});
