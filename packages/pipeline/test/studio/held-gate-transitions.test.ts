import { studioGateControlsDir } from '../../src/hosted/studio/pack/load.ts';
/**
 * #283 at the transitions: a held gate that has never run does not stop work the owner already authorized, and every other outstanding
 * action still does. The decision functions are pinned by held-inert-gate.test.ts; these tests drive a held gate through the real
 * transitions: a controller commit (every lock), generation, a reviewed replan and an ordinary replan, on records the store holds.
 * Local fakes only: no provider is reached.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, type Action, type Json, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { prepareStudioActJournal, readStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { loadStudioArtifacts, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { INTENT_UNIT, studioDigest, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, recompileStudioPlan, startStudioIntent } from "../../src/hosted/studio/controller.ts";
import { commitStudioTransition, readStudioHead, readStudioPlanPointer, studioProduction, type StudioAddress } from "../../src/hosted/studio/controller-core.ts";
import { enqueueFundedGeneration as enqueueStudioGeneration } from "./funding.ts";
import { advanceStudio, prepareStudioIntentContinuation, type StudioAdvanceRuntime } from "../../src/hosted/studio/loop.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { readStudioReviewedRelease, STUDIO_RESUME_HOLD_FORMAT, studioResumeActPath, studioResumeHoldPath, type StudioResumeGate, type StudioResumeIntent } from "../../src/hosted/studio/resume-hold.ts";
import { seedStudioStarter } from "../../src/hosted/studio/starter.ts";
import { ADDRESS as F3, clock as f3Clock, lockIntent, refusalOf, seedWorld } from "./fixtures/produce-flow.ts";
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";

const ACCOUNT = "acct_held_transitions";
const PRODUCTION = "held-gate-transitions";
const ADDRESS: StudioAddress = { accountId: ACCOUNT, productionId: PRODUCTION };
const PERSON = { kind: "person" as const, accountId: ACCOUNT };
const START_MS = Date.UTC(2026, 10, 24, 9);
const SKEW_MS = 1_000;
const LEASE_MS = 60_000;
const isProven = createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir()));
let now = START_MS;
const clock = () => now;
const RUNTIME: StudioAdvanceRuntime = { isProven, clock, leaseMs: LEASE_MS, maxClockSkewMs: SKEW_MS };
const OPTIONS = { release: STUDIO_GATE_RELEASE(), clock, maxClockSkewMs: SKEW_MS };

/** A store that records every write, so a call that must change nothing can show it did. */
function recording(db: StateDatabase, writes: string[]): StateDatabase {
  return {
    get: db.get.bind(db),
    listActions: db.listActions.bind(db),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction<T>((tx) => body({
      get: tx.get.bind(tx),
      create: <V>(path: string, value: V) => { writes.push(`create ${path}`); tx.create(path, value); },
      set: <V>(path: string, value: V) => { writes.push(`set ${path}`); tx.set(path, value); },
      delete: (path: string) => { writes.push(`delete ${path}`); tx.delete(path); },
    })),
  };
}

/** The starter, its plan compiled and its intent started, as a production the owner has been working on. */
async function started(): Promise<MemoryStateDatabase> {
  now = START_MS;
  const db = new MemoryStateDatabase();
  await seedStudioStarter(db, ADDRESS, PERSON, { clock });
  await recompileStudioPlan(db, ADDRESS, { clock });
  await startStudioIntent(db, ADDRESS, { clock });
  return db;
}

/** A real free plan gate, enqueued before any hold: pending, never claimed, unpaid and unbound. A later hold makes it a held gate. */
async function heldGate(db: StateDatabase): Promise<Action> {
  return (await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "instrument", cost: "free" }, OPTIONS)).action;
}

async function setAction(db: StateDatabase, action: Action): Promise<void> {
  await db.transaction(async (tx) => tx.set(hostedActionPath(action.productionId === PRODUCTION ? ACCOUNT : F3.accountId, action.id), action));
}

interface Named {
  readonly journal?: readonly { readonly key: string; readonly tokenId: string }[];
  readonly instrumentGates?: readonly StudioResumeGate[];
  readonly intent?: StudioResumeIntent;
}

/** An earlier hold, released by the owner: the production is active under `holdId`, and the release names only what is given. */
async function released(db: StateDatabase, address: StudioAddress, named: Named = {}): Promise<string> {
  const holdId = randomUUID(), previewDigest = studioDigest(`release ${holdId}`), at = new Date(clock()).toISOString();
  const by = { kind: "person" as const, accountId: address.accountId };
  await db.transaction(async (tx) => {
    tx.set(studioResumeHoldPath(address), {
      format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: by, source: { kind: "archive_act", id: `archive-${holdId}` },
      state: "released", wake: "done", release: { previewDigest, at, by },
    });
    tx.create(studioResumeActPath(address, holdId), {
      format: "studio-resume-act-v2", act: "resume", holdId, previewDigest, at, by, approvedHeadroomMicros: 0,
      journal: named.journal ?? [], afterWork: [], rendererWaits: [], agentWork: [], instrumentGates: named.instrumentGates ?? [],
      ...(named.intent === undefined ? {} : { intent: named.intent }),
    });
  });
  return holdId;
}

/** The ways an action that is not a never-run held gate stands in the store. Each is a doubt, and each keeps the action serializing. */
const DOUBTS: readonly (readonly [string, (action: Action) => Action])[] = [
  ["a gate that was claimed and still holds its lease", (action) => ({ ...action, status: "running", epoch: 1, owner: "runner-1", claimId: "claim-1", expiresAtMs: now + LEASE_MS })],
  ["a gate whose lease expired with its provider outcome unknown", (action) => ({ ...action, status: "running", epoch: 1, owner: "runner-1", claimId: "claim-1", expiresAtMs: now - 10 * LEASE_MS })],
  ["a paid gate", (action) => ({ ...action, paid: true })],
  ["a gate bound to agent work", (action) => ({ ...action, studioWorkId: `work_${"b".repeat(64)}` })],
  ["a gate whose payload is gone", (action) => ({ ...action, payload: null as unknown as Json })],
  ["a gate whose payload is not a Studio gate payload", (action) => ({ ...action, payload: { format: "studio-gate-action-v0", authority: "instrument", gate: "plan", unitId: "intent", binding: {} } as unknown as Json })],
];

async function refusedWith(attempt: Promise<unknown>): Promise<string> {
  try { await attempt; } catch (error) { return error instanceof Error ? error.message : String(error); }
  throw new Error("expected the transition to be refused");
}

const bareCommit = (expectedRevision: number, eventId: string) => ({ expectedRevision, eventId, kind: "studio.test", payload: { eventId } });
const COMMIT_OPTIONS = (epoch: string | null) => ({ clock, maxClockSkewMs: SKEW_MS, expectedEpoch: epoch });
const OUTSTANDING = "an action other than the lease's own is outstanding";

describe("a controller commit (every lock) behind a held gate", () => {
  test("is admitted while the only outstanding action is a held gate that never ran, and the gate is left as it was", async () => {
    const db = await started();
    const gate = await heldGate(db);
    const holdId = await released(db, ADDRESS);
    const revision = (await studioProduction(db, ADDRESS)).revision;
    const committed = await commitStudioTransition(db, ADDRESS, bareCommit(revision, "held-gate-inert"), COMMIT_OPTIONS(holdId));
    expect(committed.production.revision).toBe(revision + 1);
    expect(await db.get(hostedActionPath(ACCOUNT, gate.id))).toEqual(gate);
  });

  for (const [name, doubt] of DOUBTS) {
    test(`is refused, writing nothing, behind ${name}`, async () => {
      const db = await started();
      await setAction(db, doubt(await heldGate(db)));
      const holdId = await released(db, ADDRESS);
      const revision = (await studioProduction(db, ADDRESS)).revision, writes: string[] = [];
      expect(await refusedWith(commitStudioTransition(recording(db, writes), ADDRESS, bareCommit(revision, "doubt"), COMMIT_OPTIONS(holdId)))).toBe(OUTSTANDING);
      expect(writes).toEqual([]);
      expect((await studioProduction(db, ADDRESS)).revision).toBe(revision);
    });
  }

  test("is refused behind a held gate the release names, because the release makes it the owner's work in flight", async () => {
    const db = await started();
    const gate = await heldGate(db);
    const holdId = await released(db, ADDRESS, { instrumentGates: [{ actionId: gate.id, fingerprint: gate.fingerprint }] });
    const revision = (await studioProduction(db, ADDRESS)).revision;
    expect(await refusedWith(commitStudioTransition(db, ADDRESS, bareCommit(revision, "named"), COMMIT_OPTIONS(holdId)))).toBe(OUTSTANDING);
  });

  test("is refused behind a gate when the production has no hold epoch at all", async () => {
    const db = await started();
    await heldGate(db);
    const revision = (await studioProduction(db, ADDRESS)).revision;
    expect(await refusedWith(commitStudioTransition(db, ADDRESS, bareCommit(revision, "never-held"), COMMIT_OPTIONS(null)))).toBe(OUTSTANDING);
  });

  test("is refused behind a gate when the release cannot be read: no act, no evidence", async () => {
    const db = await started();
    await heldGate(db);
    const holdId = await released(db, ADDRESS);
    await db.transaction(async (tx) => tx.delete(studioResumeActPath(ADDRESS, holdId)));
    const revision = (await studioProduction(db, ADDRESS)).revision;
    expect(await refusedWith(commitStudioTransition(db, ADDRESS, bareCommit(revision, "unreadable"), COMMIT_OPTIONS(holdId)))).toBe(OUTSTANDING);
  });

  test("is refused behind the owner's own work in flight, which a held gate never was", async () => {
    const db = await started();
    await heldGate(db);
    const holdId = await released(db, ADDRESS);
    await setAction(db, {
      id: "owner-work", productionId: PRODUCTION, kind: "studio.generate", paid: true, payload: {} as Json, fingerprint: "owner-work", status: "running", epoch: 1,
      owner: "runner-1", claimId: "claim-owner", expiresAtMs: now + LEASE_MS, authorizedEpoch: holdId, createdAtMs: now, updatedAtMs: now, result: null,
    });
    const revision = (await studioProduction(db, ADDRESS)).revision;
    expect(await refusedWith(commitStudioTransition(db, ADDRESS, bareCommit(revision, "in-flight"), COMMIT_OPTIONS(holdId)))).toBe(OUTSTANDING);
  });
});

describe("generation behind a held gate", () => {
  /** The F3 production after its intent lock, with a held free gate an earlier hold left, and the owner's release of it. */
  async function generationWorld(): Promise<{ db: StateDatabase; holdId: string; gate: Action; release: StudioGateRelease }> {
    const { db, release } = await seedWorld();
    await lockIntent(db, release);
    const gate: Action = {
      id: "held-gate-f3", productionId: F3.productionId, kind: "studio.gate", paid: false,
      payload: {
        format: "studio-gate-action-v1", authority: "instrument", cost: "free", gate: "plan", unitId: "intent", unitKind: "intent",
        binding: { artifactDigest: studioDigest("artifact"), inputDigest: studioDigest("input"), rubricDigest: studioDigest("rubric"), configDigest: studioDigest("config"), controlDigest: studioDigest("control"), implementationDigest: studioDigest("implementation") },
        planRevision: 1, planDigest: studioDigest("plan"),
      } as unknown as Json,
      fingerprint: "held-gate-f3", status: "pending", epoch: 0, owner: null, claimId: null, expiresAtMs: null, createdAtMs: 1, updatedAtMs: 1, result: null,
    };
    await db.transaction(async (tx) => tx.set(hostedActionPath(F3.accountId, gate.id), gate));
    return { db, holdId: await released(db, F3), gate, release };
  }

  test("is admitted while the only outstanding action is a held gate that never ran, and the new work is the owner's", async () => {
    const { db, holdId, gate, release } = await generationWorld();
    const enqueued = await enqueueStudioGeneration(db, F3, { shotId: "SH01", artifact: "shot-still" }, { release, clock: f3Clock });
    expect(await db.get<Action>(hostedActionPath(F3.accountId, enqueued.actionId))).toMatchObject({ status: "pending", authorizedEpoch: holdId });
    expect(await db.get(hostedActionPath(F3.accountId, gate.id))).toEqual(gate);
  });

  for (const [name, doubt] of DOUBTS) {
    test(`is refused, naming the outstanding action, behind ${name}`, async () => {
      const { db, gate, release } = await generationWorld();
      await db.transaction(async (tx) => tx.set(hostedActionPath(F3.accountId, gate.id), doubt(gate)));
      const refusal = await refusalOf(enqueueStudioGeneration(db, F3, { shotId: "SH01", artifact: "shot-still" }, { release, clock: f3Clock }));
      expect(refusal.message).toBe("an action is outstanding");
      expect(refusal.reasons).toEqual([gate.id]);
    });
  }

  test("is refused behind a held gate the release names", async () => {
    const { db, gate, release } = await generationWorld();
    await released(db, F3, { instrumentGates: [{ actionId: gate.id, fingerprint: gate.fingerprint }] });
    const refusal = await refusalOf(enqueueStudioGeneration(db, F3, { shotId: "SH01", artifact: "shot-still" }, { release, clock: f3Clock }));
    expect(refusal.message).toBe("an action is outstanding");
  });
});

/** A started production whose plan moved on: a held gate waits from an earlier hold, and the head still binds the earlier plan revision. */
async function replanWorld(): Promise<{ db: MemoryStateDatabase; gate: Action; target: { revision: number; digest: string }; from: { planRevision: number; planDigest: string } }> {
  const db = await started();
  const head = await readStudioHead(db, ADDRESS);
  if (head === null) throw new Error("controller head missing");
  const gate = await heldGate(db);
  const script = (await loadStudioArtifacts(db, ADDRESS)).find((artifact) => artifact.artifactId === "script")!;
  const content = script.content as Record<string, Json>;
  const lines = content["lines"] as { id: string; beatId: string; text: string }[];
  await writeStudioArtifact(db, { lineage: { from: "human_input" },
    accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "script", type: "script", baseRevision: script.revision,
    content: { ...content, lines: [{ ...lines[0]!, text: `${lines[0]!.text} A line the plan moves on.` }, ...lines.slice(1)] },
    author: PERSON, origin: "human_edit", summary: "Move the plan on",
  }, { clock });
  const pointer = (await recompileStudioPlan(db, ADDRESS, { clock })).pointer;
  if (pointer === null) throw new Error("the plan did not move");
  return { db, gate, target: { revision: pointer.revision, digest: pointer.digest }, from: { planRevision: head.planRevision, planDigest: head.planDigest } };
}

/** One accepted continuation, waiting in the journal as an earlier hold left it. */
async function waitingRoot(db: StateDatabase): Promise<{ key: string; tokenId: string }> {
  return db.transaction(async (tx) => {
    const journal = await prepareStudioActJournal(tx, ADDRESS, now, null);
    const saved = journal.append({ kind: "plan_assessed", actionId: "reviewed-assessment" });
    journal.write();
    return saved;
  });
}

const STARTER_RUNTIME = (db: StateDatabase): StudioRuntime => ({ db, clock, leaseMs: LEASE_MS, maxClockSkewMs: SKEW_MS, isProven, interpreter: null, agentReadiness: fixedAgentReadiness() });

describe("a reviewed replan behind a held gate", () => {
  test("applies the reviewed replan and leaves a held gate that never ran exactly as it was", async () => {
    const { db, gate, target, from } = await replanWorld();
    const root = await waitingRoot(db);
    const holdId = await released(db, ADDRESS, { journal: [root], intent: { compile: null, start: null, replan: { from, to: target } } });
    const release = await readStudioReviewedRelease(db, ADDRESS, holdId);
    if (release === null) throw new Error("release missing");
    // Before the pass the head binds the earlier plan; the gate is a bystander the owner never approved.
    expect(await readStudioHead(db, ADDRESS)).toMatchObject({ planRevision: from.planRevision });
    // New gates the pass derives are not reviewed and stay held: the pass may end held, but only after the replan the owner approved.
    await advanceStudio(db, ADDRESS, { ...RUNTIME, expectedEpoch: holdId, scope: { release, source: { kind: "journal", ...root } } })
      .catch((error: unknown) => { if (!(error instanceof Error && error.name === "StudioFollowOnHeld")) throw error; });
    expect(await readStudioHead(db, ADDRESS)).toMatchObject({ planRevision: target.revision, planDigest: target.digest });
    expect(await db.get(hostedActionPath(ACCOUNT, gate.id))).toEqual(gate);
  });

  test("waits behind the owner's own work in flight: the continuation is stopped, keeps its token, and resumes when that work ends", async () => {
    const { db, target, from } = await replanWorld();
    const root = await waitingRoot(db);
    const holdId = await released(db, ADDRESS, { journal: [root], intent: { compile: null, start: null, replan: { from, to: target } } });
    const inFlight: Action = {
      id: "owner-work", productionId: PRODUCTION, kind: "studio.generate", paid: true, payload: {} as Json, fingerprint: "owner-work", status: "running", epoch: 1,
      owner: "runner-1", claimId: "claim-owner", expiresAtMs: now + LEASE_MS, authorizedEpoch: holdId, createdAtMs: now, updatedAtMs: now, result: null,
    };
    await setAction(db, inFlight);
    const journal = await readStudioActJournal(db, ADDRESS), headBefore = await readStudioHead(db, ADDRESS);
    for (let attempt = 0; attempt < 2; attempt++) {
      const writes: string[] = [];
      expect(await deliverStudioJournalAct({ ...STARTER_RUNTIME(db), db: recording(db, writes) }, ADDRESS, root, holdId)).toBe("stopped");
      expect(writes).toEqual([]);
    }
    expect(await readStudioActJournal(db, ADDRESS)).toEqual(journal);
    expect(await readStudioHead(db, ADDRESS)).toEqual(headBefore);
    // The owner's work finishes. The same reviewed continuation, with no new Resume, applies the replan it was approved for.
    await setAction(db, { ...inFlight, status: "succeeded", owner: null, claimId: null, expiresAtMs: null, result: {} as Json });
    const outcome = await deliverStudioJournalAct(STARTER_RUNTIME(db), ADDRESS, root, holdId);
    expect(["delivered", "held"]).toContain(outcome);
    expect(await readStudioHead(db, ADDRESS)).toMatchObject({ planRevision: target.revision, planDigest: target.digest });
  });

  for (const [name, doubt] of DOUBTS) {
    test(`is held for a later Resume behind ${name}: it is not the owner's work in flight, so the continuation takes a new token and the head stays`, async () => {
      const { db, gate, target, from } = await replanWorld();
      await setAction(db, doubt(gate));
      const root = await waitingRoot(db);
      const holdId = await released(db, ADDRESS, { journal: [root], intent: { compile: null, start: null, replan: { from, to: target } } });
      const headBefore = await readStudioHead(db, ADDRESS);
      expect(await deliverStudioJournalAct(STARTER_RUNTIME(db), ADDRESS, root, holdId)).toBe("held");
      expect((await readStudioActJournal(db, ADDRESS))?.entries[root.key]?.tokenId).not.toBe(root.tokenId);
      expect(await readStudioHead(db, ADDRESS)).toEqual(headBefore);
    });
  }
});

describe("an ordinary replan behind a held gate", () => {
  test("moves the head behind a held gate that never ran, and a gate in doubt keeps it waiting", async () => {
    for (const doubt of [null, ...DOUBTS]) {
      const { db, gate, target } = await replanWorld();
      if (doubt !== null) await setAction(db, doubt[1](gate));
      const holdId = await released(db, ADDRESS);
      const result = await advanceStudio(db, ADDRESS, { ...RUNTIME, expectedEpoch: holdId, holdNewGates: true });
      const head = await readStudioHead(db, ADDRESS);
      if (doubt === null) {
        expect(head).toMatchObject({ planRevision: target.revision, planDigest: target.digest });
        expect(await db.get(hostedActionPath(ACCOUNT, gate.id))).toEqual(gate);
      } else {
        expect(head?.planRevision).not.toBe(target.revision);
        expect(result.waiting).toContainEqual({ step: "replan", reasons: ["an action is outstanding for this production"] });
      }
    }
    expect((await prepareStudioIntentContinuation(STARTER_RUNTIME((await replanWorld()).db), ADDRESS)).state).toBeDefined();
  });
});
