import { Firestore } from "@google-cloud/firestore";
import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { CredentialVault, FirestoreCredentialRepository, type CredentialMasterProvider, type CredentialProvider, type CredentialRepository } from "./hosted-vault/credential-vault.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, type Action, type Lease, type Production, type StateDatabase, type StateTransaction } from "../../pipeline/src/hosted/production-state.ts";
import { hostedOperationPath, type ProviderOperation } from "../../pipeline/src/hosted/operation-state.ts";
import { reservationPath, type Reservation } from "../../pipeline/src/hosted/budget-state.ts";
import { prepareHostedControllerSnapshot, verifyPreparedHostedControllerInTransaction } from "../../pipeline/src/hosted/controller-paged.ts";
import { deriveHostedWorkUnit } from "../../pipeline/src/hosted/controller.ts";
import { hostedCredentialDocumentId } from "../../pipeline/src/hosted/credential-identity.ts";
import { FalPricingRepository, type FalPriceEvidence } from "../../pipeline/src/hosted/fal-pricing.ts";

/** Source snapshot: CLD services/backlot-mcp/src/credential-vault.ts.
 * The studio's copy adds Oxen and diverges from the earlier engine, which A4 retires. */
export const CLD_CREDENTIAL_VAULT_SHA256 = "6d8d6b5c28e066856e4ecb615bc95771b3ce6f1947aa5a7369a06e0d8415bf8a";
const providers: Readonly<Record<string, CredentialProvider>> = { "kie.video": "kie", "kie.music": "kie", "elevenlabs.tts": "elevenLabs", "elevenlabs.sfx": "elevenLabs", "fal.flux": "fal", "fal.video": "fal", "fal.queue": "fal", "fal.vision": "fal", "twelvelabs": "twelveLabs", "gemini": "gemini", "gemini.generate-content": "gemini", "openai.vision": "openai", "openai.chat": "openai", "openai.responses": "openai", "atlas.video": "atlasCloud", "atlas.image": "atlasCloud", "atlas.audio": "atlasCloud", "atlas.3d": "atlasCloud", "atlascloud": "atlasCloud", "oxen.video": "oxen", "oxen.video.poll": "oxen", "oxen": "oxen", "sand.video": "sand", "sand.video.poll": "sand", "sand": "sand", "pexels": "pexels", kie: "kie", fal: "fal", atlasCloud: "atlasCloud", elevenLabs: "elevenLabs", openai: "openai" };

export interface HostedMasterSecretOptions {
 projectId: string;
 masterSecretName: string;
 secretManager?: SecretManagerServiceClient;
 master?: CredentialMasterProvider;
}

export interface HostedCredentialReaderOptions extends HostedMasterSecretOptions {
 /** The account and lease are supplied by the authenticated worker dispatch. */
 accountId: string;
 productionId: string;
 expectedRevision: number;
 lease: Lease;
 state: StateDatabase;
 firestore: Firestore;
 maxClockSkewMs: number;
 clock?: () => number;
 /** Server-owned seams for local tests, never selected by the caller. */
 repository?: CredentialRepository;
}
function credentialMaster(options: HostedMasterSecretOptions): CredentialMasterProvider {
 const client = options.secretManager ?? new SecretManagerServiceClient();
 return options.master ?? {
  async getMaster(version) {
   if (version !== undefined && !/^[1-9][0-9]*$/.test(version)) return null;
   const [result] = await client.accessSecretVersion({ name: `projects/${options.projectId}/secrets/${options.masterSecretName}/versions/${version ?? "latest"}` });
   const resolved = result.name?.match(/\/versions\/([1-9][0-9]*)$/)?.[1];
   if (!resolved || (version && version !== resolved) || !result.payload?.data) return null;
   const encoded = (typeof result.payload.data === "string" ? result.payload.data : Buffer.from(result.payload.data).toString("utf8")).trim();
   if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return null;
   const material = Buffer.from(encoded, "base64");
   return material.length >= 32 && material.toString("base64") === encoded ? { material, version: resolved } : null;
  },
 };
}

/** Resolve only the credential revision reserved by this operation. The vault
 * checks the exact record both before and after decryption; the worker checks
 * the action fence and operation again after that check. Dispatch is separately
 * reauthorized by OperationRepository at the actual paid-call boundary. */
export function createHostedCredentialReader(options: HostedCredentialReaderOptions) {
 const { accountId, productionId, expectedRevision, lease, state } = options;
 if (!accountId || productionId !== lease.productionId || !options.projectId || !options.masterSecretName || !Number.isSafeInteger(options.maxClockSkewMs) || options.maxClockSkewMs < 0) throw new Error("Invalid worker credential configuration");
 const clock = options.clock ?? Date.now;
 const master = credentialMaster(options);
 const valid = async (operationId: string, provider: string, revision: number): Promise<boolean> => state.transaction(async tx => {
  const production = await tx.get<Production>(hostedProductionPath(accountId, productionId));
  const action = await tx.get<Action>(hostedActionPath(accountId, lease.actionId));
  const operation = await tx.get<ProviderOperation>(hostedOperationPath(accountId, operationId));
  const reservation = await tx.get<Reservation>(reservationPath(accountId, operationId));
  if (!operation || !reservation || reservation.actionId !== operationId || reservation.productionId !== productionId ||
   reservation.status !== "reserved" || reservation.maximumMicros !== operation.maximumMicros ||
   reservation.actualMicros !== null || reservation.settlementEvidence !== null) return false;
  return !!production && production.id === productionId && production.revision === expectedRevision &&
   !!action && (action.kind === "model_review" ? production.status === "awaiting_review" : production.status === "active") &&
   action.productionId === productionId && action.status === "running" && action.owner === lease.owner &&
   action.claimId === lease.claimId && action.epoch === lease.epoch && action.expiresAtMs !== null &&
   action.expiresAtMs > clock() + options.maxClockSkewMs &&
   operation.id === operationId && operation.productionId === productionId && operation.parentActionId === action.id &&
   operation.provider === provider && operation.credentialRevision === revision &&
   (operation.state === "reserved" || operation.state === "acknowledged" || operation.state === "result_ready" ||
    (operation.state === "dispatching" && operation.dispatchConsumed === false));
 });
 return async (provider: string, revision: number, operationId: string): Promise<string | null> => {
  const vaultProvider = providers[provider];
  if (!vaultProvider || !Number.isSafeInteger(revision) || revision < 1 || !operationId || !await valid(operationId, provider, revision)) return null;
  const vault = new CredentialVault(options.repository ?? new FirestoreCredentialRepository(options.firestore), master, async () => {
   if (!await valid(operationId, provider, revision)) throw new Error("Worker credential authorization expired");
   return accountId;
  });
  const value = await vault.retrieveForWorker(null, vaultProvider, revision);
  return value && await valid(operationId, provider, revision) ? value : null;
 };
}

/** Refresh pricing without exposing an account key or permitting a generation.
 * Every network read and evidence publication is fenced to the current action. */
export async function refreshHostedFalPricing(options: HostedCredentialReaderOptions & { endpointId: string; credentialRevision: number; maxPriceAgeMs: number; fetcher?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>; assertLeaseActive?: () => void; currentLease?: () => Lease }): Promise<FalPriceEvidence> {
 const { accountId, productionId, lease, expectedRevision, state, endpointId, credentialRevision } = options;
 if (productionId !== lease.productionId || !Number.isSafeInteger(credentialRevision) || credentialRevision < 1 || !/^fal-ai\/[A-Za-z0-9_./-]+$/.test(endpointId)) throw new Error("Invalid pricing request");
 const prepared = await prepareHostedControllerSnapshot(state, accountId, productionId, lease.actionId);
 const authorize = async (tx: StateTransaction): Promise<void> => {
  const currentLease = options.currentLease?.() ?? lease;
  if (currentLease.actionId !== lease.actionId || currentLease.productionId !== lease.productionId || currentLease.owner !== lease.owner || currentLease.claimId !== lease.claimId || currentLease.epoch !== lease.epoch) throw new Error("Pricing lease changed");
  const snapshot = await verifyPreparedHostedControllerInTransaction(tx, { accountId, productionId, lease: currentLease, expectedRevision, maxClockSkewMs: options.maxClockSkewMs, ...(options.clock ? { clock: options.clock } : {}) }, prepared);
  const decision = deriveHostedWorkUnit(snapshot);
  if (decision.kind !== "action" || decision.action.id !== lease.actionId || decision.payload.unit.type !== "board-study") throw new Error("Pricing action is not authorized");
  const stored = await tx.get<{ revision: number; settings: { allowedProviders: string[]; allowedModels: { provider: string; model: string }[]; selections: { image?: { mode: string; enabled?: boolean; allowEstimatedQuotes?: boolean } } } }>(`hostedAccounts/${hostedAccountKey(accountId)}/settings/providers`);
  const config = stored?.settings;
  const credential = await tx.get<{ schema: number; state: string; revision: number }>(`providerCredentials/${hostedCredentialDocumentId(accountId, "fal")}`);
  if (!stored || !Number.isSafeInteger(stored.revision) || stored.revision < 1 || !config || !Array.isArray(config.allowedProviders) || !config.allowedProviders.includes("fal") || !Array.isArray(config.allowedModels) || !config.allowedModels.some(item => item.provider === "fal" && item.model === endpointId) || config.selections?.image?.mode !== "cost" || config.selections.image.enabled !== true || config.selections.image.allowEstimatedQuotes !== true || !credential || credential.schema !== 1 || credential.state !== "active" || credential.revision !== credentialRevision) throw new Error("Pricing is not authorized by current account policy");
  options.assertLeaseActive?.();
 };
 await state.transaction(authorize);
 const vault = new CredentialVault(options.repository ?? new FirestoreCredentialRepository(options.firestore), credentialMaster(options), async () => { await state.transaction(authorize); return accountId; });
 const credential = await vault.retrieveForWorker(null, "fal", credentialRevision);
 if (!credential) throw new Error("Pricing credential unavailable or changed");
 await state.transaction(authorize);
 const pricing = new FalPricingRepository(state, accountId, options.maxPriceAgeMs, options.clock ?? Date.now, options.fetcher ?? fetch);
 return pricing.refresh(endpointId, credentialRevision, credential, authorize);
}

/** Scoped pre-reservation access for the fixed, free Responses count endpoint.
 * The returned authorization checks are repeated around credential decryption
 * and the network call; no operation or spend grant is fabricated. */
export async function createHostedReviewPreflightReader(options: HostedCredentialReaderOptions & { model: string; credentialRevision: number; settingsRevision: number; assertLeaseActive?: () => void; currentLease?: () => Lease }): Promise<{ authorize(): Promise<void>; resolveCredential(): Promise<string | null> }> {
 const { accountId, productionId, lease, expectedRevision, state, model, credentialRevision, settingsRevision } = options;
 if (productionId !== lease.productionId || !/^[A-Za-z0-9._-]{1,150}$/.test(model) || !Number.isSafeInteger(credentialRevision) || credentialRevision < 1 || !Number.isSafeInteger(settingsRevision) || settingsRevision < 1) throw new Error("Invalid review preflight");
 const prepared = await prepareHostedControllerSnapshot(state, accountId, productionId, lease.actionId);
 const authorize = async () => state.transaction(async (tx: StateTransaction) => {
  const currentLease = options.currentLease?.() ?? lease;
  if (currentLease.actionId !== lease.actionId || currentLease.productionId !== lease.productionId || currentLease.owner !== lease.owner || currentLease.claimId !== lease.claimId || currentLease.epoch !== lease.epoch) throw new Error("Review preflight lease changed");
  const snapshot = await verifyPreparedHostedControllerInTransaction(tx, { accountId, productionId, lease: currentLease, expectedRevision, maxClockSkewMs: options.maxClockSkewMs, ...(options.clock ? { clock: options.clock } : {}) }, prepared);
  const decision = deriveHostedWorkUnit(snapshot);
  if (snapshot.policy?.reviewMode !== "hosted-model" || decision.kind !== "action" || decision.action.id !== lease.actionId || !["plan-citation-proposal", "plan-assessment", "shot-semantic-review", "produce-assessment"].includes(decision.payload.unit.type)) throw new Error("Review preflight action is not authorized");
  const stored = await tx.get<{ revision: number; settings: { allowedProviders: string[]; allowedModels: { provider: string; model: string }[]; selections: { review?: { mode: string; provider?: string; model?: string; enabled?: boolean } } } }>(`hostedAccounts/${hostedAccountKey(accountId)}/settings/providers`);
  const selection = stored?.settings?.selections?.review, credential = await tx.get<{ schema: number; state: string; revision: number }>(`providerCredentials/${hostedCredentialDocumentId(accountId, "openai")}`);
  if (!stored || stored.revision !== settingsRevision || !Array.isArray(stored.settings?.allowedProviders) || !stored.settings.allowedProviders.includes("openai") || !Array.isArray(stored.settings.allowedModels) || !stored.settings.allowedModels.some(item => item.provider === "openai" && item.model === model) || !selection || !((selection.mode === "pinned" && selection.provider === "openai" && selection.model === model) || (selection.mode === "cost" && selection.enabled === true)) || !credential || credential.schema !== 1 || credential.state !== "active" || credential.revision !== credentialRevision) throw new Error("Review preflight account authority changed");
  options.assertLeaseActive?.();
 });
 const vault = new CredentialVault(options.repository ?? new FirestoreCredentialRepository(options.firestore), credentialMaster(options), async () => { await authorize(); return accountId; });
 return { authorize, async resolveCredential() { await authorize(); const credential = await vault.retrieveForWorker(null, "openai", credentialRevision); await authorize(); return credential; } };
}
export interface HostedSettlementCredentialReaderOptions extends HostedMasterSecretOptions {
 accountId: string;
 state: StateDatabase;
 firestore: Firestore;
 maxClockSkewMs?: number;
 clock?: () => number;
 repository?: CredentialRepository;
}

/** Server-owned credential reader for post-generation billing settlement.
 * Authorizes only operations that are in result_ready, hold an active budget
 * reservation, and match an active credential record in the account vault.
 * Does not require a running action lease or current production revision. */
export function createHostedSettlementCredentialReader(options: HostedSettlementCredentialReaderOptions) {
 const { accountId, state } = options;
 const master = options.master ?? credentialMaster(options);

 const valid = async (operationId: string, provider: string, revision: number): Promise<boolean> => state.transaction(async tx => {
  const operation = await tx.get<ProviderOperation>(hostedOperationPath(accountId, operationId));
  if (!operation || operation.id !== operationId || operation.provider !== provider || operation.credentialRevision !== revision) return false;
  const reservation = await tx.get<Reservation>(reservationPath(accountId, operationId));
  if (!reservation || reservation.maximumMicros !== operation.maximumMicros) return false;
  const isResultReady = operation.state === "result_ready" && !!operation.dispatchConsumed && !!operation.dispatchNonce && !!operation.providerJobId && operation.actualMicros === null && operation.costEvidenceDigest === null && reservation.status === "reserved";
  const isMeteredSettled = operation.state === "settled" && operation.accounting?.schema === 1 && operation.accounting.basis === "metered_list_price" && !!operation.dispatchConsumed && !!operation.dispatchNonce && !!operation.providerJobId && operation.actualMicros === null && typeof operation.costEvidenceDigest === "string" && reservation.status === "settled" && reservation.actualMicros === null && reservation.accounting?.schema === 1 && reservation.accounting.basis === "metered_list_price";
  if (!isResultReady && !isMeteredSettled) return false;
  const vaultProvider = providers[provider];
  if (!vaultProvider) return false;
  const credential = await tx.get<{ schema: number; state: string; revision: number }>(`providerCredentials/${hostedCredentialDocumentId(accountId, vaultProvider)}`);
  if (!credential || credential.schema !== 1 || credential.state !== "active" || credential.revision !== revision) return false;
  return true;
 });

 return async (provider: string, revision: number, operationId: string): Promise<string | null> => {
  const vaultProvider = providers[provider];
  if (!vaultProvider || !Number.isSafeInteger(revision) || revision < 1 || !operationId || !await valid(operationId, provider, revision)) return null;
  const vault = new CredentialVault(options.repository ?? new FirestoreCredentialRepository(options.firestore), master, async () => {
   if (!await valid(operationId, provider, revision)) throw new Error("Settlement credential authorization expired");
   return accountId;
  });
  const value = await vault.retrieveForWorker(null, vaultProvider, revision);
  return value && await valid(operationId, provider, revision) ? value : null;
 };
}
