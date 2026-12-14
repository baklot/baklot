import { studioGateControlsDir } from '../../src/hosted/studio/pack/load.ts';
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import type { ArtifactDigest } from "../../../core/src/domain.ts";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, spyOn, test } from "bun:test";
import type { EngineGate, Principal } from "../../../core/src/studio/common.ts";
import type { SelectionQuote } from "../../../core/src/provider-selection.ts";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { GcsArtifactStore, withArtifactScope } from "../../../core/src/gcs-store.ts";
import type { ArtifactStore, StoredArtifact } from "../../../core/src/ports.ts";
import { syntheticPng } from "../../../providers/test/wire-fakes/png.ts";
import { createAtlasWireFake } from "../../../providers/test/wire-fakes/atlas.ts";
import { createFalWireFake } from "../../../providers/test/wire-fakes/fal.ts";
import { createStudioStillTransport } from "../../../cli/src/studio/still-transport.ts";
import { createStudioVideoTransport } from "../../../cli/src/studio/video-transport.ts";
import { createOxenPackWireFake, OXEN_FAKE_KEY } from "../../../providers/test/wire-fakes/oxen.ts";
import { oxenOperationFolder } from "../../../providers/src/oxen-video.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, ProductionRepository, StateConflict, type Action, type Json, type Lease, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { hostedActionId } from "../../src/hosted/controller.ts";
import { STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { currentHostedOperationId, hostedOperationId, hostedOperationPath, OperationRepository, operationInputDigest, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { readOperationLedger } from "../../src/hosted/operation-ledger.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { BudgetRepository } from "../../src/hosted/budget-state.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { loadStudioBindingState, openStudioIntentReview, openStudioStillRound } from "../../src/hosted/studio/controller.ts";
import * as studioController from "../../src/hosted/studio/controller.ts";
import { closeStudioRecordingsForTest, openStudioRecordingsForTest, studioRecordingsOpen, studioRecordingsThrough } from "../../src/hosted/studio/audio/recording-gate.ts";
import * as requestShapes from "../../src/hosted/studio/request-shape.ts";
import { commitStudioTransition, loadStudioRun, readStudioHead, studioProduction, StudioControllerRefused, type StudioAddress } from "../../src/hosted/studio/controller-core.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { createOwnedArtifactStore, hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-registry-v2.ts";
import {
  AUDIO_UNIT,
  CUT_UNIT,
  INTENT_UNIT,
  shotUnit,
  STUDIO_UNIT_GATES,
  studioArtifactRevisionPath,
  studioArtifactPointerPath,
  studioDigest,
  type StudioAttempt,
  type StudioBindingState,
  type StudioGenerationRequest,
  type StudioMediaTransport,
  type StudioPreparedTransport,
  type StudioQuoteSource,
  type StudioRunValue,
  type StudioSendResult,
  type StudioStillRenderer,
} from "../../src/hosted/studio/contract.ts";
import { studioApprovedShotStudy, studioArtifactInputDigest, studioEvidenceNodes, studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { studioShotAttempts } from "../../src/hosted/studio/attempts.ts";
import { studioInstrumentCost } from "../../src/hosted/studio/control-standing.ts";
import { STUDIO_INSTRUMENTS } from "../../src/hosted/studio/instruments/index.ts";
import { afterStudioAct } from "../../src/hosted/studio/after-act.ts";
import { StudioMediaFetchRefused, type StudioMediaFetchBinding } from "../../src/hosted/studio/media-fetch.ts";
import { deferStudioRendererWait, readStudioRendererWait, StudioRendererWaiting, studioRendererWaitPath, STUDIO_RENDERER_WAIT_FORMAT } from "../../src/hosted/studio/renderer-wait.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeActPath, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { loadStudioReviewState, openStudioReviewVersion, prepareStudioDecision, recordStudioDecision } from "../../src/hosted/studio/review.ts";
import {
  beginStudioGeneration,
  cancelStudioGeneration,
  executeStudioGeneration,
  loadStudioGenerationContext,
  prepareStudioRendererWait,
  resumeStudioRendererWait,
  nextAttemptNumber,
  type StudioGenerationClaim,
  type StudioGenerationContext,
  type StudioGenerationRuntime,
} from "../../src/hosted/studio/generation.ts";
import { readStudioOperationResult } from "../../src/hosted/studio/operation-result.ts";
import { createStudioOperationAuthority, StudioAdmissionHeld } from "../../src/hosted/studio/admission.ts";
import type { RightsRecord } from "../../../core/src/studio/rights.ts";
import { readStudioRightsRecord, recordStudioRights, studioRightsHistoryPath, studioRightsPath } from "../../src/hosted/studio/rights-ledger.ts";
import type { WorkflowBinding, WorkflowEvidence } from "../../src/hosted/workflow-graph.ts";
import { F3_ACCOUNT_ID, F3_CUE_IDS, F3_OWNER_ID, F3_PRODUCTION_ID, F3_SHOT_IDS, f3Documents, f3MediaDigest, seedF3, type F3Seeded } from "./fixtures/produce-production.ts";
import { enqueueFundedGeneration as enqueueStudioGeneration } from "./funding.ts";

/**
  * Phase C3 and C4 slice S7: generation and transform actions on fixture F3, with recording test transports. No network, no
  * spend. The produce units are installed here: a run that holds the four shot units, audio and cut with intent passed, which
  * the lock (S8) would otherwise write. Approvals are recorded through review.ts with a test verifier.
  */

const ACCOUNT = F3_ACCOUNT_ID;
const PRODUCTION = F3_PRODUCTION_ID;
const ADDRESS: StudioAddress = { accountId: ACCOUNT, productionId: PRODUCTION };
const CLOCK_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
const NOW = new Date(CLOCK_MS).toISOString();
const clock = () => CLOCK_MS;
const SYSTEM: Principal = { kind: "system", component: "generation-fixture" };
const CREDENTIAL = "credential-rev-known";
const LEASE_MS = 60_000;
const TAKE_BYTES = new TextEncoder().encode("studio-take-bytes-for-test");
const INTENT_GATES: readonly EngineGate[] = ["plan", "board", "greenlight", "animatic", "screening"];
type PersonPrincipal = Extract<Principal, { readonly kind: "person" }>;
const APPROVER_1: PersonPrincipal = { kind: "person", accountId: "f3-approver-1" };
const APPROVER_2: PersonPrincipal = { kind: "person", accountId: "f3-approver-2" };
const SCREENER: PersonPrincipal = { kind: "person", accountId: "f3-screener" };
const OWNER: PersonPrincipal = { kind: "person", accountId: F3_OWNER_ID };
const REVIEWERS = { owner: [OWNER], approver: [APPROVER_1, APPROVER_2] };

/** A recording transport: it keeps every request it prepared and sent, and fails the next send when asked. */
class RecordingTransport implements StudioMediaTransport {
  readonly prepared: StudioGenerationRequest[] = [];
  readonly sent: StudioGenerationRequest[] = [];
  failNext: string | null = null;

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
    if (this.failNext !== null) {
      const failed = this.failNext;
      this.failNext = null;
      return { providerJobId: null, failed };
    }
    const providerJobId = `job-${this.sent.length}`;
    if (request.operationClass === "shot-still") return { providerJobId, result: { bytes: syntheticPng(request.width, request.height), mediaType: "image/png" } };
    return { providerJobId, result: { bytes: TAKE_BYTES, mediaType: "video/mp4" } };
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
}

const quotes: StudioQuoteSource = {
  quote: async ({ candidate }): Promise<SelectionQuote | null> => ({
    provider: candidate.provider,
    model: candidate.model,
    ref: `${candidate.provider}/${candidate.model}`,
    accountId: ACCOUNT,
    maximumMicroUsd: 100_000,
    source: "provider_facts",
    current: true,
  }),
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

interface World {
  readonly db: MemoryStateDatabase;
  readonly seeded: F3Seeded;
  readonly transport: RecordingTransport;
  readonly runtime: StudioGenerationRuntime;
}

function beat(kind: "make" | "challenge" | "resolve") {
  return { kind, worker: "generation-fixture", note: "installed by the test", at: NOW };
}

function instrumentEvidence(station: "intent" | "produce", unitId: string, gate: string, binding: WorkflowBinding, authority: "instrument" | "agent", evidenceId: string): WorkflowEvidence {
  return { station, unitId, gate, binding, evidenceId, instrumentAvailable: true, result: "pass", authority, recordedAt: NOW };
}

/**
 * The succeeded gate action a finished gate leaves for one evidence row. The run keeps the row; the action keeps the outcome.
 * stage-calls.ts refuses a live instrument or agent outcome whose action is missing, so the fixture installs both.
 */
function finishedGateAction(evidence: WorkflowEvidence, state: StudioBindingState): Action {
  const plan = state.artifacts.get("production-plan");
  if (plan === undefined) throw new Error("the fixture binding state has no production plan");
  const payload = {
    format: STUDIO_GATE_ACTION_FORMAT, unitId: evidence.unitId, unitKind: INTENT_UNIT.kind, gate: evidence.gate, authority: evidence.authority,
    binding: evidence.binding, planRevision: plan.revision, planDigest: plan.digest,
  } as unknown as Json;
  return {
    id: hostedActionId(ADDRESS.productionId, `gate/${evidence.unitId}/${evidence.gate}/${evidence.authority}`, studioDigest(evidence.binding)),
    productionId: ADDRESS.productionId, kind: STUDIO_GATE_ACTION_KIND, paid: false, payload, fingerprint: studioDigest(payload),
    status: "succeeded", epoch: 1, owner: null, claimId: null, expiresAtMs: null, createdAtMs: CLOCK_MS, updatedAtMs: CLOCK_MS,
    result: { evidenceId: evidence.evidenceId, result: evidence.result, instrumentAvailable: evidence.instrumentAvailable, detail: "installed by the test" },
  };
}

/** The digest of an artifact's declared inputs, read from the state. A test that asks for one expects it to resolve. */
function inputDigestOf(state: StudioBindingState, artifactId: string): string {
  const computed = studioArtifactInputDigest(state, artifactId);
  if (!computed.ok) throw new Error(`no input digest for ${artifactId}: ${computed.reasons.join("; ")}`);
  return computed.digest;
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

/**
  * Installs intent as passed and the produce units. The five intent gates get their instrument evidence (plan also its agent
  * evidence), greenlight and screening get approvals recorded through review.ts, and the intent station is locked with its
  * pass loop and outputs. The shot units, audio and cut are pending.
  */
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
  await db.transaction(async (tx) => {
    for (const item of evidence) {
      const action = finishedGateAction(item, state);
      tx.set(hostedActionPath(ACCOUNT, action.id), action);
    }
  });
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

async function world(options: { readonly intent?: boolean; readonly stillSource?: "source_excerpt" } = {}): Promise<World> {
  const db = new MemoryStateDatabase();
  const custom = options.stillSource === undefined ? undefined : {
    address: ADDRESS,
    documents: f3Documents({ takeFrames: 120 }).map((doc) => {
      if (doc.artifactId !== "shot-contract/SH01") return doc;
      const content = doc.content as Record<string, Json>;
      return { ...doc, content: { ...content, performance: {
        ...(content.performance as Record<string, Json>),
        source: { kind: "source_excerpt", artifactDigest: studioDigest("source clip"), evidenceDigest: studioDigest("source evidence") },
      } } };
    }),
    shotIds: F3_SHOT_IDS,
    cueIds: F3_CUE_IDS,
    mediaDigest: async (artifactId: string) => f3MediaDigest(artifactId),
  };
  const seeded = await seedF3(db, { clock, takeFrames: 120, ...(custom === undefined ? {} : { custom }) });
  if (options.intent !== false) await installProduce(db, seeded.release);
  const transport = new RecordingTransport();
  const runtime: StudioGenerationRuntime = { release: seeded.release, transport, quotes, renderer, artifacts: new MemoryArtifacts(), credentials: { forOperation: async () => "test-key", forRead: async () => "test-key" }, downloadMedia: async () => { throw new Error("the 10a fixture downloads nothing through the broker"); }, pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: null }, maxClockSkewMs: 0, clock };
  return { db, seeded, transport, runtime };
}

/** Claims an enqueued action at the production revision the enqueue left. A claim does not move the revision. */
async function claim(db: StateDatabase, actionId: string, revision: number): Promise<StudioGenerationClaim> {
  const lease: Lease | null = await new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: 0, clock }).claim(PRODUCTION, actionId, revision, "worker", `claim-${actionId}`, LEASE_MS);
  if (lease === null) throw new Error(`claim of ${actionId} failed`);
  return { lease, expectedRevision: revision };
}

async function productionRevision(db: StateDatabase): Promise<number> {
  return (await studioProduction(db, ADDRESS)).revision;
}

async function attemptsOf(db: StateDatabase): Promise<readonly StudioAttempt[]> {
  const head = await readStudioHead(db, ADDRESS);
  if (head === null) throw new Error("the production has no head");
  return (await loadStudioRun(db, ADDRESS, head)).attempts ?? [];
}

async function operationOf(db: StateDatabase, logicalStepId: string): Promise<ProviderOperation | null> {
  const id = await currentHostedOperationId(db, ACCOUNT, PRODUCTION, logicalStepId);
  return db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, id));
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

/** Judges one shot's still: its instrument evidence and the run's still status, then the approver's verdict on a round of it. */
async function judgeStill(db: StateDatabase, release: F3Seeded["release"], shotId: string, verdict: { readonly decision: "approve" } | { readonly decision: "reject"; readonly reason: string }): Promise<void> {
  const state = await loadStudioBindingState(db, ADDRESS, release);
  if (state.artifacts.get(`shot-still/${shotId}/1`) === undefined) throw new Error(`${shotId} has no still`);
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
  // The round judges the still's media digest, what the reviewer saw. The opening binds it to the still gate (L25).
  await openStudioStillRound(db, ADDRESS, { release, shotIds: [shotId], eligibleReviewersByRole: REVIEWERS, viewingDigests: [], workingDocumentsShown: [] }, { clock });
  await decideVector(db, APPROVER_1, [verdict.decision === "approve" ? { shotId, decision: "approve" } : { shotId, decision: "reject", reason: verdict.reason }]);
}

async function reviseApprovedStill(db: StateDatabase): Promise<void> {
  const current = await readStudioArtifact(db, { ...ADDRESS, artifactId: "shot-still/SH02/1" });
  if (current === null || current.revision.inputDigest === undefined) throw new Error("the approved still is missing");
  await writeStudioArtifact(db, {
    ...ADDRESS, artifactId: current.pointer.artifactId, type: "shot-still", baseRevision: current.pointer.revision,
    content: null, digest: current.pointer.digest, inputDigest: current.revision.inputDigest,
    author: OWNER, origin: "human_edit", summary: "Revised the still", lineage: { from: "human_input" },
  }, { clock });
}

describe("the still of a generated shot: enqueue, admission, dispatch and the finish (S7, L29, L37)", () => {
  test("a still for SH02 ends with shot-still/SH02/1: a generation revision, a result_ready operation on sources with the reservation held, one ledger entry, and the production revision up by one at finish", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    expect(enqueued.payload.mode).toBe("generation");
    expect(enqueued.payload.operationClass).toBe("shot-still");
    expect(enqueued.payload.logicalStepId).toBe("shot/SH02/still/1");
    expect(enqueued.payload.expectedOrdinal).toBe(0);

    const before = await productionRevision(w.db);
    const finished = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), w.runtime);
    expect(finished.outcome.outcome).toBe("result");
    expect(await productionRevision(w.db)).toBe(before + 1);

    const artifact = await readStudioArtifact(w.db, { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "shot-still/SH02/1" });
    expect(artifact).not.toBeNull();
    expect(artifact!.revision.origin).toBe("generation");
    expect(artifact!.revision.generator?.catalogRevision).toBe(loadProviderCatalog().revision);
    expect(artifact!.revision.operationId).toBeDefined();

    const operation = await operationOf(w.db, "shot/SH02/still/1");
    expect(operation).not.toBeNull();
    expect(operation!.state).toBe("result_ready");
    expect(operation!.admissionOrdinal).toBe(0);
    expect(operation!.stationId).toBe("sources");
    const sources = await new BudgetRepository(w.db, ACCOUNT).getStationBudget(PRODUCTION, "sources");
    expect(sources!.reservedMicros).toBeGreaterThan(0);

    const attempts = await attemptsOf(w.db);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ outcome: "result", artifactId: "shot-still/SH02/1", n: 1 });
    expect(w.transport.sent).toHaveLength(1);
  });

  test("the request the operation binds is the one sent, at the plan's resolution; the action succeeds with its result", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), w.runtime);
    const operation = await operationOf(w.db, "shot/SH02/still/1");
    const sent = w.transport.sent[0]!;
    expect(operation!.requestDigest).toBe(operationInputDigest(sent as unknown as Json));
    expect(sent).toMatchObject({ width: 320, height: 180, startFrame: null });
    const action = await w.db.get<Action>(hostedActionPath(ACCOUNT, enqueued.actionId));
    expect(action!.status).toBe("succeeded");
  });
});

describe("the take: admitted only under a current approval, from the approved still (L20, L28)", () => {
  test("a take for SH02 is refused before approval and writes nothing", async () => {
    const w = await world();
    const revision = await productionRevision(w.db);
    const refusal = await refusalOf(enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "take" }, { release: w.seeded.release, clock }));
    expect(refusal.message).toContain("input digest is unavailable");
    expect(await productionRevision(w.db)).toBe(revision);
    expect(await w.db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION)).toHaveLength(0);
  });

  test("after the still is approved, a take for SH02 is admitted; the transport receives the approved still as start frame in the request the operation binds", async () => {
    const w = await world();
    const still = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, still.actionId, still.production.revision), w.runtime);
    await judgeStill(w.db, w.seeded.release, "SH02", { decision: "approve" });

    const context = await loadStudioGenerationContext(w.db, ADDRESS, w.seeded.release);
    const approved = context.state.qualified?.get("approved")?.get(shotUnit("SH02").id);
    if (approved === undefined || !("artifactId" in approved)) throw new Error(`SH02 is not approved: ${JSON.stringify(approved)}`);
    expect(approved.artifactId).toBe("shot-still/SH02/1");

    const take = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "take" }, { release: w.seeded.release, clock });
    expect(take.payload.operationClass).toBe("shot-video");
    expect(take.payload.logicalStepId).toBe("shot/SH02/take/1");
    const finished = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), w.runtime);
    expect(finished.outcome.outcome).toBe("result");

    const request = w.transport.sent.at(-1)!;
    expect(request.operationClass).toBe("shot-video");
    expect(request.startFrame).toEqual({ artifactId: "shot-still/SH02/1", revision: 1, digest: approved.digest });
    const operation = await operationOf(w.db, "shot/SH02/take/1");
    expect(operation!.requestDigest).toBe(operationInputDigest(request as unknown as Json));
    expect(operation!.state).toBe("result_ready");
    const takeArtifact = await readStudioArtifact(w.db, { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "take/SH02/1" });
    expect(takeArtifact!.revision.origin).toBe("generation");
  });

  test("a stored take action without the new payload fields keeps its original request shape", async () => {
    const w = await world();
    const still = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, still.actionId, still.production.revision), w.runtime);
    await judgeStill(w.db, w.seeded.release, "SH02", { decision: "approve" });
    const take = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "take" }, { release: w.seeded.release, clock });
    const path = hostedActionPath(ACCOUNT, take.actionId);
    await w.db.transaction(async (tx) => {
      const action = await tx.get<Action>(path);
      if (action === null || typeof action.payload !== "object" || action.payload === null || Array.isArray(action.payload)) throw new Error("the take action is missing");
      const { startFrame: _startFrame, endFrame: _endFrame, steering: _steering, technique: _technique, contextDigest: _contextDigest, ...legacy } = action.payload;
      tx.set(path, { ...action, payload: legacy });
    });
    const finished = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), w.runtime);
    expect(finished.outcome.outcome).toBe("result");
    expect(w.transport.sent.at(-1)?.startFrame).toEqual({ artifactId: "shot-still/SH02/1", digest: take.payload.startFrame!.digest });
  });

  for (const change of [false, true]) {
    test(`take wire ${change ? "refuses a moved" : "uses the current"} same-shot approved still`, async () => {
      const w = await world();
      const still = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
      await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, still.actionId, still.production.revision), w.runtime);
      await judgeStill(w.db, w.seeded.release, "SH02", { decision: "approve" });
      const take = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "take" }, { release: w.seeded.release, clock });
      const fake = createAtlasWireFake();
      const boundFrames: unknown[] = [];
      const url = "https://example.invalid/approved-SH02.png";
      const base = createStudioVideoTransport({
        atlas: { fetch: fake.fetch },
        async publishStartFrame(frame) { boundFrames.push(frame); return { url }; },
      });
      const transport: StudioMediaTransport = {
        ...base,
        async prepare(request, context) {
          if (request.provider !== "atlasCloud") throw new StudioAdmissionHeld("route_unavailable", "Only the fake Atlas route is enabled.");
          return base.prepare(request, context);
        },
        async send(...args) {
          if (change) await reviseApprovedStill(w.db);
          return base.send(...args);
        },
      };
      const atlasQuotes: StudioQuoteSource = {
        async quote({ candidate }) {
          return candidate.provider === "atlasCloud" && candidate.model === "kwaivgi/kling-v3.0-pro/image-to-video"
            ? { ...candidate, ref: "fake-atlas-video", accountId: ACCOUNT, maximumMicroUsd: 100_000, source: "provider_facts", current: true } : null;
        },
      };
      const result = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, take.actionId, take.production.revision), { ...w.runtime, transport, quotes: atlasQuotes });
      const submits = fake.requests.filter((item) => item.method === "POST");
      expect(boundFrames).toContainEqual(take.payload.startFrame);
      if (change) {
        expect(result.outcome).toMatchObject({ outcome: "not_submitted", reason: "dispatch_refused" });
        expect(submits).toHaveLength(0);
        const operation = await operationOf(w.db, "shot/SH02/take/1");
        expect(operation).toMatchObject({ state: "not_submitted", actualMicros: 0 });
        expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "take/SH02/1" })).toBeNull();
      } else {
        expect(submits).toHaveLength(1);
        expect(submits[0]?.json).toMatchObject({ image: url });
        expect(result.outcome.outcome).toBe("waiting_provider");
      }
    });
  }

  for (const mode of ["sync", "poll"] as const) {
    test(`take ${mode} result keeps its receipt when the approved still moves before publication`, async () => {
      const w = await world();
      const still = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
      await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, still.actionId, still.production.revision), w.runtime);
      await judgeStill(w.db, w.seeded.release, "SH02", { decision: "approve" });
      const take = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "take" }, { release: w.seeded.release, clock });
      const outputPath = studioArtifactPointerPath(ACCOUNT, PRODUCTION, "take/SH02/1");
      let receiptWritten = false;
      let outputReads = 0;
      let moved = false;
      const racing: StateDatabase = {
        async get<V>(path: string): Promise<V | null> {
          const value = await w.db.get<V>(path);
          if (receiptWritten && path === outputPath && ++outputReads === 2) { moved = true; await reviseApprovedStill(w.db); }
          return value;
        },
        listActions: w.db.listActions.bind(w.db),
        async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
          let madeReceipt = false;
          const value = await w.db.transaction((tx) => body({
            ...tx,
            create(path, record) {
              if (path.endsWith("/studioResultReceipt/current")) madeReceipt = true;
              tx.create(path, record);
            },
          }));
          if (madeReceipt) receiptWritten = true;
          return value;
        },
      };
      let sends = 0;
      let polls = 0;
      const transport: StudioMediaTransport = {
        prepare: w.transport.prepare.bind(w.transport),
        async send() { sends++; return mode === "sync" ? { providerJobId: null, result: { bytes: TAKE_BYTES, mediaType: "video/mp4" } } : { providerJobId: "fake-job", pending: true }; },
        async poll() { polls++; return { state: "result", bytes: TAKE_BYTES, mediaType: "video/mp4", evidence: null }; },
      };
      const finished = await executeStudioGeneration(racing, ADDRESS, await claim(w.db, take.actionId, take.production.revision), { ...w.runtime, transport });
      expect(moved).toBe(true);
      expect(finished.outcome).toMatchObject({ outcome: "failed", reason: "approved_still_changed" });
      expect(sends).toBe(1);
      expect(polls).toBe(mode === "poll" ? 1 : 0);
      expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "take/SH02/1" })).toBeNull();
      const operation = await operationOf(w.db, "shot/SH02/take/1");
      if (operation === null) throw new Error("missing take operation");
      const receipt = await readStudioOperationResult(w.db, ADDRESS, operation);
      expect(receipt).toMatchObject({ actionId: take.actionId, operationId: operation.id, requestDigest: operation.requestDigest, dispatchNonce: operation.dispatchNonce });
      expect(operation).toMatchObject({ state: "result_ready", resultDigest: receipt?.digest });
    });
  }

});

describe("cancel, failure, transforms and the outstanding action (L29, L30, L37)", () => {
  test("a route held before dispatch cancels its unsent reservation", async () => {
    const w = await world();
    const queued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const lease = await claim(w.db, queued.actionId, queued.production.revision);
    const begun = await beginStudioGeneration(w.db, ADDRESS, lease, w.runtime);
    const transport = {
      prepare: w.transport.prepare.bind(w.transport),
      send: w.transport.send.bind(w.transport),
      assertCanDispatch: () => { throw new StudioAdmissionHeld("route_unavailable", "The route is held."); },
    };
    const done = await executeStudioGeneration(w.db, ADDRESS, lease, { ...w.runtime, transport });
    expect(done.outcome).toMatchObject({ outcome: "not_submitted", operationId: begun.operation.id, reason: "route_unavailable" });
    expect((await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, begun.operation.id)))?.state).toBe("not_submitted");
    expect((await new BudgetRepository(w.db, ACCOUNT).getProductionBudget(PRODUCTION))?.reservedMicros).toBe(0);
    expect(w.transport.sent).toHaveLength(0);
  });

  test("a generic dispatch conflict retains its reservation and does not classify the picture stale", async () => {
    const w = await world();
    const queued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const lease = await claim(w.db, queued.actionId, queued.production.revision);
    const begun = await beginStudioGeneration(w.db, ADDRESS, lease, w.runtime);
    const transport = {
      prepare: w.transport.prepare.bind(w.transport),
      send: w.transport.send.bind(w.transport),
      assertCanDispatch: () => { throw new StateConflict("unrelated conflict"); },
    };
    await expect(executeStudioGeneration(w.db, ADDRESS, lease, { ...w.runtime, transport })).rejects.toThrow("unrelated conflict");
    expect(await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, begun.operation.id))).toMatchObject({ state: "dispatching", dispatchConsumed: false });
    expect((await new BudgetRepository(w.db, ACCOUNT).getProductionBudget(PRODUCTION))?.reservedMicros).toBeGreaterThan(0);
    expect(w.transport.sent).toHaveLength(0);
  });

  test("a held route cancels an issued but unconsumed permit without a debit", async () => {
    const w = await world();
    const queued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const lease = await claim(w.db, queued.actionId, queued.production.revision);
    const begun = await beginStudioGeneration(w.db, ADDRESS, lease, w.runtime);
    const operations = new OperationRepository(w.db, ACCOUNT, { maxClockSkewMs: 0, clock, authority: createStudioOperationAuthority({
      db: w.db, accountId: ACCOUNT, transport: w.transport, quotes,
      context: async (productionId) => {
        const loaded = await loadStudioGenerationContext(w.db, { accountId: ACCOUNT, productionId }, w.seeded.release);
        return { state: loaded.state, run: loaded.run, review: loaded.review };
      },
      clock,
    }) });
    await operations.authorizeDispatch({ operationId: begun.operation.id, productionId: PRODUCTION, expectedRevision: lease.expectedRevision, lease: lease.lease });
    const transport: StudioMediaTransport = {
      prepare: w.transport.prepare.bind(w.transport), send: w.transport.send.bind(w.transport),
      assertCanDispatch: () => { throw new StudioAdmissionHeld("route_unavailable", "The route is held."); },
    };
    const done = await executeStudioGeneration(w.db, ADDRESS, lease, { ...w.runtime, transport });
    expect(done.outcome).toMatchObject({ outcome: "not_submitted", reason: "route_unavailable" });
    expect(await operations.getOperation(begun.operation.id)).toMatchObject({ state: "not_submitted", actualMicros: 0 });
    expect(await new BudgetRepository(w.db, ACCOUNT).getProductionBudget(PRODUCTION)).toMatchObject({ reservedMicros: 0, spentMicros: 0 });
    expect(w.transport.sent).toHaveLength(0);
  });

  test("a route held while rebuilding an unsent request releases its reservation", async () => {
    const w = await world();
    const queued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const lease = await claim(w.db, queued.actionId, queued.production.revision);
    const begun = await beginStudioGeneration(w.db, ADDRESS, lease, w.runtime);
    const transport: StudioMediaTransport = {
      async prepare() { throw new StudioAdmissionHeld("route_unavailable", "The route is held."); },
      async send() { throw new Error("must not submit"); },
    };
    const done = await executeStudioGeneration(w.db, ADDRESS, lease, { ...w.runtime, transport });
    expect(done.outcome).toMatchObject({ outcome: "not_submitted", operationId: begun.operation.id, reason: "route_unavailable" });
    expect((await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, begun.operation.id)))?.state).toBe("not_submitted");
    expect((await new BudgetRepository(w.db, ACCOUNT).getProductionBudget(PRODUCTION))?.reservedMicros).toBe(0);
  });

  test("a dispatched held take advances its number, while an unsent hold reuses it", async () => {
    const w = await world();
    const { state } = await loadStudioGenerationContext(w.db, ADDRESS, w.seeded.release);
    const held = { unitId: shotUnit("SH02").id, kind: "take", n: 1, outcome: "held", operationId: "dispatched" } as StudioAttempt;
    expect(nextAttemptNumber(state, { attempts: [held] }, "take", "SH02")).toBe(2);
    expect(nextAttemptNumber(state, { attempts: [{ ...held, operationId: null }] }, "take", "SH02")).toBe(1);
    expect(nextAttemptNumber(state, { attempts: [{ ...held, outcome: "not_submitted" }] }, "take", "SH02")).toBe(1);
  });

  test("cancel then re-enqueue admits at admission ordinal 1 under a new action; the cancelled attempt is not_submitted and its operation is not_submitted", async () => {
    const w = await world();
    const first = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const lease = await claim(w.db, first.actionId, first.production.revision);
    const begun = await beginStudioGeneration(w.db, ADDRESS, lease, w.runtime);
    expect(begun.operation.state).toBe("reserved");

    const cancelled = await cancelStudioGeneration(w.db, ADDRESS, lease, w.runtime);
    expect(cancelled.outcome).toEqual({ outcome: "not_submitted", operationId: begun.operation.id });
    expect((await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, begun.operation.id)))!.state).toBe("not_submitted");
    expect((await attemptsOf(w.db)).map((item) => item.outcome)).toEqual(["not_submitted"]);

    const second = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    expect(second.actionId).not.toBe(first.actionId);
    expect(second.payload.logicalStepId).toBe("shot/SH02/still/1");
    expect(second.payload.expectedOrdinal).toBe(1);

    await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, second.actionId, second.production.revision), w.runtime);
    const readmitted = await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, hostedOperationId(PRODUCTION, "shot/SH02/still/1", 1)));
    expect(readmitted!.admissionOrdinal).toBe(1);
    expect(readmitted!.state).toBe("result_ready");
  });

  test("a provider failure finishes with a failed attempt and no revision; the operation is unknown and the shot refuses its next still (L47)", async () => {
    const w = await world();
    const first = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    w.transport.failNext = "upstream returned 500";
    const finished = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, first.actionId, first.production.revision), w.runtime);
    expect(finished.outcome).toMatchObject({ outcome: "failed", reason: "upstream returned 500" });
    expect(await readStudioArtifact(w.db, { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "shot-still/SH02/1" })).toBeNull();
    const attempts = await attemptsOf(w.db);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ outcome: "failed", n: 1 });
    expect((await operationOf(w.db, "shot/SH02/still/1"))!.state).toBe("unknown");
    expect((await w.db.get<Action>(hostedActionPath(ACCOUNT, first.actionId)))!.status).toBe("failed");

    const refusal = await refusalOf(enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock }));
    expect(refusal.reasons).toContain("submission_unknown");
    expect(refusal.message).toContain((await operationOf(w.db, "shot/SH02/still/1"))!.id);
  });

  test("the composite still for SH01 is a transform: no selection, no operation; the renderer's bytes become shot-still/SH01/1 with origin transform", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
    expect(enqueued.payload.mode).toBe("transform");
    expect(enqueued.payload.operationClass).toBeNull();
    const finished = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), w.runtime);
    expect(finished.outcome).toMatchObject({ outcome: "result", artifactId: "shot-still/SH01/1", operationId: null });
    expect(w.transport.prepared).toHaveLength(0);
    expect(await w.db.get(hostedOperationPath(ACCOUNT, hostedOperationId(PRODUCTION, "shot/SH01/still/1", 0)))).toBeNull();
    const artifact = await readStudioArtifact(w.db, { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "shot-still/SH01/1" });
    expect(artifact!.revision.origin).toBe("transform");
    expect(artifact!.revision.inputs?.length).toBeGreaterThan(0);
    expect(await attemptsOf(w.db)).toEqual([expect.objectContaining({ mode: "transform", operationId: null, outcome: "result" })]);
  });

  test("a composite whose board approval was withdrawn finishes unsubmitted without using an attempt", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const before = await loadStudioGenerationContext(w.db, ADDRESS, w.seeded.release);
    const used = studioShotAttempts({ ...before, policy: before.state.policy, shotId: "SH01" }).still.used;
    const board = await openStudioIntentReview(w.db, ADDRESS, "board", { release: w.seeded.release, eligibleReviewersByRole: REVIEWERS, viewingDigests: [], workingDocumentsShown: [] }, { clock });
    const prepared = await prepareStudioDecision(w.db, ADDRESS, { actor: APPROVER_1, version: board.version, decision: { value: "reject", reason: "The composition needs to change." } }, { clock });
    await recordStudioDecision(w.db, ADDRESS, { challengeId: prepared.challengeId, actor: APPROVER_1, response: { challengeId: prepared.challengeId, credentialId: CREDENTIAL } }, { verifier, clock });

    let renders = 0;
    const renderer: StudioStillRenderer = { ...w.runtime.renderer!, async render(input) { renders++; return w.runtime.renderer!.render(input); } };
    const lease = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    const finished = await executeStudioGeneration(w.db, ADDRESS, lease, { ...w.runtime, renderer });
    expect(finished.outcome).toMatchObject({ outcome: "not_submitted", operationId: null, reason: "request_changed" });
    expect(await w.db.get<Action>(hostedActionPath(ACCOUNT, enqueued.actionId))).toMatchObject({ status: "succeeded", owner: null, claimId: null });
    const attempts = await attemptsOf(w.db);
    expect(attempts).toEqual([expect.objectContaining({ mode: "transform", operationId: null, outcome: "not_submitted" })]);
    expect(studioShotAttempts({ ...before, run: { ...before.run, attempts }, policy: before.state.policy, shotId: "SH01" }).still.used).toBe(used);
    expect(await new ProductionRepository(w.db, ACCOUNT, { maxClockSkewMs: 0, clock }).claim(PRODUCTION, enqueued.actionId, finished.production.revision, "worker", "claim-again", LEASE_MS)).toBeNull();
    expect(renders).toBe(0);
    expect(w.transport.prepared).toHaveLength(0);
    expect(w.transport.sent).toHaveLength(0);
    expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "shot-still/SH01/1" })).toBeNull();
  });

  test("source excerpt stills render only while their queued board study remains approved", async () => {
    for (const withdrawn of [false, true]) {
      const w = await world({ stillSource: "source_excerpt" });
      const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
      expect(enqueued.payload.mode).toBe("transform");
      const before = await loadStudioGenerationContext(w.db, ADDRESS, w.seeded.release);
      const used = studioShotAttempts({ ...before, policy: before.state.policy, shotId: "SH01" }).still.used;
      if (withdrawn) {
        const board = await openStudioIntentReview(w.db, ADDRESS, "board", { release: w.seeded.release, eligibleReviewersByRole: REVIEWERS, viewingDigests: [], workingDocumentsShown: [] }, { clock });
        const prepared = await prepareStudioDecision(w.db, ADDRESS, { actor: APPROVER_1, version: board.version, decision: { value: "reject", reason: "Use another study." } }, { clock });
        await recordStudioDecision(w.db, ADDRESS, { challengeId: prepared.challengeId, actor: APPROVER_1, response: { challengeId: prepared.challengeId, credentialId: CREDENTIAL } }, { verifier, clock });
      }
      let renders = 0;
      const renderer: StudioStillRenderer = { ...w.runtime.renderer!, async render(input) { renders++; return w.runtime.renderer!.render(input); } };
      const finished = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), { ...w.runtime, renderer });
      expect(finished.outcome).toMatchObject(withdrawn
        ? { outcome: "not_submitted", operationId: null, reason: "request_changed" }
        : { outcome: "result", artifactId: "shot-still/SH01/1", operationId: null });
      expect(renders).toBe(withdrawn ? 0 : 1);
      expect(w.transport.sent).toHaveLength(0);
      const attempts = await attemptsOf(w.db);
      expect(attempts).toEqual([expect.objectContaining({ mode: "transform", operationId: null, outcome: withdrawn ? "not_submitted" : "result" })]);
      if (withdrawn) {
        expect(studioShotAttempts({ ...before, run: { ...before.run, attempts }, policy: before.state.policy, shotId: "SH01" }).still.used).toBe(used);
        expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "shot-still/SH01/1" })).toBeNull();
      }
    }
  });

  test("a transient composite guard conflict does not finish valid work as stale", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const lease = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    const pointerPath = studioArtifactPointerPath(ACCOUNT, PRODUCTION, "board-study/SH01");
    let fail = true, renders = 0;
    const db: StateDatabase = {
      get: (path) => w.db.get(path),
      listActions: (accountId, productionId) => w.db.listActions(accountId, productionId),
      transaction: (body) => w.db.transaction((tx) => body({
        ...tx,
        get<T>(path: string) {
          if (path === pointerPath && fail) { fail = false; throw new StateConflict("transient guard conflict"); }
          return tx.get<T>(path);
        },
      })),
    };
    const renderer: StudioStillRenderer = { ...w.runtime.renderer!, async render(input) { renders++; return w.runtime.renderer!.render(input); } };
    await expect(executeStudioGeneration(db, ADDRESS, lease, { ...w.runtime, renderer })).rejects.toThrow("transient guard conflict");
    expect(fail).toBe(false);
    expect(await attemptsOf(w.db)).toHaveLength(0);
    expect(await w.db.get<Action>(hostedActionPath(ACCOUNT, enqueued.actionId))).toMatchObject({ status: "running", claimId: lease.lease.claimId });
    expect(renders).toBe(0);
    expect(w.transport.sent).toHaveLength(0);
  });

  test("an outstanding action blocks a second enqueue", async () => {
    const w = await world();
    await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const refusal = await refusalOf(enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH03", artifact: "shot-still" }, { release: w.seeded.release, clock }));
    expect(refusal.message).toBe("an action is outstanding");
  });

  test("a held selection finishes the action as held, with one held attempt that counts against no budget and no request prepared", async () => {
    const w = await world();
    await w.db.transaction(async (tx) => {
      tx.set(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 2, classes: { "shot-video": { maxOperationMicroUsd: 8_000_000 } } });
    });
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const finished = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), w.runtime);
    expect(finished.outcome).toMatchObject({ outcome: "held", reason: "spend_refused" });
    expect((await attemptsOf(w.db)).map((item) => item.outcome)).toEqual(["held"]);
    expect(w.transport.prepared).toHaveLength(0);
    const action = await w.db.get<Action>(hostedActionPath(ACCOUNT, enqueued.actionId));
    expect(action!.status).toBe("succeeded");
  });

  test("a review decision recorded after the reservation refuses dispatch, and the reservation is then cancelled as not submitted", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const lease = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    const begun = await beginStudioGeneration(w.db, ADDRESS, lease, w.runtime);
    expect(begun.operation.state).toBe("reserved");

    // A screener's decision lands after the reservation: the review head moves, so the reserved admission no longer stands.
    await openStudioIntentReview(w.db, ADDRESS, "screening", { release: w.seeded.release, eligibleReviewersByRole: { screener: [SCREENER] }, viewingDigests: [], workingDocumentsShown: [] }, { clock });
    await decideSingle(w.db, SCREENER, "approve");

    const authority = createStudioOperationAuthority({
      db: w.db,
      accountId: ACCOUNT,
      transport: w.runtime.transport,
      quotes,
      context: async (productionId) => {
        const loaded = await loadStudioGenerationContext(w.db, { accountId: ACCOUNT, productionId }, w.seeded.release);
        return { state: loaded.state, run: loaded.run, review: loaded.review };
      },
      clock,
    });
    const operations = new OperationRepository(w.db, ACCOUNT, { maxClockSkewMs: 0, clock, authority });
    const request = { operationId: begun.operation.id, productionId: PRODUCTION, expectedRevision: lease.expectedRevision, lease: lease.lease };
    await expect(operations.authorizeDispatch(request)).rejects.toThrow("moved after the admission it was reserved");
    expect(w.transport.sent).toHaveLength(0);
    expect((await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, begun.operation.id)))!.state).toBe("reserved");

    const cancelled = await cancelStudioGeneration(w.db, ADDRESS, lease, w.runtime);
    expect(cancelled.outcome).toEqual({ outcome: "not_submitted", operationId: begun.operation.id });
    expect((await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, begun.operation.id)))!.state).toBe("not_submitted");
  });
});

/** A transport that answers, then lets the lease expire before the finish, as a crash between the answer and the finish leaves it. */
class AnswerThenExpire extends RecordingTransport {
  readonly expire: () => void;
  constructor(expire: () => void) {
    super();
    this.expire = expire;
  }
  override async send(prepared: StudioPreparedTransport): Promise<StudioSendResult> {
    const sent = await super.send(prepared);
    this.expire();
    return sent;
  }
}

/** A transport whose request carries a per-prepare nonce in its body digest: each preparation differs. */
class NoncedTransport extends RecordingTransport {
  private calls = 0;
  override async prepare(request: StudioGenerationRequest): Promise<StudioPreparedTransport> {
    const prepared = await super.prepare(request);
    this.calls += 1;
    return { ...prepared, transport: { ...prepared.transport, bodyDigest: operationInputDigest({ body: prepared.transport.bodyDigest, nonce: this.calls } as unknown as Json) } };
  }
}

/** An artifact store whose writes fail, as a crash after the provider answered and before its bytes are kept leaves it. */
class FailingArtifacts extends MemoryArtifacts {
  override async put(): Promise<never> {
    throw new Error("store unavailable");
  }
}

describe("recovery, retries and fences: a provider answer is never lost or resent, a hold or a cancel is retried (L29, L37)", () => {
  const STILL = { shotId: "SH02", artifact: "shot-still" } as const;

  test("the running release invalidates old plan evidence, blocks generation, and after-act reruns the free check", async () => {
    const w = await world();
    const releaseA = w.seeded.release;
    const instrument = releaseA.instruments["plan-preflight"];
    if (instrument === undefined || instrument.implementationDigest === null) throw new Error("fixture plan instrument is not armed");
    const releaseB = { ...releaseA, instruments: { ...releaseA.instruments, "plan-preflight": { ...instrument, implementationDigest: studioDigest({ release: "new-plan-implementation" }) } } };
    const planStatus = (context: StudioGenerationContext) => context.evaluation.graph.stations.flatMap((station) => station.units).find((unit) => unit.id === INTENT_UNIT.id)?.gates.find((gate) => gate.id === "plan")?.status;
    const before = await loadStudioGenerationContext(w.db, ADDRESS, releaseA);
    const oldPlan = before.run.evidence.filter((item) => item.unitId === INTENT_UNIT.id && item.gate === "plan" && item.authority === "instrument");
    expect(oldPlan).toHaveLength(1);
    expect(planStatus(before)).toBe("passed");
    const decisions = await loadStudioReviewState(w.db, ADDRESS);
    const moved = await loadStudioGenerationContext(w.db, ADDRESS, releaseB);
    expect(planStatus(moved)).not.toBe("passed");
    await expect(enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: releaseB, clock })).rejects.toThrow(/intent has not passed/);
    expect(await readOperationLedger(w.db, ACCOUNT, PRODUCTION)).toEqual([]);
    await afterStudioAct({ db: w.db, release: releaseB, clock, leaseMs: LEASE_MS, maxClockSkewMs: 0, agentReadiness: fixedAgentReadiness(), interpreter: null, isProven: createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir())) }, ADDRESS, { kind: "commission" });
    const after = await loadStudioGenerationContext(w.db, ADDRESS, releaseB);
    const freeNodes = studioEvidenceNodes(after.state).filter((node) => node.unitKind === INTENT_UNIT.kind && node.gate === "plan" && node.authority === "instrument"
      && studioInstrumentCost({ node, state: after.state, unit: INTENT_UNIT, release: releaseB, registry: STUDIO_INSTRUMENTS() }) === "free").map((node) => node.instrument);
    const freeBinding = studioGateBinding(after.state, INTENT_UNIT, "plan", "instrument", { cost: "free", instruments: freeNodes });
    if (!freeBinding.ok) throw new Error("new free plan binding unavailable");
    expect(after.run.evidence.filter((item) => item.unitId === INTENT_UNIT.id && item.gate === "plan" && item.authority === "instrument" && item.cost === "free" && studioDigest(item.binding) === studioDigest(freeBinding.binding)).length).toBeGreaterThan(0);
    expect(await loadStudioReviewState(w.db, ADDRESS)).toEqual(decisions);
    expect(await readOperationLedger(w.db, ACCOUNT, PRODUCTION)).toEqual([]);
  });

  test("an acknowledged Atlas still with legacy steering completes and publishes without another submit", async () => {
    const w = await world();
    const first = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, first.actionId, first.production.revision), w.runtime);
    await judgeStill(w.db, w.seeded.release, "SH02", { decision: "reject", reason: "make the sky brighter" });
    const next = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const fake = createAtlasWireFake();
    const transport = createStudioStillTransport({ fal: { apiKey: "test-key" }, atlas: { apiKey: "test-key", fetch: fake.fetch } });
    const legacyTransport: StudioMediaTransport = {
      ...transport,
      async prepare(request) {
        if (!("steering" in request)) throw new Error("expected a still request");
        const prompt = [request.prompt, ...request.steering.map((item) => `Avoid: ${item}`)].join("\n");
        return transport.prepare({ ...request, prompt, steering: [] });
      },
    };
    const atlasQuotes: StudioQuoteSource = {
      async quote({ candidate }) {
        if (candidate.provider !== "atlasCloud" || candidate.model !== "atlas:black-forest-labs/flux-dev") return null;
        return { ...candidate, ref: `atlas-old/${candidate.model}`, accountId: ACCOUNT, maximumMicroUsd: 100_000, source: "provider_facts", current: true };
      }
    };
    const runtime: StudioGenerationRuntime = {
      ...w.runtime, transport: legacyTransport, quotes: atlasQuotes, downloadMedia: async (_endpoint, url) => {
        const response = await fake.fetch(url);
        return { bytes: new Uint8Array(await response.arrayBuffer()), mediaType: response.headers.get("content-type") ?? "image/png" };
      }
    };
    const waiting = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, next.actionId, next.production.revision), runtime);
    expect(waiting.outcome.outcome).toBe("waiting_provider");
    const admitted = await operationOf(w.db, "shot/SH02/still/2");
    expect(admitted?.state).toBe("acknowledged");
    expect(admitted?.provider).toBe("atlasCloud");
    const submittedBody = fake.requests.find((item) => item.method === "POST")?.json;
    if (typeof submittedBody !== "object" || submittedBody === null || !("prompt" in submittedBody)) throw new Error("missing Atlas prompt");
    expect(submittedBody.prompt).toContain("Avoid: make the sky brighter");
    const upgraded = { ...runtime, transport };
    const processing = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, next.actionId, next.production.revision), upgraded);
    expect(processing.outcome.outcome).toBe("waiting_provider");
    if (admitted === null) throw new Error("missing admitted operation");
    const finalClaim = await claim(w.db, next.actionId, next.production.revision);
    await w.db.transaction(async (tx) => tx.set(hostedOperationPath(ACCOUNT, admitted.id), { ...admitted, transportDigest: "f".repeat(64) }));
    await expect(executeStudioGeneration(w.db, ADDRESS, finalClaim, upgraded)).rejects.toThrow("the acknowledged request no longer matches its admission");
    expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "shot-still/SH02/2" })).toBeNull();
    await w.db.transaction(async (tx) => tx.set(hostedOperationPath(ACCOUNT, admitted.id), admitted));
    const finished = await executeStudioGeneration(w.db, ADDRESS, finalClaim, upgraded);
    expect(finished.outcome).toMatchObject({ outcome: "result", artifactId: "shot-still/SH02/2" });
    const artifact = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "shot-still/SH02/2" });
    expect(artifact?.revision.operationId).toBe(admitted?.id);
    expect((await operationOf(w.db, "shot/SH02/still/2"))?.state).toBe("result_ready");
    expect(fake.requests.filter((item) => item.method === "POST")).toHaveLength(1);
  });

  test("a provider answer after lease expiry stays unknown and is not resent", async () => {
    const w = await world();
    let now = CLOCK_MS;
    const clockNow = () => now;
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const first = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    const crashing = new AnswerThenExpire(() => {
      now = CLOCK_MS + LEASE_MS + 1_000;
    });
    await expect(executeStudioGeneration(w.db, ADDRESS, first, { ...w.runtime, transport: crashing, clock: clockNow })).rejects.toThrow("stale or expired lease");
    expect(crashing.sent).toHaveLength(1);
    expect((await operationOf(w.db, "shot/SH02/still/1"))!.state).toBe("dispatching");
    expect(await attemptsOf(w.db)).toHaveLength(0);

    const fresh = await new ProductionRepository(w.db, ACCOUNT, { maxClockSkewMs: 0, clock: clockNow }).claim(PRODUCTION, enqueued.actionId, first.expectedRevision, "worker", "claim-2", LEASE_MS);
    if (fresh === null) throw new Error("the fresh claim failed");
    const finished = await executeStudioGeneration(w.db, ADDRESS, { lease: fresh, expectedRevision: first.expectedRevision }, { ...w.runtime, clock: clockNow });
    expect(finished.outcome).toMatchObject({ outcome: "failed", reason: "dispatched; its result was not recorded" });
    expect((await operationOf(w.db, "shot/SH02/still/1"))!.state).toBe("unknown");
    expect(w.transport.sent).toHaveLength(0);
    expect(await attemptsOf(w.db)).toHaveLength(1);
    expect(await readStudioArtifact(w.db, { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "shot-still/SH02/1" })).toBeNull();
    expect((await w.db.get<Action>(hostedActionPath(ACCOUNT, enqueued.actionId)))!.status).toBe("failed");
  });

  test("a crash after dispatch with no result recorded finishes failed on a fresh claim, without a second provider call", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const first = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    const crashing = new RecordingTransport();
    await expect(executeStudioGeneration(w.db, ADDRESS, first, { ...w.runtime, transport: crashing, artifacts: new FailingArtifacts() })).rejects.toThrow("store unavailable");
    expect(crashing.sent).toHaveLength(1);
    expect((await operationOf(w.db, "shot/SH02/still/1"))!.state).toBe("acknowledged");

    const later = () => CLOCK_MS + LEASE_MS + 1_000;
    const fresh = await new ProductionRepository(w.db, ACCOUNT, { maxClockSkewMs: 0, clock: later }).claim(PRODUCTION, enqueued.actionId, first.expectedRevision, "worker", "claim-2", LEASE_MS);
    if (fresh === null) throw new Error("the fresh claim failed");
    const finished = await executeStudioGeneration(w.db, ADDRESS, { lease: fresh, expectedRevision: first.expectedRevision }, { ...w.runtime, clock: later });
    expect(finished.outcome).toMatchObject({ outcome: "failed", reason: "dispatched; its result was not recorded" });
    expect(w.transport.sent).toHaveLength(0);
    expect((await attemptsOf(w.db)).map((item) => item.outcome)).toEqual(["failed"]);
    expect((await w.db.get<Action>(hostedActionPath(ACCOUNT, enqueued.actionId)))!.status).toBe("failed");
    expect((await operationOf(w.db, "shot/SH02/still/1"))!.state).toBe("acknowledged");
  });

  test("an acknowledged synchronous still with an unsaved result resumes as route F without resending", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const first = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    const crashing = new RecordingTransport();
    const prepare = crashing.prepare.bind(crashing);
    crashing.prepare = async (request) => {
      const prepared = await prepare(request);
      return { ...prepared, transport: { ...prepared.transport, endpointId: "fal.flux" } };
    };
    const falQuotes: StudioQuoteSource = {
      async quote({ candidate }) {
        return candidate.provider === "fal" && candidate.model === "fal-ai/flux/dev"
          ? { ...candidate, ref: "fal", accountId: ACCOUNT, maximumMicroUsd: 100_000, source: "provider_facts", current: true } : null;
      },
    };
    const runtime = { ...w.runtime, quotes: falQuotes, transport: crashing };
    await expect(executeStudioGeneration(w.db, ADDRESS, first, { ...runtime, artifacts: new FailingArtifacts() })).rejects.toThrow("store unavailable");
    const later = () => CLOCK_MS + LEASE_MS + 1_000;
    const fresh = await new ProductionRepository(w.db, ACCOUNT, { maxClockSkewMs: 0, clock: later }).claim(PRODUCTION, enqueued.actionId, first.expectedRevision, "worker", "claim-2", LEASE_MS);
    if (fresh === null) throw new Error("the fresh claim failed");
    const finished = await executeStudioGeneration(w.db, ADDRESS, { lease: fresh, expectedRevision: first.expectedRevision }, { ...runtime, clock: later });
    expect(finished.outcome).toMatchObject({ outcome: "held", reason: "submission_unknown", route: "F" });
    expect(crashing.sent).toHaveLength(1);
    expect((await attemptsOf(w.db)).map((item) => item.outcome)).toEqual(["held"]);
    expect((await w.db.get<Action>(hostedActionPath(ACCOUNT, enqueued.actionId)))!.status).toBe("succeeded");
  });

  test("a reserved operation resumes and dispatches under its own claim instead of holding", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const lease = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    await beginStudioGeneration(w.db, ADDRESS, lease, w.runtime);
    const finished = await executeStudioGeneration(w.db, ADDRESS, lease, w.runtime);
    expect(finished.outcome).toMatchObject({ outcome: "result" });
    expect(w.transport.sent).toHaveLength(1);
    expect((await operationOf(w.db, "shot/SH02/still/1"))!.state).toBe("result_ready");
  });

  test("a hold is recorded, and the same shot admits once the cap is restored, under a new action", async () => {
    const w = await world();
    await w.db.transaction(async (tx) => {
      tx.set(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 2, classes: { "shot-video": { maxOperationMicroUsd: 8_000_000 } } });
    });
    const held = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const heldOutcome = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, held.actionId, held.production.revision), w.runtime);
    expect(heldOutcome.outcome).toMatchObject({ outcome: "held" });

    await w.db.transaction(async (tx) => {
      tx.set(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 3, classes: { "shot-still": { maxOperationMicroUsd: 1_000_000_000 }, "shot-video": { maxOperationMicroUsd: 8_000_000 } } });
    });
    const again = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    expect(again.actionId).not.toBe(held.actionId);
    expect(again.payload.logicalStepId).toBe("shot/SH02/still/1");
    const finished = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, again.actionId, again.production.revision), w.runtime);
    expect(finished.outcome).toMatchObject({ outcome: "result" });
    expect((await attemptsOf(w.db)).map((item) => item.outcome)).toEqual(["held", "result"]);
  });

  test("a cancel before admission is retried under a new action and completes", async () => {
    const w = await world();
    const first = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const cancelled = await cancelStudioGeneration(w.db, ADDRESS, await claim(w.db, first.actionId, first.production.revision), w.runtime);
    expect(cancelled.outcome).toEqual({ outcome: "not_submitted", operationId: null });

    const again = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    expect(again.actionId).not.toBe(first.actionId);
    expect(again.payload.expectedOrdinal).toBe(0);
    const finished = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, again.actionId, again.production.revision), w.runtime);
    expect(finished.outcome).toMatchObject({ outcome: "result" });
    expect((await attemptsOf(w.db)).map((item) => item.outcome)).toEqual(["not_submitted", "result"]);
  });

  test("a stale claim's cancel releases no reservation: the lease is checked inside the cancelling transaction", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const lease = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    const begun = await beginStudioGeneration(w.db, ADDRESS, lease, w.runtime);
    const budgets = new BudgetRepository(w.db, ACCOUNT);
    const reserved = (await budgets.getStationBudget(PRODUCTION, "sources"))!.reservedMicros;
    const later = () => CLOCK_MS + LEASE_MS + 1_000;
    expect(await new ProductionRepository(w.db, ACCOUNT, { maxClockSkewMs: 0, clock: later }).claim(PRODUCTION, enqueued.actionId, lease.expectedRevision, "worker", "claim-2", LEASE_MS)).not.toBeNull();

    await expect(cancelStudioGeneration(w.db, ADDRESS, lease, { ...w.runtime, clock: later })).rejects.toThrow(/stale or expired lease|production revision moved/);
    expect((await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, begun.operation.id)))!.state).toBe("reserved");
    expect((await budgets.getStationBudget(PRODUCTION, "sources"))!.reservedMicros).toBe(reserved);
  });

  test("a review between authorization and consumption cancels the unsent operation and permits a fresh attempt", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const lease = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    const begun = await beginStudioGeneration(w.db, ADDRESS, lease, w.runtime);
    const operations = new OperationRepository(w.db, ACCOUNT, {
      maxClockSkewMs: 0,
      clock,
      authority: createStudioOperationAuthority({
        db: w.db,
        accountId: ACCOUNT,
        transport: w.transport,
        quotes,
        context: async (productionId) => {
          const loaded = await loadStudioGenerationContext(w.db, { accountId: ACCOUNT, productionId }, w.seeded.release);
          return { state: loaded.state, run: loaded.run, review: loaded.review };
        },
        clock,
      }),
    });
    const permit = await operations.authorizeDispatch({ operationId: begun.operation.id, productionId: PRODUCTION, expectedRevision: lease.expectedRevision, lease: lease.lease });
    await openStudioIntentReview(w.db, ADDRESS, "screening", { release: w.seeded.release, eligibleReviewersByRole: { screener: [SCREENER] }, viewingDigests: [], workingDocumentsShown: [] }, { clock });
    await decideSingle(w.db, SCREENER, "approve");
    const consume = { permit, productionId: PRODUCTION, expectedRevision: lease.expectedRevision, lease: lease.lease, transport: begun.prepared.transport };
    await expect(operations.consumeDispatch(consume)).rejects.toThrow("studio artifacts or reviews moved after the admission it was reserved");
    expect(await operationOf(w.db, "shot/SH02/still/1")).toMatchObject({ state: "dispatching", dispatchConsumed: false });
    const cancelled = await executeStudioGeneration(w.db, ADDRESS, lease, w.runtime);
    expect(cancelled.outcome).toMatchObject({ outcome: "not_submitted", operationId: begun.operation.id, reason: "dispatch_refused" });
    expect(await operationOf(w.db, "shot/SH02/still/1")).toMatchObject({ state: "not_submitted" });
    expect((await new BudgetRepository(w.db, ACCOUNT).getProductionBudget(PRODUCTION))?.reservedMicros).toBe(0);
    expect(w.transport.sent).toHaveLength(0);
    await expect(operations.consumeDispatch(consume)).rejects.toThrow();

    const retried = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    expect(retried.actionId).not.toBe(enqueued.actionId);
    const finished = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, retried.actionId, retried.production.revision), w.runtime);
    expect(finished.outcome).toMatchObject({ outcome: "result", artifactId: "shot-still/SH02/1" });
    expect(w.transport.sent).toHaveLength(1);
    expect((await attemptsOf(w.db)).map((attempt) => attempt.outcome)).toEqual(["not_submitted", "result"]);
  });

  test("reopening the board after authorization cancels the unsent still and requires a new approval", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const lease = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    const begun = await beginStudioGeneration(w.db, ADDRESS, lease, w.runtime);
    const operations = new OperationRepository(w.db, ACCOUNT, {
      maxClockSkewMs: 0,
      clock,
      authority: createStudioOperationAuthority({
        db: w.db,
        accountId: ACCOUNT,
        transport: w.transport,
        quotes,
        context: async (productionId) => {
          const loaded = await loadStudioGenerationContext(w.db, { accountId: ACCOUNT, productionId }, w.seeded.release);
          return { state: loaded.state, run: loaded.run, review: loaded.review };
        },
        clock,
      }),
    });
    const permit = await operations.authorizeDispatch({ operationId: begun.operation.id, productionId: PRODUCTION, expectedRevision: lease.expectedRevision, lease: lease.lease });
    const state = await loadStudioBindingState(w.db, ADDRESS, w.seeded.release);
    const binding = studioGateBinding(state, INTENT_UNIT, "greenlight");
    if (!binding.ok) throw new Error(`no greenlight binding: ${binding.reasons.join("; ")}`);
    const production = await studioProduction(w.db, ADDRESS);
    await openStudioReviewVersion(w.db, ADDRESS, { stage: "board", subject: { kind: "production" }, binding: binding.binding, eligibleReviewersByRole: REVIEWERS, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production.revision }, { clock });

    const consume = { permit, productionId: PRODUCTION, expectedRevision: lease.expectedRevision, lease: lease.lease, transport: begun.prepared.transport };
    await expect(operations.consumeDispatch(consume)).rejects.toThrow("studio artifacts or reviews moved after the admission it was reserved");
    const cancelled = await executeStudioGeneration(w.db, ADDRESS, lease, w.runtime);
    expect(cancelled.outcome).toMatchObject({ outcome: "not_submitted", operationId: begun.operation.id });
    expect(await operationOf(w.db, "shot/SH02/still/1")).toMatchObject({ state: "not_submitted" });
    expect((await new BudgetRepository(w.db, ACCOUNT).getProductionBudget(PRODUCTION))?.reservedMicros).toBe(0);
    expect(w.transport.sent).toHaveLength(0);
    await expect(operations.consumeDispatch(consume)).rejects.toThrow();
    const refusal = await refusalOf(enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock }));
    expect(refusal.message).toBe("intent has not passed");
    expect(refusal.reasons).toContain("intent");
  });

  test("one preparation serves admission and dispatch: a transport whose preparation differs on every call still dispatches the one it admitted", async () => {
    const w = await world();
    const nonced = new NoncedTransport();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const finished = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), { ...w.runtime, transport: nonced });
    expect(finished.outcome).toMatchObject({ outcome: "result" });
    // L45: admission prepares each eligible candidate; the one bound is the one sent.
    expect(nonced.prepared.length).toBeGreaterThanOrEqual(1);
    expect(nonced.sent).toHaveLength(1);
  });

  test("an acknowledged download refusal records route D and an acknowledged send failure records route E", async () => {
    for (const kind of ["download", "failed"] as const) {
      const w = await world();
      let sends = 0;
      const transport: StudioMediaTransport = {
        ...w.runtime.transport,
        prepare: (request, context) => w.runtime.transport.prepare(request, context),
        async send(_prepared, context) {
          sends++;
          if (kind === "download") {
            if (context === undefined) throw new Error("missing send context");
            await context.downloadMedia(context.operation.endpointId, "https://files.test.invalid/still.png").catch(() => undefined);
          }
          return { providerJobId: "accepted", failed: "provider failed" };
        },
      };
      const runtime: StudioGenerationRuntime = { ...w.runtime, transport, downloadMedia: async () => { throw new StudioMediaFetchRefused("Result unavailable."); } };
      const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
      const result = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), runtime);
      expect(result.outcome).toMatchObject(kind === "download"
        ? { outcome: "held", reason: "route_unavailable", route: "D" }
        : { outcome: "held", reason: "submission_unknown", route: "E" });
      expect((await operationOf(w.db, "shot/SH02/still/1"))?.state).toBe("acknowledged");
      expect(sends).toBe(1);
    }
  });

  test("a synchronous still download refusal is held without a revision or a second send", async () => {
    const w = await world();
    let sends = 0;
    const bindings: StudioMediaFetchBinding[] = [];
    const transport: StudioMediaTransport = {
      ...w.runtime.transport, prepare: (request, context) => w.runtime.transport.prepare(request, context), async send(_prepared, context) {
        sends++;
        if (context === undefined) throw new Error("missing send context");
        try { await context.downloadMedia(context.operation.endpointId, "https://files.test.invalid/still.png"); }
        catch { return { providerJobId: null, failed: "wrapped download refusal" }; }
        throw new Error("the download should have been refused");
      }
    };
    const runtime: StudioGenerationRuntime = {
      ...w.runtime, transport, downloadMedia: async (_endpoint, _url, binding) => {
        bindings.push(binding);
        throw new StudioMediaFetchRefused("This result host is unavailable.");
      }
    };
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const result = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), runtime);
    const operation = await operationOf(w.db, "shot/SH02/still/1");
    expect(result.outcome).toMatchObject({ outcome: "held", reason: "route_unavailable" });
    expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "shot-still/SH02/1" })).toBeNull();
    expect(operation?.state).toBe("unknown");
    expect(operation?.resultDigest).toBeNull();
    expect(bindings).toEqual([{ operationId: operation!.id, operationClass: "shot-still", provider: operation!.provider, model: operation!.model, leaseExpiresAtMs: CLOCK_MS + LEASE_MS }]);
    expect((await new BudgetRepository(w.db, ACCOUNT).getProductionBudget(PRODUCTION))?.reservedMicros).toBe(100_000);
    await expect(enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock })).rejects.toThrow(/submission_unknown/);
    expect(sends).toBe(1);
  });

  for (const branch of ["ack", "fetch", "put", "revision", "size", "success"] as const) {
    test(`a spooled generation result is disposed after ${branch}`, async () => {
      const w = await world();
      const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
      const claimValue = await claim(w.db, enqueued.actionId, enqueued.production.revision);
      const dir = await mkdtemp(join(tmpdir(), "studio-generation-spool-"));
      const path = join(dir, "result");
      const bytes = new TextEncoder().encode("private generation result");
      await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
      let disposed = 0, puts = 0;
      const file = { path, bytes: bytes.length + (branch === "size" ? 1 : 0), async dispose() { disposed++; await rm(dir, { recursive: true, force: true }); } };
      const transport: StudioMediaTransport = {
        prepare: (request, context) => w.runtime.transport.prepare(request, context), async send(_prepared, context) {
          if (branch === "fetch") {
            if (!context) throw new Error("missing context");
            try { await context.downloadMedia(context.operation.endpointId, "https://files.test.invalid/result"); } catch { /* transport returns a result despite refusal */ }
          }
          return { providerJobId: branch === "fetch" ? null : "job-1", result: { file, mediaType: "image/png" } };
        }
      };
      const raw: ArtifactStore = {
        async put(source, type) { puts++; if (branch === "put") throw new Error("put interrupted"); return w.runtime.artifacts.put(typeof source === "string" ? new Uint8Array(await readFile(source)) : source, type); },
        get: (digest) => w.runtime.artifacts.get(digest), verify: (digest) => w.runtime.artifacts.verify(digest),
      };
      const revisionPath = studioArtifactRevisionPath(ACCOUNT, PRODUCTION, "shot-still/SH02/1", 1);
      const db: StateDatabase = {
        get: (key) => w.db.get(key), listActions: (key, id) => w.db.listActions(key, id),
        transaction: (body) => w.db.transaction((tx) => body({
          ...tx,
          create<T>(key: string, value: T) { if (branch === "revision" && key === revisionPath) throw new Error("revision interrupted"); tx.create(key, value); },
          set<T>(key: string, value: T) { if (branch === "ack" && typeof value === "object" && value !== null && "state" in value && value.state === "acknowledged") throw new Error("ack interrupted"); tx.set(key, value); },
        })),
      };
      const runtime: StudioGenerationRuntime = { ...w.runtime, transport, artifacts: raw, downloadMedia: async () => { throw new StudioMediaFetchRefused("Result unavailable."); } };
      try {
        const result = branch === "success" || branch === "fetch" ? await executeStudioGeneration(db, ADDRESS, claimValue, runtime) : null;
        if (result === null) await expect(executeStudioGeneration(db, ADDRESS, claimValue, runtime)).rejects.toThrow();
        expect(disposed).toBe(1);
        await expect(access(dir)).rejects.toThrow();
        const operation = await operationOf(w.db, "shot/SH02/still/1");
        const action = await w.db.get<Action>(hostedActionPath(ACCOUNT, enqueued.actionId));
        expect(JSON.stringify(action)).not.toContain(path);
        expect(JSON.stringify(operation)).not.toContain(path);
        expect((await new BudgetRepository(w.db, ACCOUNT).getProductionBudget(PRODUCTION))?.reservedMicros).toBe(100_000);
        if (branch === "success") {
          expect(result!.outcome.outcome).toBe("result");
          expect(operation?.state).toBe("result_ready");
          expect(action?.status).toBe("succeeded");
        } else if (branch === "fetch") {
          expect(result!.outcome).toMatchObject({ outcome: "held", reason: "route_unavailable" });
          expect(operation?.state).toBe("unknown");
          expect(action?.status).toBe("succeeded");
        } else {
          expect(operation?.state).toBe(branch === "ack" ? "dispatching" : "acknowledged");
          expect(action?.status).toBe("running");
        }
        if (branch === "size") expect(puts).toBe(0);
      } finally { await rm(dir, { recursive: true, force: true }); }
    });
  }

  test("a 2 MiB spooled generation result persists with a 1 MiB cache", async () => {
    const w = await world();
    const root = await mkdtemp(join(tmpdir(), "studio-capped-generation-"));
    const spool = join(root, "spool"), path = join(spool, "result"), cache = join(root, "cache");
    const bytes = new Uint8Array(2 * 1024 * 1024).fill(0x5a);
    const driver = new MemoryGcsStorageDriver();
    const store = new GcsArtifactStore({ bucket: "test-bucket", storageDriver: driver, localCacheDir: cache, prefix: "store-v2", immutableWrites: true, cache: { maxBytes: 1024 * 1024, requireScope: true } });
    try {
      await mkdir(spool);
      await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
      const transport: StudioMediaTransport = { prepare: (request, context) => w.runtime.transport.prepare(request, context), async send() { return { providerJobId: "job-1", result: { file: { path, bytes: bytes.length, async dispose() { await rm(spool, { recursive: true, force: true }); } }, mediaType: "image/png" } }; } };
      const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
      const lease = await claim(w.db, enqueued.actionId, enqueued.production.revision);
      const result = await withArtifactScope({ untilMs: 0 }, () => executeStudioGeneration(w.db, ADDRESS, lease, { ...w.runtime, artifacts: store, transport }));
      if (result.outcome.outcome !== "result") throw new Error("missing result");
      const hex = result.outcome.digest.slice(7);
      const remote = await driver.download("test-bucket", `store-v2/sha256/${hex.slice(0, 2)}/${hex}`);
      expect(remote?.bytes.byteLength).toBe(bytes.byteLength);
      expect(`sha256:${createHash("sha256").update(remote!.bytes).digest("hex")}`).toBe(result.outcome.digest);
      await expect(access(spool)).rejects.toThrow();
      await expect(access(cache)).rejects.toThrow();
    } finally { await store.dispose(); await rm(root, { recursive: true, force: true }); }
  });

  for (const customStore of [false, true]) {
    test(`a stolen generation claim publishes no grant or revision with ${customStore ? "the injected" : "the default"} result store`, async () => {
      const w = await world();
      let now = CLOCK_MS;
      let digest = "";
      let selectedStore = false;
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const raw: ArtifactStore = {
        async put(source, mediaType) {
          const bytes = typeof source === "string" ? new TextEncoder().encode(source) : source;
          digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
          entered.resolve();
          await resume.promise;
          return w.runtime.artifacts.put(source, mediaType);
        },
        get: (value) => w.runtime.artifacts.get(value),
        verify: (value) => w.runtime.artifacts.verify(value),
      };
      const resultStore: NonNullable<StudioGenerationRuntime["resultStore"]> = (owner, guard) => {
        selectedStore = true;
        return createOwnedArtifactStore({ accountId: owner.accountId, source: { productionId: owner.productionId, unitId: owner.unitId, operation: owner.operation }, state: w.db, store: raw, guard });
      };
      const runtime: StudioGenerationRuntime = { ...w.runtime, artifacts: raw, clock: () => now, ...(customStore ? { resultStore } : {}) };
      const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
      const oldClaim = await claim(w.db, enqueued.actionId, enqueued.production.revision);
      const stale = executeStudioGeneration(w.db, ADDRESS, oldClaim, runtime);
      await entered.promise;
      now += LEASE_MS + 1;
      const replacement = await new ProductionRepository(w.db, ACCOUNT, { maxClockSkewMs: 0, clock: () => now }).claim(PRODUCTION, enqueued.actionId, enqueued.production.revision, "replacement", "replacement-claim", LEASE_MS);
      expect(replacement).not.toBeNull();
      resume.resolve();
      await expect(stale).rejects.toThrow(/lease/);
      expect(selectedStore).toBe(customStore);
      expect(digest).not.toBe("");
      expect(await w.db.get(hostedArtifactPath(ACCOUNT, digest))).toBeNull();
      expect(await w.db.get(hostedArtifactProductionGrantPath(ACCOUNT, digest, PRODUCTION))).toBeNull();
      expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "shot-still/SH02/1" })).toBeNull();
      const operation = await operationOf(w.db, "shot/SH02/still/1");
      expect(operation).toMatchObject({ state: "acknowledged", resultDigest: null });
      expect((await new BudgetRepository(w.db, ACCOUNT).getProductionBudget(PRODUCTION))?.reservedMicros).toBe(100_000);
    });
  }

  test("a generation lease expiring inside the revision transaction writes no revision or accounted result", async () => {
    const w = await world();
    let now = CLOCK_MS;
    let arm = false;
    let operationReads = 0;
    const db: StateDatabase = {
      get: (path) => w.db.get(path),
      listActions: (key, id) => w.db.listActions(key, id),
      async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
        let captured = false;
        const result = await w.db.transaction((tx) => body({
          ...tx,
          async get<V>(path: string) {
            const value = await tx.get<V>(path);
            if (arm && path.startsWith(`hostedAccounts/${hostedAccountKey(ACCOUNT)}/operations/`) && ++operationReads === 2) now += LEASE_MS + 1;
            return value;
          },
          create(path, value) {
            if (path.endsWith("/studioResultReceipt/current")) captured = true;
            tx.create(path, value);
          },
        }));
        if (captured) arm = true;
        return result;
      },
    };
    const runtime: StudioGenerationRuntime = {
      ...w.runtime, clock: () => now,
      resultStore: (owner, guard) => {
        return createOwnedArtifactStore({ accountId: owner.accountId, source: { productionId: owner.productionId, unitId: owner.unitId, operation: owner.operation }, state: db, store: w.runtime.artifacts, guard });
      },
    };
    const enqueued = await enqueueStudioGeneration(db, ADDRESS, STILL, { release: w.seeded.release, clock });
    await expect(executeStudioGeneration(db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), runtime)).rejects.toThrow(/lease/);
    expect(operationReads).toBeGreaterThanOrEqual(2);
    expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "shot-still/SH02/1" })).toBeNull();
    const operation = await operationOf(w.db, "shot/SH02/still/1");
    expect(operation).toMatchObject({ state: "acknowledged", resultDigest: null });
    if (operation === null) throw new Error("missing operation");
    expect(await readStudioOperationResult(w.db, ADDRESS, operation)).not.toBeNull();
    expect((await new BudgetRepository(w.db, ACCOUNT).getProductionBudget(PRODUCTION))?.reservedMicros).toBe(100_000);
  });

  test("a renderer wait holds once, blocks duplicate enqueue, and resumes the same attempt", async () => {
    const w = await world();
    const target = { shotId: "SH01", artifact: "shot-still" } as const;
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, target, { release: w.seeded.release, clock });
    const result = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), { ...w.runtime, renderer: undefined });
    expect(result.outcome).toMatchObject({ outcome: "held", reason: "renderer_unavailable" });
    expect((await w.db.get<Action>(hostedActionPath(ACCOUNT, enqueued.actionId)))?.status).toBe("succeeded");
    expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "shot-still/SH01/1" })).toBeNull();
    expect(await attemptsOf(w.db)).toMatchObject([{ mode: "transform", n: 1, outcome: "held", operationId: null }]);
    expect(await operationOf(w.db, "shot/SH01/still/1")).toBeNull();
    const waits = await readStudioRendererWait(w.db, ADDRESS);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ logicalStepId: "shot/SH01/still/1", attempt: 1, actionId: enqueued.actionId, nextAtMs: 0 });
    const refused = await refusalOf(enqueueStudioGeneration(w.db, ADDRESS, target, { release: w.seeded.release, clock }));
    expect(refused).toBeInstanceOf(StudioRendererWaiting);
    expect(refused).toMatchObject({ kind: "renderer_wait", logicalStepId: "shot/SH01/still/1" });
    expect(refused.reasons).toContain("renderer_wait");
    expect(await readStudioRendererWait(w.db, ADDRESS)).toEqual(waits);
    expect(await attemptsOf(w.db)).toHaveLength(1);
    expect(await w.db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION)).toEqual([]);
    expect(await resumeStudioRendererWait(w.db, ADDRESS, waits[0]!, { release: w.seeded.release, clock })).toBe("resumed");
    expect(await readStudioRendererWait(w.db, ADDRESS)).toEqual([]);
    const pending = await w.db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.id).not.toBe(enqueued.actionId);
    const revision = await productionRevision(w.db);
    const completed = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, pending[0]!.id, revision), w.runtime);
    expect(completed.outcome).toMatchObject({ outcome: "result", artifactId: "shot-still/SH01/1" });
    expect(await attemptsOf(w.db)).toMatchObject([{ mode: "transform", n: 1, outcome: "held" }, { mode: "transform", n: 1, outcome: "result" }]);
    expect(await operationOf(w.db, "shot/SH01/still/1")).toBeNull();
  });

  test("a held renderer preview uses current inputs and deadline without rendering, writing, or reading media", async () => {
    const w = await world(), holdId = randomUUID(), person = { kind: "person" as const, accountId: ACCOUNT };
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
    await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), { ...w.runtime, renderer: undefined });
    const original = (await readStudioRendererWait(w.db, ADDRESS))[0]!;
    expect(await deferStudioRendererWait(w.db, ADDRESS, original, CLOCK_MS + 100, null)).toBe(true);
    const wait = (await readStudioRendererWait(w.db, ADDRESS))[0]!;
    await w.db.transaction(async (tx) => tx.set(studioResumeHoldPath(ADDRESS), {
      format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: NOW, archivedBy: person,
      source: { kind: "archive_act", id: "archive-renderer-preview" }, state: "held",
    }));
    let writes = 0, now = CLOCK_MS;
    const readOnly: StateDatabase = {
      get: (path) => w.db.get(path),
      listActions: (accountKey, productionId) => w.db.listActions(accountKey, productionId),
      transaction: (body) => w.db.transaction((tx) => body({
        get: tx.get,
        create() { writes++; throw new Error("preview wrote"); },
        set() { writes++; throw new Error("preview wrote"); },
        delete() { writes++; throw new Error("preview wrote"); },
      })),
    };
    const put = spyOn(w.runtime.artifacts, "put"), get = spyOn(w.runtime.artifacts, "get");
    const verify = spyOn(w.runtime.artifacts, "verify"), render = spyOn(renderer, "render");
    try {
      const options = { release: w.seeded.release, clock: () => now };
      const waiting = await prepareStudioRendererWait(readOnly, ADDRESS, wait, options);
      expect(waiting.availability).toBe("waiting");
      expect(waiting.evidence.some((item) => item.path === hostedActionPath(ACCOUNT, wait.actionId))).toBe(true);
      expect(await waiting.revalidate(w.db)).toBe(true);
      now += 100;
      expect(await waiting.revalidate(w.db)).toBe(false);
      const ready = await prepareStudioRendererWait(readOnly, ADDRESS, wait, options);
      expect(ready.availability).toBe("ready");
      expect(await ready.revalidate(w.db)).toBe(true);
      expect(writes).toBe(0);
      expect(put).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
      expect(verify).not.toHaveBeenCalled();
      expect(render).not.toHaveBeenCalled();
      expect(await readStudioRendererWait(w.db, ADDRESS)).toEqual([wait]);
      expect(await w.db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION)).toEqual([]);
      const actionPath = hostedActionPath(ACCOUNT, wait.actionId);
      await w.db.transaction(async (tx) => {
        const current = await tx.get<Action>(actionPath);
        if (!current) throw new Error("missing renderer action");
        tx.set(actionPath, { ...current, result: { outcome: "held", reason: "different", detail: "mismatch" } });
      });
      expect(await ready.revalidate(w.db)).toBe(false);
      expect((await prepareStudioRendererWait(readOnly, ADDRESS, wait, options)).availability).toBe("unresolved");
    } finally {
      put.mockRestore(); get.mockRestore(); verify.mockRestore(); render.mockRestore();
    }
  });

  test("renderer preview passes through the source recording gate", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
    await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), { ...w.runtime, renderer: undefined });
    const wait = (await readStudioRendererWait(w.db, ADDRESS))[0]!;
    const readView = studioController.readStudioProductionView;
    const observed: boolean[] = [];
    const view = spyOn(studioController, "readStudioProductionView").mockImplementation(async (db, address, release) => {
      observed.push(studioRecordingsOpen(db));
      return readView(db, address, release);
    });
    const wrapper: StateDatabase = {
      get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db), transaction: w.db.transaction.bind(w.db),
    };
    const preview = async (db: StateDatabase) => {
      expect((await prepareStudioRendererWait(db, ADDRESS, wait, { release: w.seeded.release, clock })).availability).toBe("ready");
      return observed.pop();
    };
    try {
      openStudioRecordingsForTest(w.db);
      expect(await preview(w.db)).toBe(true);
      closeStudioRecordingsForTest(w.db);
      expect(await preview(w.db)).toBe(false);
      openStudioRecordingsForTest(w.db);
      expect(await preview(wrapper)).toBe(false);
      studioRecordingsThrough(wrapper, w.db);
      expect(await preview(wrapper)).toBe(true);
    } finally {
      view.mockRestore();
      closeStudioRecordingsForTest(w.db);
    }
  });

  test("a renderer preview waits for another outstanding action and blocks terminal productions", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
    await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), { ...w.runtime, renderer: undefined });
    const wait = (await readStudioRendererWait(w.db, ADDRESS))[0]!;
    const before = await prepareStudioRendererWait(w.db, ADDRESS, wait, { release: w.seeded.release, clock });
    expect(before.availability).toBe("ready");
    await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    expect(await before.revalidate(w.db)).toBe(false);
    expect((await prepareStudioRendererWait(w.db, ADDRESS, wait, { release: w.seeded.release, clock })).availability).toBe("waiting");
    await w.db.transaction(async (tx) => {
      const path = hostedProductionPath(ACCOUNT, PRODUCTION), production = await tx.get<Production>(path);
      if (!production) throw new Error("missing production");
      tx.set(path, { ...production, status: "completed" });
    });
    expect((await prepareStudioRendererWait(w.db, ADDRESS, wait, { release: w.seeded.release, clock })).availability).toBe("blocked");
  });

  test("a pause at renderer enqueue preserves the wait until the new epoch resumes it once", async () => {
    const w = await world(), holdId = randomUUID(), person = { kind: "person" as const, accountId: ACCOUNT };
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
    await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), { ...w.runtime, renderer: undefined });
    const wait = (await readStudioRendererWait(w.db, ADDRESS))[0]!;
    const hold = { format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: NOW, archivedBy: person, source: { kind: "archive_act" as const, id: "archive-1" }, state: "held" as const };
    const beforeProduction = await w.db.get(hostedProductionPath(ACCOUNT, PRODUCTION));
    let intercepted = false, writes = 0;
    const racing: StateDatabase = {
      get: (path) => w.db.get(path), listActions: (key, id) => w.db.listActions(key, id),
      async transaction(body) {
        if (!intercepted) {
          intercepted = true;
          await w.db.transaction(async (tx) => tx.set(studioResumeHoldPath(ADDRESS), hold));
        }
        return w.db.transaction((tx) => body({
          get: tx.get,
          create<T>(path: string, value: T) { writes++; tx.create(path, value); },
          set<T>(path: string, value: T) { writes++; tx.set(path, value); },
          delete(path: string) { writes++; tx.delete(path); },
        }));
      },
    };
    expect(await resumeStudioRendererWait(racing, ADDRESS, wait, { release: w.seeded.release, clock, expectedEpoch: null })).toBe("stopped");
    expect(intercepted).toBe(true);
    expect(writes).toBe(0);
    expect(await readStudioRendererWait(w.db, ADDRESS)).toEqual([wait]);
    expect(await w.db.get(hostedProductionPath(ACCOUNT, PRODUCTION))).toEqual(beforeProduction);
    expect(await w.db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION)).toEqual([]);
    await w.db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(ADDRESS), {
        ...hold, state: "released", wake: "pending", release: { previewDigest: wait.inputDigest, at: NOW, by: person },
      });
      tx.set(studioResumeActPath(ADDRESS, holdId), {
        format: "studio-resume-act-v2", act: "resume", holdId, previewDigest: wait.inputDigest, at: NOW, by: person,
        approvedHeadroomMicros: 0, journal: [], afterWork: [], instrumentGates: [],
        rendererWaits: [{ logicalStepId: wait.logicalStepId, actionId: wait.actionId, inputDigest: wait.inputDigest }], agentWork: [],
      });
    });
    expect(await resumeStudioRendererWait(w.db, ADDRESS, wait, { release: w.seeded.release, clock, expectedEpoch: null })).toBe("stopped");
    expect(await resumeStudioRendererWait(w.db, ADDRESS, wait, { release: w.seeded.release, clock, expectedEpoch: holdId })).toBe("resumed");
    expect(await resumeStudioRendererWait(w.db, ADDRESS, wait, { release: w.seeded.release, clock, expectedEpoch: holdId })).toBe("busy");
    expect(await readStudioRendererWait(w.db, ADDRESS)).toEqual([]);
    expect(await w.db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION)).toHaveLength(1);
  });

  test("overlapping renderer resumes enqueue only one action", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
    await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), { ...w.runtime, renderer: undefined });
    const wait = (await readStudioRendererWait(w.db, ADDRESS))[0]!;
    const options = { release: w.seeded.release, clock };
    const results = await Promise.all([resumeStudioRendererWait(w.db, ADDRESS, wait, options), resumeStudioRendererWait(w.db, ADDRESS, wait, options)]);
    expect(results).toContain("resumed");
    expect(results.every((result) => result === "resumed" || result === "busy")).toBe(true);
    expect(await w.db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION)).toHaveLength(1);
    expect(await readStudioRendererWait(w.db, ADDRESS)).toEqual([]);
    expect(await attemptsOf(w.db)).toHaveLength(1);
  });

  test("a changed wait entry refuses resume without enqueueing or deleting work", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
    await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), { ...w.runtime, renderer: undefined });
    const wait = (await readStudioRendererWait(w.db, ADDRESS))[0]!;
    const racing: StateDatabase = {
      get: (path) => w.db.get(path), listActions: (key, id) => w.db.listActions(key, id),
      transaction: (body) => w.db.transaction((tx) => body({
        ...tx,
        async get<T>(path: string) {
          const value = await tx.get<T>(path);
          if (path === studioRendererWaitPath(ADDRESS)) return { format: STUDIO_RENDERER_WAIT_FORMAT, steps: { [wait.logicalStepId]: { ...wait, nextAtMs: 1 } } } as unknown as T;
          return value;
        },
      })),
    };
    expect(await resumeStudioRendererWait(racing, ADDRESS, wait, { release: w.seeded.release, clock })).toBe("busy");
    expect(await readStudioRendererWait(w.db, ADDRESS)).toEqual([wait]);
    expect(await w.db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION)).toEqual([]);
    expect(await attemptsOf(w.db)).toHaveLength(1);
  });

  test("a renderer output above its declared bound fails without any artifact put", async () => {
    const w = await world();
    const put = spyOn(w.runtime.artifacts, "put");
    const bounded: StudioStillRenderer = { maxOutputBytes: 4, async render() { return { bytes: new Uint8Array(5), mediaType: "image/png" }; } };
    try {
      const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
      const result = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), { ...w.runtime, renderer: bounded });
      expect(result.outcome).toEqual({ outcome: "failed", reason: "renderer_output_exceeds_bound", operationId: null });
      expect((await w.db.get<Action>(hostedActionPath(ACCOUNT, enqueued.actionId)))?.status).toBe("failed");
      expect(put).not.toHaveBeenCalled();
      expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "shot-still/SH01/1" })).toBeNull();
      expect(await operationOf(w.db, "shot/SH01/still/1")).toBeNull();
    } finally { put.mockRestore(); }
  });

  test("a renderer wait survives a crash before the held action commits", async () => {
    const w = await world();
    const target = { shotId: "SH01", artifact: "shot-still" } as const;
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, target, { release: w.seeded.release, clock });
    const oldClaim = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    const actionPath = hostedActionPath(ACCOUNT, enqueued.actionId);
    const crashing: StateDatabase = {
      get: (path) => w.db.get(path), listActions: (key, id) => w.db.listActions(key, id),
      transaction: (body) => w.db.transaction((tx) => body({
        ...tx,
        set<T>(path: string, value: T) {
          if (path === actionPath && typeof value === "object" && value !== null && "status" in value && value.status === "succeeded") throw new Error("finish interrupted");
          tx.set(path, value);
        },
      })),
    };
    await expect(executeStudioGeneration(crashing, ADDRESS, oldClaim, { ...w.runtime, renderer: undefined })).rejects.toThrow("finish interrupted");
    const waits = await readStudioRendererWait(w.db, ADDRESS);
    expect(waits).toHaveLength(1);
    expect((await w.db.get<Action>(actionPath))?.status).toBe("running");
    expect(await attemptsOf(w.db)).toHaveLength(0);
    expect(await resumeStudioRendererWait(w.db, ADDRESS, waits[0]!, { release: w.seeded.release, clock })).toBe("busy");
    expect(await readStudioRendererWait(w.db, ADDRESS)).toEqual(waits);
  });

  test("renderer waits stay recorded while a production is busy or deferred", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
    await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), { ...w.runtime, renderer: undefined });
    const waits = await readStudioRendererWait(w.db, ADDRESS);
    const production = await studioProduction(w.db, ADDRESS);
    await new ProductionRepository(w.db, ACCOUNT, { clock, maxClockSkewMs: 0 }).enqueue({ productionId: PRODUCTION, expectedRevision: production.revision, nextStatus: "active", nextState: production.state, action: { id: "other-work", kind: "other", paid: false, payload: null } });
    expect(await resumeStudioRendererWait(w.db, ADDRESS, waits[0]!, { release: w.seeded.release, clock })).toBe("busy");
    await w.db.transaction(async (tx) => {
      const path = hostedProductionPath(ACCOUNT, PRODUCTION);
      const current = await tx.get<Production>(path);
      if (current === null) throw new Error("production missing");
      tx.set(path, { ...current, status: "awaiting_review" });
    });
    expect(await resumeStudioRendererWait(w.db, ADDRESS, waits[0]!, { release: w.seeded.release, clock })).toBe("deferred");
    expect(await readStudioRendererWait(w.db, ADDRESS)).toEqual(waits);
  });

  test("a wait for an older input is stale and a new-input enqueue removes it", async () => {
    const w = await world();
    const target = { shotId: "SH01", artifact: "shot-still" } as const;
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, target, { release: w.seeded.release, clock });
    await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), { ...w.runtime, renderer: undefined });
    const wait = (await readStudioRendererWait(w.db, ADDRESS))[0]!;
    const old = { ...wait, inputDigest: `sha256:${"f".repeat(64)}` };
    await w.db.transaction(async (tx) => {
      const path = hostedActionPath(ACCOUNT, enqueued.actionId);
      const action = await tx.get<Action>(path);
      if (action === null || action.payload === null || typeof action.payload !== "object" || Array.isArray(action.payload)) throw new Error("action missing");
      tx.set(path, { ...action, payload: { ...action.payload, inputDigest: old.inputDigest } });
      tx.set(studioRendererWaitPath(ADDRESS), { format: STUDIO_RENDERER_WAIT_FORMAT, steps: { [old.logicalStepId]: old } });
    });
    expect(await resumeStudioRendererWait(w.db, ADDRESS, old, { release: w.seeded.release, clock })).toBe("stale");
    const next = await enqueueStudioGeneration(w.db, ADDRESS, target, { release: w.seeded.release, clock });
    expect(next.actionId).not.toBe(enqueued.actionId);
    expect(await readStudioRendererWait(w.db, ADDRESS)).toEqual([]);
    expect((await w.db.get<Action>(hostedActionPath(ACCOUNT, next.actionId)))?.status).toBe("pending");
  });

  test("a transform whose lease is stolen during render publishes no owned artifact or revision", async () => {
    const w = await world();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let now = CLOCK_MS;
    const bytes = syntheticPng(320, 180, "blank");
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    const runtime: StudioGenerationRuntime = {
      ...w.runtime, clock: () => now, renderer: {
        async render() { entered.resolve(); await resume.promise; return { bytes, mediaType: "image/png" }; },
      }
    };
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const oldClaim = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    const stale = executeStudioGeneration(w.db, ADDRESS, oldClaim, runtime);
    await entered.promise;
    now += LEASE_MS + 1;
    const replacement = await new ProductionRepository(w.db, ACCOUNT, { maxClockSkewMs: 0, clock: () => now }).claim(PRODUCTION, enqueued.actionId, enqueued.production.revision, "replacement", "replacement-render", LEASE_MS);
    expect(replacement).not.toBeNull();
    resume.resolve();
    await expect(stale).rejects.toThrow(/lease/);
    expect(await w.db.get(hostedArtifactPath(ACCOUNT, digest))).toBeNull();
    expect(await w.db.get(hostedArtifactProductionGrantPath(ACCOUNT, digest, PRODUCTION))).toBeNull();
    expect(await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "shot-still/SH01/1" })).toBeNull();
    expect(await attemptsOf(w.db)).toHaveLength(0);
  });

  test("two executions of the same transform claim leave one revision and one attempt: the slower one is refused when it would publish", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const lease = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();
    const slowRenderer: StudioStillRenderer = {
      render: async ({ width, height, startFrame }) => {
        await gate;
        return { bytes: syntheticPng(width, height, "blank"), mediaType: "image/png", ...(startFrame === null ? {} : { usedStartFrame: startFrame }) };
      },
    };
    const slow = executeStudioGeneration(w.db, ADDRESS, lease, { ...w.runtime, renderer: slowRenderer });
    const fast = await executeStudioGeneration(w.db, ADDRESS, lease, w.runtime);
    expect(fast.outcome).toMatchObject({ outcome: "result", artifactId: "shot-still/SH01/1", revision: 1 });
    open();
    await expect(slow).rejects.toBeInstanceOf(StateConflict);
    const artifact = await readStudioArtifact(w.db, { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "shot-still/SH01/1" });
    expect(artifact!.revision.revision).toBe(1);
    expect(fast.outcome).toMatchObject({ digest: artifact!.pointer.digest });
    expect(await attemptsOf(w.db)).toHaveLength(1);
  });

  test("a transform published before its finish is reused on a fresh claim, and leaves every reservation unchanged", async () => {
    const w = await world();
    const budgets = new BudgetRepository(w.db, ACCOUNT);
    const reservedBefore = (await budgets.getStationBudget(PRODUCTION, "sources"))!.reservedMicros;
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const state = await loadStudioBindingState(w.db, ADDRESS, w.seeded.release);
    const plan = state.artifacts.get("production-plan");
    const study = state.artifacts.get("board-study/SH01");
    if (plan === undefined || study === undefined) throw new Error("F3 has no plan or SH01 board study revision");
    const inputs = [plan, study].map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest }));
    const owned = createOwnedArtifactStore({ accountId: ACCOUNT, source: { productionId: PRODUCTION, unitId: enqueued.payload.logicalStepId, operation: "studio.transform" }, state: w.db, store: w.runtime.artifacts });
    const { digest } = await owned.put(syntheticPng(320, 180, "gradient"), "image/png");
    await writeStudioArtifact(
      w.db,
      { lineage: { from: "sources", refs: inputs }, accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "shot-still/SH01/1", type: "shot-still", baseRevision: null, content: null, digest, author: SYSTEM, origin: "transform", summary: "published before the finish", inputs, inputDigest: enqueued.payload.contextDigest ?? enqueued.payload.inputDigest },
      { clock },
    );
    const finished = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), { ...w.runtime, renderer: { async render() { throw new Error("a published transform must not render twice"); } } });
    expect(finished.outcome).toMatchObject({ outcome: "result", artifactId: "shot-still/SH01/1", revision: 1, digest });
    expect(await attemptsOf(w.db)).toHaveLength(1);
    expect(await operationOf(w.db, "shot/SH01/still/1")).toBeNull();
    expect((await budgets.getStationBudget(PRODUCTION, "sources"))!.reservedMicros).toBe(reservedBefore);
  });

  test.each(["missing", "other shot"] as const)("a published transform with %s study lineage cannot be reused", async (lineage) => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const state = await loadStudioBindingState(w.db, ADDRESS, w.seeded.release);
    const plan = state.artifacts.get("production-plan");
    const otherStudy = state.artifacts.get("board-study/SH02");
    if (plan === undefined || otherStudy === undefined) throw new Error("F3 has no plan or SH02 board study revision");
    const inputs = (lineage === "missing" ? [plan] : [plan, otherStudy]).map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest }));
    const owned = createOwnedArtifactStore({ accountId: ACCOUNT, source: { productionId: PRODUCTION, unitId: enqueued.payload.logicalStepId, operation: "studio.transform" }, state: w.db, store: w.runtime.artifacts });
    const { digest } = await owned.put(syntheticPng(320, 180, "gradient"), "image/png");
    await writeStudioArtifact(
      w.db,
      { lineage: { from: "sources", refs: inputs }, accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "shot-still/SH01/1", type: "shot-still", baseRevision: null, content: null, digest, author: SYSTEM, origin: "transform", summary: "published with mismatched lineage", inputs, inputDigest: enqueued.payload.contextDigest ?? enqueued.payload.inputDigest },
      { clock },
    );
    await expect(executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), w.runtime)).rejects.toThrow("shot-still/SH01/1 is not bound to its approved board study");
    expect(await attemptsOf(w.db)).toHaveLength(0);
    expect(w.transport.sent).toHaveLength(0);
  });
});

describe("refusals: the enqueue writes nothing (L20, L29, L37)", () => {
  test("intent has not passed: a fresh production refuses a still", async () => {
    const w = await world({ intent: false });
    const revision = await productionRevision(w.db);
    const refusal = await refusalOf(enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock }));
    expect(refusal.message).toBe("intent has not passed");
    expect(await productionRevision(w.db)).toBe(revision);
    expect(await w.db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION)).toHaveLength(0);
  });

  test("an unknown shot unit refuses", async () => {
    const w = await world();
    const refusal = await refusalOf(enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH09", artifact: "shot-still" }, { release: w.seeded.release, clock }));
    expect(refusal.message).toBe("shot/SH09 is not a unit of the run");
  });

  test("a head behind the plan pointer refuses: a new production-plan revision moves the pointer past the head", async () => {
    const w = await world();
    const state = await loadStudioBindingState(w.db, ADDRESS, w.seeded.release);
    const plan = state.artifacts.get("production-plan");
    if (plan === undefined || plan.content === null) throw new Error("F3 has no plan content");
    await writeStudioArtifact(
      w.db,
      { lineage: { from: "no_recording_content" }, accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "production-plan", type: "production-plan", baseRevision: plan.revision, content: plan.content, author: SYSTEM, origin: "transform", summary: "the same plan, a new revision", inputs: [], inputDigest: inputDigestOf(state, "production-plan") },
      { clock },
    );
    const refusal = await refusalOf(enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock }));
    expect(refusal.message).toBe("the controller head is behind the plan pointer");
  });

  test("a still whose candidate is current and not rejected is not re-generated: no new attempt is due", async () => {
    const w = await world();
    const first = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, first.actionId, first.production.revision), w.runtime);
    const refusal = await refusalOf(enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock }));
    expect(refusal.message).toBe("no new shot-still attempt is due for SH02");
  });

  test("a rejected still makes a new still attempt due: the rejection moves the judged digest, so the next still is attempt 2", async () => {
    const w = await world();
    const first = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, first.actionId, first.production.revision), w.runtime);
    await judgeStill(w.db, w.seeded.release, "SH02", { decision: "reject", reason: "the hand is wrong" });
    const next = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    expect(next.payload.attempt).toBe(2);
    expect(next.payload.logicalStepId).toBe("shot/SH02/still/2");
    const round = (await loadStudioReviewState(w.db, ADDRESS)).versions.at(-1)!.version.round!;
    const still = await readStudioArtifact(w.db, { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: "shot-still/SH02/1" });
    expect(round.items[0]!.stillDigest).toBe(still!.pointer.digest);
  });

  test("an exhausted still budget raises a required escalation that refuses the next still", async () => {
    const w = await world();
    const state = await loadStudioBindingState(w.db, ADDRESS, w.seeded.release);
    const digest = inputDigestOf(state, "shot-still/SH02/1");
    const failed: StudioAttempt[] = Array.from({ length: 4 }, (_, index) => ({
      unitId: shotUnit("SH02").id,
      kind: "still",
      n: index + 1,
      mode: "generation",
      inputDigest: digest,
      operationId: null,
      artifactId: null,
      outcome: "failed",
      at: NOW,
    }));
    await commitRun(w.db, (run) => ({ ...run, attempts: failed }));
    const refusal = await refusalOf(enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock }));
    expect(refusal.message).toContain("escalation is required");
  });
});

/** A transaction predicate: the write is an operation document in one of the given states. */
function stateIs(...states: readonly string[]): (path: string, value: unknown) => boolean {
  return (_path, value) => {
    if (typeof value !== "object" || value === null || !("state" in value)) return false;
    return states.includes(String(value.state));
  };
}

/**
 * Makes one transaction crash, once, at the first write that matches: `before` throws inside it, so nothing it wrote commits, and
 * `after` throws once it has committed. Test-only: it stands for a process that dies at that point.
 */
function crashOnce(db: MemoryStateDatabase, when: "before" | "after", matches: (path: string, value: unknown) => boolean): void {
  const transaction = (db as unknown as { transaction: (fn: (tx: StateTransaction) => Promise<unknown>) => Promise<unknown> }).transaction.bind(db);
  let armed = true;
  (db as unknown as { transaction: unknown }).transaction = async (fn: (tx: StateTransaction) => Promise<unknown>) => {
    let hit = false;
    const result = await transaction(async (tx) =>
      fn(
        new Proxy(tx, {
          get(target, property) {
            const member: unknown = Reflect.get(target, property, target);
            if (typeof member !== "function") return member;
            if (property !== "set") return member.bind(target);
            return (path: string, value: unknown) => {
              if (armed && matches(path, value)) {
                hit = true;
                if (when === "before") {
                  armed = false;
                  throw new Error("crashed before commit");
                }
              }
              return member.call(target, path, value);
            };
          },
        }),
      ),
    );
    if (hit && when === "after" && armed) {
      armed = false;
      throw new Error("crashed after commit");
    }
    return result;
  };
}

/** A recording transport whose send holds until the test releases it, so a second call can run while the first is in flight. */
class GatedSendTransport extends RecordingTransport {
  readonly sendStarted: Promise<void>;
  private readonly markStarted: () => void;
  private readonly held: Promise<void>;
  private readonly open: () => void;

  constructor() {
    super();
    const started = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    this.sendStarted = started.promise;
    this.markStarted = started.resolve;
    this.held = released.promise;
    this.open = released.resolve;
  }

  release(): void {
    this.open();
  }

  override async send(prepared: StudioPreparedTransport): Promise<StudioSendResult> {
    this.markStarted();
    await this.held;
    return super.send(prepared);
  }
}

describe("S7 review corrections: one execution per claim, a hold that yields to an admitted operation, every resumed state proven (L29, L37)", () => {
  const STILL = { shotId: "SH02", artifact: "shot-still" } as const;
  const STILL_ID = "shot-still/SH02/1";
  const LATER = () => CLOCK_MS + LEASE_MS + 1_000;

  /** The claim a later execution holds: the action was claimed again once its lease had expired. */
  async function laterClaim(db: StateDatabase, actionId: string, revision: number): Promise<StudioGenerationClaim> {
    const lease = await new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: 0, clock: LATER }).claim(PRODUCTION, actionId, revision, "worker", "claim-2", LEASE_MS);
    if (lease === null) throw new Error("the later claim failed");
    return { lease, expectedRevision: revision };
  }

  test("a second execution under the same claim is refused while the first is inside transport.send; the first finishes once", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const lease = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    const transport = new GatedSendTransport();
    const first = executeStudioGeneration(w.db, ADDRESS, lease, { ...w.runtime, transport });
    await transport.sendStarted;
    const refused = await executeStudioGeneration(w.db, ADDRESS, lease, { ...w.runtime, transport }).then(() => null, (error: unknown) => error);
    expect(refused).toBeInstanceOf(StateConflict);
    transport.release();
    expect(await first).toMatchObject({ outcome: { outcome: "result", artifactId: STILL_ID } });
    expect(transport.sent).toHaveLength(1);
    expect(await attemptsOf(w.db)).toHaveLength(1);
    expect((await readStudioArtifact(w.db, { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: STILL_ID }))!.revision.revision).toBe(1);
  });

  test("a hold decided while the same claim admits an operation finishes nothing: the admitting execution finishes it once", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const lease = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    // This execution reads that no operation exists, then its selection is held until the other execution has admitted one.
    const reached = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const holding = executeStudioGeneration(w.db, ADDRESS, lease, { ...w.runtime, quotes: { quote: async () => { reached.resolve(); await released.promise; return null; } } });
    await reached.promise;
    const transport = new GatedSendTransport();
    const admitting = executeStudioGeneration(w.db, ADDRESS, lease, { ...w.runtime, transport });
    await transport.sendStarted;
    released.resolve();
    await expect(holding).rejects.toBeInstanceOf(StateConflict);
    transport.release();
    expect(await admitting).toMatchObject({ outcome: { outcome: "result" } });
    expect((await attemptsOf(w.db)).map((item) => item.outcome)).toEqual(["result"]);
    expect((await w.db.get<Action>(hostedActionPath(ACCOUNT, enqueued.actionId)))!.status).toBe("succeeded");
    expect((await operationOf(w.db, "shot/SH02/still/1"))!.state).toBe("result_ready");
  });

  test("a reserved operation dispatches under its claim without a fresh selection, even where a selection would now hold", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const lease = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    await beginStudioGeneration(w.db, ADDRESS, lease, w.runtime);
    const finished = await executeStudioGeneration(w.db, ADDRESS, lease, { ...w.runtime, quotes: { quote: async () => null } });
    expect(finished.outcome).toMatchObject({ outcome: "result" });
    expect(w.transport.sent).toHaveLength(1);
  });

  test("a reserved legacy body replays its admitted digests without consulting current shape readiness", async () => {
    const w = await world();
    const first = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, first.actionId, first.production.revision), w.runtime);
    await judgeStill(w.db, w.seeded.release, "SH02", { decision: "reject", reason: "make the sky brighter" });
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const lease = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    const fake = createFalWireFake({ apiKey: "test-key", imageBytes: (_path, width, height) => syntheticPng(width, height) });
    const transport = createStudioStillTransport({ fal: { apiKey: "test-key", fetch: fake.fetch }, atlas: { apiKey: "test-key" } });
    const legacy: StudioMediaTransport = {
      ...transport, async prepare(request, context) {
        if (!("steering" in request)) throw new Error("expected still request");
        return transport.prepare({ ...request, prompt: [request.prompt, ...request.steering.map((reason) => `Avoid: ${reason}`)].join("\n"), steering: [] }, context);
      }
    };
    const falQuotes: StudioQuoteSource = {
      async quote({ candidate }) {
        return candidate.provider === "fal" && candidate.model === "fal-ai/flux/dev"
          ? { ...candidate, ref: "legacy-fal", accountId: ACCOUNT, maximumMicroUsd: 100_000, source: "provider_facts", current: true } : null;
      }
    };
    const runtime: StudioGenerationRuntime = {
      ...w.runtime, transport: legacy, quotes: falQuotes, downloadMedia: async (_endpoint, url) => {
        const response = await fake.fetch(url);
        return { bytes: new Uint8Array(await response.arrayBuffer()), mediaType: response.headers.get("content-type") ?? "image/png" };
      }
    };
    const begun = await beginStudioGeneration(w.db, ADDRESS, lease, runtime);
    const readiness = spyOn(requestShapes, "studioRequestShape").mockReturnValue({ usable: false, reason: "changed-shape" });
    try {
      const finished = await executeStudioGeneration(w.db, ADDRESS, lease, { ...runtime, transport });
      expect(finished.outcome).toMatchObject({ outcome: "result" });
      const operation = await operationOf(w.db, "shot/SH02/still/2");
      expect(operation?.requestDigest).toBe(begun.operation.requestDigest);
      expect(operation?.transportDigest).toBe(begun.operation.transportDigest);
      expect(readiness).not.toHaveBeenCalled();
      const submits = fake.requests.filter((item) => item.method === "POST");
      expect(submits).toHaveLength(1);
      expect(submits[0]?.json).toMatchObject({ prompt: expect.stringContaining("Avoid: make the sky brighter") });
    } finally {
      readiness.mockRestore();
    }
  });

  test("an acknowledged operation whose revision was published finishes from it on a fresh claim: a crash before its result is recorded resends nothing", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const first = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    crashOnce(w.db, "before", stateIs("result_ready"));
    await expect(executeStudioGeneration(w.db, ADDRESS, first, w.runtime)).rejects.toThrow("crashed before commit");
    const admitted = await operationOf(w.db, "shot/SH02/still/1");
    expect(admitted!.state).toBe("acknowledged");
    expect((await readStudioArtifact(w.db, { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: STILL_ID }))!.revision.operationId).toBe(admitted!.id);

    const finished = await executeStudioGeneration(w.db, ADDRESS, await laterClaim(w.db, enqueued.actionId, first.expectedRevision), { ...w.runtime, clock: LATER });
    expect(finished.outcome).toMatchObject({ outcome: "result", artifactId: STILL_ID });
    expect(w.transport.sent).toHaveLength(1);
    expect(await attemptsOf(w.db)).toHaveLength(1);
    expect((await readStudioArtifact(w.db, { accountId: ACCOUNT, productionId: PRODUCTION, artifactId: STILL_ID }))!.revision.revision).toBe(1);
  });

  async function withdrawCompositeBoard(w: World): Promise<void> {
    const board = await openStudioIntentReview(w.db, ADDRESS, "board", { release: w.seeded.release, eligibleReviewersByRole: REVIEWERS, viewingDigests: [], workingDocumentsShown: [] }, { clock });
    const prepared = await prepareStudioDecision(w.db, ADDRESS, { actor: APPROVER_1, version: board.version, decision: { value: "reject", reason: "The composition needs to change." } }, { clock });
    await recordStudioDecision(w.db, ADDRESS, { challengeId: prepared.challengeId, actor: APPROVER_1, response: { challengeId: prepared.challengeId, credentialId: CREDENTIAL } }, { verifier, clock });
  }

  test("racing composite enqueues cannot create different actions for the same attempt and input", async () => {
    const w = await world();
    const target = { shotId: "SH01", artifact: "shot-still" } as const;
    let reads = 0;
    const bothRead = Promise.withResolvers<void>();
    const racing: StateDatabase = {
      get: (path) => w.db.get(path),
      transaction: (body) => w.db.transaction(body),
      async listActions(key, id) {
        const actions = await w.db.listActions(key, id);
        if (++reads === 2) bothRead.resolve();
        await bothRead.promise;
        return actions;
      },
    };
    const requests = await Promise.allSettled([
      enqueueStudioGeneration(racing, ADDRESS, target, { release: w.seeded.release, clock }),
      enqueueStudioGeneration(racing, ADDRESS, target, { release: w.seeded.release, clock }),
    ]);
    const accepted = requests.flatMap((item) => item.status === "fulfilled" ? [item.value] : []);
    expect(accepted.length).toBeGreaterThan(0);
    expect(new Set(accepted.map((item) => item.actionId)).size).toBe(1);
    for (const item of requests) if (item.status === "rejected") expect(item.reason).toBeInstanceOf(StateConflict);
    const outstanding = await w.db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION);
    expect(outstanding.map((item) => item.id)).toEqual([accepted[0]!.actionId]);
    expect(accepted[0]!.payload.attempt).toBe(1);
  });

  test("a published composite counts after a crash and withdrawn board approval without rendering twice", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const before = await loadStudioGenerationContext(w.db, ADDRESS, w.seeded.release);
    const used = studioShotAttempts({ ...before, policy: before.state.policy, shotId: "SH01" }).still.used;
    const budgetBefore = await new BudgetRepository(w.db, ACCOUNT).getProductionBudget(PRODUCTION);
    let renders = 0;
    const renderer: StudioStillRenderer = { ...w.runtime.renderer!, async render(input) { renders++; return w.runtime.renderer!.render(input); } };
    const first = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    const actionPath = hostedActionPath(ACCOUNT, enqueued.actionId);
    crashOnce(w.db, "before", (path, value) => path === actionPath && typeof value === "object" && value !== null && "status" in value && value.status === "succeeded");
    await expect(executeStudioGeneration(w.db, ADDRESS, first, { ...w.runtime, renderer })).rejects.toThrow("crashed before commit");
    const published = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "shot-still/SH01/1" });
    if (published === null) throw new Error("the composite was not published before the crash");
    const outstanding = await refusalOf(enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock }));
    expect(outstanding.message).toBe("an action is outstanding");
    const withPublished = await loadStudioGenerationContext(w.db, ADDRESS, w.seeded.release);
    expect(nextAttemptNumber(withPublished.state, withPublished.run, "still", "SH01")).toBe(2);
    await withdrawCompositeBoard(w);

    const finished = await executeStudioGeneration(w.db, ADDRESS, await laterClaim(w.db, enqueued.actionId, first.expectedRevision), { ...w.runtime, renderer, clock: LATER });
    expect(finished.outcome).toEqual({ outcome: "result", artifactId: published.pointer.artifactId, revision: published.pointer.revision, digest: published.pointer.digest, operationId: null });
    const attempts = await attemptsOf(w.db);
    expect(attempts).toEqual([expect.objectContaining({ mode: "transform", operationId: null, artifactId: published.pointer.artifactId, outcome: "result" })]);
    expect(studioShotAttempts({ ...before, run: { ...before.run, attempts }, policy: before.state.policy, shotId: "SH01" }).still.used).toBe(used + 1);
    expect(await new BudgetRepository(w.db, ACCOUNT).getProductionBudget(PRODUCTION)).toEqual(budgetBefore);
    expect(renders).toBe(1);
    expect(w.transport.prepared).toHaveLength(0);
    expect(w.transport.sent).toHaveLength(0);
  });

  test("a legacy published composite without study lineage still counts after approval is withdrawn", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const first = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    const actionPath = hostedActionPath(ACCOUNT, enqueued.actionId);
    crashOnce(w.db, "before", (path, value) => path === actionPath && typeof value === "object" && value !== null && "status" in value && value.status === "succeeded");
    await expect(executeStudioGeneration(w.db, ADDRESS, first, w.runtime)).rejects.toThrow("crashed before commit");
    const published = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "shot-still/SH01/1" });
    if (published === null || published.revision.inputs === undefined) throw new Error("missing composite lineage");
    await w.db.transaction(async (tx) => {
      const action = await tx.get<Action>(actionPath);
      if (action === null) throw new Error("missing action");
      const payload = { ...(action.payload as Record<string, Json>) };
      delete payload.study;
      tx.set(actionPath, { ...action, payload });
      tx.set(studioArtifactRevisionPath(ACCOUNT, PRODUCTION, published.pointer.artifactId, published.pointer.revision), {
        ...published.revision,
        inputs: published.revision.inputs!.filter((ref) => ref.artifactId !== "board-study/SH01"),
      });
    });
    await withdrawCompositeBoard(w);
    const finished = await executeStudioGeneration(w.db, ADDRESS, await laterClaim(w.db, enqueued.actionId, first.expectedRevision), { ...w.runtime, clock: LATER });
    expect(finished.outcome).toMatchObject({ outcome: "result", artifactId: published.pointer.artifactId, revision: published.pointer.revision, digest: published.pointer.digest, operationId: null });
    expect(await attemptsOf(w.db)).toEqual([expect.objectContaining({ mode: "transform", artifactId: published.pointer.artifactId, outcome: "result" })]);
    expect(w.transport.sent).toHaveLength(0);
  });

  for (const mismatch of ["origin", "author", "input", "study", "operation"] as const) {
    test(`a stale composite does not count a published artifact with mismatched ${mismatch}`, async () => {
      const w = await world();
      const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
      const first = await claim(w.db, enqueued.actionId, enqueued.production.revision);
      const actionPath = hostedActionPath(ACCOUNT, enqueued.actionId);
      crashOnce(w.db, "before", (path, value) => path === actionPath && typeof value === "object" && value !== null && "status" in value && value.status === "succeeded");
      await expect(executeStudioGeneration(w.db, ADDRESS, first, w.runtime)).rejects.toThrow("crashed before commit");
      const published = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "shot-still/SH01/1" });
      if (published === null || published.revision.inputs === undefined) throw new Error("missing composite lineage");
      await w.db.transaction(async (tx) => {
        tx.set(studioArtifactRevisionPath(ACCOUNT, PRODUCTION, published.pointer.artifactId, published.pointer.revision), {
          ...published.revision,
          ...(mismatch === "origin" ? { origin: "human_edit", author: OWNER } : {}),
          ...(mismatch === "author" ? { author: { kind: "system", component: "another-workflow" } } : {}),
          ...(mismatch === "input" ? { inputDigest: studioDigest("another input") } : {}),
          ...(mismatch === "study" ? { inputs: published.revision.inputs!.filter((ref) => ref.artifactId !== "board-study/SH01") } : {}),
          ...(mismatch === "operation" ? { operationId: `operation-${"a".repeat(64)}` } : {}),
        });
      });
      await withdrawCompositeBoard(w);

      const finished = await executeStudioGeneration(w.db, ADDRESS, await laterClaim(w.db, enqueued.actionId, first.expectedRevision), { ...w.runtime, clock: LATER });
      expect(finished.outcome).toMatchObject({ outcome: "not_submitted", operationId: null, reason: "request_changed" });
      expect(await attemptsOf(w.db)).toEqual([expect.objectContaining({ mode: "transform", operationId: null, artifactId: null, outcome: "not_submitted" })]);
      expect(w.transport.sent).toHaveLength(0);
    });
  }

  test("a stale composite does not count a later transform revision of the same artifact", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const first = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    const actionPath = hostedActionPath(ACCOUNT, enqueued.actionId);
    crashOnce(w.db, "before", (path, value) => path === actionPath && typeof value === "object" && value !== null && "status" in value && value.status === "succeeded");
    await expect(executeStudioGeneration(w.db, ADDRESS, first, w.runtime)).rejects.toThrow("crashed before commit");
    const published = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "shot-still/SH01/1" });
    if (published === null || published.revision.inputs === undefined || published.revision.inputDigest === undefined) throw new Error("missing composite lineage");
    await writeStudioArtifact(w.db, {
      ...ADDRESS, artifactId: published.pointer.artifactId, type: "shot-still", baseRevision: published.pointer.revision,
      content: null, digest: published.pointer.digest, inputDigest: published.revision.inputDigest, inputs: published.revision.inputs,
      author: published.revision.author, origin: "transform", summary: "A later transform",
      lineage: { from: "sources", refs: published.revision.inputs },
    }, { clock });
    await withdrawCompositeBoard(w);
    const finished = await executeStudioGeneration(w.db, ADDRESS, await laterClaim(w.db, enqueued.actionId, first.expectedRevision), { ...w.runtime, clock: LATER });
    expect(finished.outcome).toMatchObject({ outcome: "not_submitted", operationId: null, reason: "request_changed" });
    expect(await attemptsOf(w.db)).toEqual([expect.objectContaining({ mode: "transform", artifactId: null, outcome: "not_submitted" })]);
  });

  for (const alreadyPublished of [false, true]) {
    test(`stale composite refuses a pointer race when the result was ${alreadyPublished ? "published" : "absent"}`, async () => {
      const w = await world();
      const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
      const first = await claim(w.db, enqueued.actionId, enqueued.production.revision);
      const actionPath = hostedActionPath(ACCOUNT, enqueued.actionId);
      if (alreadyPublished) {
        crashOnce(w.db, "before", (path, value) => path === actionPath && typeof value === "object" && value !== null && "status" in value && value.status === "succeeded");
        await expect(executeStudioGeneration(w.db, ADDRESS, first, w.runtime)).rejects.toThrow("crashed before commit");
      }
      await withdrawCompositeBoard(w);
      const artifactId = "shot-still/SH01/1";
      const pointerPath = studioArtifactPointerPath(ACCOUNT, PRODUCTION, artifactId);
      const beforePointer = await w.db.get<{ revision: number }>(pointerPath);
      const lease = await laterClaim(w.db, enqueued.actionId, first.expectedRevision);
      let intercepted = false;
      const racing: StateDatabase = {
        get: (path) => w.db.get(path),
        listActions: (key, id) => w.db.listActions(key, id),
        transaction: (body) => w.db.transaction((tx) => {
          let readOperation = false;
          return body({
            ...tx,
            async get<T>(path: string) {
              const value = await tx.get<T>(path);
              if (path.startsWith(`hostedAccounts/${hostedAccountKey(ACCOUNT)}/operations/`)) readOperation = true;
              if (!readOperation || path !== pointerPath) return value;
              intercepted = true;
              return { schemaVersion: 1, artifactId, type: "shot-still", revision: (beforePointer?.revision ?? 0) + 1, digest: studioDigest("racing result") } as T;
            },
          });
        }),
      };
      await expect(executeStudioGeneration(racing, ADDRESS, lease, { ...w.runtime, clock: LATER })).rejects.toThrow("picture result moved before obsolete work finished");
      expect(intercepted).toBe(true);
      expect(await w.db.get(pointerPath)).toEqual(beforePointer);
      expect(await attemptsOf(w.db)).toHaveLength(0);
      expect(await w.db.get<Action>(actionPath)).toMatchObject({ status: "running", claimId: lease.lease.claimId });
      expect(w.transport.sent).toHaveLength(0);
    });
  }

  test("study binding is written at enqueue for generated and composite stills", async () => {
    for (const shotId of ["SH01", "SH02"] as const) {
      const w = await world();
      const context = await loadStudioGenerationContext(w.db, ADDRESS, w.seeded.release);
      const approved = studioApprovedShotStudy(context, shotId);
      if (!approved.ok) throw new Error(`missing approved study for ${shotId}`);
      const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId, artifact: "shot-still" }, { release: w.seeded.release, clock });
      expect(enqueued.payload.study).toEqual(approved.study);
    }
  });

  test("study binding refuses a changed reference before admission", async () => {
    const w = await world();
    const context = await loadStudioGenerationContext(w.db, ADDRESS, w.seeded.release);
    const approved = studioApprovedShotStudy(context, "SH02");
    if (!approved.ok) throw new Error("missing approved study");
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const path = hostedActionPath(ACCOUNT, enqueued.actionId);
    await w.db.transaction(async (tx) => {
      const action = await tx.get<Action>(path);
      if (action === null) throw new Error("missing action");
      tx.set(path, { ...action, payload: { ...(action.payload as Record<string, Json>), study: { ...approved.study, revision: approved.study.revision + 1 } } });
    });
    const lease = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    await expect(beginStudioGeneration(w.db, ADDRESS, lease, w.runtime)).rejects.toThrow();
    expect(await operationOf(w.db, "shot/SH02/still/1")).toBeNull();
    expect(w.transport.sent).toHaveLength(0);
  });

  test("study binding rejects a mismatched composite marker before rendering", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH01", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const path = hostedActionPath(ACCOUNT, enqueued.actionId);
    await w.db.transaction(async (tx) => {
      const action = await tx.get<Action>(path);
      if (action === null) throw new Error("missing action");
      tx.set(path, { ...action, payload: { ...(action.payload as Record<string, Json>), study: null } });
    });
    let renders = 0;
    const renderer: StudioStillRenderer = { ...w.runtime.renderer!, async render(input) { renders++; return w.runtime.renderer!.render(input); } };
    const finished = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), { ...w.runtime, renderer });
    expect(finished.outcome).toMatchObject({ outcome: "not_submitted", operationId: null, reason: "request_changed" });
    expect(renders).toBe(0);
    expect(w.transport.sent).toHaveLength(0);
    expect(await attemptsOf(w.db)).toEqual([expect.objectContaining({ mode: "transform", outcome: "not_submitted" })]);
  });

  test("study binding never admits legacy unsubmitted work with a different input digest", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const path = hostedActionPath(ACCOUNT, enqueued.actionId);
    await w.db.transaction(async (tx) => {
      const action = await tx.get<Action>(path);
      if (action === null) throw new Error("missing action");
      const payload: Record<string, Json> = { ...(action.payload as Record<string, Json>), inputDigest: studioDigest({ legacy: "old-input" }) };
      delete payload.study;
      delete payload.contextDigest;
      tx.set(path, { ...action, payload });
    });
    const finished = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), w.runtime);
    expect(finished.outcome).toMatchObject({ outcome: "not_submitted", operationId: null, reason: "request_changed" });
    expect(await operationOf(w.db, "shot/SH02/still/1")).toBeNull();
    expect(w.transport.prepared).toHaveLength(0);
    expect(w.transport.sent).toHaveLength(0);
  });

  test("study binding never admits an unmarked action even when its input digest is current", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const path = hostedActionPath(ACCOUNT, enqueued.actionId);
    await w.db.transaction(async (tx) => {
      const action = await tx.get<Action>(path);
      if (action === null) throw new Error("missing action");
      const payload: Record<string, Json> = { ...(action.payload as Record<string, Json>) };
      delete payload.study;
      tx.set(path, { ...action, payload });
    });
    const finished = await executeStudioGeneration(w.db, ADDRESS, await claim(w.db, enqueued.actionId, enqueued.production.revision), w.runtime);
    expect(finished.outcome).toMatchObject({ outcome: "not_submitted", operationId: null, reason: "request_changed" });
    expect(await operationOf(w.db, "shot/SH02/still/1")).toBeNull();
    expect(w.transport.prepared).toHaveLength(0);
    expect(w.transport.sent).toHaveLength(0);
  });

  for (const crash of ["before", "after"] as const) {
    test(`study binding recovers a legacy ${crash === "before" ? "acknowledged" : "result-ready"} published still without study lineage`, async () => {
      const w = await world();
      const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
      const first = await claim(w.db, enqueued.actionId, enqueued.production.revision);
      crashOnce(w.db, crash, stateIs("result_ready"));
      await expect(executeStudioGeneration(w.db, ADDRESS, first, w.runtime)).rejects.toThrow(`crashed ${crash} commit`);
      const operation = await operationOf(w.db, "shot/SH02/still/1");
      expect(operation?.state).toBe(crash === "before" ? "acknowledged" : "result_ready");
      const published = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: STILL_ID });
      if (published === null || published.revision.inputs === undefined) throw new Error("missing published lineage");
      const path = hostedActionPath(ACCOUNT, enqueued.actionId);
      await w.db.transaction(async (tx) => {
        const action = await tx.get<Action>(path);
        if (action === null) throw new Error("missing action");
        const payload = { ...(action.payload as Record<string, Json>) };
        delete payload.study;
        tx.set(path, { ...action, payload });
        tx.set(studioArtifactRevisionPath(ACCOUNT, PRODUCTION, STILL_ID, published.revision.revision), {
          ...published.revision,
          inputs: published.revision.inputs!.filter((ref) => ref.artifactId !== "board-study/SH02"),
        });
      });
      const finished = await executeStudioGeneration(w.db, ADDRESS, await laterClaim(w.db, enqueued.actionId, first.expectedRevision), { ...w.runtime, clock: LATER });
      expect(finished.outcome).toMatchObject({ outcome: "result", artifactId: STILL_ID, operationId: operation!.id, digest: published.pointer.digest });
      expect(w.transport.sent).toHaveLength(1);
      expect(await attemptsOf(w.db)).toHaveLength(1);
    });
  }

  for (const lineage of ["wrong-revision", "null-marker"] as const) {
    test(`study binding refuses a published still with ${lineage}`, async () => {
      const w = await world();
      const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
      const first = await claim(w.db, enqueued.actionId, enqueued.production.revision);
      crashOnce(w.db, "before", stateIs("result_ready"));
      await expect(executeStudioGeneration(w.db, ADDRESS, first, w.runtime)).rejects.toThrow("crashed before commit");
      const published = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: STILL_ID });
      const expected = published?.revision.inputs?.find((ref) => ref.artifactId === "board-study/SH02");
      if (published === null || expected === undefined || published.revision.inputs === undefined) throw new Error("missing published study");
      const path = hostedActionPath(ACCOUNT, enqueued.actionId);
      await w.db.transaction(async (tx) => {
        const action = await tx.get<Action>(path);
        if (action === null) throw new Error("missing action");
        tx.set(path, { ...action, payload: { ...(action.payload as Record<string, Json>), study: lineage === "null-marker" ? null : expected } });
        if (lineage === "wrong-revision") tx.set(studioArtifactRevisionPath(ACCOUNT, PRODUCTION, STILL_ID, published.revision.revision), {
          ...published.revision,
          inputs: published.revision.inputs!.map((ref) => ref.artifactId === expected.artifactId ? { ...ref, revision: ref.revision + 1 } : ref),
        });
      });
      await expect(executeStudioGeneration(w.db, ADDRESS, await laterClaim(w.db, enqueued.actionId, first.expectedRevision), { ...w.runtime, clock: LATER })).rejects.toThrow("recorded still has no same-shot study lineage");
      expect(w.transport.sent).toHaveLength(1);
      expect(await attemptsOf(w.db)).toHaveLength(0);
    });
  }

  test("a published still finishes from its recorded lineage even after its study moves", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const first = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    crashOnce(w.db, "before", stateIs("result_ready"));
    await expect(executeStudioGeneration(w.db, ADDRESS, first, w.runtime)).rejects.toThrow("crashed before commit");
    const published = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: STILL_ID });
    const study = await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "board-study/SH02" });
    if (published === null || study === null || study.revision.inputDigest === undefined) throw new Error("missing published lineage");
    await writeStudioArtifact(w.db, {
      ...ADDRESS, artifactId: "board-study/SH02", type: "board-study", baseRevision: study.pointer.revision,
      content: null, digest: study.pointer.digest, inputDigest: study.revision.inputDigest,
      author: OWNER, origin: "human_edit", summary: "Changed the study", lineage: { from: "human_input" },
    }, { clock });
    const finished = await executeStudioGeneration(w.db, ADDRESS, await laterClaim(w.db, enqueued.actionId, first.expectedRevision), { ...w.runtime, clock: LATER });
    expect(finished.outcome).toMatchObject({ outcome: "result", artifactId: STILL_ID, digest: published.pointer.digest });
    expect(w.transport.sent).toHaveLength(1);
    expect((await operationOf(w.db, "shot/SH02/still/1"))?.state).toBe("result_ready");
    expect((await readStudioArtifact(w.db, { ...ADDRESS, artifactId: STILL_ID }))?.revision.inputs).toEqual(published.revision.inputs);
  });

  test("a permit consumed with no send begun finishes failed on a fresh claim, without a send, and the consuming claim refuses its own retry", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const first = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    crashOnce(w.db, "after", (path, value) => stateIs("dispatching")(path, value) && typeof value === "object" && value !== null && "dispatchConsumed" in value && value.dispatchConsumed === true);
    await expect(executeStudioGeneration(w.db, ADDRESS, first, w.runtime)).rejects.toThrow("crashed after commit");
    expect(w.transport.sent).toHaveLength(0);
    await expect(executeStudioGeneration(w.db, ADDRESS, first, w.runtime)).rejects.toBeInstanceOf(StateConflict);

    const finished = await executeStudioGeneration(w.db, ADDRESS, await laterClaim(w.db, enqueued.actionId, first.expectedRevision), { ...w.runtime, clock: LATER });
    expect(finished.outcome).toMatchObject({ outcome: "failed", reason: "dispatched; its result was not recorded" });
    expect(w.transport.sent).toHaveLength(0);
    expect((await attemptsOf(w.db)).map((item) => item.outcome)).toEqual(["failed"]);
  });

  test("a send that failed with no job id, recorded unknown, finishes failed on a fresh claim without a second send", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const first = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    w.transport.failNext = "upstream returned 500";
    crashOnce(w.db, "after", stateIs("unknown"));
    await expect(executeStudioGeneration(w.db, ADDRESS, first, w.runtime)).rejects.toThrow("crashed after commit");
    expect(w.transport.sent).toHaveLength(1);

    const finished = await executeStudioGeneration(w.db, ADDRESS, await laterClaim(w.db, enqueued.actionId, first.expectedRevision), { ...w.runtime, clock: LATER });
    expect(finished.outcome).toMatchObject({ outcome: "failed", reason: "dispatched; its result was not recorded" });
    expect(w.transport.sent).toHaveLength(1);
    expect((await operationOf(w.db, "shot/SH02/still/1"))!.state).toBe("unknown");
  });

  test("a late shot acknowledgement cannot change a finished unknown operation", async () => {
    const w = await world();
    const accepted = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    let sends = 0;
    let now = CLOCK_MS;
    const transport: StudioMediaTransport = {
      prepare: (request) => {
        if (!("shotId" in request)) throw new Error("expected shot request");
        return w.transport.prepare(request);
      },
      async send() {
        sends++;
        accepted.resolve();
        await reply.promise;
        return { providerJobId: "late-shot-job", pending: true };
      },
    };
    const runtime: StudioGenerationRuntime = { ...w.runtime, transport, clock: () => now };
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const first = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    const stale = executeStudioGeneration(w.db, ADDRESS, first, runtime);
    await accepted.promise;
    now = CLOCK_MS + LEASE_MS + 1_000;
    const later = await new ProductionRepository(w.db, ACCOUNT, { maxClockSkewMs: 0, clock: () => now }).claim(PRODUCTION, enqueued.actionId, first.expectedRevision, "worker-2", "claim-2", LEASE_MS);
    if (later === null) throw new Error("later claim failed");
    const finished = await executeStudioGeneration(w.db, ADDRESS, { lease: later, expectedRevision: first.expectedRevision }, runtime);
    expect(finished.outcome).toMatchObject({ outcome: "failed", reason: "dispatched; its result was not recorded" });
    reply.resolve();
    await expect(stale).rejects.toThrow();
    const operation = await operationOf(w.db, "shot/SH02/still/1");
    expect(operation?.state).toBe("unknown");
    expect(operation?.providerJobId).toBeNull();
    expect(sends).toBe(1);
  });

  test("a reservation cancelled as not submitted, whose finish never landed, finishes not_submitted on a fresh claim", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    const first = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    await beginStudioGeneration(w.db, ADDRESS, first, w.runtime);
    crashOnce(w.db, "after", stateIs("not_submitted"));
    await expect(cancelStudioGeneration(w.db, ADDRESS, first, w.runtime)).rejects.toThrow("crashed after commit");

    const finished = await executeStudioGeneration(w.db, ADDRESS, await laterClaim(w.db, enqueued.actionId, first.expectedRevision), { ...w.runtime, clock: LATER });
    expect(finished.outcome).toMatchObject({ outcome: "not_submitted" });
    expect(w.transport.sent).toHaveLength(0);
    expect((await attemptsOf(w.db)).map((item) => item.outcome)).toEqual(["not_submitted"]);
  });
});

describe("S7 review corrections: a permit issued to a claim that then ended, never consumed", () => {
  test("is consumed once by a fresh claim, and sent once", async () => {
    const w = await world();
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const first = await claim(w.db, enqueued.actionId, enqueued.production.revision);
    const begun = await beginStudioGeneration(w.db, ADDRESS, first, w.runtime);
    // The first claim issued the dispatch permit and then ended before consuming it: the operation is dispatching and unconsumed.
    const operations = new OperationRepository(w.db, ACCOUNT, {
      maxClockSkewMs: 0,
      clock,
      authority: createStudioOperationAuthority({
        db: w.db,
        accountId: ACCOUNT,
        transport: w.transport,
        quotes,
        context: async (productionId) => {
          const loaded = await loadStudioGenerationContext(w.db, { accountId: ACCOUNT, productionId }, w.seeded.release);
          return { state: loaded.state, run: loaded.run, review: loaded.review };
        },
        clock,
      }),
    });
    await operations.authorizeDispatch({ operationId: begun.operation.id, productionId: PRODUCTION, expectedRevision: first.expectedRevision, lease: first.lease });
    expect((await operationOf(w.db, "shot/SH02/still/1"))!.dispatchConsumed).toBe(false);

    const later = () => CLOCK_MS + LEASE_MS + 1_000;
    const lease = await new ProductionRepository(w.db, ACCOUNT, { maxClockSkewMs: 0, clock: later }).claim(PRODUCTION, enqueued.actionId, first.expectedRevision, "worker", "claim-2", LEASE_MS);
    if (lease === null) throw new Error("the later claim failed");
    const finished = await executeStudioGeneration(w.db, ADDRESS, { lease, expectedRevision: first.expectedRevision }, { ...w.runtime, clock: later });
    expect(finished.outcome).toMatchObject({ outcome: "result", artifactId: "shot-still/SH02/1" });
    expect(w.transport.sent).toHaveLength(1);
    expect((await operationOf(w.db, "shot/SH02/still/1"))!.dispatchConsumed).toBe(true);
  });
});

describe("catalog changes before generation dispatch", () => {
  test("a reserved request is requoted under the current catalog and sent once within its original bound", async () => {
    const w = await world();
    const original = loadProviderCatalog();
    let current = original;
    const runtime: StudioGenerationRuntime = { ...w.runtime, catalog: () => current };
    const queued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const lease = await claim(w.db, queued.actionId, queued.production.revision);
    const first = await beginStudioGeneration(w.db, ADDRESS, lease, runtime);
    current = { ...original, revision: `sha256:${"1".repeat(64)}` };
    const finished = await executeStudioGeneration(w.db, ADDRESS, lease, runtime);
    expect(finished.outcome.outcome).toBe("result");
    const old = await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, first.operation.id));
    expect(old).toMatchObject({ state: "not_submitted", notSubmittedReason: "catalog_changed" });
    const latest = await operationOf(w.db, queued.payload.logicalStepId);
    expect(latest).toMatchObject({ state: "result_ready", admissionOrdinal: 1, maximumMicros: first.operation.maximumMicros, catalogRevision: current.revision });
    expect(latest?.id).not.toBe(first.operation.id);
    expect(w.transport.sent).toHaveLength(1);
  });

  test("a catalog change after permit issue but before consumption requotes without a duplicate send", async () => {
    const w = await world();
    const original = loadProviderCatalog();
    const changed = { ...original, revision: `sha256:${"4".repeat(64)}` };
    let reads = 0;
    const runtime: StudioGenerationRuntime = { ...w.runtime, catalog: () => ++reads <= 3 ? original : changed };
    const queued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const lease = await claim(w.db, queued.actionId, queued.production.revision);
    const finished = await executeStudioGeneration(w.db, ADDRESS, lease, runtime);
    expect(finished.outcome.outcome).toBe("result");
    const entries = await readOperationLedger(w.db, ACCOUNT, PRODUCTION);
    expect(entries).toHaveLength(2);
    const old = await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, entries[0]!.operationId));
    const latest = await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, entries[1]!.operationId));
    expect(old).toMatchObject({ state: "not_submitted", notSubmittedReason: "catalog_changed" });
    expect(latest).toMatchObject({ state: "result_ready", catalogRevision: changed.revision });
    expect(w.transport.sent).toHaveLength(1);
  });

  test("an obsolete execution cannot finish while its replacement holds the admission", async () => {
    const w = await world();
    const original = loadProviderCatalog();
    let catalog = original;
    const queued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const lease = await claim(w.db, queued.actionId, queued.production.revision);
    const base: StudioGenerationRuntime = { ...w.runtime, catalog: () => catalog };
    const first = await beginStudioGeneration(w.db, ADDRESS, lease, base);
    const operations = new OperationRepository(w.db, ACCOUNT, {
      maxClockSkewMs: 0, clock,
      authority: createStudioOperationAuthority({
        db: w.db, accountId: ACCOUNT, transport: w.transport, quotes, clock, catalog: () => catalog,
        context: async (productionId) => {
          const loaded = await loadStudioGenerationContext(w.db, { accountId: ACCOUNT, productionId }, w.seeded.release);
          return { state: loaded.state, run: loaded.run, review: loaded.review };
        },
      }),
    });
    await operations.authorizeDispatch({ operationId: first.operation.id, productionId: PRODUCTION, expectedRevision: lease.expectedRevision, lease: lease.lease });
    catalog = { ...original, revision: `sha256:${"5".repeat(64)}` };
    const oldReached = Promise.withResolvers<void>();
    const releaseOld = Promise.withResolvers<void>();
    const replacementReached = Promise.withResolvers<string>();
    const releaseReplacement = Promise.withResolvers<void>();
    const staleRuntime: StudioGenerationRuntime = { ...base, credentials: { ...base.credentials, forOperation: async () => { oldReached.resolve(); await releaseOld.promise; return "test-key"; } } };
    const activeRuntime: StudioGenerationRuntime = {
      ...base, credentials: {
        ...base.credentials, forOperation: async (operation) => {
          if (operation.id !== first.operation.id) { replacementReached.resolve(operation.id); await releaseReplacement.promise; }
          return "test-key";
        }
      }
    };
    const stale = executeStudioGeneration(w.db, ADDRESS, lease, staleRuntime).then((value) => ({ value }), (error: unknown) => ({ error }));
    await oldReached.promise;
    const active = executeStudioGeneration(w.db, ADDRESS, lease, activeRuntime).then((value) => ({ value }), (error: unknown) => ({ error }));
    const replacementId = await replacementReached.promise;
    releaseOld.resolve();
    const staleResult = await stale;
    const actionBeforeRelease = await w.db.get<Action>(hostedActionPath(ACCOUNT, queued.actionId));
    const replacementBeforeRelease = await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, replacementId));
    releaseReplacement.resolve();
    const activeResult = await active;
    expect("error" in staleResult && staleResult.error).toBeInstanceOf(StateConflict);
    expect(actionBeforeRelease?.status).toBe("running");
    expect(replacementBeforeRelease?.state).toBe("reserved");
    expect("value" in activeResult && activeResult.value.outcome.outcome).toBe("result");
    expect(w.transport.sent).toHaveLength(1);
    const replacement = await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, replacementId));
    if (!replacement?.dispatchNonce || !replacement.resultDigest) throw new Error("replacement did not finish");
    const settlement = new OperationRepository(w.db, ACCOUNT, {
      maxClockSkewMs: 0, clock, authority: {
        quote: async () => { throw new Error("unexpected quote"); },
        dispatch: async () => { },
        cost: async (_tx, operation, evidenceDigest) => ({ basis: "provider_billed", micros: operation.maximumMicros, evidenceDigest }),
      }
    });
    await settlement.recordResultAndAccount({ operationId: replacementId, nonce: replacement.dispatchNonce }, replacement.resultDigest, "replacement-cost");
    expect((await new BudgetRepository(w.db, ACCOUNT).getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
    expect((await w.db.get<Action>(hostedActionPath(ACCOUNT, queued.actionId)))?.status).toBe("succeeded");
  });

  test("a catalog cancellation interrupted before readmission resumes under a new claim", async () => {
    const w = await world();
    const original = loadProviderCatalog();
    let catalog = original;
    const runtime: StudioGenerationRuntime = { ...w.runtime, catalog: () => catalog };
    const queued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const firstClaim = await claim(w.db, queued.actionId, queued.production.revision);
    const first = await beginStudioGeneration(w.db, ADDRESS, firstClaim, runtime);
    catalog = { ...original, revision: `sha256:${"6".repeat(64)}` };
    crashOnce(w.db, "after", stateIs("not_submitted"));
    await expect(executeStudioGeneration(w.db, ADDRESS, firstClaim, runtime)).rejects.toThrow("crashed after commit");
    expect((await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, first.operation.id)))?.notSubmittedReason).toBe("catalog_changed");
    const later = () => CLOCK_MS + LEASE_MS + 1_000;
    const nextLease = await new ProductionRepository(w.db, ACCOUNT, { maxClockSkewMs: 0, clock: later }).claim(PRODUCTION, queued.actionId, firstClaim.expectedRevision, "worker", "catalog-recovery", LEASE_MS);
    if (nextLease === null) throw new Error("new claim unavailable");
    const finished = await executeStudioGeneration(w.db, ADDRESS, { lease: nextLease, expectedRevision: firstClaim.expectedRevision }, { ...runtime, clock: later });
    expect(finished.outcome.outcome).toBe("result");
    const replacement = await operationOf(w.db, queued.payload.logicalStepId);
    expect(replacement).toMatchObject({ admissionOrdinal: 1, maximumMicros: first.operation.maximumMicros, catalogRevision: catalog.revision });
    expect(w.transport.sent).toHaveLength(1);
  });

  test("a new quote above the original bound is not submitted and reports the cap refusal", async () => {
    const w = await world();
    const original = loadProviderCatalog();
    let current = original;
    const runtime: StudioGenerationRuntime = {
      ...w.runtime,
      catalog: () => current,
      quotes: {
        quote: async (input) => {
          const result = await quotes.quote(input);
          return result === null ? null : { ...result, maximumMicroUsd: current === original ? result.maximumMicroUsd : result.maximumMicroUsd + 1 };
        }
      },
    };
    const queued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const lease = await claim(w.db, queued.actionId, queued.production.revision);
    const first = await beginStudioGeneration(w.db, ADDRESS, lease, runtime);
    current = { ...original, revision: `sha256:${"1".repeat(64)}` };
    const finished = await executeStudioGeneration(w.db, ADDRESS, lease, runtime);
    expect(finished.outcome).toMatchObject({ outcome: "not_submitted", reason: "spend_refused", notSubmittedReason: "catalog_changed" });
    expect((await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, first.operation.id)))?.state).toBe("not_submitted");
    expect(w.transport.sent).toHaveLength(0);
    expect((await new BudgetRepository(w.db, ACCOUNT).getProductionBudget(ADDRESS.productionId))?.reservedMicros).toBe(0);
  });

  test("a result arriving after a catalog change keeps the revision it was admitted under", async () => {
    const w = await world();
    const original = loadProviderCatalog();
    let current = { ...original, revision: `sha256:${"2".repeat(64)}` };
    const admittedRevision = current.revision;
    const transport: StudioMediaTransport = {
      prepare: (request) => {
        if (!("shotId" in request)) throw new Error("shot fixture cannot prepare a media job");
        return w.transport.prepare(request);
      },
      send: async (prepared) => {
        current = { ...original, revision: `sha256:${"3".repeat(64)}` };
        return w.transport.send(prepared);
      },
    };
    const runtime: StudioGenerationRuntime = { ...w.runtime, transport, catalog: () => current };
    const queued = await enqueueStudioGeneration(w.db, ADDRESS, { shotId: "SH02", artifact: "shot-still" }, { release: w.seeded.release, clock });
    const lease = await claim(w.db, queued.actionId, queued.production.revision);
    const finished = await executeStudioGeneration(w.db, ADDRESS, lease, runtime);
    expect(finished.outcome.outcome).toBe("result");
    expect((await readStudioArtifact(w.db, { ...ADDRESS, artifactId: "shot-still/SH02/1" }))?.revision.generator?.catalogRevision).toBe(admittedRevision);
    expect(current.revision).not.toBe(admittedRevision);
  });
});

describe("rights a recorded use relies on: a withdrawal lands between the preparation and the reservation or the dispatch (R7)", () => {
  const STILL = { shotId: "SH02", artifact: "shot-still" } as const;
  const own = { kind: "project", projectId: "own" } as const;
  const production = { kind: "production", productionId: PRODUCTION } as const;
  const SENTENCE = "The likeness grant for Host was withdrawn on 12 November. Productions that relied on it are held until each use is recorded under a new grant.";
  const account: PersonPrincipal = { kind: "person", accountId: ACCOUNT };
  const entry = (useId: string, extra: Partial<RightsRecord>): RightsRecord => ({
    schemaVersion: 1, useId, kind: "likeness", subject: "Host", scope: "project", scopeId: "own", evidenceDigest: `sha256:${"a".repeat(64)}`,
    terms: { commercialUse: "allowed" }, recordedBy: account, recordedAt: new Date(CLOCK_MS - 86_400_000).toISOString(), status: "active", withdrawnAt: null, withdrawnBy: null, cites: null, ...extra,
  });
  /** The production, placed under a series by its seed, relies on a grant of its client through one recorded use of the host's likeness. */
  async function relied(w: World): Promise<void> {
    await recordStudioRights(w.db, ACCOUNT, own, entry("grant_a", {}));
    await recordStudioRights(w.db, ACCOUNT, production, entry("use_a", { scope: "shot", scopeId: "SH02", cites: "grant_a", recordedAt: new Date(CLOCK_MS - 3_600_000).toISOString() }));
  }
  /** The writes the owner's withdrawal makes: the grant as it was goes to history, and the record becomes withdrawn. */
  async function withdraw(w: World): Promise<void> {
    const grant = await readStudioRightsRecord(w.db, ACCOUNT, own, "grant_a");
    if (grant === null) throw new Error("the grant is missing");
    await w.db.transaction(async (tx) => {
      tx.create(studioRightsHistoryPath(ACCOUNT, own, "grant_a", 1), grant);
      tx.set(studioRightsPath(ACCOUNT, own, "grant_a"), { ...grant, status: "withdrawn", withdrawnAt: NOW, withdrawnBy: account });
    });
  }
  async function claimed(w: World) {
    const enqueued = await enqueueStudioGeneration(w.db, ADDRESS, STILL, { release: w.seeded.release, clock });
    return claim(w.db, enqueued.actionId, enqueued.production.revision);
  }

  test("a grant withdrawn before admission holds the work with the sentence and reserves nothing", async () => {
    const w = await world();
    await relied(w);
    await withdraw(w);
    const finished = await executeStudioGeneration(w.db, ADDRESS, await claimed(w), w.runtime);
    expect(finished.outcome).toEqual({ outcome: "held", reason: "rights_withdrawn", detail: SENTENCE });
    expect(await operationOf(w.db, "shot/SH02/still/1")).toBeNull();
    expect(w.transport.sent).toHaveLength(0);
  });

  test("a grant withdrawn after admission and before the reservation holds the work with the sentence instead of failing it", async () => {
    const w = await world();
    await relied(w);
    let landed = false;
    const runtime: StudioGenerationRuntime = { ...w.runtime, quotes: { quote: async (input) => { if (!landed) { landed = true; await withdraw(w); } return quotes.quote(input); } } };
    const finished = await executeStudioGeneration(w.db, ADDRESS, await claimed(w), runtime);
    expect(landed).toBe(true);
    expect(finished.outcome).toEqual({ outcome: "held", reason: "rights_withdrawn", detail: SENTENCE });
    expect(await operationOf(w.db, "shot/SH02/still/1")).toBeNull();
    expect(w.transport.sent).toHaveLength(0);
  });

  test("a grant withdrawn after the reservation stops the permit, releases only the unsent reservation and keeps the reason and the sentence", async () => {
    const w = await world();
    await relied(w);
    const runtime: StudioGenerationRuntime = { ...w.runtime, credentials: { ...w.runtime.credentials, forOperation: async () => { await withdraw(w); return "test-key"; } } };
    const finished = await executeStudioGeneration(w.db, ADDRESS, await claimed(w), runtime);
    expect(finished.outcome).toMatchObject({ outcome: "not_submitted", reason: "rights_withdrawn", detail: SENTENCE });
    expect(await operationOf(w.db, "shot/SH02/still/1")).toMatchObject({ state: "not_submitted", dispatchNonce: null, actualMicros: 0 });
    expect(w.transport.sent).toHaveLength(0);
  });

  test("a grant that is still active changes nothing", async () => {
    const w = await world();
    await relied(w);
    const finished = await executeStudioGeneration(w.db, ADDRESS, await claimed(w), w.runtime);
    expect(finished.outcome).toMatchObject({ outcome: "result" });
  });
});
