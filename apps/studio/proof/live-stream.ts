/**
 * The deployed stream check (L-K 8.4): does the studio's host hold a server-sent event stream, or does the page fall back to polling.
 * It pins a note on a stage of the proof account's production, measures how long the stream's `ready` took and how long the change
 * took to arrive by the stream, then by polling, and withdraws the note. It exits 1 only when neither delivers the change in time.
 *
 *   bun apps/studio/proof/live-stream.ts --origin <studio origin> --production <id> [--stage brief] [--hold <seconds>]
 *
 * The session comes from the environment (STUDIO_LIVE_COOKIE, STUDIO_LIVE_CSRF): the deployed proof's operator session. It writes one
 * note and withdraws it, nothing else, and never calls a provider.
 */

const READY_WITHIN_MS = 5000;
const DELIVER_WITHIN_MS = 10_000;

export interface LiveStreamCheck {
  readonly origin: string;
  readonly cookie: string;
  readonly csrf: string;
  readonly productionId: string;
  readonly stageId?: string;
  /** Seconds to keep the stream open after the change arrived, to see who ends it. */
  readonly holdSeconds?: number;
  readonly fetch?: typeof fetch;
}

export interface LiveStreamResult {
  readonly mode: "stream" | "polling" | "none";
  readonly readyMs: number | null;
  readonly streamChangeMs: number | null;
  readonly pollChangeMs: number | null;
  readonly lines: readonly string[];
  readonly ok: boolean;
}

interface Frame { readonly event: string; readonly data: string }

function framesOf(buffer: string): { readonly frames: Frame[]; readonly rest: string } {
  const frames: Frame[] = [];
  let rest = buffer;
  for (let end = rest.indexOf("\n\n"); end >= 0; end = rest.indexOf("\n\n")) {
    const block = rest.slice(0, end);
    rest = rest.slice(end + 2);
    let event = "message";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event: ")) event = line.slice(7); else if (line.startsWith("data: ")) data.push(line.slice(6));
    }
    if (block.trim() !== "" && !block.startsWith(":")) frames.push({ event, data: data.join("\n") });
  }
  return { frames, rest };
}

const noteIdIn = (text: string): string | null => /"(note_[A-Za-z0-9_-]{1,123})"/.exec(text)?.[1] ?? null;

export async function checkLiveStream(input: LiveStreamCheck): Promise<LiveStreamResult> {
  const send = input.fetch ?? fetch;
  const stage = input.stageId ?? "brief";
  const base = `${input.origin}/api/studio/productions/${encodeURIComponent(input.productionId)}`;
  const headers = { cookie: input.cookie, "x-csrf-token": input.csrf, origin: input.origin };
  const post = (path: string, body: unknown) => send(`${base}${path}`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  const lines: string[] = [];

  const view = await send(`${base}/stages/${stage}`, { headers });
  if (!view.ok) throw new Error(`the stage did not open: ${view.status}`);
  const viewDigest = ((await view.json()) as { viewDigest?: unknown }).viewDigest;
  if (typeof viewDigest !== "string") throw new Error("the stage view has no digest");
  const baseline = await send(`${base}/changes`, { headers });
  const cursor = baseline.ok ? ((await baseline.json()) as { seq?: unknown }).seq : undefined;

  const controller = new AbortController();
  const opened = Date.now();
  const stream = await send(`${base}/events${typeof cursor === "string" ? `?after=${encodeURIComponent(cursor)}` : ""}`, { headers: { ...headers, accept: "text/event-stream" }, signal: controller.signal });
  let readyMs: number | null = null;
  let streamChangeMs: number | null = null;
  let wrote = 0;
  let noteId: string | null = null;
  let endedBy = "the platform";
  const reader = stream.body?.getReader();
  const pending: Promise<void> = (async () => {
    if (reader === undefined) return;
    let rest = "";
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) { endedBy = "the server"; return; }
        const parsed = framesOf(rest + new TextDecoder().decode(chunk.value));
        rest = parsed.rest;
        for (const frame of parsed.frames) {
          if (frame.event === "ready" && readyMs === null) readyMs = Date.now() - opened;
          if (frame.event === "change" && wrote > 0 && streamChangeMs === null) streamChangeMs = Date.now() - wrote;
        }
      }
    } catch { /* aborted by the check */ }
  })();

  const until = async (done: () => boolean, ms: number): Promise<void> => { const end = Date.now() + ms; while (!done() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 50)); };
  await until(() => readyMs !== null, READY_WITHIN_MS);
  const streaming = readyMs !== null;
  lines.push(streaming ? `STUDIO LIVE stream: ready in ${readyMs} ms` : `STUDIO LIVE stream: no ready event within ${READY_WITHIN_MS / 1000} seconds; this deployment polls`);

  wrote = Date.now();
  const pinned = await post(`/stages/${stage}/notes`, { viewDigest, body: "Live stream check." });
  if (!pinned.ok) throw new Error(`the note was refused: ${pinned.status}`);
  noteId = noteIdIn(await pinned.text());
  if (streaming) {
    await until(() => streamChangeMs !== null, DELIVER_WITHIN_MS);
    lines.push(streamChangeMs === null ? `STUDIO LIVE stream: no change within ${DELIVER_WITHIN_MS / 1000} seconds` : `STUDIO LIVE stream: change arrived ${streamChangeMs} ms after the write`);
    if (input.holdSeconds !== undefined && input.holdSeconds > 0) {
      const held = Date.now();
      await until(() => reader === undefined || controller.signal.aborted, input.holdSeconds * 1000);
      lines.push(`STUDIO LIVE stream: held ${Math.round((Date.now() - held) / 1000)} seconds, ended by ${endedBy}`);
    }
  }
  controller.abort();
  await reader?.cancel().catch(() => undefined);
  await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 1000))]);

  let pollChangeMs: number | null = null;
  if (typeof cursor === "string") {
    const end = Date.now() + DELIVER_WITHIN_MS;
    while (pollChangeMs === null && Date.now() < end) {
      const polled = await send(`${base}/changes?after=${encodeURIComponent(cursor)}`, { headers });
      const body = polled.ok ? ((await polled.json()) as { events?: unknown; reset?: unknown }) : null;
      if (body !== null && (body.reset === true || (Array.isArray(body.events) && body.events.length > 0))) pollChangeMs = Date.now() - wrote;
      else await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  lines.push(pollChangeMs === null ? `STUDIO LIVE polling: no change within ${DELIVER_WITHIN_MS / 1000} seconds` : `STUDIO LIVE polling: change arrived ${pollChangeMs} ms after the write`);

  if (noteId !== null) await post(`/stages/${stage}/notes/${noteId}/withdraw`, {});
  const ok = streamChangeMs !== null || pollChangeMs !== null;
  return { mode: streaming && streamChangeMs !== null ? "stream" : pollChangeMs !== null ? "polling" : "none", readyMs, streamChangeMs, pollChangeMs, lines, ok };
}

function arg(args: readonly string[], name: string): string | null {
  const at = args.indexOf(name);
  return at < 0 ? null : (args[at + 1] ?? null);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const origin = arg(args, "--origin");
  const production = arg(args, "--production");
  const cookie = process.env["STUDIO_LIVE_COOKIE"];
  const csrf = process.env["STUDIO_LIVE_CSRF"];
  if (origin === null || production === null || cookie === undefined || csrf === undefined) {
    console.error("usage: live-stream.ts --origin <origin> --production <id> [--stage <id>] [--hold <seconds>], with STUDIO_LIVE_COOKIE and STUDIO_LIVE_CSRF set");
    process.exit(2);
  }
  checkLiveStream({ origin, cookie, csrf, productionId: production, stageId: arg(args, "--stage") ?? "brief", holdSeconds: Number(arg(args, "--hold") ?? 0) }).then((result) => {
    for (const line of result.lines) console.log(line);
    process.exitCode = result.ok ? 0 : 1;
  }).catch((error: unknown) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
