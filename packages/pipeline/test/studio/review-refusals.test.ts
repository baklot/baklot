import { randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type { Principal } from "../../../core/src/studio/common.ts";
import { validateStudioPolicySnapshot, type StudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, type Json, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { StateValueIntegrityError } from "../../src/hosted/state-values.ts";
import { studioDigest, studioReviewConsumedPath, type StudioAssertionVerifier } from "../../src/hosted/studio/contract.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { STUDIO_ARCHIVED_FORMAT, studioArchivedPath } from "../../src/hosted/studio/production-listing.ts";
import { studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { loadStudioReviewState, openStudioReviewVersion, prepareStudioDecision, recordStudioDecision, StudioDecisionRefused, type StudioReviewBinding } from "../../src/hosted/studio/review.ts";
import { readStudioReviewRefusals, recordStaleDecisionRefusal, STUDIO_REVIEW_REFUSAL_LIMIT } from "../../src/hosted/studio/review-refusals.ts";
import { F1_PRODUCTION_ID, f1Policy } from "./fixtures/synthetic-production.ts";

/**
 * Refused review decisions kept as owner history (08 section 8 row 1; W2-REVIEW). Built on commission with the people these
 * tests decide as, as review-decisions.test.ts is. Test-only.
 */

const ACCOUNT = "review-refusals-account";
const PRODUCTION = F1_PRODUCTION_ID;
const ADDRESS = { accountId: ACCOUNT, productionId: PRODUCTION };
const CLOCK_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
const NOW = new Date(CLOCK_MS).toISOString();
const clock = () => CLOCK_MS;
const AT = "2026-11-11T00:00:00.000Z";
const SYSTEM = { kind: "system", component: "review-fixture" } as const;
const CREDENTIAL = "credential-refused-known";
const HOLD_ID = "01234567-89ab-4cde-8fab-0123456789ab";
type PersonPrincipal = Extract<Principal, { kind: "person" }>;
const person = (accountId: string): PersonPrincipal => ({ kind: "person", accountId });
const member = (role: "owner" | "approver", accountId: string) => ({
  schemaVersion: 1, scope: "production", scopeId: PRODUCTION, principal: person(accountId), role, grantedBy: SYSTEM, grantedAt: AT,
});

const OWNER = person("ref-owner");
const APPROVER = person("ref-approver-1");
const OTHER_APPROVER = person("ref-approver-2");
const REVIEWERS = { owner: [OWNER], approver: [APPROVER, OTHER_APPROVER] };
const BOARD_KEY = "board|production";

function reviewPolicy(): StudioPolicySnapshot {
  const memberships = [member("owner", "ref-owner"), member("approver", "ref-approver-1"), member("approver", "ref-approver-2")];
  const checked = validateStudioPolicySnapshot({ ...structuredClone(f1Policy()), memberships });
  if (!checked.valid) throw new Error(`review policy does not validate: ${JSON.stringify(checked.failures)}`);
  return checked.value;
}

const GATE_DIGESTS = {
  rubricDigest: studioDigest("rubric"), configDigest: studioDigest("config"),
  controlDigest: studioDigest("control"), implementationDigest: studioDigest("implementation"),
};
const bindingOf = (label: string): StudioReviewBinding => ({ artifactDigest: studioDigest({ subject: label }), inputDigest: studioDigest({ input: label }), ...GATE_DIGESTS });

async function commissioned(): Promise<StateDatabase> {
  const db = new MemoryStateDatabase();
  await commissionStudioProduction(db, { accountId: ACCOUNT, productionId: PRODUCTION, budgetLimitMicros: 5_000_000, policy: reviewPolicy() }, { clock });
  return db;
}

async function openBoard(db: StateDatabase, label: string): Promise<void> {
  const production = await db.get<{ readonly revision: number }>(hostedProductionPath(ACCOUNT, PRODUCTION));
  if (production === null) throw new Error("the production is not commissioned");
  await openStudioReviewVersion(db, ADDRESS, {
    stage: "board", subject: { kind: "production" }, binding: bindingOf(label), eligibleReviewersByRole: REVIEWERS, viewingDigests: [],
    workingDocumentsShown: [], openedAtProductionRevision: production.revision,
  }, { clock });
}

const verifier: StudioAssertionVerifier = {
  async verify() { return { credentialId: CREDENTIAL }; },
};
const prepareApproval = (db: StateDatabase, actor: Principal, version: number) =>
  prepareStudioDecision(db, ADDRESS, { actor, version, decision: { value: "approve" } }, { clock });
const record = (db: StateDatabase, challengeId: string, actor: Principal) =>
  recordStudioDecision(db, ADDRESS, { challengeId, actor, response: { challengeId, credentialId: CREDENTIAL } }, { verifier, clock });

async function refusedWith(attempt: Promise<unknown>): Promise<StudioDecisionRefused> {
  try {
    await attempt;
  } catch (error) {
    if (error instanceof StudioDecisionRefused) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}
/** A refusal the review engine itself made: the only kind the history keeps. */
const typed = (code: "version_superseded" | "binding_moved" | "invalid_assertion" | "challenge_consumed"): StudioDecisionRefused => new StudioDecisionRefused(code, "refused");
/** An error that only carries a code, as any refusal in the studio does: not the engine's own stale check. */
const withCode = (code: string): Error => Object.assign(new Error("refused"), { code });

/** Runs a body with console.error captured, as the refusal module reports its own failures by name only. */
async function logging<T>(body: () => Promise<T>): Promise<{ readonly result: T; readonly logged: readonly (readonly unknown[])[] }> {
  const logged: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logged.push(args); };
  try {
    return { result: await body(), logged };
  } finally {
    console.error = original;
  }
}

/** A board version 1 with an approver's call prepared on it, then replaced by version 2. */
async function replacedBoard(): Promise<{ readonly db: StateDatabase; readonly challengeId: string; readonly error: StudioDecisionRefused }> {
  const db = await commissioned();
  await openBoard(db, "first board");
  const prepared = await prepareApproval(db, APPROVER, 1);
  await openBoard(db, "second board");
  return { db, challengeId: prepared.challengeId, error: await refusedWith(record(db, prepared.challengeId, APPROVER)) };
}

const refusalHeadPath = `${hostedProductionPath(ACCOUNT, PRODUCTION)}/reviewRefusals/head`;

/** Counts every write a transaction makes, so a refusal can be shown to have written nothing. */
function countingWrites(db: StateDatabase): { readonly db: StateDatabase; readonly writes: string[] } {
  const writes: string[] = [];
  return {
    writes,
    db: {
      get: <T>(path: string) => db.get<T>(path),
      listActions: (account, production) => db.listActions(account, production),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        get: <V>(path: string) => tx.get<V>(path),
        create: (path, value) => { writes.push(path); tx.create(path, value); },
        set: (path, value) => { writes.push(path); tx.set(path, value); },
        delete: (path) => { writes.push(path); tx.delete(path); },
      })),
    },
  };
}

/** A pause followed by its owner's resume. The released hold keeps its id, so the work epoch moves to that id. */
async function pauseAndResume(db: StateDatabase): Promise<void> {
  const holdId = randomUUID();
  const archivedBy = person(ACCOUNT);
  const source = { kind: "pause_act", id: "pause-control" };
  await db.transaction(async (tx) => {
    tx.set(studioResumeHoldPath(ADDRESS), { format: "studio-resume-hold-v1", holdId, archivedAt: NOW, archivedBy, source, state: "held" });
  });
  await db.transaction(async (tx) => {
    tx.set(studioResumeHoldPath(ADDRESS), {
      format: "studio-resume-hold-v1", holdId, archivedAt: NOW, archivedBy, source, state: "released",
      release: { previewDigest: studioDigest({ preview: holdId }), at: NOW, by: archivedBy }, wake: "done",
    } as Json);
  });
}

describe("refused review decisions are kept as owner history", () => {
  test("a call prepared on a replaced version is kept, once, and carries no authority", async () => {
    const { db, challengeId, error } = await replacedBoard();
    expect(error.code).toBe("version_superseded");
    const before = await loadStudioReviewState(db, ADDRESS);
    await recordStaleDecisionRefusal({ db, clock }, ADDRESS, { challengeId, actor: APPROVER, error });
    const kept = await readStudioReviewRefusals(db, ADDRESS);
    expect(kept.refusals).toEqual([{
      format: "review-refusal-v1", id: expect.stringMatching(/^refusal-[a-f0-9]{64}$/), productionId: PRODUCTION, stage: "board", version: 1,
      subjectKeys: [BOARD_KEY], current: { [BOARD_KEY]: 2 }, actor: APPROVER, attempted: { kind: "decision", value: "approve" },
      code: "version_superseded", challengeId, at: NOW, authority: "none",
    }]);
    expect(kept.head).toEqual({ format: "review-refusal-head-v1", productionId: PRODUCTION, ids: [kept.refusals[0]!.id], overflowed: false });
    // Nothing a gate or a decision reads moved, and the challenge was not consumed.
    expect(await loadStudioReviewState(db, ADDRESS)).toEqual(before);
    expect(before.versions.flatMap((version) => version.decisions)).toEqual([]);
    expect(await db.get(studioReviewConsumedPath(ACCOUNT, PRODUCTION, challengeId))).toBeNull();
    // The same refusal again keeps one record, and the call is still refused.
    await recordStaleDecisionRefusal({ db, clock }, ADDRESS, { challengeId, actor: APPROVER, error });
    expect((await readStudioReviewRefusals(db, ADDRESS)).refusals).toHaveLength(1);
    expect((await refusedWith(record(db, challengeId, APPROVER))).code).toBe("version_superseded");
  });

  test("only the review engine's stale refusal of the person who made the call is kept", async () => {
    const db = await commissioned();
    await openBoard(db, "only board");
    const prepared = await prepareApproval(db, APPROVER, 1);
    const challengeId = prepared.challengeId;
    const keep = (actor: Principal, error: Error, id = challengeId) => recordStaleDecisionRefusal({ db, clock }, ADDRESS, { challengeId: id, actor, error });
    const kept = async () => (await readStudioReviewRefusals(db, ADDRESS)).refusals.map(({ code }) => code);
    // Another engine refusal, an error that only carries a stale code or a changed view, and a stale code the head contradicts keep nothing.
    await keep(APPROVER, typed("invalid_assertion"));
    await keep(APPROVER, typed("challenge_consumed"));
    await keep(APPROVER, withCode("version_superseded"));
    await keep(APPROVER, withCode("binding_moved"));
    await keep(APPROVER, withCode("view_changed"));
    await keep(APPROVER, new Error("no code"));
    await keep(APPROVER, typed("version_superseded"));
    expect(await kept()).toEqual([]);
    // A moved binding on a current version is kept as that.
    await keep(APPROVER, typed("binding_moved"));
    expect(await kept()).toEqual(["binding_moved"]);
    // The version is replaced: another person's call, and a challenge nobody prepared, keep nothing.
    await openBoard(db, "replacement board");
    await keep(OTHER_APPROVER, typed("version_superseded"));
    await keep(APPROVER, typed("version_superseded"), "challenge-nobody-prepared");
    expect(await kept()).toEqual(["binding_moved"]);
    // Its own person's call is kept as superseded: one record per challenge and code.
    await keep(APPROVER, typed("version_superseded"));
    await keep(APPROVER, typed("version_superseded"));
    expect(await kept()).toEqual(["binding_moved", "version_superseded"]);
  });

  test("a consumed challenge is not kept as refused", async () => {
    const db = await commissioned();
    await openBoard(db, "consumed board");
    const prepared = await prepareApproval(db, APPROVER, 1);
    await record(db, prepared.challengeId, APPROVER);
    await openBoard(db, "replacement board");
    await recordStaleDecisionRefusal({ db, clock }, ADDRESS, { challengeId: prepared.challengeId, actor: APPROVER, error: typed("version_superseded") });
    expect(await readStudioReviewRefusals(db, ADDRESS)).toEqual({ head: null, refusals: [] });
  });

  test("a paused or archived production keeps nothing and the refusal never throws", async () => {
    for (const stop of ["paused", "archived"] as const) {
      const { db, challengeId, error } = await replacedBoard();
      await db.transaction(async (tx) => {
        if (stop === "paused") {
          tx.create(studioResumeHoldPath(ADDRESS), { format: "studio-resume-hold-v1", holdId: HOLD_ID, archivedAt: NOW, archivedBy: person(ACCOUNT), source: { kind: "legacy_archive_entry" }, state: "held" });
        } else {
          tx.set(studioArchivedPath(ACCOUNT), { format: STUDIO_ARCHIVED_FORMAT, productions: [{ productionId: PRODUCTION, archivedAt: NOW, archivedBy: person(ACCOUNT) }] });
        }
      });
      const { result, logged } = await logging(() => recordStaleDecisionRefusal({ db, clock }, ADDRESS, { challengeId, actor: APPROVER, error }));
      expect(result).toBeUndefined();
      expect(logged).toEqual([["Studio refused decision was not recorded", "StudioWorkStopped"]]);
      expect(await readStudioReviewRefusals(db, ADDRESS)).toEqual({ head: null, refusals: [] });
    }
  });

  test("a write that fails does not mask the refusal and leaks no detail", async () => {
    const { db, challengeId, error } = await replacedBoard();
    const failing: StateDatabase = {
      get: db.get.bind(db), listActions: db.listActions.bind(db),
      async transaction<T>(_body: (tx: StateTransaction) => Promise<T>): Promise<T> { throw new Error("write failed with a secret detail"); },
    };
    const { result, logged } = await logging(() => recordStaleDecisionRefusal({ db: failing, clock }, ADDRESS, { challengeId, actor: APPROVER, error }));
    expect(result).toBeUndefined();
    expect(logged).toEqual([["Studio refused decision was not recorded", "Error"]]);
    expect(await readStudioReviewRefusals(db, ADDRESS)).toEqual({ head: null, refusals: [] });
  });

  test("a refusal is kept only under the work epoch its challenge was prepared under", async () => {
    // Refused under the epoch before any hold, then a pause and a resume: the history is not written under the epoch that follows.
    const stale = await replacedBoard();
    await pauseAndResume(stale.db);
    const { logged } = await logging(() => recordStaleDecisionRefusal({ db: stale.db, clock }, ADDRESS, { challengeId: stale.challengeId, actor: APPROVER, error: stale.error }));
    expect(logged).toEqual([["Studio refused decision was not recorded", "StudioWorkStopped"]]);
    expect(await readStudioReviewRefusals(stale.db, ADDRESS)).toEqual({ head: null, refusals: [] });
    // Control: a call prepared after the resume belongs to the new epoch, and its refusal is kept.
    const db = await commissioned();
    await pauseAndResume(db);
    await openBoard(db, "first board");
    const prepared = await prepareApproval(db, APPROVER, 1);
    await openBoard(db, "second board");
    const error = await refusedWith(record(db, prepared.challengeId, APPROVER));
    await recordStaleDecisionRefusal({ db, clock }, ADDRESS, { challengeId: prepared.challengeId, actor: APPROVER, error });
    expect((await readStudioReviewRefusals(db, ADDRESS)).refusals.map(({ code }) => code)).toEqual(["version_superseded"]);
  });

  test("past the cap two distinct stale challenges submitted together write the overflow flag once and nothing else", async () => {
    const db = await commissioned();
    await openBoard(db, "first board");
    // A challenge id is a digest of the person, the version, the signed choice and the clock, so the second challenge signs another choice.
    const one = await prepareApproval(db, APPROVER, 1);
    const two = await prepareStudioDecision(db, ADDRESS, { actor: APPROVER, version: 1, decision: { value: "reject", reason: "Needs another cut." } }, { clock });
    expect(two.challengeId).not.toBe(one.challengeId);
    await openBoard(db, "second board");
    const ids = Array.from({ length: STUDIO_REVIEW_REFUSAL_LIMIT }, (_, index) => `refusal-${index.toString(16).padStart(64, "0")}`);
    await db.transaction(async (tx) => tx.set(refusalHeadPath, { format: "review-refusal-head-v1", productionId: PRODUCTION, ids, overflowed: false }));
    const observed = countingWrites(db);
    const keep = (challengeId: string) => recordStaleDecisionRefusal({ db: observed.db, clock }, ADDRESS, { challengeId, actor: APPROVER, error: typed("version_superseded") });
    // Both are submitted against a full head that is not flagged yet. The database runs their transactions one after the other,
    // so one sets the flag and the other finds it set: exactly one write.
    await Promise.all([keep(one.challengeId), keep(two.challengeId)]);
    expect(observed.writes).toEqual([refusalHeadPath]);
    expect(await db.get(refusalHeadPath)).toEqual({ format: "review-refusal-head-v1", productionId: PRODUCTION, ids, overflowed: true });
    // Retries of either, singly and together, write nothing, so no read of the history can be invalidated by them.
    observed.writes.length = 0;
    await Promise.all([keep(one.challengeId), keep(two.challengeId), keep(one.challengeId)]);
    await keep(two.challengeId);
    expect(observed.writes).toEqual([]);
    expect(await db.get(refusalHeadPath)).toEqual({ format: "review-refusal-head-v1", productionId: PRODUCTION, ids, overflowed: true });
    for (const challengeId of [one.challengeId, two.challengeId]) {
      const id = `refusal-${studioDigest({ challengeId, code: "version_superseded" }).slice("sha256:".length)}`;
      expect(await db.get(`${hostedProductionPath(ACCOUNT, PRODUCTION)}/reviewRefusals/${id}`)).toBeNull();
    }
  });

  test("a stored refusal or head that is not exactly ours is an integrity error", async () => {
    const { db, challengeId, error } = await replacedBoard();
    await recordStaleDecisionRefusal({ db, clock }, ADDRESS, { challengeId, actor: APPROVER, error });
    const { head, refusals } = await readStudioReviewRefusals(db, ADDRESS);
    const stored = refusals[0]!;
    const refusalPath = `${hostedProductionPath(ACCOUNT, PRODUCTION)}/reviewRefusals/${stored.id}`;
    const corrupt = async (path: string, value: Json) => {
      await db.transaction(async (tx) => tx.set(path, value));
      await expect(readStudioReviewRefusals(db, ADDRESS)).rejects.toBeInstanceOf(StateValueIntegrityError);
    };
    await corrupt(refusalPath, { ...stored, authority: "grant" });
    await corrupt(refusalPath, { ...stored, extra: true });
    await corrupt(refusalPath, { ...stored, code: "invalid_assertion" });
    await corrupt(refusalPath, { ...stored, productionId: "another-production" });
    await corrupt(refusalPath, { ...stored, id: `refusal-${"0".repeat(64)}` });
    await db.transaction(async (tx) => tx.set(refusalPath, stored));
    expect((await readStudioReviewRefusals(db, ADDRESS)).refusals).toEqual([stored]);
    await corrupt(refusalHeadPath, { ...head!, extra: true });
    await corrupt(refusalHeadPath, { ...head!, productionId: "another-production" });
    await corrupt(refusalHeadPath, { ...head!, ids: [...head!.ids, ...head!.ids] });
  });
});
