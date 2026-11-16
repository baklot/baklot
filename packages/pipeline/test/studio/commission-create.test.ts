import { afterEach, describe, expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import { defaultClassRoutingRecords } from "../../../core/src/default-class-routing.ts";
import { BudgetRepository } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedAccountKey, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { loadStudioArtifacts } from "../../src/hosted/studio/artifact-store.ts";
import { productionMedium, readStudioCommission, studioCommissionPath } from "../../src/hosted/studio/commission-store.ts";
import { createStudioProduction, studioProductionIdOf, type StudioRuntime } from "../../src/hosted/studio/front-door.ts";
import { readStudioPolicy } from "../../src/hosted/studio/production.ts";
import { STUDIO_COMMISSION_FORMAT } from "../../src/hosted/studio/kind.ts";
import { studioIndexPath } from "../../src/hosted/studio/views.ts";
import { jsonOf, latestCode, LISTED, recordingDb, requestCode, sessionSetCookie, startHarness, tokenOf, verifyCode, type SignInHarness } from "../../../../apps/studio/test/sign-in-harness.ts";

const ACCOUNT = "acct_commission_owner";
const OWNER = { kind: "person", accountId: ACCOUNT } as const;
const CLOCK = Date.UTC(2026, 10, 16, 12);
const isProven = createIsProvenFromRegistry(loadControlsRegistry());
const cases = [
 { form: "film", medium: "picture", story: "scripted fiction", container: "standalone", words: "Film, fiction" },
 { form: "commercial", medium: "picture", story: "factual essay", container: "standalone", words: "Commercial, factual essay" },
 { form: "episodic", medium: "picture", story: "documentary/interview", container: "episode", words: "Episode, documentary interview" },
 { form: "podcast", medium: "audio", story: "documentary/interview", container: "episode", words: "Podcast, documentary interview" },
] as const;
const requestFor = (value: typeof cases[number], token: string) => ({
 from: "brief" as const, createToken: token, title: `The ${value.form}`, form: value.form, medium: value.medium,
 story: value.story, ask: `Make a ${value.form} about a community making decisions.`,
});
const runtime = (db: StateDatabase): StudioRuntime => ({ db, clock: () => CLOCK, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven, interpreter: null });

let harness: SignInHarness | null = null;
afterEach(async () => {
 if (harness !== null) await harness.close();
 harness = null;
});

async function signIn(h: SignInHarness): Promise<{ cookie: string; csrf: string; accountId: string }> {
 await requestCode(h, LISTED);
 const verified = await verifyCode(h, LISTED, latestCode(h));
 const setCookie = sessionSetCookie(verified);
 if (setCookie === undefined) throw new Error("no sign-in cookie");
 const cookie = `baklot-studio=${tokenOf(setCookie)}`;
 const current = jsonOf(await h.request({ method: "GET", path: "/auth/session", headers: { cookie } })) as { csrfToken: string; accountId: string };
 return { cookie, csrf: current.csrfToken, accountId: current.accountId };
}

function post(h: SignInHarness, session: { cookie: string; csrf: string }, json: unknown) {
 return h.request({ method: "POST", path: "/api/studio/productions", headers: { origin: h.origin, cookie: session.cookie, "x-csrf-token": session.csrf }, json });
}

describe("commission creation", () => {
 test("the entry point writes each form, its medium, policy, zero budget and every catalog-backed class route", async () => {
  const store = recordingDb(new MemoryStateDatabase());
  const catalog = loadProviderCatalog();
  for (const value of cases) {
   const input = requestFor(value, `direct-${value.form}`);
   const { productionId } = await createStudioProduction(runtime(store.db), { ...input, accountId: ACCOUNT, person: OWNER });
   const address = { accountId: ACCOUNT, productionId };
   expect(productionId).toBe(studioProductionIdOf(ACCOUNT, input.createToken));
   expect(await readStudioCommission(store.db, address)).toMatchObject({ title: input.title, form: value.form, medium: value.medium, story: value.story, container: value.container, ask: input.ask, createdBy: OWNER });
   expect(await store.db.get(studioCommissionPath(address))).toMatchObject({ format: STUDIO_COMMISSION_FORMAT, commission: { productionId, ask: input.ask } });
   expect(await productionMedium(store.db, address)).toBe(value.medium);
   expect(await new BudgetRepository(store.db, ACCOUNT).getProductionBudget(productionId)).toMatchObject({ limitMicros: 0, spentMicros: 0, reservedMicros: 0 });
   expect(await store.db.listActions(hostedAccountKey(ACCOUNT), productionId)).toEqual([]);
   const policy = await readStudioPolicy(store.db, address);
   expect(policy.animaticSound).toEqual({ music: null, effects: [], ambientBeds: [] });
   expect(policy.gates.filter((gate) => gate.station === "intent").map((gate) => gate.gate)).toEqual(value.medium === "audio" ? ["plan", "greenlight", "animatic", "screening"] : ["plan", "board", "greenlight", "animatic", "screening"]);
   const expected = defaultClassRoutingRecords({ productionId, catalog: (operationClass) => catalog.forClass(operationClass) }).records.map((record) => `routing/class/${record.scope.operationClass}`).sort();
   const actual = (await loadStudioArtifacts(store.db, address)).filter((artifact) => artifact.type === "routing").map((artifact) => artifact.artifactId).sort();
   expect(expected.length).toBeGreaterThan(1);
   expect(actual).toEqual(expected);
  }
 });

 test("invalid inputs and a different account refuse before any write", async () => {
  const store = recordingDb(new MemoryStateDatabase());
  const base = { ...requestFor(cases[0], "invalid"), accountId: ACCOUNT, person: OWNER };
  const invalid = [
   { ...base, form: "podcast", medium: "picture" }, { ...base, form: "short" }, { ...base, medium: "both" },
   { ...base, story: "interview" }, { ...base, title: " " }, { ...base, title: "é".repeat(101) },
   { ...base, ask: " " }, { ...base, ask: "x".repeat(2001) }, { ...base, person: { kind: "person" as const, accountId: "another-account" } },
  ];
  for (const input of invalid) {
   const before = store.writes().length;
   await expect(createStudioProduction(runtime(store.db), input)).rejects.toMatchObject({ name: "StudioViewRefused" });
   expect(store.writes()).toHaveLength(before);
  }
  expect(store.writes()).toHaveLength(0);
 });

 test("same token and all the same fields replay without writes; each changed field conflicts without writes", async () => {
  const store = recordingDb(new MemoryStateDatabase());
  const base = { ...requestFor(cases[0], "replay"), accountId: ACCOUNT, person: OWNER };
  const first = await createStudioProduction(runtime(store.db), base);
  const count = store.writes().length;
  expect(await createStudioProduction({ ...runtime(store.db), clock: () => CLOCK + 50_000 }, base)).toEqual(first);
  expect(store.writes()).toHaveLength(count);
  for (const change of [
   { title: "Another title" }, { ask: "A different request." }, { form: "commercial" }, { medium: "audio" }, { story: "factual essay" },
  ]) {
   await expect(createStudioProduction(runtime(store.db), { ...base, ...change })).rejects.toMatchObject({ code: "conflict" });
   expect(store.writes()).toHaveLength(count);
  }
  await expect(createStudioProduction(runtime(store.db), { accountId: ACCOUNT, person: OWNER, title: base.title, createToken: base.createToken })).rejects.toMatchObject({ code: "conflict" });
  expect(store.writes()).toHaveLength(count);
  expect(await readStudioCommission(store.db, { accountId: ACCOUNT, productionId: first.productionId })).toMatchObject({ ask: base.ask, form: base.form });
 });

 test("an interrupted create rejects different input without further writes and an identical retry finishes it", async () => {
  const store = recordingDb(new MemoryStateDatabase());
  const input = { ...requestFor(cases[0], "interrupted"), accountId: ACCOUNT, person: OWNER };
  const productionId = studioProductionIdOf(ACCOUNT, input.createToken);
  const address = { accountId: ACCOUNT, productionId };
  let stopNext = false;
  const interrupted: StateDatabase = {
   get: <T>(path: string) => store.db.get<T>(path),
   listActions: (accountKey, id) => store.db.listActions(accountKey, id),
   transaction: async <T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> => {
    if (stopNext) { stopNext = false; throw new Error("injected interruption"); }
    let wroteCommission = false;
    const result = await store.db.transaction((tx) => body({
     get: <V>(path: string) => tx.get<V>(path),
     create: <V>(path: string, value: V) => {
      if (path === studioCommissionPath(address)) wroteCommission = true;
      tx.create(path, value);
     },
     set: <V>(path: string, value: V) => tx.set(path, value),
    }));
    if (wroteCommission) stopNext = true;
    return result;
   },
  };
  await expect(createStudioProduction(runtime(interrupted), input)).rejects.toThrow("injected interruption");
  expect(await readStudioCommission(store.db, address)).toMatchObject({ ask: input.ask });
  const before = store.writes().length;
  await expect(createStudioProduction(runtime(store.db), { ...input, ask: "A different request." })).rejects.toMatchObject({ code: "conflict" });
  expect(store.writes()).toHaveLength(before);
  expect(await createStudioProduction(runtime(store.db), input)).toEqual({ productionId });
  expect(await store.db.get(studioIndexPath(ACCOUNT))).toMatchObject({ productions: [expect.objectContaining({ productionId })] });
 });

 test("concurrent identical requests converge on one production even when their clocks differ", async () => {
  const store = recordingDb(new MemoryStateDatabase());
  const input = { ...requestFor(cases[0], "same-race"), accountId: ACCOUNT, person: OWNER };
  const [first, second] = await Promise.all([
   createStudioProduction(runtime(store.db), input),
   createStudioProduction({ ...runtime(store.db), clock: () => CLOCK + 1000 }, input),
  ]);
  expect(first).toEqual(second);
  const index = await store.db.get<{ productions: readonly { productionId: string }[] }>(studioIndexPath(ACCOUNT));
  expect(index?.productions.filter((entry) => entry.productionId === first.productionId)).toHaveLength(1);
 });

 test("a zero production budget prevents a reservation even if the account has money", async () => {
  const store = recordingDb(new MemoryStateDatabase());
  const input = { ...requestFor(cases[0], "no-spend"), accountId: ACCOUNT, person: OWNER };
  const { productionId } = await createStudioProduction(runtime(store.db), input);
  const budgets = new BudgetRepository(store.db, ACCOUNT);
  await budgets.createAccountBudget(1_000_000);
  const before = store.writes().length;
  await expect(store.db.transaction((tx) => budgets.reserveInTransaction(tx, productionId, "paid-action", 1))).rejects.toThrow();
  expect(store.writes()).toHaveLength(before);
  expect(await budgets.getProductionBudget(productionId)).toMatchObject({ limitMicros: 0, spentMicros: 0, reservedMicros: 0 });
  expect(await budgets.getReservation("paid-action")).toBeNull();
  expect(await store.db.listActions(hostedAccountKey(ACCOUNT), productionId)).toEqual([]);
 });

 test("the commission fence allows only one of two concurrent different requests", async () => {
  const store = recordingDb(new MemoryStateDatabase());
  const first = { ...requestFor(cases[0], "race"), accountId: ACCOUNT, person: OWNER };
  const results = await Promise.allSettled([
   createStudioProduction(runtime(store.db), first),
   createStudioProduction(runtime(store.db), { ...first, ask: "A different request." }),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  const rejected = results.find((result) => result.status === "rejected");
  expect(rejected?.status === "rejected" && rejected.reason).toMatchObject({ code: "conflict" });
  const productionId = studioProductionIdOf(ACCOUNT, first.createToken);
  expect(await readStudioCommission(store.db, { accountId: ACCOUNT, productionId })).toMatchObject({ title: first.title });
  const index = await store.db.get<{ productions: readonly { productionId: string }[] }>(studioIndexPath(ACCOUNT));
  expect(index?.productions.filter((entry) => entry.productionId === productionId)).toHaveLength(1);
 });

 test("legacy missing commission means picture, but a malformed stored commission is refused", async () => {
  const db = new MemoryStateDatabase();
  const address = { accountId: ACCOUNT, productionId: "legacy" };
  expect(await productionMedium(db, address)).toBe("picture");
  await db.transaction(async (tx) => { tx.create(studioCommissionPath(address), { format: STUDIO_COMMISSION_FORMAT, commission: { medium: "audio" } }); });
  await expect(productionMedium(db, address)).rejects.toThrow();
 });

 test("the example still creates without a commission and receives the same catalog routing coverage", async () => {
  const db = new MemoryStateDatabase();
  const { productionId } = await createStudioProduction(runtime(db), { accountId: ACCOUNT, person: OWNER, title: "The example", createToken: "example" });
  const address = { accountId: ACCOUNT, productionId };
  expect(await readStudioCommission(db, address)).toBeNull();
  const catalog = loadProviderCatalog();
  const expected = defaultClassRoutingRecords({ productionId, catalog: (operationClass) => catalog.forClass(operationClass) }).records.map((record) => `routing/class/${record.scope.operationClass}`).sort();
  const actual = (await loadStudioArtifacts(db, address)).filter((artifact) => artifact.type === "routing").map((artifact) => artifact.artifactId).sort();
  expect(actual).toEqual(expected);
  const replay = { ...requestFor(cases[0], "example"), accountId: ACCOUNT, person: OWNER, title: "The example" };
  await expect(createStudioProduction(runtime(db), replay)).rejects.toMatchObject({ code: "conflict" });
 });
});

describe("production creation over the real HTTP routes", () => {
 test("each form opens Brief with its submitted commission and refuses an invalid podcast before writing", async () => {
  harness = await startHarness({ accounts: [LISTED] });
  const session = await signIn(harness);
  for (const value of cases) {
   const input = requestFor(value, `http-${value.form}`);
   const created = await post(harness, session, input);
   expect(created.status).toBe(200);
   const { productionId } = jsonOf(created) as { productionId: string };
   const address = { accountId: session.accountId, productionId };
   expect(await readStudioCommission(harness.store.db, address)).toMatchObject({ title: input.title, form: value.form, medium: value.medium, story: value.story, ask: input.ask, container: value.container });
   const brief = await harness.request({ method: "GET", path: `/api/studio/productions/${productionId}/stages/brief`, headers: { cookie: session.cookie } });
   expect(brief.status).toBe(200);
   expect(jsonOf(brief)).toMatchObject({ productionId, made: { kind: "document", blocks: [{ type: "rows", rows: [["Title", input.title], ["Form", value.words], ["Asked for", input.ask]] }] } });
   const before = harness.store.writes().length;
   expect(jsonOf(await post(harness, session, input))).toEqual({ productionId });
   expect(harness.store.writes()).toHaveLength(before);
   const changed = await post(harness, session, { ...input, ask: `${input.ask} Changed.` });
   expect(changed.status).toBe(409);
   expect(jsonOf(changed)).toEqual({ error: "conflict" });
   expect(harness.store.writes()).toHaveLength(before);
  }
  const before = harness.store.writes().length;
  const invalid = await post(harness, session, { ...requestFor(cases[3], "bad-podcast"), medium: "picture" });
  expect(invalid.status).toBe(400);
  expect(jsonOf(invalid)).toEqual({ error: "invalid_input", message: "A podcast is sound only." });
  expect(harness.store.writes()).toHaveLength(before);
  const missingDiscriminant = await post(harness, session, { ...requestFor(cases[0], "no-source"), from: undefined });
  expect(missingDiscriminant.status).toBe(400);
  expect(harness.store.writes()).toHaveLength(before);
 });
});
