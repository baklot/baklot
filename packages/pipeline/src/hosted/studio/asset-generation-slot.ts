import { z } from "zod";
import { studioProjectIdSchema } from "../../../../core/src/studio/asset-ref.ts";
import { artifactIdSchema } from "../../../../core/src/studio/common.ts";
import type { StudioLayer } from "../../../../core/src/studio/shared-freeze.ts";
import { StateConflict, type StateTransaction } from "../production-state.ts";
import { stateScopePath, studioProjectStateScope } from "../state-values.ts";

export const studioAssetGenerationRequestIdSchema = z.string().regex(/^asset-request-[a-f0-9]{64}$/);
const slotSchema = z.object({
 format: z.literal("studio-asset-generation-slot-v1"),
 requestId: studioAssetGenerationRequestIdSchema,
 projectId: studioProjectIdSchema,
 layerArtifactId: artifactIdSchema,
}).strict();
export type StudioAssetGenerationSlot = z.infer<typeof slotSchema>;

export function studioAssetGenerationSlotPath(accountId: string, layer: StudioLayer, artifactId: string): string {
 if (layer.kind !== "project" || !studioProjectIdSchema.safeParse(layer.projectId).success || !artifactIdSchema.safeParse(artifactId).success) throw new StateConflict("invalid asset generation slot");
 return `${stateScopePath(studioProjectStateScope(accountId, layer.projectId))}/assetGenerationSlots/${Buffer.from(artifactId, "utf8").toString("base64url")}`;
}

/** A slot is bound to this account, project and whole layer document, not just one key in it. */
export async function readStudioAssetGenerationSlot(tx: Pick<StateTransaction, "get">, accountId: string, layer: StudioLayer, artifactId: string): Promise<StudioAssetGenerationSlot | null> {
 const raw = await tx.get<unknown>(studioAssetGenerationSlotPath(accountId, layer, artifactId));
 if (raw === null) return null;
 const slot = slotSchema.safeParse(raw);
 if (!slot.success || slot.data.projectId !== layer.projectId || slot.data.layerArtifactId !== artifactId) throw new StateConflict("invalid asset generation slot");
 return slot.data;
}

/** Ordinary shared writes may proceed only when no generation owns this layer document. */
export async function assertStudioAssetGenerationSlotFree(tx: Pick<StateTransaction, "get">, accountId: string, layer: StudioLayer, artifactId: string): Promise<void> {
 if (await readStudioAssetGenerationSlot(tx, accountId, layer, artifactId) !== null) throw new StateConflict("an asset generation is using this document");
}
