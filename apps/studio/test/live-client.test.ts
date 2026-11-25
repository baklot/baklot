import { describe, expect, test } from "bun:test";
import {
  LIVE_POLL_HIDDEN_MS, LIVE_POLL_MS, LIVE_PRESENCE_MS, LIVE_READY_MS, LIVE_STREAM_AGAIN_MS, presenceWords, startLive,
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

const entry = (seq: number, stages: LiveEvent["stages"] = "all"): LiveEvent => ({ seq, at: "2026-11-20T10:00:00.000Z", stages, kinds: ["work"] });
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
  let answer: () => Promise<LiveChanges> = async () => ({ seq: 0, events: [], reset: false, presence: [] });
  const env: LiveEnv = {
    open: (url) => {
      const source = new FakeSource(url);
      sources.push(source);
      return source;
    },
    read: (url) => {
      reads.push(url);
      return answer();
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
    answerWith: (next: () => Promise<LiveChanges>) => void (answer = next),
    hide: (value: boolean) => void (hidden = value),
    timersLeft: () => timers.size,
  };
}

describe("the live connection uses the stream once the server says ready", () => {
  test("changes, who is here and a reset arrive in order, and an end opens the stream again after the last entry", async () => {
    const w = world();
    startLive("prod 1", w.handlers, w.env);
    expect(w.sources[0]!.url).toBe("/api/studio/productions/prod%201/events");
    w.sources[0]!.emit("ready", { seq: 4 });
    w.sources[0]!.emit("change", entry(5));
    w.sources[0]!.emit("presence", { viewers: [{ name: "Another reviewer", stageId: "storyboard" }] });
    w.sources[0]!.emit("reset", { seq: 9 });
    expect(w.log).toEqual(["state:live", "change:5", "presence:Another reviewer", "reset"]);
    w.sources[0]!.emit("end", { reason: "renew" });
    expect(w.sources[0]!.closed).toBe(true);
    expect(w.sources[1]!.url).toBe("/api/studio/productions/prod%201/events?after=9");
    expect(w.reads).toEqual([]);
  });

  test("a stream that is not ready in five seconds is closed and the entries are read instead", async () => {
    const w = world();
    w.answerWith(async () => ({ seq: 2, events: [entry(1), entry(2, ["storyboard"])], reset: false, presence: [{ name: "owner@example.com", stageId: null }] }));
    startLive("prod", w.handlers, w.env);
    await w.advance(LIVE_READY_MS - 1);
    expect(w.sources[0]!.closed).toBe(false);
    await w.advance(1);
    expect(w.sources[0]!.closed).toBe(true);
    expect(w.reads).toEqual(["/api/studio/productions/prod/changes?after=0"]);
    expect(w.log).toEqual(["state:polling", "change:1", "change:2", "presence:owner@example.com"]);
    await w.advance(LIVE_POLL_MS);
    expect(w.reads[1]).toBe("/api/studio/productions/prod/changes?after=2");
    w.hide(true);
    await w.advance(LIVE_POLL_MS);
    expect(w.reads.length).toBe(3);
    await w.advance(LIVE_POLL_HIDDEN_MS - 1);
    expect(w.reads.length).toBe(3);
    await w.advance(1);
    expect(w.reads.length).toBe(4);
  });

  test("a refusal that closes the stream is a poll at once, and the stream is tried again after five minutes from the last entry", async () => {
    const w = world();
    w.answerWith(async () => ({ seq: 7, events: [], reset: false, presence: [] }));
    startLive("prod", w.handlers, w.env);
    w.sources[0]!.emit("ready", { seq: 7 });
    w.sources[0]!.readyState = 2;
    w.sources[0]!.onerror?.({});
    await flush();
    expect(w.sources[0]!.closed).toBe(true);
    expect(w.reads).toEqual(["/api/studio/productions/prod/changes?after=7"]);
    await w.advance(LIVE_STREAM_AGAIN_MS);
    expect(w.sources.length).toBe(2);
    expect(w.sources[1]!.url).toBe("/api/studio/productions/prod/events?after=7");
    // The new stream says ready, so nothing is read from here on.
    w.sources[1]!.emit("ready", { seq: 7 });
    const reads = w.reads.length;
    await w.advance(LIVE_POLL_MS * 3);
    expect(w.reads.length).toBe(reads);
  });

  test("a stream the browser is reopening by itself is a poll if it is not ready again in five seconds", async () => {
    const w = world();
    startLive("prod", w.handlers, w.env);
    w.sources[0]!.emit("ready", { seq: 1 });
    w.sources[0]!.readyState = 0;
    w.sources[0]!.onerror?.({});
    await w.advance(LIVE_READY_MS - 1);
    expect(w.reads).toEqual([]);
    w.sources[0]!.emit("ready", { seq: 1 });
    await w.advance(LIVE_READY_MS);
    expect(w.reads).toEqual([]);
    w.sources[0]!.onerror?.({});
    await w.advance(LIVE_READY_MS);
    expect(w.reads.length).toBe(1);
  });

  test("an outage that fails again and again is a poll five seconds after its first failure, however often the browser tries", async () => {
    const w = world();
    startLive("prod", w.handlers, w.env);
    w.sources[0]!.emit("ready", { seq: 1 });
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
      return { seq: 3, events: [entry(3)], reset: false, presence: [] };
    });
    startLive("prod", w.handlers, w.env);
    await w.advance(LIVE_READY_MS);
    expect(w.log).toEqual([]);
    await w.advance(LIVE_POLL_MS);
    expect(w.log).toEqual([]);
    await w.advance(LIVE_POLL_MS);
    expect(w.log).toEqual(["state:lost"]);
    fail = false;
    await w.advance(LIVE_POLL_MS);
    expect(w.log).toEqual(["state:lost", "state:polling", "reset", "change:3", "presence:"]);
  });

  test("a poll that works in between keeps the count from reaching three", async () => {
    const w = world();
    let step = 0;
    w.answerWith(async () => {
      if (step++ % 3 === 2) return { seq: 0, events: [], reset: false, presence: [] };
      throw new Error("down");
    });
    startLive("prod", w.handlers, w.env);
    await w.advance(LIVE_READY_MS + LIVE_POLL_MS * 6);
    expect(w.log).not.toContain("state:lost");
    expect(w.log).toContain("state:polling");
  });

  test("a reset from a poll says the production is to be read afresh, and its seq is the next cursor", async () => {
    const w = world();
    w.answerWith(async () => ({ seq: 120, events: [], reset: true, presence: [] }));
    startLive("prod", w.handlers, w.env);
    await w.advance(LIVE_READY_MS);
    expect(w.log).toEqual(["state:polling", "reset", "presence:"]);
    await w.advance(LIVE_POLL_MS);
    expect(w.reads[1]).toBe("/api/studio/productions/prod/changes?after=120");
  });
});

describe("which stage the page shows", () => {
  test("is said at once, every thirty seconds while the page is visible, and never after stop", async () => {
    const w = world();
    const live = startLive("prod", w.handlers, w.env);
    w.sources[0]!.emit("ready", { seq: 0 });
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
