import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { TEST_READINESS } from "../../../../apps/studio/proof/archive-readiness-fixture.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { StateDatabase } from "../../src/hosted/production-state.ts";
import { prepareStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { studioDigest, type StudioPerson, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { recompileStudioPlan } from "../../src/hosted/studio/controller.ts";
import { archiveStudioProduction, pauseStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { hasPendingReviewNotices, prepareReviewNotices, studioReviewNoticePath, studioReviewNoticePendingPath, type ReviewNoticeRecord } from "../../src/hosted/studio/review-notices.ts";
import { armStudioSendPermit } from "../../src/hosted/studio/send-permit.ts";
import { seedStudioStarter } from "../../src/hosted/studio/starter.ts";
import { nudgeStudioWork, readStudioOpenWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { withSimulatedHoldWriterCutover } from "./fixtures/hold-cutover-simulation.ts";
import { runtimeWithFixedReadiness } from "./fixtures/readiness-port.ts";

const NOW = Date.UTC(2026, 10, 20, 12);
const clock = () => NOW;
const ADDRESS = { accountId: "notice-hold-owner", productionId: "notice-hold-film" };
const OWNER: StudioPerson = { kind: "person", accountId: ADDRESS.accountId };
const allowed = async () => true;

function studioRuntime(db: StateDatabase): StudioRuntime {
  return withSimulatedHoldWriterCutover(runtimeWithFixedReadiness({ db, clock, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null }));
}

interface Calls { notices: number; journal: number; settled: number }

function sweepRuntime(db: StateDatabase, calls: Calls, behaviour: { readonly journalFails?: boolean; readonly noticesFail?: boolean; readonly clock?: () => number } = {}): StudioWorkRuntime {
  return {
    db, clock: behaviour.clock ?? clock, maxClockSkewMs: 1_000, workerId: "notice-hold-test", leaseMs: 60_000, releaseKey: studioDigest("release"),
    async stepMedia() { throw new Error("unexpected media step"); },
    async stepGeneration() { throw new Error("unexpected generation step"); },
    async afterWork() { throw new Error("unexpected after-work delivery"); },
    async deliverJournalAct() { calls.journal++; if (behaviour.journalFails === true) throw new Error("injected journal failure"); return "delivered"; },
    async deliverReviewNotices() { calls.notices++; if (behaviour.noticesFail === true) throw new Error("injected notice failure"); },
    async reconcileUnknown() { throw new Error("unexpected reconciliation"); },
    async settle() { calls.settled++; return 0; }, async productions() { return []; },
    log() { },
  };
}

/** A production with its plan compiled, so a Resume has no plan update to wake for. */
async function compiledStarter(): Promise<MemoryStateDatabase> {
  const db = new MemoryStateDatabase();
  await seedStudioStarter(db, ADDRESS, OWNER, { clock });
  await ensureStudioTitle(db, ADDRESS, "A local production");
  await ensureStudioIndexEntry(db, ADDRESS.accountId, ADDRESS.productionId, new Date(NOW).toISOString());
  await db.transaction(async (tx) => tx.set(studioChangeSendReadinessPath(ADDRESS), TEST_READINESS));
  await recompileStudioPlan(db, ADDRESS, { clock });
  return db;
}

/** One owed notice for one reviewer, with its discovery entry, as the version's own transaction writes them. */
async function oweNotice(db: StateDatabase): Promise<void> {
  await db.transaction(async (tx) => {
    const notices = await prepareReviewNotices(tx, ADDRESS, NOW, ["acct_reviewer"]);
    notices.create(1, "storyboard");
  });
}

const discovered = async (db: StateDatabase) => (await readStudioOpenWork(db)).some((entry) => entry.productionId === ADDRESS.productionId);
const entryOf = async (db: StateDatabase) => (await db.get<ReviewNoticeRecord>(studioReviewNoticePath(ADDRESS, 1)))!.recipients[0]!;

describe("the review-open mail across Pause, Resume and Archive", () => {
  test("Archive cancels the unsent notices and takes the production out of discovery when nothing else keeps it there", async () => {
    const db = await compiledStarter();
    await oweNotice(db);
    expect(await discovered(db)).toBe(true);
    expect(await archiveStudioProduction(studioRuntime(db), ADDRESS, OWNER)).toEqual({ changed: true });
    expect((await entryOf(db)).obsoleteAtMs).toBe(NOW);
    expect(await hasPendingReviewNotices(db, ADDRESS)).toBe(false);
    expect(await discovered(db)).toBe(false);
  });

  test("Archive cancels the notices but keeps the discovery entry other retained work needs", async () => {
    const db = await compiledStarter();
    await oweNotice(db);
    await db.transaction(async (tx) => {
      const journal = await prepareStudioActJournal(tx, ADDRESS, NOW);
      journal.append({ kind: "stage_call", stageId: "storyboard", callId: "call-1" });
      journal.write();
    });
    expect(await archiveStudioProduction(studioRuntime(db), ADDRESS, OWNER)).toEqual({ changed: true });
    expect((await entryOf(db)).obsoleteAtMs).toBe(NOW);
    expect(await db.get(studioReviewNoticePendingPath(ADDRESS))).toBeNull();
    expect(await discovered(db)).toBe(true);
  });

  test("a Pause keeps the owed notice, and a Resume puts the production back into discovery for it when no other work is left", async () => {
    const db = await compiledStarter();
    // A notice owed with no discovery entry of its own: the Resume's wake has no work, so the notice alone must bring it back.
    await db.transaction(async (tx) => {
      tx.create(studioReviewNoticePath(ADDRESS, 1), {
        format: "studio-review-notice-v1", productionId: ADDRESS.productionId, version: 1, stageId: "storyboard",
        recipients: [{ accountId: "acct_reviewer", sentAtMs: null, failures: 0, dueAtMs: NOW }],
      } satisfies ReviewNoticeRecord);
      tx.create(studioReviewNoticePendingPath(ADDRESS), { format: "studio-review-notices-pending-v1", versions: [1] });
    });
    await pauseStudioProduction(studioRuntime(db), ADDRESS, OWNER, allowed);
    expect(await hasPendingReviewNotices(db, ADDRESS)).toBe(true);
    expect(await discovered(db)).toBe(false);
    const view = await readStudioResumeView(studioRuntime(db), ADDRESS, OWNER, allowed);
    expect(view.refusal).toBeNull();
    await resumeStudioProduction(studioRuntime(db), ADDRESS, OWNER, view, allowed);
    expect(await discovered(db)).toBe(true);
    expect((await entryOf(db)).sentAtMs).toBeNull();
  });

  test("a send permit for a mail in flight blocks Archive until it completes", async () => {
    const db = await compiledStarter();
    await oweNotice(db);
    const permit = await armStudioSendPermit({ db, clock, maxClockSkewMs: 1_000 }, ADDRESS, { kind: "mail", subject: { version: 1 }, expectedEpoch: null, ttlMs: 10_000 });
    await permit.authorize();
    permit.signal();
    await expect(archiveStudioProduction(studioRuntime(db), ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
    expect((await entryOf(db)).obsoleteAtMs).toBeUndefined();
    await permit.complete();
    expect(await archiveStudioProduction(studioRuntime(db), ADDRESS, OWNER)).toEqual({ changed: true });
  });
});

describe("the sweep's step for owed review mail", () => {
  test("a journal act that fails does not defer the owed mail", async () => {
    const db = await compiledStarter();
    await oweNotice(db);
    await db.transaction(async (tx) => {
      const journal = await prepareStudioActJournal(tx, ADDRESS, NOW);
      journal.append({ kind: "stage_call", stageId: "storyboard", callId: "call-2" });
      journal.write();
    });
    const calls: Calls = { notices: 0, journal: 0, settled: 0 };
    await nudgeStudioWork(sweepRuntime(db, calls, { journalFails: true }), ADDRESS, { budgetMs: 10_000 });
    expect(calls.journal).toBe(1);
    expect(calls.notices).toBe(1);
  });

  test("owed mail that fails does not stop the journal or the rest of the pass", async () => {
    const db = await compiledStarter();
    await oweNotice(db);
    await db.transaction(async (tx) => {
      const journal = await prepareStudioActJournal(tx, ADDRESS, NOW);
      journal.append({ kind: "stage_call", stageId: "storyboard", callId: "call-3" });
      journal.write();
    });
    const calls: Calls = { notices: 0, journal: 0, settled: 0 };
    await nudgeStudioWork(sweepRuntime(db, calls, { noticesFail: true }), ADDRESS, { budgetMs: 10_000 });
    expect(calls.journal).toBe(1);
    expect(calls.notices).toBe(1);
    expect(calls.settled).toBe(1);
  });

  test("a pass whose budget is spent starts no mail", async () => {
    const db = await compiledStarter();
    await oweNotice(db);
    const calls: Calls = { notices: 0, journal: 0, settled: 0 };
    // Every read of the clock moves it on a minute: the pass's one-second budget is spent by the time it reaches the mail.
    let ticks = 0;
    await nudgeStudioWork(sweepRuntime(db, calls, { clock: () => NOW + 60_000 * ticks++ }), ADDRESS, { budgetMs: 1_000 });
    expect(calls.notices).toBe(0);
    expect((await entryOf(db)).sentAtMs).toBeNull();
  });
});

describe("every opening of a production's review carries its notice", () => {
  const read = (relative: string) => readFileSync(new URL(`../../src/hosted/studio/${relative}`, import.meta.url), "utf8");
  const OPENERS = /openStudio(StillRound|TakeRound|CutReview|IntentReview|Escalation)\b/;

  test("a production's review is opened only through a round, which commits the notice, or through the greenlight, which does the same", () => {
    // Rounds name an opener; `openStudioRound` runs it under the notice record. Nothing else outside the controller opens a version.
    const callers = ["greenlight.ts", "production-rounds.ts", "screening.ts", "stages/cut-review.ts"];
    expect(read("rounds.ts")).toContain("withReviewNoticeRecord(rt.db, address,");
    expect(read("greenlight.ts")).toContain("withReviewNoticeRecord(db, address,");
    for (const file of callers) expect(read(file)).toMatch(OPENERS);
    // No other source file opens one: a new opener must be added here, under the notice record, or be a round.
    const others = ["rounds.ts", "production-work.ts", "animatic-make.ts", "audio/continuation.ts", "stages/storyboard.ts", "front-door.ts"];
    for (const file of others) expect(read(file)).not.toMatch(OPENERS);
  });
});
