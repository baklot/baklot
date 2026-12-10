import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ArtifactDigest } from "../../../packages/core/src/domain.ts";
import type { ArtifactStore, StoredArtifact } from "../../../packages/core/src/ports.ts";
import { STUDIO_ROUTES, studioRouteFor } from "../../../packages/core/src/provider-endpoints.ts";
import { withHostedExecution, withHostedSpendAuthority } from "../../../packages/core/src/spend-authority.ts";
import { ArtifactCacheCapacityError, withArtifactScope, type ArtifactCapacity } from "../../../packages/core/src/gcs-store.ts";
import { responseContainsCredential } from "../../../packages/core/src/secret-scan.ts";
import { OxenClient } from "../../../packages/providers/src/oxen-client.ts";
import { CREDENTIAL_PROVIDERS, type CredentialProvider } from "../../../packages/cli/src/hosted-vault/credential-vault.ts";
import { createStudioAtlasTransport } from "../../../packages/cli/src/studio/atlas-transport.ts";
import { createStudioElevenLabsTransport } from "../../../packages/cli/src/studio/elevenlabs-transport.ts";
import { createStudioFalQueueTransport } from "../../../packages/cli/src/studio/fal-queue-transport.ts";
import { createStudioKieTransport } from "../../../packages/cli/src/studio/kie-transport.ts";
import { createStudioQuoteSource } from "../../../packages/cli/src/studio/quote-source.ts";
import { createStudioStillTransport } from "../../../packages/cli/src/studio/still-transport.ts";
import { createStudioTransport } from "../../../packages/cli/src/studio/transport.ts";
import { createStudioVideoTransport, reconcileOxenOperation } from "../../../packages/cli/src/studio/video-transport.ts";
import { reservationPath, type Reservation } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { captureProviderPollEvidence } from "../../../packages/pipeline/src/hosted/provider-poll-evidence.ts";
import { validatePostActionFalOperation } from "../../../packages/pipeline/src/hosted/fal-billing.ts";
import { hostedActionPath, hostedProductionPath, ProductionRepository, StateConflict, type Action, type Lease, type Production, type StateDatabase, type StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { hostedOperationPath, operationInputDigest, OperationRepository, type OperationAuthority, type ProviderOperation } from "../../../packages/pipeline/src/hosted/operation-state.ts";
import { TariffRepository } from "../../../packages/pipeline/src/hosted/tariff-state.ts";
import { assertStudioLease, fenceStudioWorkDatabase, type StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { studioDigest, type StudioCredentials, type StudioMediaTransport, type StudioSpoolReservation, type StudioStillRenderer } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { localAtlasProofPolicy, type StudioServerDeps, type VendorFetch } from "./deps.ts";
import { advanceStudioMediaJob, type StudioMediaRoute, type StudioMediaRuntime, type StudioProviderInputPolicy } from "../../../packages/pipeline/src/hosted/studio/media-jobs.ts";
import { StudioMediaFetchRefused, type StudioMediaFetchBinding } from "../../../packages/pipeline/src/hosted/studio/media-fetch.ts";
import type { StudioModelPort } from "../../../packages/pipeline/src/hosted/studio/model-call.ts";
import { StudioAdmissionHeld } from "../../../packages/pipeline/src/hosted/studio/admission.ts";
import { executeStudioGeneration, loadStudioGenerationContext, resumeStudioRendererWait, type StudioGenerationClaim, type StudioGenerationRuntime } from "../../../packages/pipeline/src/hosted/studio/generation.ts";
import type { StudioRendererWaitEntry } from "../../../packages/pipeline/src/hosted/studio/renderer-wait.ts";
import type { StudioStudyRequest } from "../../../packages/pipeline/src/hosted/studio/study-request.ts";
import { resumeStudioStudyRequest } from "../../../packages/pipeline/src/hosted/studio/study-work.ts";
import { resumeStudioAnimatic } from "../../../packages/pipeline/src/hosted/studio/animatic-continuation.ts";
import { resumeStudioTranscriptions } from "../../../packages/pipeline/src/hosted/studio/audio/transcription-work.ts";
import { resumeStudioDeliveryWork } from "../../../packages/pipeline/src/hosted/studio/delivery/resume.ts";
import { STUDIO_GENERATE_ACTION_FORMAT, STUDIO_GENERATE_ACTION_KIND } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { publishStudioStartFrame } from "../../../packages/pipeline/src/hosted/studio/provider-asset.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { afterStudioAct } from "../../../packages/pipeline/src/hosted/studio/after-act.ts";
import { deliverStudioJournalAct } from "../../../packages/pipeline/src/hosted/studio/act-journal.ts";
import { deliverReviewNotices, reviewNoticeSenderOf } from "../../../packages/pipeline/src/hosted/studio/review-notices.ts";
import { requestAgentWorkDispatch } from "../../../packages/pipeline/src/hosted/studio/agent-dispatch.ts";
import { retireObsoleteStudioRevisionReads } from "../../../packages/pipeline/src/hosted/studio/agent-work.ts";
import { loadStudioAgentTasks } from "../../../packages/pipeline/src/hosted/studio/agent-instructions.ts";
import { resumeStudioInstrumentGates } from "../../../packages/pipeline/src/hosted/studio/loop.ts";
import { assertStudioWorkActive } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { relaunchStaleEditorialRenders } from "../../../packages/pipeline/src/hosted/studio/editorial/renders.ts";
import { reclaimStudioReviewStaging } from "../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { parseStudioIndex, studioIndexPath } from "../../../packages/pipeline/src/hosted/studio/production-index.ts";
import { studioActionAdmitted, sweepStudioWork, type StudioOxenReconcileState, type StudioReconcileResult, type StudioRefreshChecksPort, type StudioRefreshFence, type StudioWorkRuntime } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";
import type { StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/front-door.ts";
import { studioModelPortOf } from "./model-port.ts";
import { studioReleaseIncarnationOf, studioRolloutFenceOf, studioLoopOptionsOf } from "../../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";
import { studioRefreshChecksOf } from "./refresh-checks.ts";
import { studioFetchPolicy } from "./fetch-policy.ts";
import { DIRECT_AUDIO_ENDPOINTS, studioResultPolicy, studioRouteHold } from "./route-holds.ts";
import { STUDIO_WORK_SWEEP_BUDGET_MS, STUDIO_WORK_SWEEP_PATH, type StudioWorkMount } from "./routes/work.ts";
import { googleSweeperKeys, type SweeperKeys } from "./work-auth.ts";
import { drainSignInOutbox } from "./sign-in-outbox.ts";
import { readStudioPollResponse, readStudioUnknownFailureResponse, recordStudioProviderFailure, settleStudioOpenOperations } from "../../../packages/pipeline/src/hosted/studio/settlement.ts";
import fetchPolicies from "./media-fetch-policies.json";
import { studioVault } from "./vault.ts";
import { STUDIO_ARTIFACT_CACHE_MAX_BYTES } from "./media-runtime.ts";
import { studioDirectAudioSpool, type StudioSpoolLedger } from "./direct-audio-spool.ts";

const WORK_LEASE_MS = 300_000;
const SHORT_INPUT_TTL_MS = 15 * 60_000;
const HUNYUAN_INPUT_TTL_MS = 24 * 60 * 60_000 + 15 * 60_000;
const HUNYUAN_INPUT_MIN_MS = 24 * 60 * 60_000 + 5 * 60_000;
const PROVIDER_INPUT_HOSTS = ["storage.googleapis.com"] as const;
const DIRECT_AUDIO_CLASSES = new Set<string>(STUDIO_ROUTES.filter((route) => DIRECT_AUDIO_ENDPOINTS[route.endpointId] === true).map((route) => route.operationClass));

const PROVIDER_WAIT_MS = 10_000;
interface ProviderWaiter {
 readonly resolve: (release: (() => void) | null) => void;
 readonly timer: ReturnType<typeof setTimeout>;
}
let providerTurnActive = false;
const providerWaiters: ProviderWaiter[] = [];

function releaseProviderTurn(): () => void {
 let released = false;
 return () => {
  if (released) return;
  released = true;
  const next = providerWaiters.shift();
  if (next === undefined) {
   providerTurnActive = false;
   return;
  }
  clearTimeout(next.timer);
  next.resolve(releaseProviderTurn());
 };
}

/** A process has at most one provider execution holding its result buffer. */
export function studioProviderPermit(timeoutMs = PROVIDER_WAIT_MS): Promise<(() => void) | null> {
 if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > PROVIDER_WAIT_MS) throw new StateConflict("invalid provider wait");
 if (!providerTurnActive) {
  providerTurnActive = true;
  return Promise.resolve(releaseProviderTurn());
 }
 if (timeoutMs === 0) return Promise.resolve(null);
 const { promise, resolve } = Promise.withResolvers<(() => void) | null>();
 const waiter: ProviderWaiter = {
  resolve,
  timer: setTimeout(() => {
   const index = providerWaiters.indexOf(waiter);
   if (index >= 0) {
    providerWaiters.splice(index, 1);
    resolve(null);
   }
  }, timeoutMs),
 };
 waiter.timer.unref();
 providerWaiters.push(waiter);
 return promise;
}

async function providerPermitUntil(untilMs: number, clock: () => number): Promise<(() => void) | null> {
 if (!Number.isSafeInteger(untilMs) || untilMs < 0) throw new StateConflict("invalid provider deadline");
 const remaining = untilMs - clock();
 if (remaining <= 0) return null;
 const release = await studioProviderPermit(Math.min(PROVIDER_WAIT_MS, remaining));
 if (release !== null && clock() >= untilMs) {
  release();
  return null;
 }
 return release;
}

class StudioWorkDeadline extends Error { }
/** Recheck action provenance at every transaction, including the lease claim. */
function fenceActionAdmission(db: StateDatabase, address: StudioAddress, actionId: string, epoch: string | null): StateDatabase {
 return {
  get: db.get.bind(db),
  listActions: db.listActions.bind(db),
  transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(async (tx) => {
   const action = await tx.get<Action>(hostedActionPath(address.accountId, actionId));
   if (!action || action.id !== actionId || action.productionId !== address.productionId || !await studioActionAdmitted(tx, address, action, epoch)) throw new StateConflict("action is not authorized by the current release");
   return body(tx);
  }),
 };
}


/** Check the real clock inside the claim transaction, after the repository's reads. */
async function claimGenerationBefore(
 db: StateDatabase,
 address: StudioAddress,
 actionId: string,
 revision: number,
 owner: string,
 untilMs: number,
 clock: () => number,
 skew: number,
 expectedEpoch: string | null,
): Promise<Lease | null> {
 const repository = new ProductionRepository(db, address.accountId, {
  maxClockSkewMs: skew,
  clock: () => {
   const now = clock();
   if (now >= untilMs) throw new StudioWorkDeadline();
   return now;
  },
 });
 try {
  return await repository.claim(address.productionId, actionId, revision, owner, randomUUID(), WORK_LEASE_MS, expectedEpoch);
 } catch (error) {
  if (error instanceof StudioWorkDeadline) return null;
  throw error;
 }
}

interface ActionClaim {
 readonly lease: Lease;
 readonly expectedRevision: number;
}

function providerOf(value: string): CredentialProvider | null {
 return (CREDENTIAL_PROVIDERS as readonly string[]).includes(value) ? value as CredentialProvider : null;
}

/** A step gets a fresh worker id, so a stale step can never borrow its replacement's claim. */
function workerId(): string {
 return `studio-sweep-${randomUUID()}`;
}

async function actionClaim(tx: Pick<StateTransaction, "get">, address: StudioAddress, actionId: string, owner: string, clock: () => number, skew: number): Promise<ActionClaim> {
 const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
 const action = await tx.get<Action>(hostedActionPath(address.accountId, actionId));
 if (!production || production.id !== address.productionId || production.status === "cancelled" || production.status === "completed" ||
  !action || action.productionId !== address.productionId || action.status !== "running" || action.owner !== owner ||
  action.claimId === null || action.expiresAtMs === null || !["studio.media", "studio.generate"].includes(action.kind)) {
  throw new StateConflict("the provider action is not claimed by this worker");
 }
 const lease: Lease = { actionId, productionId: address.productionId, owner, claimId: action.claimId, epoch: action.epoch, expiresAtMs: action.expiresAtMs, workEpoch: action.workEpoch ?? null };
 await assertStudioWorkActive(tx, address, lease.workEpoch ?? null);
 assertStudioLease(action, lease, address.productionId, clock(), skew);
 return { lease, expectedRevision: production.revision };
}

async function sameClaim(tx: Pick<StateTransaction, "get">, address: StudioAddress, claim: ActionClaim, clock: () => number, skew: number): Promise<void> {
 await assertStudioWorkActive(tx, address, claim.lease.workEpoch ?? null);
 const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
 const action = await tx.get<Action>(hostedActionPath(address.accountId, claim.lease.actionId));
 if (!production || production.id !== address.productionId || production.revision !== claim.expectedRevision || production.status === "cancelled" || production.status === "completed") throw new StateConflict("the provider production changed");
 assertStudioLease(action, claim.lease, address.productionId, clock(), skew);
}

async function operationUnderClaim(tx: Pick<StateTransaction, "get">, address: StudioAddress, claim: ActionClaim, expected: ProviderOperation, clock: () => number, skew: number): Promise<boolean> {
 await sameClaim(tx, address, claim, clock, skew);
 const operation = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, expected.id));
 const reservation = await tx.get<Reservation>(reservationPath(address.accountId, expected.id));
 if (!operation || !reservation || operation.id !== expected.id || operation.productionId !== address.productionId ||
  operation.parentActionId !== claim.lease.actionId || operation.provider !== expected.provider || operation.model !== expected.model ||
  operation.endpointId !== expected.endpointId || operation.credentialRevision !== expected.credentialRevision ||
  reservation.actionId !== operation.id || reservation.productionId !== address.productionId || reservation.status !== "reserved" ||
  reservation.maximumMicros !== operation.maximumMicros || reservation.actualMicros !== null || reservation.settlementEvidence !== null) return false;
 return operation.state === "reserved" || operation.state === "acknowledged" || operation.state === "result_ready" ||
  (operation.state === "dispatching" && operation.dispatchConsumed === false);
}

/** Key reads use the account of the indexed address and the actual action lease, never a process credential. */
export function studioCredentialsForAction(
 deps: StudioServerDeps,
 db: StateDatabase,
 address: StudioAddress,
 actionId: string,
 owner: string,
 options: { readonly clock: () => number; readonly maxClockSkewMs: number },
): StudioCredentials {
 const vault = studioVault({ db, vaultMaster: deps.vaultMaster, clock: deps.clock });
 const capture = () => db.transaction((tx) => actionClaim(tx, address, actionId, owner, options.clock, options.maxClockSkewMs));
 const stillCurrent = (claim: ActionClaim) => db.transaction((tx) => sameClaim(tx, address, claim, options.clock, options.maxClockSkewMs));
 return {
  async forOperation(operation) {
   const provider = providerOf(operation.provider);
   if (provider === null || !Number.isSafeInteger(operation.credentialRevision) || operation.credentialRevision < 1) return null;
   const claim = await capture();
   if (!await db.transaction((tx) => operationUnderClaim(tx, address, claim, operation, options.clock, options.maxClockSkewMs))) return null;
   const key = await vault.retrieveForWorker({ accountId: address.accountId }, provider, operation.credentialRevision);
   if (key === null) return null;
   return await db.transaction((tx) => operationUnderClaim(tx, address, claim, operation, options.clock, options.maxClockSkewMs)) ? key : null;
  },
  async forRead(providerName, credentialRevision, purpose) {
   const provider = providerOf(providerName);
   if (provider === null || purpose.kind !== "quote" || purpose.claim.state !== "held" || purpose.claim.provider !== providerName ||
    purpose.claim.credentialRevision !== credentialRevision || !Number.isSafeInteger(credentialRevision) || credentialRevision < 1) return null;
   const claim = await capture();
   const key = await vault.retrieveForWorker({ accountId: address.accountId }, provider, credentialRevision);
   if (key === null) return null;
   await stillCurrent(claim);
   return key;
  },
 };
}

/** Read verified stored evidence, not a provider-supplied URL or an unverified cache entry. */
async function evidenceBytes(store: ArtifactStore, digest: string): Promise<Uint8Array> {
 if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new StateConflict("invalid evidence digest");
 const artifact = await store.get(digest as ArtifactDigest);
 if (artifact === null || artifact.digest !== digest || !await store.verify(digest as ArtifactDigest)) throw new StateConflict("stored evidence is unavailable");
 return new Uint8Array(await readFile(artifact.path));
}

/** Bind the TTL to the selected provider and model, not to a caller-supplied duration. */
export function studioProviderInputPolicy(
 deps: StudioServerDeps,
 db: StateDatabase,
 address: StudioAddress,
 actionId: string,
 owner: string,
 route: StudioMediaRoute,
 clock: () => number,
 skew: number,
): StudioProviderInputPolicy | null {
 const io = deps.providerIo;
 const registered = studioRouteFor(route.provider, route.operationClass);
 if (io === undefined || registered === null || registered.endpointId !== route.endpointId) return null;
 const model = route.model.startsWith("atlas:") ? route.model.slice(6) : route.model;
 const hunyuan = route.provider === "atlasCloud" && route.endpointId === "atlas.3d" &&
  (model === "tencent/hunyuan3d-pro/image-to-3d" || model === "tencent/hunyuan3d-rapid/image-to-3d");
 const ttlMs = hunyuan ? HUNYUAN_INPUT_TTL_MS : SHORT_INPUT_TTL_MS;
 const minValidityMs = hunyuan ? HUNYUAN_INPUT_MIN_MS : 120_000;
 return {
  minValidityMs,
  maxValidityMs: ttlMs + skew + 60_000,
  allowedHosts: deps.providerInputHosts ?? PROVIDER_INPUT_HOSTS,
  async sign(artifact: Pick<StoredArtifact, "digest" | "bytes" | "mediaType">) {
   const claim = await db.transaction((tx) => actionClaim(tx, address, actionId, owner, clock, skew));
   const assertLeaseActive = () => {
    if (claim.lease.expiresAtMs <= clock() + skew) throw new StateConflict("provider signing lease expired");
   };
   assertLeaseActive();
   const result = await io.sign(artifact, ttlMs, assertLeaseActive);
   await db.transaction((tx) => sameClaim(tx, address, claim, clock, skew));
   return result;
  },
 };
}

export { studioFetchPolicy };

/** Only the live operation and its own claim may use the broker; failed validation never reaches it. */
export async function studioDownloadMedia(
 deps: StudioServerDeps,
 db: StateDatabase,
 address: StudioAddress,
 actionId: string,
 owner: string,
 endpointId: string,
 url: string,
 binding: StudioMediaFetchBinding,
 clock: () => number,
 skew: number,
): Promise<{ readonly bytes: Uint8Array; readonly mediaType: string }> {
 const policy = studioResultPolicy(binding, endpointId, localAtlasProofPolicy(deps));
 if (deps.providerIo === undefined || policy === null) throw new StudioMediaFetchRefused("The provider's result cannot be fetched safely.");
 const snapshot = await db.transaction(async (tx) => {
  const claim = await actionClaim(tx, address, actionId, owner, clock, skew);
  const operation = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, binding.operationId));
  const reservation = await tx.get<Reservation>(reservationPath(address.accountId, binding.operationId));
  if (!operation || operation.productionId !== address.productionId || operation.parentActionId !== actionId ||
   operation.provider !== binding.provider || operation.model !== binding.model ||
   (operation.endpointId ?? operation.provider) !== endpointId ||
   (operation.operationClass !== undefined && operation.operationClass !== binding.operationClass) ||
   claim.lease.expiresAtMs !== binding.leaseExpiresAtMs ||
   !(operation.state === "acknowledged" || (operation.state === "dispatching" && operation.dispatchConsumed === true)) ||
   !reservation || reservation.actionId !== operation.id || reservation.productionId !== address.productionId ||
   reservation.status !== "reserved" || reservation.maximumMicros !== operation.maximumMicros) {
   throw new StateConflict("the provider download operation changed");
  }
  return { claim, operation };
 });
 const assertLeaseActive = () => {
  if (snapshot.claim.lease.expiresAtMs <= clock() + skew) throw new StateConflict("provider download lease expired");
 };
 try {
  assertLeaseActive();
  const downloaded = await deps.providerIo.fetch(policy.name, url, policy.types, assertLeaseActive);
  if (downloaded.bytes.byteLength === 0 || !policy.types.includes(downloaded.mediaType)) throw new StudioMediaFetchRefused("The provider returned an unsupported result.");
  await db.transaction(async (tx) => {
   await sameClaim(tx, address, snapshot.claim, clock, skew);
   const operation = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, binding.operationId));
   const reservation = await tx.get<Reservation>(reservationPath(address.accountId, binding.operationId));
   if (!operation || operation.productionId !== address.productionId || operation.parentActionId !== actionId ||
    operation.provider !== snapshot.operation.provider || operation.model !== snapshot.operation.model ||
    operation.endpointId !== snapshot.operation.endpointId || operation.operationClass !== snapshot.operation.operationClass ||
    operation.state !== snapshot.operation.state || operation.dispatchNonce !== snapshot.operation.dispatchNonce ||
    operation.dispatchConsumed !== snapshot.operation.dispatchConsumed || operation.providerJobId !== snapshot.operation.providerJobId ||
    !reservation || reservation.status !== "reserved" || reservation.actionId !== operation.id ||
    reservation.productionId !== address.productionId || reservation.maximumMicros !== operation.maximumMicros) {
    throw new StateConflict("the provider download operation changed");
   }
  });
  return downloaded;
 } catch (error) {
  if (error instanceof StateConflict) throw error;
  throw new StudioMediaFetchRefused("The provider's result cannot be fetched safely.");
 }
}

/** Settle the lasting ledger, including operations whose parent action has already finished. */
export async function settleStudioProviderWork(deps: StudioServerDeps, db: StateDatabase, address: StudioAddress, clock: () => number, skew: number): Promise<number> {
 const io = deps.providerIo;
 if (io === undefined) throw new StateConflict("provider evidence storage is unavailable");
 const vault = studioVault({ db, vaultMaster: deps.vaultMaster, clock: deps.clock });
 const resolveCredential = async (provider: string, revision: number, operationId: string): Promise<string | null> => {
  if (provider !== "fal" || !Number.isSafeInteger(revision) || revision < 1) return null;
  const valid = async () => {
   const { operation } = await validatePostActionFalOperation(db, address.accountId, address.productionId, operationId);
   return operation.provider === provider && operation.credentialRevision === revision;
  };
  try {
   if (!await valid()) return null;
   const key = await vault.retrieveForWorker({ accountId: address.accountId }, "fal", revision);
   return key !== null && await valid() ? key : null;
  } catch (error) {
   if (error instanceof StateConflict) return null;
   throw error;
  }
 };
 const outcomes = await settleStudioOpenOperations(db, address, {
  store: io.content,
  readBytes: (digest) => evidenceBytes(io.content, digest),
  resolveCredential,
  fetchImpl: deps.vendorFetch,
  clock,
  maxClockSkewMs: skew,
 });
 return outcomes.filter((outcome) => outcome.status === "settled").length;
}

/** The original repository must be recoverable from a durable operation binding, not today's setting. */
export interface StudioOxenTarget {
 readonly targetRepo: string;
 readonly targetNamespace?: string;
 /** Re-read the existing durable, operation-bound polling and settlement continuation in this transaction. */
 readonly verifyContinuation?: (tx: StateTransaction, operation: ProviderOperation) => Promise<void>;
}

const reconciliationAuthority: OperationAuthority = {
 async quote() { throw new StateConflict("reconciliation cannot quote"); },
 async dispatch() { throw new StateConflict("reconciliation cannot dispatch"); },
 async cost() { throw new StateConflict("reconciliation cannot account"); },
};

function pendingOxenParent(action: Action | null, address: StudioAddress, operation: ProviderOperation): action is Action {
 if (!action || action.id !== operation.parentActionId || action.productionId !== address.productionId ||
  action.kind !== STUDIO_GENERATE_ACTION_KIND || action.status !== "pending" || action.paid) return false;
 const payload = action.payload;
 return payload !== null && typeof payload === "object" && !Array.isArray(payload) &&
  payload["format"] === STUDIO_GENERATE_ACTION_FORMAT && payload["mode"] === "generation" &&
  payload["operationClass"] === "shot-video" && payload["logicalStepId"] === operation.logicalStepId;
}

/** Reconcile only a still-unknown Oxen operation, under the sweep's current reconciliation claim. */
export async function reconcileStudioUnknownOxen(
 deps: StudioServerDeps,
 db: StateDatabase,
 address: StudioAddress,
 expected: ProviderOperation,
 guard: (tx: StateTransaction) => Promise<void>,
 target: StudioOxenTarget | null,
 clock: () => number,
 skew: number,
): Promise<"adopted" | "held" | "not_applicable"> {
 if (expected.provider !== "oxen" || expected.endpointId !== "oxen.video" || expected.operationClass !== "shot-video") return "not_applicable";
 if (target === null || !target.targetRepo || typeof target.verifyContinuation !== "function" ||
  expected.state !== "unknown" || !expected.dispatchNonce || !expected.transportDigest || expected.providerJobId !== null) return "held";
 const verifyContinuation = target.verifyContinuation.bind(target);
 const parent = await db.get<Action>(hostedActionPath(address.accountId, expected.parentActionId));
 if (!pendingOxenParent(parent, address, expected)) return "held";
 const nonce = expected.dispatchNonce;
 const authorize = async (tx: StateTransaction): Promise<void> => {
  await guard(tx);
  const operation = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, expected.id));
  const reservation = await tx.get<Reservation>(reservationPath(address.accountId, expected.id));
  const currentParent = await tx.get<Action>(hostedActionPath(address.accountId, expected.parentActionId));
  if (!operation || operation.id !== expected.id || operation.productionId !== address.productionId || operation.parentActionId !== expected.parentActionId ||
   operation.provider !== "oxen" || operation.endpointId !== "oxen.video" || operation.operationClass !== "shot-video" ||
   operation.state !== "unknown" || operation.dispatchNonce !== nonce || operation.providerJobId !== null ||
   operation.model !== expected.model || operation.credentialRevision !== expected.credentialRevision ||
   operation.transportDigest !== expected.transportDigest || !reservation || reservation.status !== "reserved" ||
   reservation.actionId !== operation.id || reservation.productionId !== address.productionId || reservation.maximumMicros !== operation.maximumMicros) {
   throw new StateConflict("the Oxen reconciliation claim changed");
  }
  if (!pendingOxenParent(currentParent, address, operation) || currentParent.epoch !== parent.epoch || currentParent.fingerprint !== parent.fingerprint) {
   throw new StateConflict("the Oxen parent can no longer resume polling");
  }
  await verifyContinuation(tx, operation);
 };
 await db.transaction(authorize);
 const vault = studioVault({ db, vaultMaster: deps.vaultMaster, clock: deps.clock });
 const apiKey = await vault.retrieveForWorker({ accountId: address.accountId }, "oxen", expected.credentialRevision);
 if (apiKey === null) return "held";
 await db.transaction(authorize);
 const answer = await withHostedExecution(() => reconcileOxenOperation({
  operation: { operationClass: "shot-video", id: expected.id, provider: "oxen", model: expected.model, credentialRevision: expected.credentialRevision, endpointId: "oxen.video", providerJobId: null, state: "unknown" },
  apiKey,
  targetRepo: target.targetRepo,
  ...(target.targetNamespace === undefined ? {} : { targetNamespace: target.targetNamespace }),
  fetch: deps.vendorFetch,
  withRead: (read) => withHostedSpendAuthority(async (transport) => {
   if (transport.endpointId !== "oxen.video.poll" || transport.method !== "GET") throw new StateConflict("invalid Oxen reconciliation transport");
   await db.transaction(authorize);
  }, read),
  authorize: async () => { await db.transaction(authorize); },
 }));
 if (answer.kind !== "adopted") return "held";
 const operations = new OperationRepository(db, address.accountId, { maxClockSkewMs: skew, clock, authority: reconciliationAuthority });
 await operations.recordAcknowledgement({ operationId: expected.id, nonce }, answer.providerJobId,
  operationInputDigest({ providerJobId: answer.providerJobId, transportDigest: expected.transportDigest }),
  { guard: async (tx) => authorize(tx) });
 return "adopted";
}

const OXEN_POLL_RESPONSE_MAX_BYTES = 1024 * 1024;

/** Read provider evidence within its evidence-record limit, before allocating an unbounded body. */
async function boundedOxenResponse(response: Response, apiKey: string): Promise<{ bytes: Uint8Array; response: Response }> {
 const reader = response.body?.getReader();
 if (reader === undefined) throw new StateConflict("Oxen returned empty evidence");
 const bytes = new Uint8Array(OXEN_POLL_RESPONSE_MAX_BYTES);
 let used = 0;
 try {
  for (; ;) {
   const next = await reader.read();
   if (next.done) break;
   if (used + next.value.byteLength > bytes.byteLength) {
    await reader.cancel();
    throw new StateConflict("Oxen response exceeded the evidence limit");
   }
   bytes.set(next.value, used);
   used += next.value.byteLength;
  }
 } finally { reader.releaseLock(); }
 const body = bytes.subarray(0, used);
 if (used === 0 || responseContainsCredential(body, apiKey)) throw new StateConflict("Oxen returned unsafe evidence");
 return { bytes: body, response: new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers }) };
}

/** Recover a terminal parent's Oxen work without acknowledging an unfinishable submission. */
async function reconcileTerminalOxen(
 deps: StudioServerDeps,
 db: StateDatabase,
 address: StudioAddress,
 operation: ProviderOperation,
 guard: (tx: StateTransaction) => Promise<void>,
 initial: StudioOxenReconcileState,
 save: (next: StudioOxenReconcileState) => Promise<void>,
 target: StudioOxenTarget | null,
 deadlines: { readonly admissionUntilMs: number; readonly claimUntilMs: number },
 clock: () => number,
 skew: number,
): Promise<StudioReconcileResult> {
 if (operation.provider !== "oxen" || operation.endpointId !== "oxen.video" || operation.operationClass !== "shot-video" ||
  (operation.state !== "unknown" && operation.state !== "acknowledged")) return "not_applicable";
 const media = deps.media?.store;
 const io = deps.providerIo;
 if (media === undefined || io === undefined) return "held";
 let saved = initial;
 const hold = async (reason: string): Promise<"held"> => {
  if (saved.held !== reason) { saved = { ...saved, held: reason }; await save(saved); }
  return "held";
 };
 await db.transaction(guard);
 if (operation.state === "acknowledged" && saved.job !== null &&
  (saved.job.providerJobId !== operation.providerJobId || saved.job.acknowledgementDigest !== operation.acknowledgementDigest)) throw new StateConflict("Oxen recovery job changed");
 if (operation.state === "acknowledged") {
  const evidence = await readStudioPollResponse(db, media, address, operation);
  if (evidence !== null) {
   if (evidence.status === "failed" || evidence.status === "cancelled") {
    await recordStudioProviderFailure(db, address, operation, evidence, guard);
    return hold("provider_failed");
   }
   return hold(evidence.status === "succeeded" ? "result_policy_missing" : "poll_evidence_unusable");
  }
  if (saved.failure !== null) {
   const failure = saved.failure;
   if (operation.providerJobId !== failure.providerJobId) throw new StateConflict("Oxen failure job changed");
   const checked = await readStudioUnknownFailureResponse(media, address, failure.providerJobId, failure.responseDigest);
   if (checked.status !== failure.status || checked.responseBytes !== failure.responseBytes) throw new StateConflict("Oxen failure evidence changed");
   const bytes = await media.readRange(address, failure.responseDigest, { start: 0, end: failure.responseBytes - 1 });
   if (bytes === null || bytes.byteLength !== failure.responseBytes || `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== failure.responseDigest) {
    throw new StateConflict("Oxen failure response changed");
   }
   await captureProviderPollEvidence({ db, store: io.content, accountId: address.accountId, operation, providerJobId: failure.providerJobId, httpStatus: failure.httpStatus, responseBytes: bytes, guard: async (tx) => guard(tx) });
   const persisted = await readStudioPollResponse(db, media, address, operation);
   if (persisted === null || persisted.status !== failure.status || persisted.responseDigest !== failure.responseDigest) throw new StateConflict("Oxen failure evidence changed");
   await recordStudioProviderFailure(db, address, operation, persisted, guard);
   return hold("provider_failed");
  }
 } else if (saved.failure !== null) {
  return hold("provider_failed");
 }
 if (saved.held === "result_policy_missing" && studioResultPolicy({ provider: operation.provider, model: operation.model, operationClass: "shot-video" }, "oxen.video") === null) return "held";
 const vault = studioVault({ db, vaultMaster: deps.vaultMaster, clock: deps.clock });
 const apiKey = await vault.retrieveForWorker({ accountId: address.accountId }, "oxen", operation.credentialRevision);
 if (apiKey === null) return hold("credential_unavailable");
 const authorizeRead = async (): Promise<void> => {
  if (clock() + skew >= deadlines.claimUntilMs) throw new StateConflict("Oxen reconciliation deadline elapsed");
  await db.transaction(guard);
 };
 const safeFetch: VendorFetch = async (input, init) => {
  const checked = await boundedOxenResponse(await deps.vendorFetch(input, init), apiKey);
  return checked.response;
 };
 let job = operation.state === "acknowledged" ? operation.providerJobId : saved.job?.providerJobId ?? null;
 if (job === null && operation.state === "unknown") {
  const transportDigest = operation.transportDigest;
  if (!transportDigest) return hold("transport_binding_unavailable");
  if (target === null || !target.targetRepo) return hold("repository_unavailable");
  const found = await withHostedExecution(() => reconcileOxenOperation({
   operation: { operationClass: "shot-video", id: operation.id, provider: "oxen", model: operation.model, credentialRevision: operation.credentialRevision, endpointId: "oxen.video", providerJobId: null, state: "unknown" },
   apiKey, targetRepo: target.targetRepo,
   ...(target.targetNamespace === undefined ? {} : { targetNamespace: target.targetNamespace }),
   fetch: safeFetch,
   withRead: (read) => withHostedSpendAuthority(async (transport) => {
    if (transport.endpointId !== "oxen.video.poll" || transport.method !== "GET") throw new StateConflict("invalid Oxen reconciliation transport");
    await authorizeRead();
   }, read),
   authorize: authorizeRead,
  }));
  if (found.kind !== "adopted") return hold(found.reason);
  job = found.providerJobId;
  saved = { ...saved, job: { providerJobId: job, acknowledgementDigest: operationInputDigest({ providerJobId: job, transportDigest }) } };
  await save(saved);
  return "pending";
 }
 if (job === null) return hold("job_unavailable");
 let captured: { bytes: Uint8Array; status: number } | null = null;
 const client = new OxenClient({
  apiKey, fetchFn: async (input, init) => {
   const original = await deps.vendorFetch(input, init);
   const checked = await boundedOxenResponse(original, apiKey);
   captured = { bytes: checked.bytes, status: original.status };
   return checked.response;
  }
 });
 const expectedUrl = `https://hub.oxen.ai/api/ai/queue/${job}`;
 const result = await withHostedExecution(() => withHostedSpendAuthority(async (transport) => {
  if (transport.endpointId !== "oxen.video.poll" || transport.method !== "GET" || transport.url !== expectedUrl) throw new StateConflict("invalid Oxen poll transport");
  await authorizeRead();
 }, () => client.getGeneration(job)));
 if (result.generationId !== job) throw new StateConflict("Oxen returned a different job");
 if (result.status === "queued" || result.status === "processing") return "pending";
 if (result.status === "succeeded") return hold("result_policy_missing");
 const receipt = captured as { bytes: Uint8Array; status: number } | null;
 if (receipt === null) throw new StateConflict("Oxen poll evidence was not captured");
 if (operation.state === "acknowledged") {
  await captureProviderPollEvidence({ db, store: io.content, accountId: address.accountId, operation, providerJobId: job, httpStatus: receipt.status, responseBytes: receipt.bytes, guard: async (tx) => guard(tx) });
  const evidence = await readStudioPollResponse(db, media, address, operation);
  if (evidence === null || evidence.status !== result.status) throw new StateConflict("Oxen failure evidence changed");
  await recordStudioProviderFailure(db, address, operation, evidence, guard);
 } else {
  const artifact = await media.artifactStore({ ...address, unitId: operation.logicalStepId, operation: "provider-poll" }, guard).put(receipt.bytes, "application/octet-stream");
  const verified = await readStudioUnknownFailureResponse(media, address, job, artifact.digest);
  if (verified.status !== result.status || verified.responseBytes !== receipt.bytes.byteLength) throw new StateConflict("Oxen failure evidence changed");
  saved = { ...saved, failure: { providerJobId: job, responseDigest: artifact.digest, responseBytes: verified.responseBytes, httpStatus: receipt.status, status: result.status, recordedAtMs: clock() } };
  await save(saved);
 }
 return hold("provider_failed");
}

/** Compose provider media execution for one claimed action and one account. */
export function studioMediaRuntimeOf(
 deps: StudioServerDeps,
 studio: StudioRuntime,
 address: StudioAddress,
 actionId: string,
 owner: string,
 claim?: StudioGenerationClaim,
 spool?: StudioSpoolReservation,
): StudioMediaRuntime & Pick<StudioGenerationRuntime, "readPollEvidence"> & { readonly modelPort: StudioModelPort; readonly clock: () => number } {
 const io = deps.providerIo;
 const media = deps.media;
 if (io === undefined || media === undefined) throw new StateConflict("provider media services are unavailable");
 const db = studio.db;
 const clock = studio.clock ?? (() => deps.clock.now());
 const skew = studio.maxClockSkewMs;
 const release = studio.release ?? STUDIO_GATE_RELEASE();
 const credentials = studioCredentialsForAction(deps, db, address, actionId, owner, { clock, maxClockSkewMs: skew });
 const pricing = deps.pricing ?? { trustedTariffKeys: {}, quoteMaxAgeMs: null };
 const tariffs = new TariffRepository(db, address.accountId, pricing.trustedTariffKeys, clock);
 const quotes = createStudioQuoteSource({ db, accountId: address.accountId, store: io.content, tariffs, credentials, atlas: { fetch: deps.vendorFetch }, clock });

 const still = createStudioStillTransport({ fal: { credentialMode: "hosted", fetch: deps.vendorFetch }, atlas: { credentialMode: "hosted", fetch: deps.vendorFetch } });
 function videoFor(route: StudioMediaRoute, reuseLegacyBinding = false): StudioMediaTransport {
  return createStudioVideoTransport({
   kie: {}, atlas: { fetch: deps.vendorFetch }, sand: { fetch: deps.vendorFetch },
   async publishStartFrame(startFrame) {
    if (claim === undefined) throw new StateConflict("a video start frame needs its own claimed action");
    const policy = studioProviderInputPolicy(deps, db, address, actionId, owner, route, clock, skew);
    if (policy === null) throw new StudioAdmissionHeld("route_unavailable", "Input signing is unavailable for this provider route. Nothing was sent or reserved.");
    return publishStudioStartFrame(db, address, claim, startFrame, policy.sign, {
     maxClockSkewMs: skew, minValidityMs: policy.minValidityMs, maxValidityMs: policy.maxValidityMs,
     allowedHosts: policy.allowedHosts, routeDigest: studioDigest(route), reuseLegacyBinding, clock, readState: () => loadStudioGenerationContext(db, address, release),
    });
   },
  });
 }
 const video: StudioMediaTransport = {
  async prepare(request, context) {
   const route = studioRouteFor(request.provider, request.operationClass);
   if (route === null) throw new StudioAdmissionHeld("route_unavailable", "The provider route is unavailable.");
   return videoFor({ endpointId: route.endpointId, provider: request.provider, model: request.model, operationClass: request.operationClass }, context?.admittedTransportDigest !== undefined).prepare(request, context);
  },
  async send(prepared, context) {
   if (context === undefined) throw new StateConflict("a provider send requires its claimed operation");
   const operation = context.operation;
   return videoFor({ endpointId: operation.endpointId, provider: operation.provider, model: operation.model, operationClass: operation.operationClass }).send(prepared, context);
  },
  async poll(context) {
   const operation = context.operation;
   const part = videoFor({ endpointId: operation.endpointId, provider: operation.provider, model: operation.model, operationClass: operation.operationClass });
   if (part.poll === undefined) throw new StateConflict("the provider video route has no poll");
   return part.poll(context);
  },
 };
 const routed = createStudioTransport({
  still, video,
  falQueue: createStudioFalQueueTransport({ fetch: deps.vendorFetch }),
  atlas: createStudioAtlasTransport({ fetch: deps.vendorFetch }),
  kie: createStudioKieTransport({ fetch: deps.vendorFetch }),
  elevenLabs: createStudioElevenLabsTransport({ fetch: deps.vendorFetch, spool: spool ?? null }),
 });
 const transport: StudioMediaTransport = {
  async prepare(request, context) {
   const route = studioRouteFor(request.provider, request.operationClass);
   if (route === null) throw new StudioAdmissionHeld("route_unavailable", "The provider route is unavailable.");
   const directAudio = DIRECT_AUDIO_ENDPOINTS[route.endpointId] === true;
   if (directAudio && context !== undefined && (spool === undefined || spool.released)) throw new StateConflict("Direct audio spool was not reserved");
   const hold = studioRouteHold({ provider: request.provider, model: request.model, operationClass: request.operationClass }, route.endpointId, localAtlasProofPolicy(deps));
   if (hold !== null) throw Object.assign(new StudioAdmissionHeld("route_unavailable", hold.sentence), { routeHoldKind: hold.kind });
   return routed.prepare(request, context);
  },
  assertCanDispatch(operation) {
   if (operation.provider !== "sand") return;
   const hold = studioRouteHold({ provider: operation.provider, model: operation.model, operationClass: operation.operationClass ?? "shot-video" }, operation.endpointId ?? "sand.video");
   if (hold !== null) throw new StudioAdmissionHeld("route_unavailable", hold.sentence);
  },
  async send(prepared, context) {
   if (context === undefined) throw new StateConflict("a provider send requires its claimed operation");
   const operation = context.operation;
   if (operation.provider === "sand" && studioRouteHold(operation, operation.endpointId) !== null) throw new StateConflict("the Sand pilot is held");
   return routed.send(prepared, context);
  },
  async poll(context) {
   if (routed.poll === undefined) throw new StateConflict("the provider route has no poll");
   return routed.poll(context);
  },
 };
 return {
  release, transport, quotes, artifacts: io.content, credentials, pricing, maxClockSkewMs: skew, workerId: owner, leaseMs: WORK_LEASE_MS, clock,
  readPollEvidence: (digest) => evidenceBytes(io.content, digest),
  providerInput: (route) => studioProviderInputPolicy(deps, db, address, actionId, owner, route, clock, skew),
  async measuredDuration(target, input) {
   if (target.accountId !== address.accountId || target.productionId !== address.productionId) return null;
   const stored = await media.store.stat(target, input.digest);
   return stored !== null && stored.digest === input.digest && stored.mediaType === input.mediaType ? stored.durationSeconds : null;
  },
  downloadMedia: (endpointId, url, binding) => studioDownloadMedia(deps, db, address, actionId, owner, endpointId, url, binding, clock, skew),
  resultStore: (target, guard) => media.store.artifactStore(target, guard, { files: "publish" }),
  modelPort: studioModelPortOf(deps.vendorFetch),
 };
}

export interface StudioWorkRuntimeOptions {
 /** One bounded page of persisted account document IDs. */
 readonly accountsPage?: (after: string | null, limit: number) => Promise<readonly string[]>;
 /** This port resolves only after every owed free check completed; it must reject incomplete refreshes. */
 readonly refreshChecks?: StudioRefreshChecksPort;
 /** Whether this process is still the one the deploy generation names. The release refresh is available only with it: every write the refresh makes passes through it. */
 readonly refreshFence?: StudioRefreshFence;
 /** The real renderer for transform actions, when provided by the production lane. */
 readonly renderer?: StudioStillRenderer;
 /** Resolves the repository originally bound to this operation, not the account's current preference. */
 readonly oxenTarget?: (address: StudioAddress, operation: ProviderOperation) => Promise<StudioOxenTarget | null>;
 /** Test injection for the process-local direct-audio spool budget. */
 readonly directAudioSpool?: StudioSpoolLedger;
 readonly log?: (line: string) => void;
}

const STUDIO_STEP_OVERHEAD_BYTES = 2 * 1024 * 1024;
/** The most renders the sweep starts again for one production in one pass. */
const EDITORIAL_RELAUNCH_LIMIT = 4;

/** A capped server cannot admit an unbounded transform output. */
export function acceptStudioRenderer(renderer: StudioStillRenderer | undefined, log: (line: string) => void): StudioStillRenderer | undefined {
 if (renderer === undefined) return undefined;
 const bound = renderer.maxOutputBytes;
 if (typeof bound !== "number" || !Number.isSafeInteger(bound) || bound < 1 || bound > STUDIO_ARTIFACT_CACHE_MAX_BYTES - STUDIO_STEP_OVERHEAD_BYTES) {
  log("studio renderer unavailable: a valid output byte bound is required");
  return undefined;
 }
 return renderer;
}

function stepOutputCapacity(operationClass: string | null): number {
 let largest = 0;
 const policies: Readonly<Record<string, { readonly maxBytes: number }>> = fetchPolicies.policies;
 for (const route of fetchPolicies.routes) {
  if (route.operationClass !== operationClass) continue;
  largest = Math.max(largest, policies[route.policy]?.maxBytes ?? 0);
 }
 return largest + STUDIO_STEP_OVERHEAD_BYTES;
}

async function reserveStudioCapacity(deps: StudioServerDeps, bytes: number, untilMs: number): Promise<ArtifactCapacity | null> {
 const store = deps.media?.store;
 if (store?.reserveCapacity === undefined) return null;
 try { return await store.reserveCapacity(bytes, untilMs); }
 catch (error) {
  if (error instanceof ArtifactCacheCapacityError) return null;
  throw error;
 }
}

/** A generation's publisher and credentials are built around that generation's own claim. */
export function studioGenerationRuntime(
 deps: StudioServerDeps,
 studio: StudioRuntime,
 address: StudioAddress,
 claim: StudioGenerationClaim,
 renderer?: StudioStillRenderer,
 spool?: StudioSpoolReservation,
): StudioMediaRuntime & StudioGenerationRuntime & { readonly modelPort: StudioModelPort } {
 return { ...studioMediaRuntimeOf(deps, studio, address, claim.lease.actionId, claim.lease.owner, claim, spool), ...(renderer === undefined ? {} : { renderer }) };
}

/** Build the server's bounded work executor over its existing runtime database. */
export function studioWorkRuntime(deps: StudioServerDeps, studio: StudioRuntime, options: StudioWorkRuntimeOptions = {}): StudioWorkRuntime {
 const db = studio.db;
 const clock = studio.clock ?? (() => deps.clock.now());
 const sweepId = workerId();
 const accountsPage = options.accountsPage ?? deps.studioAccountsPage;
 const releaseKey = studioDigest(studio.release ?? STUDIO_GATE_RELEASE());
 const renderer = acceptStudioRenderer(options.renderer, options.log ?? console.log);
 const spoolLedger = options.directAudioSpool ?? studioDirectAudioSpool();
 return {
  db, clock, maxClockSkewMs: studio.maxClockSkewMs, workerId: sweepId, leaseMs: WORK_LEASE_MS, releaseKey,
  async stepMedia(address, actionId, untilMs, expectedEpoch) {
   const release = await providerPermitUntil(untilMs, clock);
   if (release === null) return "nothing";
   let capacity: ArtifactCapacity | null = null;
   let spool: StudioSpoolReservation | null = null;
   try {
    if (clock() >= untilMs) return "nothing";
    const workFence = await assertStudioWorkActive(db, address, expectedEpoch);
    const action = await db.get<Action>(hostedActionPath(address.accountId, actionId));
    if (action === null || !await studioActionAdmitted(db, address, action, workFence.epoch)) return "nothing";
    const admittedDb = fenceActionAdmission(db, address, actionId, workFence.epoch);
    const payload = action?.payload as { readonly operationClass?: unknown } | undefined;
    capacity = await reserveStudioCapacity(deps, stepOutputCapacity(typeof payload?.operationClass === "string" ? payload.operationClass : null), untilMs);
    if (capacity === null || clock() >= untilMs) return "nothing";
    if (typeof payload?.operationClass === "string" && DIRECT_AUDIO_CLASSES.has(payload.operationClass)) {
     spool = await spoolLedger.reserve(spoolLedger.maxBytes, untilMs);
     if (spool === null || clock() >= untilMs) return "nothing";
    }
    const reserved = capacity;
    const instance: StudioMediaRuntime = {
     ...studioMediaRuntimeOf(deps, { ...studio, db: admittedDb }, address, actionId, workerId(), undefined, spool ?? undefined), claimDeadlineMs: untilMs, expectedWorkEpoch: workFence.epoch,
     withClaimScope: (lease, fn) => withArtifactScope({ untilMs: lease.expiresAtMs - studio.maxClockSkewMs, capacity: reserved }, fn),
    };
    return (await advanceStudioMediaJob(admittedDb, address, actionId, instance)).kind;
   } finally {
    try { if (spool !== null) await spool.release(); }
    finally { try { capacity?.release(); } finally { release(); } }
   }
  },
  async stepGeneration(address, actionId, untilMs, expectedEpoch) {
   const release = await providerPermitUntil(untilMs, clock);
   if (release === null) return "nothing";
   let capacity: ArtifactCapacity | null = null;
   let spool: StudioSpoolReservation | null = null;
   try {
    if (clock() >= untilMs) return "nothing";
    const workFence = await assertStudioWorkActive(db, address, expectedEpoch);
    const production = await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
    const action = await db.get<Action>(hostedActionPath(address.accountId, actionId));
    if (production === null || action === null || action.productionId !== address.productionId || action.kind !== "studio.generate") throw new StateConflict("studio generation work not found");
    if (!await studioActionAdmitted(db, address, action, workFence.epoch)) return "nothing";
    const admittedDb = fenceActionAdmission(db, address, actionId, workFence.epoch);
    const payload = action.payload as { readonly mode?: unknown; readonly operationClass?: unknown };
    const bytes = payload?.mode === "transform"
     ? (renderer?.maxOutputBytes ?? 0) + STUDIO_STEP_OVERHEAD_BYTES
     : stepOutputCapacity(typeof payload?.operationClass === "string" ? payload.operationClass : null);
    capacity = await reserveStudioCapacity(deps, bytes, untilMs);
    if (capacity === null || clock() >= untilMs) return "nothing";
    if (typeof payload?.operationClass === "string" && DIRECT_AUDIO_CLASSES.has(payload.operationClass)) {
     spool = await spoolLedger.reserve(spoolLedger.maxBytes, untilMs);
     if (spool === null || clock() >= untilMs) return "nothing";
    }
    const owner = workerId();
    const repository = new ProductionRepository(admittedDb, address.accountId, { clock, maxClockSkewMs: studio.maxClockSkewMs });
    const lease = await claimGenerationBefore(admittedDb, address, actionId, production.revision, owner, untilMs, clock, studio.maxClockSkewMs, workFence.epoch);
    if (lease === null) return "nothing";
    const claim = { lease, expectedRevision: production.revision };
    return await withArtifactScope({ untilMs: lease.expiresAtMs - studio.maxClockSkewMs, capacity }, async () => {
     try {
      const result = await executeStudioGeneration(admittedDb, address, claim, studioGenerationRuntime(deps, { ...studio, db: admittedDb }, address, claim, renderer, spool ?? undefined));
      return result.outcome.outcome === "waiting_provider" ? "polled" : result.outcome.outcome === "held" ? "held" : "finished";
     } catch (error) {
      try { await repository.release(address.productionId, production.revision, lease); } catch { /* A completed or replaced claim cannot be released. */ }
      throw error;
     }
    });
   } finally {
    try { if (spool !== null) await spool.release(); }
    finally { try { capacity?.release(); } finally { release(); } }
   }
  },
  afterWork: (address, actionId, expectedEpoch, scope) => afterStudioAct(studio, address, { kind: "action_finished", actionId }, expectedEpoch, scope),
  deliverJournalAct: (address, token, expectedEpoch) => deliverStudioJournalAct(studio, address, token, expectedEpoch),
  async deliverReviewNotices(address, expectedEpoch, untilMs) {
   // A process with no mail credentials has no sender and leaves every notice owed for one that has them.
   const send = reviewNoticeSenderOf(studio);
   if (send === null) return;
   return deliverReviewNotices(studio, address, send, { epoch: expectedEpoch, untilMs });
  },
  resumeDelivery: (address, holdId) => resumeStudioDeliveryWork(studio, address, holdId),
  async resumeGates(address, gates, expectedEpoch, untilMs) {
   await resumeStudioInstrumentGates(db, address, gates, {
    isProven: studio.isProven, catalog: studio.catalog, measure: studio.measure, editJudge: studio.editJudge, clock, untilMs,
    release: studio.release ?? STUDIO_GATE_RELEASE(), leaseMs: studio.leaseMs, maxClockSkewMs: studio.maxClockSkewMs, expectedEpoch, ...studioLoopOptionsOf(studio, address),
   });
  },
  dispatchAgentWork: (address, expectedEpoch) => requestAgentWorkDispatch(studio, address, expectedEpoch),
  retireAgentReads: (address, expectedEpoch, after) => {
   const tasks = loadStudioAgentTasks();
   return retireObsoleteStudioRevisionReads(studio, address, (stageId) => tasks[stageId], { expectedEpoch, ...(after === undefined ? {} : { after }) });
  },
  ...(renderer === undefined ? {} : {
   resumeRendererWait: (address: StudioAddress, entry: StudioRendererWaitEntry, expectedEpoch?: string | null) =>
    resumeStudioRendererWait(db, address, entry, { release: studio.release ?? STUDIO_GATE_RELEASE(), clock, ...(expectedEpoch === undefined ? {} : { expectedEpoch }) }),
  }),
  resumeStudyRequest: (address: StudioAddress, request: StudioStudyRequest, expectedEpoch: string | null, untilMs: number) =>
   resumeStudioStudyRequest(studio, address, request, expectedEpoch, untilMs),
  resumeAnimatic: (address: StudioAddress, expectedEpoch: string | null) => resumeStudioAnimatic(studio, address, expectedEpoch),
  resumeTranscriptions: (address, expectedEpoch, untilMs) => resumeStudioTranscriptions(studio, address, expectedEpoch, untilMs),
  ...(studio.editorial === undefined || studio.media === undefined ? {} : {
   resumeEditorialRenders: (address: StudioAddress, expectedEpoch: string | null, untilMs: number) =>
    relaunchStaleEditorialRenders({ db, clock, media: studio.media!, editorial: studio.editorial! }, address, { expectedEpoch, untilMs, limit: EDITORIAL_RELAUNCH_LIMIT }),
  }),
  async reconcileUnknown(address, operation, guard, saved, save, deadlines) {
   const release = await providerPermitUntil(deadlines.admissionUntilMs, clock);
   if (release === null) return "pending";
   let capacity: ArtifactCapacity | null = null;
   try {
    if (clock() >= deadlines.admissionUntilMs) return "pending";
    capacity = await reserveStudioCapacity(deps, stepOutputCapacity(operation.operationClass ?? null), deadlines.admissionUntilMs);
    if (capacity === null || clock() >= deadlines.admissionUntilMs) return "pending";
    return await withArtifactScope({ untilMs: deadlines.claimUntilMs - studio.maxClockSkewMs, capacity }, async () => {
     await db.transaction(guard);
     const [parent, production] = await Promise.all([
      db.get<Action>(hostedActionPath(address.accountId, operation.parentActionId)),
      db.get<Production>(hostedProductionPath(address.accountId, address.productionId)),
     ]);
     if (parent === null || production === null || parent.productionId !== address.productionId) throw new StateConflict("Oxen parent is unavailable");
     const terminal = parent.status === "succeeded" || parent.status === "failed" || production.status === "completed" || production.status === "cancelled";
     const target = options.oxenTarget === undefined || operation.state !== "unknown" || saved.job !== null
      ? null : await options.oxenTarget(address, operation);
     if (terminal) {
      if (saved.ready !== null) return "held";
      return reconcileTerminalOxen(deps, db, address, operation, guard, saved, save, target, deadlines, clock, studio.maxClockSkewMs);
     }
     if (saved.job !== null || saved.ready !== null || saved.failure !== null) return "held";
     return reconcileStudioUnknownOxen(deps, db, address, operation, async (tx) => {
      if (clock() + studio.maxClockSkewMs >= deadlines.claimUntilMs) throw new StateConflict("studio reconciliation deadline elapsed");
      await guard(tx);
     }, target, clock, studio.maxClockSkewMs);
    });
   } finally { capacity?.release(); release(); }
  },
  async settle(address, expectedEpoch) {
   const scoped = await fenceStudioWorkDatabase(db, address, expectedEpoch);
   const guardedDeps: StudioServerDeps = {
    ...deps,
    vendorFetch: async (input, init) => {
     await assertStudioWorkActive(db, address, scoped.epoch);
     return deps.vendorFetch(input, init);
    },
   };
   return settleStudioProviderWork(guardedDeps, scoped.db, address, clock, studio.maxClockSkewMs);
  },
  ...(deps.media === undefined ? {} : {
   reclaimStaging: (untilMs: number) => reclaimStudioReviewStaging(
    { db, clock, media: deps.media!, maxClockSkewMs: studio.maxClockSkewMs, log: options.log ?? console.log }, { untilMs },
   ),
  }),
  ...(accountsPage === undefined ? {} : { accountsPage }),
  ...(accountsPage !== undefined && options.refreshChecks !== undefined && options.refreshFence !== undefined ? { refreshChecks: options.refreshChecks, refreshFence: options.refreshFence, refreshIncarnation: studioReleaseIncarnationOf(studio, releaseKey) } : {}),
  async productions(accountId) {
   const index = await db.get<unknown>(studioIndexPath(accountId));
   return index === null ? [] : parseStudioIndex(index).map((entry) => entry.productionId).sort();
  },
  log: options.log ?? console.log,
 };
}

/**
 * The one place the app's sweep options are composed. `createStudioRequestListener` mounts the sweep with them, and nothing else
 * under apps/studio/server passes options to `studioWorkRuntime` or `studioWorkMountOf`. A lane reaches the sweep only through the
 * mounted route.
 */
export function studioDeployedWorkOptions(_deps: StudioServerDeps, studio: StudioRuntime): StudioWorkRuntimeOptions {
 return { refreshChecks: studioRefreshChecksOf(studio), refreshFence: studioRolloutFenceOf(studio) };
}

/** The options a sweep mount is built from: the sweep runtime's, and the keys the route verifies the scheduler's token with. */
export type StudioWorkMountOptions = StudioWorkRuntimeOptions & { readonly keys?: SweeperKeys };

/** An unconfigured scheduler identity has no work runtime and no work route. */
export function studioWorkRuntimeOrNull(deps: StudioServerDeps, studio: StudioRuntime, options: StudioWorkRuntimeOptions = {}): StudioWorkRuntime | null {
 return deps.sweeperEmail === undefined ? null : studioWorkRuntime(deps, studio, options);
}

const SIGN_IN_SWEEP_BUDGET_MS = 10_000;

async function drainSignInWithinBudget(deps: StudioServerDeps, budgetMs: number): Promise<void> {
 const controller = new AbortController();
 let timer: ReturnType<typeof setTimeout> | undefined;
 const timeout = new Promise<void>((resolve) => {
  timer = setTimeout(() => { controller.abort(); resolve(); }, budgetMs);
 });
 try {
  await Promise.race([drainSignInOutbox(deps, { signal: controller.signal }).then(() => {}), timeout]);
 } catch (error) {
  console.log(JSON.stringify({ event: "sign_in_sweep_failed", reason: error instanceof Error ? error.name : "unknown" }));
 } finally {
  if (timer !== undefined) clearTimeout(timer);
 }
}

/** The scheduler's route over a sweep runtime that already exists, so the listener builds the runtime once and keeps it. */
export function studioWorkMountOver(deps: StudioServerDeps, runtime: StudioWorkRuntime, keys?: SweeperKeys, signInBudgetMs = SIGN_IN_SWEEP_BUDGET_MS): StudioWorkMount | null {
 if (deps.sweeperEmail === undefined) return null;
 return {
  email: deps.sweeperEmail,
  audience: `${deps.config.publicOrigin}${STUDIO_WORK_SWEEP_PATH}`,
  keys: keys ?? googleSweeperKeys({ fetch: deps.vendorFetch, clock: runtime.clock }),
  clock: runtime.clock,
  sweep: async () => {
   const [result] = await Promise.all([
    sweepStudioWork(runtime, { budgetMs: STUDIO_WORK_SWEEP_BUDGET_MS }),
    deps.databaseUid === undefined ? Promise.resolve() : drainSignInWithinBudget(deps, signInBudgetMs),
   ]);
   return result;
  },
 };
}

/** An unconfigured scheduler identity has no work route. */
export function studioWorkMountOf(deps: StudioServerDeps, studio: StudioRuntime, options: StudioWorkMountOptions = {}): StudioWorkMount | null {
 const runtime = studioWorkRuntimeOrNull(deps, studio, options);
 return runtime === null ? null : studioWorkMountOver(deps, runtime, options.keys);
}
