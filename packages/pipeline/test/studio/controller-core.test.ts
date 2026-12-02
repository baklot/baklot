import { describe, expect, test } from "bun:test";
import type { Principal } from "../../../core/src/studio/common.ts";
import { loadStudioArtifacts, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { commitStudioTransition, loadStudioRun, readStudioHead, studioProduction, StudioControllerRefused, type StudioCommit } from "../../src/hosted/studio/controller-core.ts";
import { enqueueStudioGateAction, recompileStudioPlan, replanStudioProduction, startStudioIntent } from "../../src/hosted/studio/controller.ts";
import {
  AUDIO_UNIT,
  CUT_UNIT,
  DELIVER_UNIT,
  INTENT_UNIT,
  STUDIO_UNIT_GATES,
  shotUnit,
  passageUnit,
  bridgeUnit,
  studioReviewChallengePath,
  studioReviewConsumedPath,
  studioReviewDecisionPath,
  studioReviewHeadPath,
  studioReviewVersionPath,
  studioReviewVersionStatePath,
  studioHeadPath,
  studioProductionScope,
  studioSubjectKey,
  studioUnitOf,
  type StudioRunValue,
} from "../../src/hosted/studio/contract.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { STUDIO_GATE_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { ProductionRepository, StateConflict, hostedAccountKey, hostedActionPath, hostedProductionPath, type Action, type Json, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { loadHistory } from "../../src/hosted/state-history.ts";
import { F1_PRODUCTION_ID, f1Artifacts, f1Documents, f1Policy, f1Release } from "./fixtures/synthetic-production.ts";
import { placeF1Fixture } from "./fixtures/fixture-placement.ts";

/** Phase C3 slice P0b: the shared fence of the studio controller, and the unit and review-path helpers, on fixture F1. */

const ACCOUNT = "f1-account";
const PRODUCTION = F1_PRODUCTION_ID;
const ADDRESS = { accountId: ACCOUNT, productionId: PRODUCTION };
const BUDGET = 5_000_000;
const CLOCK_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
const clock = () => CLOCK_MS;
const SKEW_MS = 1_000;
const LEASE_MS = 60_000;
const OPTIONS = { clock, maxClockSkewMs: SKEW_MS };
const RELEASE = f1Release();
const GATE = { ...OPTIONS, release: RELEASE };
const PERSON: Principal = { kind: "person", accountId: "f1-owner" };
const PLAN_GATE = { unit: INTENT_UNIT, gate: "plan" as const, authority: "instrument" as const };

/** Commissions F1 and writes its contract documents and series state. Nothing is compiled yet. */
async function seedF1(db: StateDatabase): Promise<void> {
  await commissionStudioProduction(db, { accountId: ACCOUNT, productionId: PRODUCTION, budgetLimitMicros: BUDGET, policy: f1Policy() }, { clock });
  await placeF1Fixture(db, ADDRESS, PERSON, clock);
  for (const doc of f1Documents()) {
    await writeStudioArtifact(
      db,
      { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content: doc.content, author: PERSON, origin: "human_edit", summary: `F1 ${doc.artifactId}`, lineage: { from: "seed" } },
      { clock },
    );
  }
  const series = f1Artifacts().find((artifact) => artifact.type === "series-state");
  await writeStudioArtifact(
    db,
    { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "series-state", type: "series-state", baseRevision: null, content: series!.content, author: PERSON, origin: "human_edit", summary: "F1 series state", lineage: { from: "seed" } },
    { clock },
  );
}

/** A fresh F1 production with intent started on its compiled plan. */
async function startedF1(): Promise<MemoryStateDatabase> {
  const db = new MemoryStateDatabase();
  await seedF1(db);
  await recompileStudioPlan(db, ADDRESS, { clock });
  await startStudioIntent(db, ADDRESS, { clock });
  return db;
}

/** A store whose every write is counted, so a refused commit can be shown to write nothing. */
function countingDb(db: StateDatabase, counter: { writes: number }): StateDatabase {
  return {
    get: db.get.bind(db),
    listActions: db.listActions.bind(db),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) =>
      db.transaction<T>((tx) =>
        body({
          get: tx.get.bind(tx),
          create: <V>(path: string, value: V) => {
            counter.writes += 1;
            tx.create(path, value);
          },
          set: <V>(path: string, value: V) => {
            counter.writes += 1;
            tx.set(path, value);
          },
          delete: (path: string) => {
            counter.writes += 1;
            tx.delete(path);
          },
        }),
      ),
  };
}

/** Everything a refused commit must leave alone: the production, the head, the history and the actions. */
async function snapshot(db: StateDatabase): Promise<Json> {
  const head = await readStudioHead(db, ADDRESS);
  return {
    production: (await db.get(hostedProductionPath(ACCOUNT, PRODUCTION))) as Json,
    head: head as unknown as Json,
    history: (await loadHistory(db, studioProductionScope(ACCOUNT, PRODUCTION), head!)).map((entry) => entry.entryDigest),
    actions: (await db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION)) as unknown as Json,
  };
}

/** The error a commit raised. Any other outcome fails the test, so a refused commit is never mistaken for an admitted one. */
async function thrownBy(attempt: Promise<unknown>): Promise<Error> {
  try {
    await attempt;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the commit to be refused");
}

/** A transition that writes nothing but its own history entry. */
function bareCommit(expectedRevision: number, eventId: string): StudioCommit {
  return { expectedRevision, eventId, kind: "studio.test", payload: { eventId } };
}

describe("commitStudioTransition", () => {
  test("refuses a stale expected revision, writing nothing", async () => {
    const base = await startedF1();
    const read = (await studioProduction(base, ADDRESS)).revision;
    await enqueueStudioGateAction(base, ADDRESS, PLAN_GATE, GATE);
    const counter = { writes: 0 };
    const db = countingDb(base, counter);
    const before = await snapshot(db);

    const error = await thrownBy(commitStudioTransition(db, ADDRESS, bareCommit(read, "studio.test:stale"), OPTIONS));
    expect(error).toBeInstanceOf(StateConflict);
    expect(error.message).toContain("production revision moved");
    expect(counter.writes).toBe(0);
    expect(await snapshot(db)).toEqual(before);
  });

  test("refuses a controller head that moved since the caller read it, writing nothing", async () => {
    const db = await startedF1();
    const headRead = (await readStudioHead(db, ADDRESS))!;

    // A contract edit and a recompile move the plan pointer; a re-plan then moves the head and the revision.
    const shot = f1Documents().find((doc) => doc.artifactId === "shot-contract/f1-s2")!;
    const current = (await loadStudioArtifacts(db, ADDRESS)).find((artifact) => artifact.artifactId === "shot-contract/f1-s2")!;
    await writeStudioArtifact(
      db,
      { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: shot.artifactId, type: shot.type, baseRevision: current.revision, content: { ...(shot.content as Record<string, Json>), prompt: "Edited prompt." }, author: PERSON, origin: "human_edit", summary: "Edit", lineage: { from: "human_input" } },
      { clock },
    );
    await recompileStudioPlan(db, ADDRESS, { clock });
    expect((await replanStudioProduction(db, ADDRESS, { clock })).replanned).toBe(true);
    const fresh = await studioProduction(db, ADDRESS);
    expect((await readStudioHead(db, ADDRESS))!.sequence).toBe(headRead.sequence + 1);

    const counter = { writes: 0 };
    const guarded = countingDb(db, counter);
    const before = await snapshot(guarded);
    const commit: StudioCommit = { ...bareCommit(fresh.revision, "studio.test:moved"), expectedHead: headRead };
    const error = await thrownBy(commitStudioTransition(guarded, ADDRESS, commit, OPTIONS));
    expect(error).toBeInstanceOf(StateConflict);
    expect(error.message).toContain("controller head moved");
    expect(counter.writes).toBe(0);
    expect(await snapshot(guarded)).toEqual(before);
  });

  test("refuses while an action other than the lease's own is outstanding, writing nothing", async () => {
    const db = await startedF1();
    const enqueued = await enqueueStudioGateAction(db, ADDRESS, PLAN_GATE, GATE);
    const repository = new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock });
    const lease = (await repository.claim(PRODUCTION, enqueued.action.id, enqueued.production.revision, "runner", "claim-1", LEASE_MS))!;
    // The repository admits a second outstanding action; the controller's own enqueue would refuse it.
    const second = await repository.enqueue({
      productionId: PRODUCTION,
      expectedRevision: enqueued.production.revision,
      nextStatus: "active",
      nextState: enqueued.production.state,
      action: { id: "second-action", kind: STUDIO_GATE_ACTION_KIND, paid: false, payload: {} },
    });
    const revision = second.production.revision;

    const counter = { writes: 0 };
    const guarded = countingDb(db, counter);
    const before = await snapshot(guarded);
    const underLease = { ...bareCommit(revision, "studio.test:outstanding:lease"), lease, action: { result: { result: "pass" } } };
    const error = await thrownBy(commitStudioTransition(guarded, ADDRESS, underLease, OPTIONS));
    expect(error).toBeInstanceOf(StateConflict);
    expect(error.message).toContain("outstanding");

    const bare = await thrownBy(commitStudioTransition(guarded, ADDRESS, bareCommit(revision, "studio.test:outstanding:bare"), OPTIONS));
    expect(bare).toBeInstanceOf(StateConflict);
    expect(bare.message).toContain("outstanding");
    expect(counter.writes).toBe(0);
    expect(await snapshot(guarded)).toEqual(before);
  });

  test("a commit appends one history entry, verifies the published run and bumps the revision once", async () => {
    const db = await startedF1();
    const head = (await readStudioHead(db, ADDRESS))!;
    const production = await studioProduction(db, ADDRESS);
    const scope = studioProductionScope(ACCOUNT, PRODUCTION);
    const historyBefore = await loadHistory(db, scope, head);
    const nextRun: StudioRunValue = { ...(await loadStudioRun(db, ADDRESS, head)), attempts: [] };

    const committed = await commitStudioTransition(
      db,
      ADDRESS,
      { expectedRevision: production.revision, expectedHead: head, eventId: "studio.test:commit", kind: "studio.test", payload: { note: "fixture" }, run: nextRun },
      OPTIONS,
    );

    expect((await studioProduction(db, ADDRESS)).revision).toBe(production.revision + 1);
    expect(committed.production.revision).toBe(production.revision + 1);
    const persisted = (await readStudioHead(db, ADDRESS))!;
    expect(persisted.sequence).toBe(head.sequence + 1);
    expect(persisted.productionRevision).toBe(production.revision + 1);
    expect(committed.head).toEqual(persisted);
    expect(await loadStudioRun(db, ADDRESS, persisted)).toEqual(nextRun);

    const historyAfter = await loadHistory(db, scope, persisted);
    expect(historyAfter.slice(0, -1)).toEqual(historyBefore);
    expect(historyAfter.length).toBe(historyBefore.length + 1);
    const entry = historyAfter[historyAfter.length - 1]!;
    expect([entry.eventId, entry.kind, entry.payload, entry.productionRevisionAfter]).toEqual(["studio.test:commit", "studio.test", { note: "fixture" }, production.revision + 1]);
  });

  test("a commit under a lease finishes its action as succeeded; a finish without its lease is refused", async () => {
    const db = await startedF1();
    const enqueued = await enqueueStudioGateAction(db, ADDRESS, PLAN_GATE, GATE);
    const repository = new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock });
    const lease = (await repository.claim(PRODUCTION, enqueued.action.id, enqueued.production.revision, "runner", "claim-1", LEASE_MS))!;
    const production = await studioProduction(db, ADDRESS);
    const head = (await readStudioHead(db, ADDRESS))!;

    const orphan = await thrownBy(commitStudioTransition(db, ADDRESS, { ...bareCommit(production.revision, "studio.test:orphan"), action: { result: { result: "pass" } } }, OPTIONS));
    expect(orphan).toBeInstanceOf(StudioControllerRefused);

    const committed = await commitStudioTransition(
      db,
      ADDRESS,
      { expectedRevision: production.revision, expectedHead: head, eventId: `studio.test:finish:${enqueued.action.id}`, kind: "studio.test", payload: {}, lease, action: { result: { result: "pass" } } },
      OPTIONS,
    );
    expect(committed.production.revision).toBe(production.revision + 1);
    const action = await db.get<Action>(hostedActionPath(ACCOUNT, enqueued.action.id));
    expect([action?.status, action?.result, action?.owner, action?.claimId]).toEqual(["succeeded", { result: "pass" }, null, null]);
    expect(await db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION)).toEqual([]);
  });

  test("a failed finish records the action as failed, with its result", async () => {
    const db = await startedF1();
    const enqueued = await enqueueStudioGateAction(db, ADDRESS, PLAN_GATE, GATE);
    const repository = new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock });
    const lease = (await repository.claim(PRODUCTION, enqueued.action.id, enqueued.production.revision, "runner", "claim-1", LEASE_MS))!;
    const production = await studioProduction(db, ADDRESS);
    const head = (await readStudioHead(db, ADDRESS))!;

    await commitStudioTransition(
      db,
      ADDRESS,
      { expectedRevision: production.revision, expectedHead: head, eventId: `studio.test:failed:${enqueued.action.id}`, kind: "studio.test", payload: {}, lease, action: { result: { outcome: "failed" }, status: "failed" } },
      OPTIONS,
    );
    const action = await db.get<Action>(hostedActionPath(ACCOUNT, enqueued.action.id));
    expect([action?.status, action?.result, action?.owner, action?.claimId]).toEqual(["failed", { outcome: "failed" }, null, null]);
  });
});

describe("unit, subject and review path helpers", () => {
  test("shotUnit, studioUnitOf and studioSubjectKey", () => {
    expect(shotUnit("SH02")).toEqual({ kind: "shot", id: "shot/SH02", params: { shotId: "SH02" } });
    for (const unit of [INTENT_UNIT, AUDIO_UNIT, CUT_UNIT, DELIVER_UNIT, shotUnit("SH02"), passageUnit("P1"), bridgeUnit("SH02", "SH03")]) {
      expect(studioUnitOf(unit.id)).toEqual(unit);
    }
    for (const id of ["shot/", "shot", "cut/extra", "passage/", "bridge/1", "bridge/A~", "bridge/~B", "bridge/A~B~C", "SH02", ""]) {
      expect(studioUnitOf(id)).toBeNull();
    }

    expect(STUDIO_UNIT_GATES).toEqual({
      shot: ["still", "technical", "review"], audio: ["technical", "review"], passage: ["technical", "review"], bridge: ["bridge_continuity", "review"],
      cut: ["cut_lock", "assembly"], deliver: ["package"],
    });

    expect(studioSubjectKey("still", { kind: "shot", shotId: "SH02" })).toBe("still|shot:SH02");
    expect(studioSubjectKey("escalation", { kind: "production" })).toBe("escalation|production");
    expect(studioSubjectKey("escalation", { kind: "shot", shotId: "SH02" })).not.toBe(studioSubjectKey("escalation", { kind: "shot", shotId: "SH03" }));
  });

  test("the six review paths add an even number of segments under the production", () => {
    const production = hostedProductionPath(ACCOUNT, PRODUCTION);
    const paths: Array<[string, string]> = [
      ["head", studioReviewHeadPath(ACCOUNT, PRODUCTION)],
      ["version", studioReviewVersionPath(ACCOUNT, PRODUCTION, 1)],
      ["version state", studioReviewVersionStatePath(ACCOUNT, PRODUCTION, 1)],
      ["decision", studioReviewDecisionPath(ACCOUNT, PRODUCTION, "decision-1")],
      ["challenge", studioReviewChallengePath(ACCOUNT, PRODUCTION, "challenge-1")],
      ["consumed", studioReviewConsumedPath(ACCOUNT, PRODUCTION, "challenge-1")],
    ];
    expect(paths.map(([, path]) => path.slice(production.length + 1))).toEqual([
      "review/head",
      "reviewVersions/00000000000000000001",
      "reviewVersionStates/00000000000000000001",
      `reviewDecisions/${Buffer.from("decision-1").toString("base64url")}`,
      `reviewChallenges/${Buffer.from("challenge-1").toString("base64url")}`,
      `reviewChallenges/${Buffer.from("challenge-1").toString("base64url")}/consumed/current`,
    ]);
    for (const [name, path] of paths) {
      const segments = path.slice(production.length + 1).split("/");
      expect({ name, under: path.startsWith(`${production}/`), evenSegments: segments.length % 2 === 0 }).toEqual({ name, under: true, evenSegments: true });
    }
    expect(new Set(paths.map(([, path]) => path)).size).toBe(paths.length);
    expect(studioHeadPath(ACCOUNT, PRODUCTION)).toBe(`${production}/controller/current`);
  });
});
