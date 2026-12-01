import type { CredentialState } from "../../../../core/src/provider-selection.ts";
import { hostedCredentialDocumentId } from "../credential-identity.ts";
import { probeCredentialState, readProviderProbe, type ProbeCredentialState, type ProbeReader } from "./probe-record.ts";

/**
 * One provider's key as the studio sees it. A provider is configured when its credential record has schema 1, state `active`,
 * a revision of 1 or more, and its probe at that revision is not failing. An unprobed key and a key whose probe did not
 * answer count as configured: they exclude nothing. This is the only place that test is written.
 */
export interface StudioCredentialStanding {
  readonly provider: string;
  /** The selector's credential state: `failing` is an active key whose probe at its current revision was refused. */
  readonly state: CredentialState["state"];
  /** The stored revision, or null when no usable record exists. */
  readonly revision: number | null;
  /** What the probe at that revision found; `unprobed` when there is no probe or it tested another revision. */
  readonly probe: ProbeCredentialState;
}

/** The reads this needs: the database or a transaction satisfies it. */
export type StudioCredentialReader = ProbeReader;

export async function studioCredentialStanding(reader: StudioCredentialReader, accountId: string, provider: string): Promise<StudioCredentialStanding> {
  const stored = await reader.get<{ schema: number; revision: number; state: string }>(`providerCredentials/${hostedCredentialDocumentId(accountId, provider)}`);
  if (stored === null || stored.schema !== 1 || !Number.isSafeInteger(stored.revision) || stored.revision < 1) return { provider, state: "missing", revision: null, probe: "unprobed" };
  if (stored.state === "revoked") return { provider, state: "revoked", revision: stored.revision, probe: "unprobed" };
  if (stored.state !== "active") return { provider, state: "missing", revision: stored.revision, probe: "unprobed" };
  const probe = probeCredentialState(await readProviderProbe(reader, accountId, provider), stored.revision);
  return { provider, state: probe === "failing" ? "failing" : "active", revision: stored.revision, probe };
}

/** Whether the standing counts as configured: the key is saved and the studio has no evidence it is refused. */
export function studioConfigured(standing: StudioCredentialStanding): boolean {
  return standing.state === "active";
}

/** The standings of each distinct provider, in the order first given. */
export async function studioCredentialStandings(reader: StudioCredentialReader, accountId: string, providers: readonly string[]): Promise<readonly StudioCredentialStanding[]> {
  return Promise.all([...new Set(providers)].map((provider) => studioCredentialStanding(reader, accountId, provider)));
}

/** The selector's view of the same standings. */
export function selectionCredentials(standings: readonly StudioCredentialStanding[]): CredentialState[] {
  return standings.map(({ provider, state }) => ({ provider, state }));
}
