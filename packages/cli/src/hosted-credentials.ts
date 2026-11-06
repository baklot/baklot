import { Firestore } from "@google-cloud/firestore";
import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { CredentialVault, FirestoreCredentialRepository, type CredentialMasterProvider, type CredentialProvider, type CredentialRepository } from "./hosted-vault/credential-vault.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, type Action, type Lease, type Production, type StateDatabase, type StateTransaction } from "../../pipeline/src/hosted/production-state.ts";
import { hostedOperationPath, type ProviderOperation } from "../../pipeline/src/hosted/operation-state.ts";
import { prepareHostedControllerSnapshot, verifyPreparedHostedControllerInTransaction } from "../../pipeline/src/hosted/controller-paged.ts";
import { deriveHostedWorkUnit } from "../../pipeline/src/hosted/controller.ts";
import { hostedCredentialDocumentId } from "../../pipeline/src/hosted/credential-identity.ts";
import { FalPricingRepository, type FalPriceEvidence } from "../../pipeline/src/hosted/fal-pricing.ts";

/** Exact source snapshot: CLD services/backlot-mcp/src/credential-vault.ts.
 * The pinned file is tested byte-for-byte; update the hash with any upstream change. */
export const CLD_CREDENTIAL_VAULT_SHA256 = "75a3a4ee74b1527d928e6742ae257bf96ccfa9ea2ad82b5c7799edc814159eb7";
const providers: Readonly<Record<string, CredentialProvider>> = { "kie.video": "kie", "kie.music": "kie", "elevenlabs.tts": "elevenLabs", "fal.flux": "fal", "fal.video": "fal", "fal.vision": "fal", "twelvelabs": "twelveLabs", "gemini": "gemini", "gemini.generate-content": "gemini", "openai.vision": "openai", "openai.chat": "openai", "atlas.video": "atlasCloud", "atlascloud": "atlasCloud", "pexels": "pexels" };

export interface HostedCredentialReaderOptions {
 /** The account and lease are supplied by the authenticated worker dispatch. */
 accountId: string;
 productionId: string;
 expectedRevision: number;
 lease: Lease;
 state: StateDatabase;
 firestore: Firestore;
 projectId: string;
 masterSecretName: string;
 maxClockSkewMs: number;
 secretManager?: SecretManagerServiceClient;
 clock?: () => number;
 /** Server-owned seams for local tests, never selected by the caller. */
 repository?: CredentialRepository;
 master?: CredentialMasterProvider;
}
function credentialMaster(options: HostedCredentialReaderOptions): CredentialMasterProvider {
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
  return !!production && production.id === productionId && production.revision === expectedRevision && !!action && (action.kind === "model_review" ? production.status === "awaiting_review" : production.status === "active") && action.productionId === productionId && action.status === "running" && action.owner === lease.owner && action.claimId === lease.claimId && action.epoch === lease.epoch && action.expiresAtMs !== null && action.expiresAtMs > clock() + options.maxClockSkewMs && !!operation && operation.id === operationId && operation.productionId === productionId && operation.parentActionId === action.id && operation.provider === provider && operation.credentialRevision === revision && (operation.state === "reserved" || operation.state === "acknowledged");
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
