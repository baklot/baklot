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
  skew.ms = 0;
  const local = await startStudioLocalStack({ accounts: [PERSON], bundleDir: await testBundleDirectory(), clock: { now: () => Date.now() + skew.ms } });
  await withBrowser(() => local.close(), () => openBrowserSession(), async (session) => {
    await signIn(local, session.page);
    await body(local, session);
  });
}

/** How far the studio's clock stands past real time. The stack reads this clock on every request, so moving it moves the studio's own sense of the fresh window. */
const skew = { ms: 0 };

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
      skew.ms = FRESH_WINDOW_MS + 1_000;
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
      skew.ms = FRESH_WINDOW_MS + 1_000;
      const sent = local.resend.messages().length;
      await expect(addVirtualPasskey(session.page)).rejects.toThrow("asks to sign in again, and this page was given no mail capture");
      expect(local.resend.messages().length).toBe(sent);
      expect(await enrolledCredentials(session)).toBe(0);
    });
  }, BROWSER_TIMEOUT_MS);
});

describe("the passkey screen's Sign in again link", () => {
  test("opens the sign-in form for a signed-in person whose sign-in is stale, and the new sign-in is fresh", async () => {
    await withSignedInPerson(async (local, session) => {
      const { page } = session;
      skew.ms = FRESH_WINDOW_MS + 1_000;
      expect((await passkeyScreen(page, local.origin)).said).toContain(SIGN_IN_AGAIN);
      await page.getByRole("link", { name: "Sign in again" }).click();
      await page.waitForSelector('main[data-screen="signin"][data-ready="true"]');
      expect(new URL(page.url()).pathname).toBe("/signin");
      expect(await page.locator('form[data-action="send-code"]').count()).toBe(1);
      await page.fill("#email", PERSON);
      await page.click('form[data-action="send-code"] button[type="submit"]');
      await page.waitForSelector('form[data-action="sign-in"]:not([hidden])');
      const code = /\b(\d{8})\b/.exec(local.resend.messages().filter((entry) => entry.to === PERSON).at(-1)?.text ?? "")?.[1];
      if (code === undefined) throw new Error("the local sign-in message has no code");
      await page.fill("#code", code);
      await page.click('form[data-action="sign-in"] button[type="submit"]');
      await page.waitForURL(/\/account\/passkey(?:\?.*)?$/);
      expect(await isFresh(page)).toBe(true);
      expect((await passkeyScreen(page, local.origin)).buttons).toBe(1);
    });
  }, BROWSER_TIMEOUT_MS);

  test("a stale session sent to the sign-in page by any other link is still carried on to its page", async () => {
    await withSignedInPerson(async (local, session) => {
      const { page } = session;
      skew.ms = FRESH_WINDOW_MS + 1_000;
      await page.goto(`${local.origin}/signin?next=%2Faccount%2Fpasskey`, { waitUntil: "load" });
      await page.waitForSelector('main[data-screen="passkey"][data-ready="true"]');
      expect(await page.locator('form[data-action="send-code"]').count()).toBe(0);
    });
  }, BROWSER_TIMEOUT_MS);
});

describe("where a sign-in continues", () => {
  test("only a local path of this origin is carried on: a tab or line break inside //host, a backslash, an absolute URL and dot segments that leave // all fall back to the studio", async () => {
    await withSignedInPerson(async (local, session) => {
      const { page } = session;
      const continueHref = async (next: string): Promise<string | null> => {
        await page.goto(`${local.origin}/account/passkey?next=${encodeURIComponent(next)}`, { waitUntil: "load" });
        await page.waitForSelector('main[data-screen="passkey"][data-ready="true"]');
        return page.locator("main a.button:not(.lit)").getAttribute("href");
      };
      for (const hostile of ["/\t/evil.example", "/\n/evil.example", "/\r/evil.example", "//evil.example", "/\\evil.example", "/\\/evil.example", "https://evil.example", "javascript:alert(1)", "/.//evil.example", "evil.example", "//["]) {
        expect({ hostile, href: await continueHref(hostile) }).toEqual({ hostile, href: "/studio" });
      }
      // A local path, with its query and fragment, is kept in its normalized form.
      expect(await continueHref("/studio/some-production?tab=a")).toBe("/studio/some-production?tab=a");
      expect(await continueHref("/a/../studio")).toBe("/studio");
      // A fragment stays on the destination.
      expect(await continueHref("/studio/some-production?tab=a#notes")).toBe("/studio/some-production?tab=a#notes");
      // A double-encoded separator is path data: it is neither decoded into a slash or backslash nor read as an authority, and the result is a same-origin path.
      for (const encoded of ["/%252f%252fevil.example", "/%255cevil.example", "/studio/%252fevil.example/%255c"]) {
        const href = await continueHref(encoded);
        expect({ encoded, href }).toEqual({ encoded, href: encoded });
        expect(new URL(href ?? "", local.origin).origin).toBe(local.origin);
      }
    });
  }, BROWSER_TIMEOUT_MS);
});

describe("signing in with a passkey from the sign-in page", () => {
  test("a person who added a passkey signs out and signs back in with it alone: no mail, a fresh session, and the sign-in page offers the passkey first", async () => {
    await withSignedInPerson(async (local, session) => {
      const { page } = session;
      await addVirtualPasskey(page, local);
      await page.click('button[data-action="sign-out"]');
      await page.waitForSelector('main[data-screen="signin"][data-ready="true"]');
      // The passkey is offered before the emailed code, and the code form is still there.
      const order = await page.evaluate(() => Array.from(document.querySelectorAll('[data-action="passkey-sign-in"], form[data-action="send-code"]'), (element) => element.getAttribute("data-action")));
      expect(order).toEqual(["passkey-sign-in", "send-code"]);
      const sent = local.resend.messages().length;
      await page.click('[data-action="passkey-sign-in"]');
      await page.waitForURL((url) => url.pathname === "/studio" || url.pathname.startsWith("/studio/"));
      expect(await isFresh(page)).toBe(true);
      expect(local.resend.messages().length).toBe(sent);
    });
  }, BROWSER_TIMEOUT_MS);
});
