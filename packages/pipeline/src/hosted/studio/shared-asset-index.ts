import { studioAssetRefSchema, type StudioAssetRef } from "../../../../core/src/studio/asset-ref.ts";
import type { StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, StateValueIntegrityError } from "../state-values.ts";
import { studioLayerRoot } from "./scope-store.ts";

interface SharedAssetIndex { readonly format: "studio-shared-assets-v1"; readonly assets: readonly StudioAssetRef[] }

export function studioSharedAssetIndexPath(accountId: string, projectId: string): string {
 return `${studioLayerRoot(accountId, { kind: "project", projectId })}/sharedAssets/index`;
}

/** The project-wide index makes first-version proposals discoverable; the proposal's own index remains authoritative. */
export async function readStudioSharedAssetIndex(reader: Pick<StateTransaction, "get">, accountId: string, projectId: string): Promise<readonly StudioAssetRef[]> {
 const raw = await reader.get<unknown>(studioSharedAssetIndexPath(accountId, projectId));
 if (raw === null) return [];
 if (typeof raw !== "object" || Array.isArray(raw) || raw === null || Object.keys(raw).length !== 2 || Reflect.get(raw, "format") !== "studio-shared-assets-v1" || !Array.isArray(Reflect.get(raw, "assets"))) throw new StateValueIntegrityError("invalid shared asset index");
 const refs = Reflect.get(raw, "assets") as unknown[];
 const result: StudioAssetRef[] = [], seen = new Set<string>();
 for (const value of refs) {
  const parsed = studioAssetRefSchema.safeParse(value);
  if (!parsed.success || parsed.data.projectId !== projectId) throw new StateValueIntegrityError("invalid shared asset index entry");
  const key = JSON.stringify([parsed.data.type, parsed.data.key]);
  if (seen.has(key)) throw new StateValueIntegrityError("duplicate shared asset index entry");
  seen.add(key); result.push(parsed.data);
 }
 return result;
}

/** Prepare the index read before writes, then commit alongside the proposal in the same transaction. */
export async function prepareStudioSharedAssetIndex(tx: StateTransaction, accountId: string, asset: StudioAssetRef): Promise<{ readonly value: SharedAssetIndex | null; commit(): void }> {
 if (!studioAssetRefSchema.safeParse(asset).success) throw new StateValueIntegrityError("invalid shared asset reference");
 const path = studioSharedAssetIndexPath(accountId, asset.projectId), existing = await tx.get<unknown>(path);
 const indexed = await readStudioSharedAssetIndex(tx, accountId, asset.projectId);
 if (indexed.some((entry) => entry.type === asset.type && entry.key === asset.key)) return { value: null, commit() {} };
 const next: SharedAssetIndex = { format: "studio-shared-assets-v1", assets: [...indexed, asset].sort((a, b) => a.type.localeCompare(b.type) || a.key.localeCompare(b.key)) };
 assertStateMutationBudget([next]);
 return { value: next, commit() { if (existing === null) tx.create(path, next); else tx.set(path, next); } };
}
