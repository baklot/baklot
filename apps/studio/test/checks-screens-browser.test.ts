import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page, Request, Route } from "playwright";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StudioCheckSetView, StudioChecksFileRef, StudioChecksView } from "../../../packages/pipeline/src/hosted/studio/checks-view.ts";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { measureStudioPage } from "../proof/measure.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../server/local-stack.ts";
import { createStudioServer } from "../server/app.ts";
import { accountPath, identityPath, type StudioIdentityRecord } from "../server/identity.ts";
import { openSession } from "../server/session.ts";
import { loadStudioBundle, studioStaticRoutes } from "../server/static.ts";
import { testBundleDirectory } from "./bundle.ts";
import { BUDGET_SET, BUDGET_SPENT_LINE, BUDGET_UNSET, checkSetView, checksView, type CheckSetState } from "./checks-fixtures.ts";
import { closeServer, listenLoopback, testDeps } from "./support.ts";
import { texturedPng } from "./textured-png.ts";

/*
 * The Checks screens (L-G 11.2) in the built studio, signed in, in an isolated headless browser. The Checks routes answer
 * from fixtures (checks-fixtures.ts) through the browser's request routing, so every state is drawn without a confirmer's
 * store; the session the page reads is the server's with `canCheck` set, as a confirmer's says. Each state is measured at
 * 390 and 1440 pixels (overflow, targets, contrast, focus) and photographed into /tmp/W3-checks-shots for a person to look at.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = "/tmp/W3-checks-shots";
const BROWSER_TIMEOUT_MS = 900_000;
const ACCOUNT_ID = "acct_CHECKSCHECKSCHECKSCHECKSXY";
const EMAIL = "jason@waldrip.net";
const WIDTHS = [{ width: 1440, height: 900 }, { width: 390, height: 844 }] as const;
const SET_PATH = "/account/checks/still-forbidden-text/image";
const SET_API = "/api/studio/checks/still-forbidden-text/image";
const NOTE_REQUIRED = "Add a note first: say what should change.";
const CHECKS_BUDGET_AMOUNT = "Enter the budget in dollars, with up to six decimal places.";
const CHECKS_BUDGET_SET = "Checks budget set.";

/** What the routed Checks API saw: each write, in order, with its body. */
interface Seen {
  readonly method: string;
  readonly path: string;
  readonly contentType: string | null;
  readonly csrf: string | null;
  readonly body: unknown;
}

/** The routed Checks API: what it answers now, and what it was sent. */
interface Fake {
  list: StudioChecksView;
  set: StudioCheckSetView;
  /** What the next write to this path answers: a status and a body. Absent answers a success. */
  refuse: Map<string, { readonly status: number; readonly body: unknown }>;
  /** Digests whose PUT is refused 409 `not_named`. */
  notNamed: Set<string>;
  readonly seen: Seen[];
  reads: { list: number; set: number };
  inFlight: number;
  mostInFlight: number;
  /** While set, a run is answered only once this settles, as the studio answers once the run has finished. */
  runHeld: Promise<void> | null;
}

/** Reads the set's coverage lists in the head and the promotion line in the call, as a person and a screen reader find them. */
async function readArming(page: Page) {
  return page.evaluate(() => {
    const shown = (element: Element | null | undefined): boolean => element instanceof HTMLElement && element.checkVisibility() && element.getBoundingClientRect().height > 0;
    const items = (list: Element | null | undefined) => Array.from(list?.querySelectorAll("li") ?? []).map((item) => item.textContent);
    // A list is named by the visible line its aria-labelledby points at.
    const named = (list: Element | null) => {
      const id = list?.getAttribute("aria-labelledby");
      return id === null || id === undefined ? false : shown(document.getElementById(id));
    };
    const coverage = document.querySelector("main .page-head .check-coverage");
    const promotion = document.querySelector("main .check-call .check-promotion");
    const lists = Array.from(coverage?.querySelectorAll("ul") ?? []);
    const accept = document.querySelector('.check-call [data-action="check-accept"]');
    const line = promotion?.querySelector("p") ?? null;
    const missing = promotion?.querySelector("ul") ?? null;
    return {
      coverage: coverage === null ? null : {
        afterStatus: coverage.previousElementSibling?.classList.contains("stage-status") === true,
        visible: shown(coverage) && lists.every((list) => shown(list) && named(list)),
        labels: Array.from(coverage.querySelectorAll(".check-list-label")).map((label) => label.textContent),
        armed: items(coverage.querySelector('[data-list="armed"]')),
        needsPerson: items(coverage.querySelector('[data-list="needs-person"]')),
      },
      promotion: promotion === null ? null : {
        visible: shown(promotion) && shown(line) && (missing === null || (shown(missing) && named(missing))),
        line: line?.textContent ?? null,
        missing: items(missing),
        besideAccept: accept !== null && promotion.previousElementSibling?.contains(accept) === true,
        describesAccept: line !== null && line.id !== "" && (accept?.getAttribute("aria-describedby")?.split(" ") ?? []).includes(line.id),
      },
    };
  });
}

/** What readArming must find for a view: its coverage lists in the head, and its promotion line beside Accept while the call is open. */
function expectedArming(view: StudioCheckSetView) {
  const open = view.word !== "Accepted" && view.word !== "Sent back";
  return {
    coverage: view.coverage === null ? null : {
      afterStatus: true,
      visible: true,
      labels: [view.coverage.armed.length === 0 ? null : "Decides on this set", view.coverage.needsPersonLine].filter((label) => label !== null),
      armed: view.coverage.armed.map((check) => check.label),
      needsPerson: view.coverage.needsPerson.map((check) => check.label),
    },
    promotion: view.promotion.promotable ? null : {
      visible: true,
      line: view.promotion.line,
      missing: view.promotion.missing.map((check) => check.label),
      besideAccept: open,
      describesAccept: open && view.promotion.line !== null,
    },
  };
}

/** The Checks budget pane as a person reads it: its lines, the amount in the form, and the form's status. */
async function readBudget(page: Page) {
  return page.evaluate(() => ({
    ceiling: document.querySelector("main .checks-budget #checks-budget-line")?.textContent ?? null,
    spent: document.querySelector("main .checks-budget #checks-budget-spent")?.textContent ?? null,
    amount: document.querySelector<HTMLInputElement>("#checks-budget-amount")?.value ?? null,
    status: document.querySelector("#checks-budget-status")?.textContent ?? null,
  }));
}

describe("Checks screens in the browser", () => {
  let server: Server;
  let origin = "";
  let token = "";
  const still = Buffer.from(texturedPng(1024, 576, 7));

  beforeAll(async () => {
    const db = new MemoryStateDatabase();
    const now = Date.now();
    await db.transaction(async (tx) => {
      tx.create(accountPath(ACCOUNT_ID), { format: "studio-account-v1", email: EMAIL, createdAt: now });
      tx.create<StudioIdentityRecord>(identityPath(EMAIL), { format: "studio-identity-v1", accountId: ACCOUNT_ID, email: EMAIL, createdAt: now });
      token = openSession(tx, { accountId: ACCOUNT_ID, email: EMAIL, origin: "email_code", now, fresh: true });
    });
    const bundle = await loadStudioBundle(await testBundleDirectory());
    const deps = testDeps({ db });
    // A person's session is honoured only while its address is admitted: this person is on the owner list.
    const owners: string[] = deps.config.accounts as string[];
    owners.push(EMAIL);
    server = createStudioServer(deps, [studioStaticRoutes(bundle)]);
    const port = await listenLoopback(server);
    // localhost, not 127.0.0.1: a passkey's relying party is a host name, and the virtual authenticator signs for it.
    origin = `http://localhost:${port}`;
    await mkdir(SHOTS, { recursive: true });
  }, BROWSER_TIMEOUT_MS);

  afterAll(async () => {
    if (server !== undefined) await closeServer(server);
  });

  function fake(list: StudioChecksView = checksView(), set: StudioCheckSetView = checkSetView("pre-run")): Fake {
    return { list, set, refuse: new Map(), notNamed: new Set(), seen: [], reads: { list: 0, set: 0 }, inFlight: 0, mostInFlight: 0, runHeld: null };
  }

  /** Answers the Checks API from the fake, and the session as a confirmer's. Every write is recorded. */
  async function route(session: BrowserSession, state: Fake): Promise<void> {
    await session.page.route("**/auth/session", async (routed: Route) => {
      const answer = await routed.fetch();
      const body = (await answer.json()) as Record<string, unknown>;
      await routed.fulfill({ response: answer, json: { ...body, canCheck: true } });
    });
    await session.page.route((url) => url.pathname.startsWith("/api/studio/checks"), async (routed: Route, request: Request) => {
      const url = new URL(request.url());
      const method = request.method();
      if (method === "GET" && url.pathname === "/api/studio/checks") {
        state.reads.list += 1;
        return routed.fulfill({ json: state.list });
      }
      if (method === "GET" && url.pathname === SET_API) {
        state.reads.set += 1;
        return routed.fulfill({ json: state.set });
      }
      if (method === "GET" && url.pathname.startsWith("/api/studio/checks/files/sha256/")) return routed.fulfill({ contentType: "image/png", body: still });
      const headers = request.headers();
      const raw = request.postDataBuffer();
      const json = headers["content-type"] === "application/json" && raw !== null ? JSON.parse(raw.toString("utf8")) as unknown : null;
      state.seen.push({ method, path: url.pathname, contentType: headers["content-type"] ?? null, csrf: headers["x-csrf-token"] ?? null, body: json ?? (raw === null ? null : createHash("sha256").update(raw).digest("hex")) });
      if (method === "PUT") {
        state.inFlight += 1;
        state.mostInFlight = Math.max(state.mostInFlight, state.inFlight);
        // A real latency on each send, so the sends overlap and the page's limit on sends at once can be seen.
        const { promise: answered, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, 150);
        await answered;
        state.inFlight -= 1;
        const sha = url.pathname.split("/").pop() ?? "";
        if (state.notNamed.has(sha)) return routed.fulfill({ status: 409, json: { error: "not_named" } });
        return routed.fulfill({ json: { stored: true } });
      }
      const refused = state.refuse.get(url.pathname);
      if (refused !== undefined) {
        state.refuse.delete(url.pathname);
        return routed.fulfill({ status: refused.status, json: refused.body });
      }
      if (url.pathname.endsWith("/runs")) {
        if (state.runHeld !== null) await state.runHeld;
        return routed.fulfill({ json: { runId: "run_1" } });
      }
      if (url.pathname.endsWith("/calls/prepare")) return routed.fulfill({ json: { challengeId: "challenge_1", webAuthnChallenge: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8" } });
      if (url.pathname.endsWith("/calls/record")) return routed.fulfill({ json: { callId: "call_1" } });
      if (url.pathname === "/api/studio/checks/budget/options") return routed.fulfill({ json: { challengeId: "challenge_budget", webAuthnChallenge: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8", expiresAt: Date.now() + 300_000 } });
      if (url.pathname === "/api/studio/checks/budget") return routed.fulfill({ json: { kind: "set_checks_budget", at: Date.now(), after: null } });
      return routed.fulfill({ status: 404, json: { error: "not_found" } });
    });
  }

  async function withBrowser<T>(state: Fake, body: (session: BrowserSession) => Promise<T>): Promise<T> {
    const session = await openBrowserSession();
    try {
      await session.context.addCookies([{ name: "baklot-studio", value: token, url: origin }]);
      await route(session, state);
      return await body(session);
    } finally {
      await session.close();
    }
  }

  async function open(page: Page, pathname: string, screen: string): Promise<void> {
    await page.goto(`${origin}${pathname}`, { waitUntil: "load" });
    await page.waitForSelector(`main[data-screen="${screen}"][data-ready="true"]`, { timeout: 20_000 });
  }

  /** Measures the page at each width, photographs it, and returns every miss. */
  async function measureAndShoot(page: Page, name: string): Promise<string[]> {
    const misses: string[] = [];
    for (const viewport of WIDTHS) {
      await page.setViewportSize(viewport);
      const measured = await measureStudioPage(page, { primary: true, keyboard: true });
      misses.push(...measured.failures.map((failure) => `${name} at ${viewport.width}: ${failure}`));
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (overflow > 0) misses.push(`${name} at ${viewport.width}: ${overflow}px of horizontal overflow`);
      await page.screenshot({ path: path.join(SHOTS, `${name}-${viewport.width}.png`), fullPage: true });
    }
    await page.setViewportSize(WIDTHS[0]);
    return misses;
  }

  /** A passkey for this origin on the browser's virtual authenticator, as a person who has added one holds. */
  async function addPasskey(page: Page): Promise<void> {
    await page.evaluate(async () => {
      const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
      await navigator.credentials.create({
        publicKey: {
          challenge: random(32), rp: { name: "Baklot", id: "localhost" }, user: { id: random(16), name: "jason@waldrip.net", displayName: "Jason Waldrip" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }], authenticatorSelection: { residentKey: "required", userVerification: "required" },
        },
      });
    });
  }

  test("the list draws every group and row in the server's words, and a confirmer's bar carries Checks after Connected agents", async () => {
    const state = fake();
    await withBrowser(state, async (session) => {
      const page = session.page;
      // Arrive as a person does, from another page by the bar's Checks link: the Checks sheet loads with the screen.
      await open(page, "/studio", "studio");
      expect(await page.locator('link[rel="stylesheet"][href^="/l-g-"]').count()).toBe(0);
      await page.click('#topbar a[href="/account/checks"]');
      await page.waitForSelector('main[data-screen="checks"][data-ready="true"]', { timeout: 20_000 });
      expect(await page.locator('link[rel="stylesheet"][href^="/l-g-"]').count()).toBe(1);
      // Rules only the Checks sheet carries are in force: the gap under a group's heading and a row name's 44 px target.
      expect(await page.evaluate(() => {
        const heading = document.querySelector("main .checks-group > h2");
        const name = document.querySelector("main .checks-name");
        return [heading === null ? null : getComputedStyle(heading).marginBottom, name === null ? null : getComputedStyle(name).minHeight];
      })).toEqual(["12px", "44px"]);
      expect(await page.locator('#topbar nav[aria-label="Account"] a').allTextContents()).toEqual(["Passkey", "Providers", "Prices", "Tools", "Connected agents", "Checks", "Set up", "Spending limits"]);
      expect(await page.getAttribute('#topbar a[href="/account/checks"]', "aria-current")).toBe("page");
      expect(await page.textContent("main h1")).toBe(state.list.title);
      expect(await page.textContent("main .studio-head .lead")).toBe(state.list.lead);
      expect(await page.textContent('main button[data-action="add-example-files"]')).toBe(state.list.add.label);
      expect(await page.textContent("#checks-add-hint")).toBe(state.list.add.hint);
      expect(await page.locator('main input[type="file"][webkitdirectory][multiple][hidden]').count()).toBe(1);
      // The Checks budget, in the server's lines, with the amount it holds in the form.
      expect(await readBudget(page)).toEqual({ ceiling: state.list.budget.ceilingLine, spent: state.list.budget.spentLine, amount: "10.00", status: "" });
      const shown = await page.locator("main .checks-group").evaluateAll((groups) => groups.map((group) => ({
        name: group.querySelector("h2")?.textContent,
        rows: Array.from(group.querySelectorAll(".checks-row")).map((row) => ({
          name: row.querySelector(".checks-name")?.textContent,
          href: row.querySelector(".checks-name a")?.getAttribute("href") ?? null,
          sentence: row.querySelector(".checks-sentence")?.textContent,
          status: row.querySelector(".stamp")?.getAttribute("data-status"),
          word: row.querySelector(".stamp")?.textContent,
          line: row.querySelector(".stage-line")?.textContent,
        })),
      })));
      expect(shown).toEqual(state.list.groups.map((group) => ({
        name: group.name,
        rows: group.rows.map((row) => ({ name: row.name, href: row.href, sentence: row.sentence, status: row.status, word: row.word, line: row.line })),
      })));
      const words = shown.flatMap((group) => group.rows.map((row) => row.word));
      expect(new Set(words)).toEqual(new Set(["Waiting for you", "Failed", "Not started", "In progress", "Accepted", "Sent back", "Not needed", "Decides now"]));
      expect(await measureAndShoot(page, "list")).toEqual([]);
      expect(session.nonLoopbackRequests()).toEqual([]);
    });
  }, BROWSER_TIMEOUT_MS);

  test("the Checks budget is set with the passkey in micro-USD, an amount the page cannot read is refused, and the page is read again", async () => {
    const state = fake(checksView(undefined, BUDGET_UNSET));
    await withBrowser(state, async (session) => {
      const page = session.page;
      await open(page, "/account/checks", "checks");
      await addPasskey(page);
      // No budget yet: the server's line says so, there is no spent line and the amount is empty.
      expect(await readBudget(page)).toEqual({ ceiling: BUDGET_UNSET.ceilingLine, spent: null, amount: "", status: "" });
      expect(await measureAndShoot(page, "list-budget-unset")).toEqual([]);
      // Seven decimals is not an amount the page can send: it says so, marks the field and sends nothing.
      await page.fill("#checks-budget-amount", "12.1234567");
      await page.click('[data-action="set-checks-budget"]');
      expect((await readBudget(page)).status).toBe(CHECKS_BUDGET_AMOUNT);
      expect(await page.getAttribute("#checks-budget-amount", "aria-invalid")).toBe("true");
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("checks-budget-amount");
      expect(state.seen).toEqual([]);
      // Dollars with six decimals at most go as integer micro-USD, prepared, signed and recorded; the page is read again.
      const reads = state.reads.list;
      state.list = checksView();
      await page.fill("#checks-budget-amount", "12.05");
      await page.click('[data-action="set-checks-budget"]');
      await page.waitForFunction((line) => document.querySelector("#checks-budget-status")?.textContent === line, CHECKS_BUDGET_SET, { timeout: 20_000 });
      expect(state.seen.map((seen) => [seen.method, seen.path])).toEqual([["POST", "/api/studio/checks/budget/options"], ["POST", "/api/studio/checks/budget"]]);
      expect(state.seen[0]?.body).toEqual({ checksBudgetMicros: 12_050_000 });
      for (const seen of state.seen) expect(seen.csrf).not.toBeNull();
      const record = state.seen[1]?.body as { challengeId: string; response: { type: string; response: { signature: string } } };
      expect(record.challengeId).toBe("challenge_budget");
      expect(record.response.type).toBe("public-key");
      expect(record.response.response.signature.length).toBeGreaterThan(0);
      expect(state.reads.list).toBe(reads + 1);
      expect(await readBudget(page)).toEqual({ ceiling: BUDGET_SET.ceilingLine, spent: BUDGET_SET.spentLine, amount: "10.00", status: CHECKS_BUDGET_SET });
      // The file send's status is left alone, and focus is back on the budget's button.
      expect(await page.textContent("#checks-status")).toBe("");
      expect(await page.evaluate(() => document.activeElement?.getAttribute("data-action"))).toBe("set-checks-budget");
      expect(await measureAndShoot(page, "list-budget-set")).toEqual([]);
      expect(session.nonLoopbackRequests()).toEqual([]);
    });
  }, BROWSER_TIMEOUT_MS);

  test("Add example files hashes the folder and sends only the named, missing files, at most three at a time, naming a refused one", async () => {
    // Seven files: five named and missing (one refused as not named), one named and stored, and one no check names.
    const bytes = Array.from({ length: 7 }, (_, index) => Buffer.from(`example file ${index} `.repeat(200 + index)));
    const digest = (buffer: Buffer) => createHash("sha256").update(buffer).digest("hex");
    // The view names each file as the records do, `sha256:<hex>`; the file route addresses it by the hex alone.
    const files: StudioChecksFileRef[] = [
      ...bytes.slice(0, 5).map((buffer, index) => ({ sha256: `sha256:${digest(buffer)}`, mediaType: index % 2 === 0 ? "image/png" : "audio/wav", bytes: buffer.length, present: false })),
      { sha256: `sha256:${digest(bytes[5] ?? Buffer.alloc(0))}`, mediaType: "image/png", bytes: bytes[5]?.length ?? 0, present: true },
    ];
    const hexOf = (file: StudioChecksFileRef | undefined) => file?.sha256.slice("sha256:".length) ?? "";
    const state = fake(checksView(files));
    state.notNamed.add(hexOf(files[4]));
    await withBrowser(state, async (session) => {
      const page = session.page;
      await open(page, "/account/checks", "checks");
      const before = state.reads.list;
      // The folder as a person picks it: a directory of files, each read by the page with its path under the folder.
      const folder = path.join(await mkdtemp(path.join(tmpdir(), "checks-examples-")), "examples");
      await mkdir(folder);
      await Promise.all(bytes.map((buffer, index) => writeFile(path.join(folder, `file-${index}.bin`), buffer)));
      await page.setInputFiles("#checks-files", folder);
      // Every send has answered and the page was read again: focus is back on the action.
      await page.waitForFunction(() => document.activeElement?.getAttribute("data-action") === "add-example-files" && document.querySelector("main")?.dataset.ready === "true", undefined, { timeout: 30_000 });
      const puts = state.seen.filter((seen) => seen.method === "PUT");
      // Only the named and missing files were sent, each under its digest, with the media type the view names and the CSRF token.
      expect(puts.map((put) => put.path.split("/").pop()).sort()).toEqual(files.slice(0, 5).map(hexOf).sort());
      for (const put of puts) {
        const sha = put.path.split("/").pop();
        expect(put.body).toBe(sha);
        expect(put.contentType).toBe(files.find((file) => hexOf(file) === sha)?.mediaType ?? "");
        expect(put.csrf).not.toBeNull();
      }
      expect(state.mostInFlight).toBeLessThanOrEqual(3);
      expect(state.mostInFlight).toBeGreaterThan(1);
      expect(state.reads.list).toBe(before + 1);
      expect(await page.textContent("#checks-status")).toBe("Sent 4 of 5 named files. 1 named file was stored already. 1 other file was not named and was not sent.");
      expect(await page.locator(".checks-refused li").allTextContents()).toEqual(["examples/file-4.bin: No check names this file, so it was not stored."]);
      expect(await measureAndShoot(page, "list-sent")).toEqual([]);
    });
  }, BROWSER_TIMEOUT_MS);

  /** Reads the set page's call region as a person reads it. */
  async function readCall(page: Page) {
    return page.evaluate(() => {
      const call = document.querySelector(".check-call");
      const button = (action: string) => {
        const element = call?.querySelector<HTMLButtonElement>(`[data-action="check-${action}"]`);
        return element === null || element === undefined ? null : { label: element.textContent, disabled: element.disabled, primary: element.hasAttribute("data-primary") };
      };
      return {
        question: call?.querySelector(".call-question")?.textContent ?? null,
        run: button("run"),
        judge: button("judge"),
        accept: button("accept"),
        sendBack: button("send-back"),
        cost: call?.querySelector("#check-cost")?.textContent ?? null,
        // Why Accept cannot be pressed: the visible line its aria-describedby names, never a tooltip.
        acceptWhy: (() => {
          const ids = call?.querySelector('[data-action="check-accept"]')?.getAttribute("aria-describedby")?.split(" ") ?? [];
          const shown = ids.map((id) => document.getElementById(id)).filter((element): element is HTMLElement => element !== null && element.checkVisibility());
          return shown.length === 0 ? null : shown.map((element) => element.textContent).join(" ");
        })(),
        passkey: call?.querySelector('a[data-action="add-passkey"]')?.getAttribute("href") ?? null,
        status: call?.querySelector('[role="status"]')?.textContent ?? null,
        alert: Array.from(call?.querySelectorAll<HTMLElement>('[role="alert"]') ?? []).filter((element) => !element.hidden).map((element) => element.textContent),
      };
    });
  }

  test("the set page draws its head, boards, Details and the call in every state, in the server's words", async () => {
    const states: readonly CheckSetState[] = ["pre-run", "run-met", "run-unmet", "files-missing", "no-passkey", "accepted", "sent-back", "in-progress", "budget-unset", "budget-spent", "partly-armed", "unpromotable", "unpromotable-accepted"];
    const state = fake(checksView(), checkSetView("pre-run"));
    await withBrowser(state, async (session) => {
      const page = session.page;
      const misses: string[] = [];
      for (const name of states) {
        state.set = checkSetView(name);
        await open(page, SET_PATH, "check-set");
        const view = state.set;
        expect(await page.textContent("main .stage-phase")).toBe(`Checks · ${view.group}`);
        expect(await page.textContent("main h1")).toBe(view.name);
        expect(await page.textContent("main .stage-purpose")).toBe(view.checksLine);
        expect(await page.textContent("main .page-head .stamp")).toBe(view.word);
        expect(await page.getAttribute("main .page-head", "data-status")).toBe(view.status);
        expect(await page.textContent("main .page-head .stage-line")).toBe(view.line);
        // Each tile's lines in the page's order: why, made, decided, result, expected.
        const tiles = await page.locator("main .check-example").evaluateAll((items) => items.map((item) => ({
          id: item.getAttribute("data-example"),
          title: item.querySelector(".board-title")?.textContent,
          lines: Array.from(item.querySelectorAll(".board-text")).map((line) => line.textContent),
          img: item.querySelector("img")?.getAttribute("src") ?? null,
          missing: item.querySelector(".check-missing")?.textContent ?? null,
        })));
        expect(tiles).toEqual([...view.good, ...view.bad].map((example) => ({
          id: example.id,
          title: example.label,
          lines: [example.whyLine, example.madeLine, example.decidedLine, example.result?.line ?? null, example.result?.expectedLine ?? null].filter((line) => line !== null),
          img: example.media[0]?.url ?? null,
          missing: example.media[0]?.present === true ? null : "Not stored yet.",
        })));
        expect(await page.locator("main .check-absent li").allTextContents()).toEqual(view.absent.map((item) => `${item.label}${item.line}`));
        // Which checks decide on this set and which still need a person, in the head after the status line, or nothing; and a
        // set that cannot be armed as it stands says so in the call, beside Accept, with the checks it drops as a list.
        expect(await readArming(page)).toEqual(expectedArming(view));
        const closed = view.word === "Accepted" || view.word === "Sent back";
        const call = await readCall(page);
        if (closed) {
          expect(call.question).toBe(view.callLine);
          expect(call.accept).toBeNull();
        } else {
          const acceptsNow = view.actions.accept.enabled && !view.actions.accept.needsPasskey;
          expect(call.question).toBe(view.question);
          expect(call.judge).toEqual({ label: view.actions.judge?.label ?? "", disabled: view.actions.judge?.enabled !== true, primary: !acceptsNow && view.actions.judge?.enabled === true });
          expect(call.cost).toBe(view.actions.judge?.costLine ?? null);
          // The run is the primary action only when it is the one thing that can be pressed.
          expect(call.run).toEqual({ label: view.actions.run.label, disabled: !view.actions.run.enabled, primary: name === "budget-unset" || name === "budget-spent" });
          // Accept is the primary action once it can be pressed, and when nothing on the page can be pressed yet.
          expect(call.accept).toEqual({ label: view.actions.accept.label, disabled: !acceptsNow, primary: acceptsNow || name === "files-missing" });
          // Accept's visible reasons: why it is held, and that accepting would not arm the set.
          const acceptWhy = [view.actions.accept.disabledLine, view.promotion.line].filter((line) => line !== null);
          expect(call.acceptWhy).toBe(acceptWhy.length === 0 ? null : acceptWhy.join(" "));
          // Every reason an action is held is printed once, as visible text under the question.
          const held = [
            view.actions.accept.enabled ? null : view.actions.accept.disabledLine,
            view.actions.judge === null || view.actions.judge.enabled ? null : view.actions.judge.disabledLine,
            view.actions.run.enabled ? null : view.actions.run.disabledLine,
          ].filter((line) => line !== null);
          expect(await page.locator("main .check-call .call-then").allTextContents()).toEqual([...new Set(held)]);
          expect(call.passkey).toBe(name === "no-passkey" ? `/account/passkey?next=${encodeURIComponent(SET_PATH)}` : null);
          // What is left of the Checks budget sits beside the read's quote, and the read names both.
          expect(await page.locator("main .check-call #check-budget").allTextContents()).toEqual(view.actions.judge?.budgetLine == null ? [] : [view.actions.judge.budgetLine]);
          expect(await page.locator("main .check-call #check-spend-from").count()).toBe(0);
          const judgeNames = (await page.getAttribute('[data-action="check-judge"]', "aria-describedby"))?.split(" ") ?? [];
          expect(judgeNames.includes("check-budget")).toBe(view.actions.judge?.budgetLine != null);
        }
        await page.locator("main details.check-details summary").click();
        expect(await page.locator("main .check-details .rule").evaluateAll((rows) => rows.map((row) => [row.querySelector("strong")?.textContent, row.querySelector("div")?.textContent])))
          .toEqual([["Manifest digest", view.details.manifestDigest], ["Run", view.details.runLine], ["Commands", view.details.commands.join("")], ["Records", view.details.records.join("")]]);
        misses.push(...await measureAndShoot(page, `set-${name}`));
      }
      expect(misses).toEqual([]);
      expect(session.nonLoopbackRequests()).toEqual([]);
    });
  }, BROWSER_TIMEOUT_MS);

  test("Send back with an empty note says so and sends nothing; a note goes through the passkey, and the page is read again", async () => {
    const state = fake(checksView(), checkSetView("run-unmet"));
    await withBrowser(state, async (session) => {
      const page = session.page;
      await open(page, SET_PATH, "check-set");
      await addPasskey(page);
      await page.click('[data-action="check-send-back"]');
      await page.waitForSelector("#check-note");
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("check-note");
      expect(await page.textContent('label[for="check-note"]')).toBe(state.set.actions.sendBack.noteLabel);
      expect(await page.textContent("#check-note-hint")).toBe(state.set.actions.sendBack.noteHint);
      expect(await measureAndShoot(page, "set-composer-empty")).toEqual([]);

      await page.fill("#check-note", "   ");
      await page.click('.check-call button[data-action="check-send-back"]');
      await page.waitForSelector('.check-call [role="alert"]:not([hidden])');
      expect((await readCall(page)).alert).toEqual([NOTE_REQUIRED]);
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("check-note");
      expect(state.seen).toEqual([]);
      expect(await measureAndShoot(page, "set-composer-refused")).toEqual([]);

      await page.fill("#check-note", "SH067 has no words in it: it is not a fair bad example.");
      expect(await measureAndShoot(page, "set-composer-filled")).toEqual([]);
      const reads = state.reads.set;
      state.set = checkSetView("sent-back");
      await page.click('.check-call button[data-action="check-send-back"]');
      await page.waitForFunction(() => document.querySelector("main .page-head .stamp")?.textContent === "Sent back", undefined, { timeout: 20_000 });
      expect(state.seen.map((seen) => [seen.method, seen.path])).toEqual([["POST", `${SET_API}/calls/prepare`], ["POST", `${SET_API}/calls/record`]]);
      expect(state.seen[0]?.body).toEqual({ viewDigest: checkSetView("run-unmet").viewDigest, call: "send_back", note: "SH067 has no words in it: it is not a fair bad example." });
      // The record's body is the page's own JSON, recorded above as it was sent; the test reads the three fields it checks.
      const record = state.seen[1]?.body as { challengeId: string; response: { type: string; response: { signature: string } } };
      expect(record.challengeId).toBe("challenge_1");
      expect(record.response.type).toBe("public-key");
      expect(record.response.response.signature.length).toBeGreaterThan(0);
      expect(state.reads.set).toBe(reads + 1);
      expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("Back to Checks");
    });
  }, BROWSER_TIMEOUT_MS);

  test("Accept and the runs: a met run accepts with the passkey; a judged read's budget refusal prints its line; a changed view is read again", async () => {
    const state = fake(checksView(), checkSetView("pre-run"));
    await withBrowser(state, async (session) => {
      const page = session.page;
      await open(page, SET_PATH, "check-set");
      await addPasskey(page);

      // The judged read, spent from the Checks budget, refused as the budget is spent: the server's own line is printed, and
      // nothing else moves.
      state.refuse.set(`${SET_API}/runs`, { status: 409, body: { error: "checks_budget_spent", line: BUDGET_SPENT_LINE } });
      await page.click('[data-action="check-judge"]');
      await page.waitForSelector('.check-call [role="alert"]:not([hidden])');
      expect((await readCall(page)).alert).toEqual([BUDGET_SPENT_LINE]);
      expect(state.seen.at(-1)).toEqual({ method: "POST", path: `${SET_API}/runs`, contentType: "application/json", csrf: expect.any(String), body: { viewDigest: checkSetView("pre-run").viewDigest, judge: true } });
      expect(await page.evaluate(() => document.activeElement?.getAttribute("data-action"))).toBe("check-judge");
      expect(await measureAndShoot(page, "set-judge-refused")).toEqual([]);

      // The measured run posts the view's digest, and the page is read again where the run left it.
      state.set = checkSetView("run-met");
      await page.click('[data-action="check-run"]');
      await page.waitForFunction(() => document.querySelector('[data-action="check-accept"]:not(:disabled)') !== null, undefined, { timeout: 20_000 });
      expect(state.seen.at(-1)?.body).toEqual({ viewDigest: checkSetView("pre-run").viewDigest });
      expect(await page.evaluate(() => document.activeElement?.getAttribute("data-action"))).toBe("check-accept");

      // The view moved on while the page was open: the call is refused, and the page is read again under the sentence.
      state.refuse.set(`${SET_API}/calls/prepare`, { status: 409, body: { error: "view_changed" } });
      const reads = state.reads.set;
      await page.click('[data-action="check-accept"]');
      await page.waitForFunction(() => document.querySelector("#check-status")?.textContent === "These examples changed after this page was read. Here they are as they are now.", undefined, { timeout: 20_000 });
      expect(state.reads.set).toBe(reads + 1);

      // The page now shows the set as it is (run met); accepting it is recorded, and the page is read again as accepted.
      const settled = state.seen.length;
      state.set = checkSetView("accepted");
      await page.click('[data-action="check-accept"]');
      await page.waitForFunction(() => document.querySelector("main .page-head .stamp")?.textContent === "Accepted", undefined, { timeout: 20_000 });
      expect(state.seen.slice(settled).map((seen) => [seen.path, typeof seen.body === "object" && seen.body !== null && "call" in seen.body ? seen.body.call : null]))
        .toEqual([[`${SET_API}/calls/prepare`, "accept"], [`${SET_API}/calls/record`, null]]);
      expect(state.seen.slice(settled)[0]?.body).toEqual({ viewDigest: checkSetView("run-met").viewDigest, call: "accept", note: null });
      expect(session.nonLoopbackRequests()).toEqual([]);
    });
  }, BROWSER_TIMEOUT_MS);

  test("a set in progress is read again by the page itself until its run has finished", async () => {
    const state = fake(checksView(), checkSetView("in-progress"));
    await withBrowser(state, async (session) => {
      const page = session.page;
      await open(page, SET_PATH, "check-set");
      expect(await page.textContent("main .page-head .stamp")).toBe("In progress");
      const reads = state.reads.set;
      // The run finishes in the studio with no one touching the page.
      state.set = checkSetView("run-met");
      await page.waitForFunction(() => document.querySelector("main .page-head .stamp")?.textContent === "Waiting for you", undefined, { timeout: 30_000 });
      expect(state.reads.set).toBeGreaterThan(reads);
      expect(state.seen).toEqual([]);
    });
  }, BROWSER_TIMEOUT_MS);

  test("while a run is posted and not yet answered, the page shows it in progress and stops reading once it answers", async () => {
    const state = fake(checksView(), checkSetView("pre-run"));
    const held = Promise.withResolvers<void>();
    state.runHeld = held.promise;
    await withBrowser(state, async (session) => {
      const page = session.page;
      await open(page, SET_PATH, "check-set");
      // The studio marks the run in progress as soon as it starts; the run's own answer waits until it has finished.
      state.set = checkSetView("in-progress");
      await page.click('[data-action="check-run"]');
      await page.waitForFunction(() => document.querySelector("main .page-head .stamp")?.textContent === "In progress", undefined, { timeout: 30_000 });
      expect(await page.textContent("main .page-head .stage-line")).toBe(checkSetView("in-progress").line);
      expect(await page.getAttribute("main .page-head", "data-status")).toBe("running");
      expect(await page.locator('.check-call [data-action="check-run"]').isDisabled()).toBe(true);
      // The run finishes and answers: the page is read again once and shows where it stands, then reads no more.
      state.set = checkSetView("run-met");
      held.resolve();
      await page.waitForFunction(() => document.querySelector('[data-action="check-accept"]:not(:disabled)') !== null, undefined, { timeout: 30_000 });
      const settled = state.reads.set;
      // A real quiet spell, longer than the poll's first waits (2 and 3 seconds), in which a poll left running would read.
      await page.waitForTimeout(5_000);
      expect(state.reads.set).toBe(settled);
      expect(state.seen.map((seen) => seen.path)).toEqual([`${SET_API}/runs`]);
    });
  }, BROWSER_TIMEOUT_MS);

  test("the screens print none of the server's sentences of their own", async () => {
    const sources = await Promise.all(["../web/screens/checks.ts", "../web/screens/check-set.ts"].map((file) => readFile(path.join(here, file), "utf8")));
    const serverWords = [
      "Every check the studio runs", "Pick the folder of example files", "Waiting for you:", "Are these the right examples", "What it checks:",
      "Decided by", "The check passed it.", "As expected.", "Not as expected.", "Every example must come out as expected", "Add the example files first.",
      "Run the check on these examples", "at listed prices", "Accept these examples", "What should change?", "Say which example is wrong and why.",
      "Checks has no budget set", "The Checks budget is spent", "spent, $", "cannot be armed as it stands", "A person is the check here for",
    ];
    expect(serverWords.filter((words) => sources.some((source) => source.includes(words)))).toEqual([]);
  });
});

/*
 * The same screens on the real local stack: the confirmer signs in with the emailed code and adds a passkey, picks the
 * folder of example files for the committed still set (still-decode-dimensions, image), runs it through the local
 * inspection worker, and accepts it with the virtual passkey. The routes, the store and the worker are the studio's own.
 */
describe("Checks on the local stack", () => {
  const CONTROLS = path.join(here, "../../../manifests/studio-controls/media");
  const STILL_SET = "still-decode-dimensions.image.json";
  let stack: StudioLocalStack;
  let session: BrowserSession;

  beforeAll(async () => {
    const candidatesDir = await mkdtemp(path.join(tmpdir(), "checks-candidates-"));
    await writeFile(path.join(candidatesDir, STILL_SET), await readFile(path.join(CONTROLS, STILL_SET)));
    stack = await startStudioLocalStack({
      bundleDir: await testBundleDirectory(),
      accounts: [EMAIL],
      checks: { candidatesDir, confirmers: { schemaVersion: 1, confirmers: [EMAIL] } },
    });
    session = await openBrowserSession();
  }, BROWSER_TIMEOUT_MS);

  afterAll(async () => {
    try {
      await session?.close();
    } finally {
      await stack?.close();
    }
  }, BROWSER_TIMEOUT_MS);

  /** The newest sign-in code mailed to the confirmer since `after`. The server sends mail as detached work in this process. */
  async function codeSince(after: number): Promise<string> {
    for (let attempt = 0; attempt < 5000; attempt++) {
      const message = stack.resend.messages().slice(after).filter((entry) => entry.to === EMAIL).at(-1);
      const code = message === undefined ? undefined : /\b(\d{8})\b/.exec(message.text)?.[1];
      if (code !== undefined) return code;
      const { promise, resolve } = Promise.withResolvers<void>();
      setImmediate(resolve);
      await promise;
    }
    throw new Error("no sign-in code reached the confirmer");
  }

  test("the confirmer adds the example files, runs the measured set and accepts it with the passkey", async () => {
    const page = session.page;
    const before = stack.resend.messages().length;
    await page.goto(`${stack.origin}/signin`, { waitUntil: "load" });
    await page.waitForSelector('main[data-screen="signin"][data-ready="true"]');
    await page.fill("#email", EMAIL);
    await page.click('form[data-action="send-code"] button[type="submit"]');
    await page.waitForSelector('form[data-action="sign-in"]:not([hidden])');
    await page.fill("#code", await codeSince(before));
    await page.click('form[data-action="sign-in"] button[type="submit"]');
    await page.waitForSelector('main[data-screen="passkey"][data-ready="true"]');
    const verified = page.waitForResponse((response) => new URL(response.url()).pathname === "/account/passkeys/verify", { timeout: 20_000 });
    await page.getByRole("button", { name: "Add a passkey" }).click();
    expect((await verified).status()).toBe(200);

    await page.goto(`${stack.origin}/account/checks`, { waitUntil: "load" });
    await page.waitForSelector('main[data-screen="checks"][data-ready="true"]', { timeout: 20_000 });
    expect(await page.locator('#topbar nav[aria-label="Account"] a').allTextContents()).toContain("Checks");
    const read = async <T>(target: string): Promise<T> => page.evaluate(async (target) => (await fetch(target, { headers: { accept: "application/json" } })).json(), target) as Promise<T>;
    const listed = await read<StudioChecksView>("/api/studio/checks");
    const missing = listed.files.filter((file) => !file.present);
    expect(missing.length).toBeGreaterThan(0);

    // The Checks budget, set on the page with the passkey: the studio holds it and the page reads it back in the server's lines.
    expect((await readBudget(page)).ceiling).toBe(listed.budget.ceilingLine);
    await page.fill("#checks-budget-amount", "5.25");
    await page.click('[data-action="set-checks-budget"]');
    await page.waitForFunction((line) => document.querySelector("#checks-budget-status")?.textContent === line, CHECKS_BUDGET_SET, { timeout: 20_000 });
    const budgeted = await read<StudioChecksView>("/api/studio/checks");
    expect(budgeted.budget.set).toBe(true);
    expect(budgeted.budget.limitMicros).toBe(5_250_000);
    console.log(`stack budget ${budgeted.budget.ceilingLine} ${budgeted.budget.spentLine ?? ""}`);
    expect(await readBudget(page)).toEqual({ ceiling: budgeted.budget.ceilingLine, spent: budgeted.budget.spentLine, amount: "5.25", status: CHECKS_BUDGET_SET });

    // The folder holds every named file under a name of its own, and one file no check names.
    const folder = path.join(await mkdtemp(path.join(tmpdir(), "checks-folder-")), "examples");
    await mkdir(folder);
    await Promise.all(listed.files.map(async (file, index) => {
      const hex = file.sha256.replace(/^sha256:/, "");
      await writeFile(path.join(folder, `example-${index}.bin`), await readFile(path.join(CONTROLS, "files", hex)));
    }));
    await writeFile(path.join(folder, "notes.txt"), "Not an example.");
    await page.setInputFiles("#checks-files", folder);
    await page.waitForFunction(() => document.activeElement?.getAttribute("data-action") === "add-example-files" && document.querySelector("main")?.dataset.ready === "true", undefined, { timeout: 60_000 });
    const stored = listed.files.length - missing.length;
    expect(await page.textContent("#checks-status")).toBe(`Sent ${missing.length} of ${missing.length} named ${missing.length === 1 ? "file" : "files"}.${stored > 0 ? ` ${stored} named ${stored === 1 ? "file was" : "files were"} stored already.` : ""} 1 other file was not named and was not sent.`);
    expect((await read<StudioChecksView>("/api/studio/checks")).files.every((file) => file.present)).toBe(true);

    // The set's own page: the measured run goes through the local inspection worker, and the page asks until it is done.
    const row = (await read<StudioChecksView>("/api/studio/checks")).groups.flatMap((group) => group.rows).find((item) => item.instrument === "still-decode-dimensions");
    expect(row?.href).toBe("/account/checks/still-decode-dimensions/image");
    await page.click(`a[href="${row?.href ?? ""}"]`);
    await page.waitForSelector('main[data-screen="check-set"][data-ready="true"]', { timeout: 20_000 });
    // Every read of the set the page makes from here on, in order, by the word it carried: the page's own reload and polls.
    const reads: Promise<string | null>[] = [];
    page.on("response", (response) => {
      if (response.request().method() !== "GET" || new URL(response.url()).pathname !== "/api/studio/checks/still-decode-dimensions/image") return;
      reads.push(response.json().then((body: { word?: string }) => body.word ?? "", () => null));
    });
    await page.click('[data-action="check-run"]');
    await page.waitForFunction(() => document.querySelector('[data-action="check-accept"]:not(:disabled)') !== null, undefined, { timeout: 300_000 });
    // The page can draw the finished run before this side has decoded the body of the read that carried it, so the reads made so far
    // are settled, in the order the page made them, before their order is judged. A read whose body could not be decoded is left out.
    const words = (await Promise.all(reads)).filter((word): word is string => word !== null);
    console.log(`set reads after Run: ${words.join(" -> ")}`);
    // While the run was in progress the page said so, and it read the set again by itself until the run had finished.
    if (words[0] === "In progress") expect(words.slice(1).some((word) => word !== "In progress")).toBe(true);
    const ran = await read<StudioCheckSetView>("/api/studio/checks/still-decode-dimensions/image");
    expect([...ran.good, ...ran.bad].every((example) => example.result?.asExpected === true)).toBe(true);
    expect(await page.textContent("main .page-head .stamp")).toBe(ran.word);

    await page.click('[data-action="check-accept"]');
    await page.waitForFunction(() => document.querySelector("main .page-head .stamp")?.textContent === "Accepted", undefined, { timeout: 60_000 });
    const accepted = await read<StudioCheckSetView>("/api/studio/checks/still-decode-dimensions/image");
    expect(accepted.word).toBe("Accepted");
    expect(await page.locator("main .check-call .call-question").allTextContents()).toEqual(accepted.callLine === null ? [] : [accepted.callLine]);
    // The server's coverage and promotion for the accepted set are drawn as it sends them.
    console.log(`stack set coverage ${JSON.stringify(accepted.coverage)} promotion ${JSON.stringify(accepted.promotion)}`);
    expect(await readArming(page)).toEqual(expectedArming(accepted));
    await page.screenshot({ path: path.join(SHOTS, "stack-accepted-1440.png"), fullPage: true });
    expect(session.nonLoopbackRequests()).toEqual([]);
  }, BROWSER_TIMEOUT_MS);
});
