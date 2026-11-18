import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../server/local-stack.ts";
import { testBundleDirectory } from "./bundle.ts";

/**
 * Ordinary creation on the real local stack: the owner signs in with the captured code, fills New production as a person
 * does, and the production opens on its brief. Nothing is stubbed and nothing is seeded; the example seed is not used.
 * The one interference is a lost answer: the server places the production and the page never hears it, so the person
 * sends the same request again, with the same token, and the server places it once.
 */

const PERSON = "creator@example.com";
const TIMEOUT_MS = 600_000;
const CREATE = 'form[data-action="create"] button[type="submit"]';
const TITLE = "Spring window, six seconds";
const ASK = "A six-second spot for the spring window display.";
const CLIENT = "Tidewater Lamps";
const CAMPAIGN = "Spring window";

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
    await page.waitForSelector('main[data-ready="true"]');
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
});

/** One field of a JSON answer, read without trusting its shape: undefined when the answer is not an object holding it. */
function fieldOf(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && key in value ? Reflect.get(value, key) : undefined;
}

/** The records in one list of a JSON answer, each a plain object; a missing or misshapen list reads as empty. */
function listOf(value: unknown, key: string): Record<string, unknown>[] {
  const list = fieldOf(value, key);
  return Array.isArray(list) ? list.filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null) : [];
}
