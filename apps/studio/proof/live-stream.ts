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

function isNoteChange(value: unknown, stage: string): boolean {
  if (typeof value !== "object" || value === null) return false;
  const event = value as { stages?: unknown; kinds?: unknown };
  return Array.isArray(event.stages) && event.stages.includes(stage) && Array.isArray(event.kinds) && event.kinds.includes("note");
}

export async function checkLiveStream(input: LiveStreamCheck): Promise<LiveStreamResult> {
  const send = input.fetch ?? fetch;
  const stage = input.stageId ?? "brief";
  const base = `${input.origin}/api/studio/productions/${encodeURIComponent(input.productionId)}`;
  const headers = { cookie: input.cookie, "x-csrf-token": input.csrf, origin: input.origin };
  const post = (path: string, body: unknown) => send(`${base}${path}`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  const lines: string[] = [];

  const view = await send(`${base}/stages/${stage}`, { headers });
  if (!view.ok) throw new Error(`the stage did not open: ${view.status}`);
  const initial = await view.json() as { viewDigest?: unknown; notes?: unknown };
  if (!Array.isArray(initial.notes)) throw new Error("the stage view has no notes list");
  if (initial.notes.some((note) => note?.state !== "withdrawn")) throw new Error("STUDIO LIVE proof: the stage already holds notes other than the proof's; run it on a proof production with no other writer");
  if (typeof initial.viewDigest !== "string") throw new Error("the stage view has no digest");
  const baseline = await send(`${base}/changes`, { headers });
  const streamCursor = baseline.ok ? ((await baseline.json()) as { seq?: unknown }).seq : undefined;

  const controller = new AbortController();
  const opened = Date.now();
  const readyTimer = setTimeout(() => controller.abort(), READY_WITHIN_MS);
  let stream: Response | undefined;
  let unavailable: string | undefined;
  try {
    stream = await send(`${base}/events${typeof streamCursor === "string" ? `?after=${encodeURIComponent(streamCursor)}` : ""}`, { headers: { ...headers, accept: "text/event-stream" }, signal: controller.signal });
    if (!stream.ok) unavailable = `HTTP ${stream.status}`;
  } catch (error) {
    if (!controller.signal.aborted) unavailable = error instanceof Error ? error.message : String(error);
  }
  let readyMs: number | null = null;
  let streamChangeMs: number | null = null;
  let streamChangeSeq: string | null = null;
  let wrote = 0;
  let noteId: string | null = null;
  let endedBy = "the platform";
  const reader = unavailable === undefined ? stream?.body?.getReader() : undefined;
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
          if (frame.event === "change" && wrote > 0 && streamChangeMs === null) {
            try {
              const event = JSON.parse(frame.data) as { seq?: unknown };
              if (isNoteChange(event, stage) && typeof event.seq === "string") {
                streamChangeSeq = event.seq;
                streamChangeMs = Date.now() - wrote;
              }
            } catch { /* ignore malformed frames */ }
          }
        }
      }
    } catch { /* aborted by the check */ }
  })();

  const until = async (done: () => boolean, ms: number): Promise<void> => { const end = Date.now() + ms; while (!done() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 50)); };
  await until(() => readyMs !== null || controller.signal.aborted || unavailable !== undefined || reader === undefined, Math.max(0, READY_WITHIN_MS - (Date.now() - opened)));
  clearTimeout(readyTimer);
  const streaming = readyMs !== null;
  lines.push(streaming ? `STUDIO LIVE stream: ready in ${readyMs} ms` : unavailable !== undefined ? `STUDIO LIVE stream: unavailable: ${unavailable}` : `STUDIO LIVE stream: no ready event within ${READY_WITHIN_MS / 1000} seconds; this deployment polls`);

  const beforePin = await send(`${base}/stages/${stage}`, { headers });
  const beforeBody = beforePin.ok ? await beforePin.json() as { notes?: unknown; viewDigest?: unknown } : null;
  if (beforeBody === null || !Array.isArray(beforeBody.notes) || typeof beforeBody.viewDigest !== "string") {
    controller.abort();
    await reader?.cancel().catch(() => undefined);
    throw new Error("the stage view could not be read before pinning");
  }
  if (beforeBody.notes.some((note) => note?.state !== "withdrawn")) {
    controller.abort();
    await reader?.cancel().catch(() => undefined);
    throw new Error("STUDIO LIVE proof: the stage already holds notes other than the proof's; run it on a proof production with no other writer");
  }
  const pinBaseline = await send(`${base}/changes`, { headers });
  const cursor = pinBaseline.ok ? ((await pinBaseline.json()) as { seq?: unknown }).seq : undefined;
  if (typeof cursor !== "string") {
    controller.abort();
    await reader?.cancel().catch(() => undefined);
    throw new Error("the changes cursor could not be read before pinning");
  }
  wrote = Date.now();
  const pinned = await post(`/stages/${stage}/notes`, { viewDigest: beforeBody.viewDigest, body: "Live stream check." });
  if (!pinned.ok) throw new Error(`the note was refused: ${pinned.status}`);
  const pinnedBody = await pinned.json() as { noteId?: unknown };
  if (typeof pinnedBody.noteId !== "string" || pinnedBody.noteId.length === 0) {
    controller.abort();
    await reader?.cancel().catch(() => undefined);
    throw new Error("the note response has no note id");
  }
  noteId = pinnedBody.noteId;
  let pollChangeMs: number | null = null;
  let withdrawalConfirmed = false;
  try {
    const end = wrote + DELIVER_WITHIN_MS;
    while (Date.now() < end && (streamChangeMs === null || pollChangeMs === null)) {
      if (pollChangeMs === null && typeof cursor === "string") {
        const polled = await send(`${base}/changes?after=${encodeURIComponent(cursor)}`, { headers });
        const body = polled.ok ? ((await polled.json()) as { events?: unknown }) : null;
        if (body !== null && Array.isArray(body.events) && body.events.some((event) => isNoteChange(event, stage))) pollChangeMs = Date.now() - wrote;
      }
      if (streamChangeMs !== null && pollChangeMs !== null || !streaming && pollChangeMs !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (streaming) lines.push(streamChangeMs === null ? `STUDIO LIVE stream: no change within ${DELIVER_WITHIN_MS / 1000} seconds` : `STUDIO LIVE stream: change arrived ${streamChangeMs} ms after the write`);
    lines.push(pollChangeMs === null ? `STUDIO LIVE polling: no change within ${DELIVER_WITHIN_MS / 1000} seconds` : `STUDIO LIVE polling: change arrived ${pollChangeMs} ms after the write`);
    if (streamChangeMs !== null || pollChangeMs !== null) {
      const updated = await send(`${base}/stages/${stage}`, { headers });
      const updatedBody = updated.ok ? await updated.json() as { notes?: unknown } : null;
      const activeNotes = Array.isArray(updatedBody?.notes) ? updatedBody.notes.filter((note) => note?.state !== "withdrawn") : null;
      if (activeNotes === null || activeNotes.length !== 1 || activeNotes[0]?.id !== noteId) throw new Error("the pinned note is not the only note in the stage view");
      const confirmed = await send(`${base}/changes?after=${encodeURIComponent(cursor)}`, { headers });
      const confirmedBody = confirmed.ok ? await confirmed.json() as { events?: unknown; reset?: unknown } : null;
      if (confirmedBody === null || confirmedBody.reset !== false || !Array.isArray(confirmedBody.events)) throw new Error("the note events could not be confirmed");
      const noteEvents = confirmedBody.events.filter((event) => isNoteChange(event, stage));
      if (noteEvents.length !== 1) throw new Error("the stage received multiple or missing note events during the proof");
      const firstEvent = noteEvents[0];
      if (streamChangeSeq !== null && (typeof firstEvent !== "object" || firstEvent === null || !("seq" in firstEvent) || firstEvent.seq !== streamChangeSeq)) throw new Error("the stream did not deliver the first note event for the stage");
    }
    if (streaming && input.holdSeconds !== undefined && input.holdSeconds > 0) {
      const held = Date.now();
      await until(() => controller.signal.aborted, input.holdSeconds * 1000);
      lines.push(`STUDIO LIVE stream: held ${Math.round((Date.now() - held) / 1000)} seconds, ended by ${endedBy}`);
    }
  } finally {
    controller.abort();
    await reader?.cancel().catch(() => undefined);
    await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 1000))]);
    try {
      await post(`/stages/${stage}/notes/${encodeURIComponent(noteId)}/withdraw`, {});
      const after = await send(`${base}/stages/${stage}`, { headers });
      const afterBody = after.ok ? await after.json() as { notes?: unknown } : null;
      withdrawalConfirmed = Array.isArray(afterBody?.notes) && afterBody.notes.some((note) => note?.id === noteId && note?.state === "withdrawn");
    } catch { /* failed cleanup is reported below */ }
    if (!withdrawalConfirmed) lines.push("STUDIO LIVE proof: the note could not be withdrawn");
  }
  const ok = withdrawalConfirmed && (streamChangeMs !== null || pollChangeMs !== null);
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
