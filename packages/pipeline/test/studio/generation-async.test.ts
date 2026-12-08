import type { ArtifactDigest } from "../../../core/src/domain.ts";
import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type { EngineGate, Principal } from "../../../core/src/studio/common.ts";
import type { SelectionQuote } from "../../../core/src/provider-selection.ts";
import type { ArtifactStore, StoredArtifact } from "../../../core/src/ports.ts";
import { paidFetch } from "../../../core/src/spend-authority.ts";
import { syntheticPng } from "../../../providers/test/wire-fakes/png.ts";
import { createStudioVideoTransport } from "../../../cli/src/studio/video-transport.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, ProductionRepository, StateConflict, type Action, type Json, type Lease, type StateDatabase } from "../../src/hosted/production-state.ts";
import { currentHostedOperationId, hostedOperationPath, operationInputDigest, OperationRepository, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { captureProviderPollEvidence } from "../../src/hosted/provider-poll-evidence.ts";
import { reservationPath } from "../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { loadStudioBindingState, openStudioStillRound } from "../../src/hosted/studio/controller.ts";
import { commitStudioTransition, loadStudioRun, readStudioHead, studioProduction, StudioControllerRefused, type StudioAddress } from "../../src/hosted/studio/controller-core.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import {
  AUDIO_UNIT,
  CUT_UNIT,
  INTENT_UNIT,
  shotUnit,
  STUDIO_UNIT_GATES,
  type StudioAttempt,
  type StudioGenerationRequest,
  type StudioMediaTransport,
  type StudioPollResult,
  type StudioPreparedTransport,
  type StudioQuoteSource,
  type StudioRunValue,
  type StudioSendContext,
  type StudioSendResult,
  type StudioStillRenderer,
} from "../../src/hosted/studio/contract.ts";
import { studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { loadStudioReviewState, openStudioReviewVersion, prepareStudioDecision, recordStudioDecision } from "../../src/hosted/studio/review.ts";
import { StudioMediaFetchRefused, type StudioMediaFetchBinding } from "../../src/hosted/studio/media-fetch.ts";
import { executeStudioGeneration, loadStudioGenerationContext, type StudioGenerationClaim, type StudioGenerationRuntime } from "../../src/hosted/studio/generation.ts";
import { studioGenerationRequest } from "../../src/hosted/studio/admission.ts";
import { STUDIO_POLL_UNUSABLE_LIMIT_MS } from "../../src/hosted/studio/poll-limits.ts";
import { unverifiedWriteOffHold } from "../../src/hosted/studio/unverified-write-off.ts";
import { studioShotAttempts } from "../../src/hosted/studio/attempts.ts";
import { STUDIO_RETRY_FORMAT, studioActPaths, studioLastAttempt, studioRetryOffer } from "../../src/hosted/studio/production-authority.ts";
import { readSavedSandPoll } from "../../src/hosted/studio/settlement.ts";
import { enqueueFundedGeneration as enqueueStudioGeneration } from "./funding.ts";
import type { WorkflowBinding, WorkflowEvidence } from "../../src/hosted/workflow-graph.ts";
import { F3_ACCOUNT_ID, F3_OWNER_ID, F3_PRODUCTION_ID, F3_SHOT_IDS, type F3Seeded } from "./fixtures/produce-production.ts";
import { seedF4 } from "./fixtures/take-production.ts";

/**
 * Phase E slice E11a: the asynchronous generation runtime. A take is submitted, its job id is recorded before any poll, each
 * poll is authorized on its own, and the take finishes from what the vendor answers. The vendor is a port-level fake whose
 * requests pass through the real `paidFetch` inside the runtime's hosted scope, so the authorization boundary is the one under
 * test. The fake serves only the requests the boundary lets through. No network, no spend.
 */

const ACCOUNT = F3_ACCOUNT_ID;
const PRODUCTION = F3_PRODUCTION_ID;
const ADDRESS: StudioAddress = { accountId: ACCOUNT, productionId: PRODUCTION };
const CLOCK_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
const NOW = new Date(CLOCK_MS).toISOString();
const clock = () => CLOCK_MS;
const CREDENTIAL = "credential-rev-known";
const KEY = "vendor-key-for-test";
const LEASE_MS = 60_000;
const TAKE_BYTES = new TextEncoder().encode("studio-take-bytes-for-test");
const INTENT_GATES: readonly EngineGate[] = ["plan", "board", "greenlight", "animatic", "screening"];
type PersonPrincipal = Extract<Principal, { readonly kind: "person" }>;
const APPROVER_1: PersonPrincipal = { kind: "person", accountId: "f3-approver-1" };
const APPROVER_2: PersonPrincipal = { kind: "person", accountId: "f3-approver-2" };
const SCREENER: PersonPrincipal = { kind: "person", accountId: "f3-screener" };
const OWNER: PersonPrincipal = { kind: "person", accountId: F3_OWNER_ID };
const REVIEWERS = { owner: [OWNER], approver: [APPROVER_1, APPROVER_2] };
const TAKE = { shotId: "SH02", artifact: "take" } as const;
const STILL = { shotId: "SH02", artifact: "shot-still" } as const;

const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** The vendor routes the runtime is exercised against: KIE `kling-3.0/video` and Atlas image-to-video (catalog facts). */
interface VendorRoute {
  readonly provider: string;
  readonly endpoint: string;
  readonly submit: string;
  readonly poll: (jobId: string) => string;
}
const KIE: VendorRoute = { provider: "kie", endpoint: "kie.video", submit: "https://api.kie.ai/api/v1/jobs/createTask", poll: (jobId) => `https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${jobId}` };
const ATLAS: VendorRoute = { provider: "atlasCloud", endpoint: "atlas.video", submit: "https://api.atlascloud.ai/api/v1/model/generateVideo", poll: (jobId) => `https://api.atlascloud.ai/api/v1/model/prediction/${jobId}` };

/** A vendor fake. It records only the requests it serves: a request the authorization refuses never reaches `fetch`. */
class VendorFake {
  readonly wire: { readonly method: string; readonly url: string }[] = [];
  creates = 0;
  polls = 0;
  /** How many polls answer "running" before the job completes. */
  pendingPolls = 1;
  /** The completed poll answers a vendor failure. */
  failJob = false;
  /** The vendor accepts the create, then the response is lost on the wire. */
  acceptThenFail = false;

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    this.wire.push({ method, url });
    if (method === "POST") {
      this.creates += 1;
      if (this.acceptThenFail) throw new TypeError("network lost after the vendor accepted the job");
      return jsonResponse({ jobId: `job-${this.creates}` });
    }
    this.polls += 1;
    if (this.polls <= this.pendingPolls) return jsonResponse({ state: "running" });
    if (this.failJob) return jsonResponse({ state: "failed", error: "vendor refused the job" });
    return jsonResponse({ state: "done", url: "https://files.test.invalid/take.mp4" });
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

/** The body a prepared request carries. The fake route prepares it, so a missing body is a bug in the route. */
function bodyOf(handle: unknown): string {
  if (typeof handle === "object" && handle !== null && "body" in handle && typeof handle.body === "string") return handle.body;
  throw new Error("the prepared request carries no body");
}

/** The send context's key. Every request of these tests runs with one. */
function keyOf(context: StudioSendContext | undefined): string {
  if (context === undefined) throw new Error("the asynchronous route needs its send context");
  return context.apiKey;
}

/** The job id a create answers with. */
function jobIdOf(value: unknown): string {
  if (typeof value === "object" && value !== null && "jobId" in value && typeof value.jobId === "string") return value.jobId;
  throw new Error("the vendor answered a create without a job id");
}

/** A poll answer: its state, and the vendor's error or result URL when it names one. */
function pollBodyOf(text: string): { readonly state: string; readonly error: string | undefined; readonly url: string | undefined } {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || !("state" in value) || typeof value.state !== "string") throw new Error("the vendor answered a poll without a state");
  const error = "error" in value && typeof value.error === "string" ? value.error : undefined;
  const url = "url" in value && typeof value.url === "string" ? value.url : undefined;
  return { state: value.state, error, url };
}

/** The asynchronous route: `send` makes one paid submit and returns its job; `poll` makes one read of that job. */
class AsyncTransport implements StudioMediaTransport {
  readonly downloads: string[] = [];

  constructor(
    readonly route: VendorRoute,
    readonly vendor: VendorFake,
  ) { }

  async prepare(request: StudioGenerationRequest): Promise<StudioPreparedTransport> {
    const body = JSON.stringify({ model: request.model, prompt: request.prompt, startFrame: request.startFrame?.digest ?? null });
    return { operationClass: request.operationClass, transport: { endpointId: this.route.endpoint, url: this.route.submit, method: "POST", bodyDigest: sha256Hex(body) }, handle: { body } };
  }

  async send(prepared: StudioPreparedTransport, context?: StudioSendContext): Promise<StudioSendResult> {
    const response = await paidFetch(this.route.endpoint, this.route.submit, { method: "POST", headers: { authorization: `Bearer ${keyOf(context)}`, "content-type": "application/json" }, body: bodyOf(prepared.handle) }, this.vendor.fetch);
    return { providerJobId: jobIdOf(await response.json()), pending: true };
  }

  async poll(context: StudioSendContext & { readonly providerJobId: string }): Promise<StudioPollResult> {
    const response = await paidFetch(this.route.endpoint, this.route.poll(context.providerJobId), { method: "GET", headers: { authorization: `Bearer ${context.apiKey}` } }, this.vendor.fetch);
    const text = await response.text();
    const body = pollBodyOf(text);
    const evidence = { httpStatus: response.status, responseBytes: new TextEncoder().encode(text) };
    if (body.state === "running") return { state: "pending" };
    if (body.state === "failed") return { state: "failed", reason: body.error ?? "failed", evidence };
    const media = await context.downloadMedia(this.route.endpoint, body.url ?? "");
    this.downloads.push(body.url ?? "");
    return { state: "result", bytes: media.bytes, mediaType: media.mediaType, evidence };
  }
}

/** The synchronous still route: one paid request returns its bytes, with no job to poll. */
class StillTransport implements StudioMediaTransport {
  async prepare(request: StudioGenerationRequest): Promise<StudioPreparedTransport> {
    return { operationClass: request.operationClass, transport: { endpointId: `${request.provider}.${request.model}`, url: `https://${request.provider}.test.invalid/still`, method: "POST", bodyDigest: operationInputDigest(request as unknown as Json) }, handle: request };
  }

  async send(prepared: StudioPreparedTransport): Promise<StudioSendResult> {
    const request = prepared.handle as StudioGenerationRequest;
    return { providerJobId: null, result: { bytes: syntheticPng(request.width, request.height), mediaType: "image/png" } };
  }
}

/** An in-memory artifact store, keyed by the digest of the bytes it holds. */
class MemoryArtifacts implements ArtifactStore {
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

  async readBytes(digest: string): Promise<Uint8Array> {
    const blob = this.blobs.get(digest);
    if (!blob) throw new Error("missing artifact");
    return blob.bytes;
  }
}

/** A quote that makes one provider the cheapest, so admission chooses it. */
function quotesFavouring(provider: string): StudioQuoteSource {
  return {
    quote: async ({ candidate }): Promise<SelectionQuote | null> => ({
      provider: candidate.provider,
      model: candidate.model,
      ref: `${candidate.provider}/${candidate.model}`,
      accountId: ACCOUNT,
      maximumMicroUsd: candidate.provider === provider ? 80_000 : 100_000,
      source: "provider_facts",
      current: true,
    }),
  };
}

const renderer: StudioStillRenderer = {
  render: async ({ width, height, startFrame }) => ({ bytes: syntheticPng(width, height, "gradient"), mediaType: "image/png", ...(startFrame === null ? {} : { usedStartFrame: startFrame }) }),
};

/** Accepts only a response that names the challenge and the known credential. */
const verifier = {
  async verify({ challenge, response }: { readonly challenge: Json; readonly response: Json }): Promise<{ readonly credentialId: string }> {
    const named = typeof response === "object" && response !== null && !Array.isArray(response) ? response : {};
    const id = typeof challenge === "object" && challenge !== null && !Array.isArray(challenge) ? challenge["id"] : undefined;
    if (named["challengeId"] !== id || named["credentialId"] !== CREDENTIAL) throw new Error("the assertion names another challenge");
    return { credentialId: CREDENTIAL };
  },
};

interface World {
  readonly db: MemoryStateDatabase;
  readonly seeded: F3Seeded;
  readonly artifacts: MemoryArtifacts;
  readonly downloads: string[];
}

function beat(kind: "make" | "challenge" | "resolve") {
  return { kind, worker: "generation-async-fixture", note: "installed by the test", at: NOW };
}

function instrumentEvidence(station: "intent" | "produce", unitId: string, gate: string, binding: WorkflowBinding, authority: "instrument" | "agent", evidenceId: string): WorkflowEvidence {
  return { station, unitId, gate, binding, evidenceId, instrumentAvailable: true, result: "pass", authority, recordedAt: NOW };
}

/** Commits a run the test changes, through the fenced commit and with no action. The production revision does not move. */
async function commitRun(db: StateDatabase, change: (run: StudioRunValue) => StudioRunValue): Promise<void> {
  const production = await studioProduction(db, ADDRESS);
  const head = await readStudioHead(db, ADDRESS);
  if (head === null) throw new Error("the production has no head");
  const run = await loadStudioRun(db, ADDRESS, head);
  await commitStudioTransition(
    db,
    ADDRESS,
    { expectedRevision: production.revision, expectedHead: { sequence: head.sequence, tailDigest: head.tailDigest }, eventId: `test.run:${head.sequence}`, kind: "studio.lock", payload: { test: "install" }, run: change(run) },
    { maxClockSkewMs: 0, clock },
  );
}

async function latestVersion(db: StateDatabase): Promise<number> {
  const state = await loadStudioReviewState(db, ADDRESS);
  return (state.head?.nextVersion ?? 1) - 1;
}

async function decideVector(db: StateDatabase, actor: Principal, vector: readonly { readonly shotId: string; readonly decision: "approve" | "reject"; readonly reason?: string }[]): Promise<void> {
  const version = await latestVersion(db);
  const prepared = await prepareStudioDecision(db, ADDRESS, { actor, version, vector }, { clock });
  await recordStudioDecision(db, ADDRESS, { challengeId: prepared.challengeId, actor, response: { challengeId: prepared.challengeId, credentialId: CREDENTIAL } }, { verifier, clock });
}

async function decideSingle(db: StateDatabase, actor: Principal, value: "approve" | "reject"): Promise<void> {
  const version = await latestVersion(db);
  const prepared = await prepareStudioDecision(db, ADDRESS, { actor, version, decision: { value } }, { clock });
  await recordStudioDecision(db, ADDRESS, { challengeId: prepared.challengeId, actor, response: { challengeId: prepared.challengeId, credentialId: CREDENTIAL } }, { verifier, clock });
}

/** Installs intent as passed and the produce units, as the lock would. The shot units, audio and cut are pending. */
async function installProduce(db: StateDatabase, release: F3Seeded["release"]): Promise<void> {
  const state = await loadStudioBindingState(db, ADDRESS, release);
  const bind = (gate: EngineGate): WorkflowBinding => {
    const result = studioGateBinding(state, INTENT_UNIT, gate);
    if (!result.ok) throw new Error(`no binding for ${gate}: ${result.reasons.join("; ")}`);
    return result.binding;
  };
  const production = await studioProduction(db, ADDRESS);
  await openStudioReviewVersion(db, ADDRESS, { stage: "board", subject: { kind: "production" }, binding: bind("greenlight"), eligibleReviewersByRole: REVIEWERS, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production.revision }, { clock });
  await decideSingle(db, APPROVER_1, "approve");
  await openStudioReviewVersion(db, ADDRESS, { stage: "screening", subject: { kind: "production" }, binding: bind("screening"), eligibleReviewersByRole: { screener: [SCREENER] }, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production.revision }, { clock });
  await decideSingle(db, SCREENER, "approve");

  const evidence: WorkflowEvidence[] = [
    instrumentEvidence("intent", INTENT_UNIT.id, "plan", bind("plan"), "instrument", "ev-intent-plan-instrument"),
    instrumentEvidence("intent", INTENT_UNIT.id, "plan", bind("plan"), "agent", "ev-intent-plan-agent"),
    instrumentEvidence("intent", INTENT_UNIT.id, "board", bind("board"), "instrument", "ev-intent-board"),
    instrumentEvidence("intent", INTENT_UNIT.id, "greenlight", bind("greenlight"), "instrument", "ev-intent-greenlight"),
    instrumentEvidence("intent", INTENT_UNIT.id, "animatic", bind("animatic"), "instrument", "ev-intent-animatic"),
    instrumentEvidence("intent", INTENT_UNIT.id, "screening", bind("screening"), "instrument", "ev-intent-screening"),
  ];
  const passed = Object.fromEntries(INTENT_GATES.map((gate) => [gate, { status: "pass" as const, detail: "installed by the test" }]));
  const outputs = ["production-plan", "board", "animatic"].map((artifactId) => {
    const digest = state.artifacts.get(artifactId)?.digest;
    if (digest === undefined) throw new Error(`F3 has no ${artifactId} to resolve intent to`);
    return digest;
  });
  const intentUnit = { id: INTENT_UNIT.id, outputs, requiredGates: [...INTENT_GATES], beats: [beat("make"), beat("challenge"), beat("resolve")], gates: passed };
  const produceUnits = [
    ...F3_SHOT_IDS.map((shotId) => ({ id: shotUnit(shotId).id, outputs: [], requiredGates: [...STUDIO_UNIT_GATES.shot], beats: [], gates: {} })),
    { id: AUDIO_UNIT.id, outputs: [], requiredGates: [...STUDIO_UNIT_GATES.audio], beats: [], gates: {} },
    { id: CUT_UNIT.id, outputs: [], requiredGates: [...STUDIO_UNIT_GATES.cut], beats: [], gates: {} },
  ];
  await commitRun(db, (run) => ({
    ...run,
    evidence: [...run.evidence, ...evidence],
    run: {
      ...run.run,
      activeStationIndex: 1,
      status: "active",
      updatedAt: NOW,
      stations: [
        { slug: "intent", status: "locked", units: [intentUnit], lockedAt: NOW },
        { slug: "produce", status: "active", units: produceUnits, lockedAt: null },
        { slug: "deliver", status: "pending", units: [], lockedAt: null },
      ],
    },
  }));
}

/** Judges one shot's still: its instrument evidence, then the approver's verdict on the round that judges it. */
async function approveStill(db: StateDatabase, release: F3Seeded["release"], shotId: string): Promise<void> {
  const state = await loadStudioBindingState(db, ADDRESS, release);
  const stillGate = studioGateBinding(state, shotUnit(shotId), "still");
  if (!stillGate.ok) throw new Error(`no still binding for ${shotId}: ${stillGate.reasons.join("; ")}`);
  const binding = stillGate.binding;
  await commitRun(db, (run) => ({
    ...run,
    evidence: [...run.evidence, instrumentEvidence("produce", shotUnit(shotId).id, "still", binding, "instrument", `ev-still-${shotId}`)],
    run: {
      ...run.run,
      stations: run.run.stations.map((station) =>
        station.slug !== "produce"
          ? station
          : { ...station, units: station.units.map((unit) => (unit.id === shotUnit(shotId).id ? { ...unit, gates: { ...unit.gates, still: { status: "pass" as const, detail: "installed by the test" } } } : unit)) },
      ),
    },
  }));
  await openStudioStillRound(db, ADDRESS, { release, shotIds: [shotId], eligibleReviewersByRole: REVIEWERS, viewingDigests: [], workingDocumentsShown: [] }, { clock });
  await decideVector(db, APPROVER_1, [{ shotId, decision: "approve" }]);
}

function runtimeFor(w: World, transport: StudioMediaTransport, cheapest: string): StudioGenerationRuntime {
  return {
    release: w.seeded.release,
    transport,
    quotes: quotesFavouring(cheapest),
    renderer,
    artifacts: w.artifacts,
    credentials: { forOperation: async () => KEY, forRead: async () => KEY },
    downloadMedia: async (endpointId, url) => {
      w.downloads.push(`${endpointId} ${url}`);
      return { bytes: TAKE_BYTES, mediaType: "video/mp4" };
    },
    pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: null },
    maxClockSkewMs: 0,
    clock,
  };
}

/** A production with SH02's still generated and approved, on fixture F4 (5 s takes, which the Atlas minimum admits). */
async function approvedWorld(): Promise<World> {
  const db = new MemoryStateDatabase();
  const seeded = await seedF4(db, { clock });
  await installProduce(db, seeded.release);
  const artifacts = new MemoryArtifacts();
  const w: World = { db, seeded, artifacts, downloads: [] };
  const still = await enqueueStudioGeneration(db, ADDRESS, STILL, { release: seeded.release, clock });
  await executeStudioGeneration(db, ADDRESS, await claim(db, still.actionId, still.production.revision), runtimeFor(w, new StillTransport(), "fal"));
  await approveStill(db, seeded.release, "SH02");
  return w;
}

/** Claims an enqueued action at the production revision the enqueue left. A claim does not move the revision. */
async function claim(db: StateDatabase, actionId: string, revision: number): Promise<StudioGenerationClaim> {
  const lease: Lease | null = await new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: 0, clock }).claim(PRODUCTION, actionId, revision, "worker", `claim-${actionId}`, LEASE_MS);
  if (lease === null) throw new Error(`claim of ${actionId} failed`);
  return { lease, expectedRevision: revision };
}

async function attemptsOf(db: StateDatabase): Promise<readonly StudioAttempt[]> {
  const head = await readStudioHead(db, ADDRESS);
  if (head === null) throw new Error("the production has no head");
  return (await loadStudioRun(db, ADDRESS, head)).attempts ?? [];
}

async function takesOf(db: StateDatabase): Promise<readonly StudioAttempt[]> {
  return (await attemptsOf(db)).filter((attempt) => attempt.kind === "take");
}

async function operationOf(db: StateDatabase, logicalStepId: string): Promise<ProviderOperation | null> {
  const id = await currentHostedOperationId(db, ACCOUNT, PRODUCTION, logicalStepId);
  return db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, id));
}

async function actionOf(db: StateDatabase, actionId: string): Promise<Action | null> {
  return db.get<Action>(hostedActionPath(ACCOUNT, actionId));
}

async function refusalOf(attempt: Promise<unknown>): Promise<StudioControllerRefused> {
  try {
    await attempt;
  } catch (error) {
    if (error instanceof StudioControllerRefused) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

/** Enqueues the take of SH02 and returns its action. */
async function enqueueTake(w: World) {
  return enqueueStudioGeneration(w.db, ADDRESS, TAKE, { release: w.seeded.release, clock });
}

describe("the asynchronous take: submit, acknowledgement, poll and finish (E11a, L46 to L48)", () => {
  test("a KIE take: execute waits with one createTask and one pending recordInfo, the job id is recorded before the poll, and a fresh claim finishes it with no second createTask", async () => {
    const w = await approvedWorld();
    const vendor = new VendorFake();
    const transport = new AsyncTransport(KIE, vendor);
    const take = await enqueueTake(w);
    expect(take.payload.operationClass).toBe("shot-video");

    const first = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtimeFor(w, transport, "kie"));
    expect(first.outcome).toMatchObject({ outcome: "waiting_provider" });
    expect(first.production.revision).toBe(take.production.revision);
    expect(vendor.wire.map((request) => request.method)).toEqual(["POST", "GET"]);
    expect(vendor.creates).toBe(1);
    expect(vendor.polls).toBe(1);
    expect(vendor.wire[1]!.url).toBe(KIE.poll("job-1"));

    const acknowledged = await operationOf(w.db, "shot/SH02/take/1");
    expect(acknowledged).toMatchObject({ operationClass: "shot-video", provider: "kie", model: "kling-3.0/video", state: "acknowledged", providerJobId: "job-1" });
    expect((await actionOf(w.db, take.actionId))!.status).toBe("pending");
    expect(await takesOf(w.db)).toHaveLength(0);

    const second = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtimeFor(w, transport, "kie"));
    expect(second.outcome).toMatchObject({ outcome: "result", artifactId: "take/SH02/1" });
    expect(vendor.creates).toBe(1);
    expect(vendor.polls).toBe(2);
    expect(w.downloads).toEqual(["kie.video https://files.test.invalid/take.mp4"]);

    const artifact = await readStudioArtifact(w.db, { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "take/SH02/1" });
    expect(artifact!.revision.origin).toBe("generation");
    expect(artifact!.revision.generator).toMatchObject({ provider: "kie", model: "kling-3.0/video" });
    expect((await operationOf(w.db, "shot/SH02/take/1"))!.state).toBe("result_ready");
    const takes = await takesOf(w.db);
    expect(takes).toHaveLength(1);
    expect(takes[0]).toMatchObject({ outcome: "result", operationId: acknowledged!.id });
  });

  test("a legacy acknowledged operation resumes a poll using its stored parent action class", async () => {
    const w = await approvedWorld();
    const vendor = new VendorFake();
    const take = await enqueueTake(w);
    const first = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtimeFor(w, new AsyncTransport(KIE, vendor), "kie"));
    expect(first.outcome).toMatchObject({ outcome: "waiting_provider" });
    const operation = await operationOf(w.db, "shot/SH02/take/1");
    if (operation === null) throw new Error("missing acknowledged operation");
    const legacy = { ...operation };
    delete legacy.operationClass;
    await w.db.transaction(async (tx) => tx.set(hostedOperationPath(ACCOUNT, operation.id), legacy));
    const classes: string[] = [];
    class RecordingPoll extends AsyncTransport {
      override poll(context: StudioSendContext & { readonly providerJobId: string }): Promise<StudioPollResult> {
        classes.push(context.operation.operationClass);
        return super.poll(context);
      }
    }
    const second = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtimeFor(w, new RecordingPoll(KIE, vendor), "kie"));
    expect(second.outcome).toMatchObject({ outcome: "result", artifactId: "take/SH02/1" });
    expect(classes).toEqual(["shot-video"]);
    expect(vendor.creates).toBe(1);
    expect(vendor.polls).toBe(2);
  });

  test("a stored operation whose class differs from its action is refused before polling", async () => {
    const w = await approvedWorld();
    const vendor = new VendorFake();
    const take = await enqueueTake(w);
    const first = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtimeFor(w, new AsyncTransport(KIE, vendor), "kie"));
    expect(first.outcome).toMatchObject({ outcome: "waiting_provider" });
    const operation = await operationOf(w.db, "shot/SH02/take/1");
    if (operation === null) throw new Error("missing acknowledged operation");
    await w.db.transaction(async (tx) => tx.set(hostedOperationPath(ACCOUNT, operation.id), { ...operation, operationClass: "shot-still" }));
    const error = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtimeFor(w, new AsyncTransport(KIE, vendor), "kie")).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(StateConflict);
    expect((error as Error).message).toBe("studio operation class does not match its action");
    expect(vendor.creates).toBe(1);
    expect(vendor.polls).toBe(1);
  });

  for (const wrongEndpoint of [false, true]) {
    test(`a ${wrongEndpoint ? "mismatched endpoint" : "broker refusal"} holds a take when the transport wraps the error`, async () => {
      const w = await approvedWorld();
      const vendor = new VendorFake();
      const bindings: StudioMediaFetchBinding[] = [];
      class WrappedDownload extends AsyncTransport {
        override async poll(context: StudioSendContext & { readonly providerJobId: string }): Promise<StudioPollResult> {
          await paidFetch(KIE.endpoint, KIE.poll(context.providerJobId), { method: "GET" }, this.vendor.fetch);
          try {
            await context.downloadMedia(wrongEndpoint ? "atlas.video" : KIE.endpoint, "https://files.test.invalid/take.mp4");
          } catch {
            return { state: "failed", reason: "transport wrapped the download error", evidence: null };
          }
          throw new Error("the download should have been refused");
        }
      }
      const take = await enqueueTake(w);
      const runtime: StudioGenerationRuntime = {
        ...runtimeFor(w, new WrappedDownload(KIE, vendor), "kie"),
        downloadMedia: async (_endpoint, _url, binding) => { bindings.push(binding); throw new StudioMediaFetchRefused("This result host is unavailable."); },
      };
      const finished = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtime);
      const operation = await operationOf(w.db, "shot/SH02/take/1");
      expect(finished.outcome).toMatchObject({ outcome: "held", reason: "route_unavailable" });
      expect(operation).toMatchObject({ state: "acknowledged", resultDigest: null });
      expect((await actionOf(w.db, take.actionId))?.status).toBe("succeeded");
      if (wrongEndpoint) expect(bindings).toEqual([]);
      else expect(bindings).toEqual([{ operationId: operation!.id, operationClass: "shot-video", provider: "kie", model: "kling-3.0/video", leaseExpiresAtMs: CLOCK_MS + LEASE_MS }]);
      expect(vendor.creates).toBe(1);
      expect(vendor.polls).toBe(1);
    });
  }

  test("the send and the poll of an operation both carry the production's account id in their context", async () => {
    const w = await approvedWorld();
    const vendor = new VendorFake();
    const contexts: { readonly kind: "send" | "poll"; readonly accountId: string | undefined }[] = [];
    class RecordingTransport extends AsyncTransport {
      override async send(prepared: StudioPreparedTransport, context?: StudioSendContext): Promise<StudioSendResult> {
        contexts.push({ kind: "send", accountId: context?.accountId });
        return super.send(prepared, context);
      }
      override poll(context: StudioSendContext & { readonly providerJobId: string }): Promise<StudioPollResult> {
        contexts.push({ kind: "poll", accountId: context.accountId });
        return super.poll(context);
      }
    }
    const take = await enqueueTake(w);

    const first = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtimeFor(w, new RecordingTransport(KIE, vendor), "kie"));
    expect(first.outcome).toMatchObject({ outcome: "waiting_provider" });
    expect(contexts.map((context) => context.kind)).toEqual(["send", "poll"]);
    expect(contexts.map((context) => context.accountId)).toEqual([ACCOUNT, ACCOUNT]);
  });

  test("an Atlas take: the same path against generateVideo and prediction, one submit and polls by job id only", async () => {
    const w = await approvedWorld();
    const vendor = new VendorFake();
    const transport = new AsyncTransport(ATLAS, vendor);
    const take = await enqueueTake(w);

    const first = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtimeFor(w, transport, "atlasCloud"));
    expect(first.outcome).toMatchObject({ outcome: "waiting_provider" });
    expect(vendor.creates).toBe(1);
    expect(await operationOf(w.db, "shot/SH02/take/1")).toMatchObject({ provider: "atlasCloud", state: "acknowledged", providerJobId: "job-1" });

    const second = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtimeFor(w, transport, "atlasCloud"));
    expect(second.outcome).toMatchObject({ outcome: "result", artifactId: "take/SH02/1" });
    expect(vendor.wire.map((request) => `${request.method} ${request.url}`)).toEqual([`POST ${ATLAS.submit}`, `GET ${ATLAS.poll("job-1")}`, `GET ${ATLAS.poll("job-1")}`]);
    expect((await readStudioArtifact(w.db, { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "take/SH02/1" }))!.revision.generator).toMatchObject({ provider: "atlasCloud" });
  });

  test("a transport that calls paidFetch twice in one send: the second is refused, nothing else is sent, and the operation is unknown", async () => {
    const w = await approvedWorld();
    const vendor = new VendorFake();
    class TwoRequests extends AsyncTransport {
      override async send(prepared: StudioPreparedTransport, context?: StudioSendContext): Promise<StudioSendResult> {
        await paidFetch(KIE.endpoint, KIE.submit, { method: "POST", headers: { authorization: `Bearer ${keyOf(context)}` }, body: bodyOf(prepared.handle) }, vendor.fetch);
        await paidFetch(KIE.endpoint, KIE.poll("job-1"), { method: "GET" }, vendor.fetch);
        throw new Error("unreachable: the second request is refused");
      }
    }
    const take = await enqueueTake(w);

    const finished = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtimeFor(w, new TwoRequests(KIE, vendor), "kie"));
    expect(finished.outcome).toMatchObject({ outcome: "failed", reason: expect.stringContaining("hosted operation permit missing or already consumed") });
    expect(vendor.wire).toEqual([{ method: "POST", url: KIE.submit }]);
    expect(vendor.polls).toBe(0);
    expect((await operationOf(w.db, "shot/SH02/take/1"))!.state).toBe("unknown");
    expect((await actionOf(w.db, take.actionId))!.status).toBe("failed");
  });

  test("a poll URL other than the acknowledged job's is refused by authorizePoll, and the fake records no request", async () => {
    const w = await approvedWorld();
    const vendor = new VendorFake();
    const take = await enqueueTake(w);
    await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtimeFor(w, new AsyncTransport(KIE, vendor), "kie"));
    const requestsBefore = vendor.wire.length;

    class OtherJob extends AsyncTransport {
      override poll(context: StudioSendContext & { readonly providerJobId: string }): Promise<StudioPollResult> {
        return super.poll({ ...context, providerJobId: "job-other" });
      }
    }
    const refusal: unknown = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtimeFor(w, new OtherJob(KIE, vendor), "kie")).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(StateConflict);
    expect(refusal).toMatchObject({ message: "poll transport binding conflict" });
    expect(vendor.wire).toHaveLength(requestsBefore);
    expect(vendor.wire.some((request) => request.url.includes("job-other"))).toBe(false);
    expect((await operationOf(w.db, "shot/SH02/take/1"))!.state).toBe("acknowledged");
  });

  test("fault network_after_accept on createTask: the operation is unknown, the action failed, one attempt counted, no second createTask, and the shot refuses submission_unknown naming the operation", async () => {
    const w = await approvedWorld();
    const vendor = new VendorFake();
    vendor.acceptThenFail = true;
    const take = await enqueueTake(w);

    const finished = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtimeFor(w, new AsyncTransport(KIE, vendor), "kie"));
    expect(finished.outcome).toMatchObject({ outcome: "failed" });
    const unknown = await operationOf(w.db, "shot/SH02/take/1");
    expect(unknown!.state).toBe("unknown");
    expect((await actionOf(w.db, take.actionId))!.status).toBe("failed");
    expect(await takesOf(w.db)).toHaveLength(1);
    expect(vendor.creates).toBe(1);

    const refusal = await refusalOf(enqueueTake(w));
    expect(refusal.reasons).toContain("submission_unknown");
    expect(refusal.message).toContain(unknown!.id);
    expect(vendor.creates).toBe(1);
  });

  test("a read that fails after acknowledgement waits; a fresh claim polls the same job id and sends nothing again", async () => {
    const w = await approvedWorld();
    const vendor = new VendorFake();
    class FlakyRead extends AsyncTransport {
      failNext = true;
      override async poll(context: StudioSendContext & { readonly providerJobId: string }): Promise<StudioPollResult> {
        if (this.failNext) {
          this.failNext = false;
          throw new Error("socket reset while reading the job");
        }
        return super.poll(context);
      }
    }
    vendor.pendingPolls = 0;
    const take = await enqueueTake(w);
    const transport = new FlakyRead(KIE, vendor);

    const first = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtimeFor(w, transport, "kie"));
    expect(first.outcome).toMatchObject({ outcome: "waiting_provider" });
    expect((await actionOf(w.db, take.actionId))!.status).toBe("pending");
    expect(vendor.creates).toBe(1);

    const second = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtimeFor(w, transport, "kie"));
    expect(second.outcome).toMatchObject({ outcome: "result" });
    expect(vendor.creates).toBe(1);
    expect(vendor.wire.filter((request) => request.method === "POST")).toHaveLength(1);
    expect(vendor.wire.filter((request) => request.url === KIE.poll("job-1"))).toHaveLength(1);
  });

  test("a vendor failure: the action failed, the attempt failed, the operation stays acknowledged with its reservation held, and the response is kept as evidence", async () => {
    const w = await approvedWorld();
    const vendor = new VendorFake();
    vendor.pendingPolls = 0;
    vendor.failJob = true;
    const take = await enqueueTake(w);

    const finished = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtimeFor(w, new AsyncTransport(KIE, vendor), "kie"));
    expect(finished.outcome).toMatchObject({ outcome: "failed", reason: "vendor refused the job" });
    expect((await actionOf(w.db, take.actionId))!.status).toBe("failed");
    expect(await takesOf(w.db)).toMatchObject([{ outcome: "failed", n: 1 }]);
    expect((await operationOf(w.db, "shot/SH02/take/1"))!.state).toBe("acknowledged");
    const evidence = `sha256:${sha256Hex(JSON.stringify({ state: "failed", error: "vendor refused the job" }))}` as ArtifactDigest;
    expect(await w.artifacts.get(evidence)).not.toBeNull();
    expect(vendor.creates).toBe(1);
  });
});

test("a resumed Sand result does not re-sign its expired input", async () => {
  const w = await approvedWorld();
  const vendor = new VendorFake();
  const take = await enqueueTake(w);
  const first = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtimeFor(w, new AsyncTransport(KIE, vendor), "kie"));
  expect(first.outcome).toMatchObject({ outcome: "waiting_provider" });
  const original = await operationOf(w.db, "shot/SH02/take/1");
  if (!original || !take.payload.startFrame) throw new Error("missing operation or frame");
  const loaded = await loadStudioGenerationContext(w.db, ADDRESS, w.seeded.release);
  const request = studioGenerationRequest({ state: loaded.state, shotId: "SH02", operationClass: "shot-video", model: { provider: "sand", model: "magi-2" }, steering: [], startFrame: take.payload.startFrame });
  await w.db.transaction(async (tx) => {
    tx.set(hostedOperationPath(ACCOUNT, original.id), { ...original, provider: "sand", model: "magi-2", endpointId: "sand.video", requestDigest: operationInputDigest(request as unknown as Json) });
    tx.set(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, "sand")}`, { schema: 1, state: "active", revision: original.credentialRevision });
  });
  const bound = await operationOf(w.db, "shot/SH02/take/1");
  if (!bound?.providerJobId) throw new Error("missing acknowledged Sand job");
  const earlier = new TextEncoder().encode(JSON.stringify({ status: "succeeded", content: { video_url: "https://files.example/older-result.mp4" }, id: bound.providerJobId }));
  await captureProviderPollEvidence({ db: w.db, store: w.artifacts, accountId: ACCOUNT, operation: bound, providerJobId: bound.providerJobId, httpStatus: 200, responseBytes: earlier });
  let preparations = 0;
  const transport: StudioMediaTransport = {
    async prepare() { preparations++; throw new Error("expired input must not be re-signed"); },
    async send() { throw new Error("must not resubmit"); },
    async poll(context) {
      const response = await paidFetch("sand.video.poll", `https://api.sand.ai/compatible/ark/api/v3/contents/generations/tasks/${context.providerJobId}`, { method: "GET" }, async () => Response.json({ id: context.providerJobId, status: "succeeded", content: { video_url: "https://files.example/result.mp4" } }));
      return { state: "result", bytes: TAKE_BYTES, mediaType: "video/mp4", evidence: { httpStatus: response.status, responseBytes: new Uint8Array(await response.arrayBuffer()) } };
    },
  };
  const done = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), { ...runtimeFor(w, transport, "sand"), readPollEvidence: (digest) => w.artifacts.readBytes(digest) });
  expect(done.outcome).toMatchObject({ outcome: "result", artifactId: "take/SH02/1" });
  expect(preparations).toBe(0);
  expect((await operationOf(w.db, "shot/SH02/take/1"))?.state).toBe("result_ready");
});

test("a persisted Sand terminal receipt resumes without another conflicting poll", async () => {
  const w = await approvedWorld();
  const vendor = new VendorFake();
  const take = await enqueueTake(w);
  await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtimeFor(w, new AsyncTransport(KIE, vendor), "kie"));
  const original = await operationOf(w.db, "shot/SH02/take/1");
  if (!original || !take.payload.startFrame) throw new Error("missing operation or frame");
  const loaded = await loadStudioGenerationContext(w.db, ADDRESS, w.seeded.release);
  const request = studioGenerationRequest({ state: loaded.state, shotId: "SH02", operationClass: "shot-video", model: { provider: "sand", model: "magi-2" }, steering: [], startFrame: take.payload.startFrame });
  const operation: ProviderOperation = { ...original, provider: "sand", model: "magi-2", endpointId: "sand.video", requestDigest: operationInputDigest(request as unknown as Json) };
  await w.db.transaction(async (tx) => {
    tx.set(hostedOperationPath(ACCOUNT, operation.id), operation);
    tx.set(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, "sand")}`, { schema: 1, state: "active", revision: operation.credentialRevision });
  });
  const receipt = new TextEncoder().encode(JSON.stringify({ id: operation.providerJobId, status: "failed" }));
  await captureProviderPollEvidence({ db: w.db, store: w.artifacts, accountId: ACCOUNT, operation, providerJobId: operation.providerJobId!, httpStatus: 200, responseBytes: receipt });
  expect(await readSavedSandPoll(w.db, ACCOUNT, operation, async () => new Uint8Array([0]))).toEqual({ kind: "invalid" });
  expect(await readSavedSandPoll(w.db, ACCOUNT, operation, async () => { throw new Error("storage temporarily unavailable"); })).toEqual({ kind: "unavailable" });
  expect(await readSavedSandPoll(w.db, "other-account", operation, (digest) => w.artifacts.readBytes(digest))).toEqual({ kind: "absent" });
  expect(await readSavedSandPoll(w.db, ACCOUNT, { ...operation, credentialRevision: operation.credentialRevision + 1 }, (digest) => w.artifacts.readBytes(digest))).toEqual({ kind: "invalid" });
  expect(await readSavedSandPoll(w.db, ACCOUNT, { ...operation, providerJobId: "other-job" }, (digest) => w.artifacts.readBytes(digest))).toEqual({ kind: "invalid" });
  let polls = 0;
  const transport: StudioMediaTransport = {
    async prepare() { throw new Error("must not prepare"); },
    async send() { throw new Error("must not submit"); },
    async poll(context) {
      polls++;
      const response = await paidFetch("sand.video.poll", `https://api.sand.ai/compatible/ark/api/v3/contents/generations/tasks/${context.providerJobId}`, { method: "GET" }, async () => Response.json({ status: "failed", id: context.providerJobId }));
      return { state: "failed", reason: "failed", evidence: { httpStatus: response.status, responseBytes: new Uint8Array(await response.arrayBuffer()) } };
    },
  };
  const runtime = { ...runtimeFor(w, transport, "sand"), readPollEvidence: (digest: string) => w.artifacts.readBytes(digest) };
  const done = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtime);
  expect(done.outcome).toMatchObject({ outcome: "held", reason: "submission_unknown", route: "A" });
  expect(polls).toBe(0);
  expect((await operationOf(w.db, "shot/SH02/take/1"))?.state).toBe("acknowledged");

  const operations = new OperationRepository(w.db, ACCOUNT, { clock, maxClockSkewMs: 0, authority: {
    quote: async () => { throw new Error("unexpected quote"); }, dispatch: async () => {}, cost: async () => { throw new Error("unexpected cost"); },
  } });
  await operations.writeOffOperation({ operationId: operation.id, evidenceDigest: "synthetic-owner-write-off", states: ["acknowledged"], basis: "owner_unverified" });
  const after = await loadStudioGenerationContext(w.db, ADDRESS, w.seeded.release);
  const digest = studioShotAttempts({ state: after.state, run: after.run, review: after.review, policy: after.state.policy, shotId: "SH02" }).take.inputDigest;
  const offer = studioRetryOffer(after.run, "SH02", "take", digest);
  const previous = studioLastAttempt(after.run, "SH02", "take");
  if (!offer || !previous || digest === null) throw new Error("retry was not offered");
  await w.db.transaction(async (tx) => tx.create(studioActPaths.retry(ADDRESS, offer.retryId), {
    format: STUDIO_RETRY_FORMAT, id: offer.retryId, productionId: PRODUCTION, stageId: "takes", shotId: "SH02", kind: "take",
    heldAt: previous.attempt.at, tries: previous.tries, inputDigest: digest, actor: OWNER, createdAt: NOW,
  }));
  const retry = await enqueueStudioGeneration(w.db, ADDRESS, { ...TAKE, authority: { kind: "retry", stageId: "takes", retryId: offer.retryId } }, { release: w.seeded.release, clock });
  expect(retry.payload).toMatchObject({ attempt: 2, logicalStepId: "shot/SH02/take/2", expectedOrdinal: 0, startFrame: take.payload.startFrame });
  const nextVendor = new VendorFake();
  const next = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, retry.actionId, retry.production.revision), runtimeFor(w, new AsyncTransport(KIE, nextVendor), "kie"));
  expect(next.outcome).toMatchObject({ outcome: "waiting_provider" });
  expect(nextVendor.creates).toBe(1);
});

test("an oversized Sand poll past the deadline becomes an owner-resolvable hold", async () => {
  const w = await approvedWorld();
  const vendor = new VendorFake();
  const take = await enqueueTake(w);
  await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtimeFor(w, new AsyncTransport(KIE, vendor), "kie"));
  const original = await operationOf(w.db, "shot/SH02/take/1");
  if (!original || !take.payload.startFrame) throw new Error("missing operation or frame");
  const loaded = await loadStudioGenerationContext(w.db, ADDRESS, w.seeded.release);
  const request = studioGenerationRequest({ state: loaded.state, shotId: "SH02", operationClass: "shot-video", model: { provider: "sand", model: "magi-2" }, steering: [], startFrame: take.payload.startFrame });
  await w.db.transaction(async (tx) => {
    tx.set(hostedOperationPath(ACCOUNT, original.id), { ...original, provider: "sand", model: "magi-2", endpointId: "sand.video", createdAtMs: CLOCK_MS - STUDIO_POLL_UNUSABLE_LIMIT_MS, requestDigest: operationInputDigest(request as unknown as Json) });
    tx.set(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, "sand")}`, { schema: 1, state: "active", revision: original.credentialRevision });
  });
  let chunksRead = 0;
  const transport = createStudioVideoTransport({
    sand: { fetch: async () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksRead++;
        if (chunksRead <= 40) controller.enqueue(new Uint8Array(65_536).fill(120));
        else controller.close();
      },
    }), { status: 200 }) },
    publishStartFrame: async () => { throw new Error("must not re-sign"); },
  });
  const done = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), runtimeFor(w, transport, "sand"));
  expect(done.outcome).toMatchObject({ outcome: "held", reason: "submission_unknown", route: "C" });
  const operation = await operationOf(w.db, "shot/SH02/take/1");
  const action = await actionOf(w.db, take.actionId);
  expect(operation).toMatchObject({ state: "acknowledged" });
  expect(operation && unverifiedWriteOffHold(operation, action, CLOCK_MS)).toMatchObject({ route: "C" });
  expect(await w.db.get(reservationPath(ACCOUNT, original.id))).toMatchObject({ status: "reserved", actualMicros: null });
  expect(chunksRead).toBeLessThan(25);
});
