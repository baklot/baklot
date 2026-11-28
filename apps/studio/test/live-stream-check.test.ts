import { describe, expect, test } from "bun:test";
import { checkLiveStream } from "../proof/live-stream.ts";

/**
 * The deployed stream check, driven by a scripted studio: the deterministic suite allows no network, so a stream is a ReadableStream the
 * script writes to. The real stream and polling routes are proven by live-routes.test.ts and the l-k lane; this proves what the check
 * measures, what it prints, when it fails, and that it withdraws the note it pinned.
 */
function scriptedStudio(mode: "stream" | "polling-only" | "dead") {
  const calls: string[] = [];
  let push: (text: string) => void = () => undefined;
  let changed = false;
  const script = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(url)).pathname + new URL(String(url)).search;
    calls.push(`${init?.method ?? "GET"} ${path}`);
    if (path.endsWith("/events") || path.includes("/events?")) {
      const encoder = new TextEncoder();
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          push = (text) => controller.enqueue(encoder.encode(text));
          if (mode === "stream") push(`retry: 5000\nevent: ready\ndata: {"seq":"c0"}\n\n`);
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (path.endsWith("/stages/brief")) return Response.json({ viewDigest: "sha256:view" });
    if (path.endsWith("/changes")) return Response.json({ seq: "c0", events: [], reset: false });
    if (path.includes("/changes?after=")) return Response.json({ seq: "c1", events: changed && mode !== "dead" ? [{ seq: "c1", stages: ["brief"], kinds: ["note"] }] : [], reset: false });
    if (path.endsWith("/notes")) {
      changed = true;
      if (mode === "stream") push(`id: c1\nevent: change\ndata: {"seq":"c1","stages":["brief"],"kinds":["note"]}\n\n`);
      return Response.json({ noteId: "note_abc123" });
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
});
