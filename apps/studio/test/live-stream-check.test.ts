import { describe, expect, test } from "bun:test";
import { checkLiveStream } from "../proof/live-stream.ts";

/**
 * The deployed stream check, driven by a scripted studio: the deterministic suite allows no network, so a stream is a ReadableStream the
 * script writes to. The real stream and polling routes are proven by live-routes.test.ts and the l-k lane; this proves what the check
 * measures, what it prints, when it fails, and that it withdraws the note it pinned.
 */
function scriptedStudio(mode: "stream" | "polling-only" | "dead" | "reject" | "stall" | "unrelated" | "missing-note" | "missing-id" | "leftover" | "race" | "withdrawn" | "withdraw-fails") {
  const calls: string[] = [];
  let push: (text: string) => void = () => undefined;
  let changed = false;
  let nextId = 0;
  const notes: { id: string; state: string }[] = mode === "leftover" ? [{ id: "old", state: "open" }] : mode === "withdrawn" ? [{ id: "old", state: "withdrawn" }] : [];
  const script = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(url)).pathname + new URL(String(url)).search;
    calls.push(`${init?.method ?? "GET"} ${path}`);
    if (path.endsWith("/events") || path.includes("/events?")) {
      if (mode === "reject") throw new Error("connection failed");
      if (mode === "stall") {
        const { promise, reject } = Promise.withResolvers<Response>();
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        return await promise;
      }
      const encoder = new TextEncoder();
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          push = (text) => controller.enqueue(encoder.encode(text));
          if (mode === "stream" || mode === "unrelated" || mode === "missing-note" || mode === "missing-id" || mode === "race" || mode === "withdrawn" || mode === "withdraw-fails") push(`retry: 5000\nevent: ready\ndata: {"seq":"c0"}\n\n`);
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (path.endsWith("/stages/brief")) return Response.json({ viewDigest: "sha256:view", notes: mode === "missing-note" && changed ? [] : notes });
    if (path.endsWith("/changes")) return Response.json({ seq: "c0", events: [], reset: false });
    if (path.includes("/changes?after=")) return Response.json({ seq: "c1", events: changed && mode !== "dead" ? [...(mode === "race" ? [{ seq: "other", stages: ["brief"], kinds: ["note"] }] : []), { seq: "c1", stages: mode === "unrelated" ? ["other"] : ["brief"], kinds: ["note"] }] : [], reset: mode === "unrelated" });
    if (path.endsWith("/withdraw")) {
      const id = path.split("/").at(-2);
      const note = notes.find((item) => item.id === id);
      if (note && mode !== "withdraw-fails") note.state = "withdrawn";
      return Response.json({});
    }
    if (path.endsWith("/notes")) {
      changed = true;
      const id = nextId++ === 0 ? "note_abc123" : `note_${nextId}`;
      notes.push({ id, state: "open" });
      if (mode === "stream" || mode === "unrelated" || mode === "missing-note" || mode === "missing-id" || mode === "race" || mode === "withdrawn" || mode === "withdraw-fails") push(`id: ${mode === "race" ? "other" : "c1"}\nevent: change\ndata: {"seq":"${mode === "race" ? "other" : "c1"}","stages":["${mode === "unrelated" ? "other" : "brief"}"],"kinds":["note"]}\n\n`);
      return Response.json(mode === "missing-id" ? { other: id } : { noteId: id });
    }
    return Response.json({});
  };
  // The check takes a fetch; the scripted one has no `preconnect`, which the check never calls.
  const fetcher = script as typeof fetch;
  return { fetcher, calls };
}

describe("the deployed stream check", () => {
  test("measures the stream's ready and the change by stream and by polling, and withdraws its note", async () => {
    const studio = scriptedStudio("stream");
    const result = await checkLiveStream({ origin: "https://studio.example", cookie: "c", csrf: "x", productionId: "p1", fetch: studio.fetcher });
    expect(result).toMatchObject({ ok: true, mode: "stream" });
    expect(result.lines[0]).toMatch(/^STUDIO LIVE stream: ready in \d+ ms$/);
    expect(result.lines[1]).toMatch(/^STUDIO LIVE stream: change arrived \d+ ms after the write$/);
    expect(result.lines[2]).toMatch(/^STUDIO LIVE polling: change arrived \d+ ms after the write$/);
    expect(studio.calls.filter((call) => call.startsWith("POST"))).toEqual([
      "POST /api/studio/productions/p1/stages/brief/notes",
      "POST /api/studio/productions/p1/stages/brief/notes/note_abc123/withdraw",
    ]);
  });

  test("refuses a leftover proof note without writing or withdrawing it", async () => {
    const studio = scriptedStudio("leftover");
    await expect(checkLiveStream({ origin: "https://studio.example", cookie: "c", csrf: "x", productionId: "p1", fetch: studio.fetcher })).rejects.toThrow("STUDIO LIVE proof: the stage already holds notes other than the proof's; run it on a proof production with no other writer");
    expect(studio.calls.filter((call) => call.startsWith("POST"))).toEqual([]);
  });

  test("allows withdrawn notes and passes twice on the same stage", async () => {
    const studio = scriptedStudio("withdrawn");
    const input = { origin: "https://studio.example", cookie: "c", csrf: "x", productionId: "p1", fetch: studio.fetcher };
    expect((await checkLiveStream(input)).ok).toBe(true);
    expect((await checkLiveStream(input)).ok).toBe(true);
  });

  test("fails if withdrawal leaves the proof note active", async () => {
    const studio = scriptedStudio("withdraw-fails");
    const result = await checkLiveStream({ origin: "https://studio.example", cookie: "c", csrf: "x", productionId: "p1", fetch: studio.fetcher });
    expect(result.ok).toBe(false);
    expect(result.lines).toContain("STUDIO LIVE proof: the note could not be withdrawn");
  });

  test("rejects another writer's note event even when the proof note appears", async () => {
    const studio = scriptedStudio("race");
    await expect(checkLiveStream({ origin: "https://studio.example", cookie: "c", csrf: "x", productionId: "p1", fetch: studio.fetcher })).rejects.toThrow("note events");
    expect(studio.calls.filter((call) => call.includes("/withdraw"))).toHaveLength(1);
  });

  test("says the deployment polls when no ready event comes, and passes when polling delivers", async () => {
    const studio = scriptedStudio("polling-only");
    const result = await checkLiveStream({ origin: "https://studio.example", cookie: "c", csrf: "x", productionId: "p1", fetch: studio.fetcher });
    expect(result).toMatchObject({ ok: true, mode: "polling", readyMs: null, streamChangeMs: null });
    expect(result.lines[0]).toBe("STUDIO LIVE stream: no ready event within 5 seconds; this deployment polls");
    expect(result.lines[1]).toMatch(/^STUDIO LIVE polling: change arrived \d+ ms after the write$/);
  }, 30_000);

  test("fails when neither the stream nor polling delivers the change", async () => {
    const studio = scriptedStudio("dead");
    const result = await checkLiveStream({ origin: "https://studio.example", cookie: "c", csrf: "x", productionId: "p1", fetch: studio.fetcher });
    expect(result).toMatchObject({ ok: false, mode: "none" });
    expect(result.lines.at(-1)).toBe("STUDIO LIVE polling: no change within 10 seconds");
  }, 60_000);

  test("falls back to polling when the connection rejects", async () => {
    const studio = scriptedStudio("reject");
    const result = await checkLiveStream({ origin: "https://studio.example", cookie: "c", csrf: "x", productionId: "p1", fetch: studio.fetcher });
    expect(result).toMatchObject({ ok: true, mode: "polling" });
    expect(result.lines[0]).toContain("unavailable");
  });

  test("aborts stalled headers and polls within the ready deadline", async () => {
    const studio = scriptedStudio("stall");
    const started = Date.now();
    const result = await checkLiveStream({ origin: "https://studio.example", cookie: "c", csrf: "x", productionId: "p1", fetch: studio.fetcher });
    expect(result).toMatchObject({ ok: true, mode: "polling" });
    expect(Date.now() - started).toBeLessThan(6500);
  }, 10_000);

  test("rejects unrelated stream and polling events and resets", async () => {
    const studio = scriptedStudio("unrelated");
    const result = await checkLiveStream({ origin: "https://studio.example", cookie: "c", csrf: "x", productionId: "p1", fetch: studio.fetcher });
    expect(result).toMatchObject({ ok: false, mode: "none" });
  }, 30_000);

  test("requires the exact noteId response field", async () => {
    const studio = scriptedStudio("missing-id");
    await expect(checkLiveStream({ origin: "https://studio.example", cookie: "c", csrf: "x", productionId: "p1", fetch: studio.fetcher })).rejects.toThrow("note id");
  });

  test("requires the pinned note in the stage view", async () => {
    const studio = scriptedStudio("missing-note");
    await expect(checkLiveStream({ origin: "https://studio.example", cookie: "c", csrf: "x", productionId: "p1", fetch: studio.fetcher })).rejects.toThrow("note");
  });
});
