import type { ConsentFlow } from "./agent.ts";

/**
 * The person's consent for the proof agent, sent as the signed-in person's browser would send it. A channel carries one
 * request to the studio with the person's cookies and returns the reply without following redirects, so the authorize
 * redirect is read, not taken. The path's browser context and the loopback tests both supply a channel.
 *
 * This is the JSON route the Connect an agent screen calls. Once the screen exists, the path drives the screen instead
 * (proof/path.ts), and this route stays the fallback the stated proof uses when the screen is not built.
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
