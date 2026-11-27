import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { StateDatabase, StateTransaction } from "../../src/hosted/production-state.ts";
import { studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { prepareStudioCheckCall, readStudioCheckView, recordStudioCheckCall, studioCheckRunHeadPath, studioCheckRunPath, type StudioCheckSources } from "../../src/hosted/studio/control-sets.ts";
import { runStudioCheckSet } from "../../src/hosted/studio/control-runs.ts";
import { studioCheckSetViewOf } from "../../src/hosted/studio/control-views.ts";
import { workerMeasurePort } from "./fixtures/worker-measure-port.ts";
import type { StudioMeasurePort } from "../../src/hosted/studio/instruments/media/port.ts";
import { studioModelPortOf } from "../../../../apps/studio/server/model-port.ts";
import { createVendorFetchGuard } from "../../../../apps/studio/server/deps.ts";
import { createGeminiWireFake, GEMINI_FAKE_API_KEY, GEMINI_HOST } from "../../../providers/test/wire-fakes/gemini.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { f3Policy } from "./fixtures/produce-production.ts";
import { ensureStudioChecks, STUDIO_CHECKS_PRODUCTION_ID } from "../../src/hosted/studio/library.ts";
import { productionBudgetPath } from "../../src/hosted/budget-state.ts";
import { quoteStudioCheckRead } from "../../src/hosted/studio/control-runs.ts";

const folder = join(import.meta.dir, "../../../../manifests/studio-controls/media");
const instrument = "still-decode-dimensions";
const medium = "image" as const;
const actor = { kind: "person", accountId: "owner" } as const;
const manifestBytes = readFileSync(join(folder, `${instrument}.${medium}.json`));
const file = (digest: string) => readFileSync(join(folder, "files", digest.slice(7)));

function fixture(measure: StudioMeasurePort) {
 const db = new MemoryStateDatabase();
 let allowed = true;
 const sources: StudioCheckSources = { candidate: async () => manifestBytes, file: async digest => file(digest), allowed: async () => allowed };
 return { db, sources, measure, revoke: () => { allowed = false; } };
}

describe("running example sets", () => {
 test("runs committed still examples through the real inspection worker and records one immutable run", async () => {
  const s = fixture(workerMeasurePort(digest => ({ bytes: file(digest), mediaType: "image/png" })));
  const view = await readStudioCheckView(s.db, s.sources, instrument, medium, actor);
  const run = await runStudioCheckSet({ ...s, actor, instrument, medium, viewDigest: view.viewDigest });
  expect(run.results).toHaveLength(view.candidate.manifest.controls.length);
  expect(run.results.every((result, index) => {
   const control = view.candidate.manifest.controls[index];
   return control !== undefined && result.outcome === control.expect && (control.expect === "pass" || result.reason === control.reason);
  })).toBe(true);
  expect(await s.db.get(studioCheckRunPath(instrument, medium, run.runId))).toEqual(run);
  expect(await s.db.get(studioCheckRunHeadPath(instrument, medium, run.manifestDigest, null))).toEqual({ runId: run.runId, runDigest: studioDigest(run) });
 }, 90_000);

 test("cannot run with stale view or revoked access", async () => {
  const s = fixture({ measure: async () => ({ unavailable: "offline" }) });
  const view = await readStudioCheckView(s.db, s.sources, instrument, medium, actor);
  await expect(runStudioCheckSet({ ...s, actor, instrument, medium, viewDigest: "sha256:" + "0".repeat(64) })).rejects.toMatchObject({ code: "view_changed" });
  s.revoke();
  await expect(runStudioCheckSet({ ...s, actor, instrument, medium, viewDigest: view.viewDigest })).rejects.toMatchObject({ code: "not_found" });
 });

 test("an unavailable worker is recorded as could_not_run, never as a pass", async () => {
  const s = fixture({ measure: async () => ({ unavailable: "worker unavailable" }) });
  const view = await readStudioCheckView(s.db, s.sources, instrument, medium, actor);
  const run = await runStudioCheckSet({ ...s, actor, instrument, medium, viewDigest: view.viewDigest });
  expect(run.results.every(result => result.outcome === "not_pass" && result.reason === "could_not_run")).toBe(true);
 });

 test("a mixed shot set accepts only the mechanical checks that ran", async () => {
  const db = new MemoryStateDatabase();
  const data = new TextEncoder().encode("take");
  const sha = `sha256:${createHash("sha256").update(data).digest("hex")}`;
  const missing = new TextEncoder().encode("missing judged take");
  const missingSha = `sha256:${createHash("sha256").update(missing).digest("hex")}`;
  const provenance = { class: "recorded", decision: "accepted", decidedBy: "assistant", decidedAt: "2026-11-12T12:00:00Z", why: "example", source: { path: "record", sha256: sha, locator: "one" } };
  const control = (id: string, check: string, bad: boolean) => ({ id, label: id, check, expect: bad ? "not_pass" : "pass", ...(bad ? { reason: check === "motion" ? "motion" : "text_present" } : {}), subject: { kind: "take", media: [{ role: "take", sha256: check === "text" ? missingSha : sha, mediaType: "video/mp4", bytes: check === "text" ? missing.length : data.length }] }, input: { bad }, where: null, provenance });
  const manifest = { schemaVersion: 1, instrument: "shot-inspection", medium: "photoreal", kind: "measurement", controls: [control("good-motion", "motion", false), control("bad-motion", "motion", true), control("bad-text", "text", true)], absent: [] };
  const sources: StudioCheckSources = { candidate: async () => new TextEncoder().encode(JSON.stringify(manifest)), file: async digest => digest === sha ? data : null, allowed: async () => true };
  const measure: StudioMeasurePort = { async measure(request) { const bad = typeof request.subject.input === "object" && request.subject.input !== null && !Array.isArray(request.subject.input) && request.subject.input.bad === true; return { checks: [{ check: "motion", result: bad ? "fail" : "pass", reasons: bad ? ["motion"] : [], measured: { command: [], input: [], sha256: sha, values: {}, ran: "2026-11-12T00:00:00Z", tool: "test", toolVersion: "1", read: null } }] }; } };
  const before = await readStudioCheckView(db, sources, manifest.instrument, "photoreal", actor);
  const run = await runStudioCheckSet({ db, sources, actor, instrument: manifest.instrument, medium: "photoreal", measure, viewDigest: before.viewDigest });
  expect(run.checks).toEqual(["motion"]);
  expect(run.results.find(result => result.controlId === "bad-text")).toMatchObject({ outcome: "not_pass", reason: "not_built_here" });
  const view = await studioCheckSetViewOf({ db, sources, actor, instrument: manifest.instrument, medium: "photoreal", hasPasskey: true });
  expect(view.actions.accept.enabled).toBe(true);
  expect(view.bad.find(item => item.id === "bad-text")?.result?.line).toContain("not built here");
  const prepared = await prepareStudioCheckCall(db, manifest.instrument, "photoreal", { actor, viewDigest: view.viewDigest, call: "accept", note: null }, { sources, clock: () => 1000 });
  const call = await recordStudioCheckCall(db, manifest.instrument, "photoreal", { actor, challengeId: prepared.challengeId, response: {} }, { sources, clock: () => 1000, verifier: { verify: async () => ({ credentialId: "test" }) } });
  expect(call.checks).toEqual(["motion"]);
  expect([call.goodCount, call.badCount]).toEqual([1, 1]);
 });

 test("read examples are blinded and the summed quote refuses over-cap before any provider request", async () => {
  const db = new MemoryStateDatabase();
  const model = { provider: "gemini", model: "gemini-3.5-flash-lite" };
  const original = loadProviderCatalog();
  const entries = original.forClass("gate-instrument").filter(entry => entry.provider === model.provider && entry.model === model.model);
  const catalog: ProviderCatalog = { revision: original.revision, entries, entry: (provider, name) => entries.find(entry => entry.provider === provider && entry.model === name), forClass: kind => entries.filter(entry => entry.operationClasses.includes(kind)) };
  const clock = () => Date.parse("2026-11-12T12:00:00Z");
  await ensureStudioChecks(db, actor.accountId);
  await db.transaction(async tx => { tx.create(productionBudgetPath(actor.accountId, STUDIO_CHECKS_PRODUCTION_ID), { limitMicros: 100_000_000, reservedMicros: 0, spentMicros: 0, breached: false, revision: 1 }); });
  let n = 0;
  const goodFake = createGeminiWireFake({ answerText: JSON.stringify({ classification: "none", confidence: 1, explanation: "visible" }) });
  const badFake = createGeminiWireFake({ answerText: JSON.stringify({ classification: "pseudo_text", confidence: 1, explanation: "visible" }) });
  const guard = createVendorFetchGuard([{ host: GEMINI_HOST, fetch: (input, init) => {
   const url = input instanceof Request ? input.url : String(input);
   return url.includes(":generateContent") && n++ > 0 ? badFake.fetch(input, init) : goodFake.fetch(input, init);
  } }]);
  const port = studioModelPortOf(guard.fetch);
  const content = new TextEncoder().encode("image bytes");
  const sha = `sha256:${createHash("sha256").update(content).digest("hex")}`;
  const provenance = { class: "recorded", decision: "accepted", decidedBy: "assistant", decidedAt: "2026-11-12T12:00:00Z", why: "secret reason", source: { path: "private-record", sha256: sha, locator: "secret location" } };
  const example = (id: string, bad: boolean) => ({ id, label: `secret-label-${id}`, check: "text", expect: bad ? "not_pass" : "pass", ...(bad ? { reason: "text_present" } : {}), subject: { kind: "still", media: [{ role: "still", sha256: sha, mediaType: "image/png", bytes: content.length }] }, input: { forbidText: true }, where: null, provenance });
  const manifest = { schemaVersion: 1, instrument: "still-forbidden-text", medium: "image", kind: "read", controls: [example("secret-good", false), example("secret-bad", true)], absent: [] };
  const sources: StudioCheckSources = { candidate: async () => new TextEncoder().encode(JSON.stringify(manifest)), file: async () => content, allowed: async () => true };
  const keys = async () => GEMINI_FAKE_API_KEY;
  await db.transaction(async tx => { tx.create(`providerCredentials/${hostedCredentialDocumentId(actor.accountId, "gemini")}`, { schema: 1, revision: 1, state: "active" }); tx.create(operationClassSettingsPath(actor.accountId), { schemaVersion: 1, revision: 1, classes: { "gate-instrument": { maxOperationMicroUsd: 100_000_000 } } }); });
  const options = { db, sources, actor, instrument: "still-forbidden-text", medium, port, keys, catalog: () => catalog, clock };
  const quote = await quoteStudioCheckRead(options);
  const videoManifest = { ...manifest, controls: manifest.controls.map(control => ({ ...control, subject: { ...control.subject, media: control.subject.media.map(file => ({ ...file, mediaType: "video/mp4" })) } })) };
  await expect(quoteStudioCheckRead({ ...options, sources: { ...sources, candidate: async () => new TextEncoder().encode(JSON.stringify(videoManifest)) } })).rejects.toMatchObject({ reason: "route_unavailable" });
  expect(guard.served()).toBe(0);
  const view = await readStudioCheckView(db, sources, options.instrument, medium, actor, quote.judge);
  await db.transaction(async tx => { tx.set(operationClassSettingsPath(actor.accountId), { schemaVersion: 1, revision: 2, classes: { "gate-instrument": { maxOperationMicroUsd: quote.costMicros - 1 } } }); });
  let refused: unknown;
  try { await runStudioCheckSet({ ...options, measure: { measure: async () => ({ unavailable: "not used" }) }, viewDigest: view.viewDigest, judge: quote.judge }); } catch (error) { refused = error; }
  expect(guard.served()).toBe(0);
  expect(refused).toMatchObject({ reason: "spend_refused" });
  await expect(quoteStudioCheckRead({ ...options, keys: async () => null })).rejects.toMatchObject({ reason: "credential_unavailable" });
  await db.transaction(async tx => { tx.set(operationClassSettingsPath(actor.accountId), { schemaVersion: 1, revision: 3, classes: { "gate-instrument": { maxOperationMicroUsd: 100_000_000 } } }); });
  goodFake.inject("gemini.count-tokens", { kind: "status", status: 503 });
  await expect(runStudioCheckSet({ ...options, measure: { measure: async () => ({ unavailable: "not used" }) }, viewDigest: view.viewDigest, judge: quote.judge })).rejects.toThrow();
  expect(goodFake.generations.length + badFake.generations.length).toBe(0);
  let actionWrites = 0;
  const observedDb: StateDatabase = {
   get: path => db.get(path), listActions: (account, production) => db.listActions(account, production),
   transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(tx => {
    let fenceRead = false;
    const check = (path: string) => { if (path.includes("/actions/")) { actionWrites++; if (!fenceRead) throw new Error("action write lacks a work-epoch fence"); } };
    return body({ get: path => { if (path === studioResumeHoldPath({ accountId: actor.accountId, productionId: STUDIO_CHECKS_PRODUCTION_ID })) fenceRead = true; return tx.get(path); }, create: (path, value) => { check(path); tx.create(path, value); }, set: (path, value) => { check(path); tx.set(path, value); }, delete: path => { check(path); tx.delete(path); } });
   }),
  };
  const run = await runStudioCheckSet({ ...options, db: observedDb, measure: { measure: async () => ({ unavailable: "not used" }) }, viewDigest: view.viewDigest, judge: quote.judge });
  expect(actionWrites).toBeGreaterThan(0);
  expect(run.results).toEqual([{ controlId: "secret-good", outcome: "pass", reason: null }, { controlId: "secret-bad", outcome: "not_pass", reason: "text_present" }]);
  expect(goodFake.generations.length + badFake.generations.length).toBe(2);
  for (const generation of [...goodFake.generations, ...badFake.generations]) {
   const sent = JSON.stringify(generation.body);
   expect(sent).not.toContain("secret-good"); expect(sent).not.toContain("secret-bad"); expect(sent).not.toContain("secret-label"); expect(sent).not.toContain("secret reason"); expect(sent).not.toContain("private-record");
  }
  const beforeRetry = await readStudioCheckView(db, sources, options.instrument, medium, actor, quote.judge);
  goodFake.inject("gemini.count-tokens", { kind: "status", status: 503 });
  await expect(runStudioCheckSet({ ...options, measure: { measure: async () => ({ unavailable: "not used" }) }, viewDigest: beforeRetry.viewDigest, judge: quote.judge })).rejects.toThrow();
  const generations = goodFake.generations.length + badFake.generations.length;
  await runStudioCheckSet({ ...options, measure: { measure: async () => ({ unavailable: "not used" }) }, viewDigest: beforeRetry.viewDigest, judge: quote.judge });
  expect(goodFake.generations.length + badFake.generations.length).toBe(generations + 2);
  const next = await readStudioCheckView(db, sources, options.instrument, medium, actor, quote.judge);
  badFake.inject("gemini.generate-content", { kind: "network_after_accept" });
  await expect(runStudioCheckSet({ ...options, measure: { measure: async () => ({ unavailable: "not used" }) }, viewDigest: next.viewDigest, judge: quote.judge })).rejects.toMatchObject({ code: "submission_unknown" });
  const calls = guard.served();
  await expect(runStudioCheckSet({ ...options, measure: { measure: async () => ({ unavailable: "not used" }) }, viewDigest: next.viewDigest, judge: quote.judge })).rejects.toThrow();
  expect(guard.served()).toBe(calls);
 });
});

async function paidSetsFixture() {
 const db = new MemoryStateDatabase();
 let now = Date.parse("2026-11-12T12:00:00Z");
 const clock = () => now;
 const model = { provider: "gemini", model: "gemini-3.5-flash-lite" };
 const original = loadProviderCatalog();
 const entries = original.forClass("gate-instrument").filter(entry => entry.provider === model.provider && entry.model === model.model);
 const catalog: ProviderCatalog = { revision: original.revision, entries, entry: (provider, name) => entries.find(entry => entry.provider === provider && entry.model === name), forClass: kind => entries.filter(entry => entry.operationClasses.includes(kind)) };
 const fake = createGeminiWireFake({ answerText: JSON.stringify({ classification: "none", confidence: 1, explanation: "visible" }) });
 const fetch = createVendorFetchGuard([{ host: GEMINI_HOST, fetch: fake.fetch }]);
 const basePort = studioModelPortOf(fetch.fetch);
 const entered = Promise.withResolvers<void>();
 const resume = Promise.withResolvers<void>();
 let blockCount = false;
 let blockSend = false;
 let countAdvanceMs = 0;
 const port = { ...basePort, async count(...args: Parameters<typeof basePort.count>) {
  if (blockCount) { blockCount = false; entered.resolve(); await resume.promise; }
  now += countAdvanceMs;
  return basePort.count(...args);
 }, async send(...args: Parameters<typeof basePort.send>) {
  if (blockSend) { blockSend = false; entered.resolve(); await resume.promise; }
  return basePort.send(...args);
 } };
 const content = new TextEncoder().encode("claim example");
 const sha = `sha256:${createHash("sha256").update(content).digest("hex")}`;
 const provenance = { class: "recorded", decision: "accepted", decidedBy: "assistant", decidedAt: "2026-11-12T12:00:00Z", why: "example", source: { path: "record", sha256: sha, locator: "one" } };
 const make = (id: string, check: string, input: object) => ({ schemaVersion: 1, instrument: id, medium, kind: "read", controls: ["one", "two"].map(label => ({ id: label, label, check, expect: "pass", subject: { kind: "still", media: [{ role: "still", sha256: sha, mediaType: "image/png", bytes: content.length }] }, input, where: null, provenance })), absent: [] });
 const manifests: Record<string, object> = {
  "still-forbidden-text": make("still-forbidden-text", "text", { forbidText: true }),
  "still-plate-state": make("still-plate-state", "state", { tracks: [{ subject: "door", states: ["open"], motion: "still" }] }),
 };
 let dropAfterQuote: number | null = null;
 let fileReads = 0;
 const budgetPath = productionBudgetPath(actor.accountId, STUDIO_CHECKS_PRODUCTION_ID);
 const claimPath = budgetPath.replace(/\/budget$/, "/checks-claim");
 const sources: StudioCheckSources = {
  candidate: async id => new TextEncoder().encode(JSON.stringify(manifests[id])),
  file: async () => {
   if (dropAfterQuote !== null && ++fileReads === 3) {
    const limitMicros = dropAfterQuote; dropAfterQuote = null;
    await db.transaction(async tx => { const old = await tx.get<object>(budgetPath); tx.set(budgetPath, { ...old, limitMicros }); });
   }
   return content;
  },
  allowed: async () => true,
 };
 await ensureStudioChecks(db, actor.accountId);
 await db.transaction(async tx => {
  tx.create(budgetPath, { limitMicros: 100_000_000, reservedMicros: 0, spentMicros: 0, breached: false, revision: 1 });
  tx.create(`providerCredentials/${hostedCredentialDocumentId(actor.accountId, "gemini")}`, { schema: 1, revision: 1, state: "active" });
  tx.create(operationClassSettingsPath(actor.accountId), { schemaVersion: 1, revision: 1, classes: { "gate-instrument": { maxOperationMicroUsd: 100_000_000 } } });
 });
 const options = { db, sources, actor, medium, port, keys: async () => GEMINI_FAKE_API_KEY, catalog: () => catalog, clock, measure: { measure: async () => ({ unavailable: "not used" }) } };
 const prepare = async (instrument: string) => {
  const quote = await quoteStudioCheckRead({ ...options, instrument });
  const view = await readStudioCheckView(db, sources, instrument, medium, actor, quote.judge);
  return { ...options, instrument, viewDigest: view.viewDigest, judge: quote.judge, quote };
 };
 return { db, fake, fetch, entered, resume, budgetPath, claimPath, prepare,
  block: () => { blockCount = true; },
  blockSend: () => { blockSend = true; },
  advance: (value: number) => { now = value; },
  advanceEachCount: (value: number) => { countAdvanceMs = value; },
  dropBudgetAfterQuote: (value: number) => { fileReads = 0; dropAfterQuote = value; },
  setBudget: async (limitMicros: number) => db.transaction(async tx => { const old = await tx.get<object>(budgetPath); tx.set(budgetPath, { ...old, limitMicros }); }),
 };
}

test("one paid set claims the budget before either set can reserve", async () => {
 const f = await paidSetsFixture();
 const first = await f.prepare("still-forbidden-text");
 const second = await f.prepare("still-plate-state");
 const limit = Math.max(first.quote.costMicros, second.quote.costMicros);
 expect(first.quote.costMicros + second.quote.costMicros).toBeGreaterThan(limit);
 await f.setBudget(limit); f.block();
 const running = runStudioCheckSet(first);
 try {
  await Promise.race([f.entered.promise, running.then(() => { throw new Error("first read ended before counting"); })]);
  const before = f.fetch.served();
  expect(before).toBe(0);
  await expect(runStudioCheckSet(second)).rejects.toMatchObject({ detail: "Another judge read is running. Try again when it finishes." });
  expect(f.fetch.served()).toBe(before);
 } finally { f.resume.resolve(); }
 const result = await running;
 expect(result.results).toHaveLength(2);
 expect(f.fake.generations).toHaveLength(2);
 expect(await f.db.get(f.claimPath)).toBeNull();
});

test("a budget reduced after the set quote is refused before claiming or sending", async () => {
 const f = await paidSetsFixture();
 const first = await f.prepare("still-forbidden-text");
 expect(first.quote.costMicros).toBeGreaterThan(1);
 f.dropBudgetAfterQuote(first.quote.costMicros - 1);
 await expect(runStudioCheckSet(first)).rejects.toMatchObject({ code: "checks_budget_spent" });
 expect(f.fetch.served()).toBe(0);
 expect(await f.db.get(f.claimPath)).toBeNull();
});

test("a failed pre-send read releases the budget for another attempt", async () => {
 const f = await paidSetsFixture();
 const first = await f.prepare("still-forbidden-text");
 f.fake.inject("gemini.count-tokens", { kind: "status", status: 503 });
 await expect(runStudioCheckSet(first)).rejects.toThrow();
 const result = await runStudioCheckSet(first);
 expect(result.results).toHaveLength(2);
 expect(f.fake.generations).toHaveLength(2);
 expect(await f.db.get(f.claimPath)).toBeNull();
});

test("an expired budget claim can be taken over and fences its former owner", async () => {
 const f = await paidSetsFixture();
 const first = await f.prepare("still-forbidden-text");
 const second = await f.prepare("still-plate-state");
 f.block();
 const running = runStudioCheckSet(first);
 try {
  await Promise.race([f.entered.promise, running.then(() => { throw new Error("first read ended before counting"); })]);
  const claim = await f.db.get<{ expiresAtMs: number }>(f.claimPath);
  expect(claim).not.toBeNull();
  if (claim === null) throw new Error("missing claim");
  f.advance(claim.expiresAtMs + 1);
  const result = await runStudioCheckSet(second);
  expect(result.results).toHaveLength(2);
 } finally { f.resume.resolve(); }
 await expect(running).rejects.toThrow();
});

test("a replaced claim fences its former owner before any provider request", async () => {
 const f = await paidSetsFixture();
 const first = await f.prepare("still-forbidden-text");
 f.block();
 const running = runStudioCheckSet(first);
 try {
  await Promise.race([f.entered.promise, running.then(() => { throw new Error("first read ended before counting"); })]);
  await f.db.transaction(async tx => {
   const claim = await tx.get<Record<string, unknown>>(f.claimPath);
   if (claim === null) throw new Error("missing claim");
   tx.set(f.claimPath, { ...claim, owner: "replacement-owner" });
  });
 } finally { f.resume.resolve(); }
 await expect(running).rejects.toThrow();
 expect(f.fetch.served()).toBe(0);
});

test("expiry and a retry preserve an interrupted dispatched attempt", async () => {
 const f = await paidSetsFixture();
 const first = await f.prepare("still-forbidden-text");
 f.blockSend();
 const running = runStudioCheckSet(first);
 try {
  await Promise.race([f.entered.promise, running.then(() => { throw new Error("first read ended before dispatch"); })]);
  const claim = await f.db.get<{ expiresAtMs: number }>(f.claimPath);
  if (claim === null) throw new Error("missing claim");
  f.advance(claim.expiresAtMs + 1);
  await expect(runStudioCheckSet(first)).rejects.toThrow();
  const attempt = await f.db.get<{ state: string }>("studioChecks/still-forbidden-text~image/attempt/read");
  expect(attempt?.state).toBe("running");
 } finally { f.resume.resolve(); }
 await expect(running).rejects.toThrow();
});

test("a progressing set renews its bounded budget claim", async () => {
 const f = await paidSetsFixture();
 const first = await f.prepare("still-forbidden-text");
 f.advanceEachCount(16 * 60_000);
 const result = await runStudioCheckSet(first);
 expect(result.results).toHaveLength(2);
 expect(f.fake.generations).toHaveLength(2);
 expect(await f.db.get(f.claimPath)).toBeNull();
});

test("a completed set releases its claim for the next read", async () => {
 const f = await paidSetsFixture();
 const first = await f.prepare("still-forbidden-text");
 await runStudioCheckSet(first);
 const second = await f.prepare("still-forbidden-text");
 expect((await runStudioCheckSet(second)).results).toHaveLength(2);
 expect(f.fake.generations).toHaveLength(4);
});

test("an uncertain submission stays fenced after its budget claim expires", async () => {
 const f = await paidSetsFixture();
 const first = await f.prepare("still-forbidden-text");
 f.fake.inject("gemini.generate-content", { kind: "network_after_accept" });
 await expect(runStudioCheckSet(first)).rejects.toMatchObject({ code: "submission_unknown" });
 const claim = await f.db.get<{ expiresAtMs: number }>(f.claimPath);
 expect(claim).not.toBeNull();
 if (claim === null) throw new Error("missing uncertain claim");
 f.advance(claim.expiresAtMs + 1);
 const before = f.fetch.served();
 await expect(runStudioCheckSet(first)).rejects.toMatchObject({ name: "StudioCheckReadUnresolved" });
 expect(f.fetch.served()).toBe(before);
});
