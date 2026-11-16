import { describe, expect, test } from "bun:test";
import { defaultClassRoutingRecords } from "../../../core/src/default-class-routing.ts";
import { MODEL_CAPABILITIES, type CatalogEntry, type Fact } from "../../../core/src/provider-catalog-entry.ts";
import { OPERATION_CLASSES, type OperationClass } from "../../../core/src/operation-classes.ts";
import { STUDIO_QUOTE_READS, STUDIO_ROUTES, studioRouteFor, type StudioRoute } from "../../../core/src/provider-endpoints.ts";
import { paidFetch } from "../../../core/src/spend-authority.ts";
import type { CreativeStation } from "../../../core/src/studio/common.ts";
import { BudgetRepository, reservationPath, type Reservation } from "../../src/hosted/budget-state.ts";
import { createOwnedArtifactStore } from "../../src/hosted/artifact-registry-v2.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { readOperationLedger } from "../../src/hosted/operation-ledger.ts";
import { hostedOperationPath, operationInputDigest, operationTransportDigest, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, ProductionRepository, type Action, type Json, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import type { ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioArtifactPointerPath, studioArtifactRevisionPath, studioDigest, type StudioInputRef, type StudioMediaRequest, type StudioMediaRequestDraft, type StudioMediaTransport, type StudioQuoteSource } from "../../src/hosted/studio/contract.ts";
import { studioLibraryAddress, ensureStudioLibrary } from "../../src/hosted/studio/library.ts";
import { advanceStudioMediaJob, cancelStudioMediaJob, enqueueStudioMediaJob, readStudioMediaJob, type StudioMediaJobInput, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import { publishStudioProviderInput } from "../../src/hosted/studio/provider-asset.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { authorizeStudioQuoteRead, recordStudioQuoteEvidence, STUDIO_QUOTE_EVIDENCE_FORMAT } from "../../src/hosted/studio/quotes.ts";
import { clearStudioOpenWork, markStudioOpenWork, readStudioOpenWork } from "../../src/hosted/studio/work-index.ts";
import { MemoryArtifacts } from "./fixtures/produce-flow.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, f3Policy, f3Release } from "./fixtures/produce-production.ts";

const ACCOUNT = F3_ACCOUNT_ID;
const ADDRESS = { accountId: ACCOUNT, productionId: F3_PRODUCTION_ID };
const LIBRARY = studioLibraryAddress(ACCOUNT);
const NOW = Date.UTC(2026, 10, 16);
const UNKNOWN = { unknown: true } as const;
const fact = <T>(value: T): Fact<T> => ({ value, source: { kind: "measurement", observedAt: "2026-11-16T00:00:00Z" } });

function entry(provider: string, model: string, operationClass: OperationClass): CatalogEntry {
 return {
  schemaVersion: 1, provider, model, name: model, identity: UNKNOWN, quoteRate: UNKNOWN, operationClasses: [operationClass],
  capabilities: Object.fromEntries(MODEL_CAPABILITIES.map((name) => [name, fact(true)])) as CatalogEntry["capabilities"],
  limits: { durationSeconds: UNKNOWN, aspectRatios: UNKNOWN, resolutions: UNKNOWN, inputBytes: UNKNOWN, promptChars: UNKNOWN },
  outputHosts: UNKNOWN, rate: { requestsPerMinute: UNKNOWN, concurrentJobs: UNKNOWN }, region: UNKNOWN,
  licence: { commercialUse: fact("allowed" as const) }, deprecation: UNKNOWN, listPrice: UNKNOWN, revision: `sha256:${"2".repeat(64)}`,
 };
}
function catalogOf(entries: readonly CatalogEntry[]): ProviderCatalog {
 return { revision: `sha256:${"3".repeat(64)}`, entries, entry: (provider, model) => entries.find((item) => item.provider === provider && item.model === model), forClass: (operationClass) => entries.filter((item) => item.operationClasses.includes(operationClass)) };
}
interface Harness {
 readonly db: MemoryStateDatabase;
 readonly store: MemoryArtifacts;
 readonly budget: BudgetRepository;
 readonly runtime: StudioMediaRuntime;
 readonly sent: StudioMediaRequest[];
 readonly quoted: StudioMediaRequest[];
 readonly providers: readonly string[];
 setNow(value: number): void;
 setDuration(value: number | null): void;
 setSend(mode: "result" | "pending" | "lost"): void;
}
async function world(operationClass: OperationClass, providers: readonly string[], options: { library?: boolean; routing?: boolean; prices?: Readonly<Record<string, number>> } = {}): Promise<Harness> {
 const db = new MemoryStateDatabase();
 const store = new MemoryArtifacts();
 const entries = providers.map((provider) => entry(provider, `test-${provider}`, operationClass));
 const catalog = catalogOf(entries);
 const routing = defaultClassRoutingRecords({ productionId: ADDRESS.productionId, catalog: entries }).records;
 await commissionStudioProduction(db, { ...ADDRESS, budgetLimitMicros: 100_000, policy: f3Policy(), ...(options.routing === false ? {} : { classRouting: routing }) }, { clock: () => NOW });
 const budget = new BudgetRepository(db, ACCOUNT);
 await budget.createAccountBudget(100_000);
 if (options.library) { await ensureStudioLibrary(db, ACCOUNT); await budget.createProductionBudget(LIBRARY.productionId, 100_000); }
 await db.transaction(async (tx) => {
  tx.create(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 1, classes: { [operationClass]: { maxOperationMicroUsd: 1000 } } });
  for (const provider of providers) tx.create(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, provider)}`, { schema: 1, revision: 1, state: "active" });
 });
 const sent: StudioMediaRequest[] = [];
 const quoted: StudioMediaRequest[] = [];
 let now = NOW;
 let duration: number | null = 8;
 let mode: "result" | "pending" | "lost" = "result";
 const transport: StudioMediaTransport = {
  async prepare(request) {
   if (!("kind" in request)) throw new Error("media fake received a shot request");
   const route = studioRouteFor(request.provider, request.operationClass);
   if (route === null) throw new Error("media fake has no route");
   return { operationClass: request.operationClass, transport: { endpointId: route.endpointId, url: "https://vendor.test.invalid/submit", method: "POST", bodyDigest: operationInputDigest(request as unknown as Json) }, handle: request };
  },
  async send(prepared) {
   const request = prepared.handle as StudioMediaRequest;
   sent.push(request);
   if (mode === "lost") throw new Error("response lost after acceptance");
   if (mode === "pending") return { providerJobId: "job-1", pending: true };
   const mediaType = request.kind === "image" || request.kind === "image_edit" ? "image/png" : request.kind === "video_edit" || request.kind === "lip_sync" ? "video/mp4" : request.kind === "mesh" ? "model/gltf-binary" : "audio/wav";
   return { providerJobId: null, result: { bytes: new TextEncoder().encode(`result:${request.operationClass}:${request.model}`), mediaType } };
  },
 };
 const quotes: StudioQuoteSource = { async quote({ candidate, request }) {
  if (!("kind" in request)) throw new Error("media fake received a shot quote");
  quoted.push(request);
  return { ...candidate, accountId: ACCOUNT, ref: `${candidate.provider}/${candidate.model}`, maximumMicroUsd: options.prices?.[candidate.provider] ?? 100, source: "provider_facts", current: true };
 } };
 const runtime: StudioMediaRuntime = {
  release: f3Release(), transport, quotes, artifacts: store, credentials: { forOperation: async () => "test-key", forRead: async () => "test-key" }, pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: null }, catalog: () => catalog,
  maxClockSkewMs: 0, workerId: "media-test", leaseMs: 1000, clock: () => now, measuredDuration: async () => duration,
  downloadMedia: async () => { throw new Error("this fake does not download"); },
 };
 return { db, store, budget, runtime, sent, quoted, providers, setNow(value) { now = value; }, setDuration(value) { duration = value; }, setSend(value) { mode = value; } };
}

async function inputMedia(w: Harness, kind: "image" | "video" | "audio", address = ADDRESS): Promise<StudioInputRef> {
 const mediaType = kind === "image" ? "image/png" : kind === "video" ? "video/mp4" : "audio/wav";
 const type = kind === "image" ? "shot-still" : kind === "video" ? "take" : "voice-take";
 const artifactId = `${type}/input/1`;
 const owned = createOwnedArtifactStore({ accountId: ACCOUNT, source: { productionId: address.productionId, unitId: `input-${kind}`, operation: "fixture" }, state: w.db, store: w.store });
 const stored = await owned.put(`input:${kind}:${address.productionId}`, mediaType);
 await writeStudioArtifact(w.db, { ...address, artifactId, type, baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "test" }, origin: "transform", summary: `input ${kind}`, inputs: [], inputDigest: studioDigest({ kind }) }, { clock: () => NOW });
 return { artifactId, revision: 1, digest: stored.digest, mediaType, durationSeconds: kind === "image" ? null : 999 };
}

async function inputFor(w: Harness, operationClass: OperationClass, address = ADDRESS): Promise<StudioMediaJobInput> {
 const image = () => inputMedia(w, "image", address);
 const video = () => inputMedia(w, "video", address);
 const audio = () => inputMedia(w, "audio", address);
 let draft: StudioMediaRequestDraft;
 switch (operationClass) {
  case "poc-study": case "board-study": draft = { kind: "image", prompt: "A room without writing", steering: [], width: 320, height: 180, aspect: "16:9" }; break;
  case "still-edit": draft = { kind: "image_edit", base: await image(), instruction: "Change the light", area: null }; break;
  case "shot-edit": draft = { kind: "video_edit", base: await video(), instruction: "Change the light", area: null }; break;
  case "model-3d": draft = { kind: "mesh", images: [await image()], textured: true }; break;
  case "scratch-narration": case "final-voice": draft = { kind: "speech", text: "A spoken line.", voice: { provider: "elevenLabs", id: "voice-1" }, languageCode: null, settings: null }; break;
  case "sound-effect": draft = { kind: "sound_effect", description: "A door closing", durationSeconds: 2 }; break;
  case "lip-sync": draft = { kind: "lip_sync", video: await video(), audio: await audio() }; break;
  case "temp-score": case "score": draft = { kind: "music", brief: "Slow strings", title: "Scene", durationSeconds: 10, instrumental: true }; break;
  default: throw new Error("not a media class");
 }
 const definition = OPERATION_CLASSES[operationClass];
 const stationId = address.productionId === LIBRARY.productionId ? null : definition.owningStation.kind === "fixed" ? definition.owningStation.station as CreativeStation : "sources";
 const output = operationClass === "poc-study" ? "poc-study" : operationClass === "board-study" ? "board-study" : operationClass === "still-edit" ? "shot-still" : operationClass === "shot-edit" || operationClass === "lip-sync" ? "take" : operationClass === "model-3d" ? "source" : operationClass === "scratch-narration" || operationClass === "final-voice" ? "voice-take" : operationClass === "sound-effect" ? "sound" : "score-take";
 return { operationClass, unit: { kind: "test", id: "one" }, stationId, scope: stationId === null ? { kind: "client", id: "client-1" } : null, draft, technique: operationClass === "still-edit" || operationClass === "shot-edit" ? "edit-by-note" : null, pin: null, attempt: 1, result: { artifactId: `${output}/output/1`, type: output, summary: "Generated test output", inputs: [] } };
}

const futureRoutes: StudioRoute[] = [
 { provider: "fal", operationClass: "still-edit", endpointId: "fal.queue", pollEndpointId: "fal.queue", mode: "asynchronous", transport: "edit", quote: "provider_facts", settles: "fal-billing-event-v1" },
 { provider: "atlasCloud", operationClass: "shot-edit", endpointId: "atlas.video", pollEndpointId: "atlas.video", mode: "asynchronous", transport: "edit", quote: "provider_quote", settles: "atlas-prediction-price-v1" },
 { provider: "fal", operationClass: "model-3d", endpointId: "fal.queue", pollEndpointId: "fal.queue", mode: "asynchronous", transport: "mesh", quote: "provider_facts", settles: "fal-billing-event-v1" },
];

const classes: readonly OperationClass[] = ["poc-study", "board-study", "still-edit", "shot-edit", "model-3d", "scratch-narration", "final-voice", "sound-effect", "lip-sync", "temp-score", "score"];

describe("studio media jobs", () => {
 test("every media class reaches a stored result with its class and stage in the lasting ledger", async () => {
  const rows = STUDIO_ROUTES as StudioRoute[];
  rows.push(...futureRoutes);
  try {
   for (const operationClass of classes) {
    const route = rows.find((item) => item.operationClass === operationClass);
    if (!route) throw new Error(`no test route for ${operationClass}`);
    const provider = operationClass === "scratch-narration" || operationClass === "final-voice" ? "elevenLabs" : route.provider;
    const w = await world(operationClass, [provider]);
    const input = await inputFor(w, operationClass);
    const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input, { clock: () => NOW });
    expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("finished");
    const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
    expect(view.outcome?.outcome).toBe("result");
    if (view.outcome?.outcome !== "result") throw new Error(`${operationClass} did not complete`);
    const result = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: input.result.artifactId });
    expect(result?.pointer.digest).toBe(view.outcome.digest);
    expect(await w.store.verify(view.outcome.digest as never)).toBe(true);
    expect((await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).map((item) => [item.operationClass, item.stationId])).toEqual([[operationClass, input.stationId]]);
    expect((await w.budget.getAccountBudget())?.reservedMicros).toBe(100);
    expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(100);
    expect((await w.db.get<Reservation>(reservationPath(ACCOUNT, view.operationId!)))?.stationId).toBeUndefined();
   }
  } finally { for (const route of futureRoutes) rows.splice(rows.indexOf(route), 1); }
 });

 test("a class with no route holds without reserving or sending", async () => {
  const w = await world("still-edit", ["fal"]);
  const job = await inputFor(w, "still-edit");
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, job, { clock: () => NOW });
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("held");
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toEqual({ outcome: "held", reason: "route_unavailable", detail: "no provider route is available for this job" });
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  expect(w.sent).toEqual([]);
 });

 test("concurrent enqueues of one logical step return the same action", async () => {
  const w = await world("poc-study", ["fal"]);
  const input = await inputFor(w, "poc-study");
  const barrier = Promise.withResolvers<void>();
  let reads = 0;
  const interleaved: StateDatabase = {
   get: (path) => w.db.get(path), transaction: (body) => w.db.transaction(body),
   async listActions(accountKey, productionId) {
    const snapshot = await w.db.listActions(accountKey, productionId);
    if (++reads === 2) barrier.resolve();
    await barrier.promise;
    return snapshot;
   },
  };
  const [one, two] = await Promise.all([enqueueStudioMediaJob(interleaved, ADDRESS, input, { clock: () => NOW }), enqueueStudioMediaJob(interleaved, ADDRESS, input, { clock: () => NOW })]);
  expect(one.actionId).toBe(two.actionId);
  expect((await w.db.listActions(hostedAccountKey(ACCOUNT), ADDRESS.productionId)).length).toBe(1);
  await expect(enqueueStudioMediaJob(w.db, ADDRESS, { ...input, draft: { ...(input.draft as Extract<StudioMediaRequestDraft, { kind: "image" }>), prompt: "different" } })).rejects.toThrow(/different input/);
 });

 test("invalid bounds and mismatched classes refuse before writing an action", async () => {
  const w = await world("poc-study", ["fal"]);
  const input = await inputFor(w, "poc-study");
  if (input.draft.kind !== "image") throw new Error("wrong fixture");
  const invalid = [
   { ...input, draft: { ...input.draft, prompt: "" } },
   { ...input, draft: { ...input.draft, width: 63 } },
   { ...input, draft: { ...input.draft, steering: Array.from({ length: 9 }, () => "avoid") } },
   { ...input, draft: { kind: "sound_effect", description: "door", durationSeconds: 2 } },
   { ...input, requiredCapabilities: ["textToVideo"] },
  ];
  for (const value of invalid) await expect(enqueueStudioMediaJob(w.db, ADDRESS, value as StudioMediaJobInput)).rejects.toThrow();
  expect(await w.db.listActions(hostedAccountKey(ACCOUNT), ADDRESS.productionId)).toEqual([]);
  expect(await readStudioOpenWork(w.db)).toEqual([]);
 });

 test("a completed logical step with its prior outcome is returned without paying twice", async () => {
  const w = await world("poc-study", ["fal"]);
  const input = await inputFor(w, "poc-study");
  const first = await enqueueStudioMediaJob(w.db, ADDRESS, input);
  await advanceStudioMediaJob(w.db, ADDRESS, first.actionId, w.runtime);
  const outcome = (await readStudioMediaJob(w.db, ADDRESS, first.actionId)).outcome;
  if (outcome === null) throw new Error("result missing");
  const again = await enqueueStudioMediaJob(w.db, ADDRESS, { ...input, priorOutcome: outcome });
  expect(again.actionId).toBe(first.actionId);
  expect(w.sent).toHaveLength(1);
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toHaveLength(1);
 });

 test("a non-library class at the shared address is refused before an action or reservation", async () => {
  const w = await world("board-study", ["fal"], { library: true });
  const input = await inputFor(w, "board-study");
  await expect(enqueueStudioMediaJob(w.db, LIBRARY, { ...input, stationId: null, scope: { kind: "client", id: "client-1" } })).rejects.toThrow(/not permitted/);
  expect(await w.db.listActions(hostedAccountKey(ACCOUNT), LIBRARY.productionId)).toEqual([]);
  expect((await w.budget.getAccountBudget())?.reservedMicros).toBe(0);
 });

 test("library logical steps are scoped, idempotent within a layer, and reject missing or forged scopes", async () => {
  const w = await world("temp-score", ["kie"], { library: true });
  const input = await inputFor(w, "temp-score", LIBRARY);
  await expect(enqueueStudioMediaJob(w.db, LIBRARY, { ...input, scope: null })).rejects.toThrow(/not permitted/);
  await expect(enqueueStudioMediaJob(w.db, LIBRARY, { ...input, scope: { kind: "client", id: "client-1/series" } })).rejects.toThrow(/invalid media job/);
  await expect(enqueueStudioMediaJob(w.db, LIBRARY, { ...input, unit: { kind: "test", id: "one/other" } })).rejects.toThrow(/invalid media job/);
  expect(await w.db.listActions(hostedAccountKey(ACCOUNT), LIBRARY.productionId)).toEqual([]);
  expect(await readStudioOpenWork(w.db)).toEqual([]);
  const first = await enqueueStudioMediaJob(w.db, LIBRARY, input);
  expect(first.payload.logicalStepId).toBe("media/client/client-1/test/one/temp-score/1");
  const replay = await enqueueStudioMediaJob(w.db, LIBRARY, input);
  expect(replay.actionId).toBe(first.actionId);
  await advanceStudioMediaJob(w.db, LIBRARY, first.actionId, w.runtime);
  const second = await enqueueStudioMediaJob(w.db, LIBRARY, { ...input, scope: { kind: "client", id: "client-2" } });
  expect(second.actionId).not.toBe(first.actionId);
  expect(second.payload.logicalStepId).toBe("media/client/client-2/test/one/temp-score/1");
  await advanceStudioMediaJob(w.db, LIBRARY, second.actionId, w.runtime);
  const firstView = await readStudioMediaJob(w.db, LIBRARY, first.actionId);
  const secondView = await readStudioMediaJob(w.db, LIBRARY, second.actionId);
  if (firstView.outcome?.outcome !== "result" || secondView.outcome?.outcome !== "result") throw new Error("library results missing");
  expect(firstView.outcome.artifactId).toBe("client/client-1/score-take/output/1");
  expect(secondView.outcome.artifactId).toBe("client/client-2/score-take/output/1");
  expect([firstView.outcome.revision, secondView.outcome.revision]).toEqual([1, 1]);
  expect((await readStudioArtifact(w.db, { ...LIBRARY, artifactId: firstView.outcome.artifactId }))?.pointer.revision).toBe(1);
  expect((await readStudioArtifact(w.db, { ...LIBRARY, artifactId: secondView.outcome.artifactId }))?.pointer.revision).toBe(1);
  const third = await enqueueStudioMediaJob(w.db, LIBRARY, { ...input, attempt: 2 });
  await advanceStudioMediaJob(w.db, LIBRARY, third.actionId, w.runtime);
  const thirdView = await readStudioMediaJob(w.db, LIBRARY, third.actionId);
  expect(thirdView.outcome).toMatchObject({ outcome: "result", artifactId: firstView.outcome.artifactId, revision: 2 });
 });

 test("the shared library picks the cheapest eligible offer and honors a pin", async () => {
  for (const pin of [null, { provider: "atlasCloud", model: "test-atlasCloud" }]) {
   const w = await world("temp-score", ["atlasCloud", "kie"], { library: true, prices: { atlasCloud: 200, kie: 100 } });
   const input = { ...await inputFor(w, "temp-score", LIBRARY), pin };
   const queued = await enqueueStudioMediaJob(w.db, LIBRARY, input);
   await advanceStudioMediaJob(w.db, LIBRARY, queued.actionId, w.runtime);
   const view = await readStudioMediaJob(w.db, LIBRARY, queued.actionId);
   expect(view.outcome?.outcome).toBe("result");
   if (view.outcome?.outcome !== "result") throw new Error("library result missing");
   expect(view.outcome.provider).toBe(pin === null ? "kie" : "atlasCloud");
   expect(view.outcome.artifactId).toBe(`client/client-1/${input.result.artifactId}`);
   expect((await readStudioArtifact(w.db, { ...LIBRARY, artifactId: view.outcome.artifactId }))?.pointer.digest).toBe(view.outcome.digest);
   expect(await w.store.verify(view.outcome.digest as never)).toBe(true);
   expect((await w.budget.getAccountBudget())?.reservedMicros).toBe(pin === null ? 100 : 200);
   expect((await w.budget.getProductionBudget(LIBRARY.productionId))?.reservedMicros).toBe(pin === null ? 100 : 200);
   expect((await readOperationLedger(w.db, ACCOUNT, LIBRARY.productionId))[0]?.stationId).toBeNull();
  }
 });

 test("a production without its stored class routing holds without a reservation", async () => {
  const w = await world("poc-study", ["fal"], { routing: false });
  const input = await inputFor(w, "poc-study");
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input);
  await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime);
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "route_unavailable" });
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  expect(w.sent).toEqual([]);
 });

 test("a library rejects a document without writing its content", async () => {
  const w = await world("temp-score", ["kie"], { library: true });
  await expect(writeStudioArtifact(w.db, { ...LIBRARY, artifactId: "brief", type: "brief", baseRevision: null, content: { schemaVersion: 1 }, author: { kind: "system", component: "test" }, origin: "transform", summary: "not allowed", inputs: [], inputDigest: studioDigest({}) })).rejects.toThrow(/documents cannot be written/);
  expect(await readStudioArtifact(w.db, { ...LIBRARY, artifactId: "brief" })).toBeNull();
 });

 test("an edit without the note technique is held before reservation", async () => {
  const w = await world("still-edit", ["fal"]);
  const input = { ...await inputFor(w, "still-edit"), technique: null };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input);
  await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime);
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toEqual({ outcome: "held", reason: "prohibition", detail: "an edit runs only as a step of changing a still or a shot by a note" });
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
 });

 test("the production's generated-imagery prohibition holds an image job", async () => {
  const w = await world("poc-study", ["fal"]);
  const content: Json = { schemaVersion: 1, timebase: { kind: "picture", aspect: "16:9", resolution: { width: 320, height: 180 }, fps: 24, envelope: { minFrames: 24, maxFrames: 240 } }, prohibitions: [{ kind: "generated_imagery", detail: "No generated images." }], rightsRequirements: [] };
  await writeStudioArtifact(w.db, { ...ADDRESS, artifactId: "constraints", type: "constraints", baseRevision: null, content, author: { kind: "system", component: "test" }, origin: "transform", summary: "Production constraints", inputs: [], inputDigest: studioDigest({}) });
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"));
  await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime);
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "prohibition" });
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  expect(w.sent).toEqual([]);
 });

 test("a conflicting output created after enqueue is refused before spending", async () => {
  const w = await world("poc-study", ["fal"]);
  const input = await inputFor(w, "poc-study");
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input);
  const owned = createOwnedArtifactStore({ accountId: ACCOUNT, source: { productionId: ADDRESS.productionId, unitId: "other", operation: "fixture" }, state: w.db, store: w.store });
  const stored = await owned.put("other result", "image/png");
  await writeStudioArtifact(w.db, { ...ADDRESS, artifactId: input.result.artifactId, type: "board-study", baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "test" }, origin: "transform", summary: "Other result", inputs: [], inputDigest: studioDigest({}) });
  await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime);
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "prohibition" });
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  expect(w.sent).toEqual([]);
 });

 test("another production's input and an ungranted library input are refused before enqueue", async () => {
  for (const foreign of ["other", LIBRARY.productionId]) {
   const w = await world("still-edit", ["fal"], { library: true });
   if (foreign === "other") {
    const source = await w.db.get<Production>(hostedProductionPath(ACCOUNT, ADDRESS.productionId));
    if (!source) throw new Error("missing fixture");
    await new ProductionRepository(w.db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0 }).create("other", source.state);
   }
   const foreignAddress = { accountId: ACCOUNT, productionId: foreign };
   const ref = await inputMedia(w, "image", foreignAddress);
   const foreignArtifact = await readStudioArtifact(w.db, { ...foreignAddress, artifactId: ref.artifactId });
   if (foreignArtifact === null) throw new Error("missing foreign artifact");
   await w.db.transaction(async (tx) => {
    tx.create(studioArtifactPointerPath(ACCOUNT, ADDRESS.productionId, ref.artifactId), foreignArtifact.pointer);
    tx.create(studioArtifactRevisionPath(ACCOUNT, ADDRESS.productionId, ref.artifactId, ref.revision), foreignArtifact.revision);
   });
   const input = await inputFor(w, "poc-study");
   const edit: StudioMediaJobInput = { ...input, operationClass: "still-edit", stationId: "sources", draft: { kind: "image_edit", base: ref, instruction: "change", area: null }, technique: "edit-by-note" };
   await expect(enqueueStudioMediaJob(w.db, ADDRESS, edit)).rejects.toThrow(/prohibition/);
   expect(await w.db.listActions(hostedAccountKey(ACCOUNT), ADDRESS.productionId)).toEqual([]);
   expect((await w.budget.getAccountBudget())?.reservedMicros).toBe(0);
  }
 });

 test("unmeasured timed input is held, and a trusted measurement replaces the caller's duration before pricing", async () => {
  const w = await world("lip-sync", ["kie"]);
  const input = await inputFor(w, "lip-sync");
  const first = await enqueueStudioMediaJob(w.db, ADDRESS, input);
  w.setDuration(null);
  await advanceStudioMediaJob(w.db, ADDRESS, first.actionId, w.runtime);
  expect((await readStudioMediaJob(w.db, ADDRESS, first.actionId)).outcome).toEqual({ outcome: "held", reason: "prohibition", detail: "The input's measured duration is unavailable. Nothing was sent or reserved." });
  expect(w.quoted).toEqual([]);
  expect((await w.budget.getAccountBudget())?.reservedMicros).toBe(0);
  w.setDuration(8);
  const second = await enqueueStudioMediaJob(w.db, ADDRESS, { ...input, attempt: 2 });
  await advanceStudioMediaJob(w.db, ADDRESS, second.actionId, w.runtime);
  const request = w.quoted[0];
  expect(request?.kind).toBe("lip_sync");
  if (request?.kind !== "lip_sync") throw new Error("missing lip sync quote");
  expect([request.video.durationSeconds, request.audio.durationSeconds]).toEqual([8, 8]);
 });

 test("an uncertain submission remains reserved and is never sent again", async () => {
  const w = await world("poc-study", ["fal"]);
  w.setSend("lost");
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"));
  await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime);
  const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
  expect(view.outcome).toMatchObject({ outcome: "held", reason: "submission_unknown" });
  expect((await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, view.operationId!)))?.state).toBe("unknown");
  expect((await w.budget.getAccountBudget())?.reservedMicros).toBe(100);
  await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime);
  expect(w.sent).toHaveLength(1);
  expect(await clearStudioOpenWork(w.db, ADDRESS)).toBe(false);
 });

 test("a stored synchronous result survives a lost operation update without another submit", async () => {
  const w = await world("poc-study", ["fal"]);
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"));
  let fail = true;
  const interrupted: StateDatabase = {
   get: (path) => w.db.get(path),
   listActions: (key, id) => w.db.listActions(key, id),
   transaction: (body) => w.db.transaction((tx) => body({
    ...tx,
    set<T>(path: string, value: T) {
     if (fail && typeof value === "object" && value !== null && "state" in value && value.state === "result_ready") {
      fail = false;
      throw new Error("result update interrupted");
     }
     tx.set(path, value);
    },
   })),
  };
  await expect(advanceStudioMediaJob(interrupted, ADDRESS, queued.actionId, w.runtime)).rejects.toThrow(/result update interrupted/);
  expect(w.sent).toHaveLength(1);
  await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime);
  const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
  expect(view.outcome?.outcome).toBe("result");
  expect((await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, view.operationId!)))?.state).toBe("result_ready");
  expect(w.sent).toHaveLength(1);
 });

 test("an acknowledged job is polled through its authorized endpoint and never submitted again", async () => {
  const w = await world("temp-score", ["kie"]);
  w.setSend("pending");
  let reads = 0;
  const transport: StudioMediaTransport = { ...w.runtime.transport, async poll(context) {
   const url = `https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${context.providerJobId}`;
   await paidFetch("kie.music", url, { method: "GET" }, async () => { reads++; return new Response("{}"); });
   return { state: "result", bytes: new TextEncoder().encode("completed score"), mediaType: "audio/wav", evidence: null };
  } };
  const runtime: StudioMediaRuntime = { ...w.runtime, transport };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "temp-score"));
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("sent");
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("finished");
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome?.outcome).toBe("result");
  expect(reads).toBe(1);
  expect(w.sent).toHaveLength(1);
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toHaveLength(1);
 });

 test("user text reaches the transport unchanged", async () => {
  const w = await world("poc-study", ["fal"]);
  const input = await inputFor(w, "poc-study");
  if (input.draft.kind !== "image") throw new Error("wrong fixture");
  const draft = { ...input.draft, prompt: "Do not reinterpret this line.\\nA blue room.", steering: ["Keep the word 'light' out of the image."] };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, { ...input, draft });
  await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime);
  const request = w.sent[0];
  if (!request || request.kind !== "image") throw new Error("image request missing");
  expect({ prompt: request.prompt, steering: request.steering }).toEqual({ prompt: draft.prompt, steering: draft.steering });
 });

 test("a dispatched job cannot be cancelled", async () => {
  const w = await world("poc-study", ["fal"]);
  w.setSend("pending");
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"));
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("sent");
  await expect(cancelStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).rejects.toThrow(/dispatched/);
  expect((await w.budget.getAccountBudget())?.reservedMicros).toBe(100);
 });

 test("an unsent reservation can be cancelled after its worker lease expires", async () => {
  const w = await world("poc-study", ["fal"]);
  const started = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  const runtime: StudioMediaRuntime = { ...w.runtime, credentials: { ...w.runtime.credentials, async forOperation() { started.resolve(); await unblock.promise; return "test-key"; } } };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"));
  const advance = advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime);
  await started.promise;
  expect((await w.budget.getAccountBudget())?.reservedMicros).toBe(100);
  w.setNow(NOW + 1001);
  const cancelled = await cancelStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime);
  unblock.resolve();
  await expect(advance).rejects.toThrow();
  expect(cancelled.outcome).toMatchObject({ outcome: "not_submitted" });
  expect((await w.budget.getAccountBudget())?.reservedMicros).toBe(0);
  expect(w.sent).toEqual([]);
 });

 test("clearing a stale work index snapshot cannot erase a racing enqueue", async () => {
  const w = await world("poc-study", ["fal"]);
  await w.db.transaction((tx) => markStudioOpenWork(tx, ADDRESS, NOW));
  const read = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const reader: StateDatabase = { get: (path) => w.db.get(path), transaction: (body) => w.db.transaction(body), async listActions(key, id) { const snapshot = await w.db.listActions(key, id); read.resolve(); await resume.promise; return snapshot; } };
  const clearing = clearStudioOpenWork(reader, ADDRESS);
  await read.promise;
  await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"));
  resume.resolve();
  expect(await clearing).toBe(false);
  expect((await readStudioOpenWork(w.db))[0]?.revision).toBe(2);
 });

 test("clearing and recreating an entry cannot fool an older concurrent clear", async () => {
  const w = await world("poc-study", ["fal"]);
  await w.db.transaction((tx) => markStudioOpenWork(tx, ADDRESS, NOW));
  const read = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const reader: StateDatabase = { get: (path) => w.db.get(path), transaction: (body) => w.db.transaction(body), async listActions(key, id) { const snapshot = await w.db.listActions(key, id); read.resolve(); await resume.promise; return snapshot; } };
  const stale = clearStudioOpenWork(reader, ADDRESS);
  await read.promise;
  expect(await clearStudioOpenWork(w.db, ADDRESS)).toBe(true);
  await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"), { clock: () => NOW });
  resume.resolve();
  expect(await stale).toBe(false);
  expect((await readStudioOpenWork(w.db))[0]?.revision).toBe(2);
 });

 test("a media job admits and dispatches a provider quote through the authorized quote boundary", async () => {
  const w = await world("poc-study", ["atlasCloud"]);
  let reads = 0;
  const quotes: StudioQuoteSource = { async quote(input) {
   const read = STUDIO_QUOTE_READS["atlasCloud"]!;
   await input.authorize({ ...read, bodyDigest: "quote-read" });
   reads++;
   const ref = await recordStudioQuoteEvidence(w.db, {
    format: STUDIO_QUOTE_EVIDENCE_FORMAT, accountId: ACCOUNT, productionId: input.productionId, actionId: input.actionId,
    provider: input.candidate.provider, model: input.candidate.model, endpointId: input.prepared.transport.endpointId,
    requestDigest: operationInputDigest(input.request as unknown as Json), transportDigest: operationTransportDigest(input.prepared.transport),
    input: { model: input.candidate.model }, responseDigest: studioDigest({ quote: 100 }), estimated: false, priceMicros: 100, maximumMicros: 100, observedAtMs: NOW,
   });
   return { ...input.candidate, accountId: ACCOUNT, ref, maximumMicroUsd: 100, source: "provider_quote", current: true };
  } };
  const runtime: StudioMediaRuntime = { ...w.runtime, quotes, pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: 10_000 } };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"));
  await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime);
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome?.outcome).toBe("result");
  expect(reads).toBe(1);
  expect((await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId))).toHaveLength(1);
 });

 test("media quote reads require the action's class, lease and exact provider destination", async () => {
  const w = await world("poc-study", ["atlasCloud"]);
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"));
  const production = await w.db.get<Production>(hostedProductionPath(ACCOUNT, ADDRESS.productionId));
  if (!production) throw new Error("production missing");
  const lease = await new ProductionRepository(w.db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0 }).claim(ADDRESS.productionId, queued.actionId, production.revision, "test", "claim", 1000);
  if (!lease) throw new Error("claim missing");
  const read = STUDIO_QUOTE_READS["atlasCloud"]!;
  const wire = { ...read, bodyDigest: "body" };
  await authorizeStudioQuoteRead(w.db, ADDRESS, lease, "poc-study", "atlasCloud", wire, { clock: () => NOW });
  await expect(authorizeStudioQuoteRead(w.db, ADDRESS, lease, "board-study", "atlasCloud", wire, { clock: () => NOW })).rejects.toThrow(/operation class/);
  await expect(authorizeStudioQuoteRead(w.db, ADDRESS, lease, "poc-study", "atlasCloud", { ...wire, url: "https://api.atlascloud.ai/other" }, { clock: () => NOW })).rejects.toThrow(/destination/);
  await expect(authorizeStudioQuoteRead(w.db, ADDRESS, { ...lease, claimId: "wrong" }, "poc-study", "atlasCloud", wire, { clock: () => NOW })).rejects.toThrow(/lease/);
 });

 test("provider input signing is action-bound and rejects a different digest", async () => {
  const w = await world("still-edit", ["fal"]);
  const input = await inputFor(w, "still-edit");
  if (input.draft.kind !== "image_edit") throw new Error("wrong fixture");
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input);
  const production = await w.db.get<Production>(hostedProductionPath(ACCOUNT, ADDRESS.productionId));
  if (!production) throw new Error("production missing");
  const lease = await new ProductionRepository(w.db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0 }).claim(ADDRESS.productionId, queued.actionId, production.revision, "test", "claim", 1000);
  if (!lease) throw new Error("claim missing");
  let signatures = 0;
  const sign = async () => { signatures++; return { url: "https://storage.googleapis.com/signed", expiresAtMs: NOW + 100_000 }; };
  const options = { clock: () => NOW, maxClockSkewMs: 0, minValidityMs: 10, allowedHosts: ["storage.googleapis.com"] };
  const claim = { lease, expectedRevision: production.revision };
  const first = await publishStudioProviderInput(w.db, ADDRESS, claim, input.draft.base, w.store, sign, options);
  expect(await publishStudioProviderInput(w.db, ADDRESS, claim, input.draft.base, w.store, sign, options)).toEqual(first);
  await expect(publishStudioProviderInput(w.db, ADDRESS, claim, { ...input.draft.base, digest: `sha256:${"f".repeat(64)}` }, w.store, sign, options)).rejects.toThrow(/not named/);
  expect(signatures).toBe(1);
 });
});
