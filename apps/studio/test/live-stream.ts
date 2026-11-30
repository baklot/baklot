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
  /** Resolves with the frames once `count` of them match; fails at the deadline with what arrived. */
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
export async function openLiveStream(port: number, path: string, cookie: string): Promise<LiveStream> {
  const frames: LiveFrame[] = [];
  const head = Promise.withResolvers<{ status: number; headers: IncomingHttpHeaders }>();
  const waiters = new Set<() => void>();
  let buffer = "";
  const req = request({ host: "127.0.0.1", port, path, method: "GET", agent: false, headers: { cookie, accept: "text/event-stream" } }, (res) => {
    head.resolve({ status: res.statusCode ?? 0, headers: res.headers });
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => {
      buffer += chunk;
      for (let at = buffer.indexOf("\n\n"); at >= 0; at = buffer.indexOf("\n\n")) {
        const frame = frameOf(buffer.slice(0, at));
        buffer = buffer.slice(at + 2);
        if (frame !== null) frames.push(frame);
        for (const wake of [...waiters]) wake();
      }
    });
    res.on("error", () => undefined);
  });
  req.on("error", () => undefined);
  req.end();
  const { status, headers } = await head.promise;
  return {
    status, headers, frames, close: () => req.destroy(),
    async waitForCount(match, count, timeoutMs = 15_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = frames.filter(match);
        if (found.length >= count) return found;
        if (Date.now() >= deadline) throw new Error(`${found.length} of ${count} matching frames in ${JSON.stringify(frames.map((frame) => [frame.event, frame.data["kinds"], frame.data["stages"]]))}`);
        const wake = Promise.withResolvers<void>();
        waiters.add(wake.resolve);
        const timer = setTimeout(wake.resolve, Math.max(1, deadline - Date.now()));
        await wake.promise;
        clearTimeout(timer);
        waiters.delete(wake.resolve);
      }
    },
  };
}
