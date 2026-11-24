import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { settleStudioPage } from "../proof/settle.ts";
import { appendStylesheetDuringSample, drawFrames, HELD_FRAMES, holdObservers, releaseObservers } from "./held-page.ts";
import { closeServer, listenLoopback } from "./support.ts";

/**
 * settleStudioPage is the one wait every browser measurement takes before it reads a layout (proof/settle.ts). Each test
 * here is a negative control for one thing it waits for: the server holds that thing back, the page's frames run on
 * without it, and the layout read at the moment the wait returns must already include it. Remove that wait from the
 * helper and the read is taken before the thing arrives, so the test fails. Nothing here sleeps: a thing is held until the
 * test has watched the page draw frames without it, and then it is released.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const FONT = path.join(here, "../../../packages/identity/assets/fonts/source-serif-4-latin-opsz-normal.woff2");
const TIMEOUT_MS = 120_000;
/** Readings in a row the wait needs; the controls add their link while the last of them is taken. */
const STABLE_FRAMES = 3;

type Handler = (request: IncomingMessage, response: ServerResponse) => void | Promise<void>;

/** A response the server holds until the test releases it. `asked` resolves when the page's request arrives. */
function held(respond: (response: ServerResponse) => void): { readonly handler: Handler; readonly asked: Promise<void>; readonly release: () => void } {
  const asked = Promise.withResolvers<void>();
  const open = Promise.withResolvers<void>();
  return {
    handler: async (_request, response) => {
      asked.resolve();
      await open.promise;
      respond(response);
    },
    asked: asked.promise,
    release: open.resolve,
  };
}

const routes = new Map<string, Handler>();
let server: Server;
let origin = "";
let session: BrowserSession;
let font: Uint8Array;

beforeAll(async () => {
  font = await readFile(FONT);
  server = createServer((request, response) => {
    const handler = routes.get(request.url ?? "");
    if (handler === undefined) {
      response.writeHead(404).end();
      return;
    }
    void Promise.resolve(handler(request, response)).catch(() => response.destroy());
  });
  origin = `http://127.0.0.1:${await listenLoopback(server)}`;
  session = await openBrowserSession({});
}, TIMEOUT_MS);

afterAll(async () => {
  try {
    await session?.close();
  } finally {
    if (server !== undefined) await closeServer(server);
  }
});

function page(html: string): void {
  routes.set("/", (_request, response) => {
    response.writeHead(200, { "content-type": "text/html" }).end(html);
  });
}

async function withPage<T>(body: (page: Page) => Promise<T>): Promise<T> {
  const opened = await session.context.newPage();
  try {
    return await body(opened);
  } finally {
    routes.clear();
    await opened.close();
  }
}

const FONT_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>font</title><style>
@font-face { font-family: "Settle Probe"; src: url("/probe.woff2") format("woff2"); font-display: swap; }
body { margin: 0; }
#probe { display: inline-block; white-space: nowrap; font: 400 24px "Settle Probe", monospace; }
</style></head><body><main data-ready="true"><span id="probe">Battery storage costs fell ninety three percent</span></main></body></html>`;

const widthOf = (target: Page): Promise<number> => target.evaluate(() => document.getElementById("probe")?.getBoundingClientRect().width ?? -1);

describe("settleStudioPage", () => {
  test("waits for a web font the page asked for and the server is still holding, so the layout read is the loaded face's", async () => {
    const probe = held((response) => response.writeHead(200, { "content-type": "font/woff2" }).end(font));
    page(FONT_PAGE);
    routes.set("/probe.woff2", probe.handler);
    await withPage(async (target) => {
      await target.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
      // Reading the layout makes the browser ask for the face; until the server answers, the page shows the system face.
      const fallback = await widthOf(target);
      await probe.asked;
      expect(await target.evaluate(() => document.fonts.status)).toBe("loading");
      // The read is taken the moment the wait returns. A wait that does not hold for the face returns while it is held.
      const atReturn = settleStudioPage(target).then(async (report) => ({ report, width: await widthOf(target) }));
      await drawFrames(target, HELD_FRAMES);
      probe.release();
      const settled = await atReturn;
      // The face is in once the document says so; the layout it makes is the truth to compare with.
      await target.evaluate(() => document.fonts.ready);
      const loaded = await widthOf(target);
      // The control: the held face changes the layout, so a measure taken before it arrives reads another width.
      expect(fallback).not.toBe(loaded);
      expect(settled.width).toBe(loaded);
      expect(settled.report.faces).toHaveLength(1);
      expect(settled.report.faces[0]).toMatch(/^Settle Probe .* loaded$/);
    });
  }, TIMEOUT_MS);

  test("fails, and names the face, when a font the page uses cannot be loaded", async () => {
    page(FONT_PAGE);
    routes.set("/probe.woff2", (_request, response) => {
      response.writeHead(404).end();
    });
    await withPage(async (target) => {
      await target.goto(`${origin}/`, { waitUntil: "load" });
      await expect(settleStudioPage(target)).rejects.toThrow(/did not load: Settle Probe .* error/);
    });
  }, TIMEOUT_MS);

  test("waits for a stylesheet the page adds after it has loaded", async () => {
    const sheet = held((response) => response.writeHead(200, { "content-type": "text/css" }).end("#late { width: 300px; }"));
    page(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>late</title><style>body { margin: 0; }</style></head>
<body><main data-ready="true"><div id="late">late</div></main>
<script>addEventListener("load", () => { const link = document.createElement("link"); link.rel = "stylesheet"; link.href = "/late.css"; document.head.append(link); });</script></body></html>`);
    routes.set("/late.css", sheet.handler);
    await withPage(async (target) => {
      await target.goto(`${origin}/`, { waitUntil: "load" });
      await sheet.asked;
      const atReturn = settleStudioPage(target).then(() => target.evaluate(() => document.getElementById("late")?.getBoundingClientRect().width ?? -1));
      await drawFrames(target, HELD_FRAMES);
      sheet.release();
      expect(await atReturn).toBe(300);
    });
  }, TIMEOUT_MS);

  test("waits for a stylesheet the page adds while the last reading is being taken", async () => {
    const sheet = held((response) => response.writeHead(200, { "content-type": "text/css" }).end("#late { width: 300px; }"));
    page(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>last reading</title><style>body { margin: 0; }</style></head>
<body><main data-ready="true"><div id="late">late</div></main></body></html>`);
    routes.set("/late.css", sheet.handler);
    await withPage(async (target) => {
      // The link arrives after the round's scan of the page's links and before that round's reading: with the wait taking
      // its third matching reading, the layout reads the same as the two before it and still has no sheet to make it differ.
      await appendStylesheetDuringSample(target, "/late.css", STABLE_FRAMES);
      await target.goto(`${origin}/`, { waitUntil: "load" });
      const atReturn = settleStudioPage(target, { stableFrames: STABLE_FRAMES }).then(() => target.evaluate(() => document.getElementById("late")?.getBoundingClientRect().width ?? -1));
      await sheet.asked;
      await drawFrames(target, HELD_FRAMES);
      sheet.release();
      expect(await atReturn).toBe(300);
    });
  }, TIMEOUT_MS);

  test("waits for the page's intersection observers to answer, as the maker's seal lifts itself clear of a bar", async () => {
    page(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>observers</title><style>
body { margin: 0; } #bar { position: fixed; left: 0; right: 0; bottom: 0; height: 60px; } #seal { height: 40px; }
</style></head><body><main data-ready="true"><div id="bar"></div><div id="seal"></div></main>
<script>requestAnimationFrame(() => {
  const seal = document.getElementById("seal");
  new IntersectionObserver((entries) => { for (const entry of entries) seal.style.marginBottom = entry.intersectionRect.height + "px"; }).observe(document.getElementById("bar"));
});</script></body></html>`);
    await withPage(async (target) => {
      // The page's observers hear back late: their answers are held until the test releases them.
      await holdObservers(target);
      await target.goto(`${origin}/`, { waitUntil: "load" });
      const atReturn = settleStudioPage(target).then(() => target.evaluate(() => document.getElementById("seal")?.style.marginBottom ?? "missing"));
      await drawFrames(target, HELD_FRAMES);
      await releaseObservers(target);
      expect(await atReturn).toBe("60px");
    });
  }, TIMEOUT_MS);

  test("settles in the window the page was given, after its resize handlers have run on their frame", async () => {
    page(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>resize</title></head>
<body><main data-ready="true">resize</main>
<script>addEventListener("resize", () => requestAnimationFrame(() => { document.body.dataset.width = String(innerWidth); }));</script></body></html>`);
    await withPage(async (target) => {
      await target.setViewportSize({ width: 1024, height: 768 });
      await target.goto(`${origin}/`, { waitUntil: "load" });
      await target.setViewportSize({ width: 390, height: 844 });
      const report = await settleStudioPage(target);
      expect(report.viewport).toBe("390x844");
      expect(await target.evaluate(() => document.body.dataset["width"])).toBe("390");
    });
  }, TIMEOUT_MS);

  test("fails, and says what kept moving, when the layout never holds still", async () => {
    page(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>moving</title></head>
<body><main data-ready="true"><div id="box" class="drifting">drifting</div></main>
<script>let step = 0; (function drift() { step += 1; document.getElementById("box").style.marginLeft = step + "px"; requestAnimationFrame(drift); })();</script></body></html>`);
    await withPage(async (target) => {
      await target.goto(`${origin}/`, { waitUntil: "load" });
      await expect(settleStudioPage(target, { budgetMs: 1_000 })).rejects.toThrow(/did not settle within 1000 ms: it was waiting for .+ \(the layout last changed: div\.drifting moved\)/);
    });
  }, TIMEOUT_MS);

  test("refuses fewer than two matching readings, which could not tell a held layout from a moving one", async () => {
    await withPage(async (target) => {
      await expect(settleStudioPage(target, { stableFrames: 1 })).rejects.toThrow("stableFrames must be a whole number of at least 2, not 1");
    });
  }, TIMEOUT_MS);
});
