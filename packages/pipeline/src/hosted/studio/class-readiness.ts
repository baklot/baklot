import { OPERATION_CLASSES, type OperationClass } from "../../../../core/src/operation-classes.ts";
import { studioRouteFor } from "../../../../core/src/provider-endpoints.ts";
import { selectProvider, type CredentialState } from "../../../../core/src/provider-selection.ts";
import { hostedCredentialDocumentId } from "../credential-identity.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../provider-catalog.ts";
import type { StateDatabase } from "../production-state.ts";
import { capIn } from "./admission.ts";
import { studioClassHold } from "./class-holds.ts";
import type { StudioGenerationRequest, StudioMediaRequestDraft } from "./contract.ts";
import { probeCredentialState, readProviderProbe } from "./probe-record.ts";
import { studioRequestShape } from "./request-shape.ts";

export type StudioClassReadiness =
 | { readonly kind: "ready"; readonly candidates: readonly { readonly provider: string; readonly model: string }[] }
 | { readonly kind: "needs_key"; readonly providers: readonly string[] }
 | { readonly kind: "no_cap" | "not_cleared" | "no_route" };

/** The same selector supplies eligibility; the synthetic quotes only allow its non-pricing steps to run. */
export async function studioClassReadiness(db: StateDatabase, accountId: string, operationClass: OperationClass, options: {
 readonly commercial: boolean;
 readonly pin: null | { readonly provider: string; readonly model: string };
 readonly draft?: StudioGenerationRequest | StudioMediaRequestDraft | "any" | null;
 readonly catalog?: ProviderCatalog;
 readonly now?: number;
}): Promise<StudioClassReadiness> {
 if (studioClassHold(operationClass) !== null) return { kind: "no_route" };
 const cap = await capIn(db, accountId, operationClass);
 if (cap.kind === "unset") return { kind: "no_cap" };
 const catalog = options.catalog ?? loadProviderCatalog();
 const entries = catalog.forClass(operationClass);
 const candidates = entries.map(({ provider, model }) => ({ provider, model }));
 const permitted = entries.filter((entry) => {
  if (studioRouteFor(entry.provider, operationClass) === null) return false;
  const shape = studioRequestShape(entry, options.draft === "any" ? undefined : options.draft);
  return shape.usable || (options.draft === "any" && shape.reason === "depends_on_request");
 }).map(({ provider, model }) => ({ provider, model }));
 const providers = [...new Set(permitted.map(({ provider }) => provider))];
 const credentials: CredentialState[] = await Promise.all(providers.map(async (provider) => {
  const stored = await db.get<{ schema: number; revision: number; state: string }>(`providerCredentials/${hostedCredentialDocumentId(accountId, provider)}`);
  if (stored === null || stored.schema !== 1 || !Number.isSafeInteger(stored.revision) || stored.revision < 1) return { provider, state: "missing" };
  if (stored.state === "revoked") return { provider, state: "revoked" };
  if (stored.state !== "active") return { provider, state: "missing" };
  const probe = await readProviderProbe(db, accountId, provider);
  return { provider, state: probeCredentialState(probe, stored.revision) === "failing" ? "failing" : "active" };
 }));
 const selection = selectProvider({ accountId, candidates, rule: { mode: options.pin ? "pinned" : "cheapest_eligible", permitted, fallback: false, estimates: false, ...(options.pin ? { pin: options.pin } : {}) },
  requirements: { generatorProhibited: false, capabilities: OPERATION_CLASSES[operationClass].requiredCapabilities, limits: {}, commercialUse: options.commercial },
  catalog: { kind: "consulted", revision: catalog.revision, entries, nowDate: new Date(options.now ?? Date.now()).toISOString().slice(0, 10) }, credentials,
  quotes: candidates.map((item, index) => ({ ...item, ref: `readiness-${index}`, accountId, maximumMicroUsd: 1, source: "provider_facts", current: true })),
  maxOperationMicroUsd: Number.MAX_SAFE_INTEGER, budgets: { kind: "not_consulted" } });
 if (selection.status === "refused") return { kind: "no_route" };
 const ready = selection.considered.filter((item) => item.excluded === undefined).map(({ provider, model }) => ({ provider, model }));
 if (ready.length) return { kind: "ready", candidates: ready };
 const blocked = selection.considered.filter((item) => item.excluded?.code !== "not_permitted");
 if (blocked.some((item) => item.excluded?.code === "credential_missing" || item.excluded?.code === "credential_revoked" || item.excluded?.code === "credential_failing")) return { kind: "needs_key", providers: [...new Set(blocked.filter((item) => item.excluded?.code?.startsWith("credential_")).map((item) => item.provider))] };
 if (blocked.some((item) => item.excluded?.code === "licence_unknown" || item.excluded?.code === "licence_prohibited")) return { kind: "not_cleared" };
 return { kind: "no_route" };
}
