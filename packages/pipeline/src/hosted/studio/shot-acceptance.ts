import { z } from "zod";
import { artifactRefSchema, creativeStationSchema, digestSchema, operationClassSchema } from "../../../../core/src/studio/common.ts";
import { hostedProductionPath, StateConflict, type StateTransaction } from "../production-state.ts";
import type { StudioAddress } from "./controller-core.ts";

export const STUDIO_SHOT_ACCEPTANCE_FORMAT = "studio-shot-acceptance-v1";
const pricedItem = z.object({
 stageId: creativeStationSchema, operationClass: operationClassSchema, subject: z.string().nullable(),
 quantity: z.number().int().positive().safe(), attempts: z.number().int().positive().safe(),
 state: z.enum(["priced", "held", "connected"]), maximumMicros: z.number().int().nonnegative().safe().nullable(),
}).strict();
export const studioShotAcceptanceSchema = z.object({
 format: z.literal(STUDIO_SHOT_ACCEPTANCE_FORMAT), state: z.enum(["pending", "recorded"]),
 productionId: z.string().min(1), candidateId: z.string().regex(/^cand_[a-f0-9]{32}$/), callId: z.string().regex(/^call_[a-f0-9]{32}$/),
 owner: z.object({ kind: z.literal("person"), accountId: z.string().min(1) }).strict(),
 authorizedEpoch: z.string().uuid().nullable(), acceptedAt: z.string().datetime(),
 shotRefs: z.array(artifactRefSchema),
 studies: z.array(z.object({ artifactId: z.string().regex(/^board-study\/[A-Za-z0-9][A-Za-z0-9._~-]*$/), workDigest: digestSchema }).strict()),
 studiesReady: z.boolean(), offerDigest: digestSchema, forecastDigest: digestSchema, quoteDigest: digestSchema,
 startsDigest: digestSchema.nullable(), ceilingMicros: z.number().int().nonnegative().safe().nullable(), items: z.array(pricedItem),
}).strict().superRefine((value, ctx) => {
 for (const [label, ids] of [["shotRefs", value.shotRefs.map((ref) => ref.artifactId)], ["studies", value.studies.map((study) => study.artifactId)]] as const) {
  if (new Set(ids).size !== ids.length || ids.some((id, index) => index > 0 && ids[index - 1]! >= id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [label], message: "identifiers must be unique and sorted" });
 }
 if (value.owner.accountId.length === 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["owner"], message: "owner is required" });
 if (value.ceilingMicros !== null && value.startsDigest === null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["startsDigest"], message: "a priced acceptance requires its confirmed quote" });
});
export type StudioShotAcceptance = z.infer<typeof studioShotAcceptanceSchema>;
export function studioShotAcceptancePath(address: StudioAddress, candidateId: string): string {
 return `${hostedProductionPath(address.accountId, address.productionId)}/shotAcceptances/${candidateId}`;
}
export async function readStudioShotAcceptance(reader: Pick<StateTransaction, "get">, address: StudioAddress, candidateId: string): Promise<StudioShotAcceptance | null> {
 const raw = await reader.get<unknown>(studioShotAcceptancePath(address, candidateId));
 if (raw === null) return null;
 const parsed = studioShotAcceptanceSchema.safeParse(raw);
 if (!parsed.success || parsed.data.productionId !== address.productionId || parsed.data.candidateId !== candidateId || parsed.data.owner.accountId !== address.accountId) throw new StateConflict("invalid shot acceptance");
 return parsed.data;
}
