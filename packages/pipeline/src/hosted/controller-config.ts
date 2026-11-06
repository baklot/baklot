import { createHash } from "node:crypto";
import { hostedAccountKey, StateConflict, type Json, type StateDatabase } from "./production-state.ts";

export interface HostedReviewPolicy {
 version: string; digest: string; rubricDigest: string; configDigest: string; implementationDigest: string;
 approvers: string[]; screeners: string[]; minimumScreeners: number; independentScreeners: boolean;
 reviewMode: "connected-agent" | "hosted-model";
}
export interface HostedControllerConfiguration {
 accountId: string; version: number; policy: HostedReviewPolicy;
 sound: { music: Json; effects: readonly Json[]; ambientBeds: readonly Json[] }; controlDigest: string;
}
function canonical(value: Json): string {
 if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
 if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
 if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
 if (typeof value === "object" && value !== null && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key]!)}`).join(",")}}`;
 throw new StateConflict("configuration must be finite JSON");
}
const digest = (value: unknown): value is string => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
/** controlDigest is server-owned and bound to the deployed worker's pinned
 * registry, never taken from the settings request. actor is the authenticated
 * owner principal, never an untrusted account field. */
export function createHostedControllerConfigurationStore(db: StateDatabase, controlDigest: string) {
 if (!digest(controlDigest)) throw new StateConflict("trusted control registry digest unavailable");
 function path(accountId: string): string { return `hostedAccounts/${hostedAccountKey(accountId)}/controllerConfig/current`; }
 return {
  async read(accountId: string): Promise<HostedControllerConfiguration | null> { return db.get<HostedControllerConfiguration>(path(accountId)); },
  async save(input: { actor: string; accountId: string; expectedVersion: number; policy: Omit<HostedReviewPolicy, "digest">; sound: HostedControllerConfiguration["sound"] }): Promise<HostedControllerConfiguration> {
   const p = input.policy;
   if (!input.actor || input.actor !== input.accountId || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0 || !p || typeof p.version !== "string" || !p.version.trim() || !digest(p.rubricDigest) || !digest(p.configDigest) || !digest(p.implementationDigest) || !Array.isArray(p.approvers) || !p.approvers.length || !Array.isArray(p.screeners) || !p.screeners.length || !p.approvers.every((id) => typeof id === "string" && !!id.trim()) || !p.screeners.every((id) => typeof id === "string" && !!id.trim()) || new Set(p.approvers).size !== p.approvers.length || new Set(p.screeners).size !== p.screeners.length || !Number.isSafeInteger(p.minimumScreeners) || p.minimumScreeners < 1 || p.minimumScreeners > p.screeners.length || typeof p.independentScreeners !== "boolean" || (p.independentScreeners && p.screeners.filter((id) => !p.approvers.includes(id)).length < p.minimumScreeners) || !input.sound || !Array.isArray(input.sound.effects) || !Array.isArray(input.sound.ambientBeds)) throw new StateConflict("invalid authenticated controller configuration");
   if (p.reviewMode !== "connected-agent" && p.reviewMode !== "hosted-model") throw new StateConflict("invalid review mode");
   const body: Json = { version: p.version, rubricDigest: p.rubricDigest, configDigest: p.configDigest, implementationDigest: p.implementationDigest, approvers: p.approvers, screeners: p.screeners, minimumScreeners: p.minimumScreeners, independentScreeners: p.independentScreeners, reviewMode: p.reviewMode };
   const policyDigest = `sha256:${createHash("sha256").update(canonical(body)).digest("hex")}`;
   canonical(input.sound.music); for (const effect of input.sound.effects) canonical(effect); for (const bed of input.sound.ambientBeds) canonical(bed);
   return db.transaction(async (tx) => {
    const previous = await tx.get<HostedControllerConfiguration>(path(input.accountId));
    if ((previous?.version ?? 0) !== input.expectedVersion) throw new StateConflict("controller configuration version conflict");
    const configuration = { accountId: input.accountId, version: input.expectedVersion + 1, policy: { ...p, digest: policyDigest }, sound: input.sound, controlDigest };
    tx.set(path(input.accountId), configuration);
    return configuration;
   });
  },
 };
}
