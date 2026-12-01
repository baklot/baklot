import { request, type IncomingHttpHeaders } from "node:http";

export interface LiveFrame {
  readonly event: string;
  readonly id: string | null;
  readonly data: Record<string, unknown>;
}

export interface LiveStream {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly frames: LiveFrame[];
  close(): void;
  /** What arrived so far, as `[event, kinds, stages]` per frame. */
  dump(): string;
  /** Resolves with the frames once `count` of them match; fails when the stream ends, or at the deadline, with what arrived. */
  waitForCount(match: (frame: LiveFrame) => boolean, count: number, timeoutMs?: number): Promise<readonly LiveFrame[]>;
}

function frameOf(block: string): LiveFrame | null {
  let event = "";
  let id: string | null = null;
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("event: ")) event = line.slice(7);
    else if (line.startsWith("id: ")) id = line.slice(4);
    else if (line.startsWith("data: ")) data.push(line.slice(6));
  }
  return event === "" ? null : { event, id, data: JSON.parse(data.join("\n")) as Record<string, unknown> };
}

/** A person's server-sent live stream read as the browser reads it. The deterministic suite replaces fetch, so this speaks node:http. */
export async function openLiveStream(port: number, path: string, cookie: string, handshakeMs = 10_000): Promise<LiveStream> {
  const frames: LiveFrame[] = [];
  const head = Promise.withResolvers<{ status: number; headers: IncomingHttpHeaders }>();
  head.promise.catch(() => undefined);
  const waiters = new Set<() => void>();
  let buffer = "";
  let ended: string | null = null;
  const wakeAll = () => { for (const wake of [...waiters]) wake(); };
  const req = request({ host: "127.0.0.1", port, path, method: "GET", agent: false, headers: { cookie, accept: "text/event-stream" } }, (res) => {
    head.resolve({ status: res.statusCode ?? 0, headers: res.headers });
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => {
      buffer += chunk;
      for (let at = buffer.indexOf("\n\n"); at >= 0; at = buffer.indexOf("\n\n")) {
        const frame = frameOf(buffer.slice(0, at));
        buffer = buffer.slice(at + 2);
        if (frame !== null) frames.push(frame);
        wakeAll();
      }
    });
    res.on("error", (error) => { ended = `stream error: ${error.message}`; wakeAll(); });
    res.on("close", () => { ended ??= "the server closed the stream"; wakeAll(); });
  });
  // A handshake that errors, is closed before it answers, or does not answer in time is a failure of the test, not a wait.
  req.on("error", (error) => { head.reject(new Error(`the stream request failed before it answered: ${error.message}`)); ended ??= `request error: ${error.message}`; wakeAll(); });
  req.on("close", () => { head.reject(new Error("the stream closed before it answered")); });
  const deadline = setTimeout(() => { head.reject(new Error(`the stream did not answer within ${handshakeMs} ms`)); req.destroy(); }, handshakeMs);
  req.end();
  let answered: { status: number; headers: IncomingHttpHeaders };
  try {
    answered = await head.promise;
  } catch (error) {
    req.destroy();
    throw error;
  } finally {
    clearTimeout(deadline);
  }
  const dump = (): string => JSON.stringify(frames.map((frame) => [frame.event, frame.data["kinds"], frame.data["stages"]]));
  return {
    status: answered.status, headers: answered.headers, frames, close: () => req.destroy(), dump,
    async waitForCount(match, count, timeoutMs = 15_000) {
      const until = Date.now() + timeoutMs;
      for (;;) {
        const found = frames.filter(match);
        if (found.length >= count) return found;
        if (ended !== null) throw new Error(`${ended}: ${found.length} of ${count} matching frames in ${dump()}`);
        if (Date.now() >= until) throw new Error(`${found.length} of ${count} matching frames in ${dump()}`);
        const wake = Promise.withResolvers<void>();
        waiters.add(wake.resolve);
        const timer = setTimeout(wake.resolve, Math.max(1, until - Date.now()));
        await wake.promise;
        clearTimeout(timer);
        waiters.delete(wake.resolve);
      }
    },
  };
}
