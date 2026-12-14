import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { Page } from "playwright";
import type { ArtifactDigest } from "../../../../packages/core/src/domain.ts";
import type { ArtifactStore } from "../../../../packages/core/src/ports.ts";
import { prepareStudioConsentFence } from "../../../../packages/pipeline/src/hosted/studio/audio/consent-fence.ts";
import { withArtifactScope } from "../../../../packages/core/src/gcs-store.ts";
import { defaultClassRoutingRecords } from "../../../../packages/core/src/default-class-routing.ts";
import { OPERATION_CLASSES } from "../../../../packages/core/src/operation-classes.ts";
import type { AffiliateLink } from "../../../../packages/core/src/affiliate-links.ts";
import { PROVIDER_CATEGORIES } from "../../../../packages/core/src/provider-records.ts";
import { loadStudioPack } from "../../../../packages/pipeline/src/hosted/studio/pack/load.ts";
import { selectProvider, type SelectionInput, type SelectionQuote } from "../../../../packages/core/src/provider-selection.ts";
import { studioRouteFor } from "../../../../packages/core/src/provider-endpoints.ts";
import type { ModelRef } from "../../../../packages/core/src/provider-vocabulary.ts";
import { quoteFromRate } from "../../../../packages/cli/src/studio/quote-source.ts";
import { hasArtifactProductionGrant, hostedArtifactPath } from "../../../../packages/pipeline/src/hosted/artifact-grants.ts";
import { BudgetRepository, legacyAccountBudgetPath } from "../../../../packages/pipeline/src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../../../packages/pipeline/src/hosted/memory-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath } from "../../../../packages/pipeline/src/hosted/operation-state.ts";
import { readOperationLedger } from "../../../../packages/pipeline/src/hosted/operation-ledger.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../../../packages/pipeline/src/hosted/provider-catalog.ts";
import { hostedActionPath, hostedProductionPath, ProductionRepository, type Action, type Json, type Production, type StateDatabase } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { admitStudioRequest, capIn, type StudioAdmissionFacts, type StudioSelectionPlan } from "../../../../packages/pipeline/src/hosted/studio/admission.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { newStudioCallBudget, readStudioCallBudget, studioCallBudgetId } from "../../../../packages/pipeline/src/hosted/studio/call-budget.ts";
import type { StudioActivityView } from "../../../../packages/pipeline/src/hosted/studio/activity.ts";
import { studioDigest, type StudioGenerationRequest, type StudioInputRef, type StudioMediaRequest, type StudioMediaRequestDraft, type StudioPricing } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { outstandingStudioActions, type StudioAddress } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { ensureStudioLibrary, studioLibraryAddress } from "../../../../packages/pipeline/src/hosted/studio/library.ts";
import type { StudioLimitsView } from "../../../../packages/pipeline/src/hosted/studio/limits-view.ts";
import { enqueueStudioMediaJob, readStudioMediaJob, type StudioMediaJobInput } from "../../../../packages/pipeline/src/hosted/studio/media-jobs.ts";
import { callStudioModel } from "../../../../packages/pipeline/src/hosted/studio/model-call.ts";
import type { StudioModelPageView, StudioProviderPageView, StudioProvidersView } from "../../../../packages/pipeline/src/hosted/studio/provider-pages.ts";
import { readStudioLedger } from "../../../../packages/pipeline/src/hosted/studio/provider-views.ts";
import { studioRequestShape } from "../../../../packages/pipeline/src/hosted/studio/request-shape.ts";
import { commissionStudioProduction } from "../../../../packages/pipeline/src/hosted/studio/production.ts";
import { studioStarterPolicy } from "../../../../packages/pipeline/src/hosted/studio/starter.ts";
import { parseStudioIndex, STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../../../packages/pipeline/src/hosted/studio/production-index.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../../../packages/pipeline/src/hosted/studio/title.ts";
import type { StudioSpendPage } from "../../../../packages/pipeline/src/hosted/studio/spend.ts";
import type { StudioStageView } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { readStudioOpenWork } from "../../../../packages/pipeline/src/hosted/studio/work-index.ts";
import { createAtlasWireFake, type AtlasWireFake } from "../../../../packages/providers/test/wire-fakes/atlas.ts";
import { createElevenLabsWireFake, ELEVENLABS_FAKE_API_KEY, type ElevenLabsWireFake } from "../../../../packages/providers/test/wire-fakes/elevenlabs.ts";
import { createFalWireFake, type FalWireFake } from "../../../../packages/providers/test/wire-fakes/fal.ts";
import { createGeminiWireFake, GEMINI_FAKE_API_KEY, type GeminiWireFake } from "../../../../packages/providers/test/wire-fakes/gemini.ts";
import { createKieWireFake, type KieWireFake } from "../../../../packages/providers/test/wire-fakes/kie.ts";
import type { RecordedRequest } from "../../../../packages/providers/test/wire-fakes/kit.ts";
import { createOxenPackWireFake, OXEN_FAKE_KEY, type OxenWireFake } from "../../../../packages/providers/test/wire-fakes/oxen.ts";
import { syntheticPng } from "../../../../packages/providers/test/wire-fakes/png.ts";
import { STUDIO_FAKE_HOSTS } from "../../../../packages/providers/test/wire-fakes/studio-hosts.ts";
import { studioRuntimeOf } from "../../server/app.ts";
import type { StudioProviderIo, StudioServerDeps, VendorFetchMount } from "../../server/deps.ts";
import { studioModelPortOf } from "../../server/model-port.ts";
import { settleStudioProviderWork, studioFetchPolicy, studioWorkRuntime } from "../../server/runtime.ts";
import { studioVault } from "../../server/vault.ts";
import fetchPolicies from "../../server/media-fetch-policies.json";
import type { LaneStack } from "../lanes.ts";
import { addVirtualPasskey } from "../review-helpers.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../../../packages/pipeline/src/hosted/studio/commission.ts";
import { loadStudioBindingState, readStudioProductionView } from "../../../../packages/pipeline/src/hosted/studio/controller.ts";
import { graphStateOf } from "../../../../packages/pipeline/src/hosted/studio/evaluation.ts";
import { studioArtifactInputDigest } from "../../../../packages/pipeline/src/hosted/studio/graph.ts";
import { F3_CUE_IDS, F3_SHOT_IDS, f3Documents, seedF3 } from "../../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { clock as fixtureClock, FLOW_TAKE_FRAMES, judgeStillGate, lockIntent, MemoryArtifacts, person, reviewStills, runtimeOf } from "../../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";

export const name = "l-prov";
const exec = promisify(execFile);
export const FAL_KEY = "fal-lane-fixture-key";
const KIE_KEY = "kie-lane-fixture-key";
const ATLAS_KEY = "atlas-lane-fixture-key";
const REFERRAL = "https://example.invalid/kie-affiliate";
const BILL_MICROS = 35_000;
const LIP_SYNC_MODEL = "volcengine/video-to-video-lip-sync";
/** Every operation class the provider lane commissions a routing record for. Each one has a catalog model and a driven route. */
const PROVIDER_PROOF_CLASSES = ["poc-study", "shot-still", "still-edit", "shot-edit", "lip-sync", "model-3d", "scratch-narration", "final-voice", "temp-score", "score", "model-review"] as const;
/** The fetch-policy families (media-fetch-policies.json). An output URL is fetched only from its family's hosts. */
const PROVIDER_FETCH_FAMILIES: Readonly<Record<string, { readonly hosts: readonly string[] }>> = fetchPolicies.policies;

function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

export interface ProviderLaneFakes {
  readonly wireFakes: readonly VendorFetchMount[];
  readonly fal: FalWireFake;
  readonly atlasCloud: AtlasWireFake;
  readonly kie: KieWireFake;
  readonly oxen: OxenWireFake;
  readonly elevenLabs: ElevenLabsWireFake;
  readonly gemini: GeminiWireFake;
  readonly video: Uint8Array;
  /** A 2 second mp3 that ffmpeg generates locally. The lip-sync shape needs its audio longer than one second. */
  readonly lipSyncAudio: Uint8Array;
  readonly pricing: StudioPricing;
  readonly affiliates: Readonly<Record<string, AffiliateLink | null>>;
  io(deps: StudioServerDeps): StudioProviderIo;
  /** Opt in to decodable synthetic speech and music for a sound-only proof, then restore the recorded fakes. */
  setSyntheticAudio(enabled: boolean): Promise<void>;
  setAddress(value: StudioAddress): void;
  billingReads(): number;
}

/** The same in-process wires as the provider tests, plus their documented billing-event fixture. */
export async function createProviderLaneFakes(): Promise<ProviderLaneFakes> {
  const audio = new Uint8Array(Buffer.from((await exec("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", "0.2", "-f", "mp3", "pipe:1"], { encoding: "buffer", maxBuffer: 1024 * 1024 })).stdout));
  const lipSyncAudio = new Uint8Array(Buffer.from((await exec("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", "2", "-f", "mp3", "pipe:1"], { encoding: "buffer", maxBuffer: 1024 * 1024 })).stdout));
  const video = new Uint8Array(Buffer.from((await exec("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=320x180:r=24", "-t", "5", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"], { encoding: "buffer", maxBuffer: 2 * 1024 * 1024 })).stdout));
  // A queue result records no size, and the fake then asks for one pixel. A still edit keeps its input's size: the lane's pictures are 320 by 180.
  const fal = createFalWireFake({ apiKey: FAL_KEY, statusScript: ["COMPLETED"], imageBytes: (_path, width, height) => width === 1 && height === 1 ? syntheticPng(320, 180) : syntheticPng(width, height) });
  const atlasCloud = createAtlasWireFake();
  let syntheticAtlas: AtlasWireFake | null = null;
  let syntheticKie: KieWireFake | null = null;
  let syntheticAudio: Uint8Array<ArrayBuffer> | null = null;
  let audioMode = false;
  // The KIE result is the lane's own five-second mp4: the fake's default bytes are not decodable video, and the store measures them.
  const kie = createKieWireFake({ apiKey: KIE_KEY, outputBytes: video });
  const oxen = createOxenPackWireFake({ apiKey: OXEN_FAKE_KEY });
  const elevenLabs = createElevenLabsWireFake();
  const gemini = createGeminiWireFake({ answer: () => ({ status: "proposed", operations: [], expectedEffects: [], confidence: "high" }) });
  let billingReads = 0;
  const wireFakes: VendorFetchMount[] = [
    ...STUDIO_FAKE_HOSTS.fal.map((host) => ({ host, fetch: fal.fetch })),
    ...STUDIO_FAKE_HOSTS.atlasCloud.map((host) => ({
      host, fetch: async (input: string | URL | Request, init?: RequestInit) => {
        const response = await (audioMode ? syntheticAtlas! : atlasCloud).fetch(input, init);
        if (!audioMode || !response.ok || (init?.method ?? "GET") !== "GET" || !response.headers.get("content-type")?.startsWith("audio/")) return response;
        return new Response(syntheticAudio!, { status: response.status, headers: { "content-type": "audio/mpeg", "content-length": String(syntheticAudio!.byteLength) } });
      },
    })),
    ...STUDIO_FAKE_HOSTS.kie.map((host) => ({ host, fetch: (input: string | URL | Request, init?: RequestInit) => (audioMode ? syntheticKie! : kie).fetch(input, init) })),
    ...STUDIO_FAKE_HOSTS.oxen.map((host) => ({ host, fetch: oxen.fetch })),
    ...STUDIO_FAKE_HOSTS.gemini.map((host) => ({ host, fetch: gemini.fetch })),
    ...STUDIO_FAKE_HOSTS.elevenLabs.map((host) => ({
      host, fetch: async (input: string | URL | Request, init?: RequestInit) => {
        const response = await elevenLabs.fetch(input, init);
        const target = new URL(input instanceof Request ? input.url : String(input));
        if (!response.ok || init?.method !== "POST" || !target.pathname.startsWith("/v1/text-to-speech/")) return response;
        const headers = new Headers(response.headers);
        const body = audioMode ? syntheticAudio! : audio;
        headers.set("content-length", String(body.byteLength));
        return new Response(body, { status: response.status, headers });
      }
    })),
    {
      host: "api.fal.ai", fetch: async (input, init) => {
        const target = new URL(input instanceof Request ? input.url : String(input));
        const headers = new Headers(init?.headers);
        if ((init?.method ?? "GET") !== "GET" || target.pathname !== "/v1/models/billing-events" || headers.get("authorization") !== `Key ${FAL_KEY}`) throw new Error("unexpected fal billing request");
        billingReads++;
        const id = target.searchParams.get("request_id");
        const found = fal.jobs.some((job) => job.requestId === id);
        return Response.json({ billing_events: found ? [{ request_id: id, cost_total: BILL_MICROS / 1_000_000 }] : [], has_more: false });
      }
    },
  ];
  let address: StudioAddress | null = null;
  function io(deps: StudioServerDeps): StudioProviderIo {
    const media = deps.media;
    if (!media) throw new Error("local media store unavailable");
    const own = (): ArtifactStore => {
      if (!address) throw new Error("provider proof address unavailable");
      return media.store.artifactStore({ ...address, unitId: "provider-proof", operation: "evidence" });
    };
    return {
      content: {
        put: (source, type) => own().put(source, type),
        get: (digest: ArtifactDigest) => own().get(digest),
        verify: (digest: ArtifactDigest) => own().verify(digest),
      },
      async sign(artifact, ttlMs, assertLeaseActive) {
        assertLeaseActive();
        return { url: `https://storage.googleapis.com/local-provider-proof/${artifact.digest.slice(7)}`, expiresAtMs: deps.clock.now() + ttlMs };
      },
      async fetch(policy, url, types, assertLeaseActive) {
        assertLeaseActive();
        const target = new URL(url);
        const family = PROVIDER_FETCH_FAMILIES[policy];
        const hosts = family === undefined ? [] : family.hosts;
        if (target.protocol !== "https:" || !hosts.includes(target.hostname)) throw new Error("provider output is not a host of its route policy");
        const response = await deps.vendorFetch(url);
        const mediaType = (response.headers.get("content-type") ?? "").split(";")[0]!.trim();
        if (!response.ok || !types.includes(mediaType)) throw new Error("fake output was refused");
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length === 0 || bytes.length > 4 * 1024 * 1024) throw new Error("fake output is outside its bound");
        assertLeaseActive();
        return { bytes, mediaType };
      },
    };
  }
  return {
    wireFakes, io, fal, get atlasCloud() { return audioMode ? syntheticAtlas! : atlasCloud; }, get kie() { return audioMode ? syntheticKie! : kie; }, oxen, elevenLabs, gemini, video, lipSyncAudio,
    pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: 600_000 },
    affiliates: { kie: { link: REFERRAL, program: "local proof", enrolledOn: "2026-11-18" } },
    setAddress(value: StudioAddress) { address = value; },
    async setSyntheticAudio(enabled) {
      if (enabled && syntheticAudio === null) {
        syntheticAudio = new Uint8Array(Buffer.from((await exec("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2", "-ac", "2", "-f", "mp3", "pipe:1"], { encoding: "buffer", maxBuffer: 1024 * 1024 })).stdout));
        syntheticAtlas = createAtlasWireFake({ syntheticAudio: true });
        syntheticKie = createKieWireFake({ apiKey: KIE_KEY, outputBytes: syntheticAudio, steps: [{ state: "success" }] });
      }
      audioMode = enabled;
    },
    billingReads: () => billingReads,
  };
}

async function visit(page: Page, url: string, screen: string): Promise<void> {
  const response = await page.goto(url, { waitUntil: "load" });
  try {
    await page.waitForSelector(`main[data-screen="${screen}"][data-ready="true"]`);
  } catch (error) {
    const main = await page.locator("main").first().evaluate((node) => ({ screen: node.getAttribute("data-screen"), ready: node.getAttribute("data-ready"), text: node.textContent?.slice(0, 600) })).catch(() => null);
    throw new Error(`page ${url} did not reach ${screen}: status ${response?.status() ?? "unknown"}, current ${page.url()}, main ${JSON.stringify(main)}`, { cause: error });
  }
}
async function view<T>(page: Page, path: string): Promise<T> {
  return page.evaluate(async (target) => {
    const response = await fetch(target, { headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`${target}: http ${response.status}`);
    return response.json();
  }, path) as Promise<T>;
}
export async function saveKey(page: Page, origin: string, provider: string, key: string): Promise<StudioProviderPageView> {
  await visit(page, `${origin}/account/providers/${provider}`, "provider");
  const form = `form[data-action="save-key"][data-provider="${provider}"]`;
  const answered = page.waitForResponse((response) => new URL(response.url()).pathname === "/account/keys/save");
  await page.fill(`${form} input[name="key"]`, key);
  await page.click(`${form} button[type="submit"]`);
  requireThat((await answered).status() === 200, `${provider} key save was refused`);
  const result = await view<StudioProviderPageView>(page, `/api/studio/account/providers/${provider}`);
  await page.waitForFunction(({ id, notice }) => document.querySelector(`#key-${id}-status`)?.textContent === notice, { id: provider, notice: result.key.savedNotice });
  requireThat(await page.locator(`.key-row[data-provider="${provider}"] .stamp`).textContent() === result.key.stamp, `${provider} key stamp differs from its view`);
  return result;
}

/** Exercise the actual admission selector on two fitting offers; these quotes are test inputs, not listed prices. */
export async function compareKlingQuotes(kiePrice: number, atlasPrice: number): Promise<{ provider: string; model: string; maximum: number; prepared: readonly string[]; quoted: readonly string[]; excluded: readonly { provider: string; code: string }[] }> {
  const catalog = loadProviderCatalog();
  const offers = [["kie", "kling-3.0/video"], ["atlasCloud", "kwaivgi/kling-v3.0-pro/image-to-video"]].map(([provider, model]) => {
    const entry = catalog.entry(provider!, model!);
    if (!entry) throw new Error(`missing ${provider}/${model}`);
    return entry;
  });
  const models = offers.map(({ provider, model }) => ({ provider, model }));
  const scoped: ProviderCatalog = { revision: catalog.revision, entries: offers, entry: (provider, model) => offers.find((item) => item.provider === provider && item.model === model), forClass: (operationClass) => offers.filter((item) => item.operationClasses.includes(operationClass)) };
  const funds = { availableMicroUsd: 1_000_000, breached: false };
  const facts: StudioAdmissionFacts = { accountId: "quote-proof", productionId: "quote-proof", operationClass: "shot-video", stationId: "takes", catalog: scoped, nowDate: "2026-11-16", cap: { kind: "set", maxOperationMicroUsd: 1_000_000 }, credentials: new Map(models.map(({ provider }) => [provider, { revision: 1, state: "active" }])), budgets: { production: funds } };
  const rule: SelectionInput["rule"] = { mode: "pinned", pin: { identity: "kling-3.0" }, permitted: models, fallback: false, estimates: false };
  const plan: StudioSelectionPlan = { status: "ready", draft: { quoteCandidates: models, input: { accountId: facts.accountId, candidates: models, rule, requirements: { generatorProhibited: false, capabilities: [], limits: {}, commercialUse: false }, catalog: { kind: "consulted", revision: scoped.revision, entries: offers, nowDate: facts.nowDate }, credentials: models.map(({ provider }) => ({ provider, state: "active" })), maxOperationMicroUsd: 1_000_000, budgets: { kind: "not_consulted" } } } };
  const request: StudioGenerationRequest = { schemaVersion: 1, operationClass: "shot-video", shotId: "shot", provider: "kie", model: "kling-3.0/video", prompt: "A moving light", steering: [], width: 1280, height: 720, aspect: "16:9", fps: 24, frames: 120, durationSeconds: 5, audioMode: "none", startFrame: { artifactId: "still", digest: `sha256:${"a".repeat(64)}` }, seed: null };
  const prepared: string[] = [], quoted: string[] = [], quotes: SelectionQuote[] = [];
  // The comparison stands in for the owner's confirmation; its in-memory action can only quote under this finite price.
  const db = new MemoryStateDatabase();
  const address = { accountId: facts.accountId, productionId: facts.productionId };
  const actionId = "quote-proof";
  const spendBudgetId = studioCallBudgetId("decision", actionId);
  const budget = newStudioCallBudget(address, spendBudgetId, funds.availableMicroUsd, [{ stageId: "takes", operationClass: "shot-video", subject: null, quantity: 1, attempts: 2, state: "priced", maximumMicros: funds.availableMicroUsd }]);
  const action: Action = {
    id: actionId, productionId: address.productionId, kind: "studio.generate", paid: false, payload: null, fingerprint: actionId,
    status: "pending", epoch: 0, owner: null, claimId: null, expiresAtMs: null, createdAtMs: 100, updatedAtMs: 100, result: null, spendBudgetId,
  };
  await db.transaction(async (tx) => { tx.create(budget.path, budget.value); tx.create(hostedActionPath(address.accountId, actionId), action); });
  const result = await admitStudioRequest({
    db, address, actionId, operationClass: "shot-video", payload: {}, facts, plan,
    fence: { artifacts: "fence", reviewSequence: null }, logicalStepId: "comparison", expectedOrdinal: 0, clock: () => 100,
    requestShape: studioRequestShape,
    requestFor: (model: ModelRef): StudioGenerationRequest => ({ ...request, ...model }),
    async prepare(draft: StudioGenerationRequest | StudioMediaRequest) {
      prepared.push(draft.provider);
      const route = studioRouteFor(draft.provider, draft.operationClass);
      if (!route) throw new Error("comparison route missing");
      return { operationClass: draft.operationClass, transport: { endpointId: route.endpointId, method: "POST" as const, url: "https://example.invalid", bodyDigest: "body" }, handle: draft };
    },
    async quote({ candidate }: { readonly candidate: ModelRef }): Promise<SelectionQuote> {
      quoted.push(candidate.provider);
      const quote: SelectionQuote = { ...candidate, accountId: facts.accountId, ref: `${candidate.provider}/${candidate.model}`, maximumMicroUsd: candidate.provider === "kie" ? kiePrice : atlasPrice, source: "provider_facts", current: true };
      quotes.push(quote);
      return quote;
    },
  });
  const selection = selectProvider({ ...plan.draft.input, requirements: { ...plan.draft.input.requirements, capabilities: OPERATION_CLASSES["shot-video"].requiredCapabilities }, quotes });
  requireThat(selection.status === "selected" && selection.chosen.provider === result.chosen.provider && selection.chosen.model === result.chosen.model, "comparison diagnostics differ from admission");
  const excluded = selection.considered.flatMap((item) => item.excluded === undefined ? [] : [{ provider: item.provider, code: item.excluded.code }]);
  return { provider: result.chosen.provider, model: result.chosen.model, maximum: result.quote.maximumMicros, prepared, quoted, excluded };
}

/** Commission a separate, unstarted local production so the starter's agent work remains untouched. */
export async function commissionProviderProof(db: StateDatabase, accountId: string, productionId: string, now: number): Promise<StudioAddress> {
  const address = { accountId, productionId };
  const classes = PROVIDER_PROOF_CLASSES;
  const routes = defaultClassRoutingRecords({ productionId, catalog: loadProviderCatalog().entries, operationClasses: classes }).records;
  requireThat(routes.length === classes.length, "the local catalog lacks a provider class route");
  const createdAt = new Date(now).toISOString();
  const person = { kind: "person" as const, accountId };
  await commissionStudioProduction(db, { ...address, budgetLimitMicros: 0, policy: studioStarterPolicy(productionId, person, createdAt), classRouting: routes }, { clock: () => now });
  await db.transaction(async (tx) => {
    const indexPath = studioIndexPath(accountId);
    const stored = await tx.get<Json>(indexPath);
    const entries = stored === null ? [] : [...parseStudioIndex(stored)];
    if (entries.some((entry) => entry.productionId === productionId)) throw new Error("provider proof production is already indexed");
    tx.create(studioTitlePath(accountId, productionId), { format: STUDIO_TITLE_FORMAT, title: "Provider proof" });
    tx.set(indexPath, { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [...entries, { productionId, createdAt }] });
  });
  return address;
}

async function outstandingDetails(db: StateDatabase, address: StudioAddress): Promise<readonly { id: string; kind: string; status: string; gate: Json | undefined; authority: Json | undefined }[]> {
  return (await outstandingStudioActions(db, address)).map((action) => {
    const payload = action.payload !== null && typeof action.payload === "object" && !Array.isArray(action.payload) ? action.payload : null;
    return { id: action.id, kind: action.kind, status: action.status, gate: payload?.gate, authority: payload?.authority };
  });
}

async function requireIdle(db: StateDatabase, address: StudioAddress, step: string): Promise<void> {
  const actions = await outstandingDetails(db, address);
  if (actions.length > 0) throw new Error(`${step} at ${address.productionId} cannot start; outstanding actions: ${JSON.stringify(actions)}`);
}

export async function seedProviderPictures(stack: LaneStack, address: StudioAddress) {
  const { db, media } = stack.local.deps;
  if (!media) throw new Error("local media store unavailable");
  const seeded = await seedF3(db, {
    clock: fixtureClock, ownerAccountId: address.accountId, skipAccountSetup: true,
    custom: { address, documents: f3Documents({ generatedTakeFrames: FLOW_TAKE_FRAMES }), shotIds: F3_SHOT_IDS, cueIds: F3_CUE_IDS, mediaDigest: async () => null },
  });
  await ensureStudioTitle(db, address, "Provider proof");
  await ensureStudioIndexEntry(db, address.accountId, address.productionId, new Date(fixtureClock()).toISOString());
  await lockIntent(db, seeded.release, person(address.accountId), address);
  const study = await readStudioArtifact(db, { ...address, artifactId: "board-study/SH02" });
  if (!study) throw new Error("approved board study missing");
  const ref = { artifactId: study.revision.artifactId, revision: study.revision.revision, digest: study.revision.digest };
  const artifactId = "shot-still/SH02/1";
  const binding = studioArtifactInputDigest(await loadStudioBindingState(db, address, seeded.release), artifactId);
  if (!binding.ok) throw new Error(`still inputs unavailable: ${binding.reasons.join("; ")}`);
  const bytes = syntheticPng(320, 180);
  const stored = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () => media.store.put({ ...address, unitId: "shot/SH02", operation: "fixture-still" }, bytes, "image/png"));
  await writeStudioArtifact(db, { ...address, artifactId, type: "shot-still", baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "provider-proof" }, origin: "transform", summary: "Still from the approved board study", lineage: { from: "sources", refs: [ref] }, inputs: [ref], inputDigest: binding.digest }, { clock: fixtureClock });
  return { release: seeded.release, image: { artifactId, revision: 1, digest: stored.digest, mediaType: "image/png", durationSeconds: null } satisfies StudioInputRef };
}

async function libraryInputImage(stack: LaneStack, address: StudioAddress, expectedDigest: string): Promise<StudioInputRef> {
  const { db, media } = stack.local.deps;
  if (!media) throw new Error("local media store unavailable");
  const stored = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () => media.store.put({ ...address, unitId: "provider-proof-library-input", operation: "fixture" }, syntheticPng(320, 180), "image/png"));
  requireThat(stored.digest === expectedDigest, "library input differs from the production's granted image");
  const artifactId = "client/provider-proof/source/base";
  await writeStudioArtifact(db, { ...address, artifactId, type: "source", baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "provider-proof" }, origin: "transform", summary: "Local shared still-edit input", inputs: [], inputDigest: studioDigest({ input: artifactId }) , lineage: { from: "no_recording_content" }});
  return { artifactId, revision: 1, digest: stored.digest, mediaType: "image/png", durationSeconds: null };
}

export function shotEditInput(base: StudioInputRef, id: string, ordinal: number): StudioMediaJobInput {
  return {
    operationClass: "still-edit", unit: { kind: "test", id }, stationId: "sources", scope: null,
    draft: { kind: "image_edit", base, instruction: "Change the light", area: null },
    technique: "edit-by-note", pin: { provider: "fal", model: "fal-ai/flux-pro/kontext" }, attempt: 1,
    result: { artifactId: `shot-still/SH02/${ordinal}`, type: "shot-still", summary: "Local still edit", inputs: [] },
  };
}

async function reviewFixture(stack: LaneStack): Promise<number> {
  const { db, media, vendorFetch } = stack.local.deps;
  if (!media) throw new Error("local media store unavailable");
  const address = { accountId: stack.accountId, productionId: stack.productionId };
  await requireIdle(db, address, "Gemini review");
  const stored = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () => media.store.put(
    { ...address, unitId: "provider-review-input", operation: "fixture" }, stack.providers.video, "video/mp4",
  ));
  requireThat(stored.durationSeconds !== null && Math.abs(stored.durationSeconds - 5) < 0.1, "local review input is not five seconds");
  const artifactId = "take/provider-review-input/1";
  await writeStudioArtifact(db, { ...address, artifactId, type: "take", baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "provider-proof" }, origin: "transform", summary: "Local video review input", inputs: [], inputDigest: studioDigest({ input: artifactId }) , lineage: { from: "no_recording_content" }});
  const production = await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (!production) throw new Error("local production is unavailable");
  const repository = new ProductionRepository(db, address.accountId, { maxClockSkewMs: 0 });
  const actionId = "provider-proof-model-review";
  const queued = await repository.enqueue({
    productionId: address.productionId, expectedRevision: production.revision, nextStatus: "active", nextState: production.state,
    action: { id: actionId, kind: "studio.agent-work", paid: false, payload: { operationClass: "model-review" } },
    guard: async (tx) => { tx.create(hostedActionOperationIndexPath(address.accountId, actionId), emptyActionOperationIndex(address.productionId, actionId)); },
  });
  const lease = await repository.claim(address.productionId, actionId, queued.production.revision, "provider-proof-review", "provider-proof-claim", 300_000);
  if (!lease) throw new Error("local review action could not be claimed");
  const result = await callStudioModel(db, address, { lease, expectedRevision: queued.production.revision }, {
    operationClass: "model-review", stationId: "takes", pin: { provider: "gemini", model: "gemini-3.5-flash-lite" },
    instructions: "Read this local video fixture.", parts: [{ kind: "video", input: { artifactId, revision: 1, digest: stored.digest, mediaType: "video/mp4", durationSeconds: stored.durationSeconds } }],
    schema: { type: "object", properties: { status: { const: "proposed" }, operations: { type: "array" }, expectedEffects: { type: "array" }, confidence: { type: "string" } }, required: ["status", "operations", "expectedEffects", "confidence"], additionalProperties: false }, maxOutputTokens: 256,
  }, studioModelPortOf(vendorFetch), {
    logicalStepId: "provider-proof/model-review",
    consent: await prepareStudioConsentFence({ db }, address, { refs: [], digests: [] }),
    keys: async (accountId, provider, revision) => provider === "gemini" ? studioVault(stack.local.deps).retrieveForWorker({ accountId }, "gemini", revision) : null,
    async readInput(target, _claim, input) {
      const current = await readStudioArtifact(db, { ...target, artifactId });
      if (!current || current.pointer.revision !== 1 || current.pointer.digest !== input.digest) throw new Error("review input moved");
      const bytes = await media.store.readRange(target, input.digest, { start: 0, end: stored.bytes - 1 });
      if (!bytes || bytes.length !== stored.bytes) throw new Error("review input could not be read");
      return bytes;
    },
  });
  await repository.finish({ productionId: address.productionId, expectedRevision: queued.production.revision, lease, outcome: "succeeded", result: { operationId: result.operationId }, nextStatus: "active", nextState: queued.production.state });
  const rows = (await readStudioLedger(db, address)).rows;
  requireThat(result.provider === "gemini" && result.provisional && rows.some((row) => row.operationId === result.operationId && row.basis === "provisional" && row.spentMicros === result.settledMicros), "Gemini review did not settle its recorded usage");
  requireThat(stack.providers.gemini.generations.length === 1 && stack.providers.gemini.files.length === 0, "Gemini review did not send once and delete its uploaded file");
  return result.settledMicros;
}

/** Each local proof request stands in for the owner's finite confirmation of that exact case. */
async function proofMediaBudget(db: StateDatabase, address: StudioAddress, input: StudioMediaJobInput): Promise<string> {
  const budgetId = studioCallBudgetId("decision", `provider-proof-${studioDigest(input)}`);
  const budget = newStudioCallBudget(address, budgetId, 1_000_000, [{ stageId: "screening", operationClass: input.operationClass, subject: null, quantity: 1, attempts: 2, state: "priced", maximumMicros: 1_000_000 }]);
  await db.transaction(async (tx) => { if (await readStudioCallBudget(tx, address, budgetId) === null) tx.create(budget.path, budget.value); });
  return budgetId;
}

export async function drive(stack: LaneStack, address: StudioAddress, input: StudioMediaJobInput) {
  const db = stack.local.deps.db;
  const step = `media ${input.operationClass}/${input.unit.id}`;
  await requireIdle(db, address, step);
  const studio = studioRuntimeOf(stack.local.deps);
  const release = studio.release;
  if (!release) throw new Error("the provider proof requires the fixture's gate release");
  const queued = await enqueueStudioMediaJob(db, address, input, { spendBudgetId: await proofMediaBudget(db, address, input), release }).catch(async (error: unknown) => {
    const actions = await outstandingDetails(db, address);
    throw new Error(`${step} at ${address.productionId} enqueue failed: ${error instanceof Error ? error.message : String(error)}; outstanding actions: ${JSON.stringify(actions)}`, { cause: error });
  });
  const log: string[] = [];
  // Advance this request only. Sweeping every production would also start unrelated work on the approved fixture.
  const work = studioWorkRuntime(stack.local.deps, studio, { log: (line) => log.push(line) });
  for (let step = 0; step < 12; step++) {
    await work.stepMedia(address, queued.actionId, stack.local.deps.clock.now() + 60_000);
    const result = await readStudioMediaJob(db, address, queued.actionId);
    if (result.state === "done" || result.state === "held" || result.state === "failed") return { result, work, log };
  }
  throw new Error(`${step} at ${address.productionId} did not finish: ${JSON.stringify(await readStudioMediaJob(db, address, queued.actionId))}; outstanding actions: ${JSON.stringify(await outstandingDetails(db, address))}; ${log.join("; ")}`);
}

/** A still study's draft: a local prompt at 16:9, sent to a pinned model. */
const STILL_DRAFT: StudioMediaRequestDraft = { kind: "image", prompt: "A paper boat on a still pond at dawn", steering: [], width: 1024, height: 576, aspect: "16:9" };

/** One provider's submit counts. A quote read is not a submit, so each provider names the quote path it allows. */
interface SubmitCount {
  jobs(): number;
  posts(): number;
}

function submitPosts(requests: readonly RecordedRequest[], quoteRead: string | null): number {
  return requests.filter((item) => item.method === "POST" && new URL(item.url).pathname !== quoteRead).length;
}

function requestCount(requests: readonly RecordedRequest[], method: string, pathname: string): number {
  return requests.filter((item) => item.method === method && new URL(item.url).pathname === pathname).length;
}

/** A file stored under this production's grant and recorded as a current artifact, for use as a job input. */
async function localMediaInput(stack: LaneStack, input: { readonly unitId: string; readonly artifactId: string; readonly type: "take" | "voice-take"; readonly bytes: Uint8Array; readonly mediaType: string }): Promise<StudioInputRef> {
  const { db, media } = stack.local.deps;
  if (!media) throw new Error("local media store unavailable");
  const address = { accountId: stack.accountId, productionId: stack.productionId };
  const stored = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () => media.store.put({ ...address, unitId: input.unitId, operation: "fixture" }, input.bytes, input.mediaType));
  await writeStudioArtifact(db, { ...address, artifactId: input.artifactId, type: input.type, baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "provider-proof" }, origin: "transform", summary: `Local ${input.type} input`, inputs: [], inputDigest: studioDigest({ input: input.artifactId }) , lineage: { from: "no_recording_content" }});
  return { artifactId: input.artifactId, revision: 1, digest: stored.digest, mediaType: input.mediaType, durationSeconds: stored.durationSeconds };
}

/** A held route refuses before any submit: no operation, no ledger row and no provider submit. `expected` names the hold it must give; `note`, when given, marks a route with no fetch-policy row and says why it cannot send. */
async function refuseUnroutedJob(stack: LaneStack, address: StudioAddress, input: StudioMediaJobInput, submits: SubmitCount, expected = "result route is not yet verified", note?: string): Promise<string> {
  const { db } = stack.local.deps;
  const ledgerBefore = (await readOperationLedger(db, stack.accountId, stack.productionId)).length;
  const jobsBefore = submits.jobs();
  const postsBefore = submits.posts();
  const run = await drive(stack, address, input);
  const outcome = run.result.outcome;
  requireThat(outcome?.outcome === "held" && outcome.reason === "route_unavailable" && outcome.detail.includes(expected) && run.result.operationId === null && submits.jobs() === jobsBefore && submits.posts() === postsBefore && (await readOperationLedger(db, stack.accountId, stack.productionId)).length === ledgerBefore, `${input.operationClass} was not held before its submit: ${JSON.stringify(outcome)}`);
  const pin = input.pin;
  const held = outcome?.outcome === "held" ? outcome.detail : "";
  if (note === undefined) return `${pin?.provider ?? "unpinned"} ${input.operationClass} (${pin?.model ?? "none"}): held before send, reason route_unavailable: ${held}; 0 submits, 0 operations`;
  return `${pin?.provider ?? "unpinned"} ${input.operationClass} (${pin?.model ?? "none"}): no row, refused before send, reason route_unavailable: ${held}; ${note}; 0 submits, 0 operations`;
}

/** A refused job leaves no ledger row or open action. */
async function refusedAtEnqueue(db: StateDatabase, address: StudioAddress, input: StudioMediaJobInput): Promise<string> {
  const ledgerBefore = (await readOperationLedger(db, address.accountId, address.productionId)).length;
  const message = await enqueueStudioMediaJob(db, address, input, { spendBudgetId: await proofMediaBudget(db, address, input) }).then(() => null, (error: unknown) => error instanceof Error ? error.message : String(error));
  requireThat(message !== null && (await readOperationLedger(db, address.accountId, address.productionId)).length === ledgerBefore && (await outstandingDetails(db, address)).length === 0, `${input.operationClass} was accepted or left a row: ${String(message)}`);
  return message ?? "";
}

export async function run(initial: LaneStack): Promise<readonly string[]> {
  const starterActions = await outstandingDetails(initial.local.deps.db, { accountId: initial.accountId, productionId: initial.productionId });
  const address = { accountId: initial.accountId, productionId: `provider-proof-${randomUUID()}` };
  const stack: LaneStack = { ...initial, productionId: address.productionId };
  const pictures = await seedProviderPictures(stack, address);
  const restoreRelease = stack.local.setRelease(pictures.release);
  try {
    stack.providers.setAddress(address);
    const lines = await proveProviderRequests(stack, address, pictures, starterActions);
    const starterAfter = await outstandingDetails(initial.local.deps.db, { accountId: initial.accountId, productionId: initial.productionId });
    requireThat(JSON.stringify(starterAfter) === JSON.stringify(starterActions), `starter actions changed: before ${JSON.stringify(starterActions)}, after ${JSON.stringify(starterAfter)}`);
    return lines;
  } finally {
    restoreRelease();
    stack.providers.setAddress({ accountId: initial.accountId, productionId: initial.productionId });
  }
}

async function proveProviderRequests(stack: LaneStack, address: StudioAddress, pictures: Awaited<ReturnType<typeof seedProviderPictures>>, starterActions: Awaited<ReturnType<typeof outstandingDetails>>): Promise<readonly string[]> {
  const { page } = stack.session;
  const { origin, deps } = stack.local;
  const { db } = deps;
  const root = `${origin}/studio/${encodeURIComponent(stack.productionId)}`;
  const api = `/api/studio/productions/${encodeURIComponent(stack.productionId)}`;
  const lines: string[] = [`starter outstanding: ${JSON.stringify(starterActions)}; provider jobs use a separate commissioned production`];
  lines.push("media prices: the run stands in for the owner confirming a separate $1.00 limit for each local fixture request");
  await addVirtualPasskey(page, stack.local);
  await visit(page, `${origin}/account/keys`, "providers");
  const providers = await view<StudioProvidersView>(page, "/api/studio/account/providers?category=video");
  const labels = await page.locator('nav.rail-links[aria-label="Categories"] a').allTextContents();
  requireThat(JSON.stringify(labels) === JSON.stringify(loadStudioPack().code.providerData.categories.map((item) => item.label)) && labels.length === 6, "provider categories differ from the displayed registry");
  const names = await page.locator(".provider-row").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-provider")));
  requireThat(JSON.stringify(names) === JSON.stringify(providers.providers.map((item) => item.id)) && ["kie", "atlasCloud", "oxen"].every((item) => names.includes(item)), "video provider rows do not match the server");
  for (const category of PROVIDER_CATEGORIES) {
    const query = new URLSearchParams({ category: category.id });
    await visit(page, `${origin}/account/providers?${query}`, "providers");
    const current = await view<StudioProvidersView>(page, `/api/studio/account/providers?${query}`);
    const displayed = await page.locator(".provider-row").evaluateAll((items) => items.map((item) => ({
      id: item.getAttribute("data-provider"), name: item.querySelector("h3 a")?.textContent,
    })));
    requireThat(current.category.id === category.id && displayed.length > 0 && JSON.stringify(displayed) === JSON.stringify(current.providers.map((item) => ({ id: item.id, name: item.name }))), `${category.id} provider rows differ from the server`);
  }
  lines.push(`providers: ${labels.join(", ")}; video lists KIE, Atlas Cloud and Oxen.ai`);

  await visit(page, `${origin}/account/providers/kie`, "provider");
  const enrolled = await view<StudioProviderPageView>(page, "/api/studio/account/providers/kie");
  requireThat(enrolled.signUp?.href === REFERRAL && enrolled.signUp.referral && enrolled.signUp.disclosure !== null && await page.locator(".key-signup .disclosure").textContent() === enrolled.signUp.disclosure, "enrolled referral disclosure is missing");
  await visit(page, `${origin}/account/providers/fal`, "provider");
  requireThat(await page.locator(".disclosure").count() === 0, "an unenrolled provider showed a referral disclosure");
  const fal = await saveKey(page, origin, "fal", FAL_KEY);
  requireThat(fal.key.stamp === "Saved" && !fal.key.testable && fal.key.testNotice !== null, "fal must say Saved and name its unavailable free check");
  const renderedModels = await page.locator("table.model-table tbody tr").evaluateAll((items) => items.map((item) => {
    const cell = item.querySelector('td[data-label="What it can do"]');
    const facts = Array.from(cell?.querySelectorAll("li") ?? []).map((fact) => fact.textContent);
    return { model: item.getAttribute("data-model"), name: item.querySelector("th a")?.textContent, facts: facts.length ? facts : [cell?.textContent] };
  }));
  const expectedModels = fal.categories.flatMap((category) => category.models.map((item) => {
    const facts = item.facts.filter((fact) => fact.value === "Yes").map((fact) => fact.phrase);
    return { model: item.model, name: item.name, facts: facts.length ? facts : ["Not confirmed"] };
  }));
  requireThat(expectedModels.some((item) => item.model === "fal-ai/flux-pro/kontext") && JSON.stringify(renderedModels) === JSON.stringify(expectedModels), "fal's displayed model identities or capabilities differ from its view");
  const oxen = await saveKey(page, origin, "oxen", OXEN_FAKE_KEY);
  requireThat(oxen.key.stamp === "Saved" && !oxen.key.testable && oxen.key.testNotice !== null, "Oxen must say Saved and name its unavailable free check");
  const kie = await saveKey(page, origin, "kie", KIE_KEY);
  const atlas = await saveKey(page, origin, "atlasCloud", ATLAS_KEY);
  const eleven = await saveKey(page, origin, "elevenLabs", ELEVENLABS_FAKE_API_KEY);
  const gemini = await saveKey(page, origin, "gemini", GEMINI_FAKE_API_KEY);
  requireThat([kie, atlas, eleven, gemini].every((item) => item.key.stamp === "Working"), "a testable provider key did not pass its free check");
  await visit(page, `${origin}/account/providers/kie`, "provider");
  requireThat(await page.locator(".key-signup, .disclosure").count() === 0, "an enrolled provider still displayed sign-up after its key was saved");
  await visit(page, `${origin}/account/providers/twelveLabs`, "provider");
  const twelve = await view<StudioProviderPageView>(page, "/api/studio/account/providers/twelveLabs");
  requireThat(!twelve.key.routed && await page.locator('form[data-action="save-key"], a[data-action="sign-up"], .disclosure').count() === 0, "TwelveLabs unexpectedly accepts a key or referral");
  lines.push("keys: KIE, Atlas Cloud, ElevenLabs and Gemini checked; fal and Oxen.ai saved with no free check; TwelveLabs takes no key");
  lines.push("referrals: disclosure shown for enrolled KIE only, removed once its key was saved");

  await visit(page, `${origin}/account/providers/kie/models/${encodeURIComponent("kling-3.0/video")}`, "model");
  const model = await view<StudioModelPageView>(page, `/api/studio/account/providers/kie/models/${encodeURIComponent("kling-3.0/video")}`);
  requireThat(model.offeredBy !== null, "Kling comparison is missing");
  const rows = await page.locator("table.offer-table tbody tr").evaluateAll((items) => items.map((row) => ({ provider: row.getAttribute("data-provider"), current: row.getAttribute("aria-current") === "page", cells: Array.from(row.querySelectorAll("th, td")).map((cell) => cell.textContent) })));
  requireThat(JSON.stringify(rows) === JSON.stringify(model.offeredBy.rows.map((row) => ({ provider: row.provider, current: row.current, cells: [row.providerName, row.listed, row.commercial, row.key, row.studio] }))), "displayed model offers differ from the view");
  requireThat(JSON.stringify(model.offeredBy.rows.map((row) => row.provider).sort()) === JSON.stringify(["atlasCloud", "kie", "runway"]) && model.offeredBy.rows.filter((row) => row.current).map((row) => row.provider).join() === "kie", "Kling identity members or current offer differ");
  requireThat(model.offeredBy.rows.every((row) => !/^(Uses this one:|Not used:|Picked first)/.test(row.studio)) && model.offeredBy.rows.find((row) => row.provider === "atlasCloud")?.studio === "Not picked: no comparable reference price is known.", "the page named a winner from an unpriced Atlas offer");
  requireThat(model.offeredBy.lead.includes("one 5-second shot") && model.offeredBy.rows.find((row) => row.provider === "kie")?.studio === "Uses this one based on the provider's sourced rate. The studio holds this route: its result route is not verified yet." && model.offeredBy.rows.find((row) => row.provider === "runway")?.studio === "Not picked: the studio cannot use it yet.", "Kling offer explanations do not distinguish request pricing from the unrouted offer");
  const shownFacts = await page.locator(".model-facts li").evaluateAll((items) => items.map((item) => [item.querySelector("span")?.textContent, item.querySelector(".answer")?.textContent]));
  requireThat(JSON.stringify(shownFacts) === JSON.stringify(model.row.facts.map((fact) => [fact.phrase, fact.value])) && model.row.facts.length > 0, "displayed model capabilities differ from the catalog view");
  requireThat(await page.locator("h1").textContent() === model.name && model.model === "kling-3.0/video" && model.row.facts.some((fact) => fact.phrase === "Starts from an approved still" && fact.value === "Yes") && model.row.facts.some((fact) => fact.phrase === "Turns a still into a shot" && fact.value === "Yes") && model.row.facts.some((fact) => fact.value === "Not confirmed"), "Kling's displayed identity or sourced capability states differ");
  lines.push("Kling 3.0: KIE, Atlas Cloud and Runway shown; no listed-price winner while Atlas is not comparable");
  const first = await compareKlingQuotes(377_500, 560_000), second = await compareKlingQuotes(600_000, 560_000);
  requireThat(first.provider === "kie" && second.provider === "atlasCloud" && first.maximum === 377_500 && second.maximum === 560_000 && [first, second].every((item) => item.prepared.slice().sort().join() === "atlasCloud,kie" && item.quoted.slice().sort().join() === "atlasCloud,kie"), "like-for-like request quotes did not flip the selection");
  lines.push("selection: both fitting Kling offers prepared and quoted; changing the test prices changes the selected provider");
  lines.push("selection price: the comparison stands in for the owner confirming a $1.00 limit; it sends no provider request");

  await visit(page, `${origin}/account/limits?${new URLSearchParams({ productionId: stack.productionId })}`, "limits");
  await page.fill("#limits-production-budget", "2");
  const classes = PROVIDER_PROOF_CLASSES;
  for (const item of classes) await page.fill(`#limits-cap-${item}`, "1");
  await page.click('form[data-action="save-limits"] button[type="submit"]');
  await page.waitForFunction(() => document.querySelector("#limits-status")?.textContent === "Limits saved.");
  const limits = await view<StudioLimitsView>(page, `/api/studio/account/limits?${new URLSearchParams({ productionId: stack.productionId })}`);
  requireThat(limits.fields.production === 2_000_000 && classes.every((item) => limits.fields.caps.find((cap) => cap.operationClass === item)?.maxMicros === 1_000_000) && limits.fields.stages.every((phase) => phase.stages.every((stage) => stage.limitMicros === null)), "production budget, request caps or optional stage budgets differ");
  requireThat(await db.get(legacyAccountBudgetPath(stack.accountId)) === null, "local proof unexpectedly created an account budget");
  lines.push(`limits: production $2.00 and ${classes.length} request caps saved by passkey; no stage or account budget`);
  const image = pictures.image;

  await visit(page, `${origin}/account/limits?${new URLSearchParams({ productionId: stack.productionId })}`, "limits");
  await page.fill("#limits-production-budget", "0.000001");
  await page.click('form[data-action="save-limits"] button[type="submit"]');
  await page.waitForFunction(() => document.querySelector("#limits-status")?.textContent === "Limits saved.");
  const budgetControl = shotEditInput(image, "budget-control", 2);
  const budgetSends = stack.providers.fal.jobs.length;
  const budgetLedger = (await readOperationLedger(db, stack.accountId, stack.productionId)).length;
  const budgetRequests = stack.providers.fal.requests.filter((item) => item.method === "POST").length;
  const budgetEntry = loadProviderCatalog().entry("fal", "fal-ai/flux-pro/kontext");
  if (budgetEntry === undefined || budgetControl.draft.kind !== "image_edit") throw new Error("fal edit control catalog or request is missing");
  const budgetRequest: StudioMediaRequest = { ...budgetControl.draft, schemaVersion: 1, operationClass: "still-edit", provider: "fal", model: "fal-ai/flux-pro/kontext" };
  const budgetQuoteFromRate = quoteFromRate(budgetEntry, budgetRequest);
  const budgeted = await drive(stack, address, budgetControl);
  const budgetAfter = (await readOperationLedger(db, stack.accountId, stack.productionId)).length;
  const budgetDiagnostic = {
    outcome: budgeted.result.outcome, state: budgeted.result.state,
    sends: { acceptedBefore: budgetSends, acceptedAfter: stack.providers.fal.jobs.length, requestsBefore: budgetRequests, requestsAfter: stack.providers.fal.requests.filter((item) => item.method === "POST").length },
    ledger: { before: budgetLedger, after: budgetAfter },
    admittedQuoteMicros: budgeted.result.quotedMicros,
    sourcedRateBoundMicros: budgetQuoteFromRate,
    requestShape: studioRequestShape(budgetEntry, budgetRequest),
    fetchPolicy: studioFetchPolicy({ provider: "fal", model: "fal-ai/flux-pro/kontext", operationClass: "still-edit" }, "fal.queue"),
    productionBudget: await new BudgetRepository(db, stack.accountId).getProductionBudget(stack.productionId),
    requestCap: await capIn(db, stack.accountId, "still-edit"),
  };
  requireThat(budgetDiagnostic.requestShape.usable && budgetDiagnostic.fetchPolicy !== null && budgetQuoteFromRate !== null && budgetDiagnostic.productionBudget?.limitMicros === 1 && budgetQuoteFromRate > budgetDiagnostic.productionBudget.limitMicros && budgetDiagnostic.requestCap.kind === "set" && budgetQuoteFromRate <= budgetDiagnostic.requestCap.maxOperationMicroUsd && budgeted.result.outcome?.outcome === "held" && budgeted.result.outcome.reason === "spend_refused" && budgeted.result.outcome.detail.includes("budget_exceeded") && budgeted.result.operationId === null && budgeted.result.quotedMicros === null && stack.providers.fal.jobs.length === budgetSends && budgetDiagnostic.sends.requestsAfter === budgetRequests && budgetAfter === budgetLedger, `eligible priced request above its production budget was not held before reservation and send: ${JSON.stringify(budgetDiagnostic)}`);
  await visit(page, `${origin}/account/limits?${new URLSearchParams({ productionId: stack.productionId })}`, "limits");
  await page.fill("#limits-production-budget", "2");
  await page.click('form[data-action="save-limits"] button[type="submit"]');
  await page.waitForFunction(() => document.querySelector("#limits-status")?.textContent === "Limits saved.");
  lines.push("production budget: a quote above the available budget was refused with zero sends and no reservation");

  await visit(page, `${origin}/account/limits?${new URLSearchParams({ productionId: stack.productionId })}`, "limits");
  await page.fill("#limits-cap-still-edit", "0.000001");
  await page.click('form[data-action="save-limits"] button[type="submit"]');
  await page.waitForFunction(() => document.querySelector("#limits-status")?.textContent === "Limits saved.");
  const capControl = shotEditInput(image, "cap-control", 3);
  const capSends = stack.providers.fal.jobs.length;
  const capRequests = stack.providers.fal.requests.filter((item) => item.method === "POST").length;
  const capLedger = (await readOperationLedger(db, stack.accountId, stack.productionId)).length;
  const capped = await drive(stack, address, capControl);
  const capAfter = await capIn(db, stack.accountId, "still-edit");
  const capBudget = await new BudgetRepository(db, stack.accountId).getProductionBudget(stack.productionId);
  const capAction = await db.get<{ payload: { draft?: unknown; technique?: unknown } }>(hostedActionPath(stack.accountId, capped.result.actionId));
  const capInput = await readStudioArtifact(db, { ...address, artifactId: image.artifactId });
  const capOwned = await db.get(hostedArtifactPath(stack.accountId, image.digest));
  const capGrant = await db.transaction((tx) => hasArtifactProductionGrant(tx, stack.accountId, image.digest, stack.productionId));
  if (capped.result.outcome?.outcome === "held" && capped.result.outcome.reason === "prohibition") {
    throw new Error(`cap input was prohibited before pricing: ${JSON.stringify({ outcome: capped.result.outcome, expectedInput: image, currentInput: capInput?.pointer, actionDraft: capAction?.payload?.draft, technique: capAction?.payload?.technique, owned: capOwned, granted: capGrant })}`);
  }
  requireThat(capAfter.kind === "set" && capAfter.maxOperationMicroUsd === 1 && budgetQuoteFromRate !== null && budgetQuoteFromRate > capAfter.maxOperationMicroUsd && capBudget?.limitMicros === 2_000_000 && budgetQuoteFromRate <= capBudget.limitMicros && capped.result.outcome?.outcome === "held" && capped.result.outcome.reason === "spend_refused" && capped.result.outcome.detail.includes("over_operation_cap") && capped.result.operationId === null && stack.providers.fal.jobs.length === capSends && stack.providers.fal.requests.filter((item) => item.method === "POST").length === capRequests && (await readOperationLedger(db, stack.accountId, stack.productionId)).length === capLedger, `eligible priced request above its cap was not held before reservation and send: ${JSON.stringify({ outcome: capped.result.outcome, quoteFromRate: budgetQuoteFromRate, cap: capAfter, budget: capBudget, sendsBefore: capSends, sendsAfter: stack.providers.fal.jobs.length, requestsBefore: capRequests, requestsAfter: stack.providers.fal.requests.filter((item) => item.method === "POST").length })}`);
  await visit(page, `${origin}/account/limits?${new URLSearchParams({ productionId: stack.productionId })}`, "limits");
  await page.fill("#limits-cap-still-edit", "1");
  await page.click('form[data-action="save-limits"] button[type="submit"]');
  await page.waitForFunction(() => document.querySelector("#limits-status")?.textContent === "Limits saved.");
  lines.push("request cap: a quote above the cap was refused with zero sends and no reservation");

  const music: StudioMediaJobInput = { operationClass: "temp-score", unit: { kind: "test", id: "kie-route-control" }, stationId: "animatic", scope: null, draft: { kind: "music", brief: "Slow strings", title: "Scene", durationSeconds: 10, instrumental: true }, technique: null, pin: { provider: "kie", model: "suno/v6" }, attempt: 1, result: { artifactId: "score/provider-proof-kie-route/1", type: "score-take", summary: "Local KIE route control", inputs: [] } };
  const kieJobs = stack.providers.kie.jobs().length;
  const kieRequests = stack.providers.kie.requests.filter((item) => item.method === "POST").length;
  const kieLedger = (await readOperationLedger(db, stack.accountId, stack.productionId)).length;
  const kieHeld = await drive(stack, address, music);
  requireThat(studioFetchPolicy({ provider: "kie", model: "suno/v6", operationClass: "temp-score" }, "kie.music") === null && kieHeld.result.outcome?.outcome === "held" && kieHeld.result.outcome.reason === "route_unavailable" && kieHeld.result.outcome.detail.includes("result route is not yet verified") && kieHeld.result.operationId === null && stack.providers.kie.jobs().length === kieJobs && stack.providers.kie.requests.filter((item) => item.method === "POST").length === kieRequests && (await readOperationLedger(db, stack.accountId, stack.productionId)).length === kieLedger, `KIE music did not hold at the configured result-route boundary: ${JSON.stringify(kieHeld.result)}`);
  lines.push("KIE music temp-score: held before send; KIE documents no result host, so kie.music has no fetch-policy row (route_unavailable); 0 submits, 0 operations. The separate KIE lost-response transport test is not run by this lane");

  await ensureStudioLibrary(db, stack.accountId);
  const library = studioLibraryAddress(stack.accountId);
  const libraryImage = await libraryInputImage(stack, library, image.digest);
  const shared: StudioMediaJobInput = { ...shotEditInput(libraryImage, "library-control", 1), stationId: null, scope: { kind: "client", id: "provider-proof" } };
  const sendsBeforeShared = stack.providers.fal.requests.filter((item) => item.method === "POST").length;
  const jobsBeforeShared = stack.providers.fal.jobs.length;
  const refusal = await enqueueStudioMediaJob(db, library, shared).then(() => null, (error: unknown) => error instanceof Error ? error.message : String(error));
  requireThat(refusal === "library media job is not permitted without a verified asset generation request" && stack.providers.fal.requests.filter((item) => item.method === "POST").length === sendsBeforeShared && stack.providers.fal.jobs.length === jobsBeforeShared && (await readOperationLedger(db, stack.accountId, library.productionId)).length === 0, `shared work was not refused before send and reservation: ${String(refusal)}`);
  requireThat((await outstandingDetails(db, library)).length === 0 && !(await readStudioOpenWork(db)).some((entry) => entry.accountId === stack.accountId && entry.productionId === library.productionId), "refused library work left an action or open work behind");
  lines.push("shared work: a direct library job is refused before any send, reservation or open work; only a verified asset generation request may start one (the fee flow is proven by asset-fee-flow, not by this lane)");

  const mesh: StudioMediaJobInput = { operationClass: "model-3d", unit: { kind: "test", id: "mesh" }, stationId: "sources", scope: null, draft: { kind: "mesh", images: [image], textured: true }, technique: null, pin: { provider: "fal", model: "fal-ai/trellis" }, attempt: 1, result: { artifactId: "source/provider-proof-mesh/1", type: "source", summary: "Local mesh request", inputs: [] } };
  const beforeMesh = stack.providers.fal.jobs.length + stack.providers.atlasCloud.jobs.length;
  const meshResult = await drive(stack, address, mesh);
  requireThat(meshResult.result.outcome?.outcome === "held" && meshResult.result.outcome.reason === "route_unavailable" && meshResult.result.outcome.detail.includes("mesh_delivery") && stack.providers.fal.jobs.length + stack.providers.atlasCloud.jobs.length === beforeMesh, "3D did not hold without a safe mesh consumer");
  lines.push("3D: held before send until a safe mesh consumer is available");

  // Each route below has no fetch-policy row, so prepare holds it before any submit. Atlas quote reads are allowed; submits are not.
  const gateArtifacts = new MemoryArtifacts();
  await gateArtifacts.put(syntheticPng(320, 180), "image/png");
  const gateRuntime = { ...runtimeOf(pictures.release, async (run) => run(), undefined, address.accountId), artifacts: gateArtifacts };
  await judgeStillGate(db, gateRuntime, pictures.release, "SH02", address);
  await reviewStills(db, pictures.release, ["SH02"], { SH02: "approve" }, "Fixture", address);
  const takeId = "take/SH02/1";
  const takeBinding = studioArtifactInputDigest(graphStateOf((await readStudioProductionView(db, address, pictures.release)).state), takeId);
  if (!takeBinding.ok) throw new Error(`take inputs unavailable: ${takeBinding.reasons.join("; ")}`);
  if (!stack.local.deps.media) throw new Error("local media store unavailable");
  const takeStored = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () => stack.local.deps.media!.store.put({ ...address, unitId: "shot/SH02", operation: "fixture-take" }, stack.providers.video, "video/mp4"));
  const stillRef = { artifactId: image.artifactId, revision: image.revision, digest: image.digest };
  await writeStudioArtifact(db, { ...address, artifactId: takeId, type: "take", baseRevision: null, content: null, digest: takeStored.digest, author: { kind: "system", component: "provider-proof" }, origin: "transform", summary: "Take from the approved still", lineage: { from: "sources", refs: [stillRef] }, inputs: [stillRef], inputDigest: takeBinding.digest }, { clock: fixtureClock });
  const take: StudioInputRef = { artifactId: takeId, revision: 1, digest: takeStored.digest, mediaType: "video/mp4", durationSeconds: takeStored.durationSeconds };
  const voice = await localMediaInput(stack, { unitId: "provider-proof-voice", artifactId: "voice/provider-proof-voice/1", type: "voice-take", bytes: stack.providers.lipSyncAudio, mediaType: "audio/mpeg" });
  const atlasSubmits: SubmitCount = { jobs: () => stack.providers.atlasCloud.jobs.length, posts: () => submitPosts(stack.providers.atlasCloud.requests, "/api/v1/model/calculate") };
  const kieSubmits: SubmitCount = { jobs: () => stack.providers.kie.jobs().length, posts: () => submitPosts(stack.providers.kie.requests, null) };
  lines.push(await refuseUnroutedJob(stack, address, { operationClass: "poc-study", unit: { kind: "test", id: "atlas-poc" }, stationId: "proof-of-concept", scope: null, draft: STILL_DRAFT, technique: null, pin: { provider: "atlasCloud", model: "atlas:black-forest-labs/flux-dev" }, attempt: 1, result: { artifactId: "poc-study/2", type: "poc-study", summary: "Local Atlas study", inputs: [] } }, atlasSubmits));
  lines.push(await refuseUnroutedJob(stack, address, { operationClass: "shot-still", unit: { kind: "technique", id: "atlas-mark" }, stationId: "sources", scope: null, draft: STILL_DRAFT, technique: "place-the-mark", pin: { provider: "atlasCloud", model: "atlas:black-forest-labs/flux-dev" }, attempt: 1, result: { artifactId: "technique-image/atlas-mark/1", type: "source", summary: "Local Atlas place-the-mark image", inputs: [] } }, atlasSubmits));
  lines.push(await refuseUnroutedJob(stack, address, { ...shotEditInput(image, "atlas-still-edit", 4), pin: { provider: "atlasCloud", model: "black-forest-labs/flux-2-pro/edit" } }, atlasSubmits));
  lines.push(await refuseUnroutedJob(stack, address, { operationClass: "shot-edit", unit: { kind: "test", id: "atlas-shot-edit" }, stationId: "takes", scope: null, draft: { kind: "video_edit", base: take, instruction: "Change the light", area: null }, technique: "edit-by-note", pin: { provider: "atlasCloud", model: "alibaba/wan-2.7/video-edit" }, attempt: 1, result: { artifactId: "take/SH02/2", type: "take", summary: "Local Atlas shot edit", inputs: [] } }, atlasSubmits));
  await refuseUnroutedJob(stack, address, { operationClass: "lip-sync", unit: { kind: "test", id: "kie-lip-sync" }, stationId: "takes", scope: null, draft: { kind: "lip_sync", video: take, audio: voice }, technique: null, pin: { provider: "kie", model: LIP_SYNC_MODEL }, attempt: 1, result: { artifactId: "take/SH02/3", type: "take", summary: "Local KIE lip sync", inputs: [] } }, kieSubmits);
  lines.push("lip-sync: no row; refused before send (route_unavailable); 0 submits, 0 operations; unproven: a completed KIE poll cannot be verified by the settlement store (storage_unavailable from storageCall in media-store.ts, reached from artifact-registry-v2.ts get via settleMetered), so no settlement is proven.");
  const kieEditJobs = kieSubmits.jobs(), kieEditPosts = kieSubmits.posts();
  const kieEdit = await drive(stack, address, {
    operationClass: "shot-edit", unit: { kind: "test", id: "kie-shot-edit" }, stationId: "takes", scope: null, draft: { kind: "video_edit", base: take, instruction: "Change the light", area: null }, technique: "edit-by-note",
    pin: { provider: "kie", model: "happyhorse/video-edit" }, attempt: 1, result: { artifactId: "take/SH02/4", type: "take", summary: "Local KIE shot edit", inputs: [] },
  });
  const kieEditHeld = kieEdit.result.outcome?.outcome === "held" && kieEdit.result.outcome.reason === "route_unavailable" && kieEdit.result.outcome.detail.includes("result route is not yet verified") && kieEdit.result.operationId === null && kieSubmits.jobs() === kieEditJobs && kieSubmits.posts() === kieEditPosts;
  requireThat(kieEditHeld, `KIE shot-edit was not refused before its submit: ${JSON.stringify(kieEdit.result.outcome)}`);
  lines.push(`shot-edit: no row, KIE happyhorse/video-edit refused before send, reason route_unavailable: ${kieEdit.result.outcome?.outcome === "held" ? kieEdit.result.outcome.detail : ""}; 0 submits, 0 operations`);
  lines.push(await refuseUnroutedJob(stack, address, { operationClass: "model-3d", unit: { kind: "test", id: "atlas-mesh" }, stationId: "sources", scope: null, draft: { kind: "mesh", images: [image], textured: true }, technique: null, pin: { provider: "atlasCloud", model: "hi3d/v3.0-master/image-to-3d" }, attempt: 1, result: { artifactId: "source/provider-proof-atlas-mesh/1", type: "source", summary: "Local Atlas mesh request", inputs: [] } }, atlasSubmits, "mesh_delivery"));
  lines.push(await refuseUnroutedJob(stack, address, { operationClass: "scratch-narration", unit: { kind: "test", id: "atlas-speech" }, stationId: "animatic", scope: null, draft: { kind: "speech", text: "A spoken line.", voice: { provider: "atlasCloud", id: "voice-1" }, languageCode: null, settings: null }, technique: null, pin: { provider: "atlasCloud", model: "elevenlabs/v3/text-to-speech" }, attempt: 1, result: { artifactId: "voice/provider-proof-atlas-speech/1", type: "voice-take", summary: "Local Atlas spoken line", inputs: [] } }, atlasSubmits));
  lines.push(await refuseUnroutedJob(stack, address, { operationClass: "final-voice", unit: { kind: "test", id: "atlas-final" }, stationId: "voice", scope: null, draft: { kind: "speech", text: "A spoken line.", voice: { provider: "atlasCloud", id: "voice-1" }, languageCode: null, settings: null }, technique: null, pin: { provider: "atlasCloud", model: "elevenlabs/v3/text-to-speech" }, attempt: 1, result: { artifactId: "voice/provider-proof-atlas-final/1", type: "voice-take", summary: "Local Atlas final voice", inputs: [] } }, atlasSubmits));
  lines.push(await refuseUnroutedJob(stack, address, { operationClass: "temp-score", unit: { kind: "test", id: "atlas-temp-score" }, stationId: "animatic", scope: null, draft: { kind: "music", brief: "Slow strings", title: "Scene", durationSeconds: 10, instrumental: true }, technique: null, pin: { provider: "atlasCloud", model: "suno/chirp-v6" }, attempt: 1, result: { artifactId: "score/provider-proof-atlas-temp/1", type: "score-take", summary: "Local Atlas temporary score", inputs: [] } }, atlasSubmits));
  lines.push(await refuseUnroutedJob(stack, address, { operationClass: "score", unit: { kind: "test", id: "atlas-score" }, stationId: "score", scope: null, draft: { kind: "music", brief: "Slow strings", title: "Scene", durationSeconds: 10, instrumental: true }, technique: null, pin: { provider: "atlasCloud", model: "suno/chirp-v6" }, attempt: 1, result: { artifactId: "score/provider-proof-atlas-score/1", type: "score-take", summary: "Local Atlas score", inputs: [] } }, atlasSubmits));
  lines.push(await refuseUnroutedJob(stack, address, { operationClass: "score", unit: { kind: "test", id: "kie-score" }, stationId: "score", scope: null, draft: { kind: "music", brief: "Slow strings", title: "Scene", durationSeconds: 10, instrumental: true }, technique: null, pin: { provider: "kie", model: "suno/v6" }, attempt: 1, result: { artifactId: "score/provider-proof-kie-score/1", type: "score-take", summary: "Local KIE score", inputs: [] } }, kieSubmits));
  const edit = shotEditInput(image, "still-edit", 5);
  const edited = await drive(stack, address, edit);
  requireThat(edited.result.outcome?.outcome === "result" && edited.result.outcome.provider === "fal" && edited.result.quotedMicros !== null && stack.providers.fal.jobs.some((job) => job.model === "fal-ai/flux-pro/kontext"), `fal edit did not complete: ${JSON.stringify(edited.result)} ${edited.log.join("; ")}`);
  await withArtifactScope({ untilMs: Date.now() + 60_000 }, () => settleStudioProviderWork(stack.local.deps, db, address, () => deps.clock.now(), studioRuntimeOf(deps).maxClockSkewMs));
  let ledger = await readStudioLedger(db, address);
  const editedRow = ledger.rows.find((row) => row.operationId === edited.result.operationId);
  requireThat(editedRow?.basis === "actual" && editedRow.settledMicros === BILL_MICROS && editedRow.maximumMicros === edited.result.quotedMicros && stack.providers.billingReads() > 0, "fal edit did not settle from its matching fake billing event");
  lines.push(`still edit: fal quoted ${editedRow.maximumMicros} micro-USD and settled ${editedRow.settledMicros} from the fake billing event`);

  const speech: StudioMediaJobInput = { operationClass: "scratch-narration", unit: { kind: "test", id: "speech" }, stationId: "animatic", scope: null, draft: { kind: "speech", text: "A spoken line.", voice: { provider: "elevenLabs", id: "voice-1" }, languageCode: null, settings: null }, technique: null, pin: { provider: "elevenLabs", model: "eleven_v4" }, attempt: 1, result: { artifactId: "voice/provider-proof/1", type: "voice-take", summary: "Local spoken line", inputs: [] } };
  const spoken = await drive(stack, address, speech);
  requireThat(spoken.result.outcome?.outcome === "result" && spoken.result.outcome.provider === "elevenLabs", `speech did not complete: ${JSON.stringify(spoken.result)} ${spoken.log.join("; ")}`);
  await withArtifactScope({ untilMs: Date.now() + 60_000 }, () => settleStudioProviderWork(stack.local.deps, db, address, () => deps.clock.now(), studioRuntimeOf(deps).maxClockSkewMs));
  ledger = await readStudioLedger(db, address);
  const speechRow = ledger.rows.find((row) => row.operationId === spoken.result.operationId);
  requireThat(speechRow?.basis === "provisional" && speechRow.settledMicros !== null && stack.providers.elevenLabs.generations.some((entry) => entry.route === "elevenlabs.tts"), "speech was not provisionally settled from the fake receipt");
  lines.push(`speech: ElevenLabs provisionally settled ${speechRow.settledMicros} micro-USD for ${"A spoken line.".length} characters`);

  const reviewMicros = await reviewFixture(stack);
  lines.push(`Gemini review: a five-second local video fixture settled ${reviewMicros} micro-USD from fake usage; uploaded file deleted`);

  stack.providers.fal.inject("queue.submit", { kind: "network_after_accept" });
  const beforeUnknown = stack.providers.fal.jobs.length;
  const beforeUnknownRequests = stack.providers.fal.requests.filter((item) => item.method === "POST").length;
  const unknown = await drive(stack, address, shotEditInput(image, "unknown", 6));
  const unknownRow = (await readStudioLedger(db, address)).rows.find((row) => row.operationId === unknown.result.operationId);
  requireThat(unknown.result.outcome?.outcome === "held" && unknown.result.outcome.reason === "submission_unknown" && unknown.result.operationId !== null && unknown.result.quotedMicros === budgetQuoteFromRate && unknownRow?.provider === "fal" && unknownRow.state === "unknown" && unknownRow.reservedMicros === unknown.result.quotedMicros && stack.providers.fal.jobs.length === beforeUnknown + 1 && stack.providers.fal.requests.filter((item) => item.method === "POST").length === beforeUnknownRequests + 1, `lost fal response did not create one unknown held operation: ${JSON.stringify({ result: unknown.result, unknownRow })}`);
  for (let i = 0; i < 2; i++) {
    await unknown.work.stepMedia(address, unknown.result.actionId, deps.clock.now() + 60_000);
  }
  requireThat(stack.providers.fal.jobs.length === beforeUnknown + 1 && stack.providers.fal.requests.filter((item) => item.method === "POST").length === beforeUnknownRequests + 1, "the unknown fal request was sent again");
  const before = await view<StudioSpendPage>(page, `${api}/spend`);
  requireThat(before.headline.spentMicros > 0 && before.headline.reservedMicros > 0 && before.toSettle.some((item) => item.operationId === unknown.result.operationId), "spent and unknown held amounts are not distinct on Keys & spend");
  const sums = (rows: readonly { spentMicros: number; reservedMicros: number }[]) => rows.reduce((sum, row) => ({ spentMicros: sum.spentMicros + row.spentMicros, reservedMicros: sum.reservedMicros + row.reservedMicros }), { spentMicros: 0, reservedMicros: 0 });
  for (const sum of [sums(before.byStage), sums(before.byCategory)]) requireThat(sum.spentMicros === before.headline.spentMicros && sum.reservedMicros === before.headline.reservedMicros, "stage or category totals differ from the production ledger");
  await visit(page, `${root}/models-spend`, "models-spend");
  const displayedStages = await page.locator("table.by-stage tbody tr").evaluateAll((items) => items.map((row) => Array.from(row.querySelectorAll("th, td")).map((cell) => cell.textContent)));
  requireThat(JSON.stringify(displayedStages) === JSON.stringify(before.byStage.map((row) => [row.label, row.spent, row.reserved])), "displayed stage totals differ from the ledger view");
  const displayedCategories = await page.locator("table.by-category tbody tr").evaluateAll((items) => items.map((row) => Array.from(row.querySelectorAll("th, td")).map((cell) => cell.textContent)));
  requireThat(JSON.stringify(displayedCategories) === JSON.stringify(before.byCategory.map((row) => [row.label, row.spent, row.reserved])), "displayed category totals differ from the ledger view");
  await page.click('button[data-action="settle"]');
  await page.waitForFunction(() => document.querySelector("#spend-status")?.textContent === "Settled 1 run.");
  const after = await view<StudioSpendPage>(page, `${api}/spend`);
  requireThat(after.headline.reservedMicros === 0 && after.headline.spentMicros === before.headline.spentMicros + before.headline.reservedMicros && !after.toSettle.some((item) => item.operationId === unknown.result.operationId), "owner write-off did not move the held amount to spent");
  requireThat(await db.get(legacyAccountBudgetPath(stack.accountId)) === null, "operations created a legacy account budget");
  lines.push("fal: lost response held without a resend; the owner settled its reserved amount by passkey");
  lines.push(`Keys & spend: ${before.headline.spentMicros} spent and ${before.headline.reservedMicros} reserved micro-USD; stage and category totals agree`);

  await visit(page, `${root}/operations`, "operations");
  // The page asks for Activity in its own time zone (web api.ts timeZone). The server defaults to UTC, so an unzoned read names a different day whenever the local day differs from the UTC day.
  const pageZone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const activity = await view<StudioActivityView>(page, `${api}/activity?${new URLSearchParams({ tz: pageZone })}`);
  ledger = await readStudioLedger(db, address);
  const activityRows = await page.locator("table.activity tbody tr").evaluateAll((items) => items.map((row) => Array.from(row.querySelectorAll("th, td")).map((cell) => cell.textContent)));
  requireThat(activity.runs.length === ledger.rows.length && activity.runs.length >= 3 && activity.note === null && JSON.stringify(activityRows) === JSON.stringify(activity.runs.map((item) => [item.what, item.who, item.when, item.cost])), "finished ledger operations are missing from Activity");
  for (const stage of ["sources", "animatic", "takes"]) {
    const current = await view<StudioStageView>(page, `${api}/stages/${stage}`);
    const spent = current.cost.reduce((sum, row) => sum + (row.exact.spentMicros ?? 0), 0);
    const held = current.cost.reduce((sum, row) => sum + row.exact.reservedMicros, 0);
    requireThat(current.costNote === null && current.spend.spentMicros === spent && current.spend.reservedMicros === held, `${stage} does not show all of its finished and held work`);
  }
  lines.push("stages: Sources, Animatic and Takes retain their finished costs without an earlier-work note");
  lines.push(`activity: ${activity.runs.length} runs remain visible after settlement`);
  // The fal flux studies have no fetch-policy row, so each is refused before any send or reservation. They run after the settlement checks above.
  const falFlux: SubmitCount = { jobs: () => stack.providers.fal.jobs.length, posts: () => requestCount(stack.providers.fal.requests, "POST", "/fal-ai/flux/dev") + requestCount(stack.providers.fal.requests, "POST", "/fal-ai/flux/schnell") };
  lines.push(await refuseUnroutedJob(stack, address, { operationClass: "poc-study", unit: { kind: "test", id: "fal-poc" }, stationId: "proof-of-concept", scope: null, draft: STILL_DRAFT, technique: null, pin: { provider: "fal", model: "fal-ai/flux/dev" }, attempt: 1, result: { artifactId: "poc-study/1", type: "poc-study", summary: "Local fal study", inputs: [] } }, falFlux, "result route is not yet verified", "fal.flux is synchronous, and its synchronous route has no request id the vendor documents, so billing cannot bind a send"));
  lines.push(await refuseUnroutedJob(stack, address, { operationClass: "shot-still", unit: { kind: "technique", id: "fal-mark" }, stationId: "sources", scope: null, draft: STILL_DRAFT, technique: "place-the-mark", pin: { provider: "fal", model: "fal-ai/flux/schnell" }, attempt: 1, result: { artifactId: "technique-image/fal-mark/1", type: "source", summary: "Local fal place-the-mark image", inputs: [] } }, falFlux, "result route is not yet verified", "the place-the-mark image on fal.flux is synchronous, and its synchronous route has no request id the vendor documents, so billing cannot bind a send"));
  const kieVideoPolicy = studioFetchPolicy({ provider: "kie", model: "kling-3.0/video", operationClass: "shot-video" }, "kie.video");
  requireThat(kieVideoPolicy === null, "KIE shot-video unexpectedly has a fetch-policy row");
  lines.push("shot-video (KIE kling-3.0/video): no row, not run. It needs an approved start still, and its settlement shares the KIE credit path, which is unproven on the fake here. studioFetchPolicy is null; 0 submits");
  const atlasVideoPolicy = studioFetchPolicy({ provider: "atlasCloud", model: "kwaivgi/kling-v3.0-pro/image-to-video", operationClass: "shot-video" }, "atlas.video");
  requireThat(atlasVideoPolicy === null, "Atlas shot-video unexpectedly has a fetch-policy row");
  const videoRefusal = await refusedAtEnqueue(db, address, { operationClass: "shot-video", unit: { kind: "test", id: "atlas-shot-video" }, stationId: "takes", scope: null, draft: { kind: "video_edit", base: take, instruction: "Move the light", area: null }, technique: null, pin: { provider: "atlasCloud", model: "kwaivgi/kling-v3.0-pro/image-to-video" }, attempt: 1, result: { artifactId: "take/provider-proof-shot-video/1", type: "take", summary: "Local shot video", inputs: [] } });
  lines.push(`shot-video (Atlas Cloud, atlas.video): no row, not run. studioFetchPolicy is null because no Atlas result host is documented. Shot video is not a media job: enqueueStudioMediaJob refused it ("${videoRefusal}") with no route check, send or ledger row; 0 submits`);
  const boardRefusal = await refusedAtEnqueue(db, address, { operationClass: "board-study", unit: { kind: "test", id: "fal-board" }, stationId: "storyboard", scope: null, draft: STILL_DRAFT, technique: null, pin: { provider: "fal", model: "fal-ai/flux/dev" }, attempt: 1, result: { artifactId: "board-study/provider-proof-shot", type: "board-study", summary: "Local board study", inputs: [] } });
  lines.push(`board-study: not run; enqueueStudioMediaJob refused the non-shot fixture before any route check ("${boardRefusal}"); the production has approved board studies`);
  const atlasBoardPolicy = studioFetchPolicy({ provider: "atlasCloud", model: "atlas:black-forest-labs/flux-dev", operationClass: "board-study" }, "atlas.image");
  requireThat(atlasBoardPolicy === null, "Atlas board-study unexpectedly has a fetch-policy row");
  lines.push("board-study (Atlas Cloud, atlas.image): no row, not run. studioFetchPolicy is null because no Atlas result host is documented; 0 sends");
  const external = stack.session.nonLoopbackRequests();
  const refused = stack.local.vendor.refused();
  requireThat(external.length === 0 && refused === 0, `lane proof made non-loopback requests: ${external.join(", ")}; refused vendor requests ${refused}`);
  lines.push(`network: ${external.length} non-loopback requests, ${refused} refused vendor requests`);
  lines.push("limits: an approved fixture still and take exercise edit routing; no video was generated in this proof");
  return lines;
}
