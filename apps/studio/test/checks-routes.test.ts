import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { request as nodeRequest, type IncomingMessage } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { createGeminiWireFake, GEMINI_FAKE_API_KEY, GEMINI_HOST } from "../../../packages/providers/test/wire-fakes/gemini.ts";
import { commissionStudioProduction } from "../../../packages/pipeline/src/hosted/studio/production.ts";
import { productionBudgetPath } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { CHECKS_BUDGET_SPENT, CHECKS_BUDGET_UNSET } from "../../../packages/pipeline/src/hosted/studio/checks-budget.ts";
import { ensureStudioChecks, STUDIO_CHECKS_PRODUCTION_ID } from "../../../packages/pipeline/src/hosted/studio/library.ts";
import { operationClassSettingsPath } from "../../../packages/pipeline/src/hosted/operation-class-settings.ts";
import { f3Policy } from "../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { createVendorFetchGuard } from "../server/deps.ts";
import { studioVault } from "../server/vault.ts";
import type { StudioMeasurePort } from "../../../packages/pipeline/src/hosted/studio/instruments/media/port.ts";
import { createStudioServer } from "../server/app.ts";
import { createStudioChecksStore } from "../server/checks-store.ts";
import { checksRoutes } from "../server/routes/checks.ts";
import { relyingPartyOf } from "../server/passkeys.ts";
import { ACCOUNT, OTHER_ACCOUNT, browserSession, enroll, wire } from "./browser-acts.ts";
import { SoftwareAuthenticator } from "./software-authenticator.ts";
import { closeServer, listenLoopback, loopbackRequest, testDeps } from "./support.ts";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
const bytes = new TextEncoder().encode("example");
const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const path = "/api/studio/checks/still-decode-dimensions/image";

async function fixture(beforeMeasure?: () => Promise<void>) {
 const dir = await mkdtemp(join(tmpdir(), "checks-http-")); dirs.push(dir);
 const provenance = { class: "recorded", decision: "accepted", decidedBy: "assistant", decidedAt: "2026-11-12T12:00:00Z", why: "wrong size", source: { path: "record", sha256: digest, locator: "one" } };
 const control = (id: string, bad: boolean) => ({ id, label: id, check: "decodes", expect: bad ? "not_pass" : "pass", ...(bad ? { reason: "wrong_size" } : {}), subject: { kind: "still", media: [{ role: "still", sha256: digest, mediaType: "image/png", bytes: bytes.length }] }, input: { bad }, where: null, provenance });
 await writeFile(join(dir, "still-decode-dimensions.image.json"), JSON.stringify({ schemaVersion: 1, instrument: "still-decode-dimensions", medium: "image", kind: "measurement", controls: [control("good", false), control("bad", true)], absent: [] }));
 const db = new MemoryStateDatabase();
 await db.transaction(async tx => { tx.create(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: "owner@example.test", createdAt: 1 }); tx.create(`studioAccounts/${OTHER_ACCOUNT}`, { format: "studio-account-v1", email: "other@example.test", createdAt: 1 }); });
 const store = createStudioChecksStore({ db, bucket: "checks-test", driver: new MemoryGcsStorageDriver(), cacheDir: join(dir, "cache"), candidatesDir: dir, confirmers: { schemaVersion: 1, confirmers: ["owner@example.test"] } });
 const measure: StudioMeasurePort = { async measure(request) { await beforeMeasure?.(); const bad = typeof request.subject.input === "object" && request.subject.input !== null && !Array.isArray(request.subject.input) && request.subject.input.bad === true; return { checks: [{ check: "decodes", result: bad ? "fail" : "pass", reasons: bad ? ["wrong_size"] : [], measured: { command: [], input: [], sha256: digest, values: {}, ran: "2026-11-12T00:00:00Z", tool: "test", toolVersion: "1", read: null } }] }; } };
 const deps = testDeps({ db, checks: { store, measure } });
 let account = ACCOUNT;
 const session = () => browserSession(account, deps.clock.now());
 const server = createStudioServer(deps, [checksRoutes(session)]);
 const port = await listenLoopback(server);
 async function request(method: string, url: string, body?: Uint8Array, headers: Record<string, string> = {}) {
  return loopbackRequest(port, { method, path: url, body, headers: { origin: deps.config.publicOrigin, "x-csrf-token": session().csrfToken, ...headers } });
 }
 return { db, deps, store, request, server, port, setAccount: (id: string) => { account = id; }, close: async () => { await closeServer(server); await store.dispose(); } };
}
const json = (value: unknown) => Buffer.from(JSON.stringify(value));

test("every checks route is hidden from a non-confirmer", async () => {
 const f = await fixture(); f.setAccount(OTHER_ACCOUNT);
 try {
  for (const [method, url, body] of [["GET", "/api/studio/checks"], ["GET", path], ["GET", `/api/studio/checks/files/sha256/${digest.slice(7)}`], ["PUT", `/api/studio/checks/files/sha256/${digest.slice(7)}`, bytes], ["POST", `${path}/runs`, json({})], ["POST", `${path}/calls/prepare`, json({})], ["POST", `${path}/calls/record`, json({})]] as const) {
   const response = await f.request(method, url, body);
   expect(response.status, `${method} ${url}`).toBe(404);
   expect(JSON.parse(response.body)).toEqual({ error: "not_found" });
  }
 } finally { await f.close(); }
});

test("a non-confirmer is refused before an oversized upload body is consumed", async () => {
 const f = await fixture(); f.setAccount(OTHER_ACCOUNT);
 let incoming: IncomingMessage | undefined;
 f.server.prependListener("request", req => { incoming = req; });
 try {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const req = nodeRequest({ host: "127.0.0.1", port: f.port, path: `/api/studio/checks/files/sha256/${digest.slice(7)}`, method: "PUT", headers: { "content-length": String(256 * 1024 * 1024 + 1), origin: f.deps.config.publicOrigin, "x-csrf-token": browserSession(OTHER_ACCOUNT, f.deps.clock.now()).csrfToken }, agent: false }, res => {
   res.resume(); res.once("end", () => resolve(res.statusCode ?? 0));
  });
  // This socket liveness test must fail rather than wait forever when the server reads the unsent body.
  req.setTimeout(1500, () => { req.destroy(); reject(new Error("the server waited for the upload body")); });
  req.once("error", reject);
  req.flushHeaders();
  const result = await promise;
  expect(result).toBe(404);
  expect(incoming?.listenerCount("data")).toBe(0);
 } finally { await f.close(); }
});

test("upload, measured run and passkey accept bind both example counts", async () => {
 const f = await fixture();
 try {
  const rp = relyingPartyOf(f.deps.config); const auth = new SoftwareAuthenticator();
  await enroll(f.db, rp, auth, ACCOUNT, f.deps.clock);
  expect((await f.request("PUT", `/api/studio/checks/files/sha256/${"a".repeat(64)}`, bytes)).status).toBe(409);
  expect((await f.request("PUT", `/api/studio/checks/files/sha256/${digest.slice(7)}`, bytes, { "x-csrf-token": "wrong" })).status).toBe(403);
  expect((await f.request("GET", "/api/studio/checks", undefined, { authorization: "Bearer untrusted" })).status).toBe(401);
  expect((await f.request("PUT", `/api/studio/checks/files/sha256/${digest.slice(7)}`, new TextEncoder().encode("wrong"))).status).toBe(400);
  expect((await f.request("PUT", `/api/studio/checks/files/sha256/${digest.slice(7)}`, bytes)).status).toBe(200);
  const view = JSON.parse((await f.request("GET", path)).body) as { viewDigest: string };
  expect((await f.request("POST", `${path}/runs`, json({ viewDigest: view.viewDigest }))).status).toBe(200);
  const after = JSON.parse((await f.request("GET", path)).body) as { viewDigest: string; actions: { accept: { enabled: boolean } } };
  expect(after.actions.accept.enabled).toBe(true);
  const prepared = await f.request("POST", `${path}/calls/prepare`, json({ viewDigest: after.viewDigest, call: "accept", note: null }));
  expect(prepared.status).toBe(200);
  const challenge = JSON.parse(prepared.body) as { challengeId: string; webAuthnChallenge: string };
  const assertion = auth.assert({ challenge: challenge.webAuthnChallenge, rpId: rp.id, origin: rp.origin });
  const accepted = await f.request("POST", `${path}/calls/record`, json({ challengeId: challenge.challengeId, response: wire(assertion) }));
  expect(accepted.status).toBe(200);
  expect((await f.request("POST", `${path}/calls/record`, json({ challengeId: challenge.challengeId, response: wire(assertion) }))).status).toBe(409);
  const callId = (JSON.parse(accepted.body) as { callId: string }).callId;
  const stored = await f.db.get(`studioChecks/still-decode-dimensions~image/calls/${Buffer.from(callId).toString("base64url")}`);
  expect(stored).toMatchObject({ call: "accept", goodCount: 1, badCount: 1 });
 } finally { await f.close(); }
});

test("a running request is visible to concurrent readers", async () => {
 const started = Promise.withResolvers<void>(); const finish = Promise.withResolvers<void>();
 const f = await fixture(async () => { started.resolve(); await finish.promise; });
 try {
  await f.request("PUT", `/api/studio/checks/files/sha256/${digest.slice(7)}`, bytes);
  const before = JSON.parse((await f.request("GET", path)).body) as { viewDigest: string };
  const pending = f.request("POST", `${path}/runs`, json({ viewDigest: before.viewDigest }));
  await Promise.race([started.promise, pending.then(() => { throw new Error("checks request returned before measurement started"); })]);
  const during = JSON.parse((await f.request("GET", path)).body);
  expect(during.word).toBe("In progress");
  expect(during.actions.run.enabled).toBe(false);
  finish.resolve();
  expect((await pending).status).toBe(200);
  expect(JSON.parse((await f.request("GET", path)).body).word).toBe("Waiting for you");
 } finally { finish.resolve(); await f.close(); }
});

test("a registry read quotes and spends against the Checks budget on the fake provider", async () => {
 const dir = await mkdtemp(join(tmpdir(), "checks-read-http-")); dirs.push(dir);
 const provenance = { class: "recorded", decision: "accepted", decidedBy: "assistant", decidedAt: "2026-11-12T12:00:00Z", why: "reason", source: { path: "record", sha256: digest, locator: "one" } };
 const example = (id: string, bad: boolean) => ({ id, label: id, check: "text", expect: bad ? "not_pass" : "pass", ...(bad ? { reason: "text_present" } : {}), subject: { kind: "still", media: [{ role: "still", sha256: digest, mediaType: "image/png", bytes: bytes.length }] }, input: { forbidText: true }, where: null, provenance });
 await writeFile(join(dir, "still-forbidden-text.image.json"), JSON.stringify({ schemaVersion: 1, instrument: "still-forbidden-text", medium: "image", kind: "read", controls: [example("good", false), example("bad", true)], absent: [] }));
 const db = new MemoryStateDatabase();
 const clock = { now: () => Date.parse("2026-11-12T12:00:00Z") };
 let n = 0;
 const goodFake = createGeminiWireFake({ answerText: JSON.stringify({ classification: "none", confidence: 1, explanation: "visible" }) });
 const badFake = createGeminiWireFake({ answerText: JSON.stringify({ classification: "pseudo_text", confidence: 1, explanation: "visible" }) });
 const guard = createVendorFetchGuard([{ host: GEMINI_HOST, fetch: (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  return url.includes(":generateContent") && n++ > 0 ? badFake.fetch(input, init) : goodFake.fetch(input, init);
 } }]);
 const store = createStudioChecksStore({ db, bucket: "checks-test", driver: new MemoryGcsStorageDriver(), cacheDir: join(dir, "cache"), candidatesDir: dir, confirmers: { schemaVersion: 1, confirmers: ["owner@example.test"] } });
 const deps = testDeps({ db, clock, vendorFetch: guard.fetch, checks: { store, measure: { measure: async () => ({ unavailable: "not used" }) } } });
 const session = () => browserSession(ACCOUNT, clock.now());
 await db.transaction(async tx => tx.create(`studioAccounts/${ACCOUNT}`, { format: "studio-account-v1", email: "owner@example.test", createdAt: 1 }));
 await studioVault(deps).save({ accountId: ACCOUNT }, "gemini", GEMINI_FAKE_API_KEY);
 const model = { provider: "gemini", model: "gemini-3.5-flash-lite" };
await ensureStudioChecks(db, ACCOUNT);
await db.transaction(async tx => { tx.create(productionBudgetPath(ACCOUNT, STUDIO_CHECKS_PRODUCTION_ID), { limitMicros: 100_000_000, reservedMicros: 0, spentMicros: 0, breached: false, revision: 1 }); });
await db.transaction(async tx => { tx.create(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 1, classes: { "gate-instrument": { maxOperationMicroUsd: 100_000_000 } } }); });
 const server = createStudioServer(deps, [checksRoutes(session)]); const port = await listenLoopback(server);
 const request = (method: string, url: string, body?: Uint8Array) => loopbackRequest(port, { method, path: url, body, headers: { origin: deps.config.publicOrigin, "x-csrf-token": session().csrfToken } });
 const readPath = "/api/studio/checks/still-forbidden-text/image";
 try {
  const rp = relyingPartyOf(deps.config); const auth = new SoftwareAuthenticator(); await enroll(db, rp, auth, ACCOUNT, clock);
  expect((await request("PUT", `/api/studio/checks/files/sha256/${digest.slice(7)}`, bytes)).status).toBe(200);
const page = JSON.parse((await request("GET", readPath)).body) as { viewDigest: string; actions: { judge: { enabled: boolean; budgetLine: string | null } } };
expect(page.actions.judge.enabled).toBe(true);
expect(page.actions.judge.budgetLine).toBe("Checks budget: $100.00, $100.00 left.");
expect((await request("POST", `${readPath}/runs`, json({ viewDigest: page.viewDigest, judge: true, productionId: "not-owned" }))).status).toBe(400);
expect(guard.served()).toBe(0);
// The Checks budget gates the judge read: unset, then spent, each refused before any provider request.
await db.transaction(async tx => tx.delete(productionBudgetPath(ACCOUNT, STUDIO_CHECKS_PRODUCTION_ID)));
const unset = JSON.parse((await request("GET", readPath)).body) as { viewDigest: string; actions: { judge: { enabled: boolean; disabledLine: string | null } } };
expect(unset.actions.judge).toMatchObject({ enabled: false, disabledLine: CHECKS_BUDGET_UNSET });
const refusedUnset = await request("POST", `${readPath}/runs`, json({ viewDigest: unset.viewDigest, judge: true }));
expect(refusedUnset.status).toBe(409);
expect(JSON.parse(refusedUnset.body)).toEqual({ error: "checks_budget_unset", line: CHECKS_BUDGET_UNSET });
await db.transaction(async tx => tx.create(productionBudgetPath(ACCOUNT, STUDIO_CHECKS_PRODUCTION_ID), { limitMicros: 100_000_000, reservedMicros: 0, spentMicros: 100_000_000, breached: false, revision: 1 }));
const spent = JSON.parse((await request("GET", readPath)).body) as { viewDigest: string; actions: { judge: { enabled: boolean; disabledLine: string | null } } };
expect(spent.actions.judge).toMatchObject({ enabled: false, disabledLine: CHECKS_BUDGET_SPENT });
const refusedSpent = await request("POST", `${readPath}/runs`, json({ viewDigest: spent.viewDigest, judge: true }));
expect(refusedSpent.status).toBe(409);
expect(JSON.parse(refusedSpent.body)).toEqual({ error: "checks_budget_spent", line: CHECKS_BUDGET_SPENT });
expect(guard.served()).toBe(0);
await db.transaction(async tx => tx.set(productionBudgetPath(ACCOUNT, STUDIO_CHECKS_PRODUCTION_ID), { limitMicros: 100_000_000, reservedMicros: 0, spentMicros: 0, breached: false, revision: 1 }));
const ready = JSON.parse((await request("GET", readPath)).body) as { viewDigest: string };
const response = await request("POST", `${readPath}/runs`, json({ viewDigest: ready.viewDigest, judge: true }));
  expect(response.status).toBe(200);
  expect(goodFake.generations.length + badFake.generations.length).toBe(2);
  const after = JSON.parse((await request("GET", readPath)).body) as { viewDigest: string; actions: { accept: { enabled: boolean } } };
  expect(after.actions.accept.enabled).toBe(true);
  const prepared = await request("POST", `${readPath}/calls/prepare`, json({ viewDigest: after.viewDigest, call: "accept", note: null }));
  expect(prepared.status).toBe(200);
  const challenge = JSON.parse(prepared.body) as { challengeId: string; webAuthnChallenge: string };
  const assertion = auth.assert({ challenge: challenge.webAuthnChallenge, rpId: rp.id, origin: rp.origin });
  expect((await request("POST", `${readPath}/calls/record`, json({ challengeId: challenge.challengeId, response: wire(assertion) }))).status).toBe(200);
 } finally { await closeServer(server); await store.dispose(); }
});

test("the confirmer sets the Checks budget with a passkey, and a member learns nothing of it", async () => {
 const f = await fixture();
 try {
  const rp = relyingPartyOf(f.deps.config); const auth = new SoftwareAuthenticator();
  await enroll(f.db, rp, auth, ACCOUNT, f.deps.clock);
  f.setAccount(OTHER_ACCOUNT);
  expect((await f.request("POST", "/api/studio/checks/budget/options", json({ checksBudgetMicros: 50_000_000 }))).status).toBe(404);
  expect((await f.request("POST", "/api/studio/checks/budget", json({ challengeId: "unknown", response: {} }))).status).toBe(404);
  expect(await f.db.get(productionBudgetPath(ACCOUNT, STUDIO_CHECKS_PRODUCTION_ID))).toBeNull();
  f.setAccount(ACCOUNT);
  const prepared = await f.request("POST", "/api/studio/checks/budget/options", json({ checksBudgetMicros: 50_000_000 }));
  expect(prepared.status).toBe(200);
  const challenge = JSON.parse(prepared.body) as { challengeId: string; webAuthnChallenge: string };
  const assertion = auth.assert({ challenge: challenge.webAuthnChallenge, rpId: rp.id, origin: rp.origin });
  const recorded = await f.request("POST", "/api/studio/checks/budget", json({ challengeId: challenge.challengeId, response: wire(assertion) }));
  expect(recorded.status).toBe(200);
  expect(JSON.parse(recorded.body)).toMatchObject({ kind: "set_checks_budget" });
  expect(await f.db.get(productionBudgetPath(ACCOUNT, STUDIO_CHECKS_PRODUCTION_ID))).toMatchObject({ limitMicros: 50_000_000, reservedMicros: 0, spentMicros: 0, breached: false });
  const view = JSON.parse((await f.request("GET", "/api/studio/checks")).body) as { budget: unknown };
  expect(view.budget).toEqual({ set: true, limitMicros: 50_000_000, ceilingLine: "Checks budget: $50.00.", spentLine: "$0.00 spent, $50.00 left." });
  expect((await f.request("POST", "/api/studio/checks/budget", json({ challengeId: challenge.challengeId, response: wire(assertion) }))).status).not.toBe(200);
 } finally { await f.close(); }
});

test("a Checks budget below what is already committed is refused and nothing is written", async () => {
 const f = await fixture();
 try {
  const rp = relyingPartyOf(f.deps.config); const auth = new SoftwareAuthenticator();
  await enroll(f.db, rp, auth, ACCOUNT, f.deps.clock);
  await f.db.transaction(async tx => tx.create(productionBudgetPath(ACCOUNT, STUDIO_CHECKS_PRODUCTION_ID), { limitMicros: 40_000_000, reservedMicros: 0, spentMicros: 30_000_000, breached: false, revision: 1 }));
  expect((await f.request("POST", "/api/studio/checks/budget/options", json({ checksBudgetMicros: 10_000_000 }))).status).toBe(409);
  expect(await f.db.get(productionBudgetPath(ACCOUNT, STUDIO_CHECKS_PRODUCTION_ID))).toMatchObject({ limitMicros: 40_000_000, spentMicros: 30_000_000 });
 } finally { await f.close(); }
});
