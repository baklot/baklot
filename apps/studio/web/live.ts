/**
 * The page's live connection to its production (L-K 4.2). It opens the server's event stream and uses it only once the
 * server's `ready` arrives within five seconds; when it does not (or the server refuses with 503), it reads the same
 * entries from the polling route every five seconds while the page is visible and every thirty while it is hidden, and tries
 * the stream again after five minutes. Three polls in a row that fail, with no stream, are a lost connection; the first read
 * that works after one is a connection back, and the page reads the production afresh. Everything the connection reaches the
 * world through is `LiveEnv`, so a test drives it with a fake stream and its own clock.
 */
export type LiveState = "live" | "polling" | "lost";

export interface LiveEvent {
  readonly seq: number;
  readonly at: string;
  readonly stages: "all" | readonly string[];
  readonly kinds: readonly string[];
}

export interface LiveViewer {
  readonly name: string;
  readonly stageId: string | null;
}

export interface LiveChanges {
  readonly seq: number;
  readonly events: readonly LiveEvent[];
  readonly reset: boolean;
  readonly presence: readonly LiveViewer[];
}

export interface LiveHandlers {
  /** One entry of the feed, in order, from the stream or from a poll. */
  onChange(event: LiveEvent): void;
  /** The feed no longer holds what the page missed, or the connection came back: read the production afresh. */
  onReset(): void;
  /** Who else is on the production's stages, as the server last said. */
  onPresence(viewers: readonly LiveViewer[]): void;
  onState(state: LiveState): void;
}

/** The part of an `EventSource` the connection uses. */
export interface LiveSource {
  addEventListener(type: string, listener: (event: { readonly data?: string }) => void): void;
  close(): void;
  readonly readyState: number;
  onerror: ((event: unknown) => void) | null;
}

export interface LiveEnv {
  open(url: string): LiveSource;
  read(url: string): Promise<LiveChanges>;
  post(url: string, body: unknown): Promise<void>;
  /** Runs `run` after `ms`; the answer cancels it. */
  after(ms: number, run: () => void): () => void;
  hidden(): boolean;
}

export const LIVE_READY_MS = 5000;
export const LIVE_POLL_MS = 5000;
export const LIVE_POLL_HIDDEN_MS = 30_000;
export const LIVE_STREAM_AGAIN_MS = 5 * 60_000;
export const LIVE_PRESENCE_MS = 30_000;
/** A poll that fails this many times in a row, with no stream, is a lost connection. */
export const LIVE_LOST_AFTER = 3;
/** `EventSource.CLOSED`: the browser will not try again. */
const SOURCE_CLOSED = 2;

export const ANOTHER_REVIEWER = "Another reviewer";

/**
 * Who is on `stageId`, in words: up to three names, then how many more; the server's `Another reviewer` said once, or as a
 * count when there are several. Null when nobody else is on the stage.
 */
export function presenceWords(viewers: readonly LiveViewer[], stageId: string): string | null {
  const here = viewers.filter((viewer) => viewer.stageId === stageId);
  if (here.length === 0) return null;
  const reviewers = here.filter((viewer) => viewer.name === ANOTHER_REVIEWER).length;
  const shown = [...new Set(here.filter((viewer) => viewer.name !== ANOTHER_REVIEWER).map((viewer) => viewer.name))].slice(0, 3);
  let more = new Set(here.filter((viewer) => viewer.name !== ANOTHER_REVIEWER).map((viewer) => viewer.name)).size - shown.length;
  if (shown.length < 3 && reviewers > 0) shown.push(reviewers === 1 ? ANOTHER_REVIEWER : `${reviewers} other reviewers`);
  else more += reviewers;
  return `Also here: ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

export interface LiveConnection {
  stop(): void;
  /** Says which stage the page shows (null for the production's other pages): at once, then every thirty seconds while the page is visible. */
  setStage(stageId: string | null): void;
}

export function startLive(productionId: string, handlers: LiveHandlers, env: LiveEnv): LiveConnection {
  const base = `/api/studio/productions/${encodeURIComponent(productionId)}`;
  let seq: number | null = null;
  let stopped = false;
  let mode: "stream" | "poll" = "stream";
  let state: LiveState | null = null;
  let failures = 0;
  let source: LiveSource | null = null;
  let stage: string | null | undefined;
  let cancelReady = (): void => undefined;
  let cancelPoll = (): void => undefined;
  let cancelAgain = (): void => undefined;
  let cancelPresence = (): void => undefined;

  const tell = (next: LiveState): void => {
    if (state === next) return;
    const wasLost = state === "lost";
    state = next;
    handlers.onState(next);
    if (wasLost && next !== "lost") handlers.onReset();
  };
  const closeStream = (): void => {
    cancelReady();
    source?.close();
    source = null;
  };

  const poll = async (): Promise<void> => {
    if (stopped || mode !== "poll") return;
    try {
      const changes = await env.read(`${base}/changes?after=${seq ?? 0}`);
      if (stopped || mode !== "poll") return;
      failures = 0;
      tell("polling");
      if (changes.reset) {
        seq = changes.seq;
        handlers.onReset();
      } else {
        for (const event of changes.events) {
          seq = event.seq;
          handlers.onChange(event);
        }
        seq = Math.max(seq ?? 0, changes.seq);
      }
      handlers.onPresence(changes.presence);
    } catch {
      if (stopped || mode !== "poll") return;
      failures++;
      if (failures >= LIVE_LOST_AFTER) tell("lost");
    }
    if (!stopped && mode === "poll") cancelPoll = env.after(env.hidden() ? LIVE_POLL_HIDDEN_MS : LIVE_POLL_MS, () => void poll());
  };

  const fallBack = (): void => {
    if (stopped || mode === "poll") return;
    closeStream();
    mode = "poll";
    failures = 0;
    cancelAgain = env.after(LIVE_STREAM_AGAIN_MS, () => {
      cancelPoll();
      openStream();
    });
    void poll();
  };

  function openStream(): void {
    if (stopped) return;
    mode = "stream";
    const opened = env.open(`${base}/events${seq === null ? "" : `?after=${seq}`}`);
    source = opened;
    let ready = false;
    const expect = (): void => {
      cancelReady();
      cancelReady = env.after(LIVE_READY_MS, () => {
        if (!ready && source === opened) fallBack();
      });
    };
    expect();
    const read = <T>(event: { readonly data?: string }): T => JSON.parse(event.data ?? "null") as T;
    const mine = (): boolean => !stopped && source === opened;
    opened.addEventListener("ready", (event) => {
      if (!mine()) return;
      ready = true;
      cancelReady();
      failures = 0;
      const head = read<{ readonly seq: number }>(event);
      if (seq === null) seq = head.seq;
      tell("live");
    });
    opened.addEventListener("change", (event) => {
      if (!mine()) return;
      const entry = read<LiveEvent>(event);
      seq = entry.seq;
      handlers.onChange(entry);
    });
    opened.addEventListener("reset", (event) => {
      if (!mine()) return;
      seq = read<{ readonly seq: number }>(event).seq;
      handlers.onReset();
    });
    opened.addEventListener("presence", (event) => {
      if (mine()) handlers.onPresence(read<{ readonly viewers: readonly LiveViewer[] }>(event).viewers);
    });
    opened.addEventListener("end", () => {
      if (!mine()) return;
      closeStream();
      openStream();
    });
    opened.onerror = () => {
      if (!mine()) return;
      // The browser opens it again by itself unless it has given up, and says error each time it fails: the time a stream
      // has to say ready again starts with the first error of an outage, and a later one does not start it over.
      if (opened.readyState === SOURCE_CLOSED) fallBack();
      else if (ready) {
        ready = false;
        expect();
      }
    };
  }

  const announce = (): void => {
    cancelPresence();
    if (stopped || stage === undefined) return;
    if (!env.hidden()) void env.post(`${base}/presence`, { stageId: stage }).catch(() => undefined);
    cancelPresence = env.after(LIVE_PRESENCE_MS, announce);
  };

  openStream();
  return {
    stop() {
      stopped = true;
      closeStream();
      cancelPoll();
      cancelAgain();
      cancelPresence();
    },
    setStage(next) {
      stage = next;
      announce();
    },
  };
}

/** The connection through the browser's own `EventSource` and `fetch`, with the session's token on what it posts. */
export function browserLiveEnv(csrfToken: string): LiveEnv {
  return {
    open: (url) => new EventSource(url) as unknown as LiveSource,
    async read(url) {
      const response = await fetch(url, { credentials: "same-origin", headers: { accept: "application/json" } });
      if (!response.ok) throw new Error(`the studio answered ${response.status}`);
      return (await response.json()) as LiveChanges;
    },
    async post(url, body) {
      const response = await fetch(url, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-csrf-token": csrfToken }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error(`the studio answered ${response.status}`);
    },
    after(ms, run) {
      const id = window.setTimeout(run, ms);
      return () => window.clearTimeout(id);
    },
    hidden: () => document.visibilityState === "hidden",
  };
}
