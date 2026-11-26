import { describe, expect, test } from "bun:test";
import { ApiError } from "../web/api.ts";
import { LIVE_POLL_MS, LIVE_READY_MS, type LiveChanges, type LiveEnv, type LiveEvent, type LiveSource } from "../web/live.ts";
import { holdWorkspaceLive } from "../web/workspace-live.ts";

class FakeSource implements LiveSource {
  readonly listeners = new Map<string, ((event: { readonly data?: string }) => void)[]>();
  closed = false;
  readyState = 0;
  onerror: ((event: unknown) => void) | null = null;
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

const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 8; turn++) await Promise.resolve();
};
const refused = (status: number): ApiError => new ApiError(status, status === 401 ? "unauthenticated" : "not_found", {});
const change: LiveEvent = { seq: "C1", at: "2026-11-20T10:00:00.000Z", stages: "all", kinds: ["team"] };

const flushAll = async (): Promise<void> => { for (let turn = 0; turn < 20; turn++) await Promise.resolve(); };

/** A page held on a fake connection and a clock a test moves, with what each read of the page answers set by the test. */
function world() {
  const sources: FakeSource[] = [];
  const timers = new Map<number, { readonly at: number; readonly run: () => void }>();
  let now = 0;
  let nextId = 1;
  let feed: () => Promise<LiveChanges> = async () => ({ seq: "C0", events: [], reset: false, presence: [] });
  let answer: () => Promise<unknown> = async () => ({ view: "same" });
  const env: LiveEnv = {
    open: () => {
      const source = new FakeSource();
      sources.push(source);
      return source;
    },
    read: () => feed(),
    post: async () => undefined,
    after: (ms, run) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, run });
      return () => void timers.delete(id);
    },
    hidden: () => false,
  };
  const states: string[] = [];
  let redraws = 0;
  const refusals: number[] = [];
  let reads = 0;
  const controller = new AbortController();
  holdWorkspaceLive({
    signal: controller.signal, csrfToken: "csrf", productionId: "prod 1", kinds: "all", baseline: "C0", env,
    read: () => { reads += 1; return answer(); }, shown: { view: "same" }, redraw: () => { redraws += 1; }, refused: (error) => void refusals.push(error.status),
    lines: { onState: (state) => void states.push(state), stop: () => undefined },
  });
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
    sources, states, advance, redraws: () => redraws, refusals: () => refusals, reads: () => reads,
    answerWith: (next: () => Promise<unknown>) => void (answer = next),
    feedWith: (next: () => Promise<LiveChanges>) => void (feed = next),
  };
}

describe("a workspace page that is refused", () => {
  test("a read refused once and then allowed leaves the subscription alive and the page as it is", async () => {
    const w = world();
    w.sources[0]!.emit("ready", { seq: "C0" });
    let calls = 0;
    w.answerWith(async () => { if (++calls === 1) throw refused(404); return { view: "same" }; });
    w.sources[0]!.emit("change", change);
    await w.advance(500);
    await w.advance(300);
    expect(w.reads()).toBe(2);
    expect(w.redraws()).toBe(0);
    expect(w.sources[0]!.closed).toBe(false);
    // The subscription still hears the studio: a later change is read and, when it differs, drawn.
    w.answerWith(async () => ({ view: "new" }));
    w.sources[0]!.emit("change", { ...change, seq: "C2" });
    await w.advance(500);
    expect(w.redraws()).toBe(1);
  });

  test("a read refused every time is confirmed twice, then the subscription ends and the page is drawn again once", async () => {
    const w = world();
    w.sources[0]!.emit("ready", { seq: "C0" });
    w.answerWith(async () => { throw refused(404); });
    w.sources[0]!.emit("change", change);
    await w.advance(500);
    expect(w.redraws()).toBe(0);
    await w.advance(300);
    expect(w.redraws()).toBe(0);
    await w.advance(300);
    expect(w.reads()).toBe(3);
    expect(w.refusals()).toEqual([404]);
    expect(w.redraws()).toBe(0);
    expect(w.sources[0]!.closed).toBe(true);
    w.sources[0]!.emit("change", { ...change, seq: "C3" });
    await w.advance(2000);
    expect(w.refusals()).toEqual([404]);
  });

  test("a session that ended (401) is not asked again", async () => {
    const w = world();
    w.sources[0]!.emit("ready", { seq: "C0" });
    w.answerWith(async () => { throw refused(401); });
    w.sources[0]!.emit("change", change);
    await w.advance(500);
    expect(w.reads()).toBe(1);
    expect(w.refusals()).toEqual([401]);
    expect(w.redraws()).toBe(0);
  });

  test("the studio ending the stream for access makes the page check, and the stream opens again", async () => {
    const w = world();
    w.sources[0]!.emit("ready", { seq: "C0" });
    w.sources[0]!.emit("end", { reason: "access" });
    expect(w.sources).toHaveLength(2);
    await w.advance(500);
    expect(w.reads()).toBe(1);
    expect(w.redraws()).toBe(0);
  });

  test("a refresh that is stalled does not hold a removal behind it: the studio ending the stream for access clears the page at once", async () => {
    const w = world();
    w.sources[0]!.emit("ready", { seq: "C0" });
    // The production's change log stalls forever too: the ordinary redraw starts with a read of it, and the confirmed refusal must not.
    w.feedWith(() => new Promise<LiveChanges>(() => undefined));
    // The page's refresh read never answers; every read after it is refused.
    let calls = 0;
    w.answerWith(() => (++calls === 1 ? new Promise<unknown>(() => undefined) : Promise.reject(refused(404))));
    w.sources[0]!.emit("change", change);
    await w.advance(500);
    expect(w.reads()).toBe(1);
    w.sources[0]!.emit("end", { reason: "access" });
    await flushAll();
    // Confirmed by two more refused reads, 300 ms apart, long before the stalled read's 10 s deadline.
    await w.advance(600);
    expect(w.refusals()).toEqual([404]);
    expect(w.redraws()).toBe(0);
    expect(w.sources[0]!.closed).toBe(true);
  });

  test("a read that stalls is cut off at its deadline as a transport failure, and the next change is read", async () => {
    const w = world();
    w.sources[0]!.emit("ready", { seq: "C0" });
    let calls = 0;
    w.answerWith(() => (++calls === 1 ? new Promise<unknown>(() => undefined) : Promise.resolve({ view: "new" })));
    w.sources[0]!.emit("change", change);
    await w.advance(500);
    await w.advance(9_000);
    expect(w.redraws()).toBe(0);
    await w.advance(1_500);
    expect(w.redraws()).toBe(0);
    w.sources[0]!.emit("change", { ...change, seq: "C2" });
    await w.advance(500);
    expect(w.reads()).toBe(2);
    expect(w.redraws()).toBe(1);
  });

  test("during an outage the page keeps asking: a transport failure is never a refusal, and a removal found when the studio answers again redraws", async () => {
    const w = world();
    // The stream never says ready, so the connection falls back to polling, and every poll and read fails on the wire.
    w.feedWith(async () => { throw new Error("offline"); });
    w.answerWith(async () => { throw new Error("offline"); });
    await w.advance(LIVE_READY_MS);
    await w.advance(LIVE_POLL_MS * 4);
    expect(w.states).toContain("lost");
    const readsWhileOffline = w.reads();
    expect(readsWhileOffline).toBeGreaterThan(1);
    expect(w.redraws()).toBe(0);
    // The studio is reachable again for authenticated reads, and the person was removed while it was not: no poll says ready, only reads answer.
    w.answerWith(async () => { throw refused(404); });
    await w.advance(LIVE_POLL_MS * 2);
    await w.advance(1000);
    expect(w.reads()).toBeGreaterThan(readsWhileOffline);
    expect(w.refusals()).toEqual([404]);
    expect(w.redraws()).toBe(0);
  });
});
