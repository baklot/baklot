import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Storage } from "@google-cloud/storage";
import { defaultClassRoutingRecords } from "../../../core/src/default-class-routing.ts";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { GcsArtifactStore, withArtifactScope } from "../../../core/src/gcs-store.ts";
import type { ArtifactStore } from "../../../core/src/ports.ts";
import { MODEL_CAPABILITIES, type CatalogEntry, type Fact } from "../../../core/src/provider-catalog-entry.ts";
import { OPERATION_CLASSES, type OperationClass } from "../../../core/src/operation-classes.ts";
import { STUDIO_QUOTE_READS, STUDIO_ROUTES, studioRouteFor } from "../../../core/src/provider-endpoints.ts";
import { paidFetch } from "../../../core/src/spend-authority.ts";
import { artifactTypeSchema, type CreativeStation, type EngineGate, type Principal } from "../../../core/src/studio/common.ts";
import { createAtlasWireFake } from "../../../providers/test/wire-fakes/atlas.ts";
import { createFalWireFake } from "../../../providers/test/wire-fakes/fal.ts";
import { mountStudioWireFakes } from "../../../providers/test/wire-fakes/mounts.ts";
import { syntheticPng } from "../../../providers/test/wire-fakes/png.ts";
import { createStudioFalQueueTransport } from "../../../cli/src/studio/fal-queue-transport.ts";
import { createStudioStillTransport } from "../../../cli/src/studio/still-transport.ts";
import { createStudioTransport } from "../../../cli/src/studio/transport.ts";
import { signHostedProviderArtifact } from "../../../cli/src/hosted-provider-assets.ts";
import { BudgetRepository, reservationPath, type Reservation } from "../../src/hosted/budget-state.ts";
import { createOwnedArtifactStore, hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-registry-v2.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { readOperationLedger } from "../../src/hosted/operation-ledger.ts";
import { currentHostedOperationId, hostedOperationAdmissionPath, hostedOperationId, hostedOperationPath, operationInputDigest, operationTransportDigest, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { OperationRepository } from "../../src/hosted/operation-state.ts";
import { hostedActionOperationIndexPath, prepareOperationIndexAppend, prepareOperationIndexTransition, readActionOperationIndexInTransaction } from "../../src/hosted/operation-index.ts";
import { personAccountAuthority, prepareOwnerAct, recordOwnerAct, StudioOwnerActRefused } from "../../src/hosted/studio/owner-acts.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, ProductionRepository, StateConflict, type Action, type Json, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import type { ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { commitStudioTransition, loadStudioRun, readStudioHead, studioProduction } from "../../src/hosted/studio/controller-core.ts";
import { loadStudioBindingState, readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { graphStateOf } from "../../src/hosted/studio/evaluation.ts";
import { enqueueFundedGeneration as enqueueStudioGeneration, enqueueFundedMediaJob, fundBudget } from "./funding.ts";
import { studioArtifactCurrency, studioArtifactInputDigest, studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { loadStudioReviewState, openStudioReviewVersion, prepareStudioDecision, recordStudioDecision } from "../../src/hosted/studio/review.ts";
import { readStageBinding } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { AUDIO_UNIT, CUT_UNIT, INTENT_UNIT, shotUnit, STUDIO_UNIT_GATES, studioArtifactPointerPath, studioArtifactRevisionPath, studioDigest, studioReviewHeadPath, type StudioInputRef, type StudioMediaRequest, type StudioMediaRequestDraft, type StudioMediaTransport, type StudioQuoteSource, type StudioRunValue } from "../../src/hosted/studio/contract.ts";
import { studioLibraryAddress, ensureStudioLibrary } from "../../src/hosted/studio/library.ts";
import { StudioMediaFetchRefused, type StudioMediaFetchBinding } from "../../src/hosted/studio/media-fetch.ts";
import { advanceStudioMediaJob, cancelStudioMediaJob, enqueueStudioMediaJob as enqueueUnfundedMediaJob, readStudioMediaJob, studioMediaJobIdentity, type StudioMediaJobInput, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import { STUDIO_POLL_UNUSABLE_LIMIT_MS } from "../../src/hosted/studio/poll-limits.ts";
import { readStudioRecordedCharge, settleStudioOpenOperations } from "../../src/hosted/studio/settlement.ts";
import { STUDIO_GREENLIGHT_HELD_DETAIL } from "../../src/hosted/studio/animatic-greenlight.ts";
import { newStudioCallBudget, readStudioCallBudget, studioCallBudgetId, studioCallBudgetPath, type StudioCallBudget } from "../../src/hosted/studio/call-budget.ts";
import { studioProviderInputHasRecording } from "../../src/hosted/studio/audio/consent.ts";

import { publishStudioProviderInput, type StudioArtifactSigner } from "../../src/hosted/studio/provider-asset.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { studioResumeActPath, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { placeStudioProduction } from "../../src/hosted/studio/projects.ts";
import type { RightsRecord } from "../../../core/src/studio/rights.ts";
import { readStudioRightsRecord, recordStudioRights, studioRightsHistoryPath, studioRightsPath } from "../../src/hosted/studio/rights-ledger.ts";
import { authorizeStudioQuoteRead, recordStudioQuoteEvidence, STUDIO_QUOTE_EVIDENCE_FORMAT } from "../../src/hosted/studio/quotes.ts";
import { clearStudioOpenWork, readStudioOpenWork } from "../../src/hosted/studio/work-index.ts";
import { markStudioOpenWork } from "../../src/hosted/studio/open-work-index.ts";
import type { WorkflowBinding, WorkflowEvidence } from "../../src/hosted/workflow-graph.ts";
import { clock as fixtureClock, generate, judgeStillGate, lockIntent, MemoryArtifacts, reviewStills, runtimeOf, seedWorld } from "./fixtures/produce-flow.ts";
import { spend } from "./fixtures/l-prod-world.ts";
import { F3_ACCOUNT_ID, F3_OWNER_ID, F3_PRODUCTION_ID, F3_SHOT_IDS, f3Documents, f3Policy, f3Release, seedF3 } from "./fixtures/produce-production.ts";

const ACCOUNT = F3_ACCOUNT_ID;
const ADDRESS = { accountId: ACCOUNT, productionId: F3_PRODUCTION_ID };
const LIBRARY = studioLibraryAddress(ACCOUNT);
// Library makes use their fee flow; animatic sources use the greenlight's budget.
const enqueueStudioMediaJob: typeof enqueueUnfundedMediaJob = (db, address, input, options) => {
 const scoped = address.productionId !== LIBRARY.productionId && (input.result.type === "shot-still" || input.result.type === "take")
  ? { ...options, release: options?.release ?? f3Release() }
  : options;
 return address.productionId === LIBRARY.productionId || input.requiresGreenlight === true
  ? enqueueUnfundedMediaJob(db, address, input, scoped)
  : enqueueFundedMediaJob(db, address, input, scoped);
};
const NOW = Date.UTC(2026, 10, 16);
const UNKNOWN = { unknown: true } as const;
const fact = <T>(value: T): Fact<T> => ({ value, source: { kind: "measurement", observedAt: "2026-11-16T00:00:00Z" } });

function entry(provider: string, model: string, operationClass: OperationClass): CatalogEntry {
 return {
  schemaVersion: 1, provider, model, name: model, identity: UNKNOWN, quoteRate: provider === "elevenLabs" ? fact({ unit: "per_1k_characters" as const, amountMicroUsd: 1000, tier: "test" }) : UNKNOWN, operationClasses: [operationClass],
  capabilities: Object.fromEntries(MODEL_CAPABILITIES.map((name) => [name, fact(true)])) as CatalogEntry["capabilities"],
  limits: { durationSeconds: UNKNOWN, aspectRatios: UNKNOWN, resolutions: UNKNOWN, inputBytes: UNKNOWN, promptChars: UNKNOWN },
  outputHosts: UNKNOWN, rate: { requestsPerMinute: UNKNOWN, concurrentJobs: UNKNOWN }, region: UNKNOWN,
  licence: { commercialUse: fact("allowed" as const) }, deprecation: UNKNOWN, listPrice: UNKNOWN, revision: `sha256:${"2".repeat(64)}`,
  ...(operationClass === "still-edit" ? { requestShape: { editInput: fact(true) } } : {}),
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
 readonly prepared: StudioMediaRequest[];
 readonly providers: readonly string[];
 setNow(value: number): void;
 setDuration(value: number | null): void;
 setSend(mode: "result" | "pending" | "lost"): void;
}
const TEST_MODELS: Partial<Record<OperationClass, Record<string, string>>> = {
 "poc-study": { fal: "fal-ai/flux/dev", atlasCloud: "atlas:black-forest-labs/flux-dev" },
 "board-study": { fal: "fal-ai/flux/dev", atlasCloud: "atlas:black-forest-labs/flux-dev" },
 "shot-still": { fal: "fal-ai/flux/dev", atlasCloud: "atlas:black-forest-labs/flux-dev" },
 "still-edit": { fal: "fal-ai/flux-pro/kontext", atlasCloud: "alibaba/wan-2.5/image-edit" },
 "shot-edit": { kie: "happyhorse/video-edit", atlasCloud: "alibaba/happyhorse-1.0/video-edit" },
 "model-3d": { fal: "fal-ai/trellis", atlasCloud: "meshy-v7/image-to-3d" },
 "scratch-narration": { elevenLabs: "eleven_v4", atlasCloud: "elevenlabs/v3/text-to-speech" },
 "final-voice": { elevenLabs: "eleven_v4", atlasCloud: "elevenlabs/v3/text-to-speech" },
 "sound-effect": { elevenLabs: "eleven_text_to_sound_v2" },
 "lip-sync": { kie: "volcengine/video-to-video-lip-sync" },
 "temp-score": { kie: "suno/v6", atlasCloud: "suno/chirp-v6" },
 "score": { kie: "suno/v6", atlasCloud: "suno/chirp-v6" },
};
async function world(operationClass: OperationClass, providers: readonly string[], options: { library?: boolean; routing?: boolean; prices?: Readonly<Record<string, number>>; models?: Readonly<Record<string, string | readonly string[]>> } = {}): Promise<Harness> {
 const picture = operationClass === "still-edit" || operationClass === "shot-edit" || operationClass === "lip-sync" ? await seedWorld() : null;
 const db = picture?.db ?? new MemoryStateDatabase();
 const store = new MemoryArtifacts();
 const entries = providers.flatMap((provider) => {
  const models = options.models?.[provider] ?? TEST_MODELS[operationClass]?.[provider] ?? `test-${provider}`;
  return typeof models === "string" ? entry(provider, models, operationClass) : models.map((model) => entry(provider, model, operationClass));
 });
 const catalog = catalogOf(entries);
 const routing = defaultClassRoutingRecords({ productionId: ADDRESS.productionId, catalog: entries }).records;
 if (picture === null) {
  await commissionStudioProduction(db, { ...ADDRESS, budgetLimitMicros: 100_000, policy: f3Policy(), ...(options.routing === false ? {} : { classRouting: routing }) }, { clock: () => NOW });
 } else {
  for (const record of routing) {
   const artifactId = `routing/class/${record.scope.operationClass}`;
   const current = await readStudioArtifact(db, { ...ADDRESS, artifactId });
   await writeStudioArtifact(db, { ...ADDRESS, artifactId, type: "routing", baseRevision: current?.revision.revision ?? null, content: record as unknown as Json, author: { kind: "person", accountId: ACCOUNT }, origin: "human_edit", summary: "Test routing", lineage: { from: "human_input" } }, { clock: fixtureClock });
  }
  await lockIntent(db, picture.release);
 }
 if (operationClass === "board-study") {
  await placeStudioProduction(db, ADDRESS, { kind: "person", accountId: ACCOUNT }, { client: { projectId: "own" }, part: null }, null, { clock: () => NOW });
  for (const doc of f3Documents()) await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content: doc.content, author: { kind: "person", accountId: ACCOUNT }, origin: "human_edit", summary: "Board fixture" }, { clock: () => NOW });
 }
 const budget = new BudgetRepository(db, ACCOUNT);
 if (options.library) await ensureStudioLibrary(db, ACCOUNT);
 await db.transaction(async (tx) => {
  const settings = { schemaVersion: 1, revision: 1, classes: { [operationClass]: { maxOperationMicroUsd: 1000 } } };
  if (picture === null) tx.create(operationClassSettingsPath(ACCOUNT), settings);
  else tx.set(operationClassSettingsPath(ACCOUNT), settings);
  for (const provider of providers) {
   const path = `providerCredentials/${hostedCredentialDocumentId(ACCOUNT, provider)}`;
   const credential = { schema: 1, revision: 1, state: "active" };
   if (picture === null) tx.create(path, credential);
   else tx.set(path, credential);
  }
 });
 const sent: StudioMediaRequest[] = [];
 const quoted: StudioMediaRequest[] = [];
 const prepared: StudioMediaRequest[] = [];
 let now = NOW;
 let duration: number | null = 8;
 let mode: "result" | "pending" | "lost" = "result";
 const transport: StudioMediaTransport = {
  async prepare(request) {
   if (!("kind" in request)) throw new Error("media fake received a shot request");
   prepared.push(request);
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
 const quotes: StudioQuoteSource = {
  async quote({ candidate, request }) {
   if (!("kind" in request)) throw new Error("media fake received a shot quote");
   quoted.push(request);
   const ref = `${candidate.provider}/${candidate.model}`;
   return { ...candidate, accountId: ACCOUNT, ref, maximumMicroUsd: options.prices?.[ref] ?? options.prices?.[candidate.provider] ?? 100, source: "provider_facts", current: true };
  }
 };
 const runtime: StudioMediaRuntime = {
  release: picture?.release ?? f3Release(), transport, quotes, artifacts: store, credentials: { forOperation: async () => "test-key", forRead: async () => "test-key" }, pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: null }, catalog: () => catalog,
  maxClockSkewMs: 0, workerId: "media-test", leaseMs: 1000, clock: () => now, measuredDuration: async () => duration,
  downloadMedia: async () => { throw new Error("this fake does not download"); },
 };
 return { db, store, budget, runtime, sent, quoted, prepared, providers, setNow(value) { now = value; }, setDuration(value) { duration = value; }, setSend(value) { mode = value; } };
}

async function inputMedia(w: Harness, kind: "image" | "video" | "audio", address = ADDRESS): Promise<StudioInputRef> {
 const mediaType = kind === "image" ? "image/png" : kind === "video" ? "video/mp4" : "audio/wav";
 const type = kind === "image" ? "shot-still" : kind === "video" ? "take" : "voice-take";
 const artifactId = `${type}/input/1`;
 const owned = createOwnedArtifactStore({ accountId: ACCOUNT, source: { productionId: address.productionId, unitId: `input-${kind}`, operation: "fixture" }, state: w.db, store: w.store });
 const stored = await owned.put(`input:${kind}:${address.productionId}`, mediaType);
 await writeStudioArtifact(w.db, { lineage: { from: "no_recording_content" }, ...address, artifactId, type, baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "test" }, origin: "transform", summary: `input ${kind}`, inputs: [], inputDigest: studioDigest({ kind }) }, { clock: () => NOW });
 return { artifactId, revision: 1, digest: stored.digest, mediaType, durationSeconds: kind === "image" ? null : 999 };
}

/** Seed current picture inputs from the approved F3 board without creating paid operations. */
async function pictureInput(w: Harness, type: "shot-still" | "take"): Promise<StudioInputRef> {
 const stillId = "shot-still/SH02/1";
 let still = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: stillId });
 if (still === null) {
  const study = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "board-study/SH02" });
  if (study === null) throw new Error("approved board study missing");
  const ref = { artifactId: study.revision.artifactId, revision: study.revision.revision, digest: study.revision.digest };
  const binding = studioArtifactInputDigest(await loadStudioBindingState(w.db, ADDRESS, w.runtime.release), stillId);
  if (!binding.ok) throw new Error(`still inputs unavailable: ${binding.reasons.join("; ")}`);
  const owned = createOwnedArtifactStore({ accountId: ACCOUNT, source: { productionId: ADDRESS.productionId, unitId: "shot/SH02", operation: "fixture-still" }, state: w.db, store: w.store });
  const stored = await owned.put(syntheticPng(320, 180), "image/png");
  await writeStudioArtifact(w.db, { ...ADDRESS, artifactId: stillId, type: "shot-still", baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "test" }, origin: "transform", summary: "Still from the approved board study", lineage: { from: "sources", refs: [ref] }, inputs: [ref], inputDigest: binding.digest }, { clock: fixtureClock });
  still = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: stillId });
 }
 if (still === null) throw new Error("still missing");
 if (type === "shot-still") return { artifactId: stillId, revision: still.revision.revision, digest: still.revision.digest, mediaType: "image/png", durationSeconds: null };
 const takeId = "take/SH02/1";
 let take = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: takeId });
 if (take === null) {
  const runtime = { ...runtimeOf(w.runtime.release, spend), artifacts: w.store };
  await judgeStillGate(w.db, runtime, w.runtime.release, "SH02");
  await reviewStills(w.db, w.runtime.release, ["SH02"], { SH02: "approve" });
  const ref = { artifactId: stillId, revision: still.revision.revision, digest: still.revision.digest };
  const binding = studioArtifactInputDigest(graphStateOf((await readStudioProductionView(w.db, ADDRESS, w.runtime.release)).state), takeId);
  if (!binding.ok) throw new Error(`take inputs unavailable: ${binding.reasons.join("; ")}`);
  const owned = createOwnedArtifactStore({ accountId: ACCOUNT, source: { productionId: ADDRESS.productionId, unitId: "shot/SH02", operation: "fixture-take" }, state: w.db, store: w.store });
  const stored = await owned.put("same-shot take", "video/mp4");
  await writeStudioArtifact(w.db, { ...ADDRESS, artifactId: takeId, type: "take", baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "test" }, origin: "transform", summary: "Take from the approved still", lineage: { from: "sources", refs: [ref] }, inputs: [ref], inputDigest: binding.digest }, { clock: fixtureClock });
  take = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: takeId });
 }
 if (take === null) throw new Error("take missing");
 return { artifactId: takeId, revision: take.revision.revision, digest: take.revision.digest, mediaType: "video/mp4", durationSeconds: 999 };
}

async function inputFor(w: Harness, operationClass: OperationClass, address = ADDRESS): Promise<StudioMediaJobInput> {
 const image = () => address.productionId === LIBRARY.productionId || operationClass === "model-3d" ? inputMedia(w, "image", address) : pictureInput(w, "shot-still");
 const video = () => address.productionId === LIBRARY.productionId ? inputMedia(w, "video", address) : pictureInput(w, "take");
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
 const picture = address.productionId !== LIBRARY.productionId && (output === "shot-still" || output === "take");
 return { operationClass, unit: picture ? { kind: "shot", id: "SH02" } : { kind: "test", id: "one" }, stationId, scope: stationId === null ? { kind: "client", id: "client-1" } : null, draft, technique: operationClass === "still-edit" || operationClass === "shot-edit" ? "edit-by-note" : null, pin: null, attempt: 1, result: { artifactId: operationClass === "board-study" ? "board-study/SH02" : picture ? `${output}/SH02/2` : `${output}/output/1`, type: output, summary: "Generated test output", inputs: [] } };
}

function techniqueImage(technique: "composite-real-product" | "place-the-mark", library = false): StudioMediaJobInput {
 return {
  operationClass: "shot-still",
  unit: { kind: "technique", id: "SH02-plate" },
  stationId: library ? null : "sources",
  scope: library ? { kind: "client", id: "client-1" } : null,
  draft: { kind: "image", prompt: "A room without writing", steering: [], width: 320, height: 180, aspect: "16:9" },
  technique,
  pin: null,
  attempt: 7,
  result: { artifactId: "technique-image/SH02-plate/7", type: "source", summary: "Intermediate technique image", inputs: [] },
 };
}

function falImageRuntime(w: Harness) {
 const key = "fal-test-key";
 const fake = createFalWireFake({ apiKey: key });
 const fetcher = mountStudioWireFakes({ fal: fake });
 const still = createStudioStillTransport({ fal: { apiKey: key, fetch: fetcher } });
 const transport = createStudioTransport({ still, video: w.runtime.transport });
 const runtime: StudioMediaRuntime = {
  ...w.runtime, transport, credentials: { forOperation: async () => key, forRead: async () => key },
  downloadMedia: async (_endpoint, url) => {
   const response = await fetcher(url);
   return { bytes: new Uint8Array(await response.arrayBuffer()), mediaType: response.headers.get("content-type") ?? "image/png" };
  },
 };
 return { runtime, fake };
}

/** Prepare the F3 run for a real shot enqueue, using the same decisions as the generation fixture. */
async function installProduceForTechniqueTest(db: StateDatabase): Promise<void> {
 const clock = () => NOW;
 const at = new Date(NOW).toISOString();
 const state = await loadStudioBindingState(db, ADDRESS, f3Release());
 const binding = (gate: EngineGate): WorkflowBinding => {
  const result = studioGateBinding(state, INTENT_UNIT, gate);
  if (!result.ok) throw new Error(`missing ${gate} binding: ${result.reasons.join("; ")}`);
  return result.binding;
 };
 const owner: Principal = { kind: "person", accountId: F3_OWNER_ID };
 const approver: Principal = { kind: "person", accountId: "f3-approver-1" };
 const screener: Principal = { kind: "person", accountId: "f3-screener" };
 const production = await studioProduction(db, ADDRESS);
 const verifier = {
  async verify({ challenge, response }: { readonly challenge: Json; readonly response: Json }) {
   const request = typeof challenge === "object" && challenge !== null && !Array.isArray(challenge) ? challenge : {};
   const reply = typeof response === "object" && response !== null && !Array.isArray(response) ? response : {};
   if (reply["challengeId"] !== request["id"] || reply["credentialId"] !== "test-credential") throw new Error("wrong challenge");
   return { credentialId: "test-credential" };
  }
 };
 const decide = async (actor: Principal) => {
  const version = ((await loadStudioReviewState(db, ADDRESS)).head?.nextVersion ?? 1) - 1;
  const prepared = await prepareStudioDecision(db, ADDRESS, { actor, version, decision: { value: "approve" } }, { clock });
  await recordStudioDecision(db, ADDRESS, { challengeId: prepared.challengeId, actor, response: { challengeId: prepared.challengeId, credentialId: "test-credential" } }, { verifier, clock });
 };
 await openStudioReviewVersion(db, ADDRESS, { stage: "board", subject: { kind: "production" }, binding: binding("greenlight"), eligibleReviewersByRole: { owner: [owner], approver: [approver] }, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production.revision }, { clock });
 await decide(approver);
 await openStudioReviewVersion(db, ADDRESS, { stage: "screening", subject: { kind: "production" }, binding: binding("screening"), eligibleReviewersByRole: { screener: [screener] }, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production.revision }, { clock });
 await decide(screener);
 const evidence = (gate: EngineGate, authority: "instrument" | "agent"): WorkflowEvidence => ({
  station: "intent", unitId: INTENT_UNIT.id, gate, binding: binding(gate), evidenceId: `technique-fixture-${gate}-${authority}`, instrumentAvailable: true, result: "pass", authority, recordedAt: at,
 });
 const gates: readonly EngineGate[] = ["plan", "board", "greenlight", "animatic", "screening"];
 const records = [evidence("plan", "instrument"), evidence("plan", "agent"), ...gates.filter((gate) => gate !== "plan").map((gate) => evidence(gate, "instrument"))];
 const outputs = ["production-plan", "board", "animatic"].map((id) => {
  const digest = state.artifacts.get(id)?.digest;
  if (digest === undefined) throw new Error(`missing fixture ${id}`);
  return digest;
 });
 const beat = (kind: "make" | "challenge" | "resolve") => ({ kind, worker: "technique-fixture", note: "installed by the test", at });
 const intent = { id: INTENT_UNIT.id, outputs, requiredGates: [...gates], beats: [beat("make"), beat("challenge"), beat("resolve")], gates: Object.fromEntries(gates.map((gate) => [gate, { status: "pass" as const, detail: "installed by the test" }])) };
 const units = [
  ...F3_SHOT_IDS.map((id) => ({ id: shotUnit(id).id, outputs: [], requiredGates: [...STUDIO_UNIT_GATES.shot], beats: [], gates: {} })),
  { id: AUDIO_UNIT.id, outputs: [], requiredGates: [...STUDIO_UNIT_GATES.audio], beats: [], gates: {} },
  { id: CUT_UNIT.id, outputs: [], requiredGates: [...STUDIO_UNIT_GATES.cut], beats: [], gates: {} },
 ];
 const head = await readStudioHead(db, ADDRESS);
 if (head === null) throw new Error("the fixture has no head");
 const run: StudioRunValue = await loadStudioRun(db, ADDRESS, head);
 const next: StudioRunValue = {
  ...run, evidence: [...run.evidence, ...records], run: {
   ...run.run, activeStationIndex: 1, status: "active", updatedAt: at, stations: [
    { slug: "intent", status: "locked", units: [intent], lockedAt: at },
    { slug: "produce", status: "active", units, lockedAt: null },
    { slug: "deliver", status: "pending", units: [], lockedAt: null },
   ]
  }
 };
 const current = await studioProduction(db, ADDRESS);
 await commitStudioTransition(db, ADDRESS, { expectedRevision: current.revision, expectedHead: { sequence: head.sequence, tailDigest: head.tailDigest }, eventId: `technique-fixture:${head.sequence}`, kind: "studio.lock", payload: { test: "install" }, run: next }, { maxClockSkewMs: 0, clock });
}

const BOARD_OWNER = { kind: "person", accountId: F3_OWNER_ID } as const;
const BOARD_APPROVER = { kind: "person", accountId: "f3-approver-1" } as const;
const boardVerifier = {
 async verify({ challenge, response }: { readonly challenge: Json; readonly response: Json }) {
  const request = typeof challenge === "object" && challenge !== null && !Array.isArray(challenge) ? challenge : {};
  const reply = typeof response === "object" && response !== null && !Array.isArray(response) ? response : {};
  if (reply["challengeId"] !== request["id"] || reply["credentialId"] !== "test-credential") throw new Error("wrong challenge");
  return { credentialId: "test-credential" };
 }
};

let boardDecisionAt = NOW;

/** The approver's call on one board review version. Each call is a minute later than the last: a call is a new challenge, not the one before it again. */
async function decideBoard(db: StateDatabase, version: number, decision: { readonly value: "approve" } | { readonly value: "reject"; readonly reason: string }): Promise<void> {
 const at = boardDecisionAt += 60_000;
 const prepared = await prepareStudioDecision(db, ADDRESS, { actor: BOARD_APPROVER, version, decision }, { clock: () => at });
 await recordStudioDecision(db, ADDRESS, { challengeId: prepared.challengeId, actor: BOARD_APPROVER, response: { challengeId: prepared.challengeId, credentialId: "test-credential" } }, { verifier: boardVerifier, clock: () => at });
 if (decision.value === "approve") await fundBudget(db, ADDRESS, prepared.challengeId);
}

/** A placed production with its documents whose board the approver has approved: the state a paid animatic source is bought under. `board` is the approved version. */
async function greenlitSources(providers: readonly string[] = ["kie"]): Promise<Harness & { readonly board: number }> {
 const w = await world("temp-score", providers);
 await placeStudioProduction(w.db, ADDRESS, { kind: "person", accountId: ACCOUNT }, { client: { projectId: "own" }, part: null }, null, { clock: () => NOW });
 for (const doc of f3Documents()) await writeStudioArtifact(w.db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content: doc.content, author: { kind: "person", accountId: ACCOUNT }, origin: "human_edit", summary: "Animatic source fixture" }, { clock: () => NOW });
 const bound = studioGateBinding(await loadStudioBindingState(w.db, ADDRESS, f3Release()), INTENT_UNIT, "greenlight");
 if (!bound.ok) throw new Error(`the greenlight is not bound: ${bound.reasons.join("; ")}`);
 const production = await studioProduction(w.db, ADDRESS);
 const version = await openStudioReviewVersion(w.db, ADDRESS, { stage: "board", subject: { kind: "production" }, binding: bound.binding, eligibleReviewersByRole: { owner: [BOARD_OWNER], approver: [BOARD_APPROVER] }, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production.revision }, { clock: () => NOW });
 await decideBoard(w.db, version.version, { value: "approve" });
 return { ...w, board: version.version };
}

/** The temporary score the animatic buys, as a purchase under the greenlight. */
async function scoreSource(w: Harness): Promise<StudioMediaJobInput> {
 const base = await inputFor(w, "temp-score");
 return { ...base, unit: { kind: "score", id: "source-1" }, result: { artifactId: "temp-score", type: "temp-score", summary: "temp-score for the animatic", inputs: [] }, requiresGreenlight: true };
}

/** A database that runs `act` once, just before the `nth` read of a path it matches outside a transaction: the interleaving a concurrent writer makes between two reads. */
function hookedDatabase(inner: StateDatabase, matches: (path: string) => boolean, nth: number, act: () => Promise<void>): { readonly db: StateDatabase; readonly fired: () => boolean } {
 let seen = 0;
 let fired = false;
 const db = {
  get: async (path: string) => { if (!fired && matches(path) && ++seen === nth) { fired = true; await act(); } return inner.get(path); },
  listActions: (...args: Parameters<StateDatabase["listActions"]>) => inner.listActions(...args),
  transaction: (body: Parameters<StateDatabase["transaction"]>[0]) => inner.transaction(body),
 } as unknown as StateDatabase;
 return { db, fired: () => fired };
}

/** A job queued before price enforcement, then held when its legacy budget is read at admission. */
async function legacyPriceHeldStudy() {
 const w = await world("poc-study", ["fal"]);
 const input = await inputFor(w, "poc-study");
 const oldBudgetId = await fundBudget(w.db, ADDRESS, "legacy-study");
 const queued = await enqueueUnfundedMediaJob(w.db, ADDRESS, input, { clock: () => NOW, spendBudgetId: oldBudgetId });
 const old = await readStudioCallBudget(w.db, ADDRESS, oldBudgetId);
 if (old === null) throw new Error("legacy budget missing");
 await w.db.transaction(async (tx) => { tx.set(studioCallBudgetPath(ADDRESS, oldBudgetId), { ...old, ceilingMicros: null }); });
 expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("held");
 expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "spend_refused" });
 return { w, input, queued, oldBudgetId };
}

async function confirmMediaBudget(w: Harness, id: string, operationClass: OperationClass, state: "priced" | "held" = "priced", ceilingMicros = 1000): Promise<string> {
 const budgetId = studioCallBudgetId("retry", id);
 const record = newStudioCallBudget(ADDRESS, budgetId, ceilingMicros, [{ stageId: "proof-of-concept", operationClass, subject: "poc-study/output/1", quantity: 1, attempts: 1, state, maximumMicros: state === "priced" ? 1000 : null }]);
 await w.db.transaction(async (tx) => { tx.create(record.path, record.value); });
 return budgetId;
}

/** The operation of a logical step, as stored. */
async function operationOfStep(w: Harness, logicalStepId: string): Promise<ProviderOperation | null> {
 return w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, await currentHostedOperationId(w.db, ACCOUNT, ADDRESS.productionId, logicalStepId)));
}

/** The worker dies after the dispatch permit is issued and before it is consumed: its lease runs out between the two, so the consumption and the cancellation both fail, and the operation is left dispatching with its permit unconsumed. */
async function leftWithAnUnconsumedPermit(w: Harness, actionId: string, logicalStepId: string): Promise<void> {
 const dying = {
  get: (path: string) => w.db.get(path),
  listActions: (...args: Parameters<StateDatabase["listActions"]>) => w.db.listActions(...args),
  transaction: async (body: Parameters<StateDatabase["transaction"]>[0]) => {
   const result = await w.db.transaction(body);
   const operation = await operationOfStep(w, logicalStepId);
   if (operation?.state === "dispatching" && operation.dispatchConsumed === false) w.setNow(NOW + 60_000);
   return result;
  },
 } as unknown as StateDatabase;
 await expect(advanceStudioMediaJob(dying, ADDRESS, actionId, w.runtime)).rejects.toThrow();
 expect(await operationOfStep(w, logicalStepId)).toMatchObject({ state: "dispatching", dispatchConsumed: false });
 expect(w.sent).toEqual([]);
}

/**
 * A transport whose requests leave through the hosted spend authority, as a provider adapter's do: `prepare` names a request on the
 * endpoint's own host, and `send` makes it with `paidFetch`, whose guard runs in the same continuation as the fetch. `beforeWire`
 * runs after the permit is consumed and before the adapter reaches the guard; `atWire` runs where the request is made, after the
 * guard. `wire` lists the requests that reached the wire.
 */
function wiredTransport(w: Harness, hooks: { readonly beforeWire?: () => Promise<void>; readonly atWire?: () => Promise<void> } = {}): { readonly transport: StudioMediaTransport; readonly wire: string[] } {
 const wire: string[] = [];
 const transport: StudioMediaTransport = {
  async prepare(request) {
   if (!("kind" in request)) throw new Error("media fake received a shot request");
   w.prepared.push(request);
   const route = studioRouteFor(request.provider, request.operationClass);
   if (route === null) throw new Error("media fake has no route");
   return { operationClass: request.operationClass, transport: { endpointId: route.endpointId, url: "https://api.kie.ai/api/v1/generate", method: "POST", bodyDigest: createHash("sha256").update(JSON.stringify(request)).digest("hex") }, handle: request };
  },
  async send(prepared) {
   const request = prepared.handle as StudioMediaRequest;
   await hooks.beforeWire?.();
   await paidFetch(prepared.transport.endpointId, prepared.transport.url, { method: prepared.transport.method, body: JSON.stringify(request) }, async () => {
    await hooks.atWire?.();
    wire.push(request.kind);
    return new Response("accepted");
   });
   w.sent.push(request);
   return { providerJobId: null, result: { bytes: new TextEncoder().encode(`result:${request.operationClass}:${request.model}`), mediaType: "audio/wav" } };
  },
 };
 return { transport, wire };
}

async function publisherWorld() {
 const w = await world("still-edit", ["fal"]);
 const job = await inputFor(w, "still-edit");
 if (job.draft.kind !== "image_edit") throw new Error("expected image edit");
 const input = job.draft.base;
 const queued = await enqueueStudioMediaJob(w.db, ADDRESS, job);
 const production = await w.db.get<Production>(hostedProductionPath(ACCOUNT, ADDRESS.productionId));
 if (production === null) throw new Error("production missing");
 const lease = await new ProductionRepository(w.db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0 }).claim(ADDRESS.productionId, queued.actionId, production.revision, "worker", "publisher", 1000);
 if (lease === null) throw new Error("publisher claim missing");
 const claim = { lease, expectedRevision: production.revision };
 const options = { clock: w.runtime.clock!, maxClockSkewMs: 0, minValidityMs: 10, maxValidityMs: 100_000, allowedHosts: ["storage.googleapis.com"] };
 const headKey = createHash("sha256").update(JSON.stringify([queued.actionId, input.digest])).digest("hex");
 const headPath = `${hostedProductionPath(ACCOUNT, ADDRESS.productionId)}/studioProviderAssets/${headKey}`;
 return { w, input, claim, options, headPath };
}

async function replacePublisherInput(w: Harness, input: StudioInputRef): Promise<void> {
 const owned = createOwnedArtifactStore({ accountId: ACCOUNT, source: { productionId: ADDRESS.productionId, unitId: "replacement", operation: "fixture" }, state: w.db, store: w.store });
 const replacement = await owned.put("new input revision", input.mediaType);
 await writeStudioArtifact(w.db, { lineage: { from: "no_recording_content" }, ...ADDRESS, artifactId: input.artifactId, type: "shot-still", baseRevision: input.revision, content: null, digest: replacement.digest, author: { kind: "system", component: "test" }, origin: "transform", summary: "Updated input", inputs: [], inputDigest: studioDigest({ replacement: true }) }, { clock: () => NOW });
}

const classes: readonly OperationClass[] = ["poc-study", "board-study", "still-edit", "shot-edit", "model-3d", "scratch-narration", "final-voice", "sound-effect", "lip-sync", "temp-score", "score"];

describe("studio media jobs", () => {
 test("a legacy animatic price hold re-arms the same source and attempt under the new greenlight budget", async () => {
  const w = await greenlitSources();
  const input = await scoreSource(w);
  const queued = await enqueueUnfundedMediaJob(w.db, ADDRESS, input, { clock: () => NOW });
  const before = await w.db.get<Action>(hostedActionPath(ACCOUNT, queued.actionId));
  if (!before?.spendBudgetId?.startsWith("decision:")) throw new Error("greenlight budget missing");
  const old = await readStudioCallBudget(w.db, ADDRESS, before.spendBudgetId);
  if (old === null) throw new Error("greenlight budget missing");
  await w.db.transaction(async (tx) => { tx.set(studioCallBudgetPath(ADDRESS, before.spendBudgetId!), { ...old, ceilingMicros: null }); });
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("held");
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "spend_refused" });
  expect(w.sent).toEqual([]);
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);

  const newId = studioCallBudgetId("animatic", before.spendBudgetId.slice("decision:".length));
  const confirmed = newStudioCallBudget(ADDRESS, newId, 1000, [{ stageId: "animatic", operationClass: "temp-score", subject: "temp-score", quantity: 1, attempts: 1, state: "priced", maximumMicros: 1000 }]);
  await w.db.transaction(async (tx) => { tx.create(confirmed.path, confirmed.value); });
  const { requiresGreenlight: _requiresGreenlight, ...withoutGreenlight } = input;
  await expect(enqueueUnfundedMediaJob(w.db, ADDRESS, withoutGreenlight, { spendBudgetId: newId, clock: () => NOW })).rejects.toThrow("different input");
  const discoveryBefore = (await readStudioOpenWork(w.db)).find((entry) => entry.productionId === ADDRESS.productionId)?.revision ?? 0;
  const rearmed = await enqueueUnfundedMediaJob(w.db, ADDRESS, input, { clock: () => NOW });
  expect(rearmed.actionId).toBe(queued.actionId);
  expect(rearmed.payload.attempt).toBe(input.attempt);
  expect(await w.db.get<Action>(hostedActionPath(ACCOUNT, queued.actionId))).toMatchObject({ status: "pending", result: null, owner: null, claimId: null, expiresAtMs: null, spendBudgetId: newId });
  expect((await readStudioOpenWork(w.db)).find((entry) => entry.productionId === ADDRESS.productionId)!.revision).toBeGreaterThan(discoveryBefore);
  expect((await readStudioCallBudget(w.db, ADDRESS, newId))?.committedMicros).toBe(0);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("finished");
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome?.outcome).toBe("result");
  expect(w.sent).toHaveLength(1);
  expect((await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).map((entry) => entry.operationClass)).toEqual(["temp-score"]);
  expect(await readStudioCallBudget(w.db, ADDRESS, newId)).toMatchObject({ committedMicros: 100, allowance: [{ operationClass: "temp-score", operations: 1, used: 1 }] });
  expect((await enqueueUnfundedMediaJob(w.db, ADDRESS, input, { clock: () => NOW })).actionId).toBe(queued.actionId);
  expect(w.sent).toHaveLength(1);
 });

 test("a study price hold re-arms atomically with its request guard and the confirmed budget", async () => {
  const { w, input, queued } = await legacyPriceHeldStudy();
  const newId = await confirmMediaBudget(w, "study-rearm", "poc-study");
  const actionPath = hostedActionPath(ACCOUNT, queued.actionId);
  const requestPath = `${hostedProductionPath(ACCOUNT, ADDRESS.productionId)}/testRequests/study`;
  await w.db.transaction(async (tx) => { tx.create(requestPath, { trigger: "original", actionId: queued.actionId }); });
  const before = await w.db.get<Action>(actionPath);
  const discovery = await readStudioOpenWork(w.db);
  const reject = async (tx: StateTransaction) => {
   const request = await tx.get<{ trigger: string }>(requestPath);
   if (request?.trigger !== "replacement") throw new StateConflict("study request changed");
  };
  await expect(enqueueUnfundedMediaJob(w.db, ADDRESS, input, { spendBudgetId: newId, clock: () => NOW, guard: reject })).rejects.toThrow("study request changed");
  expect(await w.db.get(actionPath)).toEqual(before);
  expect(await readStudioOpenWork(w.db)).toEqual(discovery);
  expect((await readStudioCallBudget(w.db, ADDRESS, newId))?.committedMicros).toBe(0);
  const rearmed = await enqueueUnfundedMediaJob(w.db, ADDRESS, input, {
   spendBudgetId: newId, clock: () => NOW,
   guard: async (tx, actionId) => {
    const request = await tx.get<{ trigger: string; actionId: string }>(requestPath);
    if (request?.trigger !== "original" || request.actionId !== actionId) throw new StateConflict("study request changed");
    return () => { tx.set(requestPath, { ...request, rearmed: true }); };
   },
  });
  expect(rearmed.actionId).toBe(queued.actionId);
  expect(rearmed.payload.attempt).toBe(input.attempt);
  expect(await w.db.get(requestPath)).toEqual({ trigger: "original", actionId: queued.actionId, rearmed: true });
  const otherId = await confirmMediaBudget(w, "pending-replay", "poc-study");
  let replayGuardCalled = false;
  const pending = await w.db.get<Action>(actionPath);
  expect((await enqueueUnfundedMediaJob(w.db, ADDRESS, input, { spendBudgetId: otherId, guard: async () => { replayGuardCalled = true; } })).actionId).toBe(queued.actionId);
  expect(await w.db.get(actionPath)).toEqual(pending);
  expect(replayGuardCalled).toBe(false);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("finished");
  expect(w.sent).toHaveLength(1);
  expect(await readStudioCallBudget(w.db, ADDRESS, newId)).toMatchObject({ committedMicros: 100, allowance: [{ operationClass: "poc-study", operations: 1, used: 1 }] });
 });

 test("re-arm refuses missing, empty, unpriced and exhausted class allowances without changing the hold", async () => {
  const { w, input, queued, oldBudgetId } = await legacyPriceHeldStudy();
  const actionPath = hostedActionPath(ACCOUNT, queued.actionId);
  const before = await w.db.get<Action>(actionPath);
  const discovery = await readStudioOpenWork(w.db);
  const wrongClass = await confirmMediaBudget(w, "wrong-class", "sound-effect");
  const heldItem = await confirmMediaBudget(w, "held-item", "poc-study", "held");
  const zero = await confirmMediaBudget(w, "zero", "poc-study", "priced", 0);
  const exhausted = await confirmMediaBudget(w, "exhausted", "poc-study");
  const exhaustedRecord = await readStudioCallBudget(w.db, ADDRESS, exhausted);
  if (exhaustedRecord === null || exhaustedRecord.allowance === undefined) throw new Error("allowance missing");
  await w.db.transaction(async (tx) => { tx.set(studioCallBudgetPath(ADDRESS, exhausted), { ...exhaustedRecord, allowance: exhaustedRecord.allowance!.map((entry) => ({ ...entry, used: entry.operations })) }); });
  for (const spendBudgetId of [studioCallBudgetId("retry", "absent"), wrongClass, heldItem, zero, exhausted]) {
   await expect(enqueueUnfundedMediaJob(w.db, ADDRESS, input, { spendBudgetId, clock: () => NOW })).rejects.toThrow("confirmed price");
   expect(await w.db.get(actionPath)).toEqual(before);
   expect(await readStudioOpenWork(w.db)).toEqual(discovery);
  }
  expect((await enqueueUnfundedMediaJob(w.db, ADDRESS, input, { spendBudgetId: oldBudgetId, clock: () => NOW })).actionId).toBe(queued.actionId);
  expect(await w.db.get(actionPath)).toEqual(before);
  expect(w.sent).toEqual([]);
 });

 test("ordinary terminal holds stay immutable and stale epochs or changed requests cannot re-arm a price hold", async () => {
  const { w, input, queued } = await legacyPriceHeldStudy();
  const newId = await confirmMediaBudget(w, "scope", "poc-study");
  const actionPath = hostedActionPath(ACCOUNT, queued.actionId);
  const before = await w.db.get<Action>(actionPath);
  if (before === null || input.draft.kind !== "image") throw new Error("fixture missing");
  await expect(enqueueUnfundedMediaJob(w.db, ADDRESS, { ...input, draft: { ...input.draft, prompt: "Different work" } }, { spendBudgetId: newId })).rejects.toThrow("different input");
  await expect(enqueueUnfundedMediaJob(w.db, ADDRESS, input, { spendBudgetId: newId, expectedWorkEpoch: "stale" })).rejects.toThrow("work_epoch_changed");
  await expect(enqueueUnfundedMediaJob(w.db, ADDRESS, input, { spendBudgetId: newId, releaseHoldId: "stale", studioStudySource: { stageId: "proof-of-concept", trigger: "call:other", logicalStepId: queued.payload.logicalStepId, inputDigest: queued.payload.inputDigest } })).rejects.toThrow("media study source changed");
  expect(await w.db.get(actionPath)).toEqual(before);
  const nonPrice = { ...before, result: { outcome: "held", reason: "route_unavailable", detail: "route unavailable" } as Json };
  await w.db.transaction(async (tx) => { tx.set(actionPath, nonPrice); });
  expect((await enqueueUnfundedMediaJob(w.db, ADDRESS, input, { spendBudgetId: newId })).actionId).toBe(queued.actionId);
  expect(await w.db.get(actionPath)).toEqual(nonPrice);
  expect(w.sent).toEqual([]);
 });

 test("a source changed after the hold was observed cannot be re-armed", async () => {
  const { w, input, queued } = await legacyPriceHeldStudy();
  const newId = await confirmMediaBudget(w, "race", "poc-study");
  const actionPath = hostedActionPath(ACCOUNT, queued.actionId);
  const hooked = hookedDatabase(w.db, (path) => path === hostedActionOperationIndexPath(ACCOUNT, queued.actionId), 1, async () => {
   await w.db.transaction(async (tx) => {
    const action = await tx.get<Action>(actionPath);
    if (action === null) throw new Error("action missing");
    tx.set(actionPath, { ...action, result: { outcome: "held", reason: "route_unavailable", detail: "changed concurrently" } });
   });
  });
  await expect(enqueueUnfundedMediaJob(hooked.db, ADDRESS, input, { spendBudgetId: newId })).rejects.toThrow("price hold moved");
  expect(hooked.fired()).toBe(true);
  expect(await w.db.get<Action>(actionPath)).toMatchObject({ status: "succeeded", result: { reason: "route_unavailable" } });
  expect((await readStudioCallBudget(w.db, ADDRESS, newId))?.committedMicros).toBe(0);
  expect(w.sent).toEqual([]);
 });

 test("an unindexed operation cannot be hidden behind an apparent price hold", async () => {
  const w = await world("poc-study", ["fal"]);
  const input = await inputFor(w, "poc-study");
  const old = await fundBudget(w.db, ADDRESS, "sent-source");
  const queued = await enqueueUnfundedMediaJob(w.db, ADDRESS, input, { spendBudgetId: old });
  w.setSend("pending");
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("sent");
  const newId = await confirmMediaBudget(w, "unindexed", "poc-study");
  const actionPath = hostedActionPath(ACCOUNT, queued.actionId);
  await w.db.transaction(async (tx) => {
   const action = await tx.get<Action>(actionPath);
   if (action === null) throw new Error("action missing");
   tx.set(actionPath, { ...action, status: "succeeded", result: { outcome: "held", reason: "spend_refused", detail: "apparent hold" } });
   tx.delete(hostedActionOperationIndexPath(ACCOUNT, queued.actionId));
  });
  const before = await w.db.get<Action>(actionPath);
  await expect(enqueueUnfundedMediaJob(w.db, ADDRESS, input, { spendBudgetId: newId })).rejects.toThrow("membership is incomplete");
  expect(await w.db.get(actionPath)).toEqual(before);
  expect(w.sent).toHaveLength(1);
  expect((await readStudioCallBudget(w.db, ADDRESS, newId))?.committedMicros).toBe(0);
 });

 test("a submitted older member prevents re-arm even when the current operation is not submitted", async () => {
  const w = await world("poc-study", ["fal"]);
  const input = await inputFor(w, "poc-study");
  const old = await fundBudget(w.db, ADDRESS, "older-sent-source");
  const queued = await enqueueUnfundedMediaJob(w.db, ADDRESS, input, { spendBudgetId: old });
  w.setSend("pending");
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("sent");
  const newId = await confirmMediaBudget(w, "older-sent", "poc-study");
  const actionPath = hostedActionPath(ACCOUNT, queued.actionId);
  const first = await operationOfStep(w, queued.payload.logicalStepId);
  if (first === null) throw new Error("operation missing");
  const nextId = hostedOperationId(ADDRESS.productionId, queued.payload.logicalStepId, 1);
  const next: ProviderOperation = { ...first, id: nextId, admissionOrdinal: 1, indexOrdinal: 1, state: "reserved", dispatchNonce: null, dispatchConsumed: false, providerJobId: null };
  await w.db.transaction(async (tx) => {
   const action = await tx.get<Action>(actionPath);
   const head = await readActionOperationIndexInTransaction(tx, ACCOUNT, ADDRESS.productionId, queued.actionId);
   const append = await prepareOperationIndexAppend(tx, ACCOUNT, head, nextId);
   if (action === null) throw new Error("action missing");
   append.commit();
   tx.create(hostedOperationPath(ACCOUNT, nextId), next);
   tx.set(hostedOperationAdmissionPath(ACCOUNT, ADDRESS.productionId, queued.payload.logicalStepId), { format: "operation-admission-v1", productionId: ADDRESS.productionId, logicalStepId: queued.payload.logicalStepId, ordinal: 1, operationId: nextId });
   tx.set(actionPath, { ...action, status: "succeeded", result: { outcome: "held", reason: "spend_refused", detail: "apparent hold" } });
  });
  await w.db.transaction(async (tx) => {
   const operation = await tx.get<ProviderOperation>(hostedOperationPath(ACCOUNT, nextId));
   if (operation === null) throw new Error("operation missing");
   const transition = await prepareOperationIndexTransition(tx, ACCOUNT, operation, "not_submitted");
   transition();
   tx.set(hostedOperationPath(ACCOUNT, nextId), { ...operation, state: "not_submitted" });
  });
  const before = await w.db.get<Action>(actionPath);
  await expect(enqueueUnfundedMediaJob(w.db, ADDRESS, input, { spendBudgetId: newId })).rejects.toThrow("may have been submitted");
  expect(await w.db.get(actionPath)).toEqual(before);
  expect(w.sent).toHaveLength(1);
  expect((await readStudioCallBudget(w.db, ADDRESS, newId))?.committedMicros).toBe(0);
 });

 test("an unconsumed not-submitted operation re-arms the same attempt at its next admission ordinal", async () => {
  const w = await world("poc-study", ["fal"]);
  const input = await inputFor(w, "poc-study");
  const old = await fundBudget(w.db, ADDRESS, "unsent-source");
  const queued = await enqueueUnfundedMediaJob(w.db, ADDRESS, input, { spendBudgetId: old });
  const started = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  const runtime: StudioMediaRuntime = { ...w.runtime, credentials: { ...w.runtime.credentials, async forOperation() { started.resolve(); await unblock.promise; return "test-key"; } } };
  const advance = advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime);
  await started.promise;
  w.setNow(NOW + 1001);
  expect((await cancelStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).outcome).toMatchObject({ outcome: "not_submitted" });
  unblock.resolve();
  await expect(advance).rejects.toThrow();
  const previous = await operationOfStep(w, queued.payload.logicalStepId);
  expect(previous).toMatchObject({ state: "not_submitted", admissionOrdinal: 0 });
  const actionPath = hostedActionPath(ACCOUNT, queued.actionId);
  await w.db.transaction(async (tx) => {
   const action = await tx.get<Action>(actionPath);
   if (action === null) throw new Error("action missing");
   tx.set(actionPath, { ...action, result: { outcome: "held", reason: "spend_refused", detail: "next admission needs a new price" } });
  });
  const newId = await confirmMediaBudget(w, "unsent-rearm", "poc-study");
  if (previous === null) throw new Error("operation missing");
  await w.db.transaction(async (tx) => { tx.set(hostedOperationPath(ACCOUNT, previous.id), { ...previous, dispatchConsumed: true }); });
  await expect(enqueueUnfundedMediaJob(w.db, ADDRESS, input, { spendBudgetId: newId })).rejects.toThrow("may have been submitted");
  expect(await w.db.get<Action>(actionPath)).toMatchObject({ status: "succeeded", result: { reason: "spend_refused" } });
  const { dispatchConsumed: _dispatchConsumed, ...withoutConsumptionProof } = previous;
  await w.db.transaction(async (tx) => { tx.set(hostedOperationPath(ACCOUNT, previous.id), { ...withoutConsumptionProof, dispatchNonce: "unknown-permit" }); });
  await expect(enqueueUnfundedMediaJob(w.db, ADDRESS, input, { spendBudgetId: newId })).rejects.toThrow("may have been submitted");
  await w.db.transaction(async (tx) => { tx.set(hostedOperationPath(ACCOUNT, previous.id), previous); });
  const rearmed = await enqueueUnfundedMediaJob(w.db, ADDRESS, input, { spendBudgetId: newId });
  expect(rearmed.actionId).toBe(queued.actionId);
  expect(rearmed.payload).toMatchObject({ attempt: input.attempt, expectedOrdinal: 1 });
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("finished");
  expect(w.sent).toHaveLength(1);
  expect((await operationOfStep(w, queued.payload.logicalStepId))?.admissionOrdinal).toBe(1);
  expect(await readStudioCallBudget(w.db, ADDRESS, newId)).toMatchObject({ committedMicros: 100, allowance: [{ operationClass: "poc-study", operations: 1, used: 1 }] });
 });

 test("the confirmed budget is rechecked inside the re-arm transaction", async () => {
  const { w, input, queued } = await legacyPriceHeldStudy();
  const newId = await confirmMediaBudget(w, "budget-race", "poc-study");
  const actionPath = hostedActionPath(ACCOUNT, queued.actionId);
  const before = await w.db.get<Action>(actionPath);
  const discovery = await readStudioOpenWork(w.db);
  const hooked = hookedDatabase(w.db, (path) => path === hostedActionOperationIndexPath(ACCOUNT, queued.actionId), 1, async () => {
   await w.db.transaction(async (tx) => {
    const budget = await tx.get<StudioCallBudget>(studioCallBudgetPath(ADDRESS, newId));
    if (budget === null) throw new Error("budget missing");
    tx.set(studioCallBudgetPath(ADDRESS, newId), { ...budget, ceilingMicros: null });
   });
  });
  await expect(enqueueUnfundedMediaJob(hooked.db, ADDRESS, input, { spendBudgetId: newId })).rejects.toThrow("confirmed price");
  expect(hooked.fired()).toBe(true);
  expect(await w.db.get(actionPath)).toEqual(before);
  expect(await readStudioOpenWork(w.db)).toEqual(discovery);
  expect(w.sent).toEqual([]);
 });
 test("a price withdrawn after quote holds the unsent action and a new price re-arms the same attempt", async () => {
  const w = await world("poc-study", ["fal"]);
  const input = await inputFor(w, "poc-study");
  const oldId = await confirmMediaBudget(w, "quote-race-old", "poc-study");
  const queued = await enqueueUnfundedMediaJob(w.db, ADDRESS, input, { spendBudgetId: oldId, clock: () => NOW });
  let changed = false;
  const runtime: StudioMediaRuntime = {
   ...w.runtime, quotes: {
    async quote(args) {
     const quote = await w.runtime.quotes.quote(args);
     await w.db.transaction(async (tx) => {
      const budget = await tx.get<StudioCallBudget>(studioCallBudgetPath(ADDRESS, oldId));
      if (budget === null) throw new Error("budget missing");
      tx.set(studioCallBudgetPath(ADDRESS, oldId), { ...budget, ceilingMicros: null });
     });
     changed = true;
     return quote;
    }
   }
  };
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("held");
  expect(changed).toBe(true);
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "spend_refused" });
  expect(w.sent).toEqual([]);
  const nextId = await confirmMediaBudget(w, "quote-race-new", "poc-study");
  const rearmed = await enqueueUnfundedMediaJob(w.db, ADDRESS, input, { spendBudgetId: nextId, clock: () => NOW });
  expect(rearmed.actionId).toBe(queued.actionId);
  expect(rearmed.payload.attempt).toBe(input.attempt);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, rearmed.actionId, w.runtime)).kind).toBe("finished");
  expect(w.sent).toHaveLength(1);
 });

 test("stage-real-product runs a still edit through the fal wire fake", async () => {
  const w = await world("still-edit", ["fal"]);
  const actual = await seedWorld();
  await lockIntent(actual.db, actual.release);
  const picture = runtimeOf(actual.release, spend);
  await generate(actual.db, picture, "SH02", "shot-still");
  const still = await readStudioArtifact(actual.db, { ...ADDRESS, artifactId: "shot-still/SH02/1" });
  if (still === null) throw new Error("approved-board still is missing");
  const settings = await w.db.get(operationClassSettingsPath(ACCOUNT));
  await actual.db.transaction(async (tx) => tx.set(operationClassSettingsPath(ACCOUNT), settings));
  const key = "fal-test-key";
  const fake = createFalWireFake({ apiKey: key });
  const fetcher = mountStudioWireFakes({ fal: fake });
  const transport = createStudioTransport({ still: w.runtime.transport, video: w.runtime.transport, falQueue: createStudioFalQueueTransport({ fetch: fetcher }) });
  const runtime: StudioMediaRuntime = {
   ...w.runtime, release: actual.release, artifacts: picture.artifacts, transport, credentials: { forOperation: async () => key, forRead: async () => key },
   providerInput: () => ({ sign: async () => ({ url: "https://storage.googleapis.com/signed", expiresAtMs: NOW + 100_000 }), minValidityMs: 10, maxValidityMs: 100_000, allowedHosts: ["storage.googleapis.com"] }),
  };
  const base = { artifactId: still.revision.artifactId, revision: still.revision.revision, digest: still.revision.digest, mediaType: "image/png", durationSeconds: null };
  const input: StudioMediaJobInput = {
   operationClass: "still-edit", unit: { kind: "shot", id: "SH02" }, stationId: "sources", scope: null,
   draft: { kind: "image_edit", base, instruction: "Change the light", area: null }, technique: "stage-real-product", pin: null, attempt: 2,
   result: { artifactId: "shot-still/SH02/2", type: "shot-still", summary: "Edited still", inputs: [] }
  };
  const queued = await enqueueStudioMediaJob(actual.db, ADDRESS, input, { release: actual.release, clock: () => NOW });
  expect((await advanceStudioMediaJob(actual.db, ADDRESS, queued.actionId, runtime)).kind).toBe("sent");
  expect(fake.jobs).toHaveLength(1);
  expect(fake.requests.filter((request) => request.method === "POST")).toHaveLength(1);
  expect((await readOperationLedger(actual.db, ACCOUNT, ADDRESS.productionId)).some((row) => row.operationClass === "still-edit")).toBe(true);
 });

 test("a send the provider accepted with a job id, then reported as failed, is held as route E: submission unknown, operation acknowledged", async () => {
  const w = await world("still-edit", ["fal"]);
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, { ...await inputFor(w, "still-edit"), technique: "stage-real-product" });
  const runtime: StudioMediaRuntime = { ...w.runtime, transport: { ...w.runtime.transport, send: async () => ({ providerJobId: "job-e", failed: "scripted failure after acceptance" }) } };
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("held");
  const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
  expect(view.outcome).toMatchObject({ outcome: "held", reason: "submission_unknown", route: "E" });
  expect((await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, view.operationId!)))?.state).toBe("acknowledged");
 });

 test("a send that fails with no provider job id is held unknown with no route, and never becomes route E", async () => {
  const w = await world("still-edit", ["fal"]);
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, { ...await inputFor(w, "still-edit"), technique: "stage-real-product" });
  const runtime: StudioMediaRuntime = { ...w.runtime, transport: { ...w.runtime.transport, send: async () => ({ providerJobId: null, failed: "scripted failure with no job id" }) } };
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("held");
  const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
  expect(view.outcome).toMatchObject({ outcome: "held", reason: "submission_unknown" });
  expect(view.outcome).not.toHaveProperty("route");
  expect((await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, view.operationId!)))?.state).toBe("unknown");
 });

 const OWNER_PRINCIPAL = { kind: "person" as const, accountId: ACCOUNT };
 const ownerVerifier = { async verify({ response }: { response: unknown }) { if (response !== "passkey-ok") throw new Error("the assertion does not verify"); return { credentialId: "owner-passkey-1" }; } };
 const ownerPrepareOptions = { authority: personAccountAuthority, clock: () => NOW };
 const ownerRecordOptions = { ...ownerPrepareOptions, verifier: ownerVerifier };
 const unusedOperationAuthority = { quote: async () => { throw new Error("unused"); }, dispatch: async () => { throw new Error("unused"); }, cost: async () => { throw new Error("unused"); } };

 /** A still edit whose send returned a provider job id and then failed: route E, held and acknowledged. */
 async function heldRouteE(): Promise<{ w: Harness; operationId: string }> {
  const w = await world("still-edit", ["fal"]);
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, { ...await inputFor(w, "still-edit"), technique: "stage-real-product" });
  const runtime: StudioMediaRuntime = { ...w.runtime, transport: { ...w.runtime.transport, send: async () => ({ providerJobId: "job-e", failed: "scripted failure after acceptance" }) } };
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("held");
  return { w, operationId: (await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).operationId! };
 }

 for (const [operationClass, provider] of [["poc-study", "fal"], ["scratch-narration", "elevenLabs"]] as const) {
  test(`a lost ${provider} ${operationClass} result recovers to route F and settles at the reservation`, async () => {
   const w = await world(operationClass, [provider]);
   const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, operationClass));
   let sends = 0;
   let polls = 0;
   const transport: StudioMediaTransport = {
    ...w.runtime.transport,
    async send(prepared, context) {
     sends++;
     const answer = await w.runtime.transport.send(prepared, context);
     if (!("result" in answer)) throw new Error("expected result");
     return { ...answer, providerJobId: "accepted-job" };
    },
    async poll() { polls++; return { state: "pending" }; },
   };
   class FailingArtifacts extends MemoryArtifacts {
    override async put(): Promise<never> { throw new Error("store unavailable"); }
   }
   await expect(advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, { ...w.runtime, transport, artifacts: new FailingArtifacts() })).rejects.toThrow("store unavailable");
   w.setNow(NOW + 1001);
   expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, { ...w.runtime, transport })).kind).toBe("held");
   const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
   expect(view.outcome).toMatchObject({ outcome: "held", reason: "submission_unknown", route: "F" });
   expect(sends).toBe(1);
   expect(polls).toBe(0);
   await ownerWriteOffSettles(w, view.operationId!);
   expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, { ...w.runtime, transport })).kind).toBe("nothing");
   expect(sends).toBe(1);
  });
 }

 for (const hasCharge of [true, false]) {
  test(`lost synchronous speech ${hasCharge ? "settles its receipt before write-off" : "remains reserved without a charge"}`, async () => {
   const w = await world("scratch-narration", ["elevenLabs"]);
   const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "scratch-narration"));
   let sends = 0;
   const transport: StudioMediaTransport = {
    ...w.runtime.transport,
    async send(prepared, context) {
     sends++;
     const answer = await w.runtime.transport.send(prepared, context);
     if (!("result" in answer)) throw new Error("expected result");
     return { ...answer, providerJobId: "accepted-job", receipt: { httpStatus: 200, headers: hasCharge ? { "character-cost": "20" } : {} } };
    },
   };
   class FailingArtifacts extends MemoryArtifacts {
    override async put(): Promise<never> { throw new Error("store unavailable"); }
   }
   await expect(advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, { ...w.runtime, transport, artifacts: new FailingArtifacts() })).rejects.toThrow("store unavailable");
   w.setNow(NOW + 1001);
   expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, { ...w.runtime, transport })).kind).toBe("held");
   const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
   expect(view.outcome).toMatchObject({ outcome: "held", route: "F" });
   const operationId = view.operationId!;
   const before = (await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, operationId)))!;
   expect(await readStudioRecordedCharge(w.db, ACCOUNT, before)).toEqual(hasCharge ? { kind: "synchronous_receipt", evidenceDigest: expect.any(String) } : null);
   if (hasCharge) await expect(prepareOwnerAct(w.db, ACCOUNT, { actor: OWNER_PRINCIPAL, act: { kind: "write_off", operationId } }, ownerPrepareOptions)).rejects.toBeInstanceOf(StudioOwnerActRefused);
   const outcomes = await settleStudioOpenOperations(w.db, ADDRESS, {
    store: w.store, readBytes: async (digest) => w.store.bytesOf(digest).bytes,
    resolveCredential: async () => null, clock: () => NOW + 1001,
   });
   const after = await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, operationId));
   const budget = await w.budget.getProductionBudget(ADDRESS.productionId);
   if (hasCharge) {
    expect(outcomes).toContainEqual(expect.objectContaining({ operationId, status: "settled", basis: "metered_list_price", micros: 20 }));
    expect(after).toMatchObject({ state: "settled", resultDigest: null, accounting: { basis: "metered_list_price", provisionalMicros: 20 } });
    expect(budget).toMatchObject({ reservedMicros: 0, spentMicros: 20 });
   } else {
    expect(outcomes).toContainEqual(expect.objectContaining({ operationId, status: "waiting" }));
    expect(after).toMatchObject({ state: "acknowledged", resultDigest: null, actualMicros: null });
    expect(budget).toMatchObject({ reservedMicros: 100, spentMicros: 0 });
    await ownerWriteOffSettles(w, operationId);
   }
   expect(sends).toBe(1);
  });
 }

 test("an owner write-off of a held route E operation settles it at its maximum under owner_unverified, and a replayed or second act is refused", async () => {
  const { w, operationId } = await heldRouteE();
  const prepared = await prepareOwnerAct(w.db, ACCOUNT, { actor: OWNER_PRINCIPAL, act: { kind: "write_off", operationId } }, ownerPrepareOptions);
  await recordOwnerAct(w.db, ACCOUNT, { challengeId: prepared.challengeId, actor: OWNER_PRINCIPAL, response: "passkey-ok" }, ownerRecordOptions);
  const settled = await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, operationId));
  expect(settled).toMatchObject({ state: "settled", accounting: { schema: 1, basis: "owner_unverified" } });
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.spentMicros).toBe(settled!.maximumMicros);
  await expect(recordOwnerAct(w.db, ACCOUNT, { challengeId: prepared.challengeId, actor: OWNER_PRINCIPAL, response: "passkey-ok" }, ownerRecordOptions)).rejects.toBeInstanceOf(StudioOwnerActRefused);
  await expect(prepareOwnerAct(w.db, ACCOUNT, { actor: OWNER_PRINCIPAL, act: { kind: "write_off", operationId } }, ownerPrepareOptions)).rejects.toBeInstanceOf(StudioOwnerActRefused);
 });

 test("a late provider result after an owner write-off cannot settle or reopen the operation, and the spend stays at the maximum", async () => {
  const { w, operationId } = await heldRouteE();
  const prepared = await prepareOwnerAct(w.db, ACCOUNT, { actor: OWNER_PRINCIPAL, act: { kind: "write_off", operationId } }, ownerPrepareOptions);
  await recordOwnerAct(w.db, ACCOUNT, { challengeId: prepared.challengeId, actor: OWNER_PRINCIPAL, response: "passkey-ok" }, ownerRecordOptions);
  const before = await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, operationId));
  const operations = new OperationRepository(w.db, ACCOUNT, { maxClockSkewMs: 0, authority: unusedOperationAuthority });
  await operations.recordResultPendingCost({ operationId, nonce: before!.dispatchNonce ?? "" }, "late-result-digest");
  expect(await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, operationId))).toEqual(before);
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.spentMicros).toBe(before!.maximumMicros);
 });

 test("a batch write-off settles every named held operation in either id order, and a replayed batch is refused", async () => {
  for (const reversed of [false, true]) {
   const w = await world("still-edit", ["fal"]);
   const runtime: StudioMediaRuntime = { ...w.runtime, transport: { ...w.runtime.transport, send: async () => ({ providerJobId: "job-e", failed: "scripted failure after acceptance" }) } };
   const operationIds: string[] = [];
   const input = await inputFor(w, "still-edit");
   for (const attempt of [1, 2]) {
    const queued = await enqueueStudioMediaJob(w.db, ADDRESS, { ...input, technique: "stage-real-product", attempt });
    expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("held");
    operationIds.push((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).operationId!);
   }
   const ordered = reversed ? [...operationIds].reverse() : operationIds;
   const prepared = await prepareOwnerAct(w.db, ACCOUNT, { actor: OWNER_PRINCIPAL, act: { kind: "write_off_many", operationIds: ordered } }, ownerPrepareOptions);
   await recordOwnerAct(w.db, ACCOUNT, { challengeId: prepared.challengeId, actor: OWNER_PRINCIPAL, response: "passkey-ok" }, ownerRecordOptions);
   for (const id of operationIds) expect(await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, id))).toMatchObject({ state: "settled", accounting: { schema: 1, basis: "owner_unverified" } });
   await expect(recordOwnerAct(w.db, ACCOUNT, { challengeId: prepared.challengeId, actor: OWNER_PRINCIPAL, response: "passkey-ok" }, ownerRecordOptions)).rejects.toBeInstanceOf(StudioOwnerActRefused);
  }
 });

 /** Prepares and records an owner write-off of one operation, then checks it settled at its maximum under owner_unverified. */
 async function ownerWriteOffSettles(w: Harness, operationId: string): Promise<void> {
  const prepared = await prepareOwnerAct(w.db, ACCOUNT, { actor: OWNER_PRINCIPAL, act: { kind: "write_off", operationId } }, ownerPrepareOptions);
  await recordOwnerAct(w.db, ACCOUNT, { challengeId: prepared.challengeId, actor: OWNER_PRINCIPAL, response: "passkey-ok" }, ownerRecordOptions);
  const settled = await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, operationId));
  expect(settled).toMatchObject({ state: "settled", accounting: { schema: 1, basis: "owner_unverified" } });
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.spentMicros).toBe(settled!.maximumMicros);
 }

 test("a route B hold, where the bound download of a poll is refused, settles under an owner write-off at its maximum", async () => {
  const w = await world("still-edit", ["fal"]);
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, { ...await inputFor(w, "still-edit"), technique: "stage-real-product" });
  const submitted: StudioMediaRuntime = { ...w.runtime, transport: { ...w.runtime.transport, send: async () => ({ providerJobId: "job-b", pending: true }) } };
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, submitted)).kind).toBe("sent");
  const refusedPoll: StudioMediaRuntime = { ...w.runtime, transport: { ...w.runtime.transport, poll: async (context) => { await context.downloadMedia("wrong.endpoint", "https://fal.media/x.png").catch(() => undefined); return { state: "pending" }; } } };
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, refusedPoll)).kind).toBe("held");
  const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
  expect(view.outcome).toMatchObject({ outcome: "held", reason: "route_unavailable", route: "B" });
  await ownerWriteOffSettles(w, view.operationId!);
 });

 test("a route C hold, where unusable poll answers passed the limit, settles under an owner write-off at its maximum", async () => {
  const { w, fake, queued, step } = await unusableFalStep();
  const failed = JSON.stringify({ status: "FAILED", request_id: fake.jobs[0]!.requestId });
  const first = NOW + 1_000;
  w.setNow(first);
  expect(await step(failed)).toBe("polled");
  w.setNow(first + STUDIO_POLL_UNUSABLE_LIMIT_MS);
  expect(await step(failed)).toBe("held");
  const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
  expect(view.outcome).toMatchObject({ outcome: "held", reason: "submission_unknown", route: "C" });
  await ownerWriteOffSettles(w, view.operationId!);
 });

 test("a route D hold, where a submit acknowledged with a job id has its bound download refused, settles under an owner write-off at its maximum", async () => {
  const w = await world("still-edit", ["fal"]);
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, { ...await inputFor(w, "still-edit"), technique: "stage-real-product" });
  const refusedSend: StudioMediaRuntime = { ...w.runtime, transport: { ...w.runtime.transport, send: async (_prepared, context) => { await context?.downloadMedia("wrong.endpoint", "https://fal.media/x.png").catch(() => undefined); return { providerJobId: "job-d", pending: true }; } } };
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, refusedSend)).kind).toBe("held");
  const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
  expect(view.outcome).toMatchObject({ outcome: "held", reason: "route_unavailable", route: "D" });
  await ownerWriteOffSettles(w, view.operationId!);
 });

 test("a batch write-off with one ineligible operation refuses as a whole and writes nothing", async () => {
  const w = await world("still-edit", ["fal"]);
  const input = await inputFor(w, "still-edit");
  const held: StudioMediaRuntime = { ...w.runtime, transport: { ...w.runtime.transport, send: async () => ({ providerJobId: "job-e", failed: "scripted failure after acceptance" }) } };
  const pending: StudioMediaRuntime = { ...w.runtime, transport: { ...w.runtime.transport, send: async () => ({ providerJobId: "job-p", pending: true }) } };
  const first = await enqueueStudioMediaJob(w.db, ADDRESS, { ...input, technique: "stage-real-product", attempt: 1 });
  expect((await advanceStudioMediaJob(w.db, ADDRESS, first.actionId, held)).kind).toBe("held");
  const second = await enqueueStudioMediaJob(w.db, ADDRESS, { ...input, technique: "stage-real-product", attempt: 2 });
  expect((await advanceStudioMediaJob(w.db, ADDRESS, second.actionId, pending)).kind).toBe("sent");
  const operationIds = [(await readStudioMediaJob(w.db, ADDRESS, first.actionId)).operationId!, (await readStudioMediaJob(w.db, ADDRESS, second.actionId)).operationId!];
  await expect(prepareOwnerAct(w.db, ACCOUNT, { actor: OWNER_PRINCIPAL, act: { kind: "write_off_many", operationIds } }, ownerPrepareOptions)).rejects.toBeInstanceOf(StudioOwnerActRefused);
  for (const id of operationIds) expect((await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, id)))?.state).toBe("acknowledged");
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.spentMicros).toBe(0);
 });

 test("a non-library terminal poll failure with no captured evidence is held as route A, and an owner write-off settles it at its maximum under owner_unverified", async () => {
  const w = await world("still-edit", ["fal"]);
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, { ...await inputFor(w, "still-edit"), technique: "stage-real-product" });
  const submitted: StudioMediaRuntime = { ...w.runtime, transport: { ...w.runtime.transport, send: async () => ({ providerJobId: "job-f", pending: true }) } };
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, submitted)).kind).toBe("sent");
  const failedPoll: StudioMediaRuntime = { ...w.runtime, transport: { ...w.runtime.transport, poll: async () => ({ state: "failed", reason: "provider reported failure", evidence: null }) } };
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, failedPoll)).kind).toBe("held");
  const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
  expect(view.outcome).toMatchObject({ outcome: "held", reason: "submission_unknown", route: "A" });
  await ownerWriteOffSettles(w, view.operationId!);
 });

 async function unusableFalStep() {
  const w = await world("still-edit", ["fal"]);
  const key = "fal-test-key";
  const fake = createFalWireFake({ apiKey: key });
  const mounted = mountStudioWireFakes({ fal: fake });
  const answer: { body: string | null } = { body: null };
  const outage = { on: false };
  const fetcher: typeof mounted = async (input, init) => {
   if (outage.on && String(input).endsWith("/status")) throw new TypeError("fetch failed");
   return answer.body !== null && String(input).endsWith("/status") ? new Response(answer.body, { status: 200, headers: { "content-type": "application/json" } }) : mounted(input, init);
  };
  const runtime: StudioMediaRuntime = {
   ...w.runtime, transport: createStudioTransport({ still: w.runtime.transport, video: w.runtime.transport, falQueue: createStudioFalQueueTransport({ fetch: fetcher }) }),
   credentials: { forOperation: async () => key, forRead: async () => key },
   providerInput: () => ({ sign: async () => ({ url: "https://storage.googleapis.com/signed", expiresAtMs: NOW + 100_000 }), minValidityMs: 10, maxValidityMs: 100_000, allowedHosts: ["storage.googleapis.com"] }),
  };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, { ...await inputFor(w, "still-edit"), technique: "stage-real-product" });
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("sent");
  const step = async (body: string) => {
   answer.body = body;
   return (await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind;
  };
  return { w, fake, queued, step, outage };
 }

 test("an unusable fal poll is released and re-polled, then holds once it stays unusable past the limit, with no resend", async () => {
  for (const bodyOf of [(requestId: string) => JSON.stringify({ status: "FAILED", request_id: requestId }), () => "<html>bad gateway</html>"]) {
   const { w, fake, queued, step } = await unusableFalStep();
   const body = bodyOf(fake.jobs[0]!.requestId);
   const first = NOW + 1_000;
   w.setNow(first);
   expect(await step(body)).toBe("polled");
   w.setNow(first + STUDIO_POLL_UNUSABLE_LIMIT_MS - 1);
   expect(await step(body)).toBe("polled");
   w.setNow(first + STUDIO_POLL_UNUSABLE_LIMIT_MS);
   expect(await step(body)).toBe("held");
   expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "submission_unknown" });
   expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "submission_unknown", route: "C" });
   expect(fake.requests.filter((request) => request.method === "POST")).toHaveLength(1);
   const budget = await w.budget.getProductionBudget(ADDRESS.productionId);
   expect(budget?.spentMicros).toBe(0);
   expect(budget?.reservedMicros).toBeGreaterThan(0);
  }
 });

 test("a usable poll answer restarts the unusable window before it can hold", async () => {
  const { w, fake, step } = await unusableFalStep();
  const requestId = fake.jobs[0]!.requestId;
  const failed = JSON.stringify({ status: "FAILED", request_id: requestId });
  const inQueue = JSON.stringify({ status: "IN_QUEUE", request_id: requestId });
  const first = NOW + 1_000;
  w.setNow(first);
  expect(await step(failed)).toBe("polled");
  w.setNow(first + STUDIO_POLL_UNUSABLE_LIMIT_MS - 1);
  expect(await step(inQueue)).toBe("polled");
  w.setNow(first + STUDIO_POLL_UNUSABLE_LIMIT_MS);
  expect(await step(failed)).toBe("polled");
  w.setNow(first + 2 * STUDIO_POLL_UNUSABLE_LIMIT_MS - 1);
  expect(await step(failed)).toBe("polled");
  w.setNow(first + 2 * STUDIO_POLL_UNUSABLE_LIMIT_MS);
  expect(await step(failed)).toBe("held");
 });

 test("an outage alone never holds the job, however long it lasts", async () => {
  const { w, fake, queued, step, outage } = await unusableFalStep();
  const first = NOW + 1_000;
  outage.on = true;
  for (const at of [first, first + STUDIO_POLL_UNUSABLE_LIMIT_MS, first + 2 * STUDIO_POLL_UNUSABLE_LIMIT_MS, first + 3 * STUDIO_POLL_UNUSABLE_LIMIT_MS]) {
   w.setNow(at);
   expect(await step("")).toBe("polled");
  }
  outage.on = false;
  const failed = JSON.stringify({ status: "FAILED", request_id: fake.jobs[0]!.requestId });
  w.setNow(first + 3 * STUDIO_POLL_UNUSABLE_LIMIT_MS + 1);
  expect(await step(failed)).toBe("polled");
  w.setNow(first + 4 * STUDIO_POLL_UNUSABLE_LIMIT_MS + 1);
  expect(await step(failed)).toBe("held");
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "submission_unknown" });
  expect(fake.requests.filter((request) => request.method === "POST")).toHaveLength(1);
 });

 test("unusable, outage, unusable restarts the window instead of carrying it across the outage", async () => {
  const { w, fake, step, outage } = await unusableFalStep();
  const failed = JSON.stringify({ status: "FAILED", request_id: fake.jobs[0]!.requestId });
  const first = NOW + 1_000;
  w.setNow(first);
  expect(await step(failed)).toBe("polled");
  outage.on = true;
  w.setNow(first + 60 * 60 * 1000);
  expect(await step("")).toBe("polled");
  outage.on = false;
  w.setNow(first + 5 * 60 * 60 * 1000);
  expect(await step(failed)).toBe("polled");
  w.setNow(first + STUDIO_POLL_UNUSABLE_LIMIT_MS);
  expect(await step(failed)).toBe("polled");
  w.setNow(first + 5 * 60 * 60 * 1000 + STUDIO_POLL_UNUSABLE_LIMIT_MS);
  expect(await step(failed)).toBe("held");
 });

 test("only the ruled techniques may use still and shot edit classes", async () => {
  for (const [operationClass, provider, technique] of [
   ["still-edit", "fal", null],
   ["still-edit", "fal", "composite-real-product"],
   ["shot-edit", "kie", null],
   ["shot-edit", "kie", "stage-real-product"],
   ["shot-edit", "kie", "place-the-mark"],
  ] as const) {
   const w = await world(operationClass, [provider]);
   const input = { ...await inputFor(w, operationClass), technique };
   const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input);
   expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("held");
   expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toEqual({
    outcome: "held", reason: "prohibition", detail: "an edit runs only as a step of changing a still or a shot by a note, or of staging a real product",
   });
   expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
   expect(w.sent).toEqual([]);
   expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
  }
 });

 test("staging still rejects a base whose digest no longer names the current image", async () => {
  const w = await world("still-edit", ["fal"]);
  const input = await inputFor(w, "still-edit");
  if (input.draft.kind !== "image_edit") throw new Error("expected an image edit");
  const draft = { ...input.draft, base: { ...input.draft.base, digest: `sha256:${"0".repeat(64)}` } };
  await expect(enqueueStudioMediaJob(w.db, ADDRESS, { ...input, draft, technique: "stage-real-product" })).rejects.toMatchObject({ reason: "prohibition" });
  expect(w.sent).toEqual([]);
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
 });

 test("legacy library staging is refused, and a production source is not an editable shot still", async () => {
  for (const library of [false, true]) {
   const address = library ? LIBRARY : ADDRESS;
   const w = await world("still-edit", ["fal"], { library });
   const input = await inputFor(w, "still-edit", address);
   if (input.draft.kind !== "image_edit") throw new Error("expected an image edit");
   const artifactId = library ? "client/client-1/source/base" : "source/base";
   const owned = createOwnedArtifactStore({ accountId: ACCOUNT, source: { productionId: address.productionId, unitId: "source-base", operation: "fixture" }, state: w.db, store: w.store });
   const stored = await owned.put("library source image", "image/png");
   await writeStudioArtifact(w.db, { lineage: { from: "no_recording_content" }, ...address, artifactId, type: "source", baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "test" }, origin: "transform", summary: "Source image", inputs: [], inputDigest: studioDigest({ source: true }) }, { clock: () => NOW });
   const base: StudioInputRef = { artifactId, revision: 1, digest: stored.digest, mediaType: "image/png", durationSeconds: null };
   const job: StudioMediaJobInput = { ...input, draft: { ...input.draft, base }, technique: "stage-real-product" };
   if (library) {
    await expect(enqueueStudioMediaJob(w.db, address, job)).rejects.toThrow("verified asset generation request");
    expect(w.sent).toEqual([]);
   } else {
    await expect(enqueueStudioMediaJob(w.db, address, job)).rejects.toMatchObject({ reason: "prohibition" });
    expect(w.sent).toEqual([]);
    expect(await readOperationLedger(w.db, ACCOUNT, address.productionId)).toEqual([]);
    expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
   }
  }
 });

 test("technique images run on a production and unbound library jobs are refused", async () => {
  for (const technique of ["composite-real-product", "place-the-mark"] as const) {
   for (const scope of ["production", "client", "series"] as const) {
    const library = scope !== "production";
    const address = library ? LIBRARY : ADDRESS;
    const w = await world("shot-still", ["fal"], { library });
    const { runtime, fake } = falImageRuntime(w);
    const input = techniqueImage(technique, library);
    const request: StudioMediaJobInput = scope === "series" ? { ...input, scope: { kind: "series", id: "series-1" } } : input;
    const expected = request.result.artifactId;
    if (library) {
     await expect(enqueueStudioMediaJob(w.db, address, request)).rejects.toThrow("verified asset generation request");
     expect(fake.requests.filter((item) => item.method === "POST")).toHaveLength(0);
     expect(await readOperationLedger(w.db, ACCOUNT, address.productionId)).toEqual([]);
     continue;
    }
    const queued = await enqueueStudioMediaJob(w.db, address, request);
    expect(queued.payload.result.artifactId).toBe(expected);
    expect((await advanceStudioMediaJob(w.db, address, queued.actionId, runtime)).kind).toBe("finished");
    expect((await readStudioMediaJob(w.db, address, queued.actionId)).outcome).toMatchObject({ outcome: "result", artifactId: expected });
    expect((await readStudioArtifact(w.db, { ...address, artifactId: expected }))?.pointer.type).toBe("source");
    expect(fake.requests.filter((item) => item.method === "POST")).toHaveLength(1);
    expect((await readOperationLedger(w.db, ACCOUNT, address.productionId))).toHaveLength(1);
    expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(100);
   }
  }
 });

 test("technique images submit through the Atlas still wire only for a production", async () => {
  for (const technique of ["composite-real-product", "place-the-mark"] as const) {
   for (const library of [false, true]) {
    const address = library ? LIBRARY : ADDRESS;
    const w = await world("shot-still", ["atlasCloud"], { library });
    const key = "atlas-test-key";
    const fake = createAtlasWireFake();
    const fetcher = mountStudioWireFakes({ atlasCloud: fake });
    const still = createStudioStillTransport({ atlas: { apiKey: key, fetch: fetcher } });
    const runtime: StudioMediaRuntime = { ...w.runtime, transport: createStudioTransport({ still, video: w.runtime.transport }), credentials: { forOperation: async () => key, forRead: async () => key } };
    if (library) {
     await expect(enqueueStudioMediaJob(w.db, address, techniqueImage(technique, library))).rejects.toThrow("verified asset generation request");
     expect(fake.requests.filter((item) => item.method === "POST")).toHaveLength(0);
     expect(fake.jobs).toHaveLength(0);
     expect(await readOperationLedger(w.db, ACCOUNT, address.productionId)).toEqual([]);
     continue;
    }
    const queued = await enqueueStudioMediaJob(w.db, address, techniqueImage(technique, library));
    expect((await advanceStudioMediaJob(w.db, address, queued.actionId, runtime)).kind).toBe("sent");
    expect(fake.requests.filter((item) => item.method === "POST")).toHaveLength(1);
    expect(fake.jobs).toHaveLength(1);
    expect(fake.jobs[0]?.kind).toBe("image");
    expect((await readOperationLedger(w.db, ACCOUNT, address.productionId))).toHaveLength(1);
    expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(100);
   }
  }
 });

 test("invalid technique-image classes, techniques, units, outputs and addresses reserve and send nothing", async () => {
  for (const library of [false, true]) {
   const address = library ? LIBRARY : ADDRESS;
   const w = await world("shot-still", ["fal"], { library });
   const base = techniqueImage("composite-real-product", library);
   const invalid: StudioMediaJobInput[] = [
    { ...base, technique: null },
    { ...base, technique: "edit-by-note" },
    { ...base, technique: "other-technique" },
    { ...base, operationClass: "poc-study" },
    { ...base, operationClass: "board-study" },
    { ...base, operationClass: "shot-video" },
    { ...base, operationClass: "model-3d" },
    { ...base, unit: { kind: "shot", id: base.unit.id } },
    { ...base, unit: { kind: "technique", id: "SH02/plate" } },
    { ...base, result: { ...base.result, type: "shot-still" } },
    { ...base, result: { ...base.result, type: "take" } },
    { ...base, result: { ...base.result, artifactId: "source/SH02" } },
    { ...base, result: { ...base.result, artifactId: "shot-still/SH02/7" } },
    { ...base, result: { ...base.result, artifactId: "take/SH02/7" } },
    { ...base, result: { ...base.result, artifactId: "technique-image/SH02-plate/8" } },
    { ...base, result: { ...base.result, artifactId: "technique-image/SH02-plate/7/extra" } },
    { ...base, attempt: 8 },
    { ...base, requiredCapabilities: ["textToVideo"] },
    { ...base, requiredCapabilities: ["textTo3d"] },
    { ...base, draft: { kind: "music", brief: "A score", title: "Scene", durationSeconds: 10, instrumental: true } },
    library ? { ...base, stationId: "sources" } : { ...base, stationId: null },
    library ? { ...base, scope: null } : { ...base, scope: { kind: "client", id: "client-1" } },
    library ? { ...base, scope: { kind: "client", id: "client/other" } } : { ...base, stationId: "takes" },
   ];
   for (const input of invalid) await expect(enqueueStudioMediaJob(w.db, address, input)).rejects.toThrow();
   expect(await w.db.listActions(hostedAccountKey(ACCOUNT), address.productionId)).toEqual([]);
   expect(await readOperationLedger(w.db, ACCOUNT, address.productionId)).toEqual([]);
   expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
   expect(w.sent).toEqual([]);
  }
 });

 test("admission rechecks the exact intermediate identity even if a queued payload changes", async () => {
  for (const library of [false, true]) {
   const address = library ? LIBRARY : ADDRESS;
   const w = await world("shot-still", ["fal"], { library });
   if (library) {
    await expect(enqueueStudioMediaJob(w.db, address, techniqueImage("place-the-mark", library))).rejects.toThrow("verified asset generation request");
    continue;
   }
   const queued = await enqueueStudioMediaJob(w.db, address, techniqueImage("place-the-mark", library));
   const path = hostedActionPath(ACCOUNT, queued.actionId);
   await w.db.transaction(async (tx) => {
    const action = await tx.get<Action>(path);
    if (action === null) throw new Error("queued action missing");
    tx.set(path, { ...action, payload: { ...queued.payload, result: { ...queued.payload.result, artifactId: "shot-still/SH02/7" } } as unknown as Json });
   });
   await expect(advanceStudioMediaJob(w.db, address, queued.actionId, w.runtime)).rejects.toThrow("invalid technique image job");
   expect(await readOperationLedger(w.db, ACCOUNT, address.productionId)).toEqual([]);
   expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
   expect(w.sent).toEqual([]);
  }
 });

 test("a technique image leaves Sources bindings and the production's shot attempts unchanged", async () => {
  const db = new MemoryStateDatabase();
  const seeded = await seedF3(db, { clock: () => NOW });
  const w = await world("shot-still", ["fal"]);
  const owned = createOwnedArtifactStore({ accountId: ACCOUNT, source: { productionId: ADDRESS.productionId, unitId: "source-control", operation: "fixture" }, state: db, store: w.store });
  const control = await owned.put("a real source", "image/png");
  await writeStudioArtifact(db, { lineage: { from: "no_recording_content" }, ...ADDRESS, artifactId: "source/control", type: "source", baseRevision: null, content: null, digest: control.digest, author: { kind: "system", component: "test" }, origin: "transform", summary: "A source", inputs: [], inputDigest: studioDigest({ source: true }) }, { clock: () => NOW });
  await installProduceForTechniqueTest(db);
  const { runtime, fake } = falImageRuntime(w);
  const sources = loadStudioStageRegistry().byId.sources;
  const before = await readStageBinding(db, ADDRESS, sources, seeded.release);
  expect(before.binding.artifacts.some((item) => item.artifactId === "source/control")).toBe(true);
  const head = await readStudioHead(db, ADDRESS);
  if (head === null) throw new Error("the seeded production has no run");
  const attempts = (await loadStudioRun(db, ADDRESS, head)).attempts ?? [];
  const request = techniqueImage("composite-real-product");
  const queued = await enqueueStudioMediaJob(db, ADDRESS, request, { clock: () => NOW });
  expect((await advanceStudioMediaJob(db, ADDRESS, queued.actionId, { ...runtime, release: seeded.release })).kind).toBe("finished");
  const after = await readStageBinding(db, ADDRESS, sources, seeded.release);
  expect(after.binding.artifacts).toEqual(before.binding.artifacts);
  expect(after.binding.artifacts.some((item) => item.artifactId === request.result.artifactId)).toBe(false);
  const afterHead = await readStudioHead(db, ADDRESS);
  if (afterHead === null) throw new Error("the production lost its run");
  expect((await loadStudioRun(db, ADDRESS, afterHead)).attempts ?? []).toEqual(attempts);
  expect(await readStudioArtifact(db, { ...ADDRESS, artifactId: "shot-still/SH02/7" })).toBeNull();
  expect(await readStudioArtifact(db, { ...ADDRESS, artifactId: "take/SH02/7" })).toBeNull();
  const next = await enqueueStudioGeneration(db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: seeded.release, clock: () => NOW });
  expect(next.payload.attempt).toBe(1);
  expect(next.payload.logicalStepId).toBe("shot/SH02/still/1");
  expect(fake.requests.filter((item) => item.method === "POST")).toHaveLength(1);
 });

 test("every media class reaches a stored result with its class and stage in the lasting ledger", async () => {
  for (const operationClass of classes.filter((item) => item !== "model-3d")) {
   const route = STUDIO_ROUTES.find((item) => item.operationClass === operationClass);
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
   expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(100);
   expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(100);
   const stationBudget = input.stationId === null ? null : await w.budget.getStationBudget(ADDRESS.productionId, input.stationId);
   expect((await w.db.get<Reservation>(reservationPath(ACCOUNT, view.operationId!)))?.stationId).toBe(stationBudget === null ? undefined : input.stationId ?? undefined);
  }
 });

 test("picture lip-sync accepts a voice input whose artifact id uses the voice namespace", async () => {
  const w = await world("lip-sync", ["kie"]);
  const input = await inputFor(w, "lip-sync");
  if (input.draft.kind !== "lip_sync") throw new Error("wrong fixture");
  const audio = { ...input.draft.audio, artifactId: "voice/provider-proof-voice/1" };
  await writeStudioArtifact(w.db, {
   lineage: { from: "no_recording_content" },
   ...ADDRESS, artifactId: audio.artifactId, type: "voice-take", baseRevision: null, content: null, digest: audio.digest,
   author: { kind: "system", component: "provider-proof" }, origin: "transform", summary: "Local voice input",
   inputs: [], inputDigest: studioDigest({ input: audio.artifactId }),
  }, { clock: () => NOW });
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, { ...input, draft: { ...input.draft, audio } }, { clock: () => NOW });
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("finished");
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome?.outcome).toBe("result");
  expect(w.sent).toHaveLength(1);
  const revision = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: audio.artifactId });
  if (!revision) throw new Error("picture voice missing");
  const ref = { artifactId: audio.artifactId, revision: audio.revision, digest: audio.digest };
  await w.db.transaction(async (tx) => tx.set(studioArtifactRevisionPath(ACCOUNT, ADDRESS.productionId, ref.artifactId, ref.revision), { ...revision.revision, inputs: [ref] }));
  expect(await studioProviderInputHasRecording(w.db, ADDRESS, { refs: [ref], digests: [] })).toBe(false);
 });

 test("a board study records the graph input digest, not its action idempotency digest", async () => {
  const w = await world("board-study", ["fal"]);
  const input = await inputFor(w, "board-study");
  const before = await loadStudioBindingState(w.db, ADDRESS);
  const binding = studioArtifactInputDigest(before, input.result.artifactId);
  if (!binding.ok) throw new Error(binding.reasons.join("; "));
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input, { clock: () => NOW });
  expect(queued.payload.inputDigest).not.toBe(binding.digest);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("finished");
  const artifact = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: input.result.artifactId });
  expect(artifact?.revision.inputDigest).toBe(binding.digest);
  expect(artifact?.revision.inputs?.map((ref) => ref.artifactId)).toEqual(["shot-contract/SH02", "constraints"]);
  expect(studioArtifactCurrency(await loadStudioBindingState(w.db, ADDRESS), input.result.artifactId).current).toBe(true);
 });

 test("shot-level generated imagery prohibitions refuse before a provider call or reservation", async () => {
  for (const shotId of F3_SHOT_IDS) {
   const w = await world("board-study", ["fal"]);
   const artifactId = `shot-contract/${shotId}`;
   const shot = await readStudioArtifact(w.db, { ...ADDRESS, artifactId });
   if (!shot || !shot.content || Array.isArray(shot.content) || typeof shot.content !== "object") throw new Error("shot missing");
   await writeStudioArtifact(w.db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId, type: "shot-contract", baseRevision: shot.pointer.revision, content: { ...shot.content, prohibitions: [{ kind: "generated_imagery", detail: "No generated imagery." }] }, author: { kind: "person", accountId: ACCOUNT }, origin: "human_edit", summary: "Prohibit generated imagery" }, { clock: () => NOW });
   const base = await inputFor(w, "board-study");
   await expect(enqueueStudioMediaJob(w.db, ADDRESS, { ...base, result: { ...base.result, artifactId: `board-study/${shotId}` } })).rejects.toThrow("prohibits generated imagery");
   expect(w.sent).toEqual([]);
   expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  }
 });

 test("a shot prohibited after enqueue is held without reserving or sending", async () => {
  const w = await world("board-study", ["fal"]);
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "board-study"), { clock: () => NOW });
  const shot = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "shot-contract/SH02" });
  if (!shot || !shot.content || Array.isArray(shot.content) || typeof shot.content !== "object") throw new Error("shot missing");
  await writeStudioArtifact(w.db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "shot-contract/SH02", type: "shot-contract", baseRevision: shot.pointer.revision, content: { ...shot.content, prohibitions: [{ kind: "generated_imagery", detail: "No generated imagery." }] }, author: { kind: "person", accountId: ACCOUNT }, origin: "human_edit", summary: "Prohibit generated imagery" }, { clock: () => NOW });
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("held");
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "prohibition" });
  expect(w.sent).toEqual([]);
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
 });

 test("a class with no route holds without reserving or sending", async () => {
  expect(studioRouteFor("kie", "still-edit")).toBeNull();
  const w = await world("still-edit", ["kie"]);
  const job = await inputFor(w, "still-edit");
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, job, { clock: () => NOW });
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("held");
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "route_unavailable" });
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  expect(w.sent).toEqual([]);
 });

 test("a claim whose transaction reads cross the deadline writes and sends nothing", async () => {
  const w = await world("poc-study", ["fal"]);
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"));
  const actionPath = hostedActionPath(ACCOUNT, queued.actionId);
  const delayed: StateDatabase = {
   get: (path) => w.db.get(path), listActions: (key, id) => w.db.listActions(key, id),
   transaction: (body) => w.db.transaction((tx) => body({
    ...tx,
    async get<T>(path: string) {
     const value = await tx.get<T>(path);
     if (path === actionPath) w.setNow(NOW + 10);
     return value;
    },
   })),
  };
  expect((await advanceStudioMediaJob(delayed, ADDRESS, queued.actionId, { ...w.runtime, claimDeadlineMs: NOW + 10 })).kind).toBe("nothing");
  expect((await w.db.get<Action>(actionPath))?.status).toBe("pending");
  expect((await w.db.get<Action>(actionPath))?.epoch).toBe(0);
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
  expect(w.sent).toEqual([]);
 });

 for (const deadline of [undefined, NOW + 1000] as const) {
  for (const expected of [null, "00000000-0000-4000-8000-000000000001"] as const) {
   test(`a stale ${expected === null ? "never-held" : "prior"} media epoch cannot claim${deadline === undefined ? "" : " with a deadline"}`, async () => {
    const w = await world("poc-study", ["fal"]);
    const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"));
    const path = hostedActionPath(ACCOUNT, queued.actionId);
    const before = await w.db.get<Action>(path);
    const current = "00000000-0000-4000-8000-000000000002";
    const person = { kind: "person", accountId: ACCOUNT };
    await w.db.transaction(async (tx) => {
     tx.set(studioResumeHoldPath(ADDRESS), {
      format: "studio-resume-hold-v1", holdId: current, archivedAt: new Date(NOW).toISOString(), archivedBy: person,
      source: { kind: "legacy_archive_entry" }, state: "released", wake: "pending",
      release: { previewDigest: `sha256:${"0".repeat(64)}`, at: new Date(NOW).toISOString(), by: person },
     });
    });
    const runtime = { ...w.runtime, expectedWorkEpoch: expected, ...(deadline === undefined ? {} : { claimDeadlineMs: deadline }) };
    expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("nothing");
    expect(await w.db.get<Action>(path)).toEqual(before);
    expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
    expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
    expect(w.quoted).toEqual([]);
    expect(w.sent).toEqual([]);
    // The old action is retained by the release and has no reviewed renderer provenance.
    await expect(advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, { ...runtime, expectedWorkEpoch: current })).rejects.toThrow("renderer release provenance unavailable");
    expect(w.sent).toEqual([]);
    expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);

    // A distinct action created after Resume is ordinary current-epoch work.
    const control = await world("poc-study", ["fal"]);
    const controlInput = await inputFor(control, "poc-study");
    const at = new Date(NOW).toISOString();
    const previewDigest = `sha256:${"0".repeat(64)}`;
    await control.db.transaction(async (tx) => {
     tx.set(studioResumeHoldPath(ADDRESS), {
      format: "studio-resume-hold-v1", holdId: current, archivedAt: at, archivedBy: person,
      source: { kind: "legacy_archive_entry" }, state: "released", wake: "done",
      release: { previewDigest, at, by: person },
     });
     tx.set(studioResumeActPath(ADDRESS, current), {
      format: "studio-resume-act-v2", act: "resume", holdId: current, previewDigest, at, by: person,
      approvedHeadroomMicros: 0, instrumentGates: [], journal: [], afterWork: [], rendererWaits: [], agentWork: [],
     });
    });
    const currentJob = await enqueueStudioMediaJob(control.db, ADDRESS, controlInput, { clock: () => NOW });
    expect((await advanceStudioMediaJob(control.db, ADDRESS, currentJob.actionId, {
     ...control.runtime, expectedWorkEpoch: current, ...(deadline === undefined ? {} : { claimDeadlineMs: deadline }),
    })).kind).toBe("finished");
    expect(control.sent).toHaveLength(1);
   });
  }
 }

 test("a deadline crossed after claim does not interrupt result publication or accounting", async () => {
  const w = await world("poc-study", ["fal"]);
  const transport: StudioMediaTransport = {
   ...w.runtime.transport, async send(prepared, context) {
    w.setNow(NOW + 11);
    return w.runtime.transport.send(prepared, context);
   }
  };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"));
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, { ...w.runtime, transport, claimDeadlineMs: NOW + 10 })).kind).toBe("finished");
  const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
  expect(view.outcome?.outcome).toBe("result");
  expect((await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, view.operationId!)))?.state).toBe("result_ready");
  expect(w.sent).toHaveLength(1);
 });

 test("claim scope wraps admission, send, result publication and accounting, but not a refused claim", async () => {
  const w = await world("poc-study", ["fal"]);
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"));
  const production = await w.db.get<Production>(hostedProductionPath(ACCOUNT, ADDRESS.productionId));
  if (production === null) throw new Error("missing production");
  const blocker = await new ProductionRepository(w.db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0 }).claim(ADDRESS.productionId, queued.actionId, production.revision, "other", "other", 1000);
  if (blocker === null) throw new Error("missing blocker");
  let active = false;
  let scopes = 0;
  const transport: StudioMediaTransport = {
   ...w.runtime.transport,
   async prepare(request, context) { expect(active).toBe(true); return w.runtime.transport.prepare(request, context); },
   async send(prepared, context) { expect(active).toBe(true); return w.runtime.transport.send(prepared, context); },
  };
  const runtime: StudioMediaRuntime = {
   ...w.runtime, transport,
   async withClaimScope(lease, fn) {
    expect(lease.actionId).toBe(queued.actionId);
    scopes++;
    active = true;
    try { return await fn(); } finally { active = false; }
   },
   resultStore: (owner, guard) => {
    expect(active).toBe(true);
    return createOwnedArtifactStore({ accountId: owner.accountId, source: { productionId: owner.productionId, unitId: owner.unitId, operation: owner.operation }, state: w.db, store: w.store, guard });
   },
  };
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("nothing");
  expect(scopes).toBe(0);
  await new ProductionRepository(w.db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0 }).release(ADDRESS.productionId, production.revision, blocker);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("finished");
  expect(scopes).toBe(1);
  expect(active).toBe(false);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("nothing");
  expect(scopes).toBe(1);
 });

 test("claim scope remains active while a failing job releases its claim", async () => {
  const w = await world("poc-study", ["fal"]);
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"));
  const actionPath = hostedActionPath(ACCOUNT, queued.actionId);
  let active = false;
  let releases = 0;
  const wrapped: StateDatabase = {
   get: (path) => w.db.get(path), listActions: (key, id) => w.db.listActions(key, id),
   transaction: (body) => w.db.transaction((tx) => body({
    ...tx,
    set<T>(path: string, value: T) {
     if (path === actionPath && typeof value === "object" && value !== null && "status" in value && value.status === "pending") {
      expect(active).toBe(true);
      releases++;
     }
     tx.set(path, value);
    },
   })),
  };
  const transport: StudioMediaTransport = { ...w.runtime.transport, async prepare() { expect(active).toBe(true); throw new Error("prepare failed"); } };
  const runtime: StudioMediaRuntime = {
   ...w.runtime, transport, async withClaimScope(_lease, fn) {
    active = true;
    try { return await fn(); } finally { active = false; }
   }
  };
  await expect(advanceStudioMediaJob(wrapped, ADDRESS, queued.actionId, runtime)).rejects.toThrow("prepare failed");
  expect(releases).toBe(1);
  expect(active).toBe(false);
  expect((await w.db.get<Action>(actionPath))?.status).toBe("pending");
 });

 test("a prepared endpoint outside the selected route holds before a quote or reservation", async () => {
  const w = await world("poc-study", ["fal"]);
  const transport: StudioMediaTransport = {
   ...w.runtime.transport, async prepare(request, context) {
    const ready = await w.runtime.transport.prepare(request, context);
    return { ...ready, transport: { ...ready.transport, endpointId: "atlas.image" } };
   }
  };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"));
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, { ...w.runtime, transport })).kind).toBe("held");
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "route_unavailable" });
  expect(w.quoted).toEqual([]);
  expect(w.sent).toEqual([]);
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
 });

 test("input signing uses the candidate's exact route and an unavailable policy reserves and sends nothing", async () => {
  for (const available of [false, true]) {
   const w = await world("still-edit", ["fal"]);
   const input = await inputFor(w, "still-edit");
   const routes: { endpointId: string; operationClass: OperationClass; provider: string; model: string }[] = [];
   const transport: StudioMediaTransport = {
    ...w.runtime.transport, async prepare(request, context) {
     if (!("kind" in request) || request.kind !== "image_edit" || context === undefined) throw new Error("missing edit publisher");
     await context.publishInput(request.base);
     return w.runtime.transport.prepare(request, context);
    }
   };
   const runtime: StudioMediaRuntime = {
    ...w.runtime, transport,
    providerInput: (route) => {
     routes.push(route);
     return available ? { sign: async () => ({ url: "https://storage.googleapis.com/signed", expiresAtMs: NOW + 100_000 }), minValidityMs: 10, maxValidityMs: 100_000, allowedHosts: ["storage.googleapis.com"] } : null;
    },
   };
   const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input);
   expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe(available ? "finished" : "held");
   expect(routes).toEqual([{ endpointId: "fal.queue", operationClass: "still-edit", provider: "fal", model: "fal-ai/flux-pro/kontext" }]);
   if (available) {
    expect(w.sent).toHaveLength(1);
    expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(100);
   } else {
    expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "route_unavailable" });
    expect(w.quoted).toEqual([]);
    expect(w.sent).toEqual([]);
    expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
    expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
   }
  }
 });

 test("a reclaimed operation reuses the selected candidate's signature after other candidates prepared", async () => {
  const w = await world("still-edit", ["atlasCloud", "fal"], { prices: { atlasCloud: 10, fal: 100 } });
  let signatures = 0;
  const transport: StudioMediaTransport = {
   ...w.runtime.transport, async prepare(request, context) {
    if (!("kind" in request) || request.kind !== "image_edit" || context === undefined) throw new Error("missing edit publisher");
    const published = await context.publishInput(request.base);
    const prepared = await w.runtime.transport.prepare(request, context);
    return { ...prepared, transport: { ...prepared.transport, bodyDigest: operationInputDigest({ request: request as unknown as Json, signedInput: published.url }) } };
   }
  };
  const runtime: StudioMediaRuntime = {
   ...w.runtime, transport,
   providerInput: () => ({
    sign: async () => ({ url: `https://storage.googleapis.com/signed-${++signatures}`, expiresAtMs: NOW + 100_000 }),
    minValidityMs: 10, maxValidityMs: 100_000, allowedHosts: ["storage.googleapis.com"],
   }),
  };
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const stalled: StudioMediaRuntime = { ...runtime, credentials: { ...runtime.credentials, async forOperation() { entered.resolve(); await resume.promise; return "test-key"; } } };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "still-edit"));
  const first = advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, stalled);
  await entered.promise;
  expect(w.prepared.map((request) => request.provider)).toEqual(["atlasCloud", "fal"]);
  expect(signatures).toBe(2);
  w.setNow(NOW + 1001);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("finished");
  expect(w.sent.map((request) => request.provider)).toEqual(["atlasCloud"]);
  expect(signatures).toBe(2);
  resume.resolve();
  await expect(first).rejects.toThrow();
  expect(w.sent).toHaveLength(1);
 });

 test("a cheaper KIE edit outside its documented duration never prepares, publishes or quotes", async () => {
  const w = await world("shot-edit", ["kie", "atlasCloud"], { models: { kie: "wan/2-7-videoedit", atlasCloud: "alibaba/happyhorse-1.0/video-edit" }, prices: { kie: 1, atlasCloud: 200 } });
  w.setDuration(11);
  const input = await inputFor(w, "shot-edit");
  let signatures = 0;
  const base = w.runtime.transport;
  const transport: StudioMediaTransport = {
   ...base, async prepare(request, context) {
    if (!("kind" in request) || request.kind !== "video_edit" || context === undefined) throw new Error("missing edit publisher");
    await context.publishInput(request.base);
    return base.prepare(request, context);
   }
  };
  const runtime: StudioMediaRuntime = {
   ...w.runtime, transport, providerInput: () => ({
    sign: async () => { signatures++; return { url: "https://storage.googleapis.com/signed", expiresAtMs: NOW + 100_000 }; },
    minValidityMs: 10, maxValidityMs: 100_000, allowedHosts: ["storage.googleapis.com"],
   })
  };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("finished");
  expect(w.prepared.map((item) => item.provider)).toEqual(["atlasCloud"]);
  expect(w.quoted.map((item) => item.provider)).toEqual(["atlasCloud"]);
  expect(w.sent.map((item) => item.provider)).toEqual(["atlasCloud"]);
  expect(w.prepared[0]).toBe(w.quoted[0]);
  expect(signatures).toBe(1);
 });

 test("all ineligible edits and an incompatible or unpermitted pin hold before prepare", async () => {
  for (const mode of ["all", "pinned-shape", "pinned-unpermitted"] as const) {
   const w = await world("shot-edit", ["kie", "atlasCloud"], { models: { kie: "wan/2-7-videoedit", atlasCloud: "alibaba/happyhorse-1.0/video-edit" } });
   w.setDuration(11);
   const input = await inputFor(w, "shot-edit");
   if (input.draft.kind !== "video_edit") throw new Error("expected video edit");
   const draft = mode === "all" ? { ...input.draft, area: { x: 0, y: 0, width: 0.5, height: 0.5 } } : input.draft;
   const pin = mode === "all" ? null : { provider: "kie", model: mode === "pinned-shape" ? "wan/2-7-videoedit" : "missing/model" };
   const queued = await enqueueStudioMediaJob(w.db, ADDRESS, { ...input, draft, pin });
   expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("held");
   const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
   expect(view.outcome).toMatchObject({ outcome: "held", reason: "route_unavailable" });
   if (mode === "pinned-shape" && view.outcome?.outcome === "held") expect(view.outcome.detail).toContain("durationSeconds");
   expect(w.prepared).toEqual([]);
   expect(w.quoted).toEqual([]);
   expect(w.sent).toEqual([]);
   expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  }
 });

 test("a voice for another provider and the mesh delivery hold stop before prepare", async () => {
  for (const [operationClass, provider] of [["final-voice", "atlasCloud"], ["model-3d", "fal"]] as const) {
   const w = await world(operationClass, [provider]);
   const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, operationClass));
   expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("held");
   expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "route_unavailable" });
   expect(w.prepared).toEqual([]);
   expect(w.quoted).toEqual([]);
  }
 });

 test("a transport error after shape eligibility propagates instead of selecting a different offer", async () => {
  const w = await world("temp-score", ["kie", "atlasCloud"]);
  const transport: StudioMediaTransport = { ...w.runtime.transport, async prepare() { throw new Error("prepare failed"); } };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "temp-score"));
  await expect(advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, { ...w.runtime, transport })).rejects.toThrow("prepare failed");
  expect(w.quoted).toEqual([]);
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
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
 });

 test("unbound library logical steps and forged scopes refuse before reserving or sending", async () => {
  const w = await world("temp-score", ["kie"], { library: true });
  const input = await inputFor(w, "temp-score", LIBRARY);
  await expect(enqueueStudioMediaJob(w.db, LIBRARY, { ...input, scope: null })).rejects.toThrow(/not permitted/);
  await expect(enqueueStudioMediaJob(w.db, LIBRARY, { ...input, scope: { kind: "client", id: "client-1/series" } })).rejects.toThrow(/invalid media job/);
  await expect(enqueueStudioMediaJob(w.db, LIBRARY, { ...input, unit: { kind: "test", id: "one/other" } })).rejects.toThrow(/invalid media job/);
  expect(await w.db.listActions(hostedAccountKey(ACCOUNT), LIBRARY.productionId)).toEqual([]);
  expect(await readStudioOpenWork(w.db)).toEqual([]);
  await expect(enqueueStudioMediaJob(w.db, LIBRARY, input)).rejects.toThrow("verified asset generation request");
  expect(await readOperationLedger(w.db, ACCOUNT, LIBRARY.productionId)).toEqual([]);
  expect(await w.budget.getProductionBudget(LIBRARY.productionId)).toBeNull();
  expect(w.sent).toEqual([]);
 });

 test("a production picks the cheapest eligible offer and honors a pin", async () => {
  for (const pin of [null, { provider: "atlasCloud", model: "suno/chirp-v6" }]) {
   const w = await world("temp-score", ["atlasCloud", "kie"], { prices: { atlasCloud: 200, kie: 100 } });
   const input = { ...await inputFor(w, "temp-score"), pin };
   const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input);
   await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime);
   const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
   expect(view.outcome?.outcome).toBe("result");
   if (view.outcome?.outcome !== "result") throw new Error("production result missing");
   expect(view.outcome.provider).toBe(pin === null ? "kie" : "atlasCloud");
   expect(view.outcome.artifactId).toBe(input.result.artifactId);
   expect((await readStudioArtifact(w.db, { ...ADDRESS, artifactId: view.outcome.artifactId }))?.pointer.digest).toBe(view.outcome.digest);
   expect(await w.store.verify(view.outcome.digest as never)).toBe(true);
   expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(pin === null ? 100 : 200);
   expect((await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId))[0]?.stationId).toBe(input.stationId);
  }
 });

 describe("final-voice model admission", () => {
  const provider = "elevenLabs";
  const premium = "eleven_multilingual_v2";
  const cheaper = "eleven_v4";
  const speechWorld = (premiumPrice: number) => world("final-voice", [provider], {
   models: { [provider]: [premium, cheaper] },
   prices: { [`${provider}/${premium}`]: premiumPrice, [`${provider}/${cheaper}`]: 100 },
  });

  for (const pin of [{ provider, model: premium }, null]) {
   test(pin ? "prepares, quotes and sends only the pinned model" : "quotes both models and sends the cheaper one", async () => {
    const w = await speechWorld(200);
    const input = await inputFor(w, "final-voice");
    const queued = await enqueueStudioMediaJob(w.db, ADDRESS, { ...input, pin });
    expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("finished");
    const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
    const model = pin?.model ?? cheaper;
    expect(w.prepared.map((request) => request.model).sort()).toEqual(pin ? [premium] : [premium, cheaper]);
    expect(w.quoted).toEqual(w.prepared);
    expect(w.sent).toEqual([expect.objectContaining({ kind: "speech", provider, model })]);
    expect(view.outcome).toMatchObject({ outcome: "result", provider, model });
    expect(await w.db.get(hostedOperationPath(ACCOUNT, view.operationId!))).toMatchObject({
     stationId: "voice", provider, model, quoteRef: `${provider}/${model}`, maximumMicros: pin ? 200 : 100,
    });
   });
  }

  for (const [failure, model, price, settings] of [
   ["unavailable", "missing-model", 200, null],
   ["over cap", premium, 1001, null],
   ["unsupported clone_strength", premium, 200, { clone_strength: 0.5 }],
  ] as const) {
   test(`${failure}: holds the pin without substituting or spending`, async () => {
    const w = await speechWorld(price);
    const input = await inputFor(w, "final-voice");
    if (input.draft.kind !== "speech") throw new Error("expected speech");
    const queued = await enqueueStudioMediaJob(w.db, ADDRESS, { ...input, draft: { ...input.draft, settings }, pin: { provider, model } });
    expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("held");
    const { outcome } = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
    const overCap = failure === "over cap";
    expect(outcome).toMatchObject({ outcome: "held", reason: overCap ? "spend_refused" : "route_unavailable" });
    if (settings && outcome?.outcome === "held") expect(outcome.detail).toContain("clone_strength");
    expect(w.prepared.map((request) => request.model)).toEqual(overCap ? [premium] : []);
    expect(w.quoted).toEqual(w.prepared);
    expect(w.sent).toEqual([]);
    expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
    expect(await w.budget.getProductionBudget(ADDRESS.productionId)).toMatchObject({ reservedMicros: 0, spentMicros: 0 });
   });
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
  await expect(writeStudioArtifact(w.db, { lineage: { from: "no_recording_content" }, ...LIBRARY, artifactId: "brief", type: "brief", baseRevision: null, content: { schemaVersion: 1 }, author: { kind: "system", component: "test" }, origin: "transform", summary: "not allowed", inputs: [], inputDigest: studioDigest({}) })).rejects.toThrow(/documents cannot be written/);
  expect(await readStudioArtifact(w.db, { ...LIBRARY, artifactId: "brief" })).toBeNull();
 });

 test("an edit without the note technique is held before reservation", async () => {
  const w = await world("still-edit", ["fal"]);
  const input = { ...await inputFor(w, "still-edit"), technique: null };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input);
  await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime);
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toEqual({ outcome: "held", reason: "prohibition", detail: "an edit runs only as a step of changing a still or a shot by a note, or of staging a real product" });
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
 });

 test("the production's generated-imagery prohibition holds an image job", async () => {
  const w = await world("poc-study", ["fal"]);
  const content: Json = { schemaVersion: 1, timebase: { kind: "picture", aspect: "16:9", resolution: { width: 320, height: 180 }, fps: 24, envelope: { minFrames: 24, maxFrames: 240 } }, prohibitions: [{ kind: "generated_imagery", detail: "No generated images." }], rightsRequirements: [] };
  await writeStudioArtifact(w.db, { lineage: { from: "no_recording_content" }, ...ADDRESS, artifactId: "constraints", type: "constraints", baseRevision: null, content, author: { kind: "system", component: "test" }, origin: "transform", summary: "Production constraints", inputs: [], inputDigest: studioDigest({}) });
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"));
  await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime);
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "prohibition" });
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  expect(w.sent).toEqual([]);
 });

 for (const branch of ["ack", "receipt", "fetch", "put", "revision", "size", "success"] as const) {
  test(`a spooled media result is disposed after ${branch}`, async () => {
   const w = await world("poc-study", ["fal"]);
   const input = await inputFor(w, "poc-study");
   const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input);
   const dir = await mkdtemp(join(tmpdir(), "studio-media-spool-"));
   const path = join(dir, "result");
   const bytes = new TextEncoder().encode("private spooled result");
   await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
   let disposed = 0, puts = 0;
   const file = { path, bytes: bytes.length + (branch === "size" ? 1 : 0), async dispose() { disposed++; await rm(dir, { recursive: true, force: true }); } };
   const transport: StudioMediaTransport = {
    ...w.runtime.transport, async send(_prepared, context) {
     if (branch === "fetch") {
      if (!context) throw new Error("missing context");
      try { await context.downloadMedia("fal.flux", "https://files.test.invalid/result"); } catch { /* transport returns a result despite refusal */ }
     }
     return { providerJobId: branch === "receipt" || branch === "fetch" ? null : "job-1", result: { file, mediaType: "image/png" }, ...(branch === "receipt" ? { receipt: { httpStatus: 0, headers: {} } } : {}) };
    }
   };
   const raw: ArtifactStore = {
    async put(source, type) { puts++; if (branch === "put") throw new Error("put interrupted"); return w.store.put(typeof source === "string" ? new Uint8Array(await readFile(source)) : source, type); },
    get: (digest) => w.store.get(digest), verify: (digest) => w.store.verify(digest),
   };
   const revisionPath = studioArtifactRevisionPath(ACCOUNT, ADDRESS.productionId, input.result.artifactId, 1);
   const db: StateDatabase = {
    get: (key) => w.db.get(key), listActions: (key, id) => w.db.listActions(key, id),
    transaction: (body) => w.db.transaction((tx) => body({
     ...tx,
     create<T>(key: string, value: T) { if (branch === "revision" && key === revisionPath) throw new Error("revision interrupted"); tx.create(key, value); },
     set<T>(key: string, value: T) { if (branch === "ack" && typeof value === "object" && value !== null && "state" in value && value.state === "acknowledged") throw new Error("ack interrupted"); tx.set(key, value); },
    })),
   };
   const runtime: StudioMediaRuntime = { ...w.runtime, transport, artifacts: raw, downloadMedia: async () => { throw new StudioMediaFetchRefused("Result unavailable."); } };
   try {
    if (branch === "success" || branch === "fetch") await advanceStudioMediaJob(db, ADDRESS, queued.actionId, runtime);
    else await expect(advanceStudioMediaJob(db, ADDRESS, queued.actionId, runtime)).rejects.toThrow();
    expect(disposed).toBe(1);
    await expect(access(dir)).rejects.toThrow();
    const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
    const operation = await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, view.operationId!));
    expect(JSON.stringify(await w.db.get<Action>(hostedActionPath(ACCOUNT, queued.actionId)))).not.toContain(path);
    expect(JSON.stringify(operation)).not.toContain(path);
    expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(100);
    if (branch === "success") {
     expect(view.outcome?.outcome).toBe("result");
     expect(operation?.state).toBe("result_ready");
    } else if (branch === "fetch") {
     expect(view.outcome).toMatchObject({ outcome: "held", reason: "route_unavailable" });
     expect(operation?.state).toBe("unknown");
    } else {
     expect(view.state).toBe("queued");
     expect(operation?.state).toBe(branch === "ack" || branch === "receipt" ? "dispatching" : "acknowledged");
    }
    if (branch === "size") expect(puts).toBe(0);
   } finally { await rm(dir, { recursive: true, force: true }); }
  });
 }

 test("a 2 MiB spooled media result persists with a 1 MiB cache and leaves no cache entry", async () => {
  const w = await world("poc-study", ["fal"]);
  const root = await mkdtemp(join(tmpdir(), "studio-capped-spool-"));
  const spool = join(root, "spool");
  const path = join(spool, "result");
  const cache = join(root, "cache");
  const bytes = new Uint8Array(2 * 1024 * 1024).fill(0x5a);
  const driver = new MemoryGcsStorageDriver();
  const store = new GcsArtifactStore({ bucket: "test-bucket", storageDriver: driver, localCacheDir: cache, prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 1024 * 1024, requireScope: true } });
  try {
   await mkdir(spool);
   await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
   const transport: StudioMediaTransport = { ...w.runtime.transport, async send() { return { providerJobId: "job-1", result: { file: { path, bytes: bytes.length, async dispose() { await rm(spool, { recursive: true, force: true }); } }, mediaType: "image/png" } }; } };
   const runtime: StudioMediaRuntime = { ...w.runtime, artifacts: store, transport, withClaimScope: (_lease, fn) => withArtifactScope({ untilMs: 0 }, fn) };
   const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"));
   expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("finished");
   const outcome = (await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome;
   if (outcome?.outcome !== "result") throw new Error("missing result");
   const hex = outcome.digest.slice(7);
   const remote = await driver.download("test-bucket", `store-v2/sha256/${hex.slice(0, 2)}/${hex}`);
   expect(remote?.bytes.byteLength).toBe(bytes.byteLength);
   expect(`sha256:${createHash("sha256").update(remote!.bytes).digest("hex")}`).toBe(outcome.digest);
   await expect(access(spool)).rejects.toThrow();
   await expect(access(cache)).rejects.toThrow();
  } finally { await store.dispose(); await rm(root, { recursive: true, force: true }); }
 });

 test("a conflicting output created after enqueue is refused before spending", async () => {
  const w = await world("poc-study", ["fal"]);
  const input = await inputFor(w, "poc-study");
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input);
  const owned = createOwnedArtifactStore({ accountId: ACCOUNT, source: { productionId: ADDRESS.productionId, unitId: "other", operation: "fixture" }, state: w.db, store: w.store });
  const stored = await owned.put("other result", "image/png");
  await writeStudioArtifact(w.db, { lineage: { from: "no_recording_content" }, ...ADDRESS, artifactId: input.result.artifactId, type: "board-study", baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "test" }, origin: "transform", summary: "Other result", inputs: [], inputDigest: studioDigest({}) });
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
   const before = await w.db.listActions(hostedAccountKey(ACCOUNT), ADDRESS.productionId);
   await expect(enqueueStudioMediaJob(w.db, ADDRESS, edit)).rejects.toThrow(/prohibition/);
   expect(await w.db.listActions(hostedAccountKey(ACCOUNT), ADDRESS.productionId)).toEqual(before);
   expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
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
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
  w.setDuration(8);
  const second = await enqueueStudioMediaJob(w.db, ADDRESS, { ...input, attempt: 2 });
  await advanceStudioMediaJob(w.db, ADDRESS, second.actionId, w.runtime);
  const request = w.quoted[0];
  expect(request?.kind).toBe("lip_sync");
  if (request?.kind !== "lip_sync") throw new Error("missing lip sync quote");
  expect([request.video.durationSeconds, request.audio.durationSeconds]).toEqual([8, 8]);
 });

 test("nonpositive and nonfinite measurements cannot reserve or submit timed input", async () => {
  for (const duration of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
   const w = await world("lip-sync", ["kie"]);
   const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "lip-sync"));
   w.setDuration(duration);
   expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("held");
   expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "prohibition" });
   expect(w.quoted).toEqual([]);
   expect(w.sent).toEqual([]);
   expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
   expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
  }
 });

 test("an uncertain submission remains reserved and is never sent again", async () => {
  const w = await world("poc-study", ["fal"]);
  w.setSend("lost");
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"));
  await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime);
  const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
  expect(view.outcome).toMatchObject({ outcome: "held", reason: "submission_unknown" });
  expect((await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, view.operationId!)))?.state).toBe("unknown");
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(100);
  await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime);
  expect(w.sent).toHaveLength(1);
  expect(await clearStudioOpenWork(w.db, ADDRESS)).toBe(false);
 });

 test("a synchronous result download refusal stays reserved and is not resubmitted", async () => {
  const w = await world("poc-study", ["fal"]);
  let sends = 0;
  const bindings: StudioMediaFetchBinding[] = [];
  const transport: StudioMediaTransport = {
   ...w.runtime.transport, async send(_prepared, context) {
    sends++;
    if (context === undefined) throw new Error("missing send context");
    try { await context.downloadMedia("fal.flux", "https://files.test.invalid/still.png"); }
    catch { return { providerJobId: null, failed: "wrapped download refusal" }; }
    throw new Error("the download should have been refused");
   }
  };
  const runtime: StudioMediaRuntime = {
   ...w.runtime, transport, downloadMedia: async (_endpoint, _url, binding) => {
    bindings.push(binding);
    throw new StudioMediaFetchRefused("This result host is unavailable.");
   }
  };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"));
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("held");
  const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
  expect(view.outcome).toMatchObject({ outcome: "held", reason: "route_unavailable" });
  expect(bindings).toEqual([{ operationId: view.operationId!, operationClass: "poc-study", provider: "fal", model: "fal-ai/flux/dev", leaseExpiresAtMs: NOW + 1000 }]);
  const operation = await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, view.operationId!));
  expect(operation?.state).toBe("unknown");
  expect(operation?.resultDigest).toBeNull();
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(100);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("nothing");
  expect(sends).toBe(1);
 });

 test("a stale synchronous fetch refusal cannot replace the newer claim's unknown hold", async () => {
  const w = await world("poc-study", ["fal"]);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const transport: StudioMediaTransport = {
   ...w.runtime.transport, async send(_prepared, context) {
    if (context === undefined) throw new Error("missing send context");
    entered.resolve();
    await resume.promise;
    try { await context.downloadMedia("fal.flux", "https://files.test.invalid/still.png"); }
    catch { return { providerJobId: null, failed: "wrapped download refusal" }; }
    throw new Error("the download should have been refused");
   }
  };
  const runtime: StudioMediaRuntime = { ...w.runtime, transport, downloadMedia: async () => { throw new StudioMediaFetchRefused("This result host is unavailable."); } };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"));
  const stale = advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime);
  await entered.promise;
  w.setNow(NOW + 1001);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("held");
  resume.resolve();
  await expect(stale).rejects.toThrow();
  const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
  expect(view.outcome).toMatchObject({ outcome: "held", reason: "submission_unknown" });
  expect((await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, view.operationId!)))?.state).toBe("unknown");
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(100);
 });

 test("a late provider acknowledgement cannot move an unknown hold after the claim expires", async () => {
  const w = await world("poc-study", ["fal"]);
  const accepted = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  let sends = 0;
  const transport: StudioMediaTransport = {
   ...w.runtime.transport, async send() {
    sends++;
    accepted.resolve();
    await reply.promise;
    return { providerJobId: "late-job", pending: true };
   }
  };
  const runtime: StudioMediaRuntime = { ...w.runtime, transport };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"));
  const stale = advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime);
  await accepted.promise;
  w.setNow(NOW + 1001);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("held");
  const held = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
  expect(held.outcome).toMatchObject({ outcome: "held", reason: "submission_unknown" });
  reply.resolve();
  await expect(stale).rejects.toThrow();
  const operation = await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, held.operationId!));
  expect(operation?.state).toBe("unknown");
  expect(operation?.providerJobId).toBeNull();
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(100);
  expect(sends).toBe(1);
 });

 for (const customStore of [false, true]) {
  test(`a lost claim publishes no media grant or revision with ${customStore ? "the injected" : "the default"} result store`, async () => {
   const w = await world("poc-study", ["fal"]);
   const input = await inputFor(w, "poc-study");
   const entered = Promise.withResolvers<void>();
   const resume = Promise.withResolvers<void>();
   const resultBytes = new TextEncoder().encode("result:poc-study:fal-ai/flux/dev");
   const digest = `sha256:${createHash("sha256").update(resultBytes).digest("hex")}`;
   const raw: ArtifactStore = {
    async put(bytes, mediaType) {
     entered.resolve();
     await resume.promise;
     return w.store.put(bytes, mediaType);
    },
    get: (value) => w.store.get(value),
    verify: (value) => w.store.verify(value),
   };
   let selectedStore = false;
   const resultStore: NonNullable<StudioMediaRuntime["resultStore"]> = (owner, guard) => {
    selectedStore = true;
    return createOwnedArtifactStore({ accountId: owner.accountId, source: { productionId: owner.productionId, unitId: owner.unitId, operation: owner.operation }, state: w.db, store: raw, guard });
   };
   const runtime: StudioMediaRuntime = { ...w.runtime, artifacts: raw, ...(customStore ? { resultStore } : {}) };
   const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input);
   const stale = advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime);
   await entered.promise;
   w.setNow(NOW + 1001);
   expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("held");
   resume.resolve();
   await expect(stale).rejects.toThrow();
   const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
   const operation = await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, view.operationId!));
   expect(selectedStore).toBe(customStore);
   expect(await w.db.get(hostedArtifactPath(ACCOUNT, digest))).toBeNull();
   expect(await w.db.get(hostedArtifactProductionGrantPath(ACCOUNT, digest, ADDRESS.productionId))).toBeNull();
   expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: input.result.artifactId })).toBeNull();
   expect(operation?.state).toBe("unknown");
   expect(operation?.resultDigest).toBeNull();
   expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(100);
   expect(w.sent).toHaveLength(1);
  });
 }

 test("a lease expiring between artifact preflight and its revision transaction writes no revision or result", async () => {
  const w = await world("poc-study", ["fal"]);
  const input = await inputFor(w, "poc-study");
  let arm = false;
  let operationReads = 0;
  const db: StateDatabase = {
   get: (path) => w.db.get(path),
   listActions: (key, id) => w.db.listActions(key, id),
   transaction: (body) => w.db.transaction((tx) => body({
    ...tx,
    async get<T>(path: string) {
     const value = await tx.get<T>(path);
     if (arm && path.startsWith(`hostedAccounts/${hostedAccountKey(ACCOUNT)}/operations/`) && ++operationReads === 2) w.setNow(NOW + 1001);
     return value;
    },
   })),
  };
  const runtime: StudioMediaRuntime = {
   ...w.runtime,
   resultStore: (owner, guard) => {
    const owned = createOwnedArtifactStore({ accountId: owner.accountId, source: { productionId: owner.productionId, unitId: owner.unitId, operation: owner.operation }, state: db, store: w.store, guard });
    return {
     ...owned,
     async put(bytes, mediaType) { const result = await owned.put(bytes, mediaType); arm = true; return result; },
    };
   },
  };
  const queued = await enqueueStudioMediaJob(db, ADDRESS, input);
  await expect(advanceStudioMediaJob(db, ADDRESS, queued.actionId, runtime)).rejects.toThrow(/lease/);
  const ledger = await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId);
  const operation = await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, ledger[0]!.operationId));
  expect(operationReads).toBe(2);
  expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: input.result.artifactId })).toBeNull();
  expect(operation?.resultDigest).toBeNull();
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(100);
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
  const transport: StudioMediaTransport = {
   ...w.runtime.transport, async poll(context) {
    const url = `https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${context.providerJobId}`;
    await paidFetch("kie.music", url, { method: "GET" }, async () => { reads++; return new Response("{}"); });
    return { state: "result", bytes: new TextEncoder().encode("completed score"), mediaType: "audio/wav", evidence: null };
   }
  };
  const runtime: StudioMediaRuntime = { ...w.runtime, transport };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "temp-score"));
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("sent");
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("finished");
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome?.outcome).toBe("result");
  expect(reads).toBe(1);
  expect(w.sent).toHaveLength(1);
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toHaveLength(1);
 });

 test("a poll response arriving after lease expiry cannot record evidence", async () => {
  const w = await world("temp-score", ["kie"]);
  w.setSend("pending");
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const responseBytes = new TextEncoder().encode('{"result":"late"}');
  const responseDigest = `sha256:${createHash("sha256").update(responseBytes).digest("hex")}`;
  const transport: StudioMediaTransport = {
   ...w.runtime.transport, async poll(context) {
    await paidFetch("kie.music", `https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${context.providerJobId}`, { method: "GET" }, async () => new Response("{}"));
    entered.resolve();
    await resume.promise;
    return { state: "result", bytes: new TextEncoder().encode("late result"), mediaType: "audio/wav", evidence: { httpStatus: 200, responseBytes } };
   }
  };
  const runtime: StudioMediaRuntime = { ...w.runtime, transport };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "temp-score"));
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("sent");
  const stale = advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime);
  await entered.promise;
  w.setNow(NOW + 1001);
  resume.resolve();
  await expect(stale).rejects.toThrow(/lease/);
  const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
  expect((await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, view.operationId!)))?.state).toBe("acknowledged");
  expect(await w.store.get(responseDigest as never)).toBeNull();
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(100);
 });

 for (const wrongEndpoint of [false, true]) {
  test(`a ${wrongEndpoint ? "mismatched endpoint" : "broker refusal"} holds an acknowledged job even when its transport wraps the error`, async () => {
   const w = await world("temp-score", ["kie"]);
   w.setSend("pending");
   let reads = 0;
   const bindings: StudioMediaFetchBinding[] = [];
   const transport: StudioMediaTransport = {
    ...w.runtime.transport, async poll(context) {
     await paidFetch("kie.music", `https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${context.providerJobId}`, { method: "GET" }, async () => { reads++; return new Response("{}"); });
     try {
      await context.downloadMedia(wrongEndpoint ? "atlas.audio" : "kie.music", "https://files.test.invalid/result");
     } catch {
      return { state: "failed", reason: "transport wrapped the download error", evidence: null };
     }
     throw new Error("the download should have been refused");
    }
   };
   const runtime: StudioMediaRuntime = {
    ...w.runtime, transport,
    downloadMedia: async (_endpoint, _url, binding) => { bindings.push(binding); throw new StudioMediaFetchRefused("This result host is unavailable."); },
   };
   const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "temp-score"));
   expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("sent");
   expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("held");
   const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
   expect(view.outcome).toMatchObject({ outcome: "held", reason: "route_unavailable" });
   expect(await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, view.operationId!))).toMatchObject({ state: "acknowledged", resultDigest: null });
   expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(100);
   expect(w.sent).toHaveLength(1);
   if (wrongEndpoint) expect(bindings).toEqual([]);
   else expect(bindings).toEqual([{ operationId: view.operationId!, operationClass: "temp-score", provider: "kie", model: "suno/v6", leaseExpiresAtMs: NOW + 1000 }]);
   expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("nothing");
   expect(reads).toBe(1);
  });
 }

 test("a completed fal status persists its result phase across fresh runtimes and claims", async () => {
  const w = await world("still-edit", ["fal"], { models: { fal: "fal-ai/flux-pro/kontext" } });
  const id = "764cabcf-b745-4b3e-ae38-1200304cf45b";
  const root = `https://queue.fal.run/fal-ai/flux-pro/requests/${id}`;
  const reads: string[] = [];
  const phases: (Json | null)[] = [];
  let sends = 0;
  const makeTransport = (): StudioMediaTransport => ({
   ...w.runtime.transport,
   async send() { sends++; return { providerJobId: id, pending: true }; },
   async poll(context) {
    const phase = context.phase ?? null;
    phases.push(phase);
    const url = phase === null ? `${root}/status` : root;
    if (phase !== null && phase !== "fal-result") throw new Error("invalid phase");
    await paidFetch("fal.queue", url, { method: "GET" }, async () => { reads.push(url); return new Response("{}"); });
    return phase === null
     ? { state: "pending", nextPhase: "fal-result" }
     : { state: "result", bytes: new TextEncoder().encode("fal result"), mediaType: "image/png", evidence: null };
   },
  });
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "still-edit"));
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, { ...w.runtime, transport: makeTransport() })).kind).toBe("sent");
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, { ...w.runtime, transport: makeTransport() })).kind).toBe("polled");
  expect(reads).toEqual([`${root}/status`]);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, { ...w.runtime, transport: makeTransport() })).kind).toBe("finished");
  expect(phases).toEqual([null, "fal-result"]);
  expect(reads).toEqual([`${root}/status`, root]);
  expect(sends).toBe(1);
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome?.outcome).toBe("result");
 });

 test("the routed fal wire fake completes across status and result sweeps, or holds a lost submit", async () => {
  for (const lost of [false, true]) {
   const w = await world("still-edit", ["fal"]);
   const key = "fal-test-key";
   const fake = createFalWireFake({ apiKey: key, statusScript: ["COMPLETED"] });
   if (lost) fake.inject("queue.submit", { kind: "network_after_accept" });
   const fetcher = mountStudioWireFakes({ fal: fake });
   const makeTransport = () => createStudioTransport({ still: w.runtime.transport, video: w.runtime.transport, falQueue: createStudioFalQueueTransport({ fetch: fetcher }) });
   const runtime: StudioMediaRuntime = {
    ...w.runtime, transport: makeTransport(),
    credentials: { forOperation: async () => key, forRead: async () => key },
    providerInput: () => ({ sign: async () => ({ url: "https://storage.googleapis.com/signed", expiresAtMs: NOW + 100_000 }), minValidityMs: 10, maxValidityMs: 100_000, allowedHosts: ["storage.googleapis.com"] }),
    downloadMedia: async (_endpoint, url) => {
     const response = await fetcher(url);
     return { bytes: new Uint8Array(await response.arrayBuffer()), mediaType: response.headers.get("content-type") ?? "image/png" };
    },
   };
   const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "still-edit"));
   if (lost) {
    expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("held");
    expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "submission_unknown" });
    await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, { ...runtime, transport: makeTransport() });
    expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(100);
   } else {
    expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("sent");
    expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, { ...runtime, transport: makeTransport() })).kind).toBe("polled");
    expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, { ...runtime, transport: makeTransport() })).kind).toBe("finished");
    expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome?.outcome).toBe("result");
    expect(fake.requests.filter((item) => item.method === "GET" && item.url.includes("queue.fal.run")).map((item) => item.url.endsWith("/status"))).toEqual([true, false]);
   }
   expect(fake.jobs).toHaveLength(1);
   expect(fake.requests.filter((item) => item.method === "POST")).toHaveLength(1);
  }
 });

 test("a poll cannot make two paid GETs in one sweep", async () => {
  const w = await world("temp-score", ["kie"]);
  w.setSend("pending");
  let reads = 0;
  const transport: StudioMediaTransport = {
   ...w.runtime.transport, async poll(context) {
    const url = `https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${context.providerJobId}`;
    const fake = async () => { reads++; return new Response("{}"); };
    await paidFetch("kie.music", url, { method: "GET" }, fake);
    await paidFetch("kie.music", url, { method: "GET" }, fake);
    return { state: "result", bytes: new TextEncoder().encode("unreachable"), mediaType: "audio/wav", evidence: null };
   }
  };
  const runtime: StudioMediaRuntime = { ...w.runtime, transport };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "temp-score"));
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("sent");
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("polled");
  expect(reads).toBe(1);
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).state).toBe("queued");
  expect(w.sent).toHaveLength(1);
 });

 test("a stale polling claim cannot overwrite a newer persisted phase", async () => {
  const w = await world("temp-score", ["kie"]);
  w.setSend("pending");
  const started = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  const read = async (job: string) => paidFetch("kie.music", `https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${job}`, { method: "GET" }, async () => new Response("{}"));
  const slow: StudioMediaTransport = {
   ...w.runtime.transport, async poll(context) {
    await read(context.providerJobId);
    started.resolve();
    await unblock.promise;
    return { state: "pending", nextPhase: "stale-phase" };
   }
  };
  const fast: StudioMediaTransport = {
   ...w.runtime.transport, async poll(context) {
    await read(context.providerJobId);
    return { state: "pending", nextPhase: "fal-result" };
   }
  };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "temp-score"));
  await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, { ...w.runtime, transport: slow });
  const stale = advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, { ...w.runtime, transport: slow });
  await started.promise;
  w.setNow(NOW + 1001);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, { ...w.runtime, transport: fast })).kind).toBe("polled");
  unblock.resolve();
  await expect(stale).rejects.toThrow();
  const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
  const record = await w.db.get<{ phase: Json }>(`${hostedOperationPath(ACCOUNT, view.operationId!)}/studioMediaPoll/current`);
  expect(record?.phase).toBe("fal-result");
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
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(100);
 });

 test("an unsent reservation can be cancelled after its worker lease expires", async () => {
  const w = await world("poc-study", ["fal"]);
  const started = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  const runtime: StudioMediaRuntime = { ...w.runtime, credentials: { ...w.runtime.credentials, async forOperation() { started.resolve(); await unblock.promise; return "test-key"; } } };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"));
  const advance = advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime);
  await started.promise;
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(100);
  w.setNow(NOW + 1001);
  const cancelled = await cancelStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime);
  unblock.resolve();
  await expect(advance).rejects.toThrow();
  expect(cancelled.outcome).toMatchObject({ outcome: "not_submitted" });
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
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
  const quotes: StudioQuoteSource = {
   async quote(input) {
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
   }
  };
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
  const options = { clock: () => NOW, maxClockSkewMs: 0, minValidityMs: 10, maxValidityMs: 100_000, allowedHosts: ["storage.googleapis.com"] };
  const claim = { lease, expectedRevision: production.revision };
  const first = await publishStudioProviderInput(w.db, ADDRESS, claim, input.draft.base, sign, options);
  expect(await publishStudioProviderInput(w.db, ADDRESS, claim, input.draft.base, sign, options)).toEqual(first);
  await expect(publishStudioProviderInput(w.db, ADDRESS, claim, { ...input.draft.base, digest: `sha256:${"f".repeat(64)}` }, sign, options)).rejects.toThrow(/not named/);
  expect(signatures).toBe(1);
 });

 test("a recording-derived provider input is never signed, even before consent is withdrawn", async () => {
  const w = await world("still-edit", ["fal"]);
  const input = await inputFor(w, "still-edit");
  if (input.draft.kind !== "image_edit") throw new Error("wrong fixture");
  const owned = createOwnedArtifactStore({ accountId: ACCOUNT, source: { productionId: ADDRESS.productionId, unitId: "recording", operation: "fixture" }, state: w.db, store: w.store });
  const media = await owned.put(Buffer.from("private recording"), "audio/wav");
  const recording = { artifactId: "recording/guest/1", revision: 1, digest: media.digest };
  const base = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: input.draft.base.artifactId });
  if (!base) throw new Error("source still missing");
  // Deliberately bypass the store: this picture production cannot ingest recordings.
  await w.db.transaction(async (tx) => {
   tx.create(studioArtifactPointerPath(ACCOUNT, ADDRESS.productionId, recording.artifactId), { ...base.pointer, ...recording, type: "recording" });
   tx.create(studioArtifactRevisionPath(ACCOUNT, ADDRESS.productionId, recording.artifactId, 1), { ...base.revision, ...recording, type: "recording", inputs: [] });
  });
  await w.db.transaction(async (tx) => tx.set(studioArtifactRevisionPath(ACCOUNT, ADDRESS.productionId, base.revision.artifactId, base.revision.revision), {
   ...base.revision, inputs: [...(base.revision.inputs ?? []), { artifactId: recording.artifactId, revision: recording.revision, digest: recording.digest }],
  }));
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input);
  const production = await w.db.get<Production>(hostedProductionPath(ACCOUNT, ADDRESS.productionId));
  if (!production) throw new Error("production missing");
  const lease = await new ProductionRepository(w.db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0 }).claim(ADDRESS.productionId, queued.actionId, production.revision, "test", "claim", 1000);
  if (!lease) throw new Error("claim missing");
  let signatures = 0;
  const sign = async () => { signatures++; return { url: "https://storage.googleapis.com/signed", expiresAtMs: NOW + 100_000 }; };
  const options = { clock: () => NOW, maxClockSkewMs: 0, minValidityMs: 10, maxValidityMs: 100_000, allowedHosts: ["storage.googleapis.com"] };
  await expect(publishStudioProviderInput(w.db, ADDRESS, { lease, expectedRevision: production.revision }, input.draft.base, sign, options)).rejects.toThrow("recording-derived provider input is prohibited");
  expect(signatures).toBe(0);
  await new ProductionRepository(w.db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0 }).release(ADDRESS.productionId, production.revision, lease);
  await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime);
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "prohibition" });
  expect(w.prepared).toEqual([]);
  expect(w.sent).toEqual([]);
 });

 test("a 2 MiB input passes only owned metadata to a verifying signer without materializing the store", async () => {
  const w = await world("still-edit", ["fal"]);
  const job = await inputFor(w, "still-edit");
  if (job.draft.kind !== "image_edit") throw new Error("expected image edit");
  const bytes = new Uint8Array(2 * 1024 * 1024).fill(0x5a);
  const owned = createOwnedArtifactStore({ accountId: ACCOUNT, source: { productionId: ADDRESS.productionId, unitId: "large-input", operation: "fixture" }, state: w.db, store: w.store });
  const stored = await owned.put(bytes, "image/png");
  const previous = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: job.draft.base.artifactId });
  if (!previous?.revision.inputDigest) throw new Error("current still binding missing");
  const sources = previous.revision.inputs ?? [];
  await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: sources }, ...ADDRESS, artifactId: job.draft.base.artifactId, type: "shot-still", baseRevision: 1, content: null, digest: stored.digest, author: { kind: "system", component: "test" }, origin: "transform", summary: "Large input", inputs: sources, inputDigest: previous.revision.inputDigest }, { clock: () => NOW });
  const input = { ...job.draft.base, revision: 2, digest: stored.digest };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, { ...job, draft: { ...job.draft, base: input } });
  const production = await w.db.get<Production>(hostedProductionPath(ACCOUNT, ADDRESS.productionId));
  if (production === null) throw new Error("production missing");
  const lease = await new ProductionRepository(w.db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0 }).claim(ADDRESS.productionId, queued.actionId, production.revision, "worker", "large", 1000);
  if (lease === null) throw new Error("claim missing");
  const get = spyOn(w.store, "get");
  const verify = spyOn(w.store, "verify");
  const sign = async (metadata: { readonly digest: string; readonly bytes: number; readonly mediaType: string }) => {
   expect(metadata).toEqual({ digest: stored.digest, bytes: bytes.byteLength, mediaType: "image/png" });
   expect(`sha256:${createHash("sha256").update(bytes).digest("hex")}`).toBe(metadata.digest);
   return { url: "https://storage.googleapis.com/large", expiresAtMs: NOW + 100_000 };
  };
  try {
   await publishStudioProviderInput(w.db, ADDRESS, { lease, expectedRevision: production.revision }, input, sign, { clock: () => NOW, maxClockSkewMs: 0, minValidityMs: 10, maxValidityMs: 100_000, allowedHosts: ["storage.googleapis.com"] });
   expect(get).not.toHaveBeenCalled();
   expect(verify).not.toHaveBeenCalled();
  } finally { get.mockRestore(); verify.mockRestore(); }
 });

 test("a granted 2 MiB remote input signs with a 1 MiB cache and never calls get", async () => {
  const w = await world("still-edit", ["fal"]);
  const job = await inputFor(w, "still-edit");
  if (job.draft.kind !== "image_edit") throw new Error("expected image edit");
  const bytes = new Uint8Array(2 * 1024 * 1024).fill(0x33);
  const owned = createOwnedArtifactStore({ accountId: ACCOUNT, source: { productionId: ADDRESS.productionId, unitId: "remote-input", operation: "fixture" }, state: w.db, store: w.store });
  const stored = await owned.put(bytes, "image/png");
  const previous = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: job.draft.base.artifactId });
  if (!previous?.revision.inputDigest) throw new Error("current still binding missing");
  const sources = previous.revision.inputs ?? [];
  await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: sources }, ...ADDRESS, artifactId: job.draft.base.artifactId, type: "shot-still", baseRevision: 1, content: null, digest: stored.digest, author: { kind: "system", component: "test" }, origin: "transform", summary: "Remote input", inputs: sources, inputDigest: previous.revision.inputDigest }, { clock: () => NOW });
  const input = { ...job.draft.base, revision: 2, digest: stored.digest };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, { ...job, draft: { ...job.draft, base: input } });
  const production = await w.db.get<Production>(hostedProductionPath(ACCOUNT, ADDRESS.productionId));
  if (production === null) throw new Error("production missing");
  const lease = await new ProductionRepository(w.db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0 }).claim(ADDRESS.productionId, queued.actionId, production.revision, "worker", "remote", 1000);
  if (lease === null) throw new Error("claim missing");
  const root = await mkdtemp(join(tmpdir(), "studio-capped-input-"));
  const cache = join(root, "cache"), bucket = "test-bucket", hex = stored.digest.slice(7);
  const objectPath = `store-v2/sha256/${hex.slice(0, 2)}/${hex}`;
  const driver = new MemoryGcsStorageDriver();
  await driver.upload(bucket, objectPath, bytes, { contentType: "image/png", metadata: { digest: stored.digest, mediaType: "image/png", bytes: String(bytes.length) } });
  const capped = new GcsArtifactStore({ bucket, storageDriver: driver, localCacheDir: cache, prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 1024 * 1024, requireScope: true } });
  const get = spyOn(capped, "get");
  let signed = 0;
  const storage = {
   bucket(name: string) {
    return {
     file(key: string, options?: { generation?: string }) {
      return {
       async getMetadata() {
        const info = await driver.stat(name, key);
        if (!info || (options?.generation !== undefined && options.generation !== String(info.generation))) throw new Error("object missing");
        return [{ generation: String(info.generation), size: String(info.size), contentType: info.contentType, metadata: info.metadata }];
       },
       async *createReadStream() {
        const info = await driver.stat(name, key);
        if (!info || options?.generation !== String(info.generation)) throw new Error("generation mismatch");
        for (let start = 0; start < info.size; start += 256 * 1024) {
         const chunk = await driver.downloadRange(name, key, { start, end: Math.min(start + 256 * 1024, info.size) - 1 }, info.generation);
         if (!chunk) throw new Error("object missing");
         yield Buffer.from(chunk);
        }
       },
       async getSignedUrl() { signed++; return ["https://storage.googleapis.com/remote"]; },
      };
     }
    };
   }
  } as unknown as Storage;
  try {
   const sign: StudioArtifactSigner = (artifact) => signHostedProviderArtifact({ artifact, bucket, storage, clock: () => NOW, ttlMs: 100_000, assertLeaseActive: () => { } });
   await publishStudioProviderInput(w.db, ADDRESS, { lease, expectedRevision: production.revision }, input, sign, { clock: () => NOW, maxClockSkewMs: 0, minValidityMs: 10, maxValidityMs: 100_000, allowedHosts: ["storage.googleapis.com"] });
   expect(signed).toBe(1);
   expect(get).not.toHaveBeenCalled();
   await expect(access(cache)).rejects.toThrow();
  } finally { get.mockRestore(); await capped.dispose(); await rm(root, { recursive: true, force: true }); }
 });

 test("media preparation publishes only the claimed action's input and expires with its lease", async () => {
  const w = await world("still-edit", ["fal"]);
  const job = await inputFor(w, "still-edit");
  if (job.draft.kind !== "image_edit") throw new Error("expected image edit");
  const input = job.draft.base;
  let publishLater: ((ref: StudioInputRef) => Promise<{ readonly url: string }>) | null = null;
  let signed = 0;
  const base = w.runtime.transport;
  const transport: StudioMediaTransport = {
   ...base, async prepare(request, context) {
    if (!("kind" in request) || request.kind !== "image_edit" || context === undefined) throw new Error("missing media publisher context");
    publishLater = context.publishInput;
    await expect(context.publishInput({ ...input, digest: `sha256:${"f".repeat(64)}` })).rejects.toThrow(/not named/);
    expect((await context.publishInput(request.base)).url).toBe("https://storage.googleapis.com/signed");
    return base.prepare(request);
   }
  };
  const runtime: StudioMediaRuntime = {
   ...w.runtime, transport, providerInput: () => ({
    sign: async () => { signed++; return { url: "https://storage.googleapis.com/signed", expiresAtMs: NOW + 100_000 }; },
    minValidityMs: 10, maxValidityMs: 100_000, allowedHosts: ["storage.googleapis.com"],
   })
  };
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, job);
  await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime);
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome?.outcome).toBe("result");
  if (publishLater === null) throw new Error("publisher was not supplied");
  await expect((publishLater as (ref: StudioInputRef) => Promise<{ readonly url: string }>)(input)).rejects.toThrow(/lease/);
  expect(signed).toBe(1);
 });

 for (const change of ["revision", "grant", "ownership", "lease"] as const) {
  test(`a changed input ${change} during signing prevents publication`, async () => {
   const { w, input, claim, options, headPath } = await publisherWorld();
   const entered = Promise.withResolvers<void>();
   const resume = Promise.withResolvers<void>();
   const sign = async () => { entered.resolve(); await resume.promise; return { url: "https://storage.googleapis.com/signed", expiresAtMs: NOW + 100_000 }; };
   const publishing = publishStudioProviderInput(w.db, ADDRESS, claim, input, sign, options);
   await entered.promise;
   if (change === "revision") await replacePublisherInput(w, input);
   else if (change === "grant") await w.db.transaction(async (tx) => tx.delete(hostedArtifactProductionGrantPath(ACCOUNT, input.digest, ADDRESS.productionId)));
   else if (change === "ownership") await w.db.transaction(async (tx) => tx.delete(hostedArtifactPath(ACCOUNT, input.digest)));
   else w.setNow(NOW + 1001);
   resume.resolve();
   await expect(publishing).rejects.toThrow();
   expect(await w.db.get(headPath)).toBeNull();
  });
 }

 for (const change of ["revision", "grant", "ownership", "lease"] as const) {
  test(`cached input rechecks ${change} in the binding transaction`, async () => {
   const { w, input, claim, options } = await publisherWorld();
   let signed = 0;
   const sign = async () => { signed++; return { url: "https://storage.googleapis.com/signed", expiresAtMs: NOW + 100_000 }; };
   await publishStudioProviderInput(w.db, ADDRESS, claim, input, sign, options);
   const entered = Promise.withResolvers<void>();
   const resume = Promise.withResolvers<void>();
   let delay = true;
   const interleaved: StateDatabase = {
    get: (path) => w.db.get(path),
    listActions: (key, id) => w.db.listActions(key, id),
    async transaction(body) {
     if (delay) { delay = false; entered.resolve(); await resume.promise; }
     return w.db.transaction(body);
    },
   };
   const cached = publishStudioProviderInput(interleaved, ADDRESS, claim, input, sign, options);
   await entered.promise;
   if (change === "revision") await replacePublisherInput(w, input);
   else if (change === "grant") await w.db.transaction(async (tx) => tx.delete(hostedArtifactProductionGrantPath(ACCOUNT, input.digest, ADDRESS.productionId)));
   else if (change === "ownership") await w.db.transaction(async (tx) => tx.delete(hostedArtifactPath(ACCOUNT, input.digest)));
   else w.setNow(NOW + 1001);
   resume.resolve();
   await expect(cached).rejects.toThrow();
   expect(signed).toBe(1);
  });
 }

 test("input signatures cannot exceed the required maximum and an overlong cached URL is not reused", async () => {
  const { w, input, claim, options, headPath } = await publisherWorld();
  const tooLong = async () => ({ url: "https://storage.googleapis.com/too-long", expiresAtMs: NOW + 100_001 });
  await expect(publishStudioProviderInput(w.db, ADDRESS, claim, input, tooLong, options)).rejects.toThrow(/maximum validity/);
  expect(await w.db.get(headPath)).toBeNull();
  let calls = 0;
  const sign = async () => {
   calls++;
   return { url: `https://storage.googleapis.com/signed-${calls}`, expiresAtMs: NOW + (calls === 1 ? 100_000 : 20_000) };
  };
  const first = await publishStudioProviderInput(w.db, ADDRESS, claim, input, sign, options);
  const second = await publishStudioProviderInput(w.db, ADDRESS, claim, input, sign, { ...options, maxValidityMs: 50_000 });
  expect(first.url).not.toBe(second.url);
  expect(second.expiresAtMs).toBe(NOW + 20_000);
  expect(calls).toBe(2);
 });

 test("each exact candidate retains its own cached signature while legacy bindings remain readable", async () => {
  const { w, input, claim, options } = await publisherWorld();
  let calls = 0;
  const sign = async () => ({ url: `https://storage.googleapis.com/route-${++calls}`, expiresAtMs: NOW + 100_000 });
  const a = { endpointId: "fal.queue", operationClass: "still-edit", provider: "fal", model: "model-a" };
  const variants = [
   a,
   { ...a, model: "model-b" },
   { ...a, provider: "atlasCloud" },
   { ...a, endpointId: "atlas.image" },
   { ...a, operationClass: "model-3d" },
  ];
  const legacy = await publishStudioProviderInput(w.db, ADDRESS, claim, input, sign, options);
  const bound = [];
  for (const route of variants) bound.push(await publishStudioProviderInput(w.db, ADDRESS, claim, input, sign, { ...options, routeDigest: studioDigest(route) }));
  const resumed = await publishStudioProviderInput(w.db, ADDRESS, claim, input, sign, { ...options, routeDigest: studioDigest(a) });
  expect(resumed).toEqual(bound[0]!);
  expect(new Set(bound.map((binding) => binding.url)).size).toBe(variants.length);
  expect(await publishStudioProviderInput(w.db, ADDRESS, claim, input, sign, options)).toEqual(legacy);
  expect(calls).toBe(variants.length + 1);
 });

 test("a resumed admission can revalidate an older unscoped signature without changing its URL", async () => {
  const { w, input, claim, options } = await publisherWorld();
  let calls = 0;
  const sign = async () => ({ url: `https://storage.googleapis.com/old-${++calls}`, expiresAtMs: NOW + 100_000 });
  const legacy = await publishStudioProviderInput(w.db, ADDRESS, claim, input, sign, options);
  const routeDigest = studioDigest({ endpointId: "fal.queue", operationClass: "still-edit", provider: "fal", model: "fal-ai/flux-pro/kontext" });
  const resumed = await publishStudioProviderInput(w.db, ADDRESS, claim, input, sign, { ...options, routeDigest, reuseLegacyBinding: true });
  expect(resumed.url).toBe(legacy.url);
  expect(resumed.routeDigest).toBe(routeDigest);
  expect(calls).toBe(1);
  await w.db.transaction(async (tx) => tx.delete(hostedArtifactProductionGrantPath(ACCOUNT, input.digest, ADDRESS.productionId)));
  await expect(publishStudioProviderInput(w.db, ADDRESS, claim, input, sign, { ...options, routeDigest, reuseLegacyBinding: true })).rejects.toThrow();
  expect(calls).toBe(1);
 });

 test("a 24-hour input policy refuses a short URL and a shorter policy cannot reuse the long binding", async () => {
  const { w, input, claim, options, headPath } = await publisherWorld();
  const day = 24 * 60 * 60 * 1000;
  const longPolicy = { ...options, minValidityMs: day + 5 * 60_000, maxValidityMs: day + 16 * 60_000 };
  const shortSignature = async () => ({ url: "https://storage.googleapis.com/short", expiresAtMs: NOW + 15 * 60_000 });
  await expect(publishStudioProviderInput(w.db, ADDRESS, claim, input, shortSignature, longPolicy)).rejects.toThrow(/expired or not authorized/);
  expect(await w.db.get(headPath)).toBeNull();
  const longSignature = async () => ({ url: "https://storage.googleapis.com/long", expiresAtMs: NOW + day + 15 * 60_000 });
  const long = await publishStudioProviderInput(w.db, ADDRESS, claim, input, longSignature, longPolicy);
  const shortPolicy = { ...options, minValidityMs: 120_000, maxValidityMs: 901_000 };
  const short = await publishStudioProviderInput(w.db, ADDRESS, claim, input, shortSignature, shortPolicy);
  expect(long.expiresAtMs - NOW).toBeGreaterThanOrEqual(day);
  expect(short.url).not.toBe(long.url);
  expect(short.expiresAtMs - NOW).toBe(15 * 60_000);
 });

 test("the animatic's temporary score and scratch narration are recorded under the graph's input digest: the first result is current and the sources queue nothing again", async () => {
  for (const [operationClass, provider, artifactId] of [["temp-score", "kie", "temp-score"], ["scratch-narration", "atlasCloud", "scratch-narration/l1"]] as const) {
   const w = await world(operationClass, [provider]);
   await placeStudioProduction(w.db, ADDRESS, { kind: "person", accountId: ACCOUNT }, { client: { projectId: "own" }, part: null }, null, { clock: () => NOW });
   for (const doc of f3Documents()) await writeStudioArtifact(w.db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content: doc.content, author: { kind: "person", accountId: ACCOUNT }, origin: "human_edit", summary: "Animatic source fixture" }, { clock: () => NOW });
   const graph = studioArtifactInputDigest(await loadStudioBindingState(w.db, ADDRESS), artifactId);
   if (!graph.ok) throw new Error(`the graph has no input digest for ${artifactId}: ${graph.reasons.join("; ")}`);
   const base = await inputFor(w, operationClass);
   const input: StudioMediaJobInput = { ...base, unit: { kind: operationClass === "temp-score" ? "score" : "narration", id: "source-1" }, result: { artifactId, type: operationClass, summary: `${operationClass} for the animatic`, inputs: [] } };
   const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input, { clock: () => NOW });
   const action = await w.db.get<{ readonly payload?: { readonly artifactInputDigest?: string; readonly inputDigest?: string } }>(hostedActionPath(ACCOUNT, queued.actionId));
   // The payload carries the graph's digest beside the request's own, and they differ: the artifact is recorded under the graph's.
   expect(action?.payload?.artifactInputDigest).toBe(graph.digest);
   expect(action?.payload?.inputDigest).not.toBe(graph.digest);
   // Speech runs through a direct-audio spool this harness does not model, so the narration is checked at enqueue; the score runs to its result.
   if (operationClass !== "temp-score") continue;
   await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime);
   const recorded = await readStudioArtifact(w.db, { ...ADDRESS, artifactId });
   expect(recorded?.revision.inputDigest).toBe(graph.digest);
   expect(studioArtifactCurrency(await loadStudioBindingState(w.db, ADDRESS), artifactId).current).toBe(true);
   // The same step asked for again is the same action: nothing is queued a second time.
   const again = await enqueueStudioMediaJob(w.db, ADDRESS, input, { clock: () => NOW });
   expect(again.actionId).toBe(queued.actionId);
   expect(await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).toMatchObject({ outcome: { outcome: "result", artifactId } });
  }
 });

 test("a paid animatic source is queued under the standing greenlight and runs; the requirement is no part of its identity", async () => {
  const w = await greenlitSources();
  const input = await scoreSource(w);
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input, { clock: () => NOW });
  expect(queued.payload.requiresGreenlight).toBe(true);
  const { requiresGreenlight: _requirement, ...plain } = input;
  // The action id is made from the step alone, so the input digest is what a requirement in the identity would move.
  expect(await studioMediaJobIdentity(w.db, ADDRESS, plain)).toEqual({ actionId: queued.actionId, logicalStepId: queued.payload.logicalStepId, inputDigest: queued.payload.inputDigest });
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("finished");
  expect(w.sent).toHaveLength(1);
 });

 test("a paid animatic source is refused at enqueue unless the greenlight stands, and a requirement on any other job is refused", async () => {
  const w = await greenlitSources();
  await decideBoard(w.db, w.board, { value: "reject", reason: "Not yet." });
  await expect(enqueueStudioMediaJob(w.db, ADDRESS, await scoreSource(w), { clock: () => NOW })).rejects.toThrow("the greenlight no longer stands");
  expect(await w.db.listActions(hostedAccountKey(ACCOUNT), ADDRESS.productionId)).toEqual([]);
  const other = await world("poc-study", ["fal"]);
  await expect(enqueueStudioMediaJob(other.db, ADDRESS, { ...await inputFor(other, "poc-study"), requiresGreenlight: true }, { clock: () => NOW })).rejects.toThrow("greenlight requirement does not match");
  expect(await other.db.listActions(hostedAccountKey(ACCOUNT), ADDRESS.productionId)).toEqual([]);
 });

 test("a paid animatic source queued under the greenlight is held at admission, not reserved or sent, once the board is sent back", async () => {
  const w = await greenlitSources();
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await scoreSource(w), { clock: () => NOW });
  await decideBoard(w.db, w.board, { value: "reject", reason: "Not yet." });
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("held");
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "prohibition", detail: STUDIO_GREENLIGHT_HELD_DETAIL });
  expect(w.prepared).toEqual([]);
  expect(w.sent).toEqual([]);
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
 });

 test("a board replaced after the source was queued holds it at admission: the approval covers the board it was given", async () => {
  const w = await greenlitSources();
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await scoreSource(w), { clock: () => NOW });
  const owned = createOwnedArtifactStore({ accountId: ACCOUNT, source: { productionId: ADDRESS.productionId, unitId: "board-fixture", operation: "replacement" }, state: w.db, store: w.store });
  const stored = await owned.put("a board the approval never covered", "image/png");
  await writeStudioArtifact(w.db, { lineage: { from: "no_recording_content" }, ...ADDRESS, artifactId: "board", type: "board", baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "test" }, origin: "transform", summary: "Another board", inputs: [], inputDigest: studioDigest({ board: true }) }, { clock: () => NOW });
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("held");
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "prohibition", detail: STUDIO_GREENLIGHT_HELD_DETAIL });
  expect(w.sent).toEqual([]);
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
 });

 test("no paid animatic source is sent after the board is sent back, whichever read of the review the rejection lands before", async () => {
  const headPath = studioReviewHeadPath(ACCOUNT, ADDRESS.productionId);
  let fired = 0;
  let held = 0;
  for (let nth = 1; nth <= 16; nth++) {
   const w = await greenlitSources();
   const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await scoreSource(w), { clock: () => NOW });
   let sentBefore = -1;
   const hooked = hookedDatabase(w.db, (path) => path === headPath, nth, async () => { sentBefore = w.sent.length; await decideBoard(w.db, w.board, { value: "reject", reason: "Not yet." }); });
   // A reservation the fence refuses throws; either way, once the board has been sent back nothing more is sent.
   try { await advanceStudioMediaJob(hooked.db, ADDRESS, queued.actionId, w.runtime); }
   catch (error) { if (!(error instanceof StateConflict)) throw error; }
   if (!hooked.fired()) break;
   fired++;
   expect(w.sent.length).toBe(sentBefore);
   // The admission's own two reads of the review are the fence's and the greenlight's: a rejection that lands before it has finished asking is held there, and nothing was ever reserved. The checks at dispatch would catch a later one, but not at the cost of a reservation.
   if (nth <= 2) expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
   if ((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome?.outcome === "held") held++;
  }
  expect(fired).toBeGreaterThanOrEqual(2);
  expect(held).toBeGreaterThan(0);
 }, 900_000);

 test("a board sent back after the admission checked the greenlight and before it reserves reserves and sends nothing: the reservation's fence refuses it", async () => {
  const w = await greenlitSources();
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await scoreSource(w), { clock: () => NOW });
  let sentBack = false;
  const transport: StudioMediaTransport = {
   ...w.runtime.transport,
   async prepare(...args) {
    // The admission has read the fence and found the greenlight standing; the board is sent back before it reserves.
    if (!sentBack) { sentBack = true; await decideBoard(w.db, w.board, { value: "reject", reason: "Not yet." }); }
    return w.runtime.transport.prepare(...args);
   },
  };
  await expect(advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, { ...w.runtime, transport })).rejects.toThrow("moved after the admission");
  expect(sentBack).toBe(true);
  expect(w.sent).toEqual([]);
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
  // Advanced again, the admission sees the rejection itself and holds the source.
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("held");
  expect(w.sent).toEqual([]);
 });

 test("a source held because the greenlight was gone is queued again, as the next attempt of its step, when the board is approved again with its inputs unchanged, and runs", async () => {
  const w = await greenlitSources();
  const input = await scoreSource(w);
  const first = await enqueueStudioMediaJob(w.db, ADDRESS, input, { clock: () => NOW });
  await decideBoard(w.db, w.board, { value: "reject", reason: "Not yet." });
  expect((await advanceStudioMediaJob(w.db, ADDRESS, first.actionId, w.runtime)).kind).toBe("held");
  // Sent back, it cannot be queued again.
  await expect(enqueueStudioMediaJob(w.db, ADDRESS, input, { clock: () => NOW })).rejects.toThrow("the greenlight no longer stands");
  // Approved again with every input unchanged, the same ask queues it again: the next attempt of the step, a new action.
  await decideBoard(w.db, w.board, { value: "approve" });
  const second = await enqueueStudioMediaJob(w.db, ADDRESS, input, { clock: () => NOW });
  expect(second.actionId).not.toBe(first.actionId);
  expect(second.payload).toMatchObject({ attempt: input.attempt + 1, requiresGreenlight: true });
  expect((await enqueueStudioMediaJob(w.db, ADDRESS, input, { clock: () => NOW })).actionId).toBe(second.actionId);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, second.actionId, w.runtime)).kind).toBe("finished");
  expect(w.sent).toHaveLength(1);
  // The hold stays what it was, and once the source has run, asking again names the action that ran.
  expect((await readStudioMediaJob(w.db, ADDRESS, first.actionId)).outcome).toMatchObject({ outcome: "held", detail: STUDIO_GREENLIGHT_HELD_DETAIL });
  expect((await enqueueStudioMediaJob(w.db, ADDRESS, input, { clock: () => NOW })).actionId).toBe(second.actionId);
 });

 test("only a hold about the greenlight is queued again: a source held for another reason is the step's action", async () => {
  const w = await greenlitSources([]);
  const input = await scoreSource(w);
  const first = await enqueueStudioMediaJob(w.db, ADDRESS, input, { clock: () => NOW });
  expect((await advanceStudioMediaJob(w.db, ADDRESS, first.actionId, w.runtime)).kind).toBe("held");
  expect((await readStudioMediaJob(w.db, ADDRESS, first.actionId)).outcome).toMatchObject({ outcome: "held", reason: "route_unavailable" });
  expect((await enqueueStudioMediaJob(w.db, ADDRESS, input, { clock: () => NOW })).actionId).toBe(first.actionId);
 });

 test("a board sent back after the reservation and before the dispatch permit is issued holds the source, releases the reservation and sends nothing", async () => {
  const w = await greenlitSources();
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await scoreSource(w), { clock: () => NOW });
  // The credential is read after the reservation and before the permit is issued.
  const runtime: StudioMediaRuntime = { ...w.runtime, credentials: { ...w.runtime.credentials, forOperation: async (operation) => { await decideBoard(w.db, w.board, { value: "reject", reason: "Not yet." }); return w.runtime.credentials.forOperation(operation); } } };
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime)).kind).toBe("held");
  const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
  expect(view.outcome).toMatchObject({ outcome: "held", reason: "prohibition", detail: STUDIO_GREENLIGHT_HELD_DETAIL });
  expect((await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, view.operationId!)))?.state).toBe("not_submitted");
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
  expect(w.sent).toEqual([]);
 });

 test("a dispatch permit issued and not consumed is consumed by the recovery while the greenlight stands: the source is sent once", async () => {
  const w = await greenlitSources();
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await scoreSource(w), { clock: () => NOW });
  await leftWithAnUnconsumedPermit(w, queued.actionId, queued.payload.logicalStepId);
  w.setNow(NOW + 120_000);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("finished");
  expect(w.sent).toHaveLength(1);
 });

 test("a board sent back after a dispatch permit was issued and before it was consumed, as after a crash, is not followed by the send: the recovery releases the permit and holds the source, which is queued again when the board is approved again", async () => {
  const w = await greenlitSources();
  const input = await scoreSource(w);
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input, { clock: () => NOW });
  await leftWithAnUnconsumedPermit(w, queued.actionId, queued.payload.logicalStepId);
  await decideBoard(w.db, w.board, { value: "reject", reason: "Not yet." });
  w.setNow(NOW + 120_000);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("held");
  expect(w.sent).toEqual([]);
  const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
  expect(view.outcome).toMatchObject({ outcome: "held", reason: "prohibition", detail: STUDIO_GREENLIGHT_HELD_DETAIL });
  expect((await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, view.operationId!)))?.state).toBe("not_submitted");
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
  // Approved again, the source is the next attempt of its step, and runs.
  await decideBoard(w.db, w.board, { value: "approve" });
  const again = await enqueueStudioMediaJob(w.db, ADDRESS, input, { clock: () => NOW });
  expect(again.payload.attempt).toBe(input.attempt + 1);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, again.actionId, w.runtime)).kind).toBe("finished");
  expect(w.sent).toHaveLength(1);
 });

 test("a board sent back after the greenlight check and before the transaction that consumes the permit is refused by that transaction: nothing is sent", async () => {
  const w = await greenlitSources();
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await scoreSource(w), { clock: () => NOW });
  await leftWithAnUnconsumedPermit(w, queued.actionId, queued.payload.logicalStepId);
  w.setNow(NOW + 120_000);
  const headPath = studioReviewHeadPath(ACCOUNT, ADDRESS.productionId);
  let heads = 0;
  let armed = false;
  let fired = false;
  const recovering = {
   // The first read of the review head is the fence's and the second is the greenlight check's.
   get: async (path: string) => { if (path === headPath && ++heads === 2) armed = true; return w.db.get(path); },
   listActions: (...args: Parameters<StateDatabase["listActions"]>) => w.db.listActions(...args),
   // The board is sent back right after the check, before the transaction that consumes the permit.
   transaction: async (body: Parameters<StateDatabase["transaction"]>[0]) => {
    if (armed && !fired) { fired = true; await decideBoard(w.db, w.board, { value: "reject", reason: "Not yet." }); }
    return w.db.transaction(body);
   },
  } as unknown as StateDatabase;
  expect((await advanceStudioMediaJob(recovering, ADDRESS, queued.actionId, w.runtime)).kind).toBe("held");
  expect(fired).toBe(true);
  expect(w.sent).toEqual([]);
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "prohibition", detail: STUDIO_GREENLIGHT_HELD_DETAIL });
 });

 test("a greenlight hold at dispatch survives a worker that dies after it releases the permit and before it ends the action: the recovery ends the action as the same hold, which is queued again", async () => {
  const w = await greenlitSources();
  const input = await scoreSource(w);
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input, { clock: () => NOW });
  const step = queued.payload.logicalStepId;
  await leftWithAnUnconsumedPermit(w, queued.actionId, step);
  await decideBoard(w.db, w.board, { value: "reject", reason: "Not yet." });
  w.setNow(NOW + 120_000);
  // The recovery finds the greenlight gone and releases the permit; its worker dies before it ends the action.
  let released = false;
  const dying = {
   get: (path: string) => w.db.get(path),
   listActions: (...args: Parameters<StateDatabase["listActions"]>) => w.db.listActions(...args),
   transaction: async (body: Parameters<StateDatabase["transaction"]>[0]) => {
    if (released) throw new Error("the worker died after it released the permit");
    const result = await w.db.transaction(body);
    if ((await operationOfStep(w, step))?.state === "not_submitted") released = true;
    return result;
   },
  } as unknown as StateDatabase;
  await expect(advanceStudioMediaJob(dying, ADDRESS, queued.actionId, w.runtime)).rejects.toThrow("the worker died");
  expect(await operationOfStep(w, step)).toMatchObject({ state: "not_submitted", notSubmittedReason: "greenlight_gone" });
  // Another worker recovers the action: it ends as the hold, not as a plain non-submission, and the source can be queued again.
  w.setNow(NOW + 240_000);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("held");
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "prohibition", detail: STUDIO_GREENLIGHT_HELD_DETAIL });
  await decideBoard(w.db, w.board, { value: "approve" });
  const again = await enqueueStudioMediaJob(w.db, ADDRESS, input, { clock: () => NOW });
  expect(again.payload.attempt).toBe(input.attempt + 1);
  expect(w.sent).toEqual([]);
 });

 test("a board sent back after the permit is consumed and before the request is made is refused at the wire: no request is made, the permit and the reservation are released, and the source is queued again when the board is approved again", async () => {
  const w = await greenlitSources();
  const input = await scoreSource(w);
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input, { clock: () => NOW });
  const wired = wiredTransport(w, { beforeWire: () => decideBoard(w.db, w.board, { value: "reject", reason: "Not yet." }) });
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, { ...w.runtime, transport: wired.transport })).kind).toBe("held");
  expect(wired.wire).toEqual([]);
  expect(w.sent).toEqual([]);
  const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
  expect(view.outcome).toMatchObject({ outcome: "held", reason: "prohibition", detail: STUDIO_GREENLIGHT_HELD_DETAIL });
  expect(await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, view.operationId!))).toMatchObject({ state: "not_submitted", notSubmittedReason: "greenlight_gone", costEvidenceDigest: "hosted:refused-before-wire", actualMicros: 0, accounting: { basis: "proven_not_submitted" } });
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
  // Approved again, the source is the next attempt of its step, and its request goes out once.
  await decideBoard(w.db, w.board, { value: "approve" });
  const again = await enqueueStudioMediaJob(w.db, ADDRESS, input, { clock: () => NOW });
  expect(again.payload.attempt).toBe(input.attempt + 1);
  const second = wiredTransport(w);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, again.actionId, { ...w.runtime, transport: second.transport })).kind).toBe("finished");
  expect(second.wire).toHaveLength(1);
 });

 test("a board sent back after the guard's last read is a request already in flight: it is made, and the source finishes as any other", async () => {
  const w = await greenlitSources();
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await scoreSource(w), { clock: () => NOW });
  // The rejection commits inside the request, after the guard has read: the irreducible window.
  const wired = wiredTransport(w, { atWire: () => decideBoard(w.db, w.board, { value: "reject", reason: "Not yet." }) });
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, { ...w.runtime, transport: wired.transport })).kind).toBe("finished");
  expect(wired.wire).toHaveLength(1);
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "result" });
 });

 test("no request reaches the wire after the board is sent back, whichever read of the review the rejection lands before, up to the guard's last", async () => {
  const headPath = studioReviewHeadPath(ACCOUNT, ADDRESS.productionId);
  let fired = 0;
  for (let nth = 1; nth <= 60; nth++) {
   const w = await greenlitSources();
   const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await scoreSource(w), { clock: () => NOW });
   const events: string[] = [];
   const wired = wiredTransport(w, { atWire: async () => { events.push("fetch"); } });
   const hooked = hookedDatabase(w.db, (path) => path === headPath, nth, async () => { events.push("reject"); await decideBoard(w.db, w.board, { value: "reject", reason: "Not yet." }); });
   try { await advanceStudioMediaJob(hooked.db, ADDRESS, queued.actionId, { ...w.runtime, transport: wired.transport }); }
   catch (error) { if (!(error instanceof StateConflict)) throw error; }
   if (!hooked.fired()) break;
   fired++;
   // A request after the rejection would be the first paid call under a greenlight that was gone.
   expect(events.join(" ")).not.toMatch(/reject.*fetch/);
  }
  expect(fired).toBeGreaterThanOrEqual(9);
 }, 900_000);

 test("no request reaches the wire when the board is sent back during any read the guard makes after its greenlight check, the final artifact reads included", async () => {
  const headPath = studioReviewHeadPath(ACCOUNT, ADDRESS.productionId);
  let fired = 0;
  for (let nth = 1; nth <= 400; nth++) {
   const w = await greenlitSources();
   const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await scoreSource(w), { clock: () => NOW });
   const events: string[] = [];
   let guarding = false;
   let heads = 0;
   let afterCheck = false;
   let seen = 0;
   let injected = false;
   const db = {
    get: async (path: string) => {
     // Once the adapter is about to reach the guard, the first read of the review head is the guard's first fence and the second is the greenlight's own review read.
     if (guarding && path === headPath) { if (++heads === 2) afterCheck = true; }
     // Every other read from there on, the greenlight's remaining reads and the second fence's artifact reads, is a place for the board to be sent back.
     else if (afterCheck && !injected && ++seen === nth) { injected = true; events.push("reject"); await decideBoard(w.db, w.board, { value: "reject", reason: "Not yet." }); }
     return w.db.get(path);
    },
    listActions: (...args: Parameters<StateDatabase["listActions"]>) => w.db.listActions(...args),
    transaction: (body: Parameters<StateDatabase["transaction"]>[0]) => w.db.transaction(body),
   } as unknown as StateDatabase;
   const wired = wiredTransport(w, { beforeWire: async () => { guarding = true; }, atWire: async () => { events.push("fetch"); } });
   try { await advanceStudioMediaJob(db, ADDRESS, queued.actionId, { ...w.runtime, transport: wired.transport }); }
   catch (error) { if (!(error instanceof StateConflict)) throw error; }
   // A place after the request was made is past the guard's reads: the sweep is done.
   if (!injected || events[0] === "fetch") break;
   fired++;
   expect(events).toEqual(["reject"]);
   expect(wired.wire).toEqual([]);
  }
  // Every artifact index the second fence reads was a place, so the review head's read after them is what refused the request.
  expect(fired).toBeGreaterThan(artifactTypeSchema.options.length);
 }, 900_000);

 test("a greenlight refusal at the wire survives a worker that dies after it releases the permit and before it ends the action: the recovery ends the action as the same hold", async () => {
  const w = await greenlitSources();
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await scoreSource(w), { clock: () => NOW });
  const step = queued.payload.logicalStepId;
  let released = false;
  const dying = {
   get: (path: string) => w.db.get(path),
   listActions: (...args: Parameters<StateDatabase["listActions"]>) => w.db.listActions(...args),
   transaction: async (body: Parameters<StateDatabase["transaction"]>[0]) => {
    if (released) throw new Error("the worker died after it released the permit");
    const result = await w.db.transaction(body);
    if ((await operationOfStep(w, step))?.state === "not_submitted") released = true;
    return result;
   },
  } as unknown as StateDatabase;
  const wired = wiredTransport(w, { beforeWire: () => decideBoard(w.db, w.board, { value: "reject", reason: "Not yet." }) });
  await expect(advanceStudioMediaJob(dying, ADDRESS, queued.actionId, { ...w.runtime, transport: wired.transport })).rejects.toThrow("the worker died");
  expect(await operationOfStep(w, step)).toMatchObject({ state: "not_submitted", notSubmittedReason: "greenlight_gone", costEvidenceDigest: "hosted:refused-before-wire" });
  w.setNow(NOW + 240_000);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime)).kind).toBe("held");
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toMatchObject({ outcome: "held", reason: "prohibition", detail: STUDIO_GREENLIGHT_HELD_DETAIL });
  expect(wired.wire).toEqual([]);
 });

 /** A rejection (or any other act) that commits after the permit's greenlight check read and before the transaction that issues the permit. */
 async function racingPermitIssuance(w: Harness, act: () => Promise<void>, runtime: StudioMediaRuntime): Promise<{ readonly db: StateDatabase; readonly runtime: StudioMediaRuntime; readonly fired: () => boolean }> {
  const headPath = studioReviewHeadPath(ACCOUNT, ADDRESS.productionId);
  let inDispatch = false;
  let heads = 0;
  let armed = false;
  let fired = false;
  const db = {
   // After the credential is read, the first read of the review head is the check's fence and the second is the greenlight's.
   get: async (path: string) => { if (inDispatch && path === headPath && ++heads === 2) armed = true; return w.db.get(path); },
   listActions: (...args: Parameters<StateDatabase["listActions"]>) => w.db.listActions(...args),
   transaction: async (body: Parameters<StateDatabase["transaction"]>[0]) => {
    if (armed && !fired) { fired = true; await act(); }
    return w.db.transaction(body);
   },
  } as unknown as StateDatabase;
  const racing: StudioMediaRuntime = { ...runtime, credentials: { ...runtime.credentials, forOperation: async (operation) => { inDispatch = true; return runtime.credentials.forOperation(operation); } } };
  return { db, runtime: racing, fired: () => fired };
 }

 test("a board sent back after the permit's greenlight check and before the transaction that issues the permit is the greenlight's hold, not a conflict that ends the action: it is queued again when the board is approved again", async () => {
  const w = await greenlitSources();
  const input = await scoreSource(w);
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, input, { clock: () => NOW });
  const race = await racingPermitIssuance(w, () => decideBoard(w.db, w.board, { value: "reject", reason: "Not yet." }), w.runtime);
  expect((await advanceStudioMediaJob(race.db, ADDRESS, queued.actionId, race.runtime)).kind).toBe("held");
  expect(race.fired()).toBe(true);
  const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
  expect(view.outcome).toMatchObject({ outcome: "held", reason: "prohibition", detail: STUDIO_GREENLIGHT_HELD_DETAIL });
  expect(await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, view.operationId!))).toMatchObject({ state: "not_submitted", notSubmittedReason: "greenlight_gone" });
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
  expect(w.sent).toEqual([]);
  await decideBoard(w.db, w.board, { value: "approve" });
  const again = await enqueueStudioMediaJob(w.db, ADDRESS, input, { clock: () => NOW });
  expect(again.payload.attempt).toBe(input.attempt + 1);
  expect((await advanceStudioMediaJob(w.db, ADDRESS, again.actionId, w.runtime)).kind).toBe("finished");
  expect(w.sent).toHaveLength(1);
 });

 test("a generic permit conflict with greenlight standing preserves the unsent reservation", async () => {
  const w = await greenlitSources();
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await scoreSource(w), { clock: () => NOW });
  const race = await racingPermitIssuance(w, async () => { await inputMedia(w, "image"); }, w.runtime);
  await expect(advanceStudioMediaJob(race.db, ADDRESS, queued.actionId, race.runtime)).rejects.toThrow("studio artifacts or reviews moved after the admission");
  expect(race.fired()).toBe(true);
  const view = await readStudioMediaJob(w.db, ADDRESS, queued.actionId);
  const operation = await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, view.operationId!));
  expect(operation).toMatchObject({ state: "reserved", dispatchNonce: null });
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBeGreaterThan(0);
  expect(w.sent).toEqual([]);
 });
});

describe("rights a production's recorded use relies on, at the media worker", () => {
 const own = { kind: "project", projectId: "own" } as const;
 const production = { kind: "production", productionId: ADDRESS.productionId } as const;
 const account = { kind: "person", accountId: ACCOUNT } as const;
 const SENTENCE = "The likeness grant for Host was withdrawn on 16 November. Productions that relied on it are held until each use is recorded under a new grant.";
 const entry = (useId: string, extra: Partial<RightsRecord>): RightsRecord => ({
  schemaVersion: 1, useId, kind: "likeness", subject: "Host", scope: "project", scopeId: "own", evidenceDigest: `sha256:${"a".repeat(64)}`,
  terms: { commercialUse: "allowed" }, recordedBy: account, recordedAt: new Date(NOW - 86_400_000).toISOString(), status: "active", withdrawnAt: null, withdrawnBy: null, cites: null, ...extra,
 });
 /** A poc-study world whose production relies on a grant of its client through one recorded use of the host's likeness. */
 async function relied() {
  const w = await world("poc-study", ["fal"]);
  await placeStudioProduction(w.db, ADDRESS, account, { client: { projectId: "own" }, part: null }, null, { clock: () => NOW });
  await recordStudioRights(w.db, ACCOUNT, own, entry("grant_a", {}));
  await recordStudioRights(w.db, ACCOUNT, production, entry("use_a", { scope: "shot", scopeId: "SH02", cites: "grant_a", recordedAt: new Date(NOW - 3_600_000).toISOString() }));
  const queued = await enqueueStudioMediaJob(w.db, ADDRESS, await inputFor(w, "poc-study"), { clock: () => NOW });
  return { w, queued };
 }
 /** The writes the owner's withdrawal makes: the grant as it was goes to history, and the record becomes withdrawn. */
 async function withdraw(w: Harness): Promise<void> {
  const grant = await readStudioRightsRecord(w.db, ACCOUNT, own, "grant_a");
  if (grant === null) throw new Error("the grant is missing");
  await w.db.transaction(async (tx) => {
   tx.create(studioRightsHistoryPath(ACCOUNT, own, "grant_a", 1), grant);
   tx.set(studioRightsPath(ACCOUNT, own, "grant_a"), { ...grant, status: "withdrawn", withdrawnAt: new Date(NOW).toISOString(), withdrawnBy: account });
  });
 }
 const held = { outcome: "held", reason: "rights_withdrawn", detail: SENTENCE } as const;

 test("a grant withdrawn before admission holds the job with the sentence and reserves nothing", async () => {
  const { w, queued } = await relied();
  await withdraw(w);
  await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, w.runtime);
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toEqual(held);
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  expect(w.sent).toEqual([]);
 });

 test("a grant withdrawn after admission and before the reservation holds the job with the sentence instead of failing the worker", async () => {
  const { w, queued } = await relied();
  let landed = false;
  const runtime: StudioMediaRuntime = { ...w.runtime, quotes: { quote: async (input) => { if (!landed) { landed = true; await withdraw(w); } return w.runtime.quotes.quote(input); } } };
  await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime);
  expect(landed).toBe(true);
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toEqual(held);
  expect(await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId)).toEqual([]);
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
  expect(w.sent).toEqual([]);
 });

 test("a grant withdrawn after the reservation releases only the unsent reservation and holds the job with the sentence, not a bare not-submitted", async () => {
  const { w, queued } = await relied();
  const runtime: StudioMediaRuntime = { ...w.runtime, credentials: { ...w.runtime.credentials, forOperation: async () => { await withdraw(w); return "test-key"; } } };
  await advanceStudioMediaJob(w.db, ADDRESS, queued.actionId, runtime);
  expect((await readStudioMediaJob(w.db, ADDRESS, queued.actionId)).outcome).toEqual(held);
  const rows = await readOperationLedger(w.db, ACCOUNT, ADDRESS.productionId);
  expect(rows).toHaveLength(1);
  expect(await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, rows[0]!.operationId))).toMatchObject({ state: "not_submitted", dispatchNonce: null, actualMicros: 0 });
  expect((await w.budget.getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
  expect(w.sent).toEqual([]);
 });
});
