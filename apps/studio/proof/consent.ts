import type { Page } from "playwright";
import { PROOF_AGENT_REDIRECT_URI, type ConsentFlow } from "./agent.ts";
import { ensureFreshSignIn } from "./fresh-sign-in.ts";

/**
 * The person's consent for the proof agent, sent as the signed-in person's browser would send it. A channel carries one
 * request to the studio with the person's cookies and returns the reply without following redirects, so the authorize
 * redirect is read, not taken. The path's browser context and the loopback tests both supply a channel.
 *
 * This is the JSON route the Connect an agent screen calls. The path and the lanes drive the screen itself instead
 * (consentInBrowser, below), and this route stays the fallback the stated proof uses when the screen is not built.
 */

export interface StudioChannelRequest {
  readonly method: "GET" | "POST";
  /** The path and query on the studio, e.g. `/oauth/authorize?...`. */
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}

export interface StudioChannelReply {
  readonly status: number;
  readonly location: string | null;
  readonly body: string;
}

export type StudioChannel = (request: StudioChannelRequest) => Promise<StudioChannelReply>;

/**
 * Consent over the JSON routes: the authorize redirect names the consent request, the session supplies the CSRF token, and
 * the allow decision returns the agent's registered callback URL with its code. `publicOrigin` is the Origin the studio
 * checks on every state-changing request (L69).
 */
export function consentOverJsonRoute(channel: StudioChannel, publicOrigin: string): ConsentFlow {
  return async (authorizeUrl) => {
    const target = new URL(authorizeUrl);
    const authorize = await channel({ method: "GET", path: `${target.pathname}${target.search}`, headers: {} });
    if (authorize.status !== 302 || authorize.location === null) throw new Error(`authorize answered ${authorize.status}, not a redirect to consent`);
    const requestId = new URL(authorize.location, publicOrigin).searchParams.get("request");
    if (requestId === null) throw new Error("the consent redirect names no request");

    const session = await channel({ method: "GET", path: "/auth/session", headers: { accept: "application/json" } });
    if (session.status !== 200) throw new Error(`the session read answered ${session.status}, not 200`);
    const csrfToken: unknown = Reflect.get(JSON.parse(session.body) as object, "csrfToken");
    if (typeof csrfToken !== "string") throw new Error("the session names no CSRF token");

    const decided = await channel({
      method: "POST",
      path: `/oauth/consent/${encodeURIComponent(requestId)}`,
      headers: { origin: publicOrigin, "content-type": "application/json", accept: "application/json", "x-csrf-token": csrfToken },
      body: JSON.stringify({ decision: "allow" }),
    });
    if (decided.status !== 200) throw new Error(`the consent answered ${decided.status}, not 200`);
    const redirect: unknown = Reflect.get(JSON.parse(decided.body) as object, "redirect");
    if (typeof redirect !== "string") throw new Error("the consent names no callback");
    return redirect;
  };
}

/** What answers the agent's callback in the browser: nothing listens on that address while a proof runs. */
const CALLBACK_BODY = "the proof agent received its callback";

export interface BrowserConsentOptions {
  /** Runs with the consent screen ready, before the person allows: the path measures the screen here. */
  readonly onScreen?: () => Promise<void>;
  /** Milliseconds the consent screen has to appear. Playwright's own limit when absent. */
  readonly screenTimeout?: number;
  /** Milliseconds the browser has to reach the agent's callback once the person allows. Playwright's own limit when absent. */
  readonly callbackTimeout?: number;
}

function limit(milliseconds: number | undefined): { readonly timeout?: number } {
  return milliseconds === undefined ? {} : { timeout: milliseconds };
}

/**
 * The person's consent in their own browser (L89): the authorize redirect opens the Connect an agent screen, the person
 * allows the request there, and the browser's navigation to the agent's loopback callback carries the code. The page's
 * route answers the callback, so the request keeps its URL for the agent and nothing leaves the machine.
 *
 * The Allow button posts the decision and sends the browser to the callback only when that answers, so the click has
 * returned before the navigation begins, and the request for the callback is seen while the browser is still on the
 * consent screen. The flow returns once the browser has arrived: the callback's document is committed and loaded and no
 * navigation of the page is in flight. A flow that returned on the request would let the caller's next page.goto start
 * first, and the callback's commit would then interrupt it ("Navigation to ... is interrupted by another navigation to
 * http://127.0.0.1:53682/callback"), which failed lanes on a loaded runner.
 */
export function consentInBrowser(page: Page, options: BrowserConsentOptions = {}): ConsentFlow {
  const screenWait = limit(options.screenTimeout);
  const callbackWait = limit(options.callbackTimeout);
  return async (authorizeUrl) => {
    // Allowing a connection needs a fresh sign-in; a lane that has been running a while signs in again first.
    await ensureFreshSignIn(page);
    await page.route(
      (url) => url.href.startsWith(PROOF_AGENT_REDIRECT_URI),
      (route) => route.fulfill({ status: 200, contentType: "text/plain", body: CALLBACK_BODY }),
    );
    await page.goto(authorizeUrl, { waitUntil: "load" });
    await page.waitForSelector('main[data-screen="consent"][data-ready="true"]', screenWait);
    await options.onScreen?.();
    const requested = page.waitForRequest((request) => request.url().startsWith(PROOF_AGENT_REDIRECT_URI), callbackWait);
    const arrived = page.waitForURL((url) => url.href.startsWith(PROOF_AGENT_REDIRECT_URI), { waitUntil: "load", ...callbackWait });
    // A click that fails leaves both waits unread until their limits: keep those from surfacing as unhandled rejections.
    void requested.catch(() => undefined);
    void arrived.catch(() => undefined);
    await page.click('[data-consent] button[data-action="allow"]');
    const [callback] = await Promise.all([requested, arrived]);
    return callback.url();
  };
}
