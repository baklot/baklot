import { expect, test } from "bun:test";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import sourceFixture from "../../../../contracts/studio/review-media/valid-source-cut.json";
import type { StudioAgentTask } from "../../../core/src/studio/agent-task.ts";
import { studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import { validateReviewSource } from "../../../core/src/studio/review-media.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, hostedProductionPath, ProductionRepository, type Action, type Json, type Production } from "../../src/hosted/production-state.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { prepareStudioActJournal, readStudioActJournal, type StudioActToken, type StudioJournalAct } from "../../src/hosted/studio/act-journal-store.ts";
import { afterStudioAct, STUDIO_AFTER_ACT_STEPS } from "../../src/hosted/studio/after-act.ts";
import { requestAgentWorkDispatch } from "../../src/hosted/studio/agent-dispatch.ts";
import { setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { loadStudioAgentTasks } from "../../src/hosted/studio/agent-instructions.ts";
import {
  agentWorkIndexPath, agentWorkOpenFits, agentWorkOpenPath, agentWorkPath, closeProductionAgentWork,
  emptyAgentWorkIndex, emptyAgentWorkOpen, readAgentWork, readAgentWorkIndex, readAgentWorkOpen,
} from "../../src/hosted/studio/agent-records.ts";
import { advanceAgentWork, claimAgentWork, holdAgentWork } from "../../src/hosted/studio/agent-work.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { INTENT_UNIT, studioDigest, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, finishStudioGateAction, recompileStudioPlan, startStudioIntent } from "../../src/hosted/studio/controller.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { studioReviewMediaFor } from "../../src/hosted/studio/review-media.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeActPath, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { readStageBinding, studioStageCallPath, studioStageCallsHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { STUDIO_STARTER } from "../../src/hosted/studio/starter.ts";
import type { StudioStageModule } from "../../src/hosted/studio/stages/generic.ts";
import { STUDIO_STAGE_MODULES } from "../../src/hosted/studio/stages/index.ts";
import { readStudioAfterWork, readStudioOpenWork, sweepStudioWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { markStudioOpenWork } from "../../src/hosted/studio/open-work-index.ts";
import { ADDRESS, CLOCK_MS, OWNER, clock, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";

async function append(db: MemoryStateDatabase, act: StudioJournalAct, now = CLOCK_MS): Promise<StudioActToken> {
  return db.transaction(async (tx) => {
    const journal = await prepareStudioActJournal(tx, ADDRESS, now, null);
    const token = journal.append(act);
    journal.write();
    return token;
  });
}

/** Install a timed reader in the in-memory task registry for this test only. */
async function withTimedBrief(run: () => Promise<void>): Promise<void> {
  const tasks = loadStudioAgentTasks() as unknown as { brief: StudioAgentTask };
  const before = tasks.brief;
  tasks.brief = { ...before, reads: before.reads.map((read) => ({ ...read, medium: "video" as const })) };
  try { await run(); } finally { tasks.brief = before; }
}

async function acceptBrief(db: MemoryStateDatabase): Promise<void> {
  const binding = (await readStageBinding(db, ADDRESS, loadStudioStageRegistry().byId.brief)).binding;
  await db.transaction(async (tx) => {
    tx.set(studioStageCallPath(ADDRESS, "brief", "call_continuation_accept"), {
      schemaVersion: 1, id: "call_continuation_accept", productionId: ADDRESS.productionId, stageId: "brief",
      call: "accept", binding, version: 1, noteIds: [], actor: OWNER, createdAt: new Date(CLOCK_MS).toISOString(),
    });
    tx.set(studioStageCallsHeadPath(ADDRESS, "brief"), {
      format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId: "brief", callIds: ["call_continuation_accept"],
    });
  });
}

/** Fill the real account index with valid work in active productions, so pruning cannot hide capacity. */
async function fillAccount(db: MemoryStateDatabase): Promise<readonly string[]> {
  const production = (await db.get<Production>(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)))!;
  const longId = "l".repeat(500), shortId = "s".repeat(ADDRESS.productionId.length);
  const workId = (n: number) => `work_${(n + 1).toString(16).padStart(64, "0")}`;
  const items = Array.from({ length: 671 }, (_, n) => ({ productionId: longId, workId: workId(n) }));
  while (agentWorkOpenFits({ ...emptyAgentWorkOpen(), items: [...items, { productionId: ADDRESS.productionId, workId: workId(items.length) }] })) {
    const next = { productionId: shortId, workId: workId(items.length) };
    if (!agentWorkOpenFits({ ...emptyAgentWorkOpen(), items: [...items, next] })) break;
    items.push(next);
  }
  expect(agentWorkOpenFits({ ...emptyAgentWorkOpen(), items })).toBe(true);
  expect(agentWorkOpenFits({ ...emptyAgentWorkOpen(), items: [...items, { productionId: ADDRESS.productionId, workId: workId(items.length) }] })).toBe(false);
  const works = items.map((item) => studioAgentWorkRecordSchema.parse({
    ...workFixture, ...item, kind: "revise", startedBy: { ...workFixture.startedBy, person: OWNER },
  }));
  for (let offset = 0; offset < works.length; offset += 50) {
    await db.transaction(async (tx) => {
      for (const work of works.slice(offset, offset + 50)) tx.set(agentWorkPath({ accountId: ADDRESS.accountId, productionId: work.productionId }, work.workId), work);
    });
  }
  await db.transaction(async (tx) => {
    for (const productionId of [longId, shortId]) {
      tx.set(hostedProductionPath(ADDRESS.accountId, productionId), { ...production, id: productionId });
      tx.set(agentWorkIndexPath({ accountId: ADDRESS.accountId, productionId }), {
        ...emptyAgentWorkIndex(), open: works.filter((work) => work.productionId === productionId)
          .map(({ workId: id, stageId, kind, executor, state }) => ({ workId: id, stageId, kind, executor, state })),
      });
    }
    tx.set(agentWorkOpenPath(ADDRESS.accountId), { ...emptyAgentWorkOpen(), items });
  });
  return [longId, shortId];
}

async function releaseCapacity(db: MemoryStateDatabase, productionIds: readonly string[]): Promise<void> {
  for (const productionId of productionIds) {
    const address = { accountId: ADDRESS.accountId, productionId };
    const path = hostedProductionPath(address.accountId, address.productionId);
    const production = (await db.get<Production>(path))!;
    await db.transaction(async (tx) => tx.set(path, { ...production, status: "cancelled" }));
    await closeProductionAgentWork(runtimeOver(db, null), address);
  }
}

test("capacity keeps the original journal token and respects its retry deadline", async () => {
  const db = await startedProduction();
  await acceptBrief(db);
  const fillers = await fillAccount(db);
  let now = CLOCK_MS;
  const rt = runtimeOver(db, null, () => now);
  const token = await append(db, { kind: "stage_call", stageId: "brief", callId: "call_continuation_accept" });
  await expect(deliverStudioJournalAct(rt, ADDRESS, token, null)).rejects.toThrow("agent continuation is not fully handed off");
  const deferred = (await readStudioActJournal(db, ADDRESS))!.entries[token.key]!;
  expect(deferred).toMatchObject({ tokenId: token.tokenId, failures: 1, dueAtMs: CLOCK_MS + 60_000 });
  await releaseCapacity(db, fillers);
  await expect(deliverStudioJournalAct(rt, ADDRESS, token, null)).rejects.toThrow("retry not due");
  expect((await readStudioActJournal(db, ADDRESS))!.entries[token.key]).toEqual(deferred);
  now = deferred.dueAtMs;
  expect(await deliverStudioJournalAct(rt, ADDRESS, token, null)).toBe("delivered");
  expect((await readStudioActJournal(db, ADDRESS))?.entries[token.key]).toBeUndefined();
  const open = (await readAgentWorkIndex(db, ADDRESS)).open;
  expect(open.length).toBeGreaterThan(0);
  expect(new Set(open.map((entry) => entry.workId)).size).toBe(open.length);
  expect((await readStudioOpenWork(db)).some((entry) => entry.productionId === ADDRESS.productionId)).toBe(true);
});

test("a pinned queue hands off without waiting for the eager launch response", async () => {
  const db = await startedProduction();
  const base = runtimeOver(db, null);
  await acceptBrief(db);
  await setAgentExecutor(base, ADDRESS, { person: OWNER, executor: "studio", expectedRevision: 0 });
  const token = await append(db, { kind: "stage_call", stageId: "brief", callId: "call_continuation_accept" });
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const rt: StudioRuntime = {
    ...base, workDispatcher: {
      async dispatch(_address, permit) {
        await permit.authorize();
        entered.resolve();
        await release.promise;
        throw new Error("launch response lost");
      }
    }
  };
  try {
    const delivery = deliverStudioJournalAct(rt, ADDRESS, token, null);
    await entered.promise;
    expect(await delivery).toBe("delivered");
    expect((await readStudioActJournal(db, ADDRESS))?.entries[token.key]).toBeUndefined();
    expect((await readAgentWorkIndex(db, ADDRESS)).open.some((item) => item.state === "queued")).toBe(true);
    expect((await readStudioOpenWork(db)).some((entry) => entry.productionId === ADDRESS.productionId)).toBe(true);
  } finally {
    release.resolve();
  }
}, 10_000);

test("an unfinished agent batch retains and retries the same accepted act", async () => {
  const db = await startedProduction();
  const original = STUDIO_STARTER.documents.find((doc) => doc.type === "shot-contract")!.content as Record<string, Json>;
  let lastId = "";
  for (let n = 0; n < 64; n++) {
    const id = `CONTINUATION-${String(n).padStart(3, "0")}`;
    lastId = id;
    await writeStudioArtifact(db, { lineage: { from: "human_input" },
      ...ADDRESS, artifactId: `shot-contract/${id}`, type: "shot-contract", baseRevision: null,
      content: { ...original, id, ordinal: n + 6 }, author: OWNER, origin: "human_edit", summary: "Add a shot"
    }, { clock });
  }
  expect((await recompileStudioPlan(db, ADDRESS, { clock })).failures).toEqual([]);
  await startStudioIntent(db, ADDRESS, { clock });
  const options = { clock, maxClockSkewMs: 1_000 };
  const gate = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "instrument" }, { ...options, release: STUDIO_GATE_RELEASE() });
  const lease = await new ProductionRepository(db, ADDRESS.accountId, options).claim(ADDRESS.productionId, gate.action.id, gate.production.revision, "test", "continuation-gate", 60_000);
  if (!lease) throw new Error("instrument claim failed");
  await finishStudioGateAction(db, ADDRESS, {
    lease, expectedRevision: gate.production.revision,
    outcome: { result: "pass", evidenceId: "continuation-gate", instrumentAvailable: true, detail: "Fixture" }
  }, options);
  const token = await append(db, { kind: "version", stageId: "shot-plan", artifactId: `shot-contract/${lastId}`, revision: 1 });
  let now = CLOCK_MS;
  const rt = runtimeOver(db, null, () => now);
  await expect(deliverStudioJournalAct(rt, ADDRESS, token, null)).rejects.toThrow("agent continuation is not fully handed off");
  const first = (await readAgentWorkIndex(db, ADDRESS)).open.map((entry) => entry.workId);
  expect(first.length).toBeGreaterThan(0);
  expect(first.length).toBeLessThan(64);
  for (let attempt = 0; attempt < 8; attempt++) {
    const saved = (await readStudioActJournal(db, ADDRESS))?.entries[token.key];
    if (!saved) break;
    expect(saved.tokenId).toBe(token.tokenId);
    now = saved.dueAtMs;
    try { await deliverStudioJournalAct(rt, ADDRESS, token, null); }
    catch (error) { expect(String(error)).toContain("agent continuation is not fully handed off"); }
  }
  expect((await readStudioActJournal(db, ADDRESS))?.entries[token.key]).toBeUndefined();
  const final = (await readAgentWorkIndex(db, ADDRESS)).open.map((entry) => entry.workId);
  expect(final.length).toBeGreaterThan(first.length);
  expect(new Set(final).size).toBe(final.length);
  expect(first.every((id) => final.includes(id))).toBe(true);
  expect((await readAgentWorkOpen(db, ADDRESS.accountId)).items.filter((item) => item.productionId === ADDRESS.productionId)).toHaveLength(final.length);
});

test("text-only reads do not require or request a review copy", async () => {
  const db = await startedProduction();
  let sourceCalls = 0;
  const rt: StudioRuntime = {
    ...runtimeOver(db, null), agentReviewSource: async () => {
      sourceCalls++;
      return { kind: "waiting" };
    }
  };
  const token = await append(db, { kind: "version", stageId: "brief", artifactId: "brief", revision: 1 });
  expect(await deliverStudioJournalAct(rt, ADDRESS, token, null)).toBe("delivered");
  expect(sourceCalls).toBe(0);
  expect((await readStudioActJournal(db, ADDRESS))?.entries[token.key]).toBeUndefined();
});

test("a media event with no selected consumer can finish without inventing one", async () => {
  const db = await startedProduction();
  let sourceCalls = 0;
  const rt: StudioRuntime = {
    ...runtimeOver(db, null), agentReviewSource: async () => {
      sourceCalls++;
      return { kind: "waiting" };
    }
  };
  const token = await append(db, { kind: "media_ready", stageId: "brief", version: 1 });
  expect(await deliverStudioJournalAct(rt, ADDRESS, token, null)).toBe("delivered");
  expect(sourceCalls).toBe(0);
  expect((await readStudioActJournal(db, ADDRESS))?.entries[token.key]).toBeUndefined();
});

test("a refused copy preparation is not an acknowledgement and the original token can retry", async () => withTimedBrief(async () => {
  const db = await startedProduction();
  const brief = (await readStudioArtifact(db, { ...ADDRESS, artifactId: "brief" }))!;
  const source = validateReviewSource({
    ...sourceFixture, productionId: ADDRESS.productionId, stageId: "brief", version: 1,
    programs: [{ key: "DEFAULT_MEDIA", digest: brief.revision.digest, mediaType: "video/mp4" }],
  });
  if (!source.valid) throw new Error("invalid copy source fixture");
  const stages = STUDIO_STAGE_MODULES as unknown as { brief: StudioStageModule };
  const before = stages.brief;
  stages.brief = { ...before, reviewSource: async () => source.value };
  try {
    let now = CLOCK_MS, waiting = true;
    const rt: StudioRuntime = {
      ...runtimeOver(db, null, () => now),
      // Missing staging makes the real request path record a retryable refusal.
      media: { store: {} } as unknown as NonNullable<StudioRuntime["media"]>,
      agentReviewSource: async (_runtime, _address, input) =>
        waiting && input.stageId === "brief" ? { kind: "waiting" } : { kind: "no_source" },
    };
    const token = await append(db, { kind: "version", stageId: "brief", artifactId: "brief", revision: 1 });
    await expect(deliverStudioJournalAct(rt, ADDRESS, token, null)).rejects.toThrow("review source staging unavailable");
    const saved = (await readStudioActJournal(db, ADDRESS))!.entries[token.key]!;
    expect(saved).toMatchObject({ tokenId: token.tokenId, failures: 1, dueAtMs: CLOCK_MS + 60_000 });
    expect((await studioReviewMediaFor(db, ADDRESS, "brief", 1))?.state).toMatchObject({
      state: "failed", failure: { code: "worker_unavailable" },
    });
    now = saved.dueAtMs;
    await expect(deliverStudioJournalAct(rt, ADDRESS, token, null)).rejects.toThrow("review source staging unavailable");
    const retried = (await readStudioActJournal(db, ADDRESS))!.entries[token.key]!;
    expect(retried).toMatchObject({ tokenId: token.tokenId, failures: 2, dueAtMs: now + 120_000 });
    waiting = false;
    now = retried.dueAtMs;
    expect(await deliverStudioJournalAct(rt, ADDRESS, token, null)).toBe("delivered");
    expect((await readStudioActJournal(db, ADDRESS))?.entries[token.key]).toBeUndefined();
  } finally { stages.brief = before; }
}));

test("an unconfirmed media signal remains journaled until its exact source becomes ready", async () => withTimedBrief(async () => {
  const db = await startedProduction();
  let now = CLOCK_MS, ready = false;
  const rt: StudioRuntime = {
    ...runtimeOver(db, null, () => now),
    agentReviewSource: async (_runtime, _address, input) => input.stageId !== "brief" ? { kind: "no_source" }
      : ready ? { kind: "ready", version: 1, reviewMediaId: `rm_${"a".repeat(40)}`, sourceDigest: studioDigest("copy") }
        : { kind: "waiting" },
  };
  const token = await append(db, { kind: "media_ready", stageId: "brief", version: 1 });
  await expect(deliverStudioJournalAct(rt, ADDRESS, token, null)).rejects.toThrow("review media event is not confirmed");
  const saved = (await readStudioActJournal(db, ADDRESS))!.entries[token.key]!;
  expect(saved).toMatchObject({ tokenId: token.tokenId, failures: 1, dueAtMs: CLOCK_MS + 60_000 });
  ready = true;
  now = saved.dueAtMs;
  expect(await deliverStudioJournalAct(rt, ADDRESS, token, null)).toBe("delivered");
  expect((await readStudioActJournal(db, ADDRESS))?.entries[token.key]).toBeUndefined();
}));

test("a failed copy is not a completed media handoff", async () => withTimedBrief(async () => {
  const db = await startedProduction();
  let now = CLOCK_MS, failed = true;
  const rt: StudioRuntime = {
    ...runtimeOver(db, null, () => now),
    agentReviewSource: async (_runtime, _address, input) => input.stageId !== "brief" ? { kind: "no_source" }
      : failed ? { kind: "failed", version: 1, reviewMediaId: `rm_${"a".repeat(40)}`, code: "source_unreadable" }
        : { kind: "ready", version: 1, reviewMediaId: `rm_${"a".repeat(40)}`, sourceDigest: studioDigest("copy") },
  };
  const token = await append(db, { kind: "media_ready", stageId: "brief", version: 1 });
  await expect(deliverStudioJournalAct(rt, ADDRESS, token, null)).rejects.toThrow("review copy failed");
  const saved = (await readStudioActJournal(db, ADDRESS))!.entries[token.key]!;
  expect(saved).toMatchObject({ tokenId: token.tokenId, failures: 1, dueAtMs: CLOCK_MS + 60_000 });
  failed = false;
  now = saved.dueAtMs;
  expect(await deliverStudioJournalAct(rt, ADDRESS, token, null)).toBe("delivered");
  expect((await readStudioActJournal(db, ADDRESS))?.entries[token.key]).toBeUndefined();
}));

test("a newer current binding proves an unconfirmed media signal superseded", async () => withTimedBrief(async () => {
  const db = await startedProduction();
  const brief = (await readStudioArtifact(db, { ...ADDRESS, artifactId: "brief" }))!;
  await writeStudioArtifact(db, { lineage: { from: "human_input" },
    ...ADDRESS, artifactId: "brief", type: "brief", baseRevision: 1,
    content: brief.content, author: OWNER, origin: "human_edit", summary: "Replace the brief"
  }, { clock });
  const token = await append(db, { kind: "media_ready", stageId: "brief", version: 1 });
  const rt: StudioRuntime = { ...runtimeOver(db, null), agentReviewSource: async () => ({ kind: "waiting" }) };
  expect(await deliverStudioJournalAct(rt, ADDRESS, token, null)).toBe("delivered");
  expect((await readStudioActJournal(db, ADDRESS))?.entries[token.key]).toBeUndefined();
}));

test("a media requeue lost before launch is owned by the ordinary queue rail", async () => withTimedBrief(async () => {
  const db = await startedProduction();
  const base = runtimeOver(db, null);
  const tasks = loadStudioAgentTasks();
  const taskFor = (stage: keyof typeof tasks) => stage === "brief" ? tasks[stage] : null;
  const reviewSource: NonNullable<StudioRuntime["agentReviewSource"]> = async (_runtime, _address, input) =>
    input.stageId === "brief" ? { kind: "ready", version: 1, reviewMediaId: `rm_${"a".repeat(40)}`, sourceDigest: studioDigest("copy") } : { kind: "no_source" };
  const initial = await advanceAgentWork(base, ADDRESS, { kind: "version", stageId: "brief", artifactId: "brief", revision: 1 }, taskFor, { reviewSource });
  expect(initial.workIds).toHaveLength(1);
  const id = initial.workIds[0]!;
  const claimed = await claimAgentWork(base, ADDRESS, { workId: id, owner: "assistant:one", taskFor });
  if (!claimed?.lease) throw new Error("read was not claimed");
  await holdAgentWork(base, ADDRESS, {
    workId: id, lease: claimed.lease, reason: "binding_unavailable", detail: "review copy",
    media: { stageId: "brief", version: 1, failure: null }
  });
  await setAgentExecutor(base, ADDRESS, { person: OWNER, executor: "studio", expectedRevision: 0 });
  const event = { kind: "media_ready", stageId: "brief", version: 1 } as const;
  const token = await append(db, event);
  const journalRevision = (await readStudioOpenWork(db)).find((entry) => entry.productionId === ADDRESS.productionId)!.revision;
  const requeued = await advanceAgentWork(base, ADDRESS, event, taskFor, { reviewSource }, null);
  expect(requeued.workIds).toContain(id);
  expect(requeued.durablyQueued).toBe(true);
  expect((await readAgentWork(db, ADDRESS, id))?.state).toBe("queued");
  const requeueRevision = (await readStudioOpenWork(db)).find((entry) => entry.productionId === ADDRESS.productionId)!.revision;
  expect(requeueRevision).toBeGreaterThan(journalRevision);
  const unrelated = await advanceAgentWork(base, ADDRESS,
    { kind: "version", stageId: "pages", artifactId: "script", revision: 1 },
    (stage) => stage === "pages" ? tasks[stage] : null);
  expect(unrelated.workIds).toHaveLength(1);
  // Simulate process loss here: no eager launch has been called.
  let launches = 0;
  const restarted: StudioRuntime = {
    ...base, agentReviewSource: reviewSource, workDispatcher: {
      async dispatch(_address, permit) {
        await permit.authorize();
        launches++;
      }
    }
  };
  expect(await deliverStudioJournalAct(restarted, ADDRESS, token, null)).toBe("delivered");
  expect(launches).toBe(0);
  const sweep: StudioWorkRuntime = {
    db, clock, maxClockSkewMs: 1_000, workerId: "continuation-sweep", leaseMs: 60_000, releaseKey: studioDigest("release"),
    async stepMedia() { return "nothing"; }, async stepGeneration() { return "nothing"; },
    async afterWork(address, actionId, epoch) { return afterStudioAct(restarted, address, { kind: "action_finished", actionId }, epoch); },
    async dispatchAgentWork(address, epoch) { return requestAgentWorkDispatch(restarted, address, epoch); },
    async reconcileUnknown() { return "held"; }, async settle() { return 0; }, async productions() { return []; }, log() { },
  };
  await sweepStudioWork(sweep, { budgetMs: 45_000 });
  expect(launches).toBe(1);
  expect((await readAgentWork(db, ADDRESS, id))?.state).toBe("queued");
  expect((await readAgentWork(db, ADDRESS, unrelated.workIds[0]!))?.state).toBe("queued");
  expect((await readStudioOpenWork(db)).some((entry) => entry.productionId === ADDRESS.productionId)).toBe(true);
}));

test("a stopped old-epoch delivery leaves its token, deadline and failure count unchanged", async () => {
  const db = new MemoryStateDatabase();
  const token = await append(db, { kind: "version", stageId: "brief", artifactId: "brief", revision: 1 });
  const before = (await readStudioActJournal(db, ADDRESS))!.entries[token.key]!;
  const holdId = "11111111-1111-4111-8111-111111111111";
  const held = {
    format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: new Date(CLOCK_MS).toISOString(), archivedBy: OWNER,
    source: { kind: "legacy_archive_entry" }, state: "held"
  } as const;
  const released = { ...held, state: "released", release: { previewDigest: studioDigest("reviewed"), at: new Date(CLOCK_MS).toISOString(), by: OWNER }, wake: "done" } as const;
  await db.transaction(async (tx) => tx.set(studioResumeHoldPath(ADDRESS), held));
  expect(await deliverStudioJournalAct(runtimeOver(db, null), ADDRESS, token, null)).toBe("stopped");
  expect((await readStudioActJournal(db, ADDRESS))!.entries[token.key]).toEqual(before);
  await db.transaction(async (tx) => {
    tx.set(studioResumeHoldPath(ADDRESS), released);
    tx.set(studioResumeActPath(ADDRESS, holdId), {
      format: "studio-resume-act-v2", act: "resume", holdId, ...released.release,
      approvedHeadroomMicros: 0, journal: [token], afterWork: [], instrumentGates: [], rendererWaits: [], agentWork: [],
    });
  });
  expect(await deliverStudioJournalAct(runtimeOver(db, null), ADDRESS, token, null)).toBe("stopped");
  expect((await readStudioActJournal(db, ADDRESS))!.entries[token.key]).toEqual(before);
  const steps = STUDIO_AFTER_ACT_STEPS as unknown as Array<(typeof STUDIO_AFTER_ACT_STEPS)[number]>;
  const original = steps.splice(0);
  steps.push({ name: "intent", run: async () => { } });
  try {
    expect(await deliverStudioJournalAct(runtimeOver(db, null), ADDRESS, token, holdId)).toBe("delivered");
    expect((await readStudioActJournal(db, ADDRESS))?.entries[token.key]).toBeUndefined();
  } finally { steps.splice(0, steps.length, ...original); }
});

test("a hold cycle during delivery cannot acknowledge or back off the old epoch", async () => {
  const db = new MemoryStateDatabase();
  const token = await append(db, { kind: "version", stageId: "brief", artifactId: "brief", revision: 1 });
  const before = (await readStudioActJournal(db, ADDRESS))!.entries[token.key]!;
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const steps = STUDIO_AFTER_ACT_STEPS as unknown as Array<(typeof STUDIO_AFTER_ACT_STEPS)[number]>;
  const original = steps.splice(0);
  steps.push({ name: "intent", run: async () => { entered.resolve(); await resume.promise; } });
  const holdId = "33333333-3333-4333-8333-333333333333";
  const held = {
    format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: new Date(CLOCK_MS).toISOString(), archivedBy: OWNER,
    source: { kind: "legacy_archive_entry" }, state: "held"
  } as const;
  const released = { ...held, state: "released", release: { previewDigest: studioDigest("reviewed"), at: new Date(CLOCK_MS).toISOString(), by: OWNER }, wake: "done" } as const;
  try {
    const pending = deliverStudioJournalAct(runtimeOver(db, null), ADDRESS, token, null);
    await entered.promise;
    await db.transaction(async (tx) => tx.set(studioResumeHoldPath(ADDRESS), held));
    await db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(ADDRESS), released);
      tx.set(studioResumeActPath(ADDRESS, holdId), {
        format: "studio-resume-act-v2", act: "resume", holdId, ...released.release,
        approvedHeadroomMicros: 0, journal: [token], afterWork: [], instrumentGates: [], rendererWaits: [], agentWork: [],
      });
    });
    resume.resolve();
    expect(await pending).toBe("stopped");
    expect((await readStudioActJournal(db, ADDRESS))!.entries[token.key]).toEqual(before);
    expect(await deliverStudioJournalAct(runtimeOver(db, null), ADDRESS, token, holdId)).toBe("delivered");
    expect((await readStudioActJournal(db, ADDRESS))?.entries[token.key]).toBeUndefined();
  } finally {
    resume.resolve();
    steps.splice(0, steps.length, ...original);
  }
});

test("after-work failure retains its exact obligation until the retry succeeds", async () => {
  const db = await startedProduction();
  let now = CLOCK_MS, failures = true, attempts = 0;
  const runtime = runtimeOver(db, null, () => now);
  const action: Action = {
    id: "continuation-finished", productionId: ADDRESS.productionId, kind: "studio.media", paid: false,
    payload: null, fingerprint: "continuation-finished", status: "succeeded", epoch: 1,
    owner: null, claimId: null, expiresAtMs: null, createdAtMs: now, updatedAtMs: now, result: null,
  };
  const tokenId = "22222222-2222-4222-8222-222222222222";
  await db.transaction(async (tx) => {
    await markStudioOpenWork(tx, ADDRESS, now);
    tx.set(hostedActionPath(ADDRESS.accountId, action.id), action);
    tx.set(`${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/studioWork/afterWork`, {
      format: "studio-after-work-v3", obligations: { [action.id]: { tokenId, dueAtMs: now, failures: 0 } },
    });
  });
  const sweep: StudioWorkRuntime = {
    db, clock: () => now, maxClockSkewMs: 1_000, workerId: "after-work-sweep", leaseMs: 60_000, releaseKey: studioDigest("release"),
    async stepMedia() { return "nothing"; }, async stepGeneration() { return "nothing"; },
    async afterWork(address, actionId, epoch) { return afterStudioAct(runtime, address, { kind: "action_finished", actionId }, epoch); },
    async reconcileUnknown() { return "held"; }, async settle() { return 0; }, async productions() { return []; }, log() { },
  };
  const steps = STUDIO_AFTER_ACT_STEPS as unknown as Array<(typeof STUDIO_AFTER_ACT_STEPS)[number]>;
  const original = steps.splice(0);
  steps.push({ name: "intent", run: async () => { attempts++; if (failures) throw new Error("continuation refused"); } });
  try {
    await sweepStudioWork(sweep, { budgetMs: 45_000 });
    const deferred = (await readStudioAfterWork(db, ADDRESS))!.obligations[action.id]!;
    expect(deferred).toEqual({ tokenId, dueAtMs: CLOCK_MS + 60_000, failures: 1 });
    failures = false;
    await sweepStudioWork(sweep, { budgetMs: 45_000 });
    expect(attempts).toBe(1);
    expect((await readStudioAfterWork(db, ADDRESS))!.obligations[action.id]).toEqual(deferred);
    now = deferred.dueAtMs;
    await sweepStudioWork(sweep, { budgetMs: 45_000 });
    expect(attempts).toBe(2);
    expect((await readStudioAfterWork(db, ADDRESS))?.obligations[action.id]).toBeUndefined();
  } finally { steps.splice(0, steps.length, ...original); }
});

test("overlapping failures cannot advance the same journal backoff twice", async () => {
  const db = new MemoryStateDatabase();
  let now = CLOCK_MS, attempts = 0, failing = true;
  const rt = runtimeOver(db, null, () => now);
  const token = await append(db, { kind: "version", stageId: "brief", artifactId: "brief", revision: 1 });
  const bothEntered = Promise.withResolvers<void>();
  const steps = STUDIO_AFTER_ACT_STEPS as unknown as Array<(typeof STUDIO_AFTER_ACT_STEPS)[number]>;
  const original = steps.splice(0);
  steps.push({
    name: "intent", run: async () => {
      if (!failing) return;
      attempts++;
      if (attempts === 2) bothEntered.resolve();
      await bothEntered.promise;
      throw new Error("temporary refusal");
    }
  });
  try {
    const outcomes = await Promise.allSettled([
      deliverStudioJournalAct(rt, ADDRESS, token, null),
      deliverStudioJournalAct(rt, ADDRESS, token, null),
    ]);
    expect(outcomes.every((outcome) => outcome.status === "rejected")).toBe(true);
    const saved = (await readStudioActJournal(db, ADDRESS))!.entries[token.key]!;
    expect(saved).toMatchObject({ tokenId: token.tokenId, failures: 1, dueAtMs: CLOCK_MS + 60_000 });
    failing = false;
    now = saved.dueAtMs;
    expect(await deliverStudioJournalAct(rt, ADDRESS, token, null)).toBe("delivered");
    expect((await readStudioActJournal(db, ADDRESS))?.entries[token.key]).toBeUndefined();
  } finally { steps.splice(0, steps.length, ...original); }
});
