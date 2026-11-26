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
  await commissionStudioProduction(db, { accountId: actor.accountId, productionId: "film", budgetLimitMicros: 100_000_000, policy: { ...f3Policy(), productionId: "film" }, classRouting: [{ schemaVersion: 1, scope: { kind: "class", operationClass: "gate-instrument" }, rules: { permitted: [model], mode: "cheapest_eligible", fallback: false, estimates: false } }] }, { clock });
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
  const options = { db, sources, actor, instrument: "still-forbidden-text", medium, productionId: "film", port, keys, catalog: () => catalog, clock };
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
  await expect(quoteStudioCheckRead({ ...options, productionId: "not-owned" })).rejects.toMatchObject({ code: "not_found" });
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
    return body({ get: path => { if (path === studioResumeHoldPath({ accountId: actor.accountId, productionId: "film" })) fenceRead = true; return tx.get(path); }, create: (path, value) => { check(path); tx.create(path, value); }, set: (path, value) => { check(path); tx.set(path, value); }, delete: path => { check(path); tx.delete(path); } });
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
  await commissionStudioProduction(db, { accountId: actor.accountId, productionId: "other-film", budgetLimitMicros: 100_000_000, policy: { ...f3Policy(), productionId: "other-film" }, classRouting: [{ schemaVersion: 1, scope: { kind: "class", operationClass: "gate-instrument" }, rules: { permitted: [model], mode: "cheapest_eligible", fallback: false, estimates: false } }] }, { clock });
  const beforeRetry = await readStudioCheckView(db, sources, options.instrument, medium, actor, quote.judge);
  goodFake.inject("gemini.count-tokens", { kind: "status", status: 503 });
  await expect(runStudioCheckSet({ ...options, measure: { measure: async () => ({ unavailable: "not used" }) }, viewDigest: beforeRetry.viewDigest, judge: quote.judge })).rejects.toThrow();
  const generations = goodFake.generations.length + badFake.generations.length;
  await runStudioCheckSet({ ...options, productionId: "other-film", measure: { measure: async () => ({ unavailable: "not used" }) }, viewDigest: beforeRetry.viewDigest, judge: quote.judge });
  expect(goodFake.generations.length + badFake.generations.length).toBe(generations + 2);
  const next = await readStudioCheckView(db, sources, options.instrument, medium, actor, quote.judge);
  badFake.inject("gemini.generate-content", { kind: "network_after_accept" });
  await expect(runStudioCheckSet({ ...options, measure: { measure: async () => ({ unavailable: "not used" }) }, viewDigest: next.viewDigest, judge: quote.judge })).rejects.toMatchObject({ code: "submission_unknown" });
  const calls = guard.served();
  await expect(runStudioCheckSet({ ...options, productionId: "other-film", measure: { measure: async () => ({ unavailable: "not used" }) }, viewDigest: next.viewDigest, judge: quote.judge })).rejects.toThrow();
  expect(guard.served()).toBe(calls);
 });
});
