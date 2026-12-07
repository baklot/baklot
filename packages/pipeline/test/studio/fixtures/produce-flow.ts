import { studioCandidate } from "../../../src/hosted/studio/evaluation.ts";
import { checkEditValidity, type EditArtifactRef, type EditPlan, type EditSoundEdit, type EditTimeline, type EditValidityResult } from "../../../../assembly/src/edit-validity.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../../src/hosted/artifact-grants.ts";
import { openStudioCutReview } from "../../../src/hosted/studio/controller.ts";
import { rederiveStudioEditDecision } from "../../../src/hosted/studio/edit-decision.ts";
import { lockStudioIntent, resolveStudioUnits } from "../../../src/hosted/studio/lock.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ArtifactDigest } from "../../../../core/src/domain.ts";
import type { ArtifactRef, EngineGate, Principal } from "../../../../core/src/studio/common.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { SelectionQuote } from "../../../../core/src/provider-selection.ts";
import type { ArtifactStore, StoredArtifact } from "../../../../core/src/ports.ts";
import { createStudioStillTransport } from "../../../../cli/src/studio/still-transport.ts";
import { createAtlasWireFake, type AtlasWireFake } from "../../../../providers/test/wire-fakes/atlas.ts";
import type { FetchFn } from "../../../../providers/src/atlas-client.ts";
import { createFalWireFake, type FalWireFake } from "../../../../providers/test/wire-fakes/fal.ts";
import { syntheticPng } from "../../../../providers/test/wire-fakes/png.ts";
import { MemoryStateDatabase } from "../../../src/hosted/memory-state.ts";
import { currentHostedOperationId, hostedOperationPath, operationInputDigest, type ProviderOperation } from "../../../src/hosted/operation-state.ts";
import { ProductionRepository, type Json, type Lease, type StateDatabase } from "../../../src/hosted/production-state.ts";
import {
  enqueueStudioGateAction,
  finishStudioGateAction,
  loadStudioBindingState,
  openStudioIntentReview,
  openStudioStillRound,
  readStudioLiveReviewBindings,
  readStudioProductionView,
  readStudioWorkflow,
  type StudioBindingState,
  type StudioGateLeaseOptions,
  type StudioWorkflowView,
} from "../../../src/hosted/studio/controller.ts";
import { loadStudioRun, readStudioHead, studioProduction, StudioControllerRefused, type StudioAddress } from "../../../src/hosted/studio/controller-core.ts";
import { readStudioArtifact, writeStudioArtifact, type StudioArtifactWrite } from "../../../src/hosted/studio/artifact-store.ts";
import { AUDIO_UNIT, CUT_UNIT, INTENT_UNIT, shotUnit, studioDigest, type StudioAssertionVerifier, type StudioGenerationRequest, type StudioMediaTransport, type StudioPollResult, type StudioPreparedTransport, type StudioQuoteSource, type StudioRunValue, type StudioSendContext, type StudioSendResult, type StudioStillRenderer, type StudioUnitRef } from "../../../src/hosted/studio/contract.ts";
import { loadStudioReviewState, prepareStudioDecision, recordStudioDecision, type StudioDecisionInput } from "../../../src/hosted/studio/review.ts";
import { enqueueStudioGeneration, executeStudioGeneration, type StudioGenerationRuntime } from "../../../src/hosted/studio/generation.ts";
import { enqueueFundedGeneration, fundBudget } from "../funding.ts";
import { studioArtifactInputDigest } from "../../../src/hosted/studio/graph.ts";
// The controller judges the cut and qc gates from a stage registry that stages/index.ts binds when it loads (rendered-gate-inputs.ts), so a fixture that runs those gates loads it.
import "../../../src/hosted/studio/stages/index.ts";
import { F3_ACCOUNT_ID, F3_OWNER_ID, F3_PRODUCTION_ID, F3_SHOT_IDS, f3ArmingGaps, f3SoundEdit, f3Timeline, seedF3, type F3Seeded, type F3Substitutions } from "./produce-production.ts";

/**
 * Shared drivers of the S10 done-when tests (DISPATCH slice S10). Everything runs through the real engine functions on
 * fixture F3 in MemoryStateDatabase. Stills go through the still transport and the wire fakes; takes through a recording
 * transport; composite stills and takes through a test renderer. Still gate outcomes are supplied by tests;
 * edit validity uses the engine check. No network, no spend.
 */

export const ACCOUNT = F3_ACCOUNT_ID;
export const PRODUCTION = F3_PRODUCTION_ID;
export const ADDRESS: StudioAddress = { accountId: ACCOUNT, productionId: PRODUCTION };
export const CLOCK_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
export const clock = (): number => CLOCK_MS;
// Synthetic owner acts need their actual order even while the runtime clock is fixed for deterministic work.
const fixtureActTimes = new WeakMap<StateDatabase, number>();
export function nextFixtureActTime(db: StateDatabase): number {
  const next = (fixtureActTimes.get(db) ?? CLOCK_MS - 1_000_000) + 1;
  if (next >= CLOCK_MS) throw new Error("fixture exhausted its act-time range");
  fixtureActTimes.set(db, next);
  return next;
}
export const SKEW_MS = 1_000;
export const LEASE_MS = 60_000;
export const OPTIONS: Omit<StudioGateLeaseOptions, "release"> = { clock, maxClockSkewMs: SKEW_MS };
export const CREDENTIAL = "credential-f3-done-when";
export const SYSTEM: Principal = { kind: "system", component: "f3-done-when" };
export const VIEWED = [studioDigest({ viewed: "f3" })];
/** The plan's still resolution: F3's constraints are 320 by 180 at 16:9 (fixture F3). */
export const STILL_PLAN = { aspect: "16:9", width: 320, height: 180 } as const;
export const FLOW_TAKE_FRAMES = 120;

export type PersonPrincipal = Extract<Principal, { readonly kind: "person" }>;
export const person = (accountId: string): PersonPrincipal => ({ kind: "person", accountId });
export const OWNER = person(F3_OWNER_ID);
export const APPROVER = person("f3-approver-1");
export const SCREENER = person("f3-screener");

export const verifier: StudioAssertionVerifier = {
  async verify({ challenge, response }) {
    const named = typeof response === "object" && response !== null && !Array.isArray(response) ? response : {};
    const challengeId = typeof challenge === "object" && challenge !== null && !Array.isArray(challenge) ? challenge["id"] : undefined;
    if (named["challengeId"] !== challengeId || named["credentialId"] !== CREDENTIAL) throw new Error("the assertion names another challenge or an unknown credential");
    return { credentialId: CREDENTIAL };
  },
};

/** The opening an intent review or a cut review shares: the owner and approver may decide, and the viewing digests are fixed. */
export function opening(release: StudioGateRelease, owner: PersonPrincipal = OWNER) {
  return { release, eligibleReviewersByRole: { owner: [owner], approver: [APPROVER] }, viewingDigests: VIEWED, workingDocumentsShown: [] as ArtifactRef[] };
}

/** A still round over the named shots, opened by the owner and approver. */
export function stillOpening(release: StudioGateRelease, shotIds: readonly string[]) {
  return { ...opening(release), shotIds: [...shotIds] };
}

export interface Seeded {
  readonly db: MemoryStateDatabase;
  readonly seeded: F3Seeded;
  readonly release: StudioGateRelease;
}

/** A fresh database with fixture F3 seeded: no intent, no stills, no takes. */
export async function seedWorld(options: { readonly reviewRoute?: "agent" | "human"; readonly ownerAccountId?: string; readonly editorialPolicy?: boolean; readonly unarmed?: readonly string[]; readonly substitutions?: F3Substitutions } = {}): Promise<Seeded> {
  const db = new MemoryStateDatabase();
  const seeded = await seedF3(db, { clock, generatedTakeFrames: FLOW_TAKE_FRAMES, ...(options.reviewRoute === undefined ? {} : { reviewRoute: options.reviewRoute }), ...(options.ownerAccountId === undefined ? {} : { ownerAccountId: options.ownerAccountId }), ...(options.editorialPolicy === undefined ? {} : { editorialPolicy: options.editorialPolicy }), ...(options.substitutions === undefined ? {} : { substitutions: options.substitutions }), ...(options.unarmed === undefined ? {} : { unarmed: options.unarmed }) });
  return { db, seeded, release: seeded.release };
}

/** The production revision, read outside any transaction. */
export async function revisionOf(db: StateDatabase): Promise<number> {
  return (await studioProduction(db, ADDRESS)).revision;
}

/** The run the controller head names, read outside any transaction. */
export async function runOf(db: StateDatabase): Promise<StudioRunValue> {
  const head = await readStudioHead(db, ADDRESS);
  if (head === null) throw new Error("the production has no controller head");
  return loadStudioRun(db, ADDRESS, head);
}

/** The refusal an attempt raised. Any other outcome fails the test, so a refused move is never mistaken for an admitted one. */
export async function refusalOf(attempt: Promise<unknown>): Promise<StudioControllerRefused> {
  let caught: unknown = null;
  try {
    await attempt;
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof StudioControllerRefused)) throw new Error(`expected a refusal, got ${String(caught)}`);
  return caught;
}

/** Claims an action at the revision it was enqueued at. A claim does not move the revision. */
export async function claimAction(db: StateDatabase, actionId: string, revision: number, address: StudioAddress = ADDRESS): Promise<Lease> {
  const lease = await new ProductionRepository(db, address.accountId, { maxClockSkewMs: SKEW_MS, clock }).claim(address.productionId, actionId, revision, "runner", `claim-${actionId}`, LEASE_MS);
  if (lease === null) throw new Error(`${actionId} could not be claimed`);
  return lease;
}

/**
 * One review decision: prepared, its live bindings read beside the artifact fence, then recorded with them (decision 8,
 * L27). A test verifier stands in for the passkey.
 */
export async function decide(db: StateDatabase, release: StudioGateRelease, actor: PersonPrincipal, version: number, parts: Pick<StudioDecisionInput, "decision" | "vector" | "outcome">, address: StudioAddress = ADDRESS, options: { readonly unpriced?: boolean } = {}): Promise<void> {
  const at = nextFixtureActTime(db);
  const actClock = () => at;
  const prepared = await prepareStudioDecision(db, address, { actor, version, ...parts }, { clock: actClock });
  const live = await readStudioLiveReviewBindings(db, address, release, prepared.challengeId);
  await recordStudioDecision(db, address, { challengeId: prepared.challengeId, actor, response: { challengeId: prepared.challengeId, credentialId: CREDENTIAL } }, { verifier, clock: actClock, live });
  if (!options.unpriced) await fundBudget(db, address, prepared.challengeId);
}

/** The version number a decision on the latest review version answers. */
export async function latestVersion(db: StateDatabase): Promise<number> {
  const state = await loadStudioReviewState(db, ADDRESS);
  return (state.head?.nextVersion ?? 1) - 1;
}

export interface GateOutcome {
  readonly result: "pass" | "fail" | "env_blocked";
  readonly instrumentAvailable?: boolean;
  readonly detail?: string;
}

/**
 * One gate action, end to end: enqueued through enqueueStudioGateAction, claimed, and finished. A pass is the default; a
 * test passes another outcome to record a failed or unarmed gate. Returns the evidence id the finish recorded.
 */
export async function runGate(db: StateDatabase, release: StudioGateRelease, unit: StudioUnitRef, gate: EngineGate, authority: "instrument" | "agent", outcome: GateOutcome = { result: "pass" }, address: StudioAddress = ADDRESS): Promise<string> {
  const enqueued = await enqueueStudioGateAction(db, address, { unit, gate, authority }, { ...OPTIONS, release });
  const lease = await claimAction(db, enqueued.action.id, enqueued.production.revision, address);
  const evidenceId = enqueued.action.id;
  await finishStudioGateAction(
    db,
    address,
    { lease, expectedRevision: enqueued.production.revision, outcome: { result: outcome.result, evidenceId, instrumentAvailable: outcome.instrumentAvailable ?? true, detail: outcome.detail ?? "done-when fixture pass" } },
    OPTIONS,
  );
  return evidenceId;
}

/** The intent gates, their approvals, then the intent lock (L34). Every call is the real function. */
export async function lockIntent(db: StateDatabase, release: StudioGateRelease, owner: PersonPrincipal = OWNER, address: StudioAddress = ADDRESS): Promise<void> {
  await runGate(db, release, INTENT_UNIT, "plan", "instrument", undefined, address);
  await runGate(db, release, INTENT_UNIT, "plan", "agent", undefined, address);
  await runGate(db, release, INTENT_UNIT, "board", "instrument", undefined, address);
  await runGate(db, release, INTENT_UNIT, "animatic", "instrument", undefined, address);
  await runGate(db, release, INTENT_UNIT, "greenlight", "instrument", undefined, address);
  const board = await openStudioIntentReview(db, address, "board", opening(release, owner), OPTIONS);
  await decide(db, release, APPROVER, board.version, { decision: { value: "approve" } }, address);
  await runGate(db, release, INTENT_UNIT, "screening", "instrument", undefined, address);
  const screening = await openStudioIntentReview(db, address, "screening", { ...opening(release, owner), eligibleReviewersByRole: { screener: [SCREENER] } }, OPTIONS);
  await decide(db, release, SCREENER, screening.version, { decision: { value: "approve" } }, address);
  await lockStudioIntent(db, address, { ...OPTIONS, release });
}

/** A recording take transport: keeps each request it sent and answers with fixed video bytes. */
export class RecordingTakeTransport {
  readonly prepared: StudioGenerationRequest[] = [];
  readonly sent: StudioGenerationRequest[] = [];

  constructor(readonly fixtureBytes?: Readonly<Record<string, Uint8Array>>) { }

  async prepare(request: StudioGenerationRequest): Promise<StudioPreparedTransport> {
    this.prepared.push(request);
    return {
      operationClass: request.operationClass,
      transport: { endpointId: `${request.provider}.${request.model}`, url: `https://${request.provider}.test.invalid/generate`, method: "POST", bodyDigest: operationInputDigest(request as unknown as Json) },
      handle: request,
    };
  }

  async send(prepared: StudioPreparedTransport): Promise<StudioSendResult> {
    const request = prepared.handle as StudioGenerationRequest;
    this.sent.push(request);
    const bytes = this.fixtureBytes === undefined ? new TextEncoder().encode(`take:${request.shotId}:${this.sent.length}`) : this.fixtureBytes[request.shotId];
    if (bytes === undefined) throw new Error(`no fixture take for ${request.shotId}`);
    return { providerJobId: `take-job-${this.sent.length}`, result: { bytes, mediaType: "video/mp4" } };
  }
}

/** The fal and Atlas wire fakes behind the still transport. Each fake's image bytes are a PNG of the requested size. */
export interface StillFakes {
  readonly fal: FalWireFake;
  readonly atlas: AtlasWireFake;
  readonly transport: StudioMediaTransport;
}

const FAL_KEY = "fake-fal";
const ATLAS_KEY = "fake-atlas";

/** The Atlas price the adapter reads before it submits (the stub cli/test/studio-still-transport.test.ts uses). */
function atlasPriceStub(fake: AtlasWireFake): FetchFn {
  return async (input, init) => {
    if (input.toString().endsWith("/api/v1/model/calculate")) {
      return Response.json({ code: 200, msg: "succeed", data: { price: "0.012", origin_price: "0.012", discount: "100" } });
    }
    return fake.fetch(input, init);
  };
}

export function stillFakes(): StillFakes {
  const fal = createFalWireFake({ apiKey: FAL_KEY, imageBytes: (_path: string, width: number, height: number) => syntheticPng(width, height, "gradient") });
  const atlas = createAtlasWireFake({ imageBytes: (_path: string, width: number, height: number) => syntheticPng(width, height, "gradient") });
  const transport = createStudioStillTransport({
    fal: { apiKey: FAL_KEY, fetch: fal.fetch },
    atlas: { apiKey: ATLAS_KEY, fetch: atlasPriceStub(atlas), pollIntervalMs: 0 },
  });
  return { fal, atlas, transport };
}

/** A local still send (no send context) runs under a spend grant the test supplies. The runtime never makes one: its sends carry a hosted context and run in its hosted scope. */
export type Spend = <T>(run: () => Promise<T>) => Promise<T>;

interface RoutedHandle {
  readonly route: "still" | "take";
  readonly inner: StudioPreparedTransport;
}

/** Sends shot stills through the still transport with the runtime's hosted context, and takes through the recording transport. */
export class RoutedTransport implements StudioMediaTransport {
  readonly takes: RecordingTakeTransport;
  readonly stills: StillFakes;

  constructor(readonly spend: Spend, stills: StillFakes = stillFakes(), takes = new RecordingTakeTransport()) {
    this.stills = stills;
    this.takes = takes;
  }

  async prepare(request: StudioGenerationRequest): Promise<StudioPreparedTransport> {
    if (request.operationClass === "shot-still") {
      const inner = await this.stills.transport.prepare(request);
      const handle: RoutedHandle = { route: "still", inner };
      return { operationClass: request.operationClass, transport: inner.transport, handle };
    }
    const inner = await this.takes.prepare(request);
    const handle: RoutedHandle = { route: "take", inner };
    return { operationClass: request.operationClass, transport: inner.transport, handle };
  }

  async send(prepared: StudioPreparedTransport, context?: StudioSendContext): Promise<StudioSendResult> {
    const routed = prepared.handle as RoutedHandle;
    if (routed.route === "take") return this.takes.send(routed.inner);
    if (context === undefined) return this.spend(() => this.stills.transport.send(routed.inner));
    return this.stills.transport.send(routed.inner, context);
  }

  async poll(context: StudioSendContext & { readonly providerJobId: string }): Promise<StudioPollResult> {
    if (this.stills.transport.poll === undefined) throw new Error("the still transport has no poll route");
    return this.stills.transport.poll(context);
  }
}

/** An in-memory artifact store keyed by the digest of the bytes it holds. The bytes stay readable for the still instrument. */
export class MemoryArtifacts implements ArtifactStore {
  private readonly blobs = new Map<string, { readonly bytes: Uint8Array; readonly mediaType: string }>();

  async put(source: Uint8Array | string, mediaType: string): Promise<StoredArtifact> {
    const bytes = typeof source === "string" ? new TextEncoder().encode(source) : source;
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;
    this.blobs.set(digest, { bytes, mediaType });
    return { digest, mediaType, bytes: bytes.byteLength, path: `memory:${digest}` };
  }

  async get(digest: ArtifactDigest): Promise<StoredArtifact | null> {
    const blob = this.blobs.get(digest);
    return blob === undefined ? null : { digest, mediaType: blob.mediaType, bytes: blob.bytes.byteLength, path: `memory:${digest}` };
  }

  async verify(digest: ArtifactDigest): Promise<boolean> {
    const blob = this.blobs.get(digest);
    return blob !== undefined && `sha256:${createHash("sha256").update(blob.bytes).digest("hex")}` === digest;
  }

  bytesOf(digest: string): { readonly bytes: Uint8Array; readonly mediaType: string } {
    const blob = this.blobs.get(digest);
    if (blob === undefined) throw new Error(`no bytes stored for ${digest}`);
    return blob;
  }
}

/** A test renderer for composite stills and transform takes: a plain PNG at the requested size that attests the frame it was given. */
export const compositeRenderer: StudioStillRenderer = {
  render: async ({ width, height, startFrame }) => ({ bytes: syntheticPng(width, height, "gradient"), mediaType: "image/png", ...(startFrame === null ? {} : { usedStartFrame: startFrame }) }),
};

/** A quote source that prices each candidate by the function given. A candidate the function leaves undefined has no quote. */
export function quotesOf(priceOf: (provider: string, model: string, request: StudioGenerationRequest) => number | undefined, accountId = ACCOUNT): StudioQuoteSource {
  return {
    quote: async ({ candidate, request }): Promise<SelectionQuote | null> => {
      if (!("shotId" in request)) throw new Error("shot fixture cannot quote a media job");
      const price = priceOf(candidate.provider, candidate.model, request);
      if (price === undefined) return null;
      return { provider: candidate.provider, model: candidate.model, ref: `${candidate.provider}/${candidate.model}/${request.shotId}`, accountId, maximumMicroUsd: price, source: "provider_facts", current: true };
    },
  };
}

/**
 * Stills: fal is cheapest for every shot except SH04, where Atlas flux-dev quotes lowest (the selection test). Atlas
 * flux-3 is priced dearer: it renders a 1k long side and cannot make the plan's 320 by 180, so it is not the lowest.
 */
export const STILL_PRICES = (provider: string, model: string, request: StudioGenerationRequest): number | undefined => {
  if (request.operationClass !== "shot-still") return undefined;
  if (provider === "fal") return 40_000;
  if (provider === "atlasCloud") return model.includes("flux-dev") ? (request.shotId === "SH04" ? 30_000 : 70_000) : 90_000;
  return undefined;
};

/** Takes: Oxen is the cheapest of KIE, Atlas and Oxen (the selection test). */
export const TAKE_PRICES = (provider: string, _model: string, request: StudioGenerationRequest): number | undefined => {
  if (request.operationClass !== "shot-video") return undefined;
  if (provider === "kie") return 500_000;
  if (provider === "atlasCloud") return 300_000;
  if (provider === "oxen") return 200_000;
  return undefined;
};

export interface Runtime extends StudioGenerationRuntime {
  readonly routed: RoutedTransport;
  readonly artifacts: MemoryArtifacts;
}

/** The key each wire fake answers to: fal and Atlas use the keys the still transport was built with. No other provider is asked. */
function keyOfProvider(provider: string): string {
  if (provider === "fal") return FAL_KEY;
  if (provider === "atlasCloud") return ATLAS_KEY;
  return "test-key";
}

async function fetchedMedia(fetch: FetchFn, url: string): Promise<{ readonly bytes: Uint8Array; readonly mediaType: string }> {
  const response = await fetch(url);
  return { bytes: new Uint8Array(await response.arrayBuffer()), mediaType: response.headers.get("content-type") ?? "application/octet-stream" };
}

/** The runtime's media broker: a finished still is fetched through the fake that served its job. */
function mediaOf(routed: RoutedTransport, endpointId: string, url: string): Promise<{ readonly bytes: Uint8Array; readonly mediaType: string }> {
  if (endpointId === "fal.flux") return fetchedMedia(routed.stills.fal.fetch, url);
  if (endpointId === "atlas.image") return fetchedMedia(routed.stills.atlas.fetch, url);
  throw new Error(`the produce flow fetches no media from ${endpointId}`);
}

/** The generation runtime for a release, with the routed transport, the test quotes and the test renderer. */
export function runtimeOf(release: StudioGateRelease, spend: Spend, routed: RoutedTransport = new RoutedTransport(spend), accountId = ACCOUNT): Runtime {
  return {
    release,
    transport: routed,
    routed,
    quotes: quotesOf((provider, model, request) => STILL_PRICES(provider, model, request) ?? TAKE_PRICES(provider, model, request), accountId),
    renderer: compositeRenderer,
    artifacts: new MemoryArtifacts(),
    maxClockSkewMs: SKEW_MS,
    clock,
    credentials: { forOperation: async (operation) => keyOfProvider(operation.provider), forRead: async (provider) => keyOfProvider(provider) },
    downloadMedia: (endpointId, url) => mediaOf(routed, endpointId, url),
    pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: null },
  };
}

/** Polls an acknowledged job at most this many more times: the Atlas fake finishes on its third poll. */
const POLL_RESUMES = 5;

/**
 * Enqueues one generation (a still or a take), claims it and executes it. A refused enqueue throws; a test that expects a
 * refusal calls enqueueStudioGeneration itself.
 */
export async function generate(db: StateDatabase, runtime: Runtime, shotId: string, artifact: "shot-still" | "take", address: StudioAddress = ADDRESS, options: { readonly unpriced?: boolean } = {}) {
  const target = { shotId, artifact };
  const enqueueOptions = { release: runtime.release, clock };
  const enqueued = options.unpriced
    ? await enqueueStudioGeneration(db, address, target, enqueueOptions)
    : await enqueueFundedGeneration(db, address, target, enqueueOptions);
  const lease = await claimAction(db, enqueued.actionId, enqueued.production.revision, address);
  let finished = await executeStudioGeneration(db, address, { lease, expectedRevision: enqueued.production.revision }, runtime);
  // An asynchronous still is acknowledged on its first execution and finishes on a later claim, one poll per claim (L46).
  for (let resume = 0; resume < POLL_RESUMES && finished.outcome.outcome === "waiting_provider"; resume += 1) {
    const again = await claimAction(db, enqueued.actionId, finished.production.revision, address);
    finished = await executeStudioGeneration(db, address, { lease: again, expectedRevision: finished.production.revision }, runtime);
  }
  return { enqueued, finished };
}

/** A pass helper must not treat a held generation as a completed artifact. */
export async function requireGenerated(db: StateDatabase, runtime: Runtime, shotId: string, artifact: "shot-still" | "take", address: StudioAddress = ADDRESS): Promise<void> {
  const { finished } = await generate(db, runtime, shotId, artifact, address);
  if (finished.outcome.outcome !== "result") throw new Error(`${shotId} ${artifact} ${finished.outcome.outcome}: ${JSON.stringify(finished.outcome)}`);
}

/** The bytes of a shot's current still candidate (decision L21: each attempt makes its own still), from the runtime's store. */
export async function stillBytesOf(db: StateDatabase, runtime: Runtime, shotId: string, address: StudioAddress = ADDRESS): Promise<{ readonly bytes: Uint8Array; readonly mediaType: string }> {
  const candidate = studioCandidate(await stateOf(db, runtime.release, address), "shot-still", shotId);
  if (!candidate.ok || candidate.digest === null) throw new Error(`${shotId} has no current still: ${candidate.reasons.join("; ")}`);
  return runtime.artifacts.bytesOf(candidate.digest);
}

/** Record a synthetic still result after checking that the candidate exists. */
export async function judgeStillGate(db: StateDatabase, runtime: Runtime, release: StudioGateRelease, shotId: string, address: StudioAddress = ADDRESS, outcome: GateOutcome = { result: "pass", detail: "synthetic still pass" }): Promise<string> {
  await stillBytesOf(db, runtime, shotId, address);
  const result = f3ArmingGaps(release).length === 0 ? outcome : { result: "env_blocked" as const, instrumentAvailable: false, detail: "image control is not armed" };
  return runGate(db, release, shotUnit(shotId), "still", "instrument", result, address);
}

/** Opens a still round over the named shots and records one vector of verdicts on it. */
export async function reviewStills(db: StateDatabase, release: StudioGateRelease, shotIds: readonly string[], verdicts: Readonly<Record<string, "approve" | "reject">>, reason = "The light is wrong.", address: StudioAddress = ADDRESS): Promise<number> {
  const round = await openStudioStillRound(db, address, stillOpening(release, shotIds), OPTIONS);
  await decide(db, release, APPROVER, round.version, {
    vector: shotIds.map((shotId) => (verdicts[shotId] === "reject" ? { shotId, decision: "reject" as const, reason } : { shotId, decision: "approve" as const })),
  }, address);
  return round.version;
}

/** The workflow view under the release, read outside any transaction. */
export async function viewOf(db: StateDatabase, release: StudioGateRelease): Promise<StudioWorkflowView> {
  return readStudioWorkflow(db, ADDRESS, { release });
}

/** The gate statuses of one shot's produce unit, from the view. */
export async function shotGateStatuses(db: StateDatabase, release: StudioGateRelease, shotId: string): Promise<Record<string, string>> {
  const view = await viewOf(db, release);
  const unit = view.graph!.stations.find((station) => station.id === "produce")!.units.find((item) => item.id === shotUnit(shotId).id)!;
  return Object.fromEntries(unit.gates.map((gate) => [gate.id, gate.status]));
}

/** Every produce unit's view by unit id, for a deep-equal check across a change. */
export async function produceUnitViews(db: StateDatabase, release: StudioGateRelease): Promise<Record<string, unknown>> {
  const view = await viewOf(db, release);
  return Object.fromEntries((view.graph?.stations.find((station) => station.id === "produce")?.units ?? []).map((unit) => [unit.id, unit]));
}

/** The operation a logical step's current admission names. */
export async function operationOfStep(db: StateDatabase, logicalStepId: string): Promise<ProviderOperation | null> {
  const id = await currentHostedOperationId(db, ACCOUNT, PRODUCTION, logicalStepId);
  return db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, id));
}

/** The evaluated state the controller reads under a release: its qualified table is the evaluation's (decision L20). */
export async function stateOf(db: StateDatabase, release: StudioGateRelease, address: StudioAddress = ADDRESS): Promise<StudioBindingState> {
  return (await readStudioProductionView(db, address, release)).state;
}

/** The accepted take of each named shot as an artifact ref. Throws when a take is missing. */
export async function takeRefs(db: StateDatabase, shotIds: readonly string[], address: StudioAddress = ADDRESS): Promise<Record<string, ArtifactRef>> {
  const refs: Record<string, ArtifactRef> = {};
  for (const shotId of shotIds) {
    const artifact = await readStudioArtifact(db, { ...address, artifactId: `take/${shotId}/1` });
    if (artifact === null) throw new Error(`${shotId} has no take`);
    refs[shotId] = { artifactId: artifact.revision.artifactId, revision: artifact.revision.revision, digest: artifact.revision.digest };
  }
  return refs;
}

/** Writes one human document revision with no declared inputs, the way F1 and F3 documents are written. */
export async function writeDocument(db: StateDatabase, artifactId: string, type: StudioArtifactWrite["type"], content: Json, summary: string): Promise<void> {
  const current = await readStudioArtifact(db, { ...ADDRESS, artifactId });
  await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId, type, baseRevision: current?.revision.revision ?? null, content, author: OWNER, origin: "human_edit", summary }, { clock });
}

/** A readable summary of a checkEditValidity result, for a cut lock's instrument detail. */
export function editValidityDetail(result: EditValidityResult): { readonly result: "pass" | "fail" | "env_blocked"; readonly instrumentAvailable: boolean; readonly detail: string } {
  if (result.status === "pass") return { result: "pass", instrumentAvailable: true, detail: "edit validity passed" };
  if (result.status === "fail") return { result: "fail", instrumentAvailable: true, detail: result.failures.map((failure) => failure.kind).join("; ") };
  return { result: "env_blocked", instrumentAvailable: false, detail: result.detail };
}

/** A committed synthetic finishing document for the requested type. */
export function committedFixture(type: string): Json {
  const path = new URL(`../../../../../contracts/studio/documents/${type}/valid-sample-ep01-${type}.json`, import.meta.url);
  return JSON.parse(readFileSync(path, "utf8")) as Json;
}

export { AUDIO_UNIT, INTENT_UNIT, shotUnit };

/** Drives every shot to a passed produce unit: a judged still, one approval round, then its take and its two gates, then resolves. */
export async function passAllShots(db: StateDatabase, runtime: Runtime, release: StudioGateRelease, options: { readonly address?: StudioAddress; readonly shotIds?: readonly string[] } = {}): Promise<void> {
  const address = options.address ?? ADDRESS;
  const shotIds = options.shotIds ?? F3_SHOT_IDS;
  for (const shotId of shotIds) {
    await requireGenerated(db, runtime, shotId, "shot-still", address);
    await judgeStillGate(db, runtime, release, shotId, address);
  }
  await reviewStills(db, release, shotIds, Object.fromEntries(shotIds.map((shotId) => [shotId, "approve" as const])), undefined, address);
  for (const shotId of shotIds) {
    await requireGenerated(db, runtime, shotId, "take", address);
    await runGate(db, release, shotUnit(shotId), "technical", "instrument", undefined, address);
    await runGate(db, release, shotUnit(shotId), "review", "agent", undefined, address);
  }
  await resolveStudioUnits(db, address, { ...OPTIONS, release });
}

/** The audio unit's technical and review gates, then the resolve that gives it its outputs. */
export async function passAudio(db: StateDatabase, release: StudioGateRelease, address: StudioAddress = ADDRESS): Promise<void> {
  await runGate(db, release, AUDIO_UNIT, "technical", "instrument", undefined, address);
  await runGate(db, release, AUDIO_UNIT, "review", "agent", undefined, address);
  await resolveStudioUnits(db, address, { ...OPTIONS, release });
}

/** The accepted take of each generated shot, as the edit validity check reads them. */
export function acceptedMap(takes: Readonly<Record<string, ArtifactRef>>): Map<string, EditArtifactRef> {
  return new Map(Object.entries(takes).map(([shotId, ref]) => [shotId, { artifactId: ref.artifactId, revision: ref.revision, digest: ref.digest }] as const));
}

/** Writes the timeline and sound edit over the accepted takes, then derives the edit decision from them (L33). */
export async function writeCut(db: StateDatabase, takes: Readonly<Record<string, ArtifactRef>>): Promise<void> {
  await writeDocument(db, "timeline", "timeline", f3Timeline(takes, FLOW_TAKE_FRAMES), "The F3 timeline over the accepted takes");
  await writeDocument(db, "sound-edit", "sound-edit", f3SoundEdit(FLOW_TAKE_FRAMES), "The F3 sound edit");
  await rederiveStudioEditDecision(db, ADDRESS, { clock });
}

/**
 * A fixture render, recorded with the same source references and graph currency as the real renderer. `bytesDigest` names media a test has
 * stored, so the revision points at real bytes; without it the digest is a fixture's own and nothing is stored under it.
 */
export async function writeFixtureRender(db: StateDatabase, release: StudioGateRelease, artifactId: "cut-proxy" | "program-mix" | "finished-cut", sources: readonly string[], bytesDigest?: string): Promise<void> {
  const state = await stateOf(db, release);
  const inputs = sources.map((source) => {
    const item = state.artifacts.get(source);
    if (item === undefined) throw new Error(`${artifactId} needs ${source}`);
    return { artifactId: source, revision: item.revision, digest: item.digest };
  });
  const binding = studioArtifactInputDigest(state, artifactId);
  if (!binding.ok) throw new Error(`${artifactId} has no current inputs: ${binding.reasons.join("; ")}`);
  const digest = bytesDigest ?? studioDigest({ f3FixtureRender: artifactId, inputDigest: binding.digest });
  await ownMedia(db, digest, artifactId === "program-mix" ? "audio/wav" : "video/mp4");
  const current = await readStudioArtifact(db, { ...ADDRESS, artifactId });
  await writeStudioArtifact(db, {
    lineage: inputs.length ? { from: "sources", refs: inputs } : { from: "no_recording_content" },
    ...ADDRESS, artifactId, type: artifactId, baseRevision: current?.revision.revision ?? null,
    content: null, digest, author: SYSTEM, origin: "transform", inputs, inputDigest: binding.digest,
    summary: `The F3 fixture ${artifactId}`,
  }, { clock });
}

/**
 * The cut lock's two judgements: the instrument's edit validity over the timeline, sound edit and plan (checkEditValidity),
 * then the cut review approved by the approver. The instrument is armed when the release arms its document control.
 */
export async function passCutLock(db: StateDatabase, release: StudioGateRelease, takes: Readonly<Record<string, ArtifactRef>>): Promise<void> {
  await writeFixtureRender(db, release, "cut-proxy", ["edit-decision"]);
  const state = await stateOf(db, release);
  if (!state.plan.ok) throw new Error("the F3 plan does not compile");
  const plan: EditPlan = { fps: state.plan.plan.fps, shots: state.plan.plan.shots.map((shot) => ({ id: shot.id, targetFrames: shot.targetFrames, handleFrames: shot.handleFrames })) };
  const validity = checkEditValidity({ plan, timeline: f3Timeline(takes, FLOW_TAKE_FRAMES) as unknown as EditTimeline, soundEdit: f3SoundEdit(FLOW_TAKE_FRAMES) as unknown as EditSoundEdit, accepted: acceptedMap(takes), armed: f3ArmingGaps(release).length === 0 });
  await runGate(db, release, CUT_UNIT, "cut_lock", "instrument", editValidityDetail(validity));
  const review = await openStudioCutReview(db, ADDRESS, opening(release), { clock });
  await decide(db, release, APPROVER, review.version, { decision: { value: "approve" } });
}

/** The assembly gate, which runs only once cut_lock has passed (L33). */
export async function passAssembly(db: StateDatabase, release: StudioGateRelease): Promise<void> {
  for (const artifactId of ["picture-treatment", "mix", "titles", "captions"] as const) {
    if (await readStudioArtifact(db, { ...ADDRESS, artifactId }) === null) {
      await writeDocument(db, artifactId, artifactId, committedFixture(artifactId), `The F3 fixture ${artifactId}`);
    }
  }
  await writeFixtureRender(db, release, "program-mix", ["edit-decision", "mix"]);
  await writeFixtureRender(db, release, "finished-cut", ["edit-decision", "picture-treatment", "titles", "program-mix"]);
  await runGate(db, release, CUT_UNIT, "assembly", "instrument");
  await runGate(db, release, CUT_UNIT, "assembly", "agent");
}

/** Writes one human document revision with no declared inputs, the way F1 and F3 documents are written. */
export async function writeNamedDocument(db: StateDatabase, artifactId: string, content: Json): Promise<void> {
  const type = artifactId.split("/")[0] as StudioArtifactWrite["type"];
  await writeDocument(db, artifactId, type, content, `The ${artifactId} finishing document`);
}

/** Owns one media digest for the production, as the studio grants do: its owned-artifact record and this production's grant. */
export async function ownMedia(db: StateDatabase, digest: string, mediaType: string): Promise<void> {
  await db.transaction(async (tx) => {
    const owned = await tx.get(hostedArtifactPath(ACCOUNT, digest));
    const grant = await tx.get(hostedArtifactProductionGrantPath(ACCOUNT, digest, PRODUCTION));
    if (owned === null) tx.create(hostedArtifactPath(ACCOUNT, digest), { digest, mediaType, bytes: 4096, verifiedAtMs: CLOCK_MS });
    if (grant === null) tx.create(hostedArtifactProductionGrantPath(ACCOUNT, digest, PRODUCTION), { digest, productionId: PRODUCTION });
  });
}

/** Every shot's still generated and judged by the still instrument, then approved in one round. */
export async function approveAllStills(db: StateDatabase, runtime: Runtime, release: StudioGateRelease): Promise<void> {
  for (const shotId of F3_SHOT_IDS) {
    await generate(db, runtime, shotId, "shot-still");
    await judgeStillGate(db, runtime, release, shotId);
  }
  await reviewStills(db, release, F3_SHOT_IDS, Object.fromEntries(F3_SHOT_IDS.map((shotId) => [shotId, "approve" as const])));
}

/**
 * Writes a new revision of one document as its owner, with the content the edit returns. The edit reads the current
 * content, so a test changes exactly the leaf it names.
 */
export async function editDocument(db: StateDatabase, release: StudioGateRelease, artifactId: string, edit: (content: Record<string, Json>) => Record<string, Json>): Promise<void> {
  const snapshot = (await stateOf(db, release)).artifacts.get(artifactId);
  const content = snapshot?.content;
  if (snapshot === undefined || content === null || content === undefined || Array.isArray(content) || typeof content !== "object") throw new Error(`${artifactId} has no object content`);
  const current = await readStudioArtifact(db, { ...ADDRESS, artifactId });
  const inherited = current?.revision.inputs ?? [];
  await writeStudioArtifact(db, { lineage: inherited.length > 0 ? { from: "sources", refs: [...inherited] } : { from: "human_input" }, ...ADDRESS, artifactId, type: snapshot.type, baseRevision: snapshot.revision, content: edit(content), author: OWNER, origin: "human_edit", summary: `edits ${artifactId}` }, { clock });
}

/** The approved still of a shot, from the evaluated qualified table: its artifact id, or null when it is unavailable. */
export async function approvedOf(db: StateDatabase, release: StudioGateRelease, shotId: string): Promise<string | null> {
  const entry = (await viewOf(db, release)).qualified.get("approved")?.get(shotUnit(shotId).id);
  return entry !== undefined && "artifactId" in entry ? entry.artifactId : null;
}
