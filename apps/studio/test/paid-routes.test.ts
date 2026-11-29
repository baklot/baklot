import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createStudioElevenLabsTransport } from "../../../packages/cli/src/studio/elevenlabs-transport.ts";
import { createStudioFalQueueTransport } from "../../../packages/cli/src/studio/fal-queue-transport.ts";
import { createStudioKieTransport } from "../../../packages/cli/src/studio/kie-transport.ts";
import { createStudioQuoteSource } from "../../../packages/cli/src/studio/quote-source.ts";
import { createStudioStillTransport } from "../../../packages/cli/src/studio/still-transport.ts";
import { createStudioTransport } from "../../../packages/cli/src/studio/transport.ts";
import { defaultClassRoutingRecords } from "../../../packages/core/src/default-class-routing.ts";
import { studioRouteFor } from "../../../packages/core/src/provider-endpoints.ts";
import { validateStudioPolicySnapshot } from "../../../packages/core/src/studio/policy.ts";
import { BudgetRepository, productionBudgetPath } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../../packages/pipeline/src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../../packages/pipeline/src/hosted/operation-class-settings.ts";
import { loadProviderCatalog, unitPrice } from "../../../packages/pipeline/src/hosted/provider-catalog.ts";
import { TariffRepository } from "../../../packages/pipeline/src/hosted/tariff-state.ts";
import { studioDigest, type StudioCredentials } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { hostedAccountKey } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { readStudioCallBudget, studioCallBudgetId } from "../../../packages/pipeline/src/hosted/studio/call-budget.ts";
import { advanceStudioMediaJob, type StudioMediaJobInput, type StudioMediaRuntime } from "../../../packages/pipeline/src/hosted/studio/media-jobs.ts";
import { commissionStudioProduction } from "../../../packages/pipeline/src/hosted/studio/production.ts";
import { readStudioLedger } from "../../../packages/pipeline/src/hosted/studio/provider-views.ts";
import { settleStudioOpenOperations } from "../../../packages/pipeline/src/hosted/studio/settlement.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../../packages/pipeline/src/hosted/studio/production-index.ts";
import type { StudioWorkRuntime } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";
import { MemoryArtifacts } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, f3Policy, f3Release } from "../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { createAtlasWireFake } from "../../../packages/providers/test/wire-fakes/atlas.ts";
import { createElevenLabsWireFake, ELEVENLABS_FAKE_API_KEY } from "../../../packages/providers/test/wire-fakes/elevenlabs.ts";
import { createKieWireFake } from "../../../packages/providers/test/wire-fakes/kie.ts";
import { createFalWireFake } from "../../../packages/providers/test/wire-fakes/fal.ts";
import { mountStudioWireFakes } from "../../../packages/providers/test/wire-fakes/mounts.ts";
import { accountPath, writeIdentity } from "../server/identity.ts";
import { PAID_ROUTE_PLAN, PAID_ROUTE_PLAN_MAX_MICROS, paidRoutePreflight, refusePaidRunOutsideCi, runPaidRoutePlan, type PaidRouteOutcome, type PaidRouteRun, type PaidRouteStep } from "../proof/paid-routes.ts";

const ACCOUNT = F3_ACCOUNT_ID;
const ADDRESS = { accountId: ACCOUNT, productionId: F3_PRODUCTION_ID };
const EMAIL = "proof@example.test";
const KEY = "fal-wire-fake-key";
const NOW = Date.UTC(2026, 10, 16);
const clock = () => NOW;

/** A real media admission and targeted scheduler over the repository's no-network fal fake. */
async function world(options: { readonly key?: boolean; readonly lost?: boolean; readonly cap?: number; readonly model?: string; readonly queue?: boolean } = {}) {
 const db = new MemoryStateDatabase();
 const artifacts = new MemoryArtifacts();
 const catalog = loadProviderCatalog();
 const routing = defaultClassRoutingRecords({ productionId: ADDRESS.productionId, catalog: catalog.entries, operationClasses: options.queue ? ["poc-study", "still-edit"] : ["poc-study"] }).records;
 await commissionStudioProduction(db, { ...ADDRESS, budgetLimitMicros: 1_000_000, policy: f3Policy(), classRouting: routing }, { clock });
 await db.transaction(async (tx) => {
  writeIdentity(tx, EMAIL, ACCOUNT, NOW);
  tx.create(studioIndexPath(ACCOUNT), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: ADDRESS.productionId, createdAt: new Date(NOW).toISOString() }] });
  tx.create(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 1, classes: { "poc-study": { maxOperationMicroUsd: options.cap ?? 10_000 }, ...(options.queue ? { "still-edit": { maxOperationMicroUsd: 100_000 } } : {}) } });
  if (options.key !== false) tx.create(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, "fal")}`, { schema: 1, revision: 1, state: "active" });
 });
 const fake = createFalWireFake({ apiKey: KEY, ...(options.queue ? { statusScript: ["COMPLETED"] as const } : {}) });
 const fakeFetch = mountStudioWireFakes({ fal: fake });
 const fetcher: typeof fakeFetch = async (url, init) => {
  const response = await fakeFetch(url, init);
  if (options.lost && init?.method === "POST") throw new Error("response lost after the fake accepted the request");
  return response;
 };
 const credentials: StudioCredentials = {
  forOperation: async () => options.key === false ? null : KEY,
  forRead: async () => options.key === false ? null : KEY,
 };
 const quotes = createStudioQuoteSource({ db, accountId: ACCOUNT, store: artifacts, tariffs: new TariffRepository(db, ACCOUNT, {}, clock), credentials, catalog: () => catalog, clock });
 const still = createStudioStillTransport({ fal: { apiKey: KEY, fetch: fetcher } });
 const media: StudioMediaRuntime = {
  release: f3Release(), transport: createStudioTransport({ still, video: still, ...(options.queue ? { falQueue: createStudioFalQueueTransport({ fetch: fetcher }) } : {}) }), quotes, artifacts, credentials,
  pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: 60_000 }, catalog: () => catalog,
  maxClockSkewMs: 0, workerId: "paid-routes-fake", leaseMs: 60_000, clock,
  ...(options.queue ? { providerInput: () => ({ sign: async () => ({ url: "https://storage.googleapis.com/fake-signed-input", expiresAtMs: NOW + 100_000 }), minValidityMs: 10, maxValidityMs: 100_000, allowedHosts: ["storage.googleapis.com"] }) } : {}),
  measuredDuration: async () => null,
  downloadMedia: async (_endpoint, url) => {
   const response = await fetcher(url);
   if (!response.ok) throw new Error(`fake download ${response.status}`);
   return { bytes: new Uint8Array(await response.arrayBuffer()), mediaType: response.headers.get("content-type") ?? "application/octet-stream" };
  },
 };
 const work: StudioWorkRuntime = {
  db, clock, maxClockSkewMs: 0, workerId: "paid-routes-sweep-fake", leaseMs: 60_000, releaseKey: studioDigest({ release: "fake" }),
  stepMedia: async (address, actionId) => (await advanceStudioMediaJob(db, address, actionId, media)).kind,
  stepGeneration: async () => { throw new Error("generation is not enabled in this fixture"); },
  afterWork: async () => "delivered",
  reconcileUnknown: async () => "held",
  settle: async () => 0,
  productions: async () => [ADDRESS.productionId],
  log: () => { },
 };
 const job: StudioMediaJobInput = {
  operationClass: "poc-study", unit: { kind: "proof", id: "fal-still" }, stationId: "proof-of-concept", scope: null,
  draft: { kind: "image", prompt: "A bright studio room with no writing", steering: [], width: 320, height: 180, aspect: "16:9" },
  technique: null, pin: { provider: "fal", model: options.model ?? "fal-ai/flux/schnell" }, attempt: 1,
  result: options.queue ? { artifactId: "shot-still/fake-input/1", type: "shot-still", summary: "Fake edit input", inputs: [] } : { artifactId: "poc-study/fal-still/1", type: "poc-study", summary: "Proof-of-concept image", inputs: [] },
 };
 const input: PaidRouteRun = {
  db, address: ADDRESS, proofEmail: EMAIL, proofAccountId: ACCOUNT, productionAllocationMicros: 1_000_000,
  cases: { "fal-still": { job, maximumMicros: 10_000 } }, work, artifacts, clock, selected: ["fal-still"],
 };
 return { db, artifacts, fake, input, job };
}

class SpoolArtifacts extends MemoryArtifacts {
 override async put(source: Uint8Array | string, mediaType: string) {
  return super.put(typeof source === "string" && isAbsolute(source) ? new Uint8Array(await readFile(source)) : source, mediaType);
 }
}

/** The real quote source, admission, scheduler and settlement, with only documented in-process vendor wires. */
async function mediaWireWorld(kind: "kie-music" | "elevenlabs-speech" | "elevenlabs-sound" | "atlas-still", omitCredits = false) {
 const db = new MemoryStateDatabase();
 const artifacts = new SpoolArtifacts();
 const catalog = loadProviderCatalog();
 const directory = await mkdtemp(join(tmpdir(), "paid-routes-fake-spool-"));
 let released = false;
 const spool = {
  bytes: 1024 * 1024, directory,
  get released() { return released; },
  async release() { if (!released) { await rm(directory, { recursive: true, force: true }); released = true; } return true; },
 };
 const keyFor = (provider: string): string | null => provider === "kie" ? "kie-fake-key"
  : provider === "elevenLabs" ? ELEVENLABS_FAKE_API_KEY : provider === "atlasCloud" ? "atlas-fake-key" : null;
 const common = { unit: { kind: "proof", id: kind }, scope: null, technique: null, attempt: 1 } as const;
 let job: StudioMediaJobInput;
 if (kind === "kie-music") job = {
  ...common, operationClass: "temp-score", stationId: "animatic",
  draft: { kind: "music", brief: "Slow strings", title: "Scene", durationSeconds: 10, instrumental: true },
  pin: { provider: "kie", model: "suno/v6" }, result: { artifactId: "score/fake-music/1", type: "score-take", summary: "Fake music", inputs: [] },
 };
 else if (kind === "elevenlabs-speech") job = {
  ...common, operationClass: "scratch-narration", stationId: "animatic",
  draft: { kind: "speech", text: "A spoken line.", voice: { provider: "elevenLabs", id: "voice-1" }, languageCode: null, settings: null },
  pin: { provider: "elevenLabs", model: "eleven_v4" }, result: { artifactId: "voice/fake-speech/1", type: "voice-take", summary: "Fake speech", inputs: [] },
 };
 else if (kind === "elevenlabs-sound") job = {
  ...common, operationClass: "sound-effect", stationId: "sound",
  draft: { kind: "sound_effect", description: "A door closing", durationSeconds: 2 },
  pin: { provider: "elevenLabs", model: "eleven_text_to_sound_v2" }, result: { artifactId: "sound/fake-effect/1", type: "sound", summary: "Fake sound", inputs: [] },
 };
 else job = {
  ...common, operationClass: "poc-study", stationId: "proof-of-concept",
  draft: { kind: "image", prompt: "A bright studio room with no writing", steering: [], width: 320, height: 180, aspect: "16:9" },
  pin: { provider: "atlasCloud", model: "atlas:black-forest-labs/flux-dev" }, result: { artifactId: "poc-study/atlas/1", type: "poc-study", summary: "Fake Atlas still", inputs: [] },
 };
 const routing = defaultClassRoutingRecords({ productionId: ADDRESS.productionId, catalog: catalog.entries, operationClasses: [job.operationClass] }).records;
 await commissionStudioProduction(db, { ...ADDRESS, budgetLimitMicros: 1_000_000, policy: f3Policy(), classRouting: routing }, { clock });
 const provider = job.pin!.provider;
 await db.transaction(async (tx) => {
  writeIdentity(tx, EMAIL, ACCOUNT, NOW);
  tx.create(studioIndexPath(ACCOUNT), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: ADDRESS.productionId, createdAt: new Date(NOW).toISOString() }] });
  tx.create(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 1, classes: { [job.operationClass]: { maxOperationMicroUsd: 200_000 } } });
  tx.create(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, provider)}`, { schema: 1, revision: 1, state: "active" });
 });
 const kie = createKieWireFake({ apiKey: "kie-fake-key", steps: [{ state: "success" }], creditsConsumed: omitCredits ? null : 1 });
 const elevenLabs = createElevenLabsWireFake();
 const atlasCloud = createAtlasWireFake();
 const fetcher = mountStudioWireFakes({ kie, elevenLabs, atlasCloud });
 const credentials: StudioCredentials = {
  forOperation: async (operation) => keyFor(operation.provider),
  forRead: async (name) => keyFor(name),
 };
 const quotes = createStudioQuoteSource({ db, accountId: ACCOUNT, store: artifacts, tariffs: new TariffRepository(db, ACCOUNT, {}, clock), credentials, atlas: { fetch: fetcher }, catalog: () => catalog, clock });
 const still = createStudioStillTransport({ atlas: { apiKey: "atlas-fake-key", fetch: fetcher } });
 const transport = createStudioTransport({ still, video: still, kie: createStudioKieTransport({ fetch: fetcher }), elevenLabs: createStudioElevenLabsTransport({ fetch: fetcher, spool }) });
 const media: StudioMediaRuntime = {
  release: f3Release(), transport, quotes, artifacts, credentials,
  pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: 60_000 }, catalog: () => catalog,
  maxClockSkewMs: 0, workerId: "paid-routes-media-fake", leaseMs: 60_000, clock,
  measuredDuration: async () => null,
  downloadMedia: async (_endpoint, url) => {
   const response = await fetcher(url);
   if (!response.ok) throw new Error(`fake download ${response.status}`);
   return { bytes: new Uint8Array(await response.arrayBuffer()), mediaType: response.headers.get("content-type") ?? "application/octet-stream" };
  },
 };
 const work: StudioWorkRuntime = {
  db, clock, maxClockSkewMs: 0, workerId: "paid-routes-media-sweep", leaseMs: 60_000, releaseKey: studioDigest({ release: "fake-media" }),
  stepMedia: async (address, actionId) => (await advanceStudioMediaJob(db, address, actionId, media)).kind,
  stepGeneration: async () => { throw new Error("shot generation is not enabled"); },
  afterWork: async () => "delivered",
  reconcileUnknown: async () => "held",
  settle: async (address) => (await settleStudioOpenOperations(db, address, {
   store: artifacts, readBytes: async (digest) => artifacts.bytesOf(digest).bytes,
   resolveCredential: async (name) => keyFor(name), fetchImpl: fetcher, catalog: () => catalog, clock,
  })).filter((result) => result.status === "settled").length,
  productions: async () => [ADDRESS.productionId],
  log: () => { },
 };
 const input: PaidRouteRun = {
  db, address: ADDRESS, proofEmail: EMAIL, proofAccountId: ACCOUNT, productionAllocationMicros: 1_000_000,
  cases: { [kind]: { job, maximumMicros: 200_000 } }, work, artifacts, clock, selected: [kind],
 };
 return { input, db, kie, elevenLabs, atlasCloud, close: async () => { await spool.release(); } };
}

describe("paid route acceptance", () => {
 test("the 21 planned wires use actual configured route entries, number the rows of L-PROV 12, and name each input as an earlier step's output", () => {
  expect(PAID_ROUTE_PLAN).toHaveLength(21);
  expect(new Set(PAID_ROUTE_PLAN.map((step) => step.id)).size).toBe(21);
  expect(PAID_ROUTE_PLAN.map((step) => step.n).sort((a, b) => a - b)).toEqual(Array.from({ length: 21 }, (_, index) => index + 1));
  for (const [index, step] of PAID_ROUTE_PLAN.entries()) {
   const route = studioRouteFor(step.route.provider, step.route.operationClass);
   if (route === null) throw new Error(`route ${step.id} is not configured`);
   expect(step.route).toEqual(route);
   for (const source of step.sources) expect(PAID_ROUTE_PLAN.slice(0, index).some((earlier) => earlier.id === source.split("#")[0])).toBe(true);
  }
  expect(PAID_ROUTE_PLAN.find((step) => step.id === "kie-lip-sync")?.sources).toEqual(["kie-shot", "atlas-speech"]);
  expect(PAID_ROUTE_PLAN.find((step) => step.id === "fal-still-edit")?.sources).toEqual(["kie-shot#still"]);
  expect(PAID_ROUTE_PLAN.filter((step) => step.deferred !== null).map((step) => step.id)).toEqual(["oxen-shot"]);
 });

 test("a paid run is refused anywhere but the protected, manually dispatched main-branch workflow", () => {
  const ci = { CI: "true", GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main" };
  expect(() => refusePaidRunOutsideCi({})).toThrow("only in the protected");
  expect(() => refusePaidRunOutsideCi(ci)).not.toThrow();
  for (const bad of [{ CI: "false" }, { GITHUB_ACTIONS: "" }, { GITHUB_EVENT_NAME: "push" }, { GITHUB_REF: "refs/heads/feature" }, { GITHUB_REF: "refs/heads/main2" }]) {
   expect(() => refusePaidRunOutsideCi({ ...ci, ...bad })).toThrow("only in the protected");
  }
 });

 test("preflight refuses a different identity, a missing budget and allocations above the route ceiling before enqueue", async () => {
  const w = await world();
  await expect(paidRoutePreflight({ ...w.input, proofAccountId: "another-account" })).rejects.toThrow("existing protected proof account");
  await expect(paidRoutePreflight({ ...w.input, proofEmail: "wrong@example.test" })).rejects.toThrow("does not already exist");
  await expect(paidRoutePreflight({ ...w.input, productionAllocationMicros: PAID_ROUTE_PLAN_MAX_MICROS + 1 })).rejects.toThrow("at most");
  await w.db.transaction(async (tx) => { tx.delete(productionBudgetPath(ACCOUNT, ADDRESS.productionId)); });
  await expect(runPaidRoutePlan(w.input)).rejects.toThrow("production budget");
  expect(w.fake.requests).toHaveLength(0);
 });

 test("a missing configuration refuses every sendable route without claiming a pass, and only lists Oxen.ai", async () => {
  const w = await world();
  const { selected: _selected, ...all } = w.input;
  const result = await runPaidRoutePlan({ ...all, cases: {} });
  expect(result).toHaveLength(21);
  expect(result.filter((entry) => entry.status === "refused")).toHaveLength(20);
  expect(result.filter((entry) => entry.status === "deferred").map((entry) => entry.step)).toEqual(["oxen-shot"]);
  expect(result.some((entry) => "evidence" in entry)).toBe(false);
  expect(w.fake.requests).toHaveLength(0);
 });

 test("a class cap above the exact case maximum refuses before any provider request", async () => {
  const w = await world({ cap: 20_000 });
  expect(await runPaidRoutePlan(w.input)).toEqual([{ step: "fal-still", status: "refused", reason: expect.stringContaining("class cap") }]);
  expect(w.fake.requests).toHaveLength(0);
 });

 test("missing credentials and unknown sourced prices hold without dispatch", async () => {
  for (const options of [{ key: false }, { model: "flux-schnell" }] as const) {
   const w = await world(options);
   const result = await runPaidRoutePlan(w.input);
   expect(result[0]).toMatchObject({ step: "fal-still", status: "refused" });
   expect(w.fake.requests.filter((request) => request.method === "POST")).toHaveLength(0);
   expect((await new BudgetRepository(w.db, ACCOUNT).getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
  }
 });

 test("SR1-PROOF-SPEND-CAPS: on a proof-marked account the studio's own policy holds a media class that has no proof ceiling, before any provider request", async () => {
  const w = await world();
  await w.db.transaction(async (tx) => {
   tx.set(accountPath(ACCOUNT), { format: "studio-account-v1", email: EMAIL, createdAt: NOW, proof: { kind: "operator-proof", email: EMAIL } });
  });
  const result = await runPaidRoutePlan(w.input);
  expect(result[0]).toMatchObject({ step: "fal-still", status: "pending", reason: "the provider action has not reached a recorded result" });
  expect(w.fake.requests.filter((request) => request.method === "POST")).toHaveLength(0);
  expect((await new BudgetRepository(w.db, ACCOUNT).getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
  expect(await readStudioLedger(w.db, ADDRESS)).toMatchObject({ rows: [] });
 });

 test("the documented fal fake reaches real admission, scheduler, artifact and ledger, without fabricating settlement", async () => {
  const w = await world();
  const result = await runPaidRoutePlan(w.input);
  expect(result[0]).toMatchObject({
   step: "fal-still", status: "awaiting_settlement", evidence: { provider: "fal", model: "fal-ai/flux/schnell", endpointId: "fal.flux", quoteSource: "provider_facts", settledMicros: null, basis: "pending" },
  });
  expect(w.fake.requests.filter((request) => request.method === "POST")).toHaveLength(1);
  const rows = (await readStudioLedger(w.db, ADDRESS)).rows;
  expect(rows).toHaveLength(1);
  expect(rows[0]?.reservedMicros).toBeGreaterThan(0);
  expect(rows[0]?.maximumMicros).toBeLessThanOrEqual(10_000);
  const outcome = result[0];
  if (outcome === undefined || !("evidence" in outcome)) throw new Error("paid route has no evidence");
  const action = (await w.db.listActions(hostedAccountKey(ACCOUNT), ADDRESS.productionId)).find((entry) => entry.id === outcome.evidence.actionId);
  const budgetId = studioCallBudgetId("decision", `paid-route-${studioDigest({ step: "fal-still", job: w.job, maximumMicros: 10_000 })}`);
  expect(action?.spendBudgetId).toBe(budgetId);
  expect(await readStudioCallBudget(w.db, ADDRESS, budgetId)).toMatchObject({ ceilingMicros: 10_000, committedMicros: rows[0]?.maximumMicros });
  const again = await runPaidRoutePlan(w.input);
  expect(again[0]).toMatchObject({ step: "fal-still", status: "awaiting_settlement" });
  expect(w.fake.requests.filter((request) => request.method === "POST")).toHaveLength(1);
 });

 test("a new production cannot reset the existing account's held proof money", async () => {
  const w = await world();
  await runPaidRoutePlan(w.input);
  const held = (await readStudioLedger(w.db, ADDRESS)).rows[0]?.reservedMicros;
  if (held === undefined || held <= 0) throw new Error("fake operation has no reserved amount");
  const productionId = `${ADDRESS.productionId}-second`;
  const policy = f3Policy();
  const checked = validateStudioPolicySnapshot({
   ...policy, productionId,
   memberships: policy.memberships.map((member) => member.scope === "production" && member.scopeId === policy.productionId ? { ...member, scopeId: productionId } : member),
  });
  if (!checked.valid) throw new Error("second production policy is invalid");
  await commissionStudioProduction(w.db, { accountId: ACCOUNT, productionId, budgetLimitMicros: 500_000, policy: checked.value }, { clock });
  await w.db.transaction(async (tx) => {
   tx.set(studioIndexPath(ACCOUNT), {
    format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [
     { productionId: ADDRESS.productionId, createdAt: new Date(NOW).toISOString() },
     { productionId, createdAt: new Date(NOW + 1).toISOString() },
    ]
   });
  });
  const preflight = await paidRoutePreflight({ ...w.input, address: { accountId: ACCOUNT, productionId }, productionAllocationMicros: 500_000 });
  expect(preflight).toEqual({ totalMicros: held, unspentAllocationMicros: 500_000 });
  expect(w.fake.requests.filter((request) => request.method === "POST")).toHaveLength(1);
 });

 test("a response lost after fake acceptance remains held and is never sent again", async () => {
  const w = await world({ lost: true });
  expect((await runPaidRoutePlan(w.input))[0]).toMatchObject({ step: "fal-still", status: "unknown" });
  expect((await readStudioLedger(w.db, ADDRESS)).rows[0]).toMatchObject({ state: "unknown", hold: { reason: "submission_unknown" } });
  expect((await runPaidRoutePlan(w.input))[0]).toMatchObject({ step: "fal-still", status: "unknown" });
  expect(w.fake.requests.filter((request) => request.method === "POST")).toHaveLength(1);
 });

 test("a downstream request cannot substitute an unproven source or bypass human shot approval", async () => {
  const w = await world();
  const result = await runPaidRoutePlan({ ...w.input, cases: {}, selected: ["fal-still-edit", "kie-shot", "gemini-video-read"] });
  expect(result).toEqual([
   { step: "kie-shot", status: "refused", reason: expect.stringContaining("owner-approved still") },
   { step: "fal-still-edit", status: "refused", reason: expect.stringContaining("explicit request") },
   { step: "gemini-video-read", status: "refused", reason: expect.stringContaining("model-call") },
  ]);
  expect(w.fake.requests).toHaveLength(0);
 });

 test("a forged earlier image cannot be used as an edit input", async () => {
  const w = await world();
  const job: StudioMediaJobInput = {
   ...w.job, operationClass: "still-edit", unit: { kind: "proof", id: "fal-still-edit" }, stationId: "sources",
   draft: { kind: "image_edit", base: { artifactId: "shot-still/forged/1", revision: 1, digest: `sha256:${"a".repeat(64)}`, mediaType: "image/png", durationSeconds: null }, instruction: "Change the light", area: null },
   technique: "edit-by-note", pin: { provider: "fal", model: "fal-ai/flux-pro/kontext" },
  };
  const result = await runPaidRoutePlan({ ...w.input, cases: { "fal-still-edit": { job, maximumMicros: 10_000 } }, selected: ["fal-still-edit"] });
  expect(result[0]).toMatchObject({ step: "fal-still-edit", status: "refused", reason: expect.stringContaining("recorded outputs") });
  expect(w.fake.requests).toHaveLength(0);
 });

 test("fal edit starts from its shot's recorded still and resumes the same queue job across sweeps", async () => {
  const w = await world({ queue: true });
  const initial = (await runPaidRoutePlan(w.input))[0];
  if (!initial || !("evidence" in initial) || initial.evidence.artifact === null) throw new Error("fake still was not recorded");
  const still = initial.evidence.artifact;
  const job: StudioMediaJobInput = {
   operationClass: "still-edit", unit: { kind: "proof", id: "fal-still-edit" }, stationId: "sources", scope: null,
   draft: { kind: "image_edit", base: still, instruction: "Change the light", area: null },
   technique: "edit-by-note", pin: { provider: "fal", model: "fal-ai/flux-pro/kontext" }, attempt: 1,
   result: { artifactId: "shot-still/fake-edited/1", type: "shot-still", summary: "Fake still edit", inputs: [] },
  };
  // The shot's own run is the composition's (paid-composition.test.ts). Here a stand-in hands the edit the still the fake already made.
  const runShot = async (step: PaidRouteStep): Promise<PaidRouteOutcome> => ({ step: step.id, status: "awaiting_settlement", evidence: { ...initial.evidence, step: step.id, still } });
  const input: PaidRouteRun = {
   ...w.input, runShot, cases: { ...w.input.cases, "fal-still-edit": { job, maximumMicros: 100_000 } },
   selected: ["fal-still", "kie-shot", "fal-still-edit"],
  };
  const editOf = async (): Promise<PaidRouteOutcome | undefined> => (await runPaidRoutePlan(input)).find((entry) => entry.step === "fal-still-edit");
  expect(await editOf()).toMatchObject({ step: "fal-still-edit", status: "pending" });
  expect(await editOf()).toMatchObject({ step: "fal-still-edit", status: "pending" });
  expect(await editOf()).toMatchObject({ step: "fal-still-edit", status: "awaiting_settlement", evidence: { provider: "fal", endpointId: "fal.queue", quoteSource: "provider_facts" } });
  expect(w.fake.jobs).toHaveLength(1);
  expect(w.fake.requests.filter((request) => request.method === "POST" && request.url.includes("queue.fal.run"))).toHaveLength(1);
 });

 test("KIE music resumes the same accepted fake job and settles its captured credit receipt", async () => {
  const w = await mediaWireWorld("kie-music");
  try {
   expect((await runPaidRoutePlan(w.input))[0]).toMatchObject({ step: "kie-music", status: "pending" });
   expect(w.kie.jobs()).toHaveLength(1);
   const next = (await runPaidRoutePlan(w.input))[0];
   expect(next).toMatchObject({ step: "kie-music", status: "settled", evidence: { provider: "kie", model: "suno/v6", endpointId: "kie.music", quoteSource: "provider_facts", basis: "provisional" } });
   if (!next || !("evidence" in next)) throw new Error("KIE result has no recorded evidence");
   const credit = unitPrice("kie", "credit");
   if (!credit) throw new Error("KIE's sourced credit rate is unavailable");
   expect(next.evidence.settledMicros).toBe(credit.amountMicroUsd);
   expect(w.kie.jobs()).toHaveLength(1);
   expect(w.kie.requests.filter((request) => request.url.includes("/jobs/createTask"))).toHaveLength(1);
   expect(w.kie.requests.filter((request) => request.url.includes("/jobs/recordInfo"))).toHaveLength(1);
  } finally { await w.close(); }
 });

 test("KIE's missing credit receipt remains held after the fake result and is not resent", async () => {
  const w = await mediaWireWorld("kie-music", true);
  try {
   expect((await runPaidRoutePlan(w.input))[0]).toMatchObject({ status: "pending" });
   expect((await runPaidRoutePlan(w.input))[0]).toMatchObject({ status: "awaiting_settlement", evidence: { provider: "kie", settledMicros: null, basis: "pending" } });
   const row = (await readStudioLedger(w.db, ADDRESS)).rows[0];
   expect(row?.reservedMicros).toBeGreaterThan(0);
   expect(row?.state).toBe("result_ready");
   expect((await runPaidRoutePlan(w.input))[0]).toMatchObject({ status: "awaiting_settlement" });
   expect(w.kie.jobs()).toHaveLength(1);
  } finally { await w.close(); }
 });

 test("ElevenLabs speech settles only from its fake character-cost receipt and catalog rate", async () => {
  const w = await mediaWireWorld("elevenlabs-speech");
  try {
   const result = (await runPaidRoutePlan(w.input))[0];
   expect(result).toMatchObject({ step: "elevenlabs-speech", status: "settled", evidence: { provider: "elevenLabs", model: "eleven_v4", endpointId: "elevenlabs.tts", basis: "provisional" } });
   if (!result || !("evidence" in result)) throw new Error("speech result has no evidence");
   const rate = loadProviderCatalog().entry("elevenLabs", "eleven_v4")?.quoteRate;
   if (!rate || !("value" in rate)) throw new Error("speech rate is unavailable");
   expect(result.evidence.settledMicros).toBe(Math.ceil(rate.value.amountMicroUsd * "A spoken line.".length / 1000));
   expect(w.elevenLabs.generations.map((entry) => entry.route)).toEqual(["elevenlabs.tts"]);
   expect((await runPaidRoutePlan(w.input))[0]).toMatchObject({ status: "settled" });
   expect(w.elevenLabs.generations).toHaveLength(1);
  } finally { await w.close(); }
 });

 test("ElevenLabs sound effect stays refused when its catalog rate is unknown", async () => {
  const w = await mediaWireWorld("elevenlabs-sound");
  try {
   const result = (await runPaidRoutePlan(w.input))[0];
   expect(result).toMatchObject({ step: "elevenlabs-sound", status: "refused" });
   expect(w.elevenLabs.generations).toHaveLength(0);
   expect((await readStudioLedger(w.db, ADDRESS)).rows).toHaveLength(0);
  } finally { await w.close(); }
 });

 test("Atlas still refuses an exact request the captured fake price does not quote", async () => {
  const w = await mediaWireWorld("atlas-still");
  try {
   const result = (await runPaidRoutePlan(w.input))[0];
   expect(result).toMatchObject({ step: "atlas-still", status: "refused" });
   expect(w.atlasCloud.requests.some((request) => request.url.includes("/model/calculate"))).toBe(true);
   expect(w.atlasCloud.jobs).toHaveLength(0);
   expect((await readStudioLedger(w.db, ADDRESS)).rows).toHaveLength(0);
  } finally { await w.close(); }
 });

 test("KIE loss after fake acceptance never issues a second task", async () => {
  const w = await mediaWireWorld("kie-music");
  try {
   w.kie.inject("kie.createTask", { kind: "network_after_accept" });
   expect((await runPaidRoutePlan(w.input))[0]).toMatchObject({ status: "unknown" });
   expect(w.kie.jobs()).toHaveLength(1);
   expect((await runPaidRoutePlan(w.input))[0]).toMatchObject({ status: "unknown" });
   expect(w.kie.jobs()).toHaveLength(1);
   expect(w.kie.requests.filter((request) => request.url.includes("/jobs/createTask"))).toHaveLength(1);
  } finally { await w.close(); }
 });

 test("the plan names all unavailable shot, mesh and model-call entries instead of counting them as passes, and lists Oxen.ai without selecting it", async () => {
  const w = await world();
  const selected = ["kie-shot", "atlas-shot", "oxen-shot", "fal-mesh", "atlas-mesh", "openai-image-read", "gemini-image-read", "gemini-video-read", "gemini-audio-read"];
  const result = await runPaidRoutePlan({ ...w.input, selected, cases: {} });
  expect(result).toHaveLength(selected.length);
  for (const entry of result) {
   if (entry.step === "oxen-shot") {
    expect(entry).toMatchObject({ status: "deferred", reason: expect.stringContaining("D5") });
    continue;
   }
   expect(entry.status).toBe("refused");
   if (entry.status !== "refused") throw new Error("an unavailable entry did not refuse");
   if (entry.step.endsWith("-shot")) expect(entry.reason).toContain("owner-approved still");
   else if (entry.step.endsWith("-mesh")) expect(entry.reason).toBe("mesh_delivery");
   else expect(entry.reason).toContain("model-call");
  }
  expect(w.fake.requests).toHaveLength(0);
 });
});
