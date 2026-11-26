import { describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import type { Page } from "playwright";
import { PROOF_AGENT_REDIRECT_URI } from "../proof/agent.ts";
import { openBrowserSession, type BrowserSession } from "../proof/browser.ts";
import { consentInBrowser } from "../proof/consent.ts";
import { closeServer, listenLoopback } from "./support.ts";

/**
 * consentInBrowser is the one consent step the path and every lane take (proof/consent.ts). The Allow button posts the
 * decision and sends the browser to the agent's callback only when that answers, so the request for the callback is seen
 * while the browser is still on the consent screen. A step that returned on that request would let the caller's next
 * page.goto start before the callback's navigation commits, and the commit would then interrupt it: "Navigation to ... is
 * interrupted by another navigation to http://127.0.0.1:53682/callback". Each test holds the callback's navigation. Nothing
 * here sleeps: the held navigation is let go once the step has had every turn of the event loop to return early.
 */

const BROWSER_TIMEOUT_MS = 60_000;
const CALLBACK_URL = `${PROOF_AGENT_REDIRECT_URI}?code=fixture-code&state=fixture-state`;
const SCREEN = 'main[data-screen="consent"][data-ready="true"]';

/** A consent page that behaves as the studio's does (web/screens/consent.ts): the browser goes on only when the decision answers. */
const CONSENT_PAGE = `<!doctype html>
<main data-screen="consent" data-ready="true"><section data-consent><button type="button" data-action="allow">Allow</button></section></main>
<script>
document.querySelector('[data-action="allow"]').addEventListener("click", () => {
  fetch("/decide", { method: "POST" }).then((reply) => reply.json()).then((reply) => window.location.assign(reply.redirect));
});
</script>`;

interface Fixture {
  readonly origin: string;
  readonly session: BrowserSession;
}

/** The consent page and a decision that names the agent's callback, served on loopback, and a browser to open them in. */
async function withFixture<T>(body: (fixture: Fixture) => Promise<T>): Promise<T> {
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? "/", "http://127.0.0.1");
    if (pathname === "/consent") response.writeHead(200, { "content-type": "text/html" }).end(CONSENT_PAGE);
    else if (pathname === "/decide") response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ redirect: CALLBACK_URL }));
    else if (pathname === "/next") response.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><main data-ready="true">next</main>');
    else response.writeHead(404).end();
  });
  const origin = `http://127.0.0.1:${await listenLoopback(server)}`;
  let session: BrowserSession | undefined;
  try {
    session = await openBrowserSession();
    return await body({ origin, session });
  } finally {
    try {
      await session?.close();
    } finally {
      await closeServer(server);
    }
  }
}

/**
 * Holds the browser's navigation to the agent's callback until `release` settles. Playwright runs the route registered last
 * first, so the hold must come after the step's own route for the callback. The step registers that route before it opens the
 * authorize URL, so the hold is registered from inside that request: it runs first, and hands the navigation on to the step's
 * route once it is released.
 */
async function holdCallbackOnAuthorize(page: Page, origin: string, release: Promise<void>): Promise<void> {
  await page.route(`${origin}/consent`, async (route) => {
    await page.route(
      (url) => url.href.startsWith(PROOF_AGENT_REDIRECT_URI),
      async (callback) => {
        await release;
        await callback.fallback();
      },
    );
    await route.fallback();
  });
}

/** `count` turns of the event loop: what a promise chain started by an event does, it does within them. */
async function eventLoopTurns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}

/** The page, with the limit each of the step's waits was given recorded by the wait's name. */
function recordingLimits(page: Page): { readonly watched: Page; readonly limits: Map<string, number | undefined> } {
  const limits = new Map<string, number | undefined>();
  const watched = new Proxy(page, {
    get(target, key) {
      const member: unknown = Reflect.get(target, key);
      if (typeof member !== "function") return member;
      if (key !== "waitForSelector" && key !== "waitForRequest" && key !== "waitForURL") return member.bind(target);
      return (...args: unknown[]) => {
        const options: unknown = args.at(-1);
        limits.set(key, typeof options === "object" && options !== null ? Reflect.get(options, "timeout") : undefined);
        return member.apply(target, args);
      };
    },
  });
  return { watched, limits };
}

describe("the browser consent step", () => {
  test("returns only once the browser has arrived on the agent's callback, so the caller's next navigation is not interrupted by it", async () => {
    await withFixture(async ({ origin, session }) => {
      const { page } = session;
      const release = Promise.withResolvers<void>();
      try {
        await holdCallbackOnAuthorize(page, origin, release.promise);
        // Registered before the step's own wait, so it hears the request first.
        const seen = page.waitForRequest((request) => request.url().startsWith(PROOF_AGENT_REDIRECT_URI));
        void seen.catch(() => undefined);
        const flow = consentInBrowser(page)(`${origin}/consent`);
        let returned = false;
        void flow.then(
          () => {
            returned = true;
          },
          () => {
            returned = true;
          },
        );
        // The step's own failure ends this wait with its reason.
        await Promise.race([seen, flow]);
        // Every chance to return early: a step that goes on the sight of the callback's request returns within the turns of the
        // event loop that follow it. The page cannot be asked anything while its navigation is held, and nothing waits on the clock.
        await eventLoopTurns(20);
        expect(returned).toBe(false);
        release.resolve();
        expect(await flow).toBe(CALLBACK_URL);
        expect(page.url()).toBe(CALLBACK_URL);
        const next = await page.goto(`${origin}/next`, { waitUntil: "load" });
        expect(next?.status()).toBe(200);
      } finally {
        // The held navigation is let go before the session closes.
        release.resolve();
      }
    });
  }, BROWSER_TIMEOUT_MS);

  test("runs the caller's hook with the consent screen ready, before the person allows", async () => {
    await withFixture(async ({ origin, session }) => {
      const { page } = session;
      const events: string[] = [];
      page.on("request", (request) => {
        if (request.url().startsWith(PROOF_AGENT_REDIRECT_URI)) events.push("callback requested");
      });
      const callback = await consentInBrowser(page, {
        onScreen: async () => {
          events.push(`screen ready, Allow buttons: ${await page.locator(`${SCREEN} button[data-action="allow"]`).count()}`);
        },
      })(`${origin}/consent`);
      expect(callback).toBe(CALLBACK_URL);
      expect(events).toEqual(["screen ready, Allow buttons: 1", "callback requested"]);
    });
  }, BROWSER_TIMEOUT_MS);

  test("gives each wait the limit its caller named, and Playwright's own when it named none", async () => {
    await withFixture(async ({ origin, session }) => {
      const named = recordingLimits(session.page);
      await consentInBrowser(named.watched, { screenTimeout: 11_000, callbackTimeout: 12_000 })(`${origin}/consent`);
      expect(Object.fromEntries(named.limits)).toStrictEqual({ waitForSelector: 11_000, waitForRequest: 12_000, waitForURL: 12_000 });
      const unnamed = recordingLimits(session.page);
      await consentInBrowser(unnamed.watched)(`${origin}/consent`);
      expect(Object.fromEntries(unnamed.limits)).toStrictEqual({ waitForSelector: undefined, waitForRequest: undefined, waitForURL: undefined });
    });
  }, BROWSER_TIMEOUT_MS);
});
