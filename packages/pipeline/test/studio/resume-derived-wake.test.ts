import { randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { TEST_READINESS } from "../../../../apps/studio/proof/archive-readiness-fixture.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, hostedProductionPath, type Action, type Json, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { prepareStudioActJournal, readStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { loadStudioArtifacts, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { studioArtifactPointerPath, studioDigest, type StudioPerson, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { recompileStudioPlan } from "../../src/hosted/studio/controller.ts";
import { PLAN_ARTIFACT, readStudioPlanPointer } from "../../src/hosted/studio/controller-core.ts";
import { prepareStudioIntentContinuation } from "../../src/hosted/studio/loop.ts";
import { pauseStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { STUDIO_RESUME_HOLD_FORMAT, readStudioResumeAct, readStudioResumeHold, studioResumeActPath, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { seedStudioStarter } from "../../src/hosted/studio/starter.ts";
import { nudgeStudioWork, readStudioAfterWork, readStudioOpenWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { withSimulatedHoldWriterCutover } from "./fixtures/hold-cutover-simulation.ts";
import { runtimeWithFixedReadiness } from "./fixtures/readiness-port.ts";

const NOW = Date.UTC(2026, 10, 20, 12);
const clock = () => NOW;
const ADDRESS = { accountId: "derived-wake-owner", productionId: "derived-wake-film" };
const OWNER: StudioPerson = { kind: "person", accountId: ADDRESS.accountId };
const PLAN_PATH = studioArtifactPointerPath(ADDRESS.accountId, ADDRESS.productionId, PLAN_ARTIFACT);
const allowed = async () => true;

function studioRuntime(db: MemoryStateDatabase): StudioRuntime {
  return withSimulatedHoldWriterCutover(runtimeWithFixedReadiness({
    db, clock, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null,
  }));
}

function wakeRuntime(db: StateDatabase, logs: string[] = []): StudioWorkRuntime {
  return {
    db, clock, maxClockSkewMs: 1_000, workerId: "derived-wake-test", leaseMs: 60_000, releaseKey: studioDigest("release"),
    async stepMedia() { throw new Error("unexpected media step"); },
    async stepGeneration() { throw new Error("unexpected generation step"); },
    async afterWork() { throw new Error("unexpected after-work delivery"); },
    async reconcileUnknown() { throw new Error("unexpected reconciliation"); },
    async settle() { return 0; }, async productions() { return []; },
    log(line) { logs.push(line); },
  };
}

async function starter(): Promise<MemoryStateDatabase> {
  const db = new MemoryStateDatabase();
  await seedStudioStarter(db, ADDRESS, OWNER, { clock });
  await ensureStudioTitle(db, ADDRESS, "A local production");
  await ensureStudioIndexEntry(db, ADDRESS.accountId, ADDRESS.productionId, new Date(NOW).toISOString());
  await db.transaction(async (tx) => tx.set(studioChangeSendReadinessPath(ADDRESS), TEST_READINESS));
  return db;
}

/** Record committed writes and inject a single failure before either durable checkpoint. */
function observed(db: StateDatabase, failFirstPlanWrite = false, failFirstWakeWrite = false): { db: StateDatabase; writes: string[] } {
  const writes: string[] = [];
  let failPlanWrite = failFirstPlanWrite, failWakeWrite = failFirstWakeWrite;
  return {
    writes,
    db: {
      get: db.get.bind(db), listActions: db.listActions.bind(db),
      async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
        const pending: string[] = [];
        const record = (path: string) => {
          if (path === PLAN_PATH && failPlanWrite) {
            failPlanWrite = false;
            throw new Error("injected plan write failure");
          }
          if (path === studioResumeHoldPath(ADDRESS) && failWakeWrite) {
            failWakeWrite = false;
            throw new Error("injected wake completion failure");
          }
          pending.push(path);
        };
        const result = await db.transaction((tx) => body({
          get: tx.get.bind(tx),
          create: (path, value) => { record(path); tx.create(path, value); },
          set: (path, value) => { record(path); tx.set(path, value); },
          delete: (path) => { record(path); tx.delete(path); },
        }));
        writes.push(...pending);
        return result;
      },
    },
  };
}

async function release(db: MemoryStateDatabase) {
  const view = await readStudioResumeView(studioRuntime(db), ADDRESS, OWNER, allowed);
  expect(view.refusal).toBeNull();
  expect(view.items).toContainEqual(expect.objectContaining({ id: "intent:compile", label: "Update the production plan" }));
  await resumeStudioProduction(studioRuntime(db), ADDRESS, OWNER, view, allowed);
  const act = await readStudioResumeAct(db, ADDRESS, view.holdId);
  if (act?.format !== "studio-resume-act-v2" || !act.intent?.compile) throw new Error("reviewed compile missing");
  return { view, act, compile: act.intent.compile };
}

async function reviseScript(db: StateDatabase, broken = false): Promise<void> {
  const script = (await loadStudioArtifacts(db, ADDRESS)).find((artifact) => artifact.artifactId === "script");
  if (!script) throw new Error("starter script missing");
  const content = script.content as Record<string, Json>;
  const lines = content.lines as { id: string; beatId: string; text: string }[];
  const edited = {
    ...content,
    lines: [{ ...lines[0]!, ...(broken ? { beatId: "missing-beat" } : { text: `${lines[0]!.text} A later edit.` }) }, ...lines.slice(1)],
  };
  await writeStudioArtifact(db, { lineage: { from: "human_input" },
    ...ADDRESS, artifactId: "script", type: "script", baseRevision: script.revision,
    content: edited, author: OWNER, origin: "human_edit", summary: "Edit after Resume",
  }, { clock });
}

describe("derived plan update in the Resume wake", () => {
  test("applies only the reviewed plan after Resume and does not compile it twice", async () => {
    const db = await starter();
    await pauseStudioProduction(studioRuntime(db), ADDRESS, OWNER, allowed);
    expect(await readStudioPlanPointer(db, ADDRESS)).toBeNull();
    const wake = observed(db);
    await nudgeStudioWork(wakeRuntime(wake.db), ADDRESS, { budgetMs: 10_000 });
    expect(wake.writes).not.toContain(PLAN_PATH);

    const { act, compile } = await release(db);
    expect(act.journal).toEqual([]);
    expect(act.afterWork).toEqual([]);
    expect(compile.base).toBeNull();
    expect(await readStudioPlanPointer(db, ADDRESS)).toBeNull();
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "pending" });

    await nudgeStudioWork(wakeRuntime(wake.db), ADDRESS, { budgetMs: 10_000 });
    expect(await readStudioPlanPointer(db, ADDRESS)).toMatchObject({ revision: 1, digest: compile.compiledDigest });
    expect(wake.writes.filter((path) => path === PLAN_PATH)).toHaveLength(1);
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "done" });
    await nudgeStudioWork(wakeRuntime(wake.db), ADDRESS, { budgetMs: 10_000 });
    expect(wake.writes.filter((path) => path === PLAN_PATH)).toHaveLength(1);
  });

  test("a failed plan write leaves the wake discoverable for a retry", async () => {
    const db = await starter();
    await pauseStudioProduction(studioRuntime(db), ADDRESS, OWNER, allowed);
    const { compile } = await release(db);
    const wake = observed(db, true);
    await nudgeStudioWork(wakeRuntime(wake.db), ADDRESS, { budgetMs: 10_000 });
    expect(await readStudioPlanPointer(db, ADDRESS)).toBeNull();
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "pending" });
    expect((await readStudioOpenWork(db)).some((entry) => entry.productionId === ADDRESS.productionId)).toBe(true);
    expect(wake.writes).not.toContain(PLAN_PATH);

    await nudgeStudioWork(wakeRuntime(wake.db), ADDRESS, { budgetMs: 10_000 });
    expect(await readStudioPlanPointer(db, ADDRESS)).toMatchObject({ revision: 1, digest: compile.compiledDigest });
    expect(wake.writes.filter((path) => path === PLAN_PATH)).toHaveLength(1);
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "done" });
  });

  test("a crash after the plan commit finishes the wake without another revision", async () => {
    const db = await starter();
    await pauseStudioProduction(studioRuntime(db), ADDRESS, OWNER, allowed);
    const { compile } = await release(db);
    const wake = observed(db, false, true);
    await nudgeStudioWork(wakeRuntime(wake.db), ADDRESS, { budgetMs: 10_000 });
    expect(await readStudioPlanPointer(db, ADDRESS)).toMatchObject({ revision: 1, digest: compile.compiledDigest });
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "pending" });
    expect((await readStudioOpenWork(db)).some((entry) => entry.productionId === ADDRESS.productionId)).toBe(true);
    expect(wake.writes.filter((path) => path === PLAN_PATH)).toHaveLength(1);

    await nudgeStudioWork(wakeRuntime(wake.db), ADDRESS, { budgetMs: 10_000 });
    expect(await readStudioPlanPointer(db, ADDRESS)).toMatchObject({ revision: 1, digest: compile.compiledDigest });
    expect(wake.writes.filter((path) => path === PLAN_PATH)).toHaveLength(1);
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "done" });
  });

  test("a new Pause fences the pending wake and the next Resume reviews it again", async () => {
    const db = await starter();
    await pauseStudioProduction(studioRuntime(db), ADDRESS, OWNER, allowed);
    const first = await release(db);
    await pauseStudioProduction(studioRuntime(db), ADDRESS, OWNER, allowed);
    const wake = observed(db);
    await nudgeStudioWork(wakeRuntime(wake.db), ADDRESS, { budgetMs: 10_000 });
    expect(wake.writes).not.toContain(PLAN_PATH);
    expect(await readStudioPlanPointer(db, ADDRESS)).toBeNull();
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "held" });

    const second = await release(db);
    expect(second.view.holdId).not.toBe(first.view.holdId);
    await nudgeStudioWork(wakeRuntime(wake.db), ADDRESS, { budgetMs: 10_000 });
    expect(await readStudioPlanPointer(db, ADDRESS)).toMatchObject({ revision: 1, digest: second.compile.compiledDigest });
    expect(wake.writes.filter((path) => path === PLAN_PATH)).toHaveLength(1);
  });

  test("Pause winning during compilation fences the old epoch before its plan write", async () => {
    const db = await starter();
    await pauseStudioProduction(studioRuntime(db), ADDRESS, OWNER, allowed);
    const first = await release(db);
    const wake = observed(db);
    let paused = false;
    const racing: StateDatabase = {
      ...wake.db,
      async get<T>(path: string): Promise<T | null> {
        if (path === PLAN_PATH && !paused) {
          paused = true;
          await pauseStudioProduction(studioRuntime(db), ADDRESS, OWNER, allowed);
        }
        return wake.db.get<T>(path);
      },
    };
    await nudgeStudioWork(wakeRuntime(racing), ADDRESS, { budgetMs: 10_000 });
    expect(paused).toBe(true);
    expect(wake.writes).not.toContain(PLAN_PATH);
    expect(await readStudioPlanPointer(db, ADDRESS)).toBeNull();
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "held" });

    const second = await release(db);
    expect(second.view.holdId).not.toBe(first.view.holdId);
    await nudgeStudioWork(wakeRuntime(wake.db), ADDRESS, { budgetMs: 10_000 });
    expect(await readStudioPlanPointer(db, ADDRESS)).toMatchObject({ revision: 1, digest: second.compile.compiledDigest });
    expect(wake.writes.filter((path) => path === PLAN_PATH)).toHaveLength(1);
  });

  test("a changed binding stays pending until the owner reviews the new compile", async () => {
    const db = await starter();
    await pauseStudioProduction(studioRuntime(db), ADDRESS, OWNER, allowed);
    const first = await release(db);
    await reviseScript(db);
    const wake = observed(db), logs: string[] = [];
    await nudgeStudioWork(wakeRuntime(wake.db, logs), ADDRESS, { budgetMs: 10_000 });
    expect(await readStudioPlanPointer(db, ADDRESS)).toBeNull();
    expect(wake.writes).not.toContain(PLAN_PATH);
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "pending" });
    expect((await readStudioOpenWork(db)).some((entry) => entry.productionId === ADDRESS.productionId)).toBe(true);
    expect(logs.some((line) => line.includes("resume plan binding changed"))).toBe(true);

    await pauseStudioProduction(studioRuntime(db), ADDRESS, OWNER, allowed);
    const second = await release(db);
    expect(second.compile.compiledDigest).not.toBe(first.compile.compiledDigest);
    await nudgeStudioWork(wakeRuntime(wake.db), ADDRESS, { budgetMs: 10_000 });
    expect(await readStudioPlanPointer(db, ADDRESS)).toMatchObject({ revision: 1, digest: second.compile.compiledDigest });
    expect(wake.writes.filter((path) => path === PLAN_PATH)).toHaveLength(1);
  });

  test("an unavailable compile binding does not silently finish the wake", async () => {
    const db = await starter();
    await pauseStudioProduction(studioRuntime(db), ADDRESS, OWNER, allowed);
    await release(db);
    await reviseScript(db, true);
    const projection = await prepareStudioIntentContinuation(studioRuntime(db), ADDRESS);
    expect(projection.compiler?.compiledDigest).toBeNull();
    const wake = observed(db);
    await nudgeStudioWork(wakeRuntime(wake.db), ADDRESS, { budgetMs: 10_000 });
    expect(wake.writes).not.toContain(PLAN_PATH);
    expect(await readStudioPlanPointer(db, ADDRESS)).toBeNull();
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "pending" });
    expect((await readStudioOpenWork(db)).some((entry) => entry.productionId === ADDRESS.productionId)).toBe(true);
  });

  test("an already-current later authorized plan makes the old reviewed wake a no-op", async () => {
    const db = await starter();
    await pauseStudioProduction(studioRuntime(db), ADDRESS, OWNER, allowed);
    const { compile } = await release(db);
    await reviseScript(db);
    const later = await recompileStudioPlan(db, ADDRESS, { clock });
    expect(later.changed).toBe(true);
    expect(later.pointer?.digest).not.toBe(compile.compiledDigest);
    const wake = observed(db);
    await nudgeStudioWork(wakeRuntime(wake.db), ADDRESS, { budgetMs: 10_000 });
    expect(await readStudioPlanPointer(db, ADDRESS)).toMatchObject(later.pointer!);
    expect(wake.writes).not.toContain(PLAN_PATH);
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "done" });
  });

  for (const root of ["journal", "afterWork"] as const) {
    test(`the reviewed ${root} continuation carries intent instead of an extra wake compile`, async () => {
      const db = await starter();
      const compiler = (await prepareStudioIntentContinuation(studioRuntime(db), ADDRESS)).compiler;
      if (!compiler?.willChange || !compiler.inputDigest || !compiler.compiledDigest) throw new Error("prospective compile missing");
      const journal: { key: string; tokenId: string }[] = [];
      const afterWork: { actionId: string; tokenId: string; fingerprint: string }[] = [];
      if (root === "journal") {
        journal.push(await db.transaction(async (tx) => {
          const prepared = await prepareStudioActJournal(tx, ADDRESS, NOW, null);
          const token = prepared.append({ kind: "plan_assessed", actionId: "held-assessment" });
          prepared.write();
          return token;
        }));
      } else {
        const actionId = "finished-action", tokenId = randomUUID(), fingerprint = "held-action-fingerprint";
        const action: Action = {
          id: actionId, productionId: ADDRESS.productionId, kind: "test-finished", paid: false, payload: null,
          fingerprint, status: "succeeded", epoch: 1, owner: null, claimId: null, expiresAtMs: null,
          createdAtMs: NOW, updatedAtMs: NOW, result: null,
        };
        afterWork.push({ actionId, tokenId, fingerprint });
        await db.transaction(async (tx) => {
          tx.create(hostedActionPath(ADDRESS.accountId, actionId), action);
          tx.create(`${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/studioWork/afterWork`, {
            format: "studio-after-work-v3", obligations: { [actionId]: { tokenId, fingerprint, dueAtMs: NOW + 60_000, failures: 0, authorizedEpoch: null } },
          });
        });
      }
      const holdId = randomUUID(), at = new Date(NOW).toISOString();
      const release = { previewDigest: studioDigest(`retained ${root}`), at, by: OWNER };
      await db.transaction(async (tx) => {
        tx.set(studioResumeHoldPath(ADDRESS), {
          format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: OWNER, source: { kind: "legacy_archive_entry" },
          state: "released", wake: "pending", release,
        });
        tx.create(studioResumeActPath(ADDRESS, holdId), {
          format: "studio-resume-act-v2", act: "resume", holdId, ...release, approvedHeadroomMicros: 0,
          journal, afterWork, instrumentGates: [], rendererWaits: [], agentWork: [],
          intent: { compile: { base: compiler.pointer, inputDigest: compiler.inputDigest, compiledDigest: compiler.compiledDigest }, start: null, replan: null },
        });
      });
      const wake = observed(db);
      await nudgeStudioWork(wakeRuntime(wake.db), ADDRESS, { budgetMs: 10_000 });
      expect(wake.writes).not.toContain(PLAN_PATH);
      expect(await readStudioPlanPointer(db, ADDRESS)).toBeNull();
      if (root === "journal") expect((await readStudioActJournal(db, ADDRESS))?.entries[journal[0]!.key]?.tokenId).toBe(journal[0]!.tokenId);
      else expect((await readStudioAfterWork(db, ADDRESS))?.obligations[afterWork[0]!.actionId]?.tokenId).toBe(afterWork[0]!.tokenId);
    });
  }
});
