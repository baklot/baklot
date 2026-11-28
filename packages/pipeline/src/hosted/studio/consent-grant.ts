import { studioAudioPlanOf } from "./audio/plan.ts";
import type { StudioProjectKind } from "../../../../core/src/studio/projects.ts";
import { hostedProductionPath, StateConflict, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { loadStudioBindingState } from "./controller.ts";
import { studioDigest } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { loadStudioLayers } from "./effective.ts";
import { isStudioState } from "./kind.ts";
import { readStudioWorkFence } from "./resume-hold.ts";

export interface ConsentGrantChoices {
  readonly active: boolean;
  readonly epoch: string | null;
  readonly castDigest: string | null;
  readonly audioPlanDigest: string | null;
  readonly choicesDigest: string;
  readonly guests: readonly { readonly personId: string; readonly name: string }[];
  readonly places: readonly { readonly projectId: string; readonly title: string; readonly kind: StudioProjectKind }[];
  readonly checks: readonly { readonly path: string; readonly digest: string }[];
}

/** Hydrate outside a transaction, then bind every mutable document consulted by the decision. */
export async function readConsentGrantChoices(source: StateDatabase, address: StudioAddress): Promise<ConsentGrantChoices> {
  const checks = new Map<string, string>();
  const db: StateDatabase = {
    get: async <T>(path: string) => {
      const value = await source.get<T>(path);
      // Published values are immutable and verified by their digest. Their pointers and indexes are checked below.
      if (!path.includes("/stateValues/")) {
        const digest = studioDigest(value as Json);
        const previous = checks.get(path);
        if (previous !== undefined && previous !== digest) throw new StateConflict("consent choices moved while they were read");
        checks.set(path, digest);
      }
      return value;
    },
    transaction: async (body) => body({ get: db.get, create: () => { throw new Error("consent choices do not write"); }, set: () => { throw new Error("consent choices do not write"); }, delete: () => { throw new Error("consent choices do not write"); } }),
    listActions: async () => { throw new Error("consent choices do not read actions"); },
  };
  const [production, layers, binding, fence] = await Promise.all([
    db.get<Production>(hostedProductionPath(address.accountId, address.productionId)),
    loadStudioLayers(db, address), loadStudioBindingState(db, address), readStudioWorkFence(db, address),
  ]);
  const plan = studioAudioPlanOf(binding);
  let castDigest: string | null = null;
  for (const artifact of binding.artifacts.values()) {
    if (artifact.type === "cast") { castDigest = artifact.digest; break; }
  }
  const speakers = new Set<string>();
  const personCounts = new Map<string, number>();
  if (plan !== null) {
    for (const recording of plan.recordings) for (const id of recording.speakerIds) speakers.add(id);
    for (const member of plan.cast) if (member.role === "known_person") personCounts.set(member.personId, (personCounts.get(member.personId) ?? 0) + 1);
  }
  return {
    active: production !== null && isStudioState(production.state) && production.status === "active" && fence.state === "active",
    epoch: fence.epoch,
    castDigest,
    audioPlanDigest: binding.audioPlan?.ok ? binding.audioPlan.digest : null,
    choicesDigest: studioDigest({ placement: layers.placement, chain: layers.chain, freeze: layers.freeze }),
    guests: plan?.cast.flatMap((member) => member.role === "known_person" && speakers.has(member.id) && personCounts.get(member.personId) === 1 ? [{ personId: member.personId, name: member.name }] : []) ?? [],
    places: layers.chain.map((place) => ({ projectId: place.projectId, title: place.title, kind: place.kind })),
    checks: [...checks].sort(([a], [b]) => a.localeCompare(b)).map(([path, digest]) => ({ path, digest })),
  };
}

/** Recheck the hydrated decision's authority in the transaction which writes it. */
export async function consentGrantChoicesCurrent(tx: Pick<StateTransaction, "get">, choices: ConsentGrantChoices): Promise<boolean> {
  for (const check of choices.checks) if (studioDigest(await tx.get<Json>(check.path)) !== check.digest) return false;
  return true;
}
