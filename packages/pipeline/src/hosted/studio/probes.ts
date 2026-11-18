import { createHash } from "node:crypto";
import { classifyProbe, isProbeRequest, probeDestinationOf, probeHeaders, type ProbeAnswer, type ProbeDestination } from "../../../../core/src/provider-probes.ts";
import { paidFetch, withHostedExecution, withHostedSpendAuthority, type FetchImpl, type HostedTransport } from "../../../../core/src/spend-authority.ts";
import { hostedCredentialDocumentId } from "../credential-identity.ts";
import type { StateDatabase } from "../production-state.ts";
import { PROVIDER_PROBE_FORMAT, providerProbePath, readProviderProbe, type ProbeReader, type ProviderProbeRecord } from "./probe-record.ts";

/**
 * The credential probe runner (studio-application phase E, L53). A probe is a system act: it reads one status route
 * with the provider's own key, inside an isolated hosted scope, and writes the latest record. It sends nothing except
 * the destination of the probe table, and nothing when the provider has no probe or the credential has moved.
 */

/** Thrown before any request is sent: a provider with no probe, a URL outside the table, or a credential that moved. */
export class ProbeRefused extends Error {
 constructor(message: string) {
  super(message);
  this.name = "ProbeRefused";
 }
}

/** The process reader of a probe key. It releases the key only at `credentialRevision`, and only while that is active. */
export interface ProbeCredentialReader {
 forRead(provider: string, credentialRevision: number, purpose: { readonly kind: "probe" }): Promise<string | null>;
}

export interface ProbeRunOptions {
 readonly credentials: ProbeCredentialReader;
 readonly fetch: FetchImpl;
 readonly clock?: () => number;
 readonly timeoutMs?: number;
}

export type ProbeRun = { readonly status: "recorded"; readonly record: ProviderProbeRecord } | { readonly status: "no_credential" } | { readonly status: "obsolete" };

const EMPTY_BODY_DIGEST = createHash("sha256").update("").digest("hex");
const PROBE_TIMEOUT_MS = 10_000;

async function activeRevision(reader: ProbeReader, accountId: string, provider: string): Promise<number | null> {
 const record = await reader.get<{ readonly revision?: unknown; readonly state?: unknown }>(`providerCredentials/${hostedCredentialDocumentId(accountId, provider)}`);
 if (record === null || record.state !== "active" || !Number.isSafeInteger(record.revision)) return null;
 return record.revision as number;
}

/**
 * The account-scoped authorization of one probe request. The transport must be the destination's exact GET with no
 * body, and the provider's credential must still be active at the revision the probe reads. It runs before the network.
 */
export function probeAuthorizer(reader: ProbeReader, accountId: string, destination: ProbeDestination, credentialRevision: number): (transport: HostedTransport) => Promise<void> {
 return async (transport) => {
  if (transport.endpointId !== destination.endpointId || !isProbeRequest(destination, transport.url, transport.method) || transport.bodyDigest !== EMPTY_BODY_DIGEST) {
   throw new ProbeRefused(`probe to ${transport.url} is outside the probe table`);
  }
  if ((await activeRevision(reader, accountId, destination.provider)) !== credentialRevision) {
   throw new ProbeRefused(`the ${destination.provider} credential is no longer at revision ${credentialRevision}`);
  }
 };
}

async function jsonOf(response: Response): Promise<unknown> {
 const text = await response.text();
 try {
  return JSON.parse(text) as unknown;
 } catch {
  return undefined;
 }
}

/**
 * Sends the one probe request inside its own hosted scope. Returns the answer, or null when no HTTP answer arrived
 * (a network fault or a timeout). A refusal before the request propagates and records nothing.
 */
async function sendProbe(db: StateDatabase, accountId: string, destination: ProbeDestination, revision: number, key: string, options: ProbeRunOptions): Promise<ProbeAnswer | null> {
 const authorize = probeAuthorizer(db, accountId, destination, revision);
 let authorized = false;
 try {
  return await withHostedExecution(() =>
   withHostedSpendAuthority(
    async (transport) => {
     await authorize(transport);
     authorized = true;
    },
    async () => {
     const response = await paidFetch(destination.endpointId, destination.url, { method: "GET", headers: probeHeaders(destination, key), redirect: "error", signal: AbortSignal.timeout(options.timeoutMs ?? PROBE_TIMEOUT_MS) }, options.fetch);
     return { status: response.status, body: await jsonOf(response) };
    },
   ),
  );
 } catch (error) {
  if (!authorized) throw error;
  return null;
 }
}

/**
 * Probes one provider's credential and writes its latest record. A provider with no probe is refused before any read.
 * A missing or revoked credential, or one the reader will not release, writes nothing and reports no_credential.
 */
export async function runProviderProbe(db: StateDatabase, accountId: string, provider: string, options: ProbeRunOptions): Promise<ProbeRun> {
 const destination = probeDestinationOf(provider);
 if (destination === null) throw new ProbeRefused(`${provider} has no credential probe and is never probed`);
 const revision = await activeRevision(db, accountId, provider);
 if (revision === null) return { status: "no_credential" };
 const key = await options.credentials.forRead(provider, revision, { kind: "probe" });
 if (key === null) return { status: "no_credential" };
 const classified = classifyProbe(provider, await sendProbe(db, accountId, destination, revision, key, options));
 const record: ProviderProbeRecord = {
  format: PROVIDER_PROBE_FORMAT,
  provider,
  credentialRevision: revision,
  endpointId: destination.endpointId,
  result: classified.result,
  httpStatus: classified.httpStatus,
  checkedAt: (options.clock ?? Date.now)(),
 };
 const stored = await db.transaction(async (tx) => {
  // A result is stored only while its revision is still the active one and no newer record exists (a delayed answer never overwrites a newer probe).
  if ((await activeRevision(tx, accountId, provider)) !== revision) return false;
  const existing = await readProviderProbe(tx, accountId, provider);
  if (existing !== null && existing.credentialRevision > revision) return false;
  tx.set(providerProbePath(accountId, provider), record);
  return true;
 });
 if (!stored) return { status: "obsolete" };
 return { status: "recorded", record };
}
