import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { TEST_READINESS } from "../../../../apps/studio/proof/archive-readiness-fixture.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { StateDatabase } from "../../src/hosted/production-state.ts";
import { prepareStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { readStudioChangeSendIndex, studioChangeSendReadinessPath, writeStudioChangeSendIndex } from "../../src/hosted/studio/change-send-index.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { INTENT_UNIT, studioChangeSendPath, studioDigest, type StudioPerson, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, recompileStudioPlan, startStudioIntent } from "../../src/hosted/studio/controller.ts";
import { STUDIO_CHANGE_REQUEST_SENT_FORMAT } from "../../src/hosted/studio/kind.ts";
import { archiveStudioProduction, pauseStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { deliverReviewNotices, hasPendingReviewNotices, prepareCancelReviewNotices, prepareReviewNotices, studioReviewNoticePath, studioReviewNoticePendingPath, type ReviewNoticePending, type ReviewNoticeRecord } from "../../src/hosted/studio/review-notices.ts";
import { armStudioSendPermit, studioMailPermitsPath, studioSendPermitsPath } from "../../src/hosted/studio/send-permit.ts";
import { seedStudioStarter } from "../../src/hosted/studio/starter.ts";
import { nudgeStudioWork, readStudioOpenWork, sweepStudioWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { armStudioSendPermit as armPreviousSendPermit, studioSendPermitsBlockArchive as previousBlocksArchive } from "./fixtures/send-permit-previous.ts";
import { withSimulatedHoldWriterCutover, wrapSimulatedMemoryDatabase } from "./fixtures/hold-cutover-simulation.ts";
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

function sweepRuntime(db: StateDatabase, calls: Calls, behaviour: {
  readonly journalFails?: boolean; readonly noticesFail?: boolean; readonly clock?: () => number;
  readonly ended?: { readonly refused: number; readonly unresolved: number }; readonly lines?: string[];
} = {}): StudioWorkRuntime {
  return {
    db, clock: behaviour.clock ?? clock, maxClockSkewMs: 1_000, workerId: "notice-hold-test", leaseMs: 60_000, releaseKey: studioDigest("release"),
    async stepMedia() { throw new Error("unexpected media step"); },
    async stepGeneration() { throw new Error("unexpected generation step"); },
    async afterWork() { throw new Error("unexpected after-work delivery"); },
    async deliverJournalAct() { calls.journal++; if (behaviour.journalFails === true) throw new Error("injected journal failure"); return "delivered"; },
    async deliverReviewNotices() { calls.notices++; if (behaviour.noticesFail === true) throw new Error("injected notice failure"); return behaviour.ended; },
    async reconcileUnknown() { throw new Error("unexpected reconciliation"); },
    async settle() { calls.settled++; return 0; }, async productions() { return []; },
    log(line) { behaviour.lines?.push(line); },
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

/** `count` versions owed one notice each for one reviewer, with the discovery entry, as each version's own transaction writes them. */
async function oweNotices(db: StateDatabase, count = 1): Promise<void> {
  for (let version = 1; version <= count; version++) {
    await db.transaction(async (tx) => {
      const notices = await prepareReviewNotices(tx, ADDRESS, NOW, ["acct_reviewer"]);
      notices.create(version, "storyboard");
    });
  }
}
const oweNotice = (db: StateDatabase) => oweNotices(db, 1);

const discovered = async (db: StateDatabase) => (await readStudioOpenWork(db)).some((entry) => entry.productionId === ADDRESS.productionId);
const entryOf = async (db: StateDatabase, version = 1) => (await db.get<ReviewNoticeRecord>(studioReviewNoticePath(ADDRESS, version)))!.recipients[0]!;

describe("the review-open mail across Pause, Resume and Archive", () => {
  test("Archive cancels the owed notices with one write, and takes the production out of discovery when nothing else keeps it there", async () => {
    const db = await compiledStarter();
    await oweNotice(db);
    expect(await discovered(db)).toBe(true);
    expect(await archiveStudioProduction(studioRuntime(db), ADDRESS, OWNER)).toEqual({ changed: true });
    // The cutoff is on the index; the record is retired later, when a deliverer reaches it.
    expect(await db.get<ReviewNoticePending>(studioReviewNoticePendingPath(ADDRESS))).toMatchObject({ versions: [1], cancelled: { throughVersion: 1, atMs: NOW } });
    expect((await entryOf(db)).obsoleteAtMs).toBeUndefined();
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
    expect(await db.get(studioReviewNoticePendingPath(ADDRESS))).toMatchObject({ cancelled: { throughVersion: 1 } });
    expect(await hasPendingReviewNotices(db, ADDRESS)).toBe(false);
    expect(await discovered(db)).toBe(true);
  });

  test("Archive keeps the discovery entry for a pending gate that has no other listed obligation", async () => {
    const db = await compiledStarter();
    await oweNotice(db);
    // A queued gate action is not busy for Archive and is not an obligation Archive lists: only the checks `clearStudioOpenWork` makes see it.
    await startStudioIntent(db, ADDRESS, { clock });
    await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "instrument" }, { clock, maxClockSkewMs: 1_000, release: STUDIO_GATE_RELEASE, expectedEpoch: null });
    expect(await archiveStudioProduction(studioRuntime(db), ADDRESS, OWNER)).toEqual({ changed: true });
    expect(await hasPendingReviewNotices(db, ADDRESS)).toBe(false);
    expect(await discovered(db)).toBe(true);
  });

  test("Archive with 70 owed notice versions is one write for the notices, and the deliverer retires each record when it reaches it", async () => {
    const db = await compiledStarter();
    await oweNotices(db, 70);
    expect(await archiveStudioProduction(studioRuntime(db), ADDRESS, OWNER)).toEqual({ changed: true });
    expect(await db.get<ReviewNoticePending>(studioReviewNoticePendingPath(ADDRESS))).toMatchObject({ cancelled: { throughVersion: 70, atMs: NOW } });
    // Not one of the 70 records was written by Archive.
    for (const version of [1, 35, 70]) expect((await entryOf(db, version)).obsoleteAtMs).toBeUndefined();
    expect(await hasPendingReviewNotices(db, ADDRESS)).toBe(false);
    expect(await discovered(db)).toBe(false);
  });

  test("Archive with owed notices and stale change-send claims at the old limit still fits its write budget", async () => {
    // 57 is the most that fit beside the cutoff and the discovery writes; 60 was the most that fit before them; 61 starts a cleanup batch.
    for (const size of [57, 58, 60, 61]) {
      const db = await compiledStarter();
      await oweNotice(db);
      const requests = Array.from({ length: size }, (_, index) => `request-${index}`);
      await db.transaction(async (tx) => {
        for (const requestId of requests) tx.set(studioChangeSendPath(ADDRESS.accountId, ADDRESS.productionId, requestId), { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, state: "sending", claimId: `ended-${requestId}`, expiresAtMs: 0 });
        writeStudioChangeSendIndex(tx, ADDRESS, requests);
      });
      const writes: number[] = [];
      const counted: StateDatabase = wrapSimulatedMemoryDatabase(db, {
        get: (path) => db.get(path), listActions: (...args) => db.listActions(...args),
        transaction: (body) => db.transaction(async (tx) => {
          let count = 0;
          const value = await body({
            get: (path) => tx.get(path),
            create: (path, document) => { count++; tx.create(path, document); },
            set: (path, document) => { count++; tx.set(path, document); },
            delete: (path) => { count++; tx.delete(path); },
          });
          writes.push(count);
          return value;
        }),
      });
      expect(await archiveStudioProduction(studioRuntime(counted), ADDRESS, OWNER)).toEqual({ changed: true });
      expect(Math.max(...writes)).toBeLessThanOrEqual(64);
      expect(await db.get(studioReviewNoticePendingPath(ADDRESS))).toMatchObject({ cancelled: { throughVersion: 1 } });
      expect(await readStudioChangeSendIndex(db, ADDRESS)).toEqual([]);
    }
  });

  test("a deliverer that reaches cancelled versions closes each without a request, and drops the index with the last", async () => {
    const db = await compiledStarter();
    await oweNotices(db, 70);
    await db.transaction(async (tx) => {
      const cancelled = await prepareCancelReviewNotices(tx, ADDRESS, NOW + 7);
      expect(cancelled.documents).toHaveLength(1);
      cancelled.write();
    });
    const sent: number[] = [];
    const outcome = await deliverReviewNotices({ db, clock, maxClockSkewMs: 1_000, log: () => undefined }, ADDRESS, async ({ version }) => { sent.push(version.version); return "sent"; });
    expect(sent).toEqual([]);
    expect(outcome.obsolete).toBe(70);
    expect((await entryOf(db, 1)).obsoleteAtMs).toBe(NOW + 7);
    expect((await entryOf(db, 70)).obsoleteAtMs).toBe(NOW + 7);
    expect(await db.get(studioReviewNoticePendingPath(ADDRESS))).toBeNull();
  });

  test("a version opened after the cutoff is not cancelled by it", async () => {
    const db = await compiledStarter();
    await oweNotices(db, 2);
    await db.transaction(async (tx) => { (await prepareCancelReviewNotices(tx, ADDRESS, NOW)).write(); });
    await db.transaction(async (tx) => { (await prepareReviewNotices(tx, ADDRESS, NOW, ["acct_reviewer"])).create(3, "storyboard"); });
    expect(await hasPendingReviewNotices(db, ADDRESS)).toBe(true);
    const index = (await db.get<ReviewNoticePending>(studioReviewNoticePendingPath(ADDRESS)))!;
    expect(index).toMatchObject({ versions: [1, 2, 3], cancelled: { throughVersion: 2 } });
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

  test("a send permit for a mail in flight blocks Archive and Pause until it completes", async () => {
    const db = await compiledStarter();
    await oweNotice(db);
    const permit = await armStudioSendPermit({ db, clock, maxClockSkewMs: 1_000 }, ADDRESS, { kind: "mail", subject: { version: 1 }, expectedEpoch: null, ttlMs: 10_000 });
    await permit.authorize();
    permit.signal();
    await expect(archiveStudioProduction(studioRuntime(db), ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
    await expect(pauseStudioProduction(studioRuntime(db), ADDRESS, OWNER, allowed)).rejects.toMatchObject({ code: "busy" });
    expect((await entryOf(db)).obsoleteAtMs).toBeUndefined();
    expect(await db.get(studioReviewNoticePendingPath(ADDRESS))).not.toMatchObject({ cancelled: expect.anything() });
    await permit.complete();
    expect(await archiveStudioProduction(studioRuntime(db), ADDRESS, OWNER)).toEqual({ changed: true });
  });
});

describe("a revert is safe: the previous revision never reads the mail permit document", () => {
  const PREVIOUS = (db: StateDatabase, now: () => number) => ({ db, clock: now, maxClockSkewMs: 1_000 });
  const model = { kind: "gcs", subject: { model: "call" }, expectedEpoch: null, ttlMs: 10_000 } as const;

  test("a production with a live and with an expired mail permit still arms a model send under the previous revision's reader", async () => {
    const db = await compiledStarter();
    await oweNotice(db);
    // The new revision's request opened its wire and the process died: the permit is left live.
    const live = await armStudioSendPermit({ db, clock, maxClockSkewMs: 1_000 }, ADDRESS, { kind: "mail", subject: { version: 1 }, expectedEpoch: null, ttlMs: 10_000 });
    await live.authorize();
    live.signal();
    // It is in its own document: the shared one, which the previous revision validates, holds nothing of it.
    expect(await db.get(studioSendPermitsPath(ADDRESS))).toBeNull();
    expect(await db.get(studioMailPermitsPath(ADDRESS))).not.toBeNull();
    const during = await armPreviousSendPermit(PREVIOUS(db, clock), ADDRESS, model);
    await during.authorize();
    during.signal();
    await during.complete();
    // And after the mail permit has expired: it still lies there, and the previous reader still never sees it.
    const later = () => NOW + 120_000;
    expect(await db.get(studioMailPermitsPath(ADDRESS))).not.toBeNull();
    const after = await armPreviousSendPermit(PREVIOUS(db, later), ADDRESS, model);
    await after.authorize();
    after.signal();
    await after.complete();
    expect(await previousBlocksArchive(db, ADDRESS, later(), 1_000)).toBe(false);
  });

  test("control: the same permit in the shared document, the layout this change replaced, stops the previous reader even after it expired", async () => {
    const db = await compiledStarter();
    await db.transaction(async (tx) => tx.set(studioSendPermitsPath(ADDRESS), {
      format: "studio-send-permits-v1",
      entries: { "11111111-1111-4111-8111-111111111111": { id: "11111111-1111-4111-8111-111111111111", kind: "mail", epoch: null, subjectDigest: studioDigest({ version: 1 }), expiresAtMs: NOW - 3_600_000 } },
    }));
    await expect(armPreviousSendPermit(PREVIOUS(db, clock), ADDRESS, model)).rejects.toThrow("invalid studio send permit");
  });

  test("Archive and Pause of this revision read both documents: a live permit in either blocks", async () => {
    const db = await compiledStarter();
    const shared = await armStudioSendPermit({ db, clock, maxClockSkewMs: 1_000 }, ADDRESS, { ...model, kind: "gcs" });
    await shared.authorize();
    await expect(archiveStudioProduction(studioRuntime(db), ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
    shared.signal();
    await shared.complete();
    const mail = await armStudioSendPermit({ db, clock, maxClockSkewMs: 1_000 }, ADDRESS, { kind: "mail", subject: { version: 1 }, expectedEpoch: null, ttlMs: 10_000 });
    await expect(pauseStudioProduction(studioRuntime(db), ADDRESS, OWNER, allowed)).rejects.toMatchObject({ code: "busy" });
    await mail.release();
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

  test("notices that ended unresolved or refused are counted in the sweep's result and its report line", async () => {
    const db = await compiledStarter();
    await oweNotice(db);
    const calls: Calls = { notices: 0, journal: 0, settled: 0 };
    const lines: string[] = [];
    const result = await sweepStudioWork(sweepRuntime(db, calls, { ended: { refused: 1, unresolved: 2 }, lines }), { budgetMs: 60_000 });
    expect(calls.notices).toBe(1);
    expect(result.noticesEnded).toBe(3);
    expect(lines.find((line) => line.startsWith("studio work sweep:"))).toContain("3 review notices ended unsent");
  });
});

// A naming convention check, not a call-path or type proof: it fails when a new source names the raw opener or a delegate, or when an
// adapter's source loses its wrapper text. It does not stop a route that imports an exported round descriptor and calls its `.open`
// with a plain database; the adapters' behaviour is pinned by the tests in rounds.test.ts (a record per opening, none for the raw delegate).
describe("every opening of a production's review carries its notice (naming convention)", () => {
  const ROOT = new URL("../../../../", import.meta.url).pathname;
  const read = (relative: string) => readFileSync(new URL(`../../src/hosted/studio/${relative}`, import.meta.url), "utf8");
  /** Every non-test TypeScript source of the production code: the pipeline's, the studio app's and the studio scripts. */
  function sources(): readonly string[] {
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, item.name);
        if (item.isDirectory()) { if (item.name !== "node_modules" && item.name !== "test") walk(path); }
        else if (item.name.endsWith(".ts") && !item.name.endsWith(".test.ts")) found.push(relative(ROOT, path));
      }
    };
    for (const root of ["packages/pipeline/src", "apps/studio", "scripts/studio"]) walk(join(ROOT, root));
    return found.sort();
  }
  const users = (pattern: RegExp) => sources().filter((file) => pattern.test(readFileSync(join(ROOT, file), "utf8")));
  const RAW = /\bopenStudioReviewVersion\b/;
  const DELEGATES = /\bopenStudio(StillRound|TakeRound|CutReview|PackageReview|IntentReview|Escalation)\b/;
  const STUDIO = "packages/pipeline/src/hosted/studio/";

  test("the raw version opener is named only by the review module that defines it, the six controller delegates, and the lane that drives review records directly (by name)", () => {
    expect(users(RAW)).toEqual([
      "apps/studio/proof/lanes/l-f.ts", // lane exception: it writes review records with no mail to send
      "apps/studio/proof/lanes/l-ij-passages.ts", // lane exception: it opens one review version on a seeded production with no mail to send
      `${STUDIO}controller.ts`, // the six delegates
      `${STUDIO}review.ts`, // the definition
    ]);
    const controller = read("controller.ts");
    expect(controller.match(/\bopenStudioReviewVersion\(/g)).toHaveLength(6);
    for (const delegate of ["openStudioStillRound", "openStudioTakeRound", "openStudioCutReview", "openStudioPackageReview", "openStudioIntentReview", "openStudioEscalation"]) {
      expect(controller).toMatch(new RegExp(`export async function ${delegate}\\(`));
    }
  });

  test("the delegates are named only by the adapters, the controller itself, and the lanes and proof shots that drive them directly (by name)", () => {
    expect(users(DELEGATES)).toEqual([
      "apps/studio/proof/fixtures/delivery-production.ts", // fixture exception: opens a cut review on a seeded world
      "apps/studio/proof/lanes/l-prod.ts", // lane exception
      "apps/studio/proof/member-spend-authority.ts", // proof exception: opens the board review of a seeded production
      "apps/studio/proof/paid-shots.ts", // fixture exception
      "apps/studio/proof/study-animatic.ts", // study exception: opens the board review of a seeded production
      `${STUDIO}controller.ts`,
      `${STUDIO}delivery/release.ts`, // the round adapter: the release description (opened with notify off, Release preparation sends nothing)
      `${STUDIO}greenlight.ts`, // the greenlight adapter
      `${STUDIO}production-rounds.ts`, // the round adapter: still, take and escalation descriptions
      `${STUDIO}screening.ts`, // the round adapter: the screening description
      `${STUDIO}stages/cut-review.ts`, // the round adapter: the cut description
    ]);
  });

  test("both adapters' sources keep their notice-record wrapper text", () => {
    // A round runs its opener under `withReviewNoticeRecord`; the greenlight runs its own opener under it too.
    expect(read("rounds.ts")).toContain("withReviewNoticeRecord(rt.db, address,");
    expect(read("rounds.ts")).toContain("round.open(guarded, address,");
    expect(read("greenlight.ts")).toContain("withReviewNoticeRecord(db, address,");
    // The only places a round's `open` is called are the opener and the greenlight's own: a route that called one on the plain database would be a new file in this list.
    expect(users(/\.open\(\s*(db|rt\.db|this\.db)\b/).filter((file) => file.startsWith(STUDIO))).toEqual([]);
  });
});
