import { describe, expect, test } from "bun:test";
import type { Page } from "playwright";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { addVirtualPasskey } from "../proof/review-helpers.ts";
import { startStudioLocalStack, type StudioLocalStack } from "../server/local-stack.ts";
import { FRESH_WINDOW_MS } from "../server/session.ts";
import { testBundleDirectory } from "./bundle.ts";
import { withBrowser } from "./browser-fixture.ts";

const BROWSER_TIMEOUT_MS = 60_000;
const PERSON = "reader@example.com";
const SIGN_IN_AGAIN = "Sign in again to add a passkey.";

/** The sign-in the lane runner opens its shared stack with, through the sign-in page. */
async function signIn(local: StudioLocalStack, page: Page): Promise<void> {
  await page.goto(`${local.origin}/signin`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="signin"][data-ready="true"]');
  await page.fill("#email", PERSON);
  await page.click('form[data-action="send-code"] button[type="submit"]');
  await page.waitForSelector('form[data-action="sign-in"]:not([hidden])');
  const code = /\b(\d{8})\b/.exec(local.resend.messages().filter((entry) => entry.to === PERSON).at(-1)?.text ?? "")?.[1];
  if (code === undefined) throw new Error("the local sign-in message has no code");
  await page.fill("#code", code);
  await page.click('form[data-action="sign-in"] button[type="submit"]');
  await page.waitForURL(/\/account\/passkey(?:\?.*)?$/);
}

/** A stack and a browser signed in as the person, the state a lane finds the shared session in when it starts. The stack closes with the browser, whatever happens. */
async function withSignedInPerson(body: (local: StudioLocalStack, session: BrowserSession) => Promise<void>): Promise<void> {
  const local = await startStudioLocalStack({ accounts: [PERSON], bundleDir: await testBundleDirectory() });
  await withBrowser(() => local.close(), () => openBrowserSession(), async (session) => {
    await signIn(local, session.page);
    await body(local, session);
  });
}

/** The studio's clock stands a fresh window and a second past the sign-in, as the shared session's does at the lane after a long one. */
function lapseFreshWindow(local: StudioLocalStack): void {
  Object.assign(local.deps, { clock: { now: () => Date.now() + FRESH_WINDOW_MS + 1_000 } });
}

async function isFresh(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    const body: unknown = await (await fetch("/auth/session")).json();
    return typeof body === "object" && body !== null && "fresh" in body && body.fresh === true;
  });
}

async function enrolledCredentials(session: BrowserSession): Promise<number> {
  const stored: unknown = await session.cdp.send("WebAuthn.getCredentials", { authenticatorId: session.authenticator.authenticatorId });
  if (typeof stored !== "object" || stored === null || !("credentials" in stored) || !Array.isArray(stored.credentials)) throw new Error("the authenticator listed no credentials");
  return stored.credentials.length;
}

/** What the passkey screen shows: the words it says and how many Add a passkey buttons it offers. */
async function passkeyScreen(page: Page, origin: string): Promise<{ readonly said: string; readonly buttons: number }> {
  await page.goto(`${origin}/account/passkey`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="passkey"][data-ready="true"]');
  return { said: (await page.locator("main").innerText()).replace(/\s+/g, " ").trim(), buttons: await page.getByRole("button", { name: "Add a passkey" }).count() };
}

// The lane runner signs the shared stack's browser in once, and a lane that enrols a passkey late in a long run (l-auth and l-prov
// run after l-agents, which takes minutes) finds the sign-in older than the fresh window. L71: enrollment needs a fresh sign-in.
describe("enrolling a virtual passkey on a page whose sign-in may have outlived the fresh window", () => {
  test("a sign-in that is still fresh enrols at once, with no second sign-in", async () => {
    await withSignedInPerson(async (local, session) => {
      expect(await isFresh(session.page)).toBe(true);
      const sent = local.resend.messages().length;
      expect(typeof await addVirtualPasskey(session.page, local)).toBe("string");
      expect(local.resend.messages().length).toBe(sent);
      expect(await enrolledCredentials(session)).toBe(1);
    });
  }, BROWSER_TIMEOUT_MS);

  test("past the window the screen offers no button; the page signs in again with the new code and then enrols", async () => {
    await withSignedInPerson(async (local, session) => {
      lapseFreshWindow(local);
      // The premise: the state the lane meets is the studio's own, a screen that says to sign in again and has no button.
      expect(await isFresh(session.page)).toBe(false);
      const screen = await passkeyScreen(session.page, local.origin);
      expect(screen.buttons).toBe(0);
      expect(screen.said).toContain(SIGN_IN_AGAIN);
      const sent = local.resend.messages().length;
      expect(typeof await addVirtualPasskey(session.page, local)).toBe("string");
      const mailed = local.resend.messages().slice(sent);
      expect(mailed.map((message) => message.to)).toEqual([PERSON]);
      expect(await isFresh(session.page)).toBe(true);
      expect(await enrolledCredentials(session)).toBe(1);
    });
  }, BROWSER_TIMEOUT_MS);

  test("past the window, a page given no mail capture stops by name and neither signs in nor enrols", async () => {
    await withSignedInPerson(async (local, session) => {
      lapseFreshWindow(local);
      const sent = local.resend.messages().length;
      await expect(addVirtualPasskey(session.page)).rejects.toThrow("asks to sign in again, and this page was given no mail capture");
      expect(local.resend.messages().length).toBe(sent);
      expect(await enrolledCredentials(session)).toBe(0);
    });
  }, BROWSER_TIMEOUT_MS);
});
