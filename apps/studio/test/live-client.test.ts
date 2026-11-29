import { describe, expect, test } from "bun:test";
import {
  coalescedRefresh, LIVE_POLL_HIDDEN_MS, LIVE_POLL_MS, LIVE_PRESENCE_MS, LIVE_READY_MS, LIVE_STREAM_AGAIN_MS, presenceWords, readLiveBaseline, startLive,
  type LiveChanges, type LiveEnv, type LiveEvent, type LiveSource, type LiveViewer,
} from "../web/live.ts";

class FakeSource implements LiveSource {
  readonly listeners = new Map<string, ((event: { readonly data?: string }) => void)[]>();
  closed = false;
  readyState = 0;
  onerror: ((event: unknown) => void) | null = null;
  constructor(readonly url: string) {}
  addEventListener(type: string, listener: (event: { readonly data?: string }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
  emit(type: string, data?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(data === undefined ? {} : { data: JSON.stringify(data) });
  }
}

/** A cursor as the page sees one: a string it keeps and gives back. */
const entry = (seq: string, stages: LiveEvent["stages"] = "all"): LiveEvent => ({ seq, at: "2026-11-20T10:00:00.000Z", stages, kinds: ["work"] });
const answer = (seq: string, extra: Partial<LiveChanges> = {}): LiveChanges => ({ seq, events: [], reset: false, presence: [], ...extra });
const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 6; turn++) await Promise.resolve();
};

/** A world the connection reaches through: sources that say what a test tells them, and a clock a test moves. */
function world() {
  const sources: FakeSource[] = [];
  const reads: string[] = [];
  const posts: { readonly url: string; readonly body: unknown }[] = [];
  const log: string[] = [];
  const timers = new Map<number, { readonly at: number; readonly run: () => void }>();
  let now = 0;
  let nextId = 1;
  let hidden = false;
  let reply: () => Promise<LiveChanges> = async () => answer("C0");
  const env: LiveEnv = {
    open: (url) => {
      const source = new FakeSource(url);
      sources.push(source);
      return source;
    },
    read: (url) => {
      reads.push(url);
      return reply();
    },
    post: async (url, body) => {
      posts.push({ url, body });
    },
    after: (ms, run) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, run });
      return () => void timers.delete(id);
    },
    hidden: () => hidden,
  };
  const handlers = {
    onChange: (event: LiveEvent) => void log.push(`change:${event.seq}`),
    onReset: () => void log.push("reset"),
    onPresence: (viewers: readonly LiveViewer[]) => void log.push(`presence:${viewers.map((viewer) => viewer.name).join("+")}`),
    onState: (state: string) => void log.push(`state:${state}`),
  };
  async function advance(ms: number): Promise<void> {
    const target = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      now = due[1].at;
      timers.delete(due[0]);
      due[1].run();
      await flush();
    }
    now = target;
  }
  return {
    env, handlers, sources, reads, posts, log, advance,
    answerWith: (next: () => Promise<LiveChanges>) => void (reply = next),
    hide: (value: boolean) => void (hidden = value),
    timersLeft: () => timers.size,
  };
}

describe("the live connection uses the stream once the server says ready", () => {
  test("changes, who is here and a reset arrive in order, and an end opens the stream again after the last cursor", async () => {
    const w = world();
    startLive("prod 1", w.handlers, w.env, { after: "B0" });
    expect(w.sources[0]!.url).toBe("/api/studio/productions/prod%201/events?after=B0");
    w.sources[0]!.emit("ready", { seq: "B0" });
    w.sources[0]!.emit("change", entry("C5"));
    w.sources[0]!.emit("presence", { viewers: [{ name: "Another reviewer", stageId: "storyboard" }] });
    w.sources[0]!.emit("reset", { seq: "C9" });
    expect(w.log).toEqual(["state:live", "change:C5", "presence:Another reviewer", "reset"]);
    w.sources[0]!.emit("end", { reason: "renew" });
    expect(w.sources[0]!.closed).toBe(true);
    expect(w.sources[1]!.url).toBe("/api/studio/productions/prod%201/events?after=C9");
    expect(w.reads).toEqual([]);
  });

  test("a page whose reads were bound to a position is not told to read again when the stream says ready", async () => {
    const w = world();
    startLive("prod", w.handlers, w.env, { after: "B0" });
    w.sources[0]!.emit("ready", { seq: "B0" });
    // The server sent the entries after B0, which is what binding the reads to B0 is for.
    w.sources[0]!.emit("change", entry("C1", ["storyboard"]));
    expect(w.log).toEqual(["state:live", "change:C1"]);
  });

  test("a page whose reads were not bound reads once more on the first ready, and takes the stream's position, but not on a later one", async () => {
    const w = world();
    startLive("prod", w.handlers, w.env);
    expect(w.sources[0]!.url).toBe("/api/studio/productions/prod/events");
    w.sources[0]!.emit("ready", { seq: "S1" });
    expect(w.log).toEqual(["reset", "state:live"]);
    w.sources[0]!.emit("end", { reason: "renew" });
    expect(w.sources[1]!.url).toBe("/api/studio/productions/prod/events?after=S1");
    w.sources[1]!.emit("ready", { seq: "S1" });
    expect(w.log).toEqual(["reset", "state:live"]);
  });

  test("a stream that is not ready in five seconds is closed and the entries are read instead", async () => {
    const w = world();
    w.answerWith(async () => answer("C2", { events: [entry("C1"), entry("C2", ["storyboard"])], presence: [{ name: "owner@example.com", stageId: null }] }));
    startLive("prod", w.handlers, w.env, { after: "B0" });
    await w.advance(LIVE_READY_MS - 1);
    expect(w.sources[0]!.closed).toBe(false);
    await w.advance(1);
    expect(w.sources[0]!.closed).toBe(true);
    expect(w.reads).toEqual(["/api/studio/productions/prod/changes?after=B0"]);
    expect(w.log).toEqual(["state:polling", "change:C1", "change:C2", "presence:owner@example.com"]);
    await w.advance(LIVE_POLL_MS);
    // The next poll gives back the position the last one named, not the last entry's: a poll names where the page stands now.
    expect(w.reads[1]).toBe("/api/studio/productions/prod/changes?after=C2");
    w.hide(true);
    await w.advance(LIVE_POLL_MS);
    expect(w.reads.length).toBe(3);
    await w.advance(LIVE_POLL_HIDDEN_MS - 1);
    expect(w.reads.length).toBe(3);
    await w.advance(1);
    expect(w.reads.length).toBe(4);
  });

  test("a poll that names a position beyond the entries it carries moves the page there, so entries it may not see move nothing but it", async () => {
    const w = world();
    let step = 0;
    w.answerWith(async () => (step++ === 0 ? answer("P1") : answer("P1")));
    startLive("prod", w.handlers, w.env, { after: "B0" });
    await w.advance(LIVE_READY_MS);
    await w.advance(LIVE_POLL_MS);
    expect(w.reads).toEqual(["/api/studio/productions/prod/changes?after=B0", "/api/studio/productions/prod/changes?after=P1"]);
    expect(w.log).not.toContain("reset");
  });

  test("a poll with no position to give reads the production again once, then gives the position it was told", async () => {
    const w = world();
    w.answerWith(async () => answer("P1"));
    startLive("prod", w.handlers, w.env);
    await w.advance(LIVE_READY_MS);
    expect(w.reads).toEqual(["/api/studio/productions/prod/changes"]);
    expect(w.log).toEqual(["state:polling", "reset", "presence:"]);
    await w.advance(LIVE_POLL_MS);
    expect(w.reads[1]).toBe("/api/studio/productions/prod/changes?after=P1");
    expect(w.log.filter((line) => line === "reset").length).toBe(1);
  });

  test("a refusal that closes the stream is a poll at once, and the stream is tried again after five minutes from the last cursor", async () => {
    const w = world();
    w.answerWith(async () => answer("C7"));
    startLive("prod", w.handlers, w.env, { after: "C7" });
    w.sources[0]!.emit("ready", { seq: "C7" });
    w.sources[0]!.readyState = 2;
    w.sources[0]!.onerror?.({});
    await flush();
    expect(w.sources[0]!.closed).toBe(true);
    expect(w.reads).toEqual(["/api/studio/productions/prod/changes?after=C7"]);
    await w.advance(LIVE_STREAM_AGAIN_MS);
    expect(w.sources.length).toBe(2);
    expect(w.sources[1]!.url).toBe("/api/studio/productions/prod/events?after=C7");
    // The new stream says ready, so nothing is read from here on.
    w.sources[1]!.emit("ready", { seq: "C7" });
    const reads = w.reads.length;
    await w.advance(LIVE_POLL_MS * 3);
    expect(w.reads.length).toBe(reads);
  });

  test("a stream the browser is reopening by itself is a poll if it is not ready again in five seconds", async () => {
    const w = world();
    startLive("prod", w.handlers, w.env, { after: "B0" });
    w.sources[0]!.emit("ready", { seq: "B0" });
    w.sources[0]!.readyState = 0;
    w.sources[0]!.onerror?.({});
    await w.advance(LIVE_READY_MS - 1);
    expect(w.reads).toEqual([]);
    w.sources[0]!.emit("ready", { seq: "B0" });
    await w.advance(LIVE_READY_MS);
    expect(w.reads).toEqual([]);
    w.sources[0]!.onerror?.({});
    await w.advance(LIVE_READY_MS);
    expect(w.reads.length).toBe(1);
  });

  test("an outage that fails again and again is a poll five seconds after its first failure, however often the browser tries", async () => {
    const w = world();
    startLive("prod", w.handlers, w.env, { after: "B0" });
    w.sources[0]!.emit("ready", { seq: "B0" });
    w.sources[0]!.readyState = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      w.sources[0]!.onerror?.({});
      await w.advance(1000);
    }
    expect(w.reads).toEqual([]);
    w.sources[0]!.onerror?.({});
    await w.advance(1000);
    expect(w.reads.length).toBe(1);
  });
});

describe("a connection that cannot be reached says so, and says when it is back", () => {
  test("three failed polls in a row are lost, and the first read that works is back and reads the production afresh", async () => {
    const w = world();
    let fail = true;
    w.answerWith(async () => {
      if (fail) throw new Error("down");
      return answer("C3", { events: [entry("C3")] });
    });
    startLive("prod", w.handlers, w.env, { after: "B0" });
    await w.advance(LIVE_READY_MS);
    expect(w.log).toEqual([]);
    await w.advance(LIVE_POLL_MS);
    expect(w.log).toEqual([]);
    await w.advance(LIVE_POLL_MS);
    expect(w.log).toEqual(["state:lost"]);
    fail = false;
    await w.advance(LIVE_POLL_MS);
    expect(w.log).toEqual(["state:lost", "state:polling", "reset", "change:C3", "presence:"]);
  });

  test("a poll that works in between keeps the count from reaching three", async () => {
    const w = world();
    let step = 0;
    w.answerWith(async () => {
      if (step++ % 3 === 2) return answer("C0");
      throw new Error("down");
    });
    startLive("prod", w.handlers, w.env, { after: "B0" });
    await w.advance(LIVE_READY_MS + LIVE_POLL_MS * 6);
    expect(w.log).not.toContain("state:lost");
    expect(w.log).toContain("state:polling");
  });

  test("a reset from a poll says the production is to be read afresh, and its cursor is the next one asked from", async () => {
    const w = world();
    w.answerWith(async () => answer("R1", { reset: true, events: [entry("IGNORED")] }));
    startLive("prod", w.handlers, w.env, { after: "B0" });
    await w.advance(LIVE_READY_MS);
    expect(w.log).toEqual(["state:polling", "reset", "presence:"]);
    await w.advance(LIVE_POLL_MS);
    expect(w.reads[1]).toBe("/api/studio/productions/prod/changes?after=R1");
  });
});

describe("the page's position before it reads", () => {
  test("is the cursor a poll without one answers with, or null when that cannot be read", async () => {
    const w = world();
    w.answerWith(async () => answer("B9"));
    expect(await readLiveBaseline("prod 1", w.env)).toBe("B9");
    expect(w.reads).toEqual(["/api/studio/productions/prod%201/changes"]);
    w.answerWith(async () => { throw new Error("down"); });
    expect(await readLiveBaseline("prod", w.env)).toBeNull();
  });
});

describe("which stage the page shows", () => {
  test("is said at once, every thirty seconds while the page is visible, and never after stop", async () => {
    const w = world();
    const live = startLive("prod", w.handlers, w.env, { after: "B0" });
    w.sources[0]!.emit("ready", { seq: "B0" });
    live.setStage("storyboard");
    await flush();
    expect(w.posts).toEqual([{ url: "/api/studio/productions/prod/presence", body: { stageId: "storyboard" } }]);
    await w.advance(LIVE_PRESENCE_MS);
    expect(w.posts.length).toBe(2);
    w.hide(true);
    await w.advance(LIVE_PRESENCE_MS);
    expect(w.posts.length).toBe(2);
    w.hide(false);
    live.setStage(null);
    await flush();
    expect(w.posts.at(-1)?.body).toEqual({ stageId: null });
    live.stop();
    expect(w.sources[0]!.closed).toBe(true);
    expect(w.timersLeft()).toBe(0);
    const posts = w.posts.length;
    await w.advance(LIVE_PRESENCE_MS * 4);
    expect(w.posts.length).toBe(posts);
    expect(w.reads).toEqual([]);
  });
});

describe("who is on a stage, in words", () => {
  const viewer = (name: string, stageId: string | null): LiveViewer => ({ name, stageId });
  test("nobody, one reviewer, several, names and more than three", () => {
    expect(presenceWords([], "storyboard")).toBeNull();
    expect(presenceWords([viewer("a@example.com", "sources")], "storyboard")).toBeNull();
    expect(presenceWords([viewer("Another reviewer", "storyboard")], "storyboard")).toBe("Also here: Another reviewer");
    expect(presenceWords([viewer("Another reviewer", "storyboard"), viewer("Another reviewer", "storyboard")], "storyboard")).toBe("Also here: 2 other reviewers");
    expect(presenceWords([viewer("owner@example.com", "storyboard"), viewer("Another reviewer", "storyboard")], "storyboard")).toBe("Also here: owner@example.com, Another reviewer");
    const four = ["a", "b", "c", "d"].map((name) => viewer(`${name}@example.com`, "storyboard"));
    expect(presenceWords(four, "storyboard")).toBe("Also here: a@example.com, b@example.com, c@example.com and 1 more");
    expect(presenceWords([...four, viewer("Another reviewer", "storyboard"), viewer("Another reviewer", "storyboard")], "storyboard")).toBe("Also here: a@example.com, b@example.com, c@example.com and 3 more");
    expect(presenceWords([viewer("a@example.com", "storyboard"), viewer("a@example.com", "storyboard")], "storyboard")).toBe("Also here: a@example.com");
  });
});

describe("the refresh a page runs when changes arrive", () => {
  /** A refresh whose reads a test finishes by hand, on a clock a test moves. */
  function refreshing(gapMs = 500) {
    const w = world();
    const reads: { readonly viewNamed: boolean; readonly finish: (failed?: boolean) => void }[] = [];
    const refresh = coalescedRefresh({
      gapMs, after: w.env.after,
      read: (viewNamed) => {
        const { promise, resolve, reject } = Promise.withResolvers<void>();
        reads.push({ viewNamed, finish: (failed) => (failed === true ? reject(new Error("the read failed")) : resolve()) });
        return promise;
      },
    });
    return { w, reads, refresh };
  }

  test("reads once for changes that arrive within the gap, and the stage when any of them named it", async () => {
    const { w, reads, refresh } = refreshing();
    refresh.touch(false);
    refresh.touch(true);
    refresh.touch(false);
    expect(reads.length).toBe(0);
    await w.advance(499);
    expect(reads.length).toBe(0);
    await w.advance(1);
    expect(reads.map((read) => read.viewNamed)).toEqual([true]);
    reads[0]!.finish();
    await flush();
    await w.advance(5000);
    expect(reads.length).toBe(1);
  });

  test("reads nothing until something changes", async () => {
    const { w, reads } = refreshing();
    await w.advance(60_000);
    expect(reads.length).toBe(0);
  });

  test("a change that arrives while a read runs is read once more after it, not lost, and not run alongside it", async () => {
    const { w, reads, refresh } = refreshing();
    refresh.touch(false);
    await w.advance(500);
    expect(reads.map((read) => read.viewNamed)).toEqual([false]);
    // Two more arrive while that read is still going: the first read may have taken its snapshot before either was committed.
    refresh.touch(true);
    refresh.touch(false);
    await w.advance(5000);
    expect(reads.length).toBe(1);
    reads[0]!.finish();
    await flush();
    await w.advance(499);
    expect(reads.length).toBe(1);
    await w.advance(1);
    expect(reads.map((read) => read.viewNamed)).toEqual([false, true]);
    // Nothing more came in while that one ran, so nothing more is read.
    reads[1]!.finish();
    await flush();
    await w.advance(60_000);
    expect(reads.length).toBe(2);
  });

  test("a read that fails does not stop the next one", async () => {
    const { w, reads, refresh } = refreshing();
    refresh.touch(true);
    await w.advance(500);
    refresh.touch(false);
    reads[0]!.finish(true);
    await flush();
    await w.advance(500);
    expect(reads.map((read) => read.viewNamed)).toEqual([true, false]);
  });

  test("stop cancels a read that is waiting and queues none", async () => {
    const { w, reads, refresh } = refreshing();
    refresh.touch(true);
    refresh.stop();
    await w.advance(60_000);
    expect(reads.length).toBe(0);
    expect(w.timersLeft()).toBe(0);
    refresh.touch(true);
    await w.advance(60_000);
    expect(reads.length).toBe(0);
  });
});
