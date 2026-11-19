import { afterEach, describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { storedText } from "./browser-acts.ts";
import type { StudioLocalStack } from "../server/local-stack.ts";
import {
 enrollPasskey,
 jsonOf,
 LISTED,
 LITERAL_TEXT,
 readyProduction,
 requestChange,
 send,
 signIn,
 startChangeStack,
 textOf,
 type Session,
} from "./integration-change-support.ts";
import type { SoftwareAuthenticator } from "./software-authenticator.ts";

/**
 * The Change routes of M2 (Phase D) on the production table, over the local stack. Each refusal is checked for its status
 * and code, and for the write it leaves: a refused request writes nothing.
 */

interface Started {
 readonly stack: StudioLocalStack;
 readonly db: MemoryStateDatabase;
}

const started: StudioLocalStack[] = [];

afterEach(async () => {
 for (const stack of started.splice(0)) await stack.close();
});

async function start(accounts: readonly string[]): Promise<Started> {
 const db = new MemoryStateDatabase();
 const stack = await startChangeStack({ db, accounts });
 started.push(stack);
 return { stack, db };
}

/** A proposal the owner has requested, over the production with both keys and the limits set. */
async function proposalFor(stack: StudioLocalStack, session: Session, auth: SoftwareAuthenticator, token: string): Promise<{ productionId: string; proposalId: string }> {
 const productionId = await readyProduction(stack, session, auth, token);
 const requested = await requestChange(stack, session, productionId, "script", 1, LITERAL_TEXT);
 expect(requested.status).toBe(200);
 return { productionId, proposalId: textOf(requested, "proposalId") };
}

describe("the change routes need a session, the Origin and the CSRF token", () => {
 test("no session answers 401 on every change route", async () => {
  const { stack } = await start([LISTED]);
  const session = await signIn(stack, LISTED);
  const auth = await enrollPasskey(stack, session);
  const { productionId, proposalId } = await proposalFor(stack, session, auth, "route-401");
  const base = `/api/studio/productions/${productionId}`;

  const routes: readonly { method: string; path: string; json?: unknown }[] = [
   { method: "POST", path: `${base}/changes`, json: { artifactId: "script", baseRevision: 1, text: LITERAL_TEXT } },
   { method: "GET", path: `${base}/proposals/${proposalId}` },
   { method: "POST", path: `${base}/proposals/${proposalId}/accept`, json: {} },
   { method: "POST", path: `${base}/proposals/${proposalId}/reject`, json: {} },
  ];
  for (const route of routes) {
   const reply = await send(stack, route.method, route.path, { json: route.json });
   expect(reply.status).toBe(401);
   expect(jsonOf(reply)).toEqual({ error: "unauthenticated" });
  }
 });

 test("a wrong Origin is refused before the body is read, and nothing is written", async () => {
  const { stack, db } = await start([LISTED]);
  const session = await signIn(stack, LISTED);
  const auth = await enrollPasskey(stack, session);
  const { productionId, proposalId } = await proposalFor(stack, session, auth, "route-origin");
  const before = storedText(db);

  const changed = await send(stack, "POST", `/api/studio/productions/${productionId}/changes`, { ...session, origin: "https://evil.example", json: { artifactId: "script", baseRevision: 1, text: LITERAL_TEXT } });
  expect(changed.status).toBe(403);
  expect(jsonOf(changed)).toEqual({ error: "origin_refused" });
  const accepted = await send(stack, "POST", `/api/studio/productions/${productionId}/proposals/${proposalId}/accept`, { ...session, origin: "https://evil.example", json: {} });
  expect(accepted.status).toBe(403);
  expect(storedText(db)).toBe(before);
 });

 test("a wrong CSRF token is refused, and nothing is written", async () => {
  const { stack, db } = await start([LISTED]);
  const session = await signIn(stack, LISTED);
  const auth = await enrollPasskey(stack, session);
  const { productionId, proposalId } = await proposalFor(stack, session, auth, "route-csrf");
  const before = storedText(db);

  const rejected = await send(stack, "POST", `/api/studio/productions/${productionId}/proposals/${proposalId}/reject`, { ...session, csrf: "not-the-token", json: { reason: "no" } });
  expect(rejected.status).toBe(403);
  expect(jsonOf(rejected)).toEqual({ error: "csrf_refused" });
  expect(storedText(db)).toBe(before);
 });
});

describe("a change request is validated before it reaches the interpreter", () => {
 test("a body that is not a change request answers 400 and is never interpreted", async () => {
  const { stack } = await start([LISTED]);
  const session = await signIn(stack, LISTED);
  const auth = await enrollPasskey(stack, session);
  const productionId = await readyProduction(stack, session, auth, "route-body");
  const path = `/api/studio/productions/${productionId}/changes`;
  const priorVendorRequests = stack.vendor.text();
  const bodies: readonly unknown[] = [
   { stageId: "pages", artifactId: "script", baseRevision: "1", text: LITERAL_TEXT },
   { stageId: "pages", artifactId: "script", baseRevision: -1, text: LITERAL_TEXT },
   { stageId: "pages", artifactId: "script", baseRevision: 1.5, text: LITERAL_TEXT },
   { stageId: "pages", artifactId: "script", baseRevision: 1 },
   { stageId: "pages", artifactId: "", baseRevision: 1, text: LITERAL_TEXT },
   { stageId: "pages", artifactId: "script", baseRevision: 1, text: "" },
   { artifactId: "script", baseRevision: 1, text: LITERAL_TEXT },
   ["script", 1, LITERAL_TEXT],
  ];
  for (const json of bodies) {
   const reply = await send(stack, "POST", path, { ...session, json });
   expect(reply.status).toBe(400);
   expect(jsonOf(reply)).toEqual({ error: "invalid_body" });
  }
  expect(stack.vendor.text()).toBe(priorVendorRequests);
 });

 test("a production id that is not an id, or one that is missing, answers 404", async () => {
  const { stack } = await start([LISTED]);
  const session = await signIn(stack, LISTED);
  const body = { artifactId: "script", baseRevision: 1, text: LITERAL_TEXT };
  for (const id of ["studio-missing", "bad.id"]) {
   const reply = await send(stack, "POST", `/api/studio/productions/${id}/changes`, { ...session, json: body });
   expect(reply.status).toBe(404);
   expect(jsonOf(reply)).toEqual({ error: "not_found" });
  }
 });

 test("a proposal id that is not stored answers 404 on each route", async () => {
  const { stack } = await start([LISTED]);
  const session = await signIn(stack, LISTED);
  const auth = await enrollPasskey(stack, session);
  const productionId = await readyProduction(stack, session, auth, "route-proposal");
  const base = `/api/studio/productions/${productionId}/proposals/prop_missing`;
  const view = await send(stack, "GET", base, { cookie: session.cookie });
  expect(view.status).toBe(404);
  expect(jsonOf(view)).toEqual({ error: "not_found" });
  const accepted = await send(stack, "POST", `${base}/accept`, { ...session, json: {} });
  expect(accepted.status).toBe(404);
  const rejected = await send(stack, "POST", `${base}/reject`, { ...session, json: {} });
  expect(rejected.status).toBe(404);
 });

 test("a reading or a reason that is not a string is refused before a decision is read", async () => {
  const { stack } = await start([LISTED]);
  const session = await signIn(stack, LISTED);
  const auth = await enrollPasskey(stack, session);
  const { productionId, proposalId } = await proposalFor(stack, session, auth, "route-reading");
  const base = `/api/studio/productions/${productionId}/proposals/${proposalId}`;
  const reading = await send(stack, "POST", `${base}/accept`, { ...session, json: { readingId: 7 } });
  expect(reading.status).toBe(400);
  const reason = await send(stack, "POST", `${base}/reject`, { ...session, json: { reason: 7 } });
  expect(reason.status).toBe(400);
 });
});

describe("a decided proposal stays decided", () => {
 test("a rejected proposal answers its decision and cannot be accepted", async () => {
  const { stack } = await start([LISTED]);
  const session = await signIn(stack, LISTED);
  const auth = await enrollPasskey(stack, session);
  const { productionId, proposalId } = await proposalFor(stack, session, auth, "route-reject");
  const base = `/api/studio/productions/${productionId}/proposals/${proposalId}`;

  const rejected = await send(stack, "POST", `${base}/reject`, { ...session, json: { reason: "not this line" } });
  expect(rejected.status).toBe(200);
  expect(jsonOf(rejected)).toEqual({ proposalId, outcome: "rejected" });

  const accepted = await send(stack, "POST", `${base}/accept`, { ...session, json: {} });
  expect(accepted.status).toBe(403);
  expect(jsonOf(accepted)).toEqual({ error: "not_permitted" });
  const again = await send(stack, "POST", `${base}/reject`, { ...session, json: {} });
  expect(again.status).toBe(200);
 });
});
