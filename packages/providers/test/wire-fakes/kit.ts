/**
 * Local wire fakes (studio-application phase E, DISPATCH.md section 4.3, contract F): the in-process stand-in for a
 * vendor's HTTP wire. A fake serves the routes a real adapter calls, records every request it serves with credential
 * headers redacted, and applies injected faults in order. Nothing here opens a socket. A request that matches no route
 * throws, naming the request. Vendor fakes (kie.ts, fal.ts, atlas.ts, elevenlabs.ts) build on this kit.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

export type FetchHandler = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** sha256 of the body bytes. For multipart bodies, sha256 of the canonical field list, because the boundary is random. */
  bodySha256: string | null;
  json?: unknown;
  formFields?: Record<string, string>;
}

/** What a route receives: the request as sent, credentials included, so the route can check them. */
export interface FakeRequest {
  readonly method: string;
  readonly url: URL;
  /** Lower-case header names with their real values. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array | null;
  /** The parsed body when it is JSON, otherwise undefined. */
  readonly json: unknown;
  /** The text fields of a form or URL-encoded body, otherwise null. */
  readonly formFields: Readonly<Record<string, string>> | null;
  /** The form as sent, for a multipart body, otherwise null. */
  readonly form: FormData | null;
}

/**
 * A fault is consumed by one matching request, in the order injected. A status fault answers in place of the route, so
 * the route has no side effect. A malformed body runs the route, then corrupts the body it returns.
 */
export type Fault =
  | { kind: "status"; status: number; body?: unknown; headers?: Record<string, string> }
  | { kind: "network_before_accept" }
  | { kind: "network_after_accept" }
  | { kind: "malformed_body" };

export interface WireRoute {
  id: string;
  method: string;
  host: string;
  path: string | RegExp;
  handle(request: FakeRequest): Response | Promise<Response>;
}

export interface WireFake {
  readonly fetch: FetchHandler;
  readonly requests: readonly RecordedRequest[];
  inject(routeId: string, ...faults: Fault[]): void;
}

export interface Recording {
  id: string;
  value: unknown;
  class: "ledger" | "index";
  source: {
    path: string;
    pointer: string;
    select?: readonly (
      | { readonly array: string; readonly match: Readonly<Record<string, unknown>> }
      | { readonly array: string; readonly equals: unknown }
    )[];
  };
}

export interface RecordingFile {
  schemaVersion: 1;
  vendor: string;
  values: Recording[];
  unproven: string[];
}

export interface RecordingCheck {
  id: string;
  ok: boolean;
  actual: unknown;
}

const REDACTED = "<redacted>";
const CREDENTIAL_HEADERS: Record<string, true> = { authorization: true, "x-api-key": true, "xi-api-key": true, "x-goog-api-key": true };
const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const MISSING = Symbol("missing");
const encoder = new TextEncoder();

interface Payload {
  bytes: Uint8Array | null;
  digest: string | null;
  formFields: Record<string, string> | null;
  form: FormData | null;
}

interface ReadRequest {
  request: FakeRequest;
  digest: string | null;
}

/** Serves `routes`. Faults are queued per route id with inject. */
export function createWireFake(routes: readonly WireRoute[]): WireFake {
  const byId = new Map<string, WireRoute>();
  for (const route of routes) {
    if (byId.has(route.id)) throw new Error(`duplicate wire route ${route.id}`);
    byId.set(route.id, route);
  }
  const queued = new Map<string, Fault[]>();
  const recorded: RecordedRequest[] = [];

  const serve: FetchHandler = async (input, init) => {
    const { request, digest } = await readRequest(input, init);
    const route = routes.find((candidate) => matches(candidate, request));
    if (route === undefined) throw new Error(`unrouted fake request ${request.method} ${request.url.href}`);
    recorded.push(recordRequest(request, digest));
    return respond(route, request, queued.get(route.id)?.shift());
  };

  return {
    fetch: serve,
    get requests() {
      return recorded;
    },
    inject(routeId, ...faults) {
      if (!byId.has(routeId)) throw new Error(`unknown wire route ${routeId}`);
      queued.set(routeId, [...(queued.get(routeId) ?? []), ...faults]);
    },
  };
}

/**
 * Replaces globalThis.fetch with `handler`. The returned function puts back whatever was there before, which is the
 * deterministic guard in the suite. KIE and ElevenLabs adapters take no injected fetch, so their tests use this.
 */
export function installGlobalFetch(handler: FetchHandler): () => void {
  const previous = globalThis.fetch;
  // Bun's typeof fetch adds only a preconnect member; the adapters call the handler with the same shape they call fetch.
  globalThis.fetch = handler as unknown as typeof fetch;
  return () => {
    globalThis.fetch = previous;
  };
}

/**
 * Checks each recording against the repository file its source names. Selectors identify array entries by their own keys,
 * then the pointer reads the selected value. A recording is ok when that value deep-equals the recorded value.
 */
export function verifyRecordings(path: string): RecordingCheck[] {
  // Trusted boundary: the recordings file is committed in this repository and read only by the suite.
  const file = JSON.parse(readFileSync(path, "utf8")) as RecordingFile;
  if (file.schemaVersion !== 1) throw new Error(`${path}: schemaVersion must be 1`);
  return file.values.map((recording) => {
    let source: unknown = JSON.parse(readFileSync(resolve(REPOSITORY_ROOT, recording.source.path), "utf8"));
    for (const selector of recording.source.select ?? []) {
      const list = valueAt(source, selector.array, recording.id);
      if (!Array.isArray(list)) throw new Error(`${recording.id}: selector ${selector.array} does not name an array`);
      const hasMatch = "match" in selector;
      const hasEquals = "equals" in selector;
      if (hasMatch === hasEquals) throw new Error(`${recording.id}: selector ${selector.array} needs exactly one identity`);
      let matches: unknown[];
      if ("match" in selector) {
        const match = selector.match;
        if (typeof match !== "object" || match === null || Array.isArray(match) || Object.keys(match).length === 0) {
          throw new Error(`${recording.id}: selector ${selector.array} needs a nonempty identity`);
        }
        matches = list.filter((item: unknown) => typeof item === "object" && item !== null && !Array.isArray(item) &&
          Object.entries(match).every(([key, value]) => Object.hasOwn(item, key) && isDeepStrictEqual(Reflect.get(item, key), value)));
      } else {
        matches = list.filter((item: unknown) => isDeepStrictEqual(item, selector.equals));
      }
      if (matches.length !== 1) throw new Error(`${recording.id}: selector ${selector.array} matched ${matches.length} entries`);
      source = matches[0];
    }
    const actual = valueAt(source, recording.source.pointer, recording.id);
    const found = actual !== MISSING;
    return { id: recording.id, ok: found && isDeepStrictEqual(actual, recording.value), actual: found ? actual : undefined };
  });
}

function matches(route: WireRoute, request: FakeRequest): boolean {
  if (route.method.toUpperCase() !== request.method || route.host !== request.url.host) return false;
  if (typeof route.path === "string") return route.path === request.url.pathname;
  route.path.lastIndex = 0;
  return route.path.test(request.url.pathname);
}

async function respond(route: WireRoute, request: FakeRequest, fault: Fault | undefined): Promise<Response> {
  if (fault === undefined) return route.handle(request);
  switch (fault.kind) {
    case "network_before_accept":
      throw new TypeError("fetch failed");
    case "network_after_accept":
      await route.handle(request);
      throw new TypeError("fetch failed");
    case "malformed_body": {
      const answered = await route.handle(request);
      return new Response('{"code": 200, "data": {', { status: answered.status, headers: answered.headers });
    }
    case "status": {
      const headers = new Headers(fault.headers);
      if (fault.body === undefined) return new Response(null, { status: fault.status, headers });
      if (typeof fault.body === "string") return new Response(fault.body, { status: fault.status, headers });
      if (fault.body instanceof Uint8Array) return new Response(new Uint8Array(fault.body), { status: fault.status, headers });
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
      return new Response(JSON.stringify(fault.body), { status: fault.status, headers });
    }
  }
}

async function readRequest(input: string | URL | Request, init: RequestInit | undefined): Promise<ReadRequest> {
  const fromRequest = input instanceof Request ? input : null;
  const url = new URL(fromRequest === null ? String(input) : fromRequest.url);
  const method = (init?.method ?? fromRequest?.method ?? "GET").toUpperCase();
  const headers = new Headers(fromRequest?.headers);
  if (init?.headers !== undefined) {
    new Headers(init.headers).forEach((value, name) => headers.set(name, value));
  }
  const rawBody = init?.body !== undefined ? init.body : fromRequest?.body ? await fromRequest.clone().arrayBuffer() : null;
  const payload = await payloadOf(rawBody);
  const headerValues = headerRecord(headers);
  const request: FakeRequest = {
    method,
    url,
    headers: headerValues,
    body: payload.bytes,
    json: jsonOf(headerValues, payload.bytes),
    formFields: payload.formFields,
    form: payload.form,
  };
  return { request, digest: payload.digest };
}

function recordRequest(request: FakeRequest, digest: string | null): RecordedRequest {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) headers[name] = CREDENTIAL_HEADERS[name] === true ? REDACTED : value;
  const recorded: RecordedRequest = { method: request.method, url: request.url.href, headers, bodySha256: digest };
  if (request.json !== undefined) recorded.json = request.json;
  if (request.formFields !== null) recorded.formFields = { ...request.formFields };
  return recorded;
}

async function payloadOf(body: unknown): Promise<Payload> {
  if (body === undefined || body === null) return { bytes: null, digest: null, formFields: null, form: null };
  if (body instanceof FormData) return formPayload(body);
  const bytes = await bytesOf(body);
  const formFields = body instanceof URLSearchParams ? Object.fromEntries(body) : null;
  return { bytes, digest: digestOf(bytes), formFields, form: null };
}

async function formPayload(form: FormData): Promise<Payload> {
  const formFields: Record<string, string> = {};
  const lines: string[] = [];
  const entries: [string, FormDataEntryValue][] = [];
  form.forEach((value, name) => entries.push([name, value]));
  for (const [name, value] of entries) {
    if (typeof value === "string") {
      formFields[name] = value;
      lines.push(`field ${JSON.stringify(name)} ${JSON.stringify(value)}`);
    } else {
      formFields[name] = `<file ${value.name}>`;
      const fileDigest = digestOf(new Uint8Array(await value.arrayBuffer()));
      lines.push(`file ${JSON.stringify(name)} ${JSON.stringify(value.name)} ${fileDigest}`);
    }
  }
  return { bytes: null, digest: digestOf(encoder.encode(lines.join("\n"))), formFields, form };
}

async function bytesOf(body: unknown): Promise<Uint8Array> {
  if (typeof body === "string") return encoder.encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  if (body instanceof URLSearchParams) return encoder.encode(body.toString());
  throw new Error("wire fake cannot record this request body");
}

function digestOf(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function jsonOf(headers: Readonly<Record<string, string>>, bytes: Uint8Array | null): unknown {
  if (bytes === null) return undefined;
  const text = new TextDecoder().decode(bytes);
  const declared = (headers["content-type"] ?? "").includes("application/json");
  if (!declared && !/^\s*[{[]/.test(text)) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function headerRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    out[name] = value;
  });
  return out;
}

/** RFC 6901 pointer lookup. Returns MISSING when the pointer names nothing in the document. */
function valueAt(document: unknown, pointer: string, recordingId: string): unknown {
  if (pointer === "") return document;
  if (!pointer.startsWith("/")) throw new Error(`${recordingId}: invalid JSON pointer ${pointer}`);
  let current: unknown = document;
  for (const segment of pointer.slice(1).split("/")) {
    const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
    if (Array.isArray(current)) {
      throw new Error(`${recordingId}: positional array access is forbidden in pointer ${pointer}`);
    } else if (typeof current === "object" && current !== null && Object.hasOwn(current, key)) {
      current = Reflect.get(current, key);
    } else {
      return MISSING;
    }
  }
  return current;
}
