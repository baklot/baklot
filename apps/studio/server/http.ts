import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { holdArtifactScope, withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { StudioWorkStopped } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import type { StudioServerDeps } from "./deps.ts";

/** L73: every response carries this policy. */
export const CONTENT_SECURITY_POLICY = "default-src 'self'; frame-ancestors 'none'; base-uri 'none'";
/** Revision section 4.3: JSON bodies are capped at 64 KiB; the MCP endpoint at 256 KiB. */
export const JSON_BODY_LIMIT = 64 * 1024;
export const MCP_BODY_LIMIT = 256 * 1024;
/** An early response can discard at most this much additional input and cannot wait indefinitely. */
const DISCARD_BODY_LIMIT = 2 * 1024 * 1024;
const DISCARD_BODY_TIMEOUT_MS = 2_000;

export type StudioMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface StudioRoute {
  readonly method: StudioMethod;
  /** An absolute path. A `:name` segment captures one segment. */
  readonly path: string;
  /** The largest body the route accepts. Defaults to JSON_BODY_LIMIT. */
  readonly bodyLimit?: number;
  /** The error returned when this route's bounded request body exceeds its limit. */
  readonly bodyLimitError?: string;
  /** The matched route handles Authorization itself, rather than using the browser-route refusal. */
  readonly allowAuthorization?: true;
  /** This route creates and owns its operation scopes instead of the ordinary request scope. */
  readonly artifactScope?: "self";
  /** The status a bearer token gets here before anything else runs. Browser routes answer 403; the studio routes answer 401 (SR-1 N7). */
  readonly bearerRefusalStatus?: 401 | 403;
  /** An optional authorization that runs before a request body is read. It must not read the body. */
  readonly authorizeBody?: (ctx: StudioContext) => void | Promise<void>;
  readonly handle: (ctx: StudioContext) => void | Promise<void>;
}

/** One slice's routes. The owner of app.ts mounts a module with one line there. */
export type StudioRouteModule = readonly StudioRoute[];

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

export interface SetCookieOptions {
  /** Only true is accepted. A cookie without HttpOnly is never set. */
  readonly httpOnly: true;
  readonly secure: boolean;
  readonly sameSite?: "Lax" | "Strict";
  readonly maxAgeSeconds?: number;
}

/**
 * A response with no end: a server-sent stream. `closed` settles when the client goes away, `end` has finished, or `destroy`
 * was called. `write` says false once the bytes it is holding are more than the socket takes at once; `buffered` is how many
 * are being held, so a client that stopped reading can be told from one that is slow, and let go.
 */
export interface StudioStream {
  write(chunk: string): boolean;
  end(): void;
  /** Closes the connection now, dropping what is queued. A client that comes back resumes from the last position it received. */
  destroy(): void;
  /** Bytes written to the stream that have not left the server. */
  readonly buffered: number;
  readonly closed: Promise<void>;
}

export interface StudioContext {
  readonly method: string;
  readonly url: URL;
  readonly params: Readonly<Record<string, string>>;
  readonly headers: IncomingHttpHeaders;
  /** Aborts if the client disconnects before the response finishes. */
  readonly signal: AbortSignal;
  /** The socket address of the connection, which a client cannot forge. Behind the https origin it is the platform's address. */
  readonly remoteAddress: string | undefined;
  /** The bounded request body. Empty for GET. */
  readonly body: Buffer;
  readonly deps: StudioServerDeps;
  readJson(): unknown;
  json(status: number, value: unknown, headers?: Readonly<Record<string, string>>): void;
  send(status: number, headers: Readonly<Record<string, string>>, payload: string | Uint8Array): void;
  setCookie(name: string, value: string, options: SetCookieOptions): void;
  /** The session cookie: HttpOnly, Path=/, and __Host- and Secure exactly when the public origin is https (L101). */
  setSessionCookie(base: string, value: string, options?: { readonly maxAgeSeconds?: number; readonly sameSite?: "Lax" | "Strict" }): void;
  /**
   * Sends the headers of a response that stays open and returns what writes to it. It sets nothing the dispatcher did not
   * (the security headers are already on the response), sends no content-length, and flushes the headers at once.
   */
  stream(status: 200, headers: Readonly<Record<string, string>>): StudioStream;
}

const JSON_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};
const BODY_METHODS: Readonly<Record<string, true>> = { POST: true, PUT: true, PATCH: true, DELETE: true };
const EMPTY_BODY = Buffer.alloc(0);
const COOKIE_NAME = /^[A-Za-z0-9_-]+$/;
const COOKIE_VALUE = /^[A-Za-z0-9._~-]+$/;
const PARAM = /^:([A-Za-z_][A-Za-z0-9_]*)$/;

export function serializeCookie(name: string, value: string, options: SetCookieOptions): string {
  if (!COOKIE_NAME.test(name) || !COOKIE_VALUE.test(value)) throw new TypeError("cookie name or value is not a token");
  if (options.httpOnly !== true) throw new TypeError("cookies must be HttpOnly");
  const parts = [`${name}=${value}`, "Path=/", "HttpOnly", `SameSite=${options.sameSite ?? "Lax"}`];
  if (options.secure) parts.push("Secure");
  if (options.maxAgeSeconds !== undefined) parts.push(`Max-Age=${Math.trunc(options.maxAgeSeconds)}`);
  return parts.join("; ");
}

/** The session cookie's name. Behind an https public origin it carries the __Host- prefix (L101). */
export function studioCookieName(base: string, https: boolean): string {
  return https ? `__Host-${base}` : base;
}

/** The check every response passes: a Set-Cookie without HttpOnly is refused before anything is written. */
export function assertHttpOnly(cookies: readonly string[]): void {
  for (const cookie of cookies) {
    const attributes = cookie.split(";").slice(1).map((part) => part.trim().toLowerCase());
    if (!attributes.includes("httponly")) throw new Error("Set-Cookie without HttpOnly refused");
  }
}

/** Keep the response open while an unwanted body is discarded, then close the connection. */
function discardBodyBeforeEnd(req: IncomingMessage, res: ServerResponse): void {
  let discarded = 0;
  let done = false;
  const timer = setTimeout(finish, DISCARD_BODY_TIMEOUT_MS);
  timer.unref();

  function cleanup(): boolean {
    if (done) return false;
    done = true;
    clearTimeout(timer);
    req.off("data", onData);
    req.off("end", finish);
    res.off("close", onClose);
    return true;
  }
  function finish(): void {
    if (!cleanup()) return;
    req.pause();
    if (!res.destroyed) {
      if (!req.complete) res.once("finish", () => req.socket.destroy());
      res.end();
    }
  }
  function onData(chunk: Buffer): void {
    discarded += chunk.length;
    if (discarded > DISCARD_BODY_LIMIT) finish();
  }
  function onClose(): void {
    if (cleanup()) req.pause();
  }
  req.on("data", onData);
  req.once("end", finish);
  req.once("error", finish);
  res.once("close", onClose);
  req.resume();
}

/** Writes one response. The only place a status, headers and body reach the socket. */
export function writeResponse(
  res: ServerResponse,
  status: number,
  headers: Readonly<Record<string, string>>,
  payload: string | Uint8Array,
  cookies: readonly string[] = [],
): void {
  if (res.headersSent) throw new Error("response already sent");
  const setCookies = [...cookies];
  const explicit = headers["set-cookie"];
  if (explicit !== undefined) setCookies.push(explicit);
  assertHttpOnly(setCookies);
  const merged: Record<string, string | string[]> = { ...headers };
  if (setCookies.length > 0) merged["set-cookie"] = setCookies;
  const req = res.req;
  const hasBody = Number(req.headers["content-length"] ?? 0) > 0 || req.headers["transfer-encoding"] !== undefined;
  if (hasBody && !req.readableEnded && !req.destroyed) {
    for (const key of Object.keys(merged)) {
      if (key.toLowerCase() === "connection") delete merged[key];
    }
    merged["connection"] = "close";
    res.shouldKeepAlive = false;
    res.writeHead(status, merged);
    res.write(payload);
    discardBodyBeforeEnd(req, res);
  } else {
    res.writeHead(status, merged);
    res.end(payload);
  }
}

export function sendJson(res: ServerResponse, status: number, value: unknown, headers: Readonly<Record<string, string>> = {}): void {
  writeResponse(res, status, { ...JSON_HEADERS, ...headers }, JSON.stringify(value));
}

const ADDRESS = /[^\s@<>"'`]+@[^\s@<>"'`]+\.[^\s@<>"'`]+/g;
const LONG_HEX = /[0-9a-f]{24,}/gi;
const FAILURE_MESSAGE_LIMIT = 500;

/** An error's text for the log: an address is masked and a long hex run (a digest or a token) keeps its first 16 characters, as the sign-in events log an address. */
function failureText(text: string): string {
  return text.replace(ADDRESS, "[address]").replace(LONG_HEX, (run) => `${run.slice(0, 16)}…`).slice(0, FAILURE_MESSAGE_LIMIT);
}

/**
 * The one record of a request the server could not answer: the client gets `internal_error` and no detail. The line
 * names the route as written, never the request path (a path carries ids), and the error's name, code and message.
 */
export function logRequestFailure(method: string, route: string, error: unknown): void {
  const code: unknown = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
  console.log(
    JSON.stringify({
      severity: "ERROR",
      event: "request_failed",
      method,
      route,
      name: error instanceof Error ? error.name : typeof error,
      ...(typeof code === "string" || typeof code === "number" ? { code: String(code) } : {}),
      message: failureText(error instanceof Error ? error.message : String(error)),
    }),
  );
}

/** Reads at most `limit` bytes. Resolves null when the body is larger; the response path bounds the discard. */
export function readBounded(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer | null>();
  const chunks: Buffer[] = [];
  let size = 0;
  let settled = false;
  req.on("data", (chunk: Buffer) => {
    if (settled) return;
    size += chunk.length;
    if (size > limit) {
      settled = true;
      chunks.length = 0;
      resolve(null);
      return;
    }
    chunks.push(chunk);
  });
  req.on("end", () => {
    if (settled) return;
    settled = true;
    resolve(Buffer.concat(chunks));
  });
  req.on("error", (error) => {
    if (settled) return;
    settled = true;
    reject(error);
  });
  return promise;
}

export interface ContextInput {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly params: Readonly<Record<string, string>>;
  readonly body: Buffer;
  readonly deps: StudioServerDeps;
}

export function createContext(input: ContextInput): StudioContext {
  const cookies: string[] = [];
  const controller = new AbortController();
  const cleanup = () => {
    input.req.removeListener("aborted", disconnected);
    input.req.socket.removeListener("close", disconnected);
    input.res.removeListener("close", disconnected);
    input.res.removeListener("finish", cleanup);
  };
  const disconnected = () => {
    if (!input.res.writableFinished) controller.abort();
    cleanup();
  };
  input.req.once("aborted", disconnected);
  input.req.socket.once("close", disconnected);
  input.res.once("close", disconnected);
  input.res.once("finish", cleanup);
  if (input.req.aborted || input.req.socket.destroyed || input.res.destroyed) disconnected();
  return {
    method: input.req.method ?? "GET",
    url: input.url,
    params: input.params,
    headers: input.req.headers,
    signal: controller.signal,
    remoteAddress: input.req.socket.remoteAddress,
    body: input.body,
    deps: input.deps,
    readJson() {
      try {
        return JSON.parse(input.body.toString("utf8")) as unknown;
      } catch {
        throw new HttpError(400, "invalid_json");
      }
    },
    json(status, value, headers = {}) {
      writeResponse(input.res, status, { ...JSON_HEADERS, ...headers }, JSON.stringify(value), cookies);
    },
    send(status, headers, payload) {
      writeResponse(input.res, status, headers, payload, cookies);
    },
    setCookie(name, value, options) {
      cookies.push(serializeCookie(name, value, options));
    },
    setSessionCookie(base, value, options = {}) {
      const https = input.deps.config.https;
      const cookieOptions: SetCookieOptions = {
        httpOnly: true,
        secure: https,
        ...(options.sameSite === undefined ? {} : { sameSite: options.sameSite }),
        ...(options.maxAgeSeconds === undefined ? {} : { maxAgeSeconds: options.maxAgeSeconds }),
      };
      cookies.push(serializeCookie(studioCookieName(base, https), value, cookieOptions));
    },
    stream(status, headers) {
      const res = input.res;
      if (res.headersSent) throw new Error("response already sent");
      assertHttpOnly(cookies);
      res.writeHead(status, cookies.length === 0 ? { ...headers } : { ...headers, "set-cookie": [...cookies] });
      res.flushHeaders();
      const { promise, resolve } = Promise.withResolvers<void>();
      if (res.destroyed || res.writableEnded) resolve();
      else res.once("close", () => resolve());
      return {
        write: (chunk) => !res.destroyed && !res.writableEnded && res.write(chunk),
        end: () => { if (!res.destroyed && !res.writableEnded) res.end(); },
        destroy: () => { if (!res.destroyed) res.destroy(); },
        get buffered() { return res.destroyed ? 0 : res.writableLength; },
        closed: promise,
      };
    },
  };
}

type Segment = { readonly literal: string } | { readonly param: string };

export interface CompiledRoute {
  readonly route: StudioRoute;
  readonly segments: readonly Segment[];
}

export type RouteMatch =
  | { readonly kind: "route"; readonly route: StudioRoute; readonly params: Readonly<Record<string, string>> }
  | { readonly kind: "method_not_allowed" }
  | { readonly kind: "not_found" };

export function compileRoutes(modules: readonly StudioRouteModule[]): readonly CompiledRoute[] {
  const compiled: CompiledRoute[] = [];
  const seen = new Set<string>();
  for (const module of modules) {
    for (const route of module) {
      if (!route.path.startsWith("/")) throw new Error(`route path must start with /: ${route.path}`);
      const key = `${route.method} ${route.path}`;
      if (seen.has(key)) throw new Error(`duplicate route: ${key}`);
      seen.add(key);
      compiled.push({ route, segments: route.path === "/" ? [] : route.path.slice(1).split("/").map(segmentOf) });
    }
  }
  return compiled;
}

function segmentOf(text: string): Segment {
  const param = PARAM.exec(text);
  if (param !== null) return { param: param[1] ?? "" };
  if (text === "" || text.startsWith(":")) throw new Error(`invalid route segment: ${text}`);
  return { literal: text };
}

export function matchRoute(compiled: readonly CompiledRoute[], method: string, pathname: string): RouteMatch {
  const parts = pathname === "/" ? [] : pathname.slice(1).split("/");
  let pathFound = false;
  for (const candidate of compiled) {
    const params = matchSegments(candidate.segments, parts);
    if (params === undefined) continue;
    pathFound = true;
    if (candidate.route.method === method) return { kind: "route", route: candidate.route, params };
  }
  return pathFound ? { kind: "method_not_allowed" } : { kind: "not_found" };
}

function matchSegments(segments: readonly Segment[], parts: readonly string[]): Record<string, string> | undefined {
  if (segments.length !== parts.length) return undefined;
  const params: Record<string, string> = {};
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    const part = parts[index];
    if (segment === undefined || part === undefined) return undefined;
    if ("literal" in segment) {
      if (segment.literal !== part) return undefined;
      continue;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return undefined;
    }
    if (decoded === "") return undefined;
    params[segment.param] = decoded;
  }
  return params;
}

/** Existing agent endpoints accept bearer tokens; other routes refuse Authorization unless the matched route handles it. */
export function agentBearerAllowed(pathname: string): boolean {
  return pathname === "/mcp" || pathname.startsWith("/oauth/") || pathname.startsWith("/.well-known/");
}

/** A returned handler may still have a response body consuming an artifact. */
function responseSettled(res: ServerResponse): Promise<void> {
  if (res.writableFinished || res.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      res.off("finish", done);
      res.off("close", done);
      resolve();
    };
    res.once("finish", done);
    res.once("close", done);
    if (res.writableFinished || res.destroyed) done();
  });
}

/**
 * Routes one request. The body is bounded before the handler runs, so a refused body never reaches a route. An
 * unknown path is answered before any body is read, and nothing it does can write.
 */
export async function dispatchRequest(req: IncomingMessage, res: ServerResponse, deps: StudioServerDeps, compiled: readonly CompiledRoute[]): Promise<void> {
  const method = req.method ?? "GET";
  const url = new URL(req.url ?? "/", "http://studio.invalid");
  const match = matchRoute(compiled, method, url.pathname);
  if (match.kind === "not_found") {
    sendJson(res, 404, { error: "not_found" });
    return;
  }
  if (match.kind === "method_not_allowed") {
    sendJson(res, 405, { error: "method_not_allowed" });
    return;
  }
  if (req.headers.authorization !== undefined && match.route.allowAuthorization !== true && !agentBearerAllowed(url.pathname)) {
    sendJson(res, match.route.bearerRefusalStatus ?? 403, { error: "bearer_refused" });
    return;
  }
  if (match.route.authorizeBody !== undefined) {
    const preflight = createContext({ req, res, url, params: match.params, body: EMPTY_BODY, deps });
    try {
      await match.route.authorizeBody(preflight);
      if (res.headersSent || preflight.signal.aborted) return;
    } catch (error) {
      if (preflight.signal.aborted || res.headersSent) return;
      if (!(error instanceof HttpError)) logRequestFailure(method, match.route.path, error);
      // Do not drain an unauthorized upload: send the refusal and close without reading its body.
      res.shouldKeepAlive = false;
      res.writeHead(error instanceof HttpError ? error.status : 500, { ...JSON_HEADERS, connection: "close" });
      res.end(JSON.stringify({ error: error instanceof HttpError ? error.code : "internal_error" }));
      return;
    }
  }
  let body: Buffer = EMPTY_BODY;
  if (BODY_METHODS[method] === true) {
    const bounded = await readBounded(req, match.route.bodyLimit ?? JSON_BODY_LIMIT);
    if (bounded === null) {
      res.setHeader("connection", "close");
      sendJson(res, 413, { error: match.route.bodyLimitError ?? "payload_too_large" });
      return;
    }
    body = bounded;
  }
  const ctx = createContext({ req, res, url, params: match.params, body, deps });
  const runHandler = async () => {
    try {
      await match.route.handle(ctx);
    } catch (error) {
      if (ctx.signal.aborted) return;
      const stopped = workStoppedAnswer(error, url.pathname, match.params);
      if (stopped !== null) {
        if (!res.headersSent) sendJson(res, stopped.status, stopped.body);
        return;
      }
      if (!(error instanceof HttpError)) logRequestFailure(method, match.route.path, error);
      if (!res.headersSent) {
        if (error instanceof HttpError) sendJson(res, error.status, { error: error.code });
        else sendJson(res, 500, { error: "internal_error" });
      }
      return;
    }
    if (!ctx.signal.aborted && !res.headersSent) {
      logRequestFailure(method, match.route.path, new Error("the route returned without a response"));
      sendJson(res, 500, { error: "no_response" });
    }
  };
  if (match.route.artifactScope === "self") {
    await runHandler();
  } else {
    await withArtifactScope({ untilMs: Date.now() + 60_000 }, async () => {
      holdArtifactScope(responseSettled(res));
      await runHandler();
    });
  }
}

const STUDIO_API = "/api/studio/";
const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;
/** What a paused production's workflow refusal says; the client says the same where the answer has no words. */
export const PRODUCTION_PAUSED_MESSAGE = "This production is paused. Nothing new starts until it is resumed.";

/**
 * The answer a studio route gives when the production's work fence stopped it (resume-hold.ts): a paused production's
 * workflow is refused with the way to its Resume view, an archived one is not found, as archived mutations are, and a
 * hold that came and went while the request ran asks for a reload. The link names the route's own `:id` or
 * `:productionId` once it passes the production id pattern, never any other path segment; without one there is no link.
 * A path outside /api/studio/ (the agent endpoints among them) gets null and keeps its own handling.
 */
export function workStoppedAnswer(error: unknown, pathname: string, params: Readonly<Record<string, string>>): { readonly status: 404 | 409; readonly body: Readonly<Record<string, unknown>> } | null {
  if (!(error instanceof StudioWorkStopped) || !pathname.startsWith(STUDIO_API)) return null;
  if (error.fence.state === "archived") return { status: 404, body: { error: "not_found" } };
  if (error.fence.state === "active") return { status: 409, body: { error: "production_changed", message: "This production changed while the request was made. Reload and try again." } };
  const candidate = params["id"] ?? params["productionId"];
  const productionId = candidate !== undefined && PRODUCTION_ID.test(candidate) ? candidate : null;
  return {
    status: 409,
    body: {
      error: "production_paused",
      message: PRODUCTION_PAUSED_MESSAGE,
      ...(productionId === null ? {} : { links: [{ text: "Review waiting work", path: `/studio/${productionId}/resume` }] }),
    },
  };
}
