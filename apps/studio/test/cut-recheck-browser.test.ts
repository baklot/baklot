import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { ensureStudioTitle } from "../../../packages/pipeline/src/hosted/studio/commission.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { readStudioStageView, type StudioProductionFrameView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { seedStudioStarter } from "../../../packages/pipeline/src/hosted/studio/starter.ts";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { measureStudioPage, STUDIO_VIEWPORTS } from "../proof/measure.ts";
import { createStudioServer, studioRuntimeOf } from "../server/app.ts";
import { accountPath } from "../server/identity.ts";
import { openSession } from "../server/session.ts";
import { loadStudioBundle, studioStaticRoutes } from "../server/static.ts";
import type { StudioCutRecheckOffer, StudioStageView } from "../web/api.ts";
import { testBundleDirectory } from "./bundle.ts";
import { closeServer, listenLoopback, testDeps } from "./support.ts";

/*
 * Check the cut again on the owner's Continuity and Cut review, drawn by the real stage screen inside the production's frame
 * with the editorial sheet in. Each view is the server's own for a seeded production, set to the state the offer answers: the
 * cut's check out of date because the studio's tool changed (the engine's moved-binding status and the calls a resumed
 * production shows then), with the offer the owner's stage read carries. The page's writes are answered here; nothing leaves
 * loopback.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(here, "../web");
const BROWSER_TIMEOUT_MS = 900_000;
const ACCOUNT_ID = "acct_CUTRECHECKCLIENTABCDEFGHIJ";
const EMAIL = "owner@example.com";
const OWNER = "acct_cut_recheck_client_owner";
const ADDRESS = { accountId: OWNER, productionId: "cut-recheck-client" };
const PERSON = { kind: "person" as const, accountId: OWNER };
const CSRF = "csrf-cut-recheck";
const ENTRY_URL = "/cut-recheck-test/entry.js";
const SHOTS = process.env.CUT_RECHECK_SCREENSHOT_DIR;

const OFFERED_LINE = "Studio updated the check for this cut. You can run it again at no charge.";
const BUSY_LINE = "Other work on this production must finish before the cut can be checked again.";
const NOT_OFFERED_LINE = "Checking the cut again is not available now. Reload to see where it stands.";
const MOVED_LINE = "It changed after it was checked or decided. The call is made again.";
const CONTINUITY_FIRST = "This stage starts when Continuity is accepted.";
const CHECK_OUT_OF_DATE = "The check on this cut is out of date.";
const CHECK_THE_CUT_NEXT = "Choose Check the cut again under How it was checked.";
const UNREACHABLE = "The studio could not be reached. Try again.";
const OFFERED: StudioCutRecheckOffer = { state: "offered", digest: `sha256:${"a1".repeat(32)}`, line: OFFERED_LINE };
const BUSY: StudioCutRecheckOffer = { state: "busy", digest: `sha256:${"b2".repeat(32)}`, line: BUSY_LINE };

/** The client's own modules as one module, so the stage screen and the session it posts with share one api.ts. */
const ENTRY = `
export { stageScreen } from ${JSON.stringify(path.join(WEB, "screens/stage.ts"))};
export { frameShell, railPlace } from ${JSON.stringify(path.join(WEB, "frame/rail.ts"))};
export { keepPlace } from ${JSON.stringify(path.join(WEB, "focus-carry.ts"))};
export { ApiError, useSession } from ${JSON.stringify(path.join(WEB, "api.ts"))};
export { stageRefusal } from ${JSON.stringify(path.join(WEB, "refusals.ts"))};
`;

type Answer = { readonly status: number; readonly body: unknown } | "abort";
interface Sent { readonly method: string; readonly path: string; readonly search: string; readonly csrf: string | null; readonly body: unknown }
interface Wire {
  /** Every press that reached the recheck route, as the server saw it. */
  readonly sent: Sent[];
  /** Every request the page made to a production, `METHOD /path`. */
  readonly requests: string[];
  /** The answers, in order, one per press. */
  readonly answers: Answer[];
  /** Holds every answer until `release`, so the page can be read while a press is sent. */
  hold(): void;
  release(): void;
}

/** The stage the cut's check went out of date on, as the server shows it then (measured on a resumed production after a tool update). */
function outOfDate(base: StudioStageView): StudioStageView {
  const status = { stamp: "stale", word: "Out of date", line: MOVED_LINE, links: [], engine: { status: "stale", reason: "binding_moved", missing: "Evidence does not match current bindings" } };
  const call = base.stage.id === "continuity"
    ? { kind: "waiting", line: MOVED_LINE, links: [], question: "Do the cuts hold together?", target: { id: "sound-edit", label: "Sound edit" }, invite: null }
    : { kind: "waiting", line: CONTINUITY_FIRST, links: [], question: "Is the picture ready to lock?", target: { id: "continuity", label: "Continuity" }, invite: null };
  const view: unknown = { ...base, status, call };
  return view as StudioStageView;
}

function offering(view: StudioStageView, recheck: StudioCutRecheckOffer): StudioStageView {
  const offered: unknown = { ...view, recheck };
  return offered as StudioStageView;
}

function frameOf(view: StudioStageView): StudioProductionFrameView {
  const frame: unknown = {
    viewer: { kind: "owner" }, productionId: view.productionId, title: "Harbour lights", scope: "Episode · factual essay", waiting: view.stage.id, paused: false, followOn: 0,
    spend: { spentMicros: 0, reservedMicros: 0, budgetMicros: null, leftMicros: null, line: "No spending limit set. Nothing can be spent until you set one." },
    phases: [{
      id: "editorial", name: "Editorial", number: "08", stages: [
        { id: "cut", label: "First cut", purpose: "The takes put in order.", stamp: "passed", word: "Accepted" },
        { id: "continuity", label: "Continuity", purpose: "Each cut checked against the shots either side.", stamp: "stale", word: "Out of date" },
        { id: "sound-edit", label: "Sound edit", purpose: "Every line and sound placed.", stamp: "passed", word: "Accepted" },
        { id: "cut-review", label: "Cut review", purpose: "The whole cut watched.", stamp: "stale", word: "Out of date" },
      ]
    }],
  };
  return frame as StudioProductionFrameView;
}

describe("Check the cut again in the browser", () => {
  let server: Server;
  let origin = "";
  let token = "";
  let sheet = "";
  let entry = "";
  const views = new Map<"continuity" | "cut-review", StudioStageView>();

  beforeAll(async () => {
    const db = new MemoryStateDatabase();
    const now = Date.now();
    await db.transaction(async (tx) => {
      tx.create(accountPath(ACCOUNT_ID), { format: "studio-account-v1", email: EMAIL, createdAt: now });
      token = openSession(tx, { accountId: ACCOUNT_ID, email: EMAIL, origin: "email_code", now, fresh: true });
    });
    const directory = await testBundleDirectory();
    sheet = (await readdir(directory)).find((name) => /^l-edit-[a-f0-9]{64}\.css$/.test(name)) ?? "";
    const bundle = await loadStudioBundle(directory);
    const shotsStylesheet = [...bundle.files.keys()].find((file) => /^l-shots-[0-9a-f]{64}\.css$/.test(file));
    if (shotsStylesheet === undefined) throw new Error("the production bundle has no Shots stylesheet");
    server = createStudioServer(testDeps({ db }), [studioStaticRoutes(bundle)]);
    origin = `http://127.0.0.1:${await listenLoopback(server)}`;
    const built = await Bun.build({
      entrypoints: ["/cut-recheck-entry.ts"], files: { "/cut-recheck-entry.ts": ENTRY }, target: "browser", format: "esm",
      define: { STUDIO_SHOTS_STYLESHEET_URL: JSON.stringify(`/${shotsStylesheet}`) },
    });
    const output = built.outputs[0];
    if (!built.success || output === undefined) throw new Error(`could not build the client modules: ${built.logs.join("; ")}`);
    entry = await output.text();
    // The base views are the server's own, read for a seeded production.
    const world = new MemoryStateDatabase();
    await seedStudioStarter(world, ADDRESS, PERSON, { clock: () => now });
    await ensureStudioTitle(world, ADDRESS, "Harbour lights");
    const rt = studioRuntimeOf(testDeps({ db: world }));
    const options = { hasPasskey: true, timeZone: "UTC", reads: { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: [] } };
    for (const stageId of ["continuity", "cut-review"] as const) views.set(stageId, outOfDate(await readStudioStageView(rt, ADDRESS, PERSON, stageId, options)));
  }, BROWSER_TIMEOUT_MS);

  afterAll(async () => {
    if (server !== undefined) await closeServer(server);
  });

  function view(stageId: "continuity" | "cut-review"): StudioStageView {
    const found = views.get(stageId);
    if (found === undefined) throw new Error(`no ${stageId} view`);
    return found;
  }

  async function withBrowser<T>(body: (page: Page, wire: Wire, session: BrowserSession) => Promise<T>): Promise<T> {
    const session = await openBrowserSession();
    const sent: Sent[] = [];
    const requests: string[] = [];
    const answers: Answer[] = [];
    let gate: { readonly promise: Promise<void>; readonly open: () => void } | null = null;
    const wire: Wire = {
      sent, requests, answers,
      hold: () => {
        const { promise, resolve } = Promise.withResolvers<void>();
        gate = { promise, open: () => resolve() };
      },
      release: () => { gate?.open(); gate = null; },
    };
    try {
      await session.context.addCookies([{ name: "baklot-studio", value: token, url: origin }]);
      await session.page.route(`**${ENTRY_URL}`, (route) => route.fulfill({ contentType: "text/javascript", body: entry }));
      session.page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname.startsWith("/api/studio/productions/")) requests.push(`${request.method()} ${url.pathname}`);
      });
      await session.page.route(/\/api\/studio\/productions\/[^/]+\/stages\/[a-z-]+\/recheck-cut(?:\?.*)?$/, async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        sent.push({ method: request.method(), path: url.pathname, search: url.search, csrf: request.headers()["x-csrf-token"] ?? null, body: request.postDataJSON() as unknown });
        const held = gate;
        if (held !== null) await held.promise;
        const answer = answers.shift() ?? { status: 500, body: { error: "unexpected" } };
        if (answer === "abort") return route.abort("failed");
        return route.fulfill({ status: answer.status, contentType: "application/json", body: JSON.stringify(answer.body) });
      });
      await session.page.goto(`${origin}/studio`, { waitUntil: "load" });
      await session.page.waitForFunction(() => document.querySelector("main")?.dataset.ready === "true", undefined, { timeout: 20_000 });
      const result = await body(session.page, wire, session);
      expect(session.nonLoopbackRequests()).toEqual([]);
      return result;
    } finally {
      wire.release();
      await session.close();
    }
  }

  /**
   * Draws the stage page from a view inside the production's frame, with the editorial sheet in, as main.ts draws a stage, and
   * answers what the draw did to focus (focus-carry.ts). `reload` is the page's: it counts and keeps the notice it was given.
   */
  async function draw(page: Page, shown: StudioStageView): Promise<string> {
    const payload: unknown = shown;
    const frame: unknown = frameOf(shown);
    const outcome = await page.evaluate(async ({ view, frame, entryUrl, sheetUrl, csrf }) => {
      if (document.querySelector(`link[href="${sheetUrl}"]`) === null) {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = sheetUrl;
        const { promise: loaded, resolve } = Promise.withResolvers<void>();
        link.addEventListener("load", () => resolve(), { once: true });
        document.head.append(link);
        await loaded;
      }
      // Served by this test outside the runner's module graph, so the module loads by address.
      const client = (await import(entryUrl)) as {
        stageScreen: (view: unknown, session: unknown, actions: unknown) => HTMLElement;
        frameShell: (frame: unknown, stageId: string, content: HTMLElement, showPaused: boolean, pause: unknown) => HTMLElement;
        railPlace: () => unknown;
        keepPlace: (root: HTMLElement, draw: () => void, hooks?: unknown) => string;
        useSession: (session: unknown) => void;
      };
      const session = { accountId: "acct_stub", email: "owner@example.com", standing: "owner", fresh: true, csrfToken: csrf };
      client.useSession(session);
      const actions = {
        reload: async (notice?: string) => {
          document.body.dataset.reloads = String(Number(document.body.dataset.reloads ?? "0") + 1);
          document.body.dataset.notice = notice ?? "";
        },
        go: () => undefined,
      };
      const main = document.getElementById("main");
      if (main === null) throw new Error("the page has no main");
      const stageId = (view as { stage: { id: string } }).stage.id;
      const outcome = client.keepPlace(main, () => {
        main.replaceChildren(client.frameShell(frame, stageId, client.stageScreen(view, session, actions), false, { csrfToken: () => "csrf-stub", paused: () => undefined, leave: () => undefined }));
        main.dataset.screen = stageId;
      }, client.railPlace());
      return outcome;
    }, { view: payload, frame, entryUrl: ENTRY_URL, sheetUrl: `/${sheet}`, csrf: CSRF });
    return outcome;
  }

  /** The page at the five viewports: no measured miss (overflow, targets, keyboard focus), and the block's width at each. */
  async function measured(page: Page, name: string): Promise<void> {
    for (const viewport of STUDIO_VIEWPORTS) {
      await page.setViewportSize(viewport);
      await page.evaluate(() => window.scrollTo(0, 0));
      expect({ viewport, failures: (await measureStudioPage(page, { keyboard: true })).failures }).toEqual({ viewport, failures: [] });
      const box = await page.evaluate(() => {
        const block = document.querySelector<HTMLElement>(".cut-recheck")?.getBoundingClientRect();
        const button = document.querySelector<HTMLElement>('.cut-recheck [data-action="recheck-cut"]')?.getBoundingClientRect();
        return {
          scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth,
          block: block === undefined ? null : { left: Math.round(block.left), width: Math.round(block.width), height: Math.round(block.height) },
          button: button === undefined ? null : { width: Math.round(button.width), height: Math.round(button.height) },
        };
      });
      expect(box.scrollWidth).toBeLessThanOrEqual(box.innerWidth);
      if (box.block !== null) expect(box.block.left + box.block.width).toBeLessThanOrEqual(box.innerWidth);
      if (box.button !== null) expect(Math.min(box.button.width, box.button.height)).toBeGreaterThanOrEqual(44);
      if (SHOTS !== undefined) {
        console.log(`cut-recheck ${name} ${viewport.width}x${viewport.height} ${JSON.stringify(box)}`);
        await page.screenshot({ path: path.join(SHOTS, `${name}-${viewport.width}x${viewport.height}.png`), fullPage: true });
        // A whole-page picture draws the fixed phone tabs where the first screen ends; this one is the block as a person scrolled to it sees it.
        if (viewport.width <= 700) {
          await page.evaluate(() => document.querySelector(".cut-recheck")?.scrollIntoView({ block: "center" }));
          await page.screenshot({ path: path.join(SHOTS, `${name}-${viewport.width}x${viewport.height}-at-block.png`) });
        }
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  }

  /** What the page holds of the offer and the head's words, read at once. */
  function readPage(page: Page) {
    return page.evaluate(() => {
      const blocks = Array.from(document.querySelectorAll<HTMLElement>("[data-recheck]"));
      const block = blocks[0] ?? null;
      const evidence = document.querySelector("section.stage-evidence");
      const heading = evidence?.querySelector("h2#ev-h") ?? null;
      const columns = evidence?.querySelector(".evidence-cols") ?? null;
      const button = block?.querySelector<HTMLButtonElement>("button") ?? null;
      const status = block?.querySelector<HTMLElement>('[role="status"]') ?? null;
      const alert = block?.querySelector<HTMLElement>('[role="alert"]') ?? null;
      return {
        count: blocks.length,
        state: block?.getAttribute("data-recheck") ?? null,
        line: block?.querySelector(".cut-recheck-line")?.textContent ?? null,
        // Inside How it was checked, after its heading and before the tools and the agents.
        placed: block !== null && evidence !== null && evidence.contains(block) && heading !== null && columns !== null
          && (heading.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
          && (block.compareDocumentPosition(columns) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
        buttons: block?.querySelectorAll("button").length ?? 0,
        button: button === null ? null : {
          type: button.getAttribute("type"), action: button.getAttribute("data-action"), key: button.getAttribute("data-focus-key"),
          text: button.textContent, held: button.getAttribute("aria-disabled"), disabled: button.disabled,
        },
        status: status === null ? null : { text: status.textContent, shown: status.getClientRects().length > 0 },
        alert: alert === null ? null : { text: alert.textContent, hidden: alert.hidden },
        statusLine: document.querySelector(".stage-head .stage-line")?.textContent ?? null,
        callLine: document.querySelector(".stage-head .call-question")?.textContent ?? null,
        callLinks: Array.from(document.querySelectorAll(".stage-head .stage-call .toolbar a"), (link) => link.textContent),
        text: document.getElementById("main")?.textContent ?? "",
        moved: document.body.textContent?.includes("The call is made again.") ?? false,
        reloads: Number(document.body.dataset.reloads ?? "0"),
        notice: document.body.dataset.notice ?? null,
        active: document.activeElement?.getAttribute("data-focus-key") ?? document.activeElement?.tagName.toLowerCase() ?? null,
      };
    });
  }

  const pressed = (page: Page, reloads: number): Promise<unknown> =>
    page.waitForFunction((count) => Number(document.body.dataset.reloads ?? "0") >= count, reloads, { timeout: 20_000 });

  /** How many times a sentence is on the page. */
  const said = (text: string, line: string): number => text.split(line).length - 1;
  type Head = { statusLine: string | null; callLine: string | null; callLinks: (string | null)[] };
  const headOf = (read: Head): Head => ({ statusLine: read.statusLine, callLine: read.callLine, callLinks: read.callLinks });
  /**
   * The owner's head with Check the cut again, offered or waiting. Cut review keeps its call: Continuity is a stage it starts
   * after. Continuity's call only repeated the stale line and pointed on to Sound edit, so it names the recheck instead.
   */
  const RECHECK_HEAD: Record<"cut-review" | "continuity", Head> = {
    "cut-review": { statusLine: CHECK_OUT_OF_DATE, callLine: CONTINUITY_FIRST, callLinks: ["Go to Continuity"] },
    continuity: { statusLine: CHECK_OUT_OF_DATE, callLine: CHECK_THE_CUT_NEXT, callLinks: [] },
  };

  test("the offer: one block above the tools and the agents, its line said once with the button, and a head that says what is out of date", async () => {
    expect(sheet).not.toBe("");
    await withBrowser(async (page, wire) => {
      for (const stageId of ["cut-review", "continuity"] as const) {
        await page.setViewportSize({ width: 1440, height: 900 });
        await draw(page, offering(view(stageId), OFFERED));
        const shown = await readPage(page);
        expect(shown).toMatchObject({
          count: 1, state: "offered", line: OFFERED_LINE, placed: true, buttons: 1,
          button: { type: "button", action: "recheck-cut", key: `recheck-cut:${OFFERED.digest}`, text: "Check the cut again", held: null, disabled: false },
          status: { text: "", shown: false }, alert: { text: "", hidden: true }, moved: false,
        });
        expect(said(shown.text, OFFERED_LINE)).toBe(1);
        expect(headOf(shown)).toEqual(RECHECK_HEAD[stageId]);
        await measured(page, `${stageId}-offered`);
      }
      expect(wire.sent).toEqual([]);
      expect(wire.requests).toEqual([]);
    });
  }, BROWSER_TIMEOUT_MS);

  test("busy: the head never points to a missing button and the reason appears once", async () => {
    await withBrowser(async (page, wire) => {
      for (const stageId of ["cut-review", "continuity"] as const) {
        await page.setViewportSize({ width: 1440, height: 900 });
        await draw(page, offering(view(stageId), BUSY));
        const shown = await readPage(page);
        expect(shown).toMatchObject({ count: 1, state: "busy", line: BUSY_LINE, placed: true, buttons: 0, button: null, status: null, alert: null, moved: false });
        expect(said(shown.text, BUSY_LINE)).toBe(1);
        expect(headOf(shown)).toEqual(stageId === "continuity"
          ? { ...RECHECK_HEAD.continuity, callLine: "Wait for the current work to finish." }
          : RECHECK_HEAD[stageId]);
        await measured(page, `${stageId}-busy`);
      }
      expect(wire.sent).toEqual([]);
      expect(wire.requests).toEqual([]);
    });
  }, BROWSER_TIMEOUT_MS);

  test("a member, and an owner the server offers nothing: no block, and the head keeps the server's lines and links", async () => {
    await withBrowser(async (page, wire) => {
      for (const stageId of ["cut-review", "continuity"] as const) {
        // An offer in a member's view is never drawn, whatever the view carries.
        const member: unknown = { ...offering(view(stageId), OFFERED), viewer: { kind: "member", role: "approver" } };
        for (const shown of [member as StudioStageView, view(stageId)]) {
          await draw(page, shown);
          const read = await readPage(page);
          expect(read).toMatchObject({ count: 0, state: null, moved: true });
          expect(headOf(read)).toEqual(stageId === "cut-review"
            ? { statusLine: MOVED_LINE, callLine: CONTINUITY_FIRST, callLinks: ["Go to Continuity"] }
            : { statusLine: null, callLine: MOVED_LINE, callLinks: ["Go to Sound edit"] });
        }
      }
      expect(wire.sent).toEqual([]);
    });
  }, BROWSER_TIMEOUT_MS);

  test("a press holds the button, says it is checking, sends the view and the offer once with the session's token and time zone, and only reads the stage again", async () => {
    await withBrowser(async (page, wire) => {
      const shown = offering(view("cut-review"), OFFERED);
      await draw(page, shown);
      wire.answers.push({ status: 200, body: { productionId: ADDRESS.productionId, stageId: "cut-review", actionId: "action_cut_recheck", result: "pass" } });
      wire.hold();
      await page.click('[data-action="recheck-cut"]');
      await page.waitForFunction(() => document.querySelector('[data-action="recheck-cut"]')?.getAttribute("aria-disabled") === "true");
      const sending = await readPage(page);
      expect(sending).toMatchObject({ button: { held: "true", disabled: false }, status: { text: "Checking the cut now.", shown: true }, alert: { hidden: true }, reloads: 0, active: `recheck-cut:${OFFERED.digest}` });
      // A second press, by pointer or by keyboard, while the first is sent sends nothing. The held button is pressed as a person
      // would press it; Playwright itself waits for an aria-disabled control, so the pointer press skips that wait.
      await page.click('[data-action="recheck-cut"]', { force: true });
      await page.keyboard.press("Enter");
      wire.release();
      await pressed(page, 1);
      // A second request, had either press sent one, would have started by now.
      await page.waitForTimeout(250);
      const zone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
      expect(wire.sent).toEqual([{
        method: "POST", path: `/api/studio/productions/${ADDRESS.productionId}/stages/cut-review/recheck-cut`, search: `?tz=${encodeURIComponent(zone)}`, csrf: CSRF,
        body: { viewDigest: shown.viewDigest, recheckDigest: OFFERED.digest },
      }]);
      // The answer is never said as a result: the stage is read again, with no notice, and the block still says only that it is checking.
      expect(await readPage(page)).toMatchObject({ reloads: 1, notice: "", status: { text: "Checking the cut now." } });
      expect(wire.requests).toEqual([`POST /api/studio/productions/${ADDRESS.productionId}/stages/cut-review/recheck-cut`]);
    });
  }, BROWSER_TIMEOUT_MS);

  test("a refusal reads the stage again with the stage's sentence for it: busy and not_offered, as stageRefusal says them", async () => {
    await withBrowser(async (page, wire) => {
      const refusals = await page.evaluate(async (entryUrl) => {
        const client = (await import(entryUrl)) as { stageRefusal: (error: unknown) => string; ApiError: new (status: number, code: string, body: Record<string, unknown>) => Error };
        return {
          busy: client.stageRefusal(new client.ApiError(409, "busy", { error: "busy" })),
          notOffered: client.stageRefusal(new client.ApiError(409, "not_offered", { error: "not_offered", reason: "current" })),
        };
      }, ENTRY_URL);
      expect(refusals).toEqual({ busy: BUSY_LINE, notOffered: NOT_OFFERED_LINE });
      for (const [index, [answer, sentence]] of ([[{ error: "busy" }, BUSY_LINE], [{ error: "not_offered", reason: "current" }, NOT_OFFERED_LINE]] as const).entries()) {
        await draw(page, offering(view("continuity"), OFFERED));
        wire.answers.push({ status: 409, body: answer });
        await page.click('[data-action="recheck-cut"]');
        await pressed(page, index + 1);
        expect(await readPage(page)).toMatchObject({ reloads: index + 1, notice: sentence });
      }
      expect(wire.sent.map((item) => item.path)).toEqual([0, 1].map(() => `/api/studio/productions/${ADDRESS.productionId}/stages/continuity/recheck-cut`));
      expect(wire.requests.every((request) => request.endsWith("/recheck-cut"))).toBe(true);
    });
  }, BROWSER_TIMEOUT_MS);

  test("a press that gets no answer says so in an alert, gives the button back, and the next press is sent", async () => {
    await withBrowser(async (page, wire) => {
      await draw(page, offering(view("cut-review"), OFFERED));
      wire.answers.push("abort");
      await page.click('[data-action="recheck-cut"]');
      await page.waitForFunction(() => document.querySelector<HTMLElement>('.cut-recheck [role="alert"]')?.hidden === false);
      expect(await readPage(page)).toMatchObject({ button: { held: null, disabled: false }, status: { text: "", shown: false }, alert: { text: UNREACHABLE, hidden: false }, reloads: 0 });
      await measured(page, "cut-review-unanswered");
      wire.answers.push({ status: 200, body: { productionId: ADDRESS.productionId, stageId: "cut-review", actionId: "action_cut_recheck", result: "env_blocked" } });
      await page.click('[data-action="recheck-cut"]');
      await pressed(page, 1);
      expect(await readPage(page)).toMatchObject({ reloads: 1, notice: "", alert: { hidden: true } });
      expect(wire.sent).toHaveLength(2);
    });
  }, BROWSER_TIMEOUT_MS);

  /** Whether the element's centre and its bottom edge are the element's own on screen, not off it or under something fixed. */
  const uncovered = (page: Page, selector: string): Promise<boolean> =>
    page.evaluate((selector) => {
      const element = document.querySelector<HTMLElement>(selector);
      if (element === null) return false;
      const box = element.getBoundingClientRect();
      const x = box.left + box.width / 2;
      return [box.top + box.height / 2, box.bottom - 2].every((y) => element.contains(document.elementFromPoint(x, y)));
    }, selector);

  /** Tab from the stage's heading until Check the cut again has focus. */
  async function tabToRecheck(page: Page): Promise<boolean> {
    await page.evaluate(() => {
      window.scrollTo(0, 0);
      document.querySelector<HTMLElement>(".stage-head h1")?.focus();
    });
    for (let presses = 0; presses < 80; presses++) {
      await page.keyboard.press("Tab");
      if (await page.evaluate(() => document.activeElement?.getAttribute("data-action") === "recheck-cut")) return true;
    }
    return false;
  }

  test("the keyboard: Tab reaches Check the cut again above the phone tabs, Enter presses it once, and what it says stays in view", async () => {
    await withBrowser(async (page, wire) => {
      // At the phone widths the Stage and Details tabs are fixed over the bottom of the page. Tab stops the button above them,
      // and what a press says under the button, checking and then no answer, is brought up above them too.
      for (const size of [{ width: 390, height: 844 }, { width: 360, height: 844 }]) {
        await page.setViewportSize(size);
        await draw(page, offering(view("cut-review"), OFFERED));
        expect(await tabToRecheck(page)).toBe(true);
        expect({ size, button: await uncovered(page, '[data-action="recheck-cut"]') }).toEqual({ size, button: true });
        wire.answers.push("abort");
        wire.hold();
        await page.keyboard.press("Enter");
        await page.waitForFunction(() => document.querySelector('[data-action="recheck-cut"]')?.getAttribute("aria-disabled") === "true");
        expect({ size, status: await uncovered(page, '.cut-recheck [role="status"]') }).toEqual({ size, status: true });
        wire.release();
        await page.waitForFunction(() => document.querySelector<HTMLElement>('.cut-recheck [role="alert"]')?.hidden === false);
        expect({ size, alert: await uncovered(page, '.cut-recheck [role="alert"]') }).toEqual({ size, alert: true });
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      await draw(page, offering(view("cut-review"), OFFERED));
      expect(await tabToRecheck(page)).toBe(true);
      wire.answers.push({ status: 200, body: { productionId: ADDRESS.productionId, stageId: "cut-review", actionId: "action_cut_recheck", result: "fail" } });
      await page.keyboard.press("Enter");
      await pressed(page, 1);
      expect(wire.sent).toHaveLength(3);
      expect((await readPage(page)).notice).toBe("");
    });
  }, BROWSER_TIMEOUT_MS);

  test("focus stays on the button across a redraw only while the offer's digest stays the same", async () => {
    await withBrowser(async (page, wire) => {
      const shown = offering(view("cut-review"), OFFERED);
      await draw(page, shown);
      await page.focus('[data-action="recheck-cut"]');
      expect(await draw(page, shown)).toBe("same");
      expect((await readPage(page)).active).toBe(`recheck-cut:${OFFERED.digest}`);
      const moved = offering(view("cut-review"), { ...OFFERED, digest: `sha256:${"c3".repeat(32)}` });
      expect(await draw(page, moved)).not.toBe("same");
      const after = await readPage(page);
      expect(after.active).not.toBe(`recheck-cut:sha256:${"c3".repeat(32)}`);
      expect(after.active).not.toBe("body");
      expect(wire.sent).toEqual([]);
    });
  }, BROWSER_TIMEOUT_MS);
});
