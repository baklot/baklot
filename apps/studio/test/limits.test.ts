import { describe, expect, test } from "bun:test";
import { BudgetRepository, legacyAccountBudgetPath, type Budget } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { operationClassSettingsPath } from "../../../packages/pipeline/src/hosted/operation-class-settings.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath, type StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { INTERPRETATION_CLASS, PAGES_STATION } from "../../../packages/pipeline/src/hosted/studio/interpretation-availability.ts";
import { changeStudioOwnerRoster } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { initialStudioOwnerRoster, STUDIO_OWNER_ROSTER_PATH } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { STUDIO_ADMISSION, STUDIO_STATE_FORMAT } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { createStudioLibraryInTransaction, STUDIO_CHECKS_PRODUCTION_ID, STUDIO_LIBRARY_PRODUCTION_ID } from "../../../packages/pipeline/src/hosted/studio/library.ts";
import { ownerActChallengePath, ownerActConsumedPath } from "../../../packages/pipeline/src/hosted/studio/owner-act-paths.ts";
import { prepareOwnerAct, recordOwnerAct } from "../../../packages/pipeline/src/hosted/studio/owner-acts.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../../packages/pipeline/src/hosted/studio/production-index.ts";
import { STUDIO_ARCHIVED_FORMAT, studioArchivedPath } from "../../../packages/pipeline/src/hosted/studio/production-listing.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../../packages/pipeline/src/hosted/studio/title.ts";
import { OPERATION_CLASS_IDS } from "../../../packages/core/src/operation-classes.ts";
import { accountPath } from "../server/identity.ts";
import { parseLimitsForm, studioOwnerActOptions } from "../server/limits.ts";
import type { StudioLimitsView } from "../../../packages/pipeline/src/hosted/studio/limits-view.ts";
import { loadProviderCatalog } from "../../../packages/pipeline/src/hosted/provider-catalog.ts";
import { createStudioServer } from "../server/app.ts";
import { relyingPartyOf } from "../server/passkeys.ts";
import { loadSession, sessionPath } from "../server/session.ts";
import { limitsRoutes, studioLimitsViewRoute } from "../server/routes/limits.ts";
import type { PasskeyBrowserSession } from "../server/routes/passkeys.ts";
import type { StudioServerDeps } from "../server/deps.ts";
import { ACCOUNT, browserSession, enroll, get, manualClock, pathsWithPrefix, post, wire, type BrowserClient } from "./browser-acts.ts";
import { signIn, withServer } from "./agent-support.ts";
import { SoftwareAuthenticator } from "./software-authenticator.ts";
import { closeServer, listenLoopback, loopbackRequest, testDeps } from "./support.ts";

const PRODUCTION = "film_limits";
const START = 1_700_000_000_000;

const FORM = {
 productionId: PRODUCTION,
 productionBudgetMicros: 900,
 stageBudgets: { pages: 500 },
 caps: { "change-interpretation": 200 },
};

interface Prepared {
 readonly challengeId: string;
 readonly webAuthnChallenge: string;
 readonly expiresAt: number;
}

async function withLimitsRoutes<T>(deps: StudioServerDeps, sessionOf: () => PasskeyBrowserSession, run: (client: BrowserClient) => Promise<T>): Promise<T> {
 const server = createStudioServer(deps, [limitsRoutes(sessionOf)]);
 const port = await listenLoopback(server);
 try {
  return await run({ port, origin: deps.config.publicOrigin, session: sessionOf });
 } finally {
  await closeServer(server);
 }
}

async function commissionProduction(db: StateDatabase): Promise<void> {
 await db.transaction(async (tx) => {
  tx.create(accountPath(ACCOUNT), { format: "studio-account-v1", email: "limits@example.test", createdAt: START });
  tx.create(hostedProductionPath(ACCOUNT, PRODUCTION), { id: PRODUCTION, revision: 0, status: "active", state: { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT }, updatedAtMs: START });
 });
}

async function prepare(client: BrowserClient, form: unknown) {
 return post<Prepared>(client, "/account/limits/options", form);
}

async function record(client: BrowserClient, auth: SoftwareAuthenticator, rp: { id: string; origin: string }, prepared: Prepared) {
 const response = auth.assert({ challenge: prepared.webAuthnChallenge, rpId: rp.id, origin: rp.origin });
 return post<{ kind: string } | { error: string }>(client, "/account/limits", { challengeId: prepared.challengeId, response: wire(response) });
}

describe("limits (L81)", () => {
 test("a limits challenge prepared before archive cannot change the archived production and can be retried after restore", async () => {
  const db = new MemoryStateDatabase();
  const clock = manualClock(START);
  const deps = testDeps({ db, clock });
  const rp = relyingPartyOf(deps.config);
  const auth = new SoftwareAuthenticator();
  await enroll(db, rp, auth, ACCOUNT, clock);
  await commissionProduction(db);
  await withLimitsRoutes(deps, () => browserSession(ACCOUNT, clock.now()), async (client) => {
   const prepared = await prepare(client, FORM);
   expect(prepared.status).toBe(200);
   await db.transaction(async (tx) => {
    tx.set(studioArchivedPath(ACCOUNT), { format: STUDIO_ARCHIVED_FORMAT, productions: [{
     productionId: PRODUCTION, archivedAt: new Date(START).toISOString(), archivedBy: { kind: "person", accountId: ACCOUNT },
    }] });
   });
   const blocked = await record(client, auth, rp, prepared.body);
   expect(blocked.status).toBe(404);
   expect(blocked.body).toEqual({ error: "not_found" });
   expect(await new BudgetRepository(db, ACCOUNT).getProductionBudget(PRODUCTION)).toBeNull();
   expect(await db.get(ownerActConsumedPath(ACCOUNT, prepared.body.challengeId))).toBeNull();
   const cannotPrepare = await prepare(client, FORM);
   expect(cannotPrepare.status).toBe(404);
   await db.transaction(async (tx) => { tx.set(studioArchivedPath(ACCOUNT), { format: STUDIO_ARCHIVED_FORMAT, productions: [] }); });
   expect((await record(client, auth, rp, prepared.body)).status).toBe(200);
  });
 });
 test("the limits act sets the production, stage and cap limits in one transaction, or none, and no account budget", async () => {
  const db = new MemoryStateDatabase();
  const clock = manualClock(START);
  const deps = testDeps({ db, clock });
  const rp = relyingPartyOf(deps.config);
  const auth = new SoftwareAuthenticator();
  await enroll(db, rp, auth, ACCOUNT, clock);
  await commissionProduction(db);
  const budgets = new BudgetRepository(db, ACCOUNT);

  await withLimitsRoutes(deps, () => browserSession(ACCOUNT, clock.now()), async (client) => {
   const moved = await prepare(client, FORM);
   expect(moved.status).toBe(200);

   // The pages budget appears after the act was prepared: its state moved, so the act refuses and applies none of it.
   await budgets.createStationBudget(PRODUCTION, PAGES_STATION, 100);
   const refused = await record(client, auth, rp, moved.body);
   expect(refused.status).toBe(409);
   expect(refused.body).toEqual({ error: "moved" });
   expect(await db.get(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
   expect(await budgets.getProductionBudget(PRODUCTION)).toBeNull();
   expect(await budgets.getStationBudget(PRODUCTION, PAGES_STATION)).toEqual({ limitMicros: 100, reservedMicros: 0, spentMicros: 0, breached: false, revision: 0 });
   expect(await db.get(operationClassSettingsPath(ACCOUNT))).toBeNull();

   // Prepared again against the current state, all three targets apply together.
   const fresh = await prepare(client, FORM);
   const applied = await record(client, auth, rp, fresh.body);
   expect(applied.status).toBe(200);
   expect(applied.body).toMatchObject({ kind: "set_limit" });
   expect(await db.get(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
   expect(await budgets.getProductionBudget(PRODUCTION)).toEqual({ limitMicros: 900, reservedMicros: 0, spentMicros: 0, breached: false, revision: 1 });
   expect(await budgets.getStationBudget(PRODUCTION, PAGES_STATION)).toEqual({ limitMicros: 500, reservedMicros: 0, spentMicros: 0, breached: false, revision: 1 });
   expect(await db.get(operationClassSettingsPath(ACCOUNT))).toEqual({ schemaVersion: 1, revision: 1, classes: { [INTERPRETATION_CLASS]: { maxOperationMicroUsd: 200 } } });
  });
 });

 test("every limits route refuses an MCP bearer token before any session, body or store is read", async () => {
  const db = new MemoryStateDatabase();
  const clock = manualClock(START);
  const deps = testDeps({ db, clock });
  const rp = relyingPartyOf(deps.config);
  await enroll(db, rp, new SoftwareAuthenticator(), ACCOUNT, clock);
  await commissionProduction(db);
  const session = browserSession(ACCOUNT, clock.now());
  const routes: readonly { method: string; path: string; body?: unknown }[] = [
   { method: "POST", path: "/account/limits/options", body: FORM },
   { method: "POST", path: "/account/limits", body: { challengeId: "unknown", response: {} } },
  ];
  await withLimitsRoutes(deps, () => session, async (client) => {
   for (const route of routes) {
    const res = await loopbackRequest(client.port, {
     method: route.method,
     path: route.path,
     headers: { origin: client.origin, "x-csrf-token": session.csrfToken, "content-type": "application/json", authorization: "Bearer mcp-test-token-0002" },
     body: route.body === undefined ? undefined : Buffer.from(JSON.stringify(route.body)),
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "bearer_refused" });
   }
  });
  expect(await db.get(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
  expect(await db.get(operationClassSettingsPath(ACCOUNT))).toBeNull();
  expect(pathsWithPrefix(db, `hostedAccounts/`).filter((path) => path.includes("ownerAct"))).toEqual([]);
 });

 test("the limits form takes whole micros, and a cap of at least one, before any act is written", async () => {
  const db = new MemoryStateDatabase();
  const clock = manualClock(START);
  const deps = testDeps({ db, clock });
  const rp = relyingPartyOf(deps.config);
  await enroll(db, rp, new SoftwareAuthenticator(), ACCOUNT, clock);
  await commissionProduction(db);
  await withLimitsRoutes(deps, () => browserSession(ACCOUNT, clock.now()), async (client) => {
   for (const bad of [
    { ...FORM, productionBudgetMicros: 1.5 },
    { ...FORM, stageBudgets: { pages: -1 } },
    { ...FORM, caps: { "change-interpretation": 0 } },
    { ...FORM, caps: { "change-interpretation": "200" } },
   ]) {
    const reply = await post<{ error: string }>(client, "/account/limits/options", bad);
    expect(reply.status).toBe(400);
    expect(reply.body).toEqual({ error: "invalid_payload" });
   }
  });
  expect(await db.get(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
 });

 test("the retired account and shared library budgets, like any unknown field, are refused before a challenge", async () => {
  for (const field of ["accountBudgetMicros", "sharedLibraryBudgetMicros", "accountBudget"]) {
   for (const value of [1000, null]) expect(() => parseLimitsForm({ ...FORM, [field]: value })).toThrow(`unknown field ${field}`);
  }
  const db = new MemoryStateDatabase();
  const clock = manualClock(START);
  const deps = testDeps({ db, clock });
  await enroll(db, relyingPartyOf(deps.config), new SoftwareAuthenticator(), ACCOUNT, clock);
  await commissionProduction(db);
  await withLimitsRoutes(deps, () => browserSession(ACCOUNT, clock.now()), async (client) => {
   for (const form of [
    { ...FORM, accountBudgetMicros: 1000 }, { ...FORM, accountBudgetMicros: null }, { productionId: null, accountBudgetMicros: 1000 },
    { ...FORM, sharedLibraryBudgetMicros: 500 }, { productionId: null, sharedLibraryBudgetMicros: null, caps: { "shot-still": 10 } },
    { caps: { "shot-still": 10 }, budgetMicros: 10 },
   ]) {
    const reply = await post<{ error: string }>(client, "/account/limits/options", form);
    expect({ form, status: reply.status, body: reply.body }).toEqual({ form, status: 400, body: { error: "invalid_payload" } });
   }
  });
  expect(pathsWithPrefix(db, "hostedAccounts/").filter((path) => path.includes("ownerActChallenge"))).toEqual([]);
  expect(await db.get(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
  expect(await db.get(hostedProductionPath(ACCOUNT, STUDIO_LIBRARY_PRODUCTION_ID))).toBeNull();
  expect(await db.get(operationClassSettingsPath(ACCOUNT))).toBeNull();
 });
});

test("null or absent limits leave the other targets alone, including without a production", async () => {
 const db = new MemoryStateDatabase();
 const clock = manualClock(START);
 const deps = testDeps({ db, clock });
 const auth = new SoftwareAuthenticator();
 const rp = relyingPartyOf(deps.config);
 await enroll(db, rp, auth, ACCOUNT, clock);
 await commissionProduction(db);
 await withLimitsRoutes(deps, () => browserSession(ACCOUNT, clock.now()), async (client) => {
  const started = await prepare(client, {
   productionId: null, productionBudgetMicros: null, stageBudgets: { pages: null }, caps: { "shot-still": 250_000, "shot-video": null }
  });
  expect(started.status).toBe(200);
  const bad = await post<{ error: string }>(client, "/account/limits", { challengeId: started.body.challengeId, response: {} });
  expect(bad.status).toBe(403);
  expect(await db.get(ownerActConsumedPath(ACCOUNT, started.body.challengeId))).toBeNull();
  const applied = await record(client, auth, rp, started.body);
  expect(applied.status).toBe(200);
  expect(await new BudgetRepository(db, ACCOUNT).getProductionBudget(PRODUCTION)).toBeNull();
  expect(await db.get(operationClassSettingsPath(ACCOUNT))).toEqual({ schemaVersion: 1, revision: 1, classes: { "shot-still": { maxOperationMicroUsd: 250_000 } } });
  const second = await prepare(client, { caps: { "shot-video": 12 } });
  expect(second.status).toBe(200);
  expect((await record(client, auth, rp, second.body)).status).toBe(200);
  expect(await db.get(operationClassSettingsPath(ACCOUNT))).toEqual({
   schemaVersion: 1, revision: 2, classes: {
    "shot-still": { maxOperationMicroUsd: 250_000 }, "shot-video": { maxOperationMicroUsd: 12 },
   }
  });
  // Caps alone set no budget anywhere: no account record, and the shared library address is never made.
  expect(await db.get(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
  expect(await db.get(hostedProductionPath(ACCOUNT, STUDIO_LIBRARY_PRODUCTION_ID))).toBeNull();
 });
});

test("optional form rejects empty, invalid, unknown and productionless targets before creating a challenge", async () => {
 const db = new MemoryStateDatabase();
 const clock = manualClock(START);
 const deps = testDeps({ db, clock });
 await enroll(db, relyingPartyOf(deps.config), new SoftwareAuthenticator(), ACCOUNT, clock);
 await commissionProduction(db);
 await withLimitsRoutes(deps, () => browserSession(ACCOUNT, clock.now()), async (client) => {
  for (const form of [
   {}, { productionId: null, productionBudgetMicros: null, stageBudgets: { pages: null } },
   { productionBudgetMicros: 10 }, { stageBudgets: { pages: 10 } },
   { productionId: PRODUCTION, productionBudgetMicros: -1 }, { productionId: PRODUCTION, productionBudgetMicros: 0.5 },
   { productionId: PRODUCTION, productionBudgetMicros: Number.MAX_SAFE_INTEGER + 1 }, { productionId: PRODUCTION, productionBudgetMicros: "10" },
   { caps: { "shot-still": 0 } }, { caps: { bogus: 10 } },
   { productionId: PRODUCTION, stageBudgets: { bogus: 10 } }, { productionId: PRODUCTION, stageBudgets: { pages: -1 } },
  ]) {
   const reply = await post<{ error: string }>(client, "/account/limits/options", form);
   expect(reply.status).toBe(400);
   expect(reply.body).toEqual({ error: "invalid_payload" });
  }
 });
 expect(pathsWithPrefix(db, "hostedAccounts/").filter((path) => path.includes("ownerActChallenge"))).toEqual([]);
 expect(await db.get(hostedProductionPath(ACCOUNT, STUDIO_LIBRARY_PRODUCTION_ID))).toBeNull();
});

test("the production route table serves the limits view and retires the old reads", async () => {
 const db = new MemoryStateDatabase();
 const deps = testDeps({ db, clock: manualClock(START) });
 await commissionProduction(db);
 const session = await signIn(deps, ACCOUNT);
 await db.transaction(async (tx) => {
  tx.create(studioIndexPath(ACCOUNT), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: PRODUCTION, createdAt: new Date(START).toISOString() }] });
  tx.create(studioTitlePath(ACCOUNT, PRODUCTION), { format: STUDIO_TITLE_FORMAT, title: "A real production" });
 });
 const budget = new BudgetRepository(db, ACCOUNT);
 // An account budget record from before budgets were per production: the view ignores it.
 await db.transaction(async (tx) => {
  tx.create(legacyAccountBudgetPath(ACCOUNT), { limitMicros: 1_000_000, reservedMicros: 0, spentMicros: 0, breached: false, revision: 0 } satisfies Budget);
 });
 await budget.createProductionBudget(PRODUCTION, 900_000);
 await budget.createStationBudget(PRODUCTION, "pages", 100_001);
 await withServer(deps, [], async (port) => {
  const removedKeys = await loopbackRequest(port, { method: "GET", path: "/api/studio/account/keys", headers: { cookie: session.cookie } });
  expect(removedKeys.status).toBe(404);
  expect(JSON.parse(removedKeys.body)).toEqual({ error: "not_found" });
  const removedStatus = await loopbackRequest(port, { method: "GET", path: `/account/limits?productionId=${PRODUCTION}`, headers: { cookie: session.cookie, accept: "application/json" } });
  expect(removedStatus.status).toBe(405);
  expect(JSON.parse(removedStatus.body)).toEqual({ error: "method_not_allowed" });
  const result = await loopbackRequest(port, { method: "GET", path: `/api/studio/account/limits?productionId=${PRODUCTION}`, headers: { cookie: session.cookie } });
  expect(result.status).toBe(200);
  const body = JSON.parse(result.body) as StudioLimitsView;
  expect(body.emptyFormLine).toBe("Set at least one limit.");
  expect(body.productionId).toBe(PRODUCTION);
  expect(body.productions).toEqual([{ id: PRODUCTION, title: "A real production" }]);
  expect(body.rows.find((row) => row.label === "A real production · Script")).toMatchObject({ limitMicros: 100_001, limit: "$0.1000", spent: "$0.00", reserved: "$0.00" });
  expect(body.rows.filter((row) => row.kind === "budget").map((row) => row.label)).toEqual(["A real production · production", "A real production · Script"]);
  expect(body.fields.caps).toHaveLength(OPERATION_CLASS_IDS.filter((operationClass) => loadProviderCatalog().forClass(operationClass).length > 0).length);
  expect(body.fields.amounts).toEqual({ production: "0.9" });
  expect(["account", "library"].filter((key) => key in body.fields)).toEqual([]);
  const missing = await loopbackRequest(port, { method: "GET", path: "/api/studio/account/limits?productionId=foreign", headers: { cookie: session.cookie } });
  expect(missing.status).toBe(404);
  expect(JSON.parse(missing.body)).toEqual({ error: "not_found" });
  await db.transaction(async (tx) => {
   tx.set(studioArchivedPath(ACCOUNT), { format: STUDIO_ARCHIVED_FORMAT, productions: [{
    productionId: PRODUCTION, archivedAt: new Date(START).toISOString(), archivedBy: { kind: "person", accountId: ACCOUNT },
   }] });
  });
  const archived = await loopbackRequest(port, { method: "GET", path: `/api/studio/account/limits?productionId=${PRODUCTION}`, headers: { cookie: session.cookie } });
  expect(archived.status).toBe(404);
  expect(JSON.parse(archived.body)).toEqual({ error: "not_found" });
  const listing = await loopbackRequest(port, { method: "GET", path: "/api/studio/account/limits", headers: { cookie: session.cookie } });
  expect((JSON.parse(listing.body) as StudioLimitsView).productions).toEqual([]);
 });
});

test("a new owner with no productions gets the per-job cap fields and no account or library budget", async () => {
 const db = new MemoryStateDatabase();
 const deps = testDeps({ db, clock: manualClock(START) });
 const session = await signIn(deps, "acct_no_productions");
 await withServer(deps, [[studioLimitsViewRoute]], async (port) => {
  const response = await loopbackRequest(port, { method: "GET", path: "/api/studio/account/limits", headers: { cookie: session.cookie } });
  expect(response.status).toBe(200);
  const view = JSON.parse(response.body) as StudioLimitsView;
  expect(view.productions).toEqual([]);
  expect(view.productionId).toBeNull();
  expect(view.fields.stages).toEqual([]);
  expect(view.fields.caps).toHaveLength(OPERATION_CLASS_IDS.filter((operationClass) => loadProviderCatalog().forClass(operationClass).length > 0).length);
  expect(view.fields.production).toBeNull();
  expect(view.fields.amounts).toEqual({ production: "" });
  expect(view.rows.map((row) => [row.kind, row.label])).toEqual(view.fields.caps.map((cap) => ["cap", cap.label]));
 });
});

test("a session revoked during passkey verification cannot commit or consume the limits act", async () => {
 const db = new MemoryStateDatabase();
 const deps = testDeps({ db, clock: manualClock(START) });
 const session = await signIn(deps, ACCOUNT);
 expect(await loadSession(deps, session.token, START)).not.toBeNull();
 const actor = { kind: "person" as const, accountId: ACCOUNT };
 const options = await studioOwnerActOptions(deps, session.token);
 const prepared = await prepareOwnerAct(db, ACCOUNT, {
  actor, act: {
   kind: "set_limit", targets: [{ operationClass: INTERPRETATION_CLASS, maxOperationMicroUsd: 1000 }],
  }
 }, options);
 const verifier = {
  verify: async () => {
   await db.transaction(async (tx) => { tx.set(sessionPath(session.token), { format: "studio-session-v1", revokedAt: START }); });
   return { credentialId: "owner-passkey" };
  }
 };
 await expect(recordOwnerAct(db, ACCOUNT, { actor, challengeId: prepared.challengeId, response: null }, { ...options, verifier }))
  .rejects.toMatchObject({ code: "not_owner" });
 expect(await db.get(operationClassSettingsPath(ACCOUNT))).toBeNull();
 expect(await db.get(ownerActConsumedPath(ACCOUNT, prepared.challengeId))).toBeNull();
});


test("owner removal during passkey verification cannot commit a limits act", async () => {
 const db = new MemoryStateDatabase();
 const deps = testDeps({ db, databaseUid: "11111111-1111-4111-8111-111111111111", clock: manualClock(START) });
 const session = await signIn(deps, ACCOUNT);
 await db.transaction(async (tx) => { tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([`${ACCOUNT.toLowerCase()}@example.test`])); });
 const actor = { kind: "person" as const, accountId: ACCOUNT };
 const binding = await loadSession(deps, session.token, START);
 if (binding === null) throw new Error("owner session missing");
 const options = await studioOwnerActOptions(deps, binding);
 const prepared = await prepareOwnerAct(db, ACCOUNT, {
  actor, act: { kind: "set_limit", targets: [{ operationClass: INTERPRETATION_CLASS, maxOperationMicroUsd: 1000 }] },
 }, options);
 const verifier = { verify: async () => {
  await changeStudioOwnerRoster(db, { expectedRevision: 1, owners: [] });
  return { credentialId: "owner-passkey" };
 } };
 await expect(recordOwnerAct(db, ACCOUNT, { actor, challengeId: prepared.challengeId, response: null }, { ...options, verifier }))
  .rejects.toMatchObject({ code: "not_owner" });
 expect(await db.get(operationClassSettingsPath(ACCOUNT))).toBeNull();
 expect(await db.get(ownerActConsumedPath(ACCOUNT, prepared.challengeId))).toBeNull();
});
test("production, stages and multiple caps are one fenced passkey act", async () => {
 const db = new MemoryStateDatabase();
 const clock = manualClock(START);
 const deps = testDeps({ db, clock });
 const auth = new SoftwareAuthenticator();
 const rp = relyingPartyOf(deps.config);
 await enroll(db, rp, auth, ACCOUNT, clock);
 await commissionProduction(db);
 const budgets = new BudgetRepository(db, ACCOUNT);
 const form = {
  productionId: PRODUCTION, productionBudgetMicros: 400_000, stageBudgets: { pages: 200_000, sources: 100_000 },
  caps: { "shot-still": 20_000, "model-review": 30_000 }
 };
 await withLimitsRoutes(deps, () => browserSession(ACCOUNT, clock.now()), async (client) => {
  const first = await prepare(client, form);
  expect(first.status).toBe(200);
  await budgets.createStationBudget(PRODUCTION, "sources", 250);
  expect((await record(client, auth, rp, first.body)).status).toBe(409);
  expect(await budgets.getProductionBudget(PRODUCTION)).toBeNull();
  expect(await budgets.getStationBudget(PRODUCTION, "pages")).toBeNull();
  expect(await db.get(operationClassSettingsPath(ACCOUNT))).toBeNull();
  expect(await db.get(ownerActConsumedPath(ACCOUNT, first.body.challengeId))).toBeNull();
  const second = await prepare(client, form);
  expect(second.status).toBe(200);
  expect((await record(client, auth, rp, second.body)).status).toBe(200);
  expect(await db.get(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
  expect(await db.get(hostedProductionPath(ACCOUNT, STUDIO_LIBRARY_PRODUCTION_ID))).toBeNull();
  expect(await budgets.getProductionBudget(PRODUCTION)).toMatchObject({ limitMicros: 400_000 });
  expect(await budgets.getStationBudget(PRODUCTION, "pages")).toMatchObject({ limitMicros: 200_000 });
  expect(await budgets.getStationBudget(PRODUCTION, "sources")).toMatchObject({ limitMicros: 100_000 });
  expect(await db.get(operationClassSettingsPath(ACCOUNT))).toEqual({
   schemaVersion: 1, revision: 1, classes: {
    "shot-still": { maxOperationMicroUsd: 20_000 }, "model-review": { maxOperationMicroUsd: 30_000 },
   }
  });
 });
});

test("a limits challenge stored before budgets were per production, naming the account, is refused and writes nothing", async () => {
 const db = new MemoryStateDatabase();
 const clock = manualClock(START);
 const deps = testDeps({ db, clock });
 const auth = new SoftwareAuthenticator();
 const rp = relyingPartyOf(deps.config);
 await enroll(db, rp, auth, ACCOUNT, clock);
 await commissionProduction(db);
 await withLimitsRoutes(deps, () => browserSession(ACCOUNT, clock.now()), async (client) => {
  const started = await prepare(client, { caps: { "change-interpretation": 200 } });
  expect(started.status).toBe(200);
  // The earlier studio stored its account target in the challenge; the passkey signs the stored challenge as it did then.
  const path = ownerActChallengePath(ACCOUNT, started.body.challengeId);
  const stored = await db.get<Record<string, unknown>>(path);
  if (stored === null) throw new Error("the limits challenge was not stored");
  const act = { kind: "set_limit", targets: [{ target: { kind: "account" }, limitMicros: 1000 }, { operationClass: INTERPRETATION_CLASS, maxOperationMicroUsd: 200 }], studioOnly: true };
  await db.transaction(async (tx) => { tx.set(path, { ...stored, act }); });
  const refused = await record(client, auth, rp, started.body);
  expect(refused.status).toBe(400);
  expect(refused.body).toEqual({ error: "invalid_payload" });
  expect(await db.get(ownerActConsumedPath(ACCOUNT, started.body.challengeId))).toBeNull();
 });
 expect(await db.get(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
 expect(await db.get(operationClassSettingsPath(ACCOUNT))).toBeNull();
});

test("the form sets no budget on the shared library or checks address, whether or not the address was made", async () => {
 const db = new MemoryStateDatabase();
 const clock = manualClock(START);
 const deps = testDeps({ db, clock });
 await enroll(db, relyingPartyOf(deps.config), new SoftwareAuthenticator(), ACCOUNT, clock);
 await commissionProduction(db);
 await withLimitsRoutes(deps, () => browserSession(ACCOUNT, clock.now()), async (client) => {
  const refusedEach = async () => {
   for (const productionId of [STUDIO_LIBRARY_PRODUCTION_ID, STUDIO_CHECKS_PRODUCTION_ID]) {
    for (const form of [{ productionId, productionBudgetMicros: 10 }, { productionId, stageBudgets: { pages: 10 } }]) {
     const reply = await post<{ error: string }>(client, "/account/limits/options", form);
     expect({ form, status: reply.status, body: reply.body }).toEqual({ form, status: 404, body: { error: "not_found" } });
    }
   }
  };
  await refusedEach();
  // An account that set a shared library budget before budgets were per production still holds the library's record.
  await db.transaction(async (tx) => {
   createStudioLibraryInTransaction(tx, ACCOUNT, START);
   tx.create(hostedProductionPath(ACCOUNT, STUDIO_CHECKS_PRODUCTION_ID), { id: STUDIO_CHECKS_PRODUCTION_ID, revision: 0, status: "active", state: { format: "studio-checks-v1" }, updatedAtMs: START });
  });
  await refusedEach();
 });
 expect(pathsWithPrefix(db, "hostedAccounts/").filter((path) => path.includes("ownerActChallenge"))).toEqual([]);
 expect(await new BudgetRepository(db, ACCOUNT).getProductionBudget(STUDIO_LIBRARY_PRODUCTION_ID)).toBeNull();
 expect(await new BudgetRepository(db, ACCOUNT).getProductionBudget(STUDIO_CHECKS_PRODUCTION_ID)).toBeNull();
});
