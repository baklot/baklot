import { describe, expect, test } from "bun:test";
import { hostedProductionPath } from "../../../packages/pipeline/src/hosted/production-state.ts";
import {
  bumpStudioLive, isStudioLiveRecord, readStudioLiveHead, studioLiveHeadPath, studioPresencePath, withStudioLiveFeed, writeStudioPresence,
} from "../../../packages/pipeline/src/hosted/studio/live-feed.ts";
import { ArchiveResumeObserver } from "../proof/archive-resume-observer.ts";

/**
 * The lanes prove what the engine wrote ("Archive committed exactly its membership, hold and act") and what it left alone ("the
 * paused production's documents did not change") through this observer. The server wraps the store in the live feed, which writes its
 * own records to the store under it, after and apart from what a person or the engine did, so the observer sees them too unless it
 * knows they are not the engine's. CI found the archive-resume lane failing on exactly that: its proof of three writes saw four.
 */

const address = { accountId: "acct-observer", productionId: "prod-observer" };
const production = hostedProductionPath(address.accountId, address.productionId);
const clock = (): number => Date.UTC(2026, 10, 25, 9, 0, 0);

describe("the lanes' observer lists the engine's writes, not the live feed's records", () => {
  test("the feed's change log and presence are left out of the commits, of what a barrier matches, and of the snapshot", async () => {
    const observer = new ArchiveResumeObserver();
    // As the server does: the feed around the store, writing to the store under it.
    const live = withStudioLiveFeed(observer, { clock });
    const mark = observer.mark();
    const beforeEngine = observer.snapshot();
    // A barrier for a commit that touches a feed record is never reached: what a barrier sees is the engine's writes.
    const feedBarrier = observer.pauseAfterCommit((writes) => writes.some((write) => isStudioLiveRecord(write.path)));

    await live.transaction(async (tx) => {
      tx.set(`${production}/stageCalls/storyboard`, { call: 1 });
      tx.set("studioArchived/acct-observer", { archived: true });
    });
    await live.flushLive();

    // The feed did write its record, to the store under it.
    expect((await readStudioLiveHead(observer, address)).events.map((event) => [event.stages, event.kinds])).toEqual([[["storyboard"], ["call"]]]);
    expect(await observer.get(studioLiveHeadPath(address))).not.toBeNull();
    // And the observer lists the engine's two writes and nothing else, and its snapshot moved for them alone.
    expect(observer.writesSince(mark).map((write) => write.path)).toEqual([`${production}/stageCalls/storyboard`, "studioArchived/acct-observer"]);
    const afterEngine = observer.snapshot();
    expect(afterEngine).not.toBe(beforeEngine);
    expect(afterEngine).not.toContain("live/head");
    expect(await Promise.race([feedBarrier.reached.then(() => "reached"), Bun.sleep(50).then(() => "never")])).toBe("never");

    // A presence record, and a change log entry with no engine write beside it, change nothing it reports.
    await writeStudioPresence(live, address, { accountId: address.accountId, stageId: "storyboard" }, { clock });
    await bumpStudioLive(observer, address, { stages: ["storyboard"], kinds: ["note"] }, { clock });
    expect(await observer.get(studioPresencePath(address))).not.toBeNull();
    expect((await readStudioLiveHead(observer, address)).events.length).toBe(2);
    expect(observer.snapshot()).toBe(afterEngine);
    expect(observer.writesSince(mark).length).toBe(2);

    // An engine write is still listed, and moves the snapshot, when it is the only write.
    const quietMark = observer.mark();
    await observer.transaction(async (tx) => { tx.set(`${production}/stageNotes/storyboard`, { note: 1 }); });
    expect(observer.writesSince(quietMark).map((write) => write.path)).toEqual([`${production}/stageNotes/storyboard`]);
    expect(observer.snapshot()).not.toBe(afterEngine);
  });

  test("the feed's own records are the change log of a production and the presence of its stages, and nothing near them", () => {
    expect(isStudioLiveRecord(studioLiveHeadPath(address))).toBe(true);
    expect(isStudioLiveRecord(studioPresencePath(address))).toBe(true);
    for (const path of [
      `${production}/live/head/more`, `${production}/live`, `${production}/live/other`, `${production}/stageCalls/live/head`, production,
      "studioPresence/not-a-hash", `studioPresenceOther/${"a".repeat(64)}`, `studioPresence/${"a".repeat(64)}/more`, "hostedAccounts/a/productions/b/liveX/head",
    ]) {
      expect([path, isStudioLiveRecord(path)]).toEqual([path, false]);
    }
  });
});
