import { z } from "zod";
import { artifactRefSchema, productionIdSchema, type ArtifactRef } from "../../../../../core/src/studio/common.ts";
import { validateStudioRevision, type StudioRevision } from "../../../../../core/src/studio/revision.ts";
import { studioLayerSchema } from "../../../../../core/src/studio/shared-freeze.ts";
import type { StateTransaction } from "../../production-state.ts";
import { studioArtifactRevisionPath, type StudioBindingState } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import { studioLayerArtifactRevisionPath } from "../scope-store.ts";

const sourceRefSchema = artifactRefSchema.extend({
 layer: z.union([studioLayerSchema, z.object({ kind: z.literal("production"), productionId: productionIdSchema }).strict()]),
}).strict();
const copySchema = artifactRefSchema.extend({ productionId: productionIdSchema }).strict();
const sourceSchema = sourceRefSchema.extend({ copies: z.array(copySchema).max(64), complete: z.boolean() }).strict();
const provenanceSchema = z.object({
 format: z.literal("studio-audio-plan-provenance-v1"),
 plan: artifactRefSchema,
 inputs: z.array(z.object({ ref: artifactRefSchema, sources: z.array(sourceSchema).min(1) }).strict()).min(1),
}).strict();

export type StudioAudioPlanProvenance = z.infer<typeof provenanceSchema>;
export type StudioAudioPlanSource = z.infer<typeof sourceRefSchema>;

/** A revision-local sidecar, created atomically with the immutable plan revision. */
export function studioAudioPlanProvenancePath(address: StudioAddress, revision: number, digest: string): string {
 return `${studioArtifactRevisionPath(address.accountId, address.productionId, "production-plan", revision)}/provenance/audio-${digest.slice(7)}`;
}

export async function studioAudioPlanSources(reader: Pick<StateTransaction, "get">, address: StudioAddress, state: StudioBindingState, inputs: readonly ArtifactRef[]): Promise<StudioAudioPlanProvenance["inputs"]> {
 return Promise.all(inputs.map(async (ref) => ({
  ref: { ...ref },
  sources: await Promise.all((state.layers?.sources.get(ref.artifactId) ?? [{ layer: { kind: "production" as const, productionId: state.productionId }, ...ref }])
   .map(async ({ layer, artifactId, revision, digest }) => {
    const holder = { layer, artifactId, revision, digest };
    const copies: z.infer<typeof copySchema>[] = [];
    const seen = new Set<string>();
    let current: StudioAudioPlanSource = holder;
    while (seen.size < 64) {
     const identity = JSON.stringify([current.layer, current.artifactId, current.revision, current.digest]);
     if (seen.has(identity)) return { ...holder, copies, complete: false };
     seen.add(identity);
     const path = current.layer.kind === "project"
      ? studioLayerArtifactRevisionPath(address.accountId, current.layer, current.artifactId, current.revision)
      : studioArtifactRevisionPath(address.accountId, current.layer.productionId, current.artifactId, current.revision);
     const record = await reader.get<StudioRevision>(path);
     if (!record || !validateStudioRevision(record).valid || record.artifactId !== current.artifactId || record.revision !== current.revision || record.digest !== current.digest) {
      return { ...holder, copies, complete: false };
     }
     const copy = record.copiedFrom;
     if (copy === undefined) return { ...holder, copies, complete: true };
     copies.push(copy);
     current = { layer: { kind: "production", productionId: copy.productionId }, artifactId: copy.artifactId, revision: copy.revision, digest: copy.digest };
    }
    return { ...holder, copies, complete: false };
   })),
 })));
}

/** Refuse missing, malformed, duplicate or mismatched provenance rather than inferring from today's holders. */
export function readStudioAudioPlanProvenance(raw: unknown, plan: ArtifactRef, inputs: readonly ArtifactRef[] | undefined): StudioAudioPlanProvenance | null {
 const parsed = provenanceSchema.safeParse(raw);
 if (!parsed.success || inputs === undefined) return null;
 const value = parsed.data;
 const same = (a: ArtifactRef, b: ArtifactRef) => a.artifactId === b.artifactId && a.revision === b.revision && a.digest === b.digest;
 if (!same(value.plan, plan) || value.inputs.length !== inputs.length) return null;
 const ids = new Set<string>();
 for (let i = 0; i < inputs.length; i++) {
  const entry = value.inputs[i]!;
  if (!same(entry.ref, inputs[i]!) || ids.has(entry.ref.artifactId)) return null;
  ids.add(entry.ref.artifactId);
  const holders = new Set<string>();
  for (const source of entry.sources) {
   const key = JSON.stringify(source.layer);
   if (source.artifactId !== entry.ref.artifactId || holders.has(key)) return null;
   holders.add(key);
  }
 }
 return value;
}
