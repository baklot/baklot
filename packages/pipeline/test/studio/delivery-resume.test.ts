import { describe, expect, test } from "bun:test";
import { TEST_READINESS } from "../../../../apps/studio/proof/archive-readiness-fixture.ts";
import { acceptDeliveryFixtureStage, seedDeliveryCut, writeDeliveryFixtureSpecifications } from "../../../../apps/studio/proof/fixtures/delivery-production.ts";
import { hostedProductionPath, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { studioActJournalPath } from "../../src/hosted/studio/act-journal-store.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { studioDigest, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { studioMastersStart } from "../../src/hosted/studio/delivery/masters.ts";
import { resumeStudioDeliveryWork } from "../../src/hosted/studio/delivery/resume.ts";
import { advanceStudioDeliveryWork, readLatestStudioDeliveryWork } from "../../src/hosted/studio/delivery/work.ts";
import { studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { pauseStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { readStudioResumeHold } from "../../src/hosted/studio/resume-hold.ts";
import { nudgeStudioWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { withSimulatedHoldWriterCutover } from "./fixtures/hold-cutover-simulation.ts";
import { studioRuntime } from "./fixtures/l-prod-world.ts";
import { ACCOUNT, ADDRESS, clock, ownMedia, person } from "./fixtures/produce-flow.ts";

const owner = person(ACCOUNT);
const allow = async () => true;
const root = hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId);
const headPath = `${root}/deliveryWork/head`;
const recordPath = (id: string) => `${headPath}/records/${id}`;
const resumePath = (holdId: string) => `${root}/deliveryWork/resume-${holdId}`;

async function readyMasters() {
  const world = await seedDeliveryCut();
  for (const stage of ["picture", "mix", "titles-captions"] as const) await acceptDeliveryFixtureStage(world, stage);
  for (const [artifactId, mediaType, sources] of [
    ["program-mix", "audio/wav", ["edit-decision", "mix"]],
    ["finished-cut", "video/mp4", ["edit-decision", "picture-treatment", "titles", "program-mix"]],
  ] as const) {
    const state = (await readStudioProductionView(world.db, ADDRESS, world.release)).state;
    const binding = studioArtifactInputDigest(state, artifactId);
    if (!binding.ok) throw new Error(`${artifactId}: ${binding.reasons.join("; ")}`);
    const inputs = sources.map((id) => {
      const item = state.artifacts.get(id);
      if (!item) throw new Error(`${artifactId} needs ${id}`);
      return { artifactId: id, revision: item.revision, digest: item.digest };
    });
    const digest = studioDigest({ fixture: artifactId });
    await ownMedia(world.db, digest, mediaType);
    const previous = await readStudioArtifact(world.db, { ...ADDRESS, artifactId });
    await writeStudioArtifact(world.db, { ...ADDRESS, artifactId, type: artifactId, baseRevision: previous?.revision.revision ?? null,
      content: null, digest, author: { kind: "system", component: "delivery-resume-test" }, origin: "transform", inputs, inputDigest: binding.digest,
      summary: "Fixture program" }, { clock });
  }
  await writeDeliveryFixtureSpecifications(world);
  await acceptDeliveryFixtureStage(world, "master-spec");
  // This in-memory upstream fixture does not settle its fake provider calls or drain their continuations.
  // Start the delivery exercise with those unrelated simulated operations absent.
  await world.db.transaction(async (tx) => {
    const paths = [`${root}/accounting/budget`, `${root}/stationBudgets/sources`, `${root}/stationBudgets/takes`];
    const budgets = await Promise.all(paths.map((path) => tx.get<Record<string, unknown>>(path)));
    for (const [index, budget] of budgets.entries()) if (budget) tx.set(paths[index]!, { ...budget, reservedMicros: 0 });
    tx.delete(`${root}/operationLedger/head`);
    tx.set(studioChangeSendReadinessPath(ADDRESS), TEST_READINESS);
    tx.delete(studioActJournalPath(ADDRESS));
    tx.delete(`${root}/studioWork/afterWork`);
  });
  const launches: string[] = [];
  const rt: StudioRuntime = withSimulatedHoldWriterCutover({ ...studioRuntime(world.db, world.release),
    delivery: { jobs: { start: async ({ workId }) => { launches.push(workId); return true; } }, tool: null, signer: null },
  });
  const candidate = await studioMastersStart(rt, ADDRESS);
  if (!candidate) throw new Error("fixture has no masters candidate");
  return { ...world, rt, launches, candidate };
}

function wakeRuntime(rt: StudioRuntime, logs: string[] = []): StudioWorkRuntime {
  return {
    db: rt.db, clock, maxClockSkewMs: rt.maxClockSkewMs, workerId: "delivery-resume-test", leaseMs: 60_000, releaseKey: studioDigest("release"),
    async stepMedia() { throw new Error("unexpected media step"); },
    async stepGeneration() { throw new Error("unexpected generation step"); },
    async afterWork() { throw new Error("unexpected after-work delivery"); },
    async reconcileUnknown() { throw new Error("unexpected reconciliation"); },
    async settle() { return 0; }, async productions() { return []; },
    resumeDelivery: (address, holdId) => resumeStudioDeliveryWork(rt, address, holdId),
    log(line) { logs.push(line); },
  } as StudioWorkRuntime;
}

async function queuedAndPaused() {
  const world = await readyMasters();
  const [oldId] = await advanceStudioDeliveryWork(world.rt, ADDRESS, { kind: "state", cause: "before-pause", person: owner });
  if (!oldId) throw new Error("fixture did not queue masters");
  await pauseStudioProduction(world.rt, ADDRESS, owner, allow);
  return { ...world, oldId };
}

describe("delivery Resume hand-off", () => {
  test("Resume lists the stopped masters and its wake queues them under the hold epoch", async () => {
    const { db, rt, candidate, oldId, launches } = await queuedAndPaused();
    const view = await readStudioResumeView(rt, ADDRESS, owner, allow);
    expect(view.refusal).toBeNull();
    expect(view.items).toContainEqual({ id: "delivery:masters", kind: "continuation", label: "Master format: make the masters", availability: "ready", cost: "no_studio_charge" });
    await resumeStudioProduction(rt, ADDRESS, owner, view, allow);
    expect(await db.get(resumePath(view.holdId))).toEqual({ format: "studio-delivery-resume-v1", holdId: view.holdId,
      previewDigest: view.previewDigest, entries: [{ kind: "masters", inputDigest: candidate.inputDigest, prior: oldId }] });
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "pending" });
    await nudgeStudioWork(wakeRuntime(rt), ADDRESS, { budgetMs: 10_000 });
    const next = await readLatestStudioDeliveryWork(db, ADDRESS, "masters");
    expect(next).toMatchObject({ state: "queued", epoch: view.holdId, attempt: 2, startedBy: { kind: "resume", id: view.holdId, person: owner } });
    expect(next?.workId).not.toBe(oldId);
    expect(await db.get(recordPath(oldId))).toMatchObject({ state: "superseded" });
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "done" });
    expect(launches).toEqual([oldId, next!.workId]);
    const head = await db.get(headPath);
    await nudgeStudioWork(wakeRuntime(rt), ADDRESS, { budgetMs: 10_000 });
    expect(await db.get(headPath)).toEqual(head);
    expect(launches).toEqual([oldId, next!.workId]);
  }, 75_000);

  test("a delivery record that moves between preview and Resume refuses preview_changed", async () => {
    const { db, rt, oldId } = await queuedAndPaused();
    const view = await readStudioResumeView(rt, ADDRESS, owner, allow);
    const old = await db.get<Record<string, unknown>>(recordPath(oldId));
    if (!old) throw new Error("missing queued record");
    let armed = false, injected = false;
    const raced: StateDatabase = {
      get: <T>(path: string) => db.get<T>(path),
      listActions: (account, production) => db.listActions(account, production),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        async get<V>(path: string) {
          const value = await tx.get<V>(path);
          if (armed && !injected && path === recordPath(oldId)) {
            injected = true;
            return { ...old, updatedAt: new Date(clock() + 1).toISOString() } as V;
          }
          return value;
        },
        create: tx.create.bind(tx), set: tx.set.bind(tx), delete: tx.delete.bind(tx),
      })),
    };
    await expect(resumeStudioProduction({ ...rt, db: raced }, ADDRESS, owner, view, async () => { armed = true; return true; })).rejects.toMatchObject({ code: "preview_changed" });
    expect(injected).toBe(true);
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "held" });
    expect(await db.get(resumePath(view.holdId))).toBeNull();
    expect(await resumeStudioProduction(rt, ADDRESS, owner, view, allow)).toMatchObject({ changed: true });
  }, 75_000);
});
