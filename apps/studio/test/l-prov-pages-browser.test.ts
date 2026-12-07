import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page } from "playwright";
import { legacyAccountBudgetPath } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import type { StudioActivityView } from "../../../packages/pipeline/src/hosted/studio/activity.ts";
import { writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import type { StudioLimitsView } from "../../../packages/pipeline/src/hosted/studio/limits-view.ts";
import type { StudioModelPageView, StudioProviderPageView, StudioProvidersView } from "../../../packages/pipeline/src/hosted/studio/provider-pages.ts";
import type { StudioSpendPage } from "../../../packages/pipeline/src/hosted/studio/spend.ts";
import type { StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { STUDIO_STARTER } from "../../../packages/pipeline/src/hosted/studio/starter.ts";
import { createAtlasWireFake } from "../../../packages/providers/test/wire-fakes/atlas.ts";
import { createElevenLabsWireFake } from "../../../packages/providers/test/wire-fakes/elevenlabs.ts";
import { createFalWireFake } from "../../../packages/providers/test/wire-fakes/fal.ts";
import { createKieWireFake } from "../../../packages/providers/test/wire-fakes/kie.ts";
import { createOxenPackWireFake, OXEN_FAKE_KEY } from "../../../packages/providers/test/wire-fakes/oxen.ts";
import { STUDIO_FAKE_HOSTS } from "../../../packages/providers/test/wire-fakes/studio-hosts.ts";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { measureStudioPage, STUDIO_VIEWPORTS, type MeasureOptions } from "../proof/measure.ts";
import { isLoopbackHost } from "../server/config.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../server/local-stack.ts";
import { testBundleDirectory } from "./bundle.ts";
import { addGeneratedRevision, addUnknownRuns } from "./ledger-support.ts";

/**
 * The provider lane's screens on the real local stack (L-PROV 8, acceptance B): the owner signs in with the emailed code
 * and adds a passkey, saves, tests and removes nothing by hand, sets every kind of limit, reads which offer of one model
 * the studio uses and why, settles a reserved run with the passkey and reads it in Activity; an invited delegate sees none
 * of it. Every vendor host is a wire fake on loopback. Set STUDIO_SCREENS_DIR to keep a screenshot of every measured page.
 */

const BROWSER_TIMEOUT_MS = 900_000;
const OWNER = "owner@example.com";
const DELEGATE = "delegate@example.com";
const KIE_KEY = "kie-issued-key";
const ATLAS_KEY = "atlas-issued-key";
const FAL_KEY = "fal-issued-key";
const FAL_REFERRAL = "https://example.invalid/fal-affiliate";
const SCREENS = process.env["STUDIO_SCREENS_DIR"] ?? null;
const DOLLARS = "Enter each budget in dollars, with up to six decimal places.";
const PRODUCTION_TITLE = "Harbour at dawn";
const PRODUCTION_ASK = "A two-minute film of a fishing harbour at dawn, with the boats going out.";

interface Person {
  readonly email: string;
  readonly page: Page;
  readonly outside: string[];
  readonly errors: string[];
}

const fakes = {
  kie: createKieWireFake({ apiKey: KIE_KEY }),
  atlasCloud: createAtlasWireFake(),
  elevenLabs: createElevenLabsWireFake(),
  oxen: createOxenPackWireFake({ apiKey: OXEN_FAKE_KEY }),
  fal: createFalWireFake({ apiKey: FAL_KEY }),
};

let stack: StudioLocalStack;
let session: BrowserSession;
let owner: Person;
let accountId = "";
let productionId = "";
const misses: string[] = [];

const root = (): string => `${stack.origin}/studio/${encodeURIComponent(productionId)}`;

beforeAll(async () => {
  const wireFakes = (Object.keys(fakes) as (keyof typeof fakes)[]).flatMap((provider) => STUDIO_FAKE_HOSTS[provider].map((host) => ({ host, fetch: fakes[provider].fetch })));
  stack = await startStudioLocalStack({ bundleDir: await testBundleDirectory(), accounts: [OWNER], wireFakes, providerAffiliates: { fal: { link: FAL_REFERRAL, program: "fixture", enrolledOn: "2026-11-18" } } });
  session = await openBrowserSession();
  // The owner's page is the session's own: it holds the virtual authenticator the passkey steps sign with.
  const errors: string[] = [];
  session.page.on("pageerror", (error) => errors.push(error.message));
  owner = { email: OWNER, page: session.page, outside: [], errors };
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

/** The newest captured message to an address. The server sends mail as detached work in this process. */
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
  return page.evaluate(async (target) => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const url = new URL(target, location.origin);
    url.searchParams.set("tz", zone);
    const response = await fetch(url, { headers: { accept: "application/json" } });
    return { status: response.status, body: await response.json() };
  }, target) as Promise<{ readonly status: number; readonly body: T }>;
}

async function view<T>(page: Page, target: string): Promise<T> {
  const answer = await read<T>(page, target);
  if (answer.status !== 200) throw new Error(`${target} answered ${answer.status}`);
  return answer.body;
}

async function visit(page: Page, url: string, screen: string): Promise<void> {
  await page.goto(url, { waitUntil: "load" });
  await page.waitForSelector(`main[data-screen="${screen}"][data-ready="true"]`);
}

/** Measures a page at the five viewports (13 section 7) and keeps every miss, with a screenshot of each when asked. */
async function measured(person: Person, url: string, screen: string, name: string, options: MeasureOptions): Promise<void> {
  for (const viewport of STUDIO_VIEWPORTS) {
    await person.page.setViewportSize(viewport);
    await visit(person.page, url, screen);
    const result = await measureStudioPage(person.page, options);
    for (const failure of result.failures) {
      misses.push(`${name} ${viewport.width}x${viewport.height}: ${failure}`);
      console.error(`measurement miss: ${name} ${viewport.width}x${viewport.height}: ${failure}`);
    }
    if (SCREENS !== null) {
      await mkdir(SCREENS, { recursive: true });
      await person.page.evaluate(() => window.scrollTo(0, 0));
      await person.page.screenshot({ path: path.join(SCREENS, `${name}-${viewport.width}x${viewport.height}.png`), fullPage: true });
    }
  }
  await person.page.setViewportSize(STUDIO_VIEWPORTS[0]!);
}

/** Saves a key on its provider's page with the passkey, and waits for the page the server read again after it. */
async function saveKey(page: Page, provider: string, key: string): Promise<StudioProviderPageView> {
  await visit(page, `${stack.origin}/account/providers/${provider}`, "provider");
  const form = `form[data-action="save-key"][data-provider="${provider}"]`;
  const answered = page.waitForResponse((response) => new URL(response.url()).pathname === "/account/keys/save", { timeout: 20_000 });
  await page.fill(`${form} input[name="key"]`, key);
  await page.click(`${form} button[type="submit"]`);
  expect((await answered).status()).toBe(200);
  const after = await view<StudioProviderPageView>(page, `/api/studio/account/providers/${provider}`);
  await page.waitForFunction(({ id, notice }) => document.querySelector(`#key-${id}-status`)?.textContent === notice, { id: provider, notice: after.key.savedNotice }, { timeout: 20_000 });
  return after;
}

/** Saves the limits form and waits for its status line to say what the save answered. */
async function saveLimits(page: Page, expected: string): Promise<void> {
  await page.click('form[data-action="save-limits"] button[type="submit"]');
  await page.waitForFunction((line) => document.querySelector("#limits-status")?.textContent === line, expected, { timeout: 20_000 });
}

/** Opens the fold of a stage's phase, as a person does, when the stage's field is folded away. */
async function openStage(page: Page, stageId: string): Promise<void> {
  if (!(await page.isVisible(`#limits-stage-${stageId}`))) await page.click(`details.limits-phase:has(#limits-stage-${stageId}) > summary`);
}

describe("the provider lane's screens on the local stack", () => {
  test("the owner signs in, adds a passkey, and Keys opens Providers with the server's categories", async () => {
    await signIn(owner);
    const page = owner.page;
    await page.waitForSelector('main[data-screen="passkey"][data-ready="true"]');
    const verified = page.waitForResponse((response) => new URL(response.url()).pathname === "/account/passkeys/verify", { timeout: 20_000 });
    await page.getByRole("button", { name: "Add a passkey" }).click();
    expect((await verified).status()).toBe(200);
    await page.waitForSelector('#passkey-status:has-text("Passkey added.")');
    accountId = (await view<{ readonly accountId: string }>(page, "/auth/session")).accountId;

    await page.goto(`${stack.origin}/account/keys`, { waitUntil: "load" });
    await page.waitForURL(`${stack.origin}/account/providers`);
    await page.waitForSelector('main[data-screen="providers"][data-ready="true"]');
    expect(await page.locator('#topbar nav[aria-label="Account"] a').allTextContents()).toEqual(["Passkey", "Providers", "Prices", "Tools", "Connected agents", "Set up", "Spending limits"]);
    expect(await page.getAttribute('#topbar nav[aria-label="Account"] a[href="/account/providers"]', "aria-current")).toBe("page");
    const providers = await view<StudioProvidersView>(page, "/api/studio/account/providers?category=video");
    expect(await page.locator(".spend-pane .rule").evaluateAll((rows) => rows.map((row) => [row.querySelector("strong")?.textContent, row.querySelector(".num")?.textContent])))
      .toEqual([["Spent this month", providers.spend.amounts.month], ["Reserved now", providers.spend.amounts.reserved], ["Spent in total", providers.spend.amounts.spent]]);
    expect(await page.locator('nav.rail-links[aria-label="Categories"] a').allTextContents()).toEqual(providers.categories.map((category) => category.label));
    expect(providers.categories).toHaveLength(6);
    expect(await page.locator('nav.rail-links[aria-label="Categories"] a[aria-current="page"]').getAttribute("data-category")).toBe("video");
  }, BROWSER_TIMEOUT_MS);

  test("KIE and Atlas Cloud save and test their keys; Oxen.ai saves without a test; TwelveLabs takes no key", async () => {
    const page = owner.page;
    await visit(page, `${stack.origin}/account/providers/kie`, "provider");
    const before = await view<StudioProviderPageView>(page, "/api/studio/account/providers/kie");
    expect(before.key.stamp).toBe("Not saved");
    expect(await page.textContent('.key-row[data-provider="kie"] .stamp')).toBe("Not saved");
    expect(before.signUp).not.toBeNull();
    expect(await page.textContent("p.sign-up")).toBe(`${before.signUp?.question}${before.signUp?.text}`);
    expect(await page.getAttribute('p.sign-up a[data-action="sign-up"]', "href")).toBe(before.signUp?.href ?? "");
    expect(await page.locator(".disclosure").count()).toBe(0);

    const kie = await saveKey(page, "kie", KIE_KEY);
    expect(kie.key.stamp).toBe("Working");
    expect(await page.textContent('.key-row[data-provider="kie"] .stamp[data-status="passed"]')).toBe("Working");
    expect(await page.getAttribute('button[data-action="test-key"][data-provider="kie"]', "class")).toBe("lit");
    const tested = page.waitForResponse((response) => new URL(response.url()).pathname === "/account/keys/test", { timeout: 20_000 });
    await page.click('button[data-action="test-key"][data-provider="kie"]');
    expect((await tested).status()).toBe(200);
    const retested = await view<StudioProviderPageView>(page, "/api/studio/account/providers/kie");
    await page.waitForFunction((line) => document.querySelector("p.key-line")?.textContent === line, retested.key.line, { timeout: 20_000 });
    await page.click('button[data-action="test-key"][data-provider="kie"]');
    await page.waitForFunction(() => document.querySelector("#key-kie-status")?.textContent === "Wait a minute before testing this key again.", undefined, { timeout: 20_000 });

    const atlas = await saveKey(page, "atlasCloud", ATLAS_KEY);
    expect(atlas.key.stamp).toBe("Working");
    expect(await page.textContent('.key-row[data-provider="atlasCloud"] .stamp[data-status="passed"]')).toBe("Working");

    const oxen = await saveKey(page, "oxen", OXEN_FAKE_KEY);
    expect(oxen.key.stamp).toBe("Saved");
    expect(oxen.key.testNotice).not.toBeNull();
    expect(await page.textContent('.key-row[data-provider="oxen"] .stamp')).toBe("Saved");
    expect(await page.textContent(".test-notice")).toBe(oxen.key.testNotice ?? "");
    expect(await page.locator('button[data-action="test-key"]').count()).toBe(0);

    await visit(page, `${stack.origin}/account/providers/twelveLabs`, "provider");
    const twelve = await view<StudioProviderPageView>(page, "/api/studio/account/providers/twelveLabs");
    expect(twelve.key.routed).toBe(false);
    expect(await page.textContent("p.key-line")).toBe(twelve.key.line);
    expect(await page.locator('form[data-action="save-key"], a[data-action="sign-up"]').count()).toBe(0);
    expect(owner.errors).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  test("the enrolled referral is disclosed only until the routed provider's key is saved", async () => {
    const page = owner.page;
    await visit(page, `${stack.origin}/account/providers/fal`, "provider");
    const before = await view<StudioProviderPageView>(page, "/api/studio/account/providers/fal");
    if (before.signUp === null || before.signUp.disclosure === null) throw new Error("the enrolled referral has no disclosure");
    expect(before.signUp).toMatchObject({ href: FAL_REFERRAL, referral: true });
    expect(await page.getAttribute(".key-signup a[data-action=\"sign-up\"]", "href")).toBe(FAL_REFERRAL);
    expect(await page.textContent(".key-signup .disclosure")).toBe(before.signUp.disclosure);
    expect(before.signUp.disclosure).toContain("referral fee");
    const saved = await saveKey(page, "fal", FAL_KEY);
    expect(saved.key.stamp).toBe("Saved");
    expect(saved.signUp).toBeNull();
    expect(await page.locator(".key-signup, .disclosure").count()).toBe(0);
    await visit(page, `${stack.origin}/account/providers/twelveLabs`, "provider");
    expect(await page.locator("a[data-action=\"sign-up\"], .disclosure").count()).toBe(0);
  }, BROWSER_TIMEOUT_MS);

  test("Kling on KIE and Atlas Cloud: the displayed offers have no listed-price winner", async () => {
    const page = owner.page;
    const kie = await view<StudioProviderPageView>(page, "/api/studio/account/providers/kie");
    const video = kie.categories.find((category) => category.id === "video")?.models ?? [];
    const shared = video.find((row) => /^kling/i.test(row.name) && row.alsoOfferedBy.some((other) => other.provider === "atlasCloud"));
    if (shared === undefined) throw new Error("no Kling video model on KIE is also offered by Atlas Cloud: the offer comparison has nothing to show");
    await visit(page, `${stack.origin}${shared.path}`, "model");
    const model = await view<StudioModelPageView>(page, `/api/studio/account/providers/kie/models/${encodeURIComponent(shared.model)}`);
    if (model.offeredBy === null) throw new Error(`${shared.name} has fewer than two offers`);
    const drawn = await page.locator("table.offer-table tbody tr").evaluateAll((rows) => rows.map((row) => ({
      provider: row.getAttribute("data-provider"), current: row.getAttribute("aria-current") === "page",
      cells: Array.from(row.querySelectorAll("th, td")).map((cell) => cell.textContent),
    })));
    expect(drawn).toEqual(model.offeredBy.rows.map((row) => ({ provider: row.provider, current: row.current, cells: [row.providerName, row.listed, row.commercial, row.key, row.studio] })));
    // With no request to quote, the catalog cannot rank these offers (Atlas Cloud's price has no stated unit), so the page
    // names no winner. Choosing the least-cost capable offer is the quote and dispatch's proof, not this catalog page's.
    expect(model.offeredBy.rows.map((row) => row.provider).sort()).toEqual(["atlasCloud", "kie", "runway"]);
    expect((await page.locator('table.offer-table td[data-label="The studio"]').allTextContents()).filter((line) => line.startsWith("Uses this one:"))).toEqual([]);
    expect(model.offeredBy.rows.filter((row) => row.current).map((row) => row.provider)).toEqual(["kie"]);
    expect(await page.textContent(`.model-status .stamp[data-status="${model.row.statusStamp}"]`)).toBe(model.row.status);
  }, BROWSER_TIMEOUT_MS);

  test("language models list their providers and, on Atlas Cloud, their request formats, context and longest answer", async () => {
    const page = owner.page;
    await visit(page, `${stack.origin}/account/providers?category=language`, "providers");
    const language = await view<StudioProvidersView>(page, "/api/studio/account/providers?category=language");
    expect(await page.locator("li[data-provider]").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-provider")))).toEqual(language.providers.map((row) => row.id));
    await visit(page, `${stack.origin}/account/providers/atlasCloud?category=language`, "provider");
    const columns = await page.locator(".language-table thead th").allTextContents();
    expect(columns).toEqual(expect.arrayContaining(["Request formats", "Context", "Longest answer"]));
  }, BROWSER_TIMEOUT_MS);

  test("Spending limits saves every kind of limit with the passkey and refuses what it must, in the server's words", async () => {
    const page = owner.page;
    await page.goto(`${stack.origin}/studio/new`, { waitUntil: "load" });
    await page.waitForSelector('main[data-screen="new"][data-ready="true"]');
    // A person names the production, picks where it goes (On its own), picks its form and says what they are asking for.
    // The screen refuses a create without a title or an ask, so the form is filled before Create is pressed.
    await page.fill("#new-title", PRODUCTION_TITLE);
    await page.getByRole("radio", { name: "On its own", exact: true }).check();
    await page.selectOption("#new-form", "film");
    await page.fill("#new-ask", PRODUCTION_ASK);
    await page.click('form[data-action="create"] button[type="submit"]');
    await page.waitForURL(/\/studio\/[^/]+\/brief$/, { timeout: 30_000 });
    productionId = decodeURIComponent(new URL(page.url()).pathname.split("/")[2] ?? "");
    const limitsUrl = `${stack.origin}/account/limits?${new URLSearchParams({ productionId })}`;
    const apiUrl = `/api/studio/account/limits?${new URLSearchParams({ productionId })}`;
    const first = await view<StudioLimitsView>(page, apiUrl);
    const stage = first.fields.stages.flatMap((phase) => phase.stages).find((entry) => entry.id !== "sources");
    const otherCap = first.fields.caps.find((cap) => cap.operationClass !== "change-interpretation");
    if (stage === undefined || otherCap === undefined || !first.fields.caps.some((cap) => cap.operationClass === "change-interpretation")) {
      throw new Error("the limits view lists no stage budget or no two caps to set");
    }
    await visit(page, limitsUrl, "limits");
    // Production, its budget, its stage budgets in phase order, then the caps: no account or shared library budget.
    expect(await page.locator("form.limits-form :is(input, select)").evaluateAll((items) => items.map((item) => item.id))).toEqual([
      "limits-production", "limits-production-budget",
      ...first.fields.stages.flatMap((phase) => phase.stages.map((entry) => `limits-stage-${entry.id}`)),
      ...first.fields.caps.map((cap) => `limits-cap-${cap.operationClass}`),
    ]);
    // A new production's budget is not set: its field is blank, and 0 there changes nothing, so nothing is sent.
    expect(first.fields).toMatchObject({ production: 0, amounts: { production: "" } });
    expect(await page.inputValue("#limits-production-budget")).toBe("");
    await page.fill("#limits-production-budget", "0");
    await saveLimits(page, first.emptyFormLine);
    await page.fill("#limits-production-budget", "2");
    await openStage(page, stage.id);
    await page.fill(`#limits-stage-${stage.id}`, "1");
    await page.fill("#limits-cap-change-interpretation", "0.5");
    await page.fill(`#limits-cap-${otherCap.operationClass}`, "0.25");
    await saveLimits(page, "Limits saved.");
    const saved = await view<StudioLimitsView>(page, apiUrl);
    const rows = await page.locator("table.limits-table tbody tr").evaluateAll((items) => items.map((row) => Array.from(row.querySelectorAll("th, td")).map((cell) => cell.textContent)));
    expect(rows).toEqual(saved.rows.map((row) => [row.label, row.breached ? `${row.limit}Breached` : row.limit, row.spent, row.reserved]));
    expect(saved.fields.production).toBe(2_000_000);
    expect(await stack.deps.db.get(legacyAccountBudgetPath(accountId))).toBeNull();

    // With nothing spent or reserved, 0 unsets the budget through the same passkey act; the field then reads blank.
    await page.fill("#limits-production-budget", "0");
    await saveLimits(page, "Limits saved.");
    const unset = await view<StudioLimitsView>(page, apiUrl);
    expect(unset.fields).toMatchObject({ production: 0, amounts: { production: "" } });
    expect(unset.rows.find((row) => row.label.endsWith(" · production"))?.limit).toBe("Not set");
    expect(await page.inputValue("#limits-production-budget")).toBe("");
    await page.fill("#limits-production-budget", "2");
    await saveLimits(page, "Limits saved.");
    expect((await view<StudioLimitsView>(page, apiUrl)).fields.production).toBe(2_000_000);

    await saveLimits(page, saved.emptyFormLine);
    await page.fill("#limits-cap-change-interpretation", "0");
    await saveLimits(page, "Each cap must be more than $0.");
    await page.fill("#limits-cap-change-interpretation", "");
    await page.fill("#limits-production-budget", "1.0000001");
    await saveLimits(page, DOLLARS);

    // A run reserved and unknown at a listed stage: its budget cannot go below what it already holds.
    if (!saved.fields.stages.some((phase) => phase.stages.some((entry) => entry.id === "sources"))) throw new Error("the limits view does not list the sources stage");
    await addUnknownRuns(stack.deps.db, { accountId, productionId, count: 1, now: Date.now(), stationId: "sources" });
    await visit(page, limitsUrl, "limits");
    await openStage(page, "sources");
    await page.fill("#limits-stage-sources", "0.01");
    await saveLimits(page, "A budget cannot be below what it has already spent and reserved.");

    // Once a run is reserved, 0 would sit below what the production holds: the server refuses it and keeps the budget.
    await visit(page, limitsUrl, "limits");
    await page.fill("#limits-production-budget", "0");
    await saveLimits(page, "A budget cannot be below what it has already spent and reserved.");
    expect((await view<StudioLimitsView>(page, apiUrl)).fields.production).toBe(2_000_000);
  }, BROWSER_TIMEOUT_MS);

  test("Keys & spend shows the reserved run, settles it with the passkey, and Activity records it", async () => {
    const page = owner.page;
    await visit(page, `${root()}/models-spend`, "models-spend");
    expect(await page.locator("#rail .aux a").allTextContents()).toEqual(expect.arrayContaining(["Activity", "Keys & spend"]));
    const spend = await view<StudioSpendPage>(page, `/api/studio/productions/${encodeURIComponent(productionId)}/spend`);
    expect(await page.locator("table.by-stage tbody tr").evaluateAll((rows) => rows.map((row) => Array.from(row.querySelectorAll("th, td")).map((cell) => cell.textContent))))
      .toEqual(spend.byStage.map((row) => [row.label, row.spent, row.reserved]));
    expect(spend.toSettle).toHaveLength(1);
    const run = spend.toSettle[0]!;
    expect(await page.locator(`section.settle tr[data-operation="${run.operationId}"] :is(th, td)`).allTextContents()).toEqual([run.what, run.providerName, run.reserved, run.whyLine]);
    await page.click('button[data-action="settle"]');
    await page.waitForFunction(() => document.querySelector("#spend-status")?.textContent === "Settled 1 run.", undefined, { timeout: 20_000 });
    expect(await page.locator("section.settle").count()).toBe(0);
    const settled = await view<StudioSpendPage>(page, `/api/studio/productions/${encodeURIComponent(productionId)}/spend`);
    expect(await page.locator("table.by-stage tfoot td").allTextContents()).toEqual([settled.amounts.spent, settled.amounts.reserved]);
    expect(await page.locator(".page-list > .rules > .rule > strong").allTextContents()).toEqual(["Spent", "Reserved for work in progress", "Budget", "Left", settled.keysLabel]);

    // Spent in total on Providers is this one production's settled spend; no account budget record was ever made.
    await visit(page, `${stack.origin}/account/providers`, "providers");
    const providers = await view<StudioProvidersView>(page, "/api/studio/account/providers");
    expect(providers.spend.spentMicros).toBe(settled.headline.spentMicros);
    expect(providers.spend.spentMicros).toBeGreaterThan(0);
    expect(await page.locator(".spend-pane .rule .num").allTextContents()).toEqual([providers.spend.amounts.month, providers.spend.amounts.reserved, providers.spend.amounts.spent]);
    expect(await stack.deps.db.get(legacyAccountBudgetPath(accountId))).toBeNull();

    await visit(page, `${root()}/operations`, "operations");
    // The page asks for Activity in its own time zone (web api.ts timeZone); an unzoned read names a different day whenever the local day differs from the UTC day.
    const pageZone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
    const activity = await view<StudioActivityView>(page, `/api/studio/productions/${encodeURIComponent(productionId)}/activity?${new URLSearchParams({ tz: pageZone })}`);
    expect(activity.runs).toHaveLength(1);
    const first = activity.runs[0]!;
    expect(first.cost.endsWith(", settled at the amount reserved")).toBe(true);
    expect(await page.locator("table.activity tbody tr").first().locator(":is(th, td)").allTextContents()).toEqual([first.what, first.who, first.when, first.cost]);
    expect(owner.errors).toEqual([]);
  }, BROWSER_TIMEOUT_MS);

  test("an invited delegate sees no provider, spend or activity page, and no provider link", async () => {
    const page = owner.page;
    await visit(page, `${root()}/invite?role=delegate`, "invite");
    await page.fill("#invite-email", DELEGATE);
    await page.click('form[data-action="invite"] button[type="submit"]');
    await page.waitForFunction((email) => document.querySelector("#invite-status")?.textContent === `Invitation sent to ${email}. They can sign in now.`, DELEGATE, { timeout: 20_000 });

    const delegate = await personIn(browserOf(session), DELEGATE);
    await signIn(delegate);
    const frame = await view<{ readonly waiting: string }>(delegate.page, `/api/studio/productions/${encodeURIComponent(productionId)}`);
    await visit(delegate.page, `${root()}/${encodeURIComponent(frame.waiting)}`, frame.waiting);
    expect(await delegate.page.locator('#rail .aux a[href$="/models-spend"], #rail .aux a[href$="/operations"]').count()).toBe(0);
    expect(await delegate.page.locator('#topbar nav[aria-label="Account"] a').allTextContents()).toEqual(["Passkey"]);
    // A real generation revision on one stage: the owner reads its model on its provider with the provider linked to the
    // provider's page; the delegate reads the same words with no link (07-collaboration-roles: reviewers see no routing).
    // A board is drawn from shots, and a production started from its brief has none: the starter's records are a local
    // fixture, not a real commission's. So the starter's one shot is written as the owner's own revision before the board.
    const shot = STUDIO_STARTER.documents.find((item) => item.artifactId === `shot-contract/${STUDIO_STARTER.shotId}`);
    if (shot === undefined) throw new Error("the starter has no shot contract");
    await writeStudioArtifact(stack.deps.db, { lineage: { from: "human_input" },
      accountId, productionId, artifactId: shot.artifactId, type: shot.type, baseRevision: null, content: shot.content,
      author: { kind: "person", accountId }, origin: "human_edit", summary: "The shot the board is drawn from.",
    });
    const generated = await addGeneratedRevision(stack.deps.db, { accountId, productionId, now: Date.now() });
    const stagePath = `/api/studio/productions/${encodeURIComponent(productionId)}/stages/${encodeURIComponent(generated.stageId)}`;
    const madeBy = `Made by ${generated.modelName} on ${generated.providerName}`;
    const drawnMadeBy = async (person: Person) => {
      await visit(person.page, `${root()}/${encodeURIComponent(generated.stageId)}`, generated.stageId);
      return person.page.locator("p.made-by").evaluate((line) => ({
        text: line.textContent ?? "",
        links: Array.from(line.querySelectorAll("a")).map((link) => [link.textContent, link.getAttribute("href")]),
      }));
    };
    const ownerStage = await view<StudioStageView>(owner.page, stagePath);
    const delegateStage = await view<StudioStageView>(delegate.page, stagePath);
    const makerOf = (stage: StudioStageView) => stage.made.kind === "not_applicable" || stage.made.kind === "nothing" ? null : stage.made.madeBy?.maker ?? null;
    expect(makerOf(ownerStage)).toMatchObject({ kind: "generation", provider: generated.provider, model: generated.model, providerName: generated.providerName, modelName: generated.modelName, link: true });
    expect(makerOf(delegateStage)).toMatchObject({ kind: "generation", providerName: generated.providerName, modelName: generated.modelName, link: false });
    const ownerLine = await drawnMadeBy(owner);
    expect(ownerLine.text.startsWith(madeBy)).toBe(true);
    expect(ownerLine.links).toEqual([[generated.providerName, `/account/providers/${generated.provider}`]]);
    const delegateLine = await drawnMadeBy(delegate);
    expect(delegateLine.text.startsWith(madeBy)).toBe(true);
    expect(delegateLine.links).toEqual([]);
    expect(await delegate.page.locator('a[href^="/account/providers"]').count()).toBe(0);
    for (const workspacePage of ["models-spend", "operations"]) {
      await visit(delegate.page, `${root()}/${workspacePage}`, "not-found");
      expect(await delegate.page.textContent("main h1")).toBe("This page does not exist");
    }
    for (const address of ["/account/providers", "/account/limits"]) {
      await visit(delegate.page, `${stack.origin}${address}`, "message");
      expect(await delegate.page.textContent("main [role='alert']")).toBe("This is for the production's owner.");
    }

    // 13 section 7 on every screen of the lane, the owner's and the delegate's, at the five viewports.
    const keyboard: MeasureOptions = { keyboard: true };
    await measured(owner, `${stack.origin}/account/providers`, "providers", "providers-video", keyboard);
    await measured(owner, `${stack.origin}/account/providers?category=language`, "providers", "providers-language", keyboard);
    for (const provider of ["kie", "atlasCloud", "oxen", "twelveLabs"]) await measured(owner, `${stack.origin}/account/providers/${provider}`, "provider", `provider-${provider}`, keyboard);
    const kie = await view<StudioProviderPageView>(owner.page, "/api/studio/account/providers/kie");
    const shared = kie.categories.flatMap((category) => category.models).find((row) => row.alsoOfferedBy.length > 0);
    if (shared !== undefined) await measured(owner, `${stack.origin}${shared.path}`, "model", "model-offered", keyboard);
    await measured(owner, `${stack.origin}/account/limits?${new URLSearchParams({ productionId })}`, "limits", "limits", { primary: true, keyboard: true });
    await measured(owner, `${root()}/models-spend`, "models-spend", "keys-and-spend", keyboard);
    await measured(owner, `${root()}/operations`, "operations", "activity", keyboard);
    await measured(delegate, `${root()}/models-spend`, "not-found", "delegate-keys-and-spend", keyboard);
    await measured(delegate, `${stack.origin}/account/providers`, "message", "delegate-providers", keyboard);
    expect(misses).toEqual([]);

    expect({ owner: owner.errors, delegate: delegate.errors }).toEqual({ owner: [], delegate: [] });
    expect([...session.nonLoopbackRequests(), ...delegate.outside]).toEqual([]);
    expect(stack.vendor.refused()).toBe(0);
    await delegate.page.context().close();
  }, BROWSER_TIMEOUT_MS);
});
