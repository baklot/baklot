import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Page, Response as PlaywrightResponse } from "playwright";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { AUDIO_TITLE } from "../proof/fixtures/l-ij-audio.ts";
import { name as deliveryLane } from "../proof/lanes/l-deliv-audio.ts";
import { createPodcast, name as audioLane } from "../proof/lanes/l-ij-audio.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../server/local-stack.ts";
import { testBundleDirectory } from "./bundle.ts";

/**
 * Ordinary creation on the real local stack: the owner signs in with the captured code, fills New production as a person
 * does, and the production opens on its brief. Nothing is stubbed and nothing is seeded; the example seed is not used.
 * The one interference is a lost answer: the server places the production and the page never hears it, so the person
 * sends the same request again, with the same token, and the server places it once.
 *
 * The brief is read once it is drawn, not once the page has its address. main's data-ready stays true from one screen to
 * the next, so it says that some screen is drawn and data-screen says which. A read that waited on data-ready alone found
 * the New production form, still on the page while the brief's data was on its way, and took it for the brief: title and
 * ask false, form true, as in CI. Here the brief's data is held while the test stands at that moment and checks that the
 * page is there: data-ready alone still matches, the brief's own selector does not. Only then is the data let through.
 */

const PERSON = "creator@example.com";
const TIMEOUT_MS = 600_000;
const CREATE = 'form[data-action="create"] button[type="submit"]';
const TITLE = "Spring window, six seconds";
const ASK = "A six-second spot for the spring window display.";
const CLIENT = "Tidewater Lamps";
const CAMPAIGN = "Spring window";
/** The brief, drawn. data-ready alone is true on the screen before it too: only the screen's name says which one is on the page. */
const BRIEF_DRAWN = 'main[data-screen="brief"][data-ready="true"]';
/** What the test once waited on instead: true of whichever screen was drawn last, so it matches the page before the brief is drawn. */
const READY_ALONE = 'main[data-ready="true"]';

let stack: StudioLocalStack;
let session: BrowserSession;

beforeAll(async () => {
  stack = await startStudioLocalStack({ accounts: [PERSON], bundleDir: await testBundleDirectory() });
  session = await openBrowserSession();
  const page = session.page;
  await page.goto(`${stack.origin}/signin`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="signin"][data-ready="true"]');
  await page.fill("#email", PERSON);
  await page.click('form[data-action="send-code"] button[type="submit"]');
  await page.waitForSelector('form[data-action="sign-in"]:not([hidden])');
  const message = stack.resend.messages().filter((entry) => entry.to === PERSON).at(-1);
  const code = message === undefined ? undefined : /\b(\d{8})\b/.exec(message.text)?.[1];
  if (code === undefined) throw new Error("the local sign-in message has no code");
  await page.fill("#code", code);
  await page.click('form[data-action="sign-in"] button[type="submit"]');
  await page.waitForURL(/\/account\/passkey(?:\?.*)?$/);
}, TIMEOUT_MS);

afterAll(async () => {
  try {
    await session?.close();
  } finally {
    await stack?.close();
  }
});

describe("New production on the local stack", () => {
  test("a commercial for a new client in a new campaign opens on its brief, placed once though its answer was lost", async () => {
    const page = session.page;
    const held = await holdBriefData(page);
    await page.goto(`${stack.origin}/studio/new`, { waitUntil: "load" });
    await page.waitForSelector('main[data-screen="new"][data-ready="true"]');
    expect(await page.inputValue("#new-title")).toBe("");
    expect((await page.locator("main").innerText()).includes("Start from the example")).toBe(false);

    await page.fill("#new-title", TITLE);
    await page.selectOption("#new-for", ":new-client");
    await page.fill("#new-client-name", CLIENT);
    await page.check('#new-part input[value=":new-project"]');
    await page.selectOption("#new-part-kind", "campaign");
    await page.fill("#new-part-name", CAMPAIGN);
    expect(await page.inputValue("#new-form")).toBe("commercial");
    await page.fill("#new-ask", ASK);

    const tokens: unknown[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === "/api/studio/productions") tokens.push(fieldOf(JSON.parse(request.postData() ?? "{}"), "createToken"));
    });
    let placed = "";
    await page.route("**/api/studio/productions", async (route) => {
      const response = await route.fetch();
      const productionId = fieldOf(await response.json(), "productionId");
      if (typeof productionId === "string") placed = productionId;
      await route.abort("failed");
    }, { times: 1 });
    await page.click(CREATE);
    await page.waitForFunction(() => document.getElementById("new-status")?.textContent === "The production could not be created. Try again.");
    expect(placed).not.toBe("");
    await page.click(CREATE);
    await page.waitForURL((url) => url.pathname === `/studio/${encodeURIComponent(placed)}/brief`, { timeout: 30_000 });
    // The page has the brief's address and has asked for its data, which is held: the window CI read the page in. One
    // evaluation counts both selectors on the same page. The brief's must match nothing yet, and data-ready alone must match
    // the form the person filled, so the test stands in the window and the wait below is one the form cannot satisfy.
    await held.asked();
    const whileHeld = await page.evaluate((selectors) => ({
      brief: document.querySelectorAll(selectors.brief).length,
      readyAlone: document.querySelectorAll(selectors.readyAlone).length,
    }), { brief: BRIEF_DRAWN, readyAlone: READY_ALONE });
    expect(whileHeld).toEqual({ brief: 0, readyAlone: 1 });
    await held.release();
    await page.waitForSelector(BRIEF_DRAWN);
    expect(tokens.length).toBe(2);
    expect(tokens[1]).toBe(tokens[0]);

    const brief = await page.locator("main").innerText();
    expect({ title: brief.includes(TITLE), ask: brief.includes(ASK), form: brief.includes("Commercial") }).toEqual({ title: true, ask: true, form: true });

    const after = await page.evaluate(async () => {
      const read = async (path: string): Promise<unknown> => (await fetch(path, { headers: { accept: "application/json" } })).json();
      return { choices: await read("/api/studio/new"), home: await read(`/api/studio/home?tz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}`) };
    });
    const clientId = listOf(after.choices, "clients").find((entry) => entry["title"] === CLIENT)?.["projectId"];
    expect(typeof clientId).toBe("string");
    expect(listOf(after.choices, "projects").filter((entry) => entry["clientId"] === clientId && entry["kind"] === "campaign" && entry["title"] === CAMPAIGN).length).toBe(1);
    expect(listOf(after.home, "items").filter((item) => item["productionId"] === placed).length).toBe(1);
  }, TIMEOUT_MS);

  test("both audio lanes create their own client and series across a browser and listener restart", async () => {
    const ownerCookie = await session.context.cookies(stack.origin);
    let delivery: BrowserSession | undefined;
    let audio: BrowserSession | undefined;
    try {
      delivery = await openBrowserSession();
      await delivery.context.addCookies(ownerCookie);
      const deliveryId = await createRecordedPodcast(delivery.page, deliveryLane);
      expect(await delivery.page.locator("main").innerText()).toContain(AUDIO_TITLE);
      await delivery.close();
      delivery = undefined;
      await stack.restartListener();

      audio = await openBrowserSession();
      await audio.context.addCookies(ownerCookie);
      const audioId = await createRecordedPodcast(audio.page, audioLane);
      expect(await audio.page.locator("main").innerText()).toContain(AUDIO_TITLE);
      expect(audioId).not.toBe(deliveryId);
      const before = await audioPlacements(audio.page, [
        { title: `Audio proof client (${deliveryLane})`, productionId: deliveryId },
        { title: `Audio proof client (${audioLane})`, productionId: audioId },
      ]);

      const page = audio.page;
      await page.goto(`${stack.origin}/studio/new`, { waitUntil: "load" });
      await page.waitForSelector('main[data-screen="new"][data-ready="true"]');
      let posts = 0;
      const recordPost = (request: { method(): string; url(): string }) => {
        if (request.method() === "POST" && new URL(request.url()).pathname === "/api/studio/productions") posts++;
      };
      page.on("request", recordPost);
      await page.fill("#new-title", "Duplicate audio client");
      await page.selectOption("#new-for", { label: "A new client" });
      await page.fill("#new-client-name", `Audio proof client (${deliveryLane})`);
      await page.fill("#new-ask", "The duplicate client must be refused.");
      await page.click(CREATE);
      await page.waitForFunction(() => document.getElementById("new-status")?.textContent === "A client with this name already exists.");
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("new-client-name");
      expect(posts).toBe(0);
      page.off("request", recordPost);
      expect(await audioPlacements(page, [
        { title: `Audio proof client (${deliveryLane})`, productionId: deliveryId },
        { title: `Audio proof client (${audioLane})`, productionId: audioId },
      ])).toEqual(before);
    } finally {
      await delivery?.close();
      await audio?.close();
    }
  }, TIMEOUT_MS);
});

async function createRecordedPodcast(page: Page, lane: string): Promise<string> {
  const responses: Promise<{ status: number; body: unknown }>[] = [];
  const record = (response: PlaywrightResponse) => {
    if (response.request().method() === "POST" && new URL(response.url()).pathname === "/api/studio/productions") {
      responses.push(response.json().then((body: unknown) => ({ status: response.status(), body })));
    }
  };
  page.on("response", record);
  try {
    const productionId = await createPodcast(page, stack.origin, lane);
    const recorded = await Promise.all(responses);
    expect(recorded.length).toBe(1);
    expect(recorded[0]?.status).toBe(200);
    expect(fieldOf(recorded[0]?.body, "productionId")).toBe(productionId);
    return productionId;
  } finally {
    page.off("response", record);
  }
}

async function audioPlacements(page: Page, expected: readonly { title: string; productionId: string }[]): Promise<unknown[]> {
  const data = await page.evaluate(async () => {
    const read = async (path: string): Promise<unknown> => (await fetch(path, { headers: { accept: "application/json" } })).json();
    return { choices: await read("/api/studio/new"), home: await read(`/api/studio/home?tz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}`) };
  });
  return expected.map(({ title, productionId }) => {
    const client = listOf(data.choices, "clients").find((entry) => entry["title"] === title);
    const clientId = client?.["projectId"];
    expect(typeof clientId).toBe("string");
    const series = listOf(data.choices, "projects").filter((entry) => entry["clientId"] === clientId && entry["kind"] === "series" && entry["title"] === "Audio proof series");
    expect(series.length).toBe(1);
    const seriesId = series[0]?.["projectId"];
    const homeClient = listOf(fieldOf(data.home, "grouping"), "clients").find((entry) => fieldOf(entry["project"], "projectId") === clientId);
    const homeSeries = listOf(homeClient, "groups").find((entry) => fieldOf(entry["project"], "projectId") === seriesId);
    expect(fieldOf(homeSeries, "productionIds")).toEqual([productionId]);
    return { clientId, seriesId, productionIds: fieldOf(homeSeries, "productionIds") };
  });
}

/** One field of a JSON answer, read without trusting its shape: undefined when the answer is not an object holding it. */
function fieldOf(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && key in value ? Reflect.get(value, key) : undefined;
}

/** The records in one list of a JSON answer, each a plain object; a missing or misshapen list reads as empty. */
function listOf(value: unknown, key: string): Record<string, unknown>[] {
  const list = fieldOf(value, key);
  return Array.isArray(list) ? list.filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null) : [];
}

interface HeldBrief {
  /** Settles once the page has asked for the brief's data. */
  asked(): Promise<unknown>;
  /** Lets the brief's data through: the request that waits, and any later one. */
  release(): Promise<void>;
}

/**
 * Holds the brief's data: the page's request for it waits in the page, in front of fetch, until release(). It is not a route.
 * A route added after the lost-answer route's one use has ended can be left without interception: when its list empties
 * Playwright asks the server to drop its patterns, the server takes its interceptor down and only then clears them, and
 * patterns that arrive in between are cleared too. On a loaded machine that left a route hold catching nothing in one run of
 * four. Call this before the page loads.
 */
async function holdBriefData(page: Page): Promise<HeldBrief> {
  await page.addInitScript(() => {
    const gate = Promise.withResolvers<void>();
    const send = window.fetch.bind(window);
    Reflect.set(window, "__releaseBrief", () => gate.resolve());
    Reflect.set(window, "fetch", async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const target = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (/^\/api\/studio\/productions\/[^/]+\/stages\/brief$/.test(target.pathname)) {
        Reflect.set(window, "__briefAsked", true);
        await gate.promise;
      }
      return send(input, init);
    });
  });
  return {
    asked: () => page.waitForFunction(() => Reflect.get(window, "__briefAsked") === true),
    release: () => page.evaluate(() => {
      const release = Reflect.get(window, "__releaseBrief");
      if (typeof release !== "function") throw new Error("the brief's data is not held");
      release();
    }),
  };
}
