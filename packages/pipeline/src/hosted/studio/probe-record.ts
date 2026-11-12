import { z } from "zod";
import { hostedAccountKey, type StateTransaction } from "../production-state.ts";

/**
 * The latest credential probe of one provider (studio-application phase E, L53). One record per provider, written by the
 * probe runner as a system act. A record names the credential revision it tested: a record at another revision says
 * nothing about the current credential, so the admission ignores it.
 */

export const PROVIDER_PROBE_FORMAT = "provider-probe-v1" as const;

/** What one probe found. 2xx (KIE also a body code of 200) is ok; 401 unauthorized; 403 forbidden; a network error, timeout, 429 or 5xx unreachable. */
export type ProbeResult = "ok" | "unauthorized" | "forbidden" | "unreachable";

export interface ProviderProbeRecord {
 readonly format: typeof PROVIDER_PROBE_FORMAT;
 readonly provider: string;
 readonly credentialRevision: number;
 readonly endpointId: string;
 readonly result: ProbeResult;
 readonly httpStatus: number | null;
 /** Epoch milliseconds from the injected clock. */
 readonly checkedAt: number;
}

/** The credential states a probe record can imply at one revision. */
export type ProbeCredentialState = "failing" | "ok" | "unprobed" | "unreachable";

/** The reads a probe record needs: a transaction or the database satisfies this. */
export type ProbeReader = Pick<StateTransaction, "get">;

const probeRecordSchema = z
 .object({
  format: z.literal(PROVIDER_PROBE_FORMAT),
  provider: z.string().min(1),
  credentialRevision: z.number().int().min(1),
  endpointId: z.string().min(1),
  result: z.enum(["ok", "unauthorized", "forbidden", "unreachable"]),
  httpStatus: z.number().int().nullable(),
  checkedAt: z.number().int().nonnegative(),
 })
 .strict();

/** The path of a provider's probe record: `<account>/providerProbes/<base64url(provider)>`. */
export function providerProbePath(accountId: string, provider: string): string {
 return `hostedAccounts/${hostedAccountKey(accountId)}/providerProbes/${Buffer.from(provider, "utf8").toString("base64url")}`;
}

/** The provider's latest probe record, or null when none was written. A record that fails its schema throws: it is never read as absence. */
export async function readProviderProbe(reader: ProbeReader, accountId: string, provider: string): Promise<ProviderProbeRecord | null> {
 const stored = await reader.get<unknown>(providerProbePath(accountId, provider));
 if (stored === null) return null;
 const parsed = probeRecordSchema.safeParse(stored);
 if (!parsed.success || parsed.data.provider !== provider) throw new Error(`provider probe for ${provider} is malformed`);
 return parsed.data;
}

/**
 * The credential state a probe record implies at one credential revision. A record at another revision is unprobed, and
 * so is no record. Only unauthorized or forbidden at the current revision is failing; unprobed excludes nothing.
 */
export function probeCredentialState(record: ProviderProbeRecord | null, revision: number): ProbeCredentialState {
 if (record === null || record.credentialRevision !== revision) return "unprobed";
 if (record.result === "ok") return "ok";
 if (record.result === "unreachable") return "unreachable";
 return "failing";
}
