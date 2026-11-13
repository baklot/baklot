import { describe, expect, test } from "bun:test";
import { BudgetRepository } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { operationClassSettingsPath } from "../../../packages/pipeline/src/hosted/operation-class-settings.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath, type StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { INTERPRETATION_CLASS, PAGES_STATION } from "../../../packages/pipeline/src/hosted/studio/interpretation-availability.ts";
import { createStudioServer } from "../server/app.ts";
import { relyingPartyOf } from "../server/passkeys.ts";
import { limitsRoutes } from "../server/routes/limits.ts";
import type { PasskeyBrowserSession } from "../server/routes/passkeys.ts";
import type { StudioServerDeps } from "../server/deps.ts";
import { ACCOUNT, browserSession, enroll, get, manualClock, pathsWithPrefix, post, wire, type BrowserClient } from "./browser-acts.ts";
import { SoftwareAuthenticator } from "./software-authenticator.ts";
import { closeServer, listenLoopback, loopbackRequest, testDeps } from "./support.ts";

const PRODUCTION = "film_limits";
const START = 1_700_000_000_000;

const FORM = {
 productionId: PRODUCTION,
 accountBudgetMicros: 1000,
 productionBudgetMicros: 900,
 pagesBudgetMicros: 500,
 changeInterpretationCapMicroUsd: 200,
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
  tx.create(hostedProductionPath(ACCOUNT, PRODUCTION), { id: PRODUCTION, revision: 0, status: "active", state: {}, updatedAtMs: START });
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
 test("the limits act sets all four limits in one transaction, or none", async () => {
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
   expect(await budgets.getAccountBudget()).toBeNull();
   expect(await budgets.getProductionBudget(PRODUCTION)).toBeNull();
   expect(await budgets.getStationBudget(PRODUCTION, PAGES_STATION)).toEqual({ limitMicros: 100, reservedMicros: 0, spentMicros: 0, breached: false, revision: 0 });
   expect(await db.get(operationClassSettingsPath(ACCOUNT))).toBeNull();

   // Prepared again against the current state, all four targets apply together.
   const fresh = await prepare(client, FORM);
   const applied = await record(client, auth, rp, fresh.body);
   expect(applied.status).toBe(200);
   expect(applied.body).toMatchObject({ kind: "set_limit" });
   expect(await budgets.getAccountBudget()).toEqual({ limitMicros: 1000, reservedMicros: 0, spentMicros: 0, breached: false, revision: 1 });
   expect(await budgets.getProductionBudget(PRODUCTION)).toEqual({ limitMicros: 900, reservedMicros: 0, spentMicros: 0, breached: false, revision: 1 });
   expect(await budgets.getStationBudget(PRODUCTION, PAGES_STATION)).toEqual({ limitMicros: 500, reservedMicros: 0, spentMicros: 0, breached: false, revision: 1 });
   expect(await db.get(operationClassSettingsPath(ACCOUNT))).toEqual({ schemaVersion: 1, revision: 1, classes: { [INTERPRETATION_CLASS]: { maxOperationMicroUsd: 200 } } });

   const status = await get<{ account: unknown; pages: unknown; changeInterpretationCapMicroUsd: number | null }>(client, `/account/limits?productionId=${PRODUCTION}`);
   expect(status.status).toBe(200);
   expect(status.body).toMatchObject({ changeInterpretationCapMicroUsd: 200, account: { limitMicros: 1000, revision: 1 }, pages: { limitMicros: 500, revision: 1 } });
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
   { method: "GET", path: `/account/limits?productionId=${PRODUCTION}` },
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
  expect(await new BudgetRepository(db, ACCOUNT).getAccountBudget()).toBeNull();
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
    { ...FORM, accountBudgetMicros: 1.5 },
    { ...FORM, pagesBudgetMicros: -1 },
    { ...FORM, changeInterpretationCapMicroUsd: 0 },
    { ...FORM, changeInterpretationCapMicroUsd: "200" },
   ]) {
    const reply = await post<{ error: string }>(client, "/account/limits/options", bad);
    expect(reply.status).toBe(400);
    expect(reply.body).toEqual({ error: "invalid_payload" });
   }
  });
  expect(await new BudgetRepository(db, ACCOUNT).getAccountBudget()).toBeNull();
 });
});
