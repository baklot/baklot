/**
 * Slice T1 (DISPATCH phase E, section 7): one generated take end to end through the real studio transports. The still and
 * video transports are composed by createStudioTransport, priced by the process quote source over fixture F4's signed
 * tariffs and the Atlas calculate fake, and the approved still is published as a signed URL under each take's claim. The
 * KIE, Atlas, Oxen and fal wire fakes serve the vendors. No network and no spend.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ArtifactDigest } from "../../core/src/domain.ts";
import type { ArtifactStore, StoredArtifact } from "../../core/src/ports.ts";
import type { EngineGate, Principal } from "../../core/src/studio/common.ts";
import { syntheticPng } from "../../providers/test/wire-fakes/png.ts";
import { createAtlasWireFake, type AtlasWireFake } from "../../providers/test/wire-fakes/atlas.ts";
import { createFalWireFake, type FalWireFake } from "../../providers/test/wire-fakes/fal.ts";
import { createKieWireFake, type KieWireFake } from "../../providers/test/wire-fakes/kie.ts";
import { createOxenPackWireFake, OXEN_FAKE_KEY, type OxenWireFake } from "../../providers/test/wire-fakes/oxen.ts";
import { installGlobalFetch, type RecordedRequest } from "../../providers/test/wire-fakes/kit.ts";
import { MemoryStateDatabase } from "../../pipeline/src/hosted/memory-state.ts";
import { reservationPath, type Reservation } from "../../pipeline/src/hosted/budget-state.ts";
import { ProductionRepository, type Json, type Lease, type StateDatabase } from "../../pipeline/src/hosted/production-state.ts";
import { currentHostedOperationId, hostedOperationId, hostedOperationPath, type ProviderOperation } from "../../pipeline/src/hosted/operation-state.ts";
import { TariffRepository } from "../../pipeline/src/hosted/tariff-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../pipeline/src/hosted/studio/artifact-store.ts";
import { loadStudioBindingState, openStudioStillRound, readStudioLiveReviewBindings } from "../../pipeline/src/hosted/studio/controller.ts";
import { commitStudioTransition, loadStudioRun, readStudioHead, studioProduction, type StudioAddress } from "../../pipeline/src/hosted/studio/controller-core.ts";
import {
  AUDIO_UNIT,
  CUT_UNIT,
  INTENT_UNIT,
  shotUnit,
  STUDIO_UNIT_GATES,
  type StudioGenerationRequest,
  type StudioMediaTransport,
  type StudioQuoteSource,
  type StudioRunValue,
  type StudioStartFrame,
  type StudioStillRenderer,
} from "../../pipeline/src/hosted/studio/contract.ts";
import { studioGateBinding } from "../../pipeline/src/hosted/studio/graph.ts";
import { loadStudioReviewState, openStudioReviewVersion, prepareStudioDecision, recordStudioDecision } from "../../pipeline/src/hosted/studio/review.ts";
import { executeStudioGeneration, loadStudioGenerationContext, type StudioGenerationClaim, type StudioGenerationRuntime } from "../../pipeline/src/hosted/studio/generation.ts";
import { enqueueFundedGeneration as enqueueStudioGeneration } from "../../pipeline/test/studio/funding.ts";
import { publishStudioStartFrame, type StudioArtifactSigner } from "../../pipeline/src/hosted/studio/provider-asset.ts";
import type { WorkflowBinding, WorkflowEvidence } from "../../pipeline/src/hosted/workflow-graph.ts";
import { F3_ACCOUNT_ID, F3_OWNER_ID, F3_PRODUCTION_ID, F3_SHOT_IDS, type F3Seeded } from "../../pipeline/test/studio/fixtures/produce-production.ts";
import { seedF4, TAKE_FRAMES, TEST_TARIFF_TRUSTED_KEYS } from "../../pipeline/test/studio/fixtures/take-production.ts";
import { createStudioQuoteSource } from "../src/studio/quote-source.ts";
import { createStudioStillTransport } from "../src/studio/still-transport.ts";
import { createStudioTransport } from "../src/studio/transport.ts";
import { createStudioVideoTransport } from "../src/studio/video-transport.ts";

const ACCOUNT = F3_ACCOUNT_ID;
const PRODUCTION = F3_PRODUCTION_ID;
const ADDRESS: StudioAddress = { accountId: ACCOUNT, productionId: PRODUCTION };
const CLOCK_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
const NOW = new Date(CLOCK_MS).toISOString();
const clock = () => CLOCK_MS;
const LEASE_MS = 600_000;
const QUOTE_MAX_AGE_MS = 600_000;
const MAX_EXECUTES = 6;
const SIGNED = "https://storage.googleapis.com/private-signed/approved-still.png?X-Goog-Expires=600";
const STILL_BYTES = syntheticPng(1280, 720, "gradient");
const TAKE_BYTES = new TextEncoder().encode("studio-take-bytes-for-test");
const TAKE = { shotId: "SH02", artifact: "take" } as const;
const STILL = { shotId: "SH02", artifact: "shot-still" } as const;
const TAKE_STEP = "shot/SH02/take/1";
/** The take's picture size: 720p, which the pinned Oxen Kling model documents (F3's 320x180 is not one of its resolutions). */
const TAKE_RESOLUTION = { width: 1280, height: 720 };

const FAL_KEY = "fal-test-key";
const KIE_KEY = "kie-test-key";
const ATLAS_KEY = "atlas-test-key";
const KEYS: Readonly<Record<string, string>> = { fal: FAL_KEY, kie: KIE_KEY, atlasCloud: ATLAS_KEY, oxen: OXEN_FAKE_KEY };

/** The Atlas Kling image-to-video model F4 prices through its calculate recording (the quote test's model). */
const ATLAS_MODEL = "kwaivgi/kling-v3.0-pro/image-to-video";
const KIE_PIN = { provider: "kie", model: "kling-3.0/video" };
const OXEN_PIN = { provider: "oxen", model: "kling-video-v4-0-image-to-video" };
const STILL_PIN = { provider: "fal", model: "fal-ai/flux/dev" };

/**
 * The negative control (T1). `true` drops the start-frame URL from the Atlas take's request body, so the fake's field
 * assertion must go red. The committed value is `false`.
 */
const DROP_START_FRAME_FROM_ATLAS_BODY = false;

type PersonPrincipal = Extract<Principal, { readonly kind: "person" }>;
const APPROVER_1: PersonPrincipal = { kind: "person", accountId: "f3-approver-1" };
const APPROVER_2: PersonPrincipal = { kind: "person", accountId: "f3-approver-2" };
const SCREENER: PersonPrincipal = { kind: "person", accountId: "f3-screener" };
const OWNER: PersonPrincipal = { kind: "person", accountId: F3_OWNER_ID };
const REVIEWERS = { owner: [OWNER], approver: [APPROVER_1, APPROVER_2] };
const CREDENTIAL = "credential-rev-known";
const INTENT_GATES: readonly EngineGate[] = ["plan", "board", "greenlight", "animatic", "screening"];

/** An in-memory artifact store keyed by the digest of the bytes it holds. */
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
}

/** The vendor fakes one test runs against. Each records the requests it serves. */
interface Wires {
  readonly fal: FalWireFake;
  readonly atlas: AtlasWireFake;
  readonly kie: KieWireFake;
  readonly oxen: OxenWireFake;
}

function newWires(): Wires {
  return {
    fal: createFalWireFake({ apiKey: FAL_KEY, statusScript: ["COMPLETED"] }),
    atlas: createAtlasWireFake(),
    kie: createKieWireFake({ apiKey: KIE_KEY, steps: [{ state: "waiting" }, { state: "success" }] }),
    oxen: createOxenPackWireFake({ apiKey: OXEN_FAKE_KEY }),
  };
}

interface World {
  readonly db: MemoryStateDatabase;
  readonly seeded: F3Seeded;
  readonly artifacts: MemoryArtifacts;
  /** The artifact digests the start-frame signer signed, in order. */
  readonly signed: string[];
  readonly downloads: string[];
}

function keyFor(provider: string): string {
  const key = KEYS[provider];
  if (key === undefined) throw new Error(`no test key for ${provider}`);
  return key;
}

/** The process credential readers, injected: one key per provider, at its one revision. */
const credentials = {
  forOperation: async (operation: ProviderOperation) => keyFor(operation.provider),
  forRead: async (provider: string) => keyFor(provider),
};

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

function beat(kind: "make" | "challenge" | "resolve") {
  return { kind, worker: "studio-take-route-fixture", note: "installed by the test", at: NOW };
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

/** Records one decision on the challenge a preparation opened, against the bindings that challenge was prepared under. */
async function recordDecision(db: StateDatabase, release: F3Seeded["release"], actor: Principal, challengeId: string): Promise<void> {
  const live = await readStudioLiveReviewBindings(db, ADDRESS, release, challengeId);
  await recordStudioDecision(db, ADDRESS, { challengeId, actor, response: { challengeId, credentialId: CREDENTIAL } }, { verifier, clock, live });
}

async function latestVersion(db: StateDatabase): Promise<number> {
  const state = await loadStudioReviewState(db, ADDRESS);
  return (state.head?.nextVersion ?? 1) - 1;
}

async function decideVector(db: StateDatabase, release: F3Seeded["release"], actor: Principal, vector: readonly { readonly shotId: string; readonly decision: "approve" | "reject" }[]): Promise<void> {
  const version = await latestVersion(db);
  const prepared = await prepareStudioDecision(db, ADDRESS, { actor, version, vector }, { clock });
  await recordDecision(db, release, actor, prepared.challengeId);
}

async function decideSingle(db: StateDatabase, release: F3Seeded["release"], actor: Principal, value: "approve" | "reject"): Promise<void> {
  const version = await latestVersion(db);
  const prepared = await prepareStudioDecision(db, ADDRESS, { actor, version, decision: { value } }, { clock });
  await recordDecision(db, release, actor, prepared.challengeId);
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
  await decideSingle(db, release, APPROVER_1, "approve");
  await openStudioReviewVersion(db, ADDRESS, { stage: "screening", subject: { kind: "production" }, binding: bind("screening"), eligibleReviewersByRole: { screener: [SCREENER] }, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production.revision }, { clock });
  await decideSingle(db, release, SCREENER, "approve");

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
    if (digest === undefined) throw new Error(`F4 has no ${artifactId} to resolve intent to`);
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
  await decideVector(db, release, APPROVER_1, [{ shotId, decision: "approve" }]);
}

/**
 * Writes SH02's shot routing. Its still is pinned to fal, so the still is deterministic. Its take is pinned to `videoPin`
 * when one is given; with no pin the take takes the class routing, which admits the cheapest of the three candidates.
 */
async function routeShot(db: StateDatabase, videoPin: { readonly provider: string; readonly model: string } | null): Promise<void> {
  const rules: Record<string, Json> = { "shot-still": { mode: "pinned", permitted: [STILL_PIN], fallback: false, estimates: false, pin: STILL_PIN } };
  if (videoPin !== null) rules["shot-video"] = { mode: "pinned", permitted: [videoPin], fallback: false, estimates: false, pin: videoPin };
  await writeStudioArtifact(
    db,
    { ...ADDRESS, artifactId: "routing/shot/SH02", type: "routing", baseRevision: null, content: { schemaVersion: 1, scope: { kind: "shot", shotId: "SH02" }, rules }, author: OWNER, origin: "human_edit", summary: "T1 shot routing", lineage: { from: "human_input" } },
    { clock },
  );
}

/** Seeds F4, the take's routing, and the produce station. The still is not yet generated. */
async function seedWorld(videoPin: { readonly provider: string; readonly model: string } | null): Promise<World> {
  const db = new MemoryStateDatabase();
  const seeded = await seedF4(db, { clock, resolution: TAKE_RESOLUTION });
  await routeShot(db, videoPin);
  await installProduce(db, seeded.release);
  return { db, seeded, artifacts: new MemoryArtifacts(), signed: [], downloads: [] };
}

/**
 * The transport one execute runs with. The claim binds the start-frame publication: the approved still is published under
 * this claim, and the video transport takes the URL from there and places it in the model's first-frame field.
 */
function transportFor(w: World, wires: Wires, claim: StudioGenerationClaim | null, options: { readonly dropStartFrame: boolean }): StudioMediaTransport {
  const signer: StudioArtifactSigner = async (artifact) => {
    w.signed.push(artifact.digest);
    return { url: SIGNED, expiresAtMs: CLOCK_MS + 600_000 };
  };
  const publish = async (startFrame: StudioStartFrame): Promise<{ readonly url: string }> => {
    if (claim === null) return { url: SIGNED };
    const startOptions: Parameters<typeof publishStudioStartFrame>[5] = {
      clock,
      maxClockSkewMs: 0,
      minValidityMs: 60_000,
      maxValidityMs: 600_000,
      allowedHosts: ["storage.googleapis.com"],
      readState: async () => ({ state: (await loadStudioGenerationContext(w.db, ADDRESS, w.seeded.release)).state }),
    };
    const binding = await publishStudioStartFrame(w.db, ADDRESS, claim, startFrame, signer, startOptions);
    return { url: binding.url };
  };
  const video = createStudioVideoTransport({
    kie: {},
    atlas: { fetch: wires.atlas.fetch },
    oxen: { targetRepo: "studio-take-test", fetch: wires.oxen.fetch },
    publishStartFrame: publish,
  });
  const still = createStudioStillTransport({ fal: { apiKey: FAL_KEY, fetch: wires.fal.fetch } });
  const composed = createStudioTransport({ still, video });
  return options.dropStartFrame ? withoutAtlasStartFrame(composed) : composed;
}

/** The negative control's wrapper: removes the start-frame URL from an Atlas take's prepared request body. */
function withoutAtlasStartFrame(inner: StudioMediaTransport): StudioMediaTransport {
  return {
    ...inner,
    async prepare(request: StudioGenerationRequest) {
      const prepared = await inner.prepare(request);
      if (request.operationClass !== "shot-video" || request.provider !== "atlasCloud") return prepared;
      const handle = prepared.handle as { readonly prepared: { readonly body: string } };
      const body = JSON.parse(handle.prepared.body) as Record<string, unknown>;
      delete body["image"];
      const text = JSON.stringify(body);
      const transport = { ...prepared.transport, bodyDigest: createHash("sha256").update(text).digest("hex") };
      return { ...prepared, transport, handle: { ...(prepared.handle as object), body: text, prepared: { ...handle.prepared, body: text } } };
    },
  };
}

/** The quote source: attested routes read F4's signed tariffs, and Atlas reads its calculate recording. */
function quotesFor(w: World, wires: Wires): StudioQuoteSource {
  return createStudioQuoteSource({
    db: w.db,
    accountId: ACCOUNT,
    store: w.artifacts,
    tariffs: new TariffRepository(w.db, ACCOUNT, TEST_TARIFF_TRUSTED_KEYS, clock),
    credentials,
    atlas: { fetch: wires.atlas.fetch },
    clock,
  });
}

function runtimeFor(w: World, transport: StudioMediaTransport, quotes: StudioQuoteSource): StudioGenerationRuntime {
  return {
    release: w.seeded.release,
    transport,
    quotes,
    renderer,
    artifacts: w.artifacts,
    credentials,
    downloadMedia: async (endpointId, url) => {
      w.downloads.push(`${endpointId} ${url}`);
      return endpointId === "fal.flux" ? { bytes: STILL_BYTES, mediaType: "image/png" } : { bytes: TAKE_BYTES, mediaType: "video/mp4" };
    },
    pricing: { trustedTariffKeys: TEST_TARIFF_TRUSTED_KEYS, quoteMaxAgeMs: QUOTE_MAX_AGE_MS },
    maxClockSkewMs: 0,
    clock,
  };
}

/** Runs one call with the KIE fake installed as the global fetch, which the KIE adapters use. */
async function withKieFetch<T>(kie: KieWireFake, run: () => Promise<T>): Promise<T> {
  const restore = installGlobalFetch(kie.fetch);
  try {
    return await run();
  } finally {
    restore();
  }
}

/** Claims an enqueued action at the revision it was left at. A claim does not move the revision. */
async function claimAt(db: StateDatabase, actionId: string, revision: number): Promise<StudioGenerationClaim> {
  const lease: Lease | null = await new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: 0, clock }).claim(PRODUCTION, actionId, revision, "worker", `claim-${actionId}`, LEASE_MS);
  if (lease === null) throw new Error(`claim of ${actionId} failed`);
  return { lease, expectedRevision: revision };
}

/** Generates and approves SH02's still through the real still transport (fal). */
async function approvedStill(w: World, wires: Wires): Promise<void> {
  const still = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
  const claim = await claimAt(w.db, still.actionId, still.production.revision);
  const finished = await executeStudioGeneration(w.db, ADDRESS, claim, runtimeFor(w, transportFor(w, wires, claim, { dropStartFrame: false }), quotesFor(w, wires)));
  if (finished.outcome.outcome !== "result") throw new Error(`the still ended ${JSON.stringify(finished.outcome)}`);
  await approveStill(w.db, w.seeded.release, "SH02");
}

interface TakeRun {
  /** Each execute's outcome, in order. */
  readonly outcomes: readonly string[];
  readonly executes: number;
}

/**
 * Enqueues SH02's take and executes it until its result. The first execute submits and records the job id; each later
 * execute re-claims the action and reads the job once. The vendor fake decides how many reads a job takes.
 */
async function generateTake(w: World, wires: Wires, options: { readonly dropStartFrame: boolean }): Promise<TakeRun> {
  const quotes = quotesFor(w, wires);
  const take = await enqueueStudioGeneration(w.db, ADDRESS, TAKE, { release: w.seeded.release, clock });
  expect(take.payload.operationClass).toBe("shot-video");
  const outcomes: string[] = [];
  for (let executes = 1; executes <= MAX_EXECUTES; executes++) {
    const claim = await claimAt(w.db, take.actionId, take.production.revision);
    const finished = await withKieFetch(wires.kie, () => executeStudioGeneration(w.db, ADDRESS, claim, runtimeFor(w, transportFor(w, wires, claim, options), quotes)));
    outcomes.push(finished.outcome.outcome);
    if (finished.outcome.outcome === "result") {
      // The finish commits the take's revision and moves the production revision once (generation.ts resultFinish).
      expect(finished.production.revision).toBe(take.production.revision + 1);
      return { outcomes, executes };
    }
    if (finished.outcome.outcome !== "waiting_provider") throw new Error(`the take ended ${JSON.stringify(finished.outcome)}`);
    expect(finished.production.revision).toBe(take.production.revision);
  }
  throw new Error(`the take did not finish within ${MAX_EXECUTES} executes: ${outcomes.join(", ")}`);
}

async function operationOf(db: StateDatabase, logicalStepId: string): Promise<ProviderOperation> {
  const id = await currentHostedOperationId(db, ACCOUNT, PRODUCTION, logicalStepId);
  const operation = await db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, id));
  if (operation === null) throw new Error(`no operation for ${logicalStepId}`);
  return operation;
}

/** The POST requests a fake served whose path ends with the suffix, in order. */
function postsTo(requests: readonly RecordedRequest[], suffix: string): RecordedRequest[] {
  return requests.filter((request) => request.method === "POST" && request.url.endsWith(suffix));
}

function jsonOf(request: RecordedRequest | undefined): Record<string, unknown> {
  expect(request).toBeDefined();
  const value: unknown = request?.json;
  expect(typeof value).toBe("object");
  return value as Record<string, unknown>;
}

describe("T1: one generated take end to end through the real studio transports", () => {
  test("Atlas, the cheapest of the three, runs to a result: start frame in its field, one submit, a held reservation", async () => {
    const wires = newWires();
    const w = await seedWorld(null);
    await approvedStill(w, wires);

    const run = await generateTake(w, wires, { dropStartFrame: DROP_START_FRAME_FROM_ATLAS_BODY });
    expect(run.outcomes[0]).toBe("waiting_provider");
    expect(run.outcomes.at(-1)).toBe("result");

    const operation = await operationOf(w.db, TAKE_STEP);
    expect(operation).toMatchObject({ provider: "atlasCloud", model: ATLAS_MODEL, endpointId: "atlas.video", quoteSource: "provider_quote", maximumMicros: 530_000, state: "result_ready" });
    const reservation = await w.db.get<Reservation>(reservationPath(ACCOUNT, operation.id));
    expect(reservation).toMatchObject({ status: "reserved", maximumMicros: 530_000, actualMicros: null });

    const submits = postsTo(wires.atlas.requests, "/api/v1/model/generateVideo");
    expect(submits).toHaveLength(1);
    expect(jsonOf(submits[0])["image"]).toBe(SIGNED);
    expect(w.signed).toHaveLength(1);

    const take = await readStudioArtifact(w.db, { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "take/SH02/1" });
    expect(take?.revision.generator).toMatchObject({ provider: "atlasCloud", model: ATLAS_MODEL });
  });

  test("KIE, pinned by the shot routing, runs at its own quote: start frame in input.image_urls, one createTask", async () => {
    const wires = newWires();
    const w = await seedWorld(KIE_PIN);
    await approvedStill(w, wires);

    const run = await generateTake(w, wires, { dropStartFrame: false });
    expect(run.outcomes).toEqual(["waiting_provider", "result"]);

    const operation = await operationOf(w.db, TAKE_STEP);
    expect(operation).toMatchObject({ provider: "kie", model: "kling-3.0/video", endpointId: "kie.video", quoteSource: "provider_facts", maximumMicros: 1_887_500, state: "result_ready" });
    const reservation = await w.db.get<Reservation>(reservationPath(ACCOUNT, operation.id));
    expect(reservation).toMatchObject({ status: "reserved", maximumMicros: 1_887_500 });

    const submits = postsTo(wires.kie.requests, "/api/v1/jobs/createTask");
    expect(submits).toHaveLength(1);
    const input = jsonOf(submits[0])["input"] as Record<string, unknown>;
    expect(input["image_urls"]).toEqual([SIGNED]);
  });

  test("Oxen, pinned by the shot routing, runs at its own quote: start frame in input_image, one enqueue", async () => {
    const wires = newWires();
    const w = await seedWorld(OXEN_PIN);
    await approvedStill(w, wires);

    const run = await generateTake(w, wires, { dropStartFrame: false });
    expect(run.outcomes[0]).toBe("waiting_provider");
    expect(run.outcomes.at(-1)).toBe("result");

    const operation = await operationOf(w.db, TAKE_STEP);
    expect(operation).toMatchObject({ provider: "oxen", model: "kling-video-v4-0-image-to-video", endpointId: "oxen.video", quoteSource: "attested", maximumMicros: 900_000, state: "result_ready" });
    const reservation = await w.db.get<Reservation>(reservationPath(ACCOUNT, operation.id));
    expect(reservation).toMatchObject({ status: "reserved", maximumMicros: 900_000 });

    const enqueues = postsTo(wires.oxen.requests, "/api/ai/queue");
    expect(enqueues).toHaveLength(1);
    expect(jsonOf(enqueues[0])["input_image"]).toBe(SIGNED);
    expect(wires.oxen.generations).toHaveLength(1);
  });

  test("the candidates quote KIE's sourced rate, Oxen's tariff and Atlas calculate: Atlas is cheapest", async () => {
    const wires = newWires();
    const w = await seedWorld(null);
    const quotes = quotesFor(w, wires);
    const transport = transportFor(w, wires, null, { dropStartFrame: false });
    const startFrame = { artifactId: "shot-still/SH02/1", digest: `sha256:${createHash("sha256").update("approved-still").digest("hex")}` };
    const candidates = [KIE_PIN, OXEN_PIN, { provider: "atlasCloud", model: ATLAS_MODEL }];
    const maxima: Record<string, number | undefined> = {};
    for (const candidate of candidates) {
      const request = {
        schemaVersion: 1,
        operationClass: "shot-video",
        shotId: "SH02",
        provider: candidate.provider,
        model: candidate.model,
        prompt: "A slow pan across the room",
        steering: [],
        width: 1280,
        height: 720,
        aspect: "16:9",
        fps: 24,
        frames: TAKE_FRAMES,
        durationSeconds: 5,
        audioMode: "none",
        startFrame,
        seed: null,
      } as unknown as StudioGenerationRequest;
      const operationId = hostedOperationId(PRODUCTION, TAKE_STEP, 0);
      const prepared = await transport.prepare(request, { operationId, async publishInput() { throw new Error("take preparation does not publish media job inputs"); } });
      if (candidate.provider === "oxen") {
        if (typeof prepared.handle !== "object" || prepared.handle === null || !("body" in prepared.handle) || typeof prepared.handle.body !== "string") throw new Error("missing prepared body");
        expect(JSON.parse(prepared.handle.body).target_directory).toBe(`studio-op/${operationId}`);
        expect(postsTo(wires.oxen.requests, "/api/ai/queue")).toHaveLength(0);
      }
      const quote = await withKieFetch(wires.kie, () =>
        quotes.quote({ accountId: ACCOUNT, productionId: PRODUCTION, actionId: "action-quote-three", candidate, operationClass: "shot-video", request, prepared, authorize: async () => { } }),
      );
      maxima[candidate.provider] = quote?.maximumMicroUsd;
    }
    expect(maxima).toEqual({ kie: 1_887_500, oxen: 900_000, atlasCloud: 530_000 });
  });
});
