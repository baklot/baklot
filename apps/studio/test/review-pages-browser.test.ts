import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page } from "playwright";
import type { StudioHistoryView, StudioNotesCallsView } from "../../../packages/pipeline/src/hosted/studio/review-pages.ts";
import type { StudioMemberFrameView, StudioScopedHomeView } from "../../../packages/pipeline/src/hosted/studio/scope.ts";
import type { StudioProductionFrameView, StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { seedLocalStarterProduction } from "../proof/local-starter.ts";
import { measureStudioPage, STUDIO_VIEWPORTS, type MeasureOptions } from "../proof/measure.ts";
import { isLoopbackHost } from "../server/config.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../server/local-stack.ts";
import { testBundleDirectory } from "./bundle.ts";

/**
 * The review lane's pages on the real local stack (L-F section 12): the owner signs in with its code, invites an approver
 * and a delegate through the invite page, and each signs in with the code the captured mail carries. Notes and calls are
 * made through the stage pages. Nothing is stubbed and no standing is set by hand. Set STUDIO_SCREENS_DIR to keep a
 * screenshot of every measured page.
 */

const BROWSER_TIMEOUT_MS = 900_000;
const OWNER = "owner@example.com";
const APPROVER = "approver@example.com";
const DELEGATE = "delegate@example.com";
const BRIEF_NOTE = "Clarify the brief before accepting it.";
const CONSTRAINTS_NOTE = "Clarify this constraint.";
const SCREENS = process.env["STUDIO_SCREENS_DIR"] ?? null;

interface Person {
  readonly email: string;
  readonly page: Page;
  readonly outside: string[];
  readonly errors: string[];
}

let stack: StudioLocalStack;
let session: BrowserSession;
let owner: Person;
let productionId = "";
let title = "";
/** The approver signs in once (a second code request in the same run is held back by the sign-in limits). */
let approver: Person;

const root = (): string => `${stack.origin}/studio/${encodeURIComponent(productionId)}`;
const apiRoot = (): string => `/api/studio/productions/${encodeURIComponent(productionId)}`;

beforeAll(async () => {
  stack = await startStudioLocalStack({ bundleDir: await testBundleDirectory(), accounts: [OWNER] });
  session = await openBrowserSession();
  owner = await personIn(browserOf(session), OWNER);
  await signIn(owner);
  // The review stages read the starter episode's records, so the production is the starter, seeded into this stack's store.
  const ownerSession = await read<{ readonly accountId: string }>(owner.page, "/auth/session");
  productionId = await seedLocalStarterProduction(stack, ownerSession.body.accountId, "Battery storage card");
  title = (await read<StudioProductionFrameView>(owner.page, apiRoot())).body.title;
}, BROWSER_TIMEOUT_MS);

afterAll(async () => {
  try {
    await session?.close();
  } finally {
    await stack?.close();
  }
});

function browserOf(opened: BrowserSession): Browser {
  const browser = opened.context.browser();
  if (browser === null) throw new Error("the headless browser is unavailable");
  return browser;
}

/** A person in a fresh context of the one headless browser, with the page's errors and every request off loopback. */
async function personIn(browser: Browser, email: string): Promise<Person> {
  const context = await browser.newContext();
  const outside: string[] = [];
  const errors: string[] = [];
  context.on("request", (request) => {
    const url = URL.parse(request.url());
    if (url !== null && ["http:", "https:", "ws:", "wss:"].includes(url.protocol) && !isLoopbackHost(url.hostname)) outside.push(url.origin);
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  return { email, page, outside, errors };
}

/**
 * The newest captured message to an address that passes `match`. The server sends mail as detached work in this process,
 * so the wait yields to the event loop until that work has run, as members.test.ts waits for its codes.
 */
async function mailTo(email: string, match: (subject: string) => boolean, after: number): Promise<{ readonly subject: string; readonly text: string }> {
  for (let attempt = 0; attempt < 5000; attempt++) {
    const message = stack.resend.messages().slice(after).filter((entry) => entry.to === email && match(entry.subject)).at(-1);
    if (message !== undefined) return message;
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
  throw new Error(`no matching mail reached ${email}`);
}

/** Signs in through the sign-in page with the code from the captured mail, as a person does. */
async function signIn(person: Person): Promise<void> {
  const page = person.page;
  const before = stack.resend.messages().length;
  await page.goto(`${stack.origin}/signin`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="signin"][data-ready="true"]');
  await page.fill("#email", person.email);
  await page.click('form[data-action="send-code"] button[type="submit"]');
  await page.waitForSelector('form[data-action="sign-in"]:not([hidden])');
  const message = await mailTo(person.email, (subject) => subject === "Your Baklot Studio sign-in code", before);
  const code = /\b(\d{8})\b/.exec(message.text)?.[1];
  if (code === undefined) throw new Error("the sign-in message has no code");
  await page.fill("#code", code);
  await page.click('form[data-action="sign-in"] button[type="submit"]');
  await page.waitForURL(/\/account\/passkey(?:\?.*)?$/);
}

/** A read of the studio's API from the page, with the person's time zone as the client sends it. */
async function read<T>(page: Page, target: string): Promise<{ readonly status: number; readonly body: T }> {
  return page.evaluate(async (path) => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const response = await fetch(`${path}?tz=${encodeURIComponent(zone)}`, { headers: { accept: "application/json" } });
    return { status: response.status, body: await response.json() };
  }, target) as Promise<{ readonly status: number; readonly body: T }>;
}

async function visit(page: Page, url: string, screen: string): Promise<void> {
  await page.goto(url, { waitUntil: "load" });
  await page.waitForSelector(`main[data-screen="${screen}"][data-ready="true"]`);
}

/** One item of Notes & calls, as drawn or as it must be drawn: its kind and stage, and each line it shows. */
type DrawnItem = Readonly<Record<string, string | null>>;

async function drawnNotesCalls(page: Page): Promise<readonly DrawnItem[]> {
  return page.$$eval("main ol.note-list > li", (items) => items.map((item): DrawnItem => item.classList.contains("call-item")
    ? { kind: "call", stage: item.getAttribute("data-stage"), when: item.querySelector(".note-meta")?.textContent ?? null, text: item.querySelector("p:not(.note-meta)")?.textContent ?? null }
    : {
      kind: "note", stage: item.getAttribute("data-stage"),
      meta: item.querySelector(".note-head .note-meta")?.textContent ?? null,
      anchor: item.querySelector(".note-anchor")?.textContent ?? null,
      href: item.querySelector(".note-anchor a")?.getAttribute("href") ?? null,
      body: item.querySelector(".note-body")?.textContent ?? null,
    }));
}

function expectedNotesCalls(view: StudioNotesCallsView): readonly DrawnItem[] {
  return view.items.map((item): DrawnItem => item.kind === "call"
    ? { kind: "call", stage: item.stage.id, when: item.when, text: item.text }
    : {
      kind: "note", stage: item.stage.id, meta: `${item.note.author}, ${item.note.when}`, anchor: `${item.stage.label}: ${item.note.anchorWords}`,
      href: `/studio/${encodeURIComponent(view.productionId)}/${encodeURIComponent(item.stage.id)}`, body: item.note.body,
    });
}

/** One stage of History as drawn: its link's words and address, and each version's lines. */
interface HistoryPart {
  readonly label: string | null;
  readonly href: string | null;
  readonly versions: readonly (readonly (string | null)[])[];
}

async function drawnHistory(page: Page): Promise<readonly HistoryPart[]> {
  return page.$$eval("main .history-part", (parts) => parts.map((part) => ({
    label: part.querySelector("h2 a")?.textContent ?? null,
    href: part.querySelector("h2 a")?.getAttribute("href") ?? null,
    versions: Array.from(part.querySelectorAll(".version-list > li")).map((li) => Array.from(li.querySelectorAll("p")).map((p) => p.textContent)),
  })));
}

function expectedHistory(view: StudioHistoryView): readonly HistoryPart[] {
  return view.groups.map((group) => ({
    label: group.stage.label,
    href: `/studio/${encodeURIComponent(view.productionId)}/${encodeURIComponent(group.stage.id)}`,
    versions: group.versions.map((version) => [`Version ${version.version}, ${version.date}`, version.summary]),
  }));
}

/** The top bar's account links, its Sign out, and any spend it draws. */
async function topBar(page: Page): Promise<{ readonly account: readonly (string | null)[]; readonly signOut: number; readonly spend: number }> {
  return page.evaluate(() => ({
    account: Array.from(document.querySelectorAll('#topbar nav[aria-label="Account"] a')).map((link) => link.textContent),
    signOut: document.querySelectorAll('#topbar [data-action="sign-out"]').length,
    spend: document.querySelectorAll("#topbar .spend").length,
  }));
}

/** Sends the invite page's form and waits for its status line. */
async function sendInvitation(page: Page): Promise<string> {
  await page.evaluate(() => {
    const status = document.querySelector("#invite-status");
    if (status !== null) status.textContent = "";
  });
  await page.click('form[data-action="invite"] button[type="submit"]');
  await page.waitForFunction(() => (document.querySelector("#invite-status")?.textContent ?? "") !== "");
  return (await page.textContent("#invite-status")) ?? "";
}

async function measured(person: Person, url: string, screen: string, name: string, options: MeasureOptions): Promise<readonly string[]> {
  const misses: string[] = [];
  for (const viewport of STUDIO_VIEWPORTS) {
    await person.page.setViewportSize(viewport);
    await visit(person.page, url, screen);
    const result = await measureStudioPage(person.page, options);
    for (const failure of result.failures) misses.push(`${name} ${viewport.width}x${viewport.height}: ${failure}`);
    if (SCREENS !== null) {
      await mkdir(SCREENS, { recursive: true });
      await person.page.evaluate(() => window.scrollTo(0, 0));
      await person.page.screenshot({ path: path.join(SCREENS, `${name}-${viewport.width}x${viewport.height}.png`) });
    }
  }
  return misses;
}

describe("the review lane's pages on the local stack", () => {
  test("the owner's Notes & calls lists notes and calls newest first, in the server's words", async () => {
    const page = owner.page;
    const empty = await read<StudioNotesCallsView>(page, `${apiRoot()}/notes-calls`);
    expect({ status: empty.status, items: empty.body.items.length }).toEqual({ status: 200, items: 0 });
    await visit(page, `${root()}/notes`, "notes-calls");
    expect(await page.textContent("main .page-list")).toBe("No notes or calls yet.");
    expect(await page.textContent("main .page-head h1")).toBe("Notes & calls");
    expect(await page.textContent("main .page-head .stage-purpose")).toBe("Every note and every call, newest first.");

    // A note pinned and withdrawn on Brief, which is then accepted; a note pinned on Constraints, which is sent back.
    await visit(page, `${root()}/brief`, "brief");
    await page.click('button[data-action="send-back"]');
    await page.fill("[data-note-field]", BRIEF_NOTE);
    await page.click('button[data-action="note-pin"]');
    await page.waitForSelector('[data-note-state="open"]');
    await page.click('button[data-action="note-withdraw"]');
    await page.waitForSelector('[data-note-state="withdrawn"]');
    await page.click('button[data-action="accept"]');
    await page.waitForFunction(() => document.querySelector(".stage-call")?.textContent?.includes("You accepted this on") === true);
    await visit(page, `${root()}/constraints`, "constraints");
    await page.click('button[data-action="send-back"]');
    await page.fill("[data-note-field]", CONSTRAINTS_NOTE);
    await page.click('button[data-action="note-pin"]');
    await page.waitForSelector('[data-note-state="open"]');
    await page.click('button[data-action="send-back"]');
    await page.waitForSelector('[data-note-state="sent"]');

    const view = (await read<StudioNotesCallsView>(page, `${apiRoot()}/notes-calls`)).body;
    expect(view.items.map((item) => item.at)).toEqual(view.items.map((item) => item.at).toSorted().toReversed());
    expect(view.items.map((item) => `${item.kind} ${item.stage.id}`)).toEqual(["call constraints", "note constraints", "call brief", "note brief"]);
    await visit(page, `${root()}/notes`, "notes-calls");
    expect(await drawnNotesCalls(page)).toEqual(expectedNotesCalls(view));
    const calls = view.items.filter((item) => item.kind === "call");
    expect(calls.map((item) => item.text)).toEqual([`Constraints: sent back, ${calls[0]?.when}`, `Brief: accepted, ${calls[1]?.when}`]);
    const stamps = await page.$$eval("main li.note .note-head .stamp", (items) => items.map((item) => item.textContent));
    expect(stamps).toEqual(["Sent", "Withdrawn"]);
    expect(await page.$$eval("main li.note .note-body", (items) => items.map((item) => item.textContent))).toEqual([CONSTRAINTS_NOTE, BRIEF_NOTE]);
    expect(await page.getAttribute('#rail .aux a[href$="/notes"]', "aria-current")).toBe("page");
    expect({ errors: owner.errors, outside: owner.outside }).toEqual({ errors: [], outside: [] });
  }, BROWSER_TIMEOUT_MS);

  test("the owner's History lists each stage's versions as the server dates them", async () => {
    const page = owner.page;
    const view = await read<StudioHistoryView>(page, `${apiRoot()}/history`);
    expect(view.status).toBe(200);
    expect(view.body.groups.some((group) => group.stage.id === "brief" && group.versions.length > 0)).toBe(true);
    await visit(page, `${root()}/history`, "history");
    expect(await page.textContent("main .page-head .stage-purpose")).toBe("Each version that was made, with its date.");
    expect(await drawnHistory(page)).toEqual(expectedHistory(view.body));
    expect({ errors: owner.errors, outside: owner.outside }).toEqual({ errors: [], outside: [] });
  }, BROWSER_TIMEOUT_MS);

  test("the owner's invite page sends, refuses with the specified words, and ?role= preselects", async () => {
    const page = owner.page;
    await visit(page, `${root()}/invite?role=approver`, "invite");
    expect(await page.isChecked("#invite-role-approver")).toBe(true);
    // One Tab stop for the three choices; the arrow keys move the choice, and the stop moves with it.
    await page.focus("#invite-role-approver");
    await page.keyboard.press("ArrowDown");
    expect(await page.evaluate(() => ({
      checked: document.querySelector<HTMLInputElement>('input[name="role"]:checked')?.value,
      focused: document.activeElement?.id,
      stops: Array.from(document.querySelectorAll<HTMLInputElement>('input[name="role"]')).filter((input) => input.tabIndex === 0).map((input) => input.value),
    }))).toEqual({ checked: "screener", focused: "invite-role-screener", stops: ["screener"] });
    await page.keyboard.press("ArrowUp");
    expect(await page.isChecked("#invite-role-approver")).toBe(true);

    const before = stack.resend.messages().length;
    await page.fill("#invite-email", APPROVER);
    expect(await sendInvitation(page)).toBe(`Invitation sent to ${APPROVER}. They can sign in now.`);
    const invitation = await mailTo(APPROVER, (subject) => subject.includes("invited you"), before);
    expect(invitation.subject).toBe(`${OWNER} invited you to review ${title}`);
    expect(await page.inputValue("#invite-email")).toBe("");

    await page.fill("#invite-email", APPROVER);
    expect(await sendInvitation(page)).toBe(`${APPROVER} is already on this production.`);

    await visit(page, `${root()}/invite`, "invite");
    expect(await page.$$eval('input[name="role"]:checked', (inputs) => inputs.length)).toBe(0);
    await page.fill("#invite-email", DELEGATE);
    expect(await sendInvitation(page)).toBe("Choose what they do.");
    await page.click('label[for="invite-role-delegate"]');
    expect(await sendInvitation(page)).toBe(`Invitation sent to ${DELEGATE}. They can sign in now.`);
    await page.click('a.button.quiet:text-is("Cancel")');
    await page.waitForURL(/\/studio\/[^/]+\/[a-z-]+$/);
    expect(new URL(page.url()).pathname.startsWith(`/studio/${encodeURIComponent(productionId)}/`)).toBe(true);
    expect({ errors: owner.errors, outside: owner.outside }).toEqual({ errors: [], outside: [] });
  }, BROWSER_TIMEOUT_MS);

  test("the call region draws the server's invite where it sends one, and no other", async () => {
    const page = owner.page;
    for (const stageId of ["brief", "constraints", "storyboard", "screening"]) {
      const view = (await read<StudioStageView>(page, `${apiRoot()}/stages/${stageId}`)).body;
      await visit(page, `${root()}/${stageId}`, stageId);
      const invite = view.call.kind === "decide" || view.call.kind === "waiting" ? view.call.invite : null;
      const drawn = await page.$$eval('.stage-call a.button[data-action="invite"]', (links) => links.map((link) => [link.textContent, link.getAttribute("href")]));
      expect({ stageId, drawn }).toEqual({ stageId, drawn: invite === null ? [] : [[invite.text, invite.path]] });
    }
    expect({ errors: owner.errors, outside: owner.outside }).toEqual({ errors: [], outside: [] });
  }, BROWSER_TIMEOUT_MS);

  test("an approver's pages carry no owner's control and no spend, and History is refused", async () => {
    approver = await personIn(browserOf(session), APPROVER);
    await signIn(approver);
    const page = approver.page;
    expect((await read<{ readonly standing: string }>(page, "/auth/session")).body.standing).toBe("member");

    await visit(page, `${stack.origin}/studio`, "studio");
    const home = (await read<StudioScopedHomeView>(page, "/api/studio/home")).body;
    expect({ canCreate: home.canCreate, items: home.items.map((item) => [item.productionId, "spend" in item]) }).toEqual({ canCreate: false, items: [[productionId, false]] });
    expect(await topBar(page)).toEqual({ account: ["Passkey"], signOut: 1, spend: 0 });
    expect(await page.evaluate(() => ({
      create: document.querySelectorAll('main a[href="/studio/new"]').length,
      rows: document.querySelectorAll("main .project-row").length,
      spend: document.querySelectorAll("main .spend, main .row-limits").length,
    }))).toEqual({ create: 0, rows: 1, spend: 0 });

    const frame = (await read<StudioMemberFrameView>(page, apiRoot())).body;
    expect({ kind: frame.viewer.kind, spend: "spend" in frame }).toEqual({ kind: "member", spend: false });
    await page.click("main .project-row");
    await page.waitForSelector(`main[data-screen="${frame.waiting}"][data-ready="true"]`);
    expect(await topBar(page)).toEqual({ account: ["Passkey"], signOut: 1, spend: 0 });
    expect(await page.$$eval("#rail .aux a", (links) => links.map((link) => link.textContent))).toEqual(["Notes & calls"]);
    await page.click('button[data-action="details"]');
    expect(await page.$$eval('#details-panel [role="tab"]', (tabs) => tabs.map((tab) => tab.textContent))).toEqual(["Evidence", "Versions", "Depends on"]);
    for (const tab of ["Evidence", "Versions", "Depends on"]) {
      await page.click(`#details-panel [role="tab"]:text-is("${tab}")`);
      expect(await page.getAttribute(`#details-panel [role="tab"]:text-is("${tab}")`, "aria-selected")).toBe("true");
      expect(await page.$eval("#details-body", (body) => body.childElementCount)).toBeGreaterThan(0);
    }
    expect(await page.$$eval(".spend-line", (lines) => lines.length)).toBe(0);

    const history = await read<{ readonly error: string }>(page, `${apiRoot()}/history`);
    expect({ status: history.status, body: history.body }).toEqual({ status: 404, body: { error: "not_found" } });
    await visit(page, `${root()}/history`, "not-found");
    expect(await page.textContent("main h1")).toBe("This page does not exist");

    await visit(page, `${root()}/invite`, "invite");
    expect(await page.textContent("main .page-list")).toBe("This is for the production's owner.");
    expect(await page.$$eval('form[data-action="invite"]', (forms) => forms.length)).toBe(0);

    // The owner's notes and calls are on Brief and Constraints, which an approver does not see.
    const notes = (await read<StudioNotesCallsView>(page, `${apiRoot()}/notes-calls`)).body;
    const visible = new Set(frame.phases.flatMap((phase) => phase.stages.map((stage) => stage.id)));
    expect(notes.items.filter((item) => !visible.has(item.stage.id))).toEqual([]);
    await visit(page, `${root()}/notes`, "notes-calls");
    expect(await drawnNotesCalls(page)).toEqual(expectedNotesCalls(notes));
    expect({ errors: approver.errors, outside: approver.outside }).toEqual({ errors: [], outside: [] });
  }, BROWSER_TIMEOUT_MS);

  test("a delegate is offered History, and it draws", async () => {
    const delegate = await personIn(browserOf(session), DELEGATE);
    await signIn(delegate);
    const page = delegate.page;
    expect((await read<{ readonly standing: string }>(page, "/auth/session")).body.standing).toBe("member");
    await visit(page, `${root()}/brief`, "brief");
    expect(await page.$$eval("#rail .aux a", (links) => links.map((link) => link.textContent))).toEqual(["Library", "Notes & calls", "History", "Team", "Production settings", "Intent", "Produce", "Deliver"]);
    // History sits in the rail's Workspace disclosure, which a person opens first.
    await page.click('#rail details[aria-label="Workspace"] > summary');
    await page.click('#rail .aux a[href$="/history"]');
    await page.waitForSelector('main[data-screen="history"][data-ready="true"]');
    const view = (await read<StudioHistoryView>(page, `${apiRoot()}/history`)).body;
    expect(view.groups.length).toBeGreaterThan(0);
    expect(await drawnHistory(page)).toEqual(expectedHistory(view));
    expect(await topBar(page)).toEqual({ account: ["Passkey"], signOut: 1, spend: 0 });
    expect({ errors: delegate.errors, outside: delegate.outside }).toEqual({ errors: [], outside: [] });
    await delegate.page.context().close();
  }, BROWSER_TIMEOUT_MS);

  test("the three pages, an approver's home and an approver's stage hold the measurements at five viewports", async () => {
    const misses = [
      ...await measured(owner, `${root()}/notes`, "notes-calls", "owner-notes-calls", { keyboard: true }),
      ...await measured(owner, `${root()}/history`, "history", "owner-history", { keyboard: true }),
      ...await measured(owner, `${root()}/invite?role=approver`, "invite", "owner-invite", { primary: true, keyboard: true }),
    ];
    const frame = (await read<StudioMemberFrameView>(approver.page, apiRoot())).body;
    misses.push(
      ...await measured(approver, `${stack.origin}/studio`, "studio", "approver-home", { keyboard: true }),
      ...await measured(approver, `${root()}/${frame.waiting}`, frame.waiting, "approver-stage", { keyboard: true }),
      ...await measured(approver, `${root()}/invite`, "invite", "approver-invite", { keyboard: true }),
    );
    expect(misses).toEqual([]);
    expect({ owner: owner.errors, approver: approver.errors, outside: [...owner.outside, ...approver.outside] }).toEqual({ owner: [], approver: [], outside: [] });
    await approver.page.context().close();
  }, BROWSER_TIMEOUT_MS);
});
