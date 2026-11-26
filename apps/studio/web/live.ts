/**
 * The page's live connection to its production (L-K 4.2). It opens the server's event stream and uses it only once the
 * server's `ready` arrives within five seconds; when it does not (or the server refuses with 503), it reads the same
 * entries from the polling route every five seconds while the page is visible and every thirty while it is hidden, and tries
 * the stream again after five minutes. Three polls in a row that fail, with no stream, are a lost connection; the first read
 * that works after one is a connection back, and the page reads the production afresh. Everything the connection reaches the
 * world through is `LiveEnv`, so a test drives it with a fake stream and its own clock.
 */
export type LiveState = "live" | "polling" | "lost";

/**
 * What the server tells this page about the change log. Its positions are cursors: strings the page keeps and gives back, never
 * reads, orders or counts. Each is the page's own, and means nothing about how much else has been written.
 */
export interface LiveEvent {
  readonly seq: string;
  readonly at: string;
  readonly stages: "all" | readonly string[];
  readonly kinds: readonly string[];
}

export interface LiveViewer {
  readonly name: string;
  readonly stageId: string | null;
}

export interface LiveChanges {
  readonly seq: string;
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
  /** The studio ended the stream because the person's access to the production ended. Optional: a page that does not ask reconnects as before. */
  onRevoked?(): void;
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

/**
 * Where the page stands in the log before it has read anything of the production: the position it is at now. Read it before the
 * frame and the stage, and open the connection `after` it: a change made between those reads and the stream opening is then sent,
 * not absorbed into the stream's first position. Null when it could not be read; the connection then reads once more on its first answer.
 */
export async function readLiveBaseline(productionId: string, env: Pick<LiveEnv, "read">): Promise<string | null> {
  try {
    return (await env.read(`/api/studio/productions/${encodeURIComponent(productionId)}/changes`)).seq;
  } catch {
    return null;
  }
}

export interface LiveOptions {
  /** The position the page's reads were bound to (`readLiveBaseline`). Without one the connection reads the production once when it first hears from the studio. */
  readonly after?: string | null;
}

export function startLive(productionId: string, handlers: LiveHandlers, env: LiveEnv, options: LiveOptions = {}): LiveConnection {
  const base = `/api/studio/productions/${encodeURIComponent(productionId)}`;
  let seq: string | null = options.after ?? null;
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
      const unbound = seq === null;
      const changes = await env.read(`${base}/changes${seq === null ? "" : `?after=${encodeURIComponent(seq)}`}`);
      if (stopped || mode !== "poll") return;
      failures = 0;
      tell("polling");
      for (const event of changes.reset ? [] : changes.events) handlers.onChange(event);
      seq = changes.seq;
      // Nothing the page read was bound to a position, so what it shows may be older than this one: read it again.
      if (changes.reset || unbound) handlers.onReset();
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
    const opened = env.open(`${base}/events${seq === null ? "" : `?after=${encodeURIComponent(seq)}`}`);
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
      const head = read<{ readonly seq: string }>(event);
      if (seq === null) {
        // The page's reads were not bound to a position, so the first the stream names is only where it stands now: read again.
        seq = head.seq;
        handlers.onReset();
      }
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
      seq = read<{ readonly seq: string }>(event).seq;
      handlers.onReset();
    });
    opened.addEventListener("presence", (event) => {
      if (mine()) handlers.onPresence(read<{ readonly viewers: readonly LiveViewer[] }>(event).viewers);
    });
    opened.addEventListener("end", (event) => {
      if (!mine()) return;
      const reason = read<{ readonly reason?: string } | null>(event)?.reason;
      closeStream();
      // The studio ended the stream because the person no longer has access: a page that asked to hear it says so instead of reconnecting.
      if (reason === "access" && handlers.onRevoked !== undefined) {
        stopped = true;
        handlers.onRevoked();
        return;
      }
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

/**
 * Runs a read when changes arrive, at most once in `gapMs`, one at a time, and once more after the read in flight if anything came in
 * while it ran: a change that arrives after that read took its snapshot is never lost, however many arrive in between.
 */
export interface Refresh {
  /** A change arrived. `viewNamed` says it names the stage the page is showing, so the stage is read as well as the frame. */
  touch(viewNamed: boolean): void;
  stop(): void;
}

export function coalescedRefresh(options: { readonly read: (viewNamed: boolean) => Promise<void>; readonly gapMs: number; readonly after: LiveEnv["after"] }): Refresh {
  let named = false;
  let dirty = false;
  let running = false;
  let waiting = false;
  let stopped = false;
  let cancel = (): void => undefined;
  const arm = (): void => {
    if (stopped || running || waiting || !dirty) return;
    waiting = true;
    cancel = options.after(options.gapMs, () => {
      waiting = false;
      if (stopped || !dirty) return;
      const viewNamed = named;
      named = false;
      dirty = false;
      running = true;
      void options.read(viewNamed).catch(() => undefined).finally(() => {
        running = false;
        arm();
      });
    });
  };
  return {
    touch(viewNamed) {
      named ||= viewNamed;
      dirty = true;
      arm();
    },
    stop() {
      stopped = true;
      cancel();
    },
  };
}
