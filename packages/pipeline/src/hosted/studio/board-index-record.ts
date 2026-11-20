import { z } from "zod";
import { artifactRefSchema, changeOriginSchema, localIdSchema, principalSchema, recordIdSchema, timestampSchema } from "../../../../core/src/studio/common.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import { studioArtifactRevisionPath, studioDigest } from "./contract.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";

const entrySchema = z.object({ shotId: localIdSchema, textOnly: z.boolean(), study: artifactRefSchema.nullable() }).strict();
const retirementSchema = z.object({
  shotId: localIdSchema,
  study: artifactRefSchema,
  plan: artifactRefSchema,
  prohibition: artifactRefSchema,
  actor: principalSchema,
  at: timestampSchema,
  origin: changeOriginSchema,
  proposalId: recordIdSchema.optional(),
}).strict();
export const studioBoardIndexSchema = z.object({
  format: z.literal("studio-board-index-v1"),
  entries: z.array(entrySchema),
  retiredStudies: z.array(retirementSchema),
}).strict().superRefine((index, ctx) => {
  const shots = new Set<string>();
  for (const [position, entry] of index.entries.entries()) {
    if (shots.has(entry.shotId)) ctx.addIssue({ code: "custom", path: ["entries", position, "shotId"], message: "duplicate board shot" });
    shots.add(entry.shotId);
    if (entry.study !== null && (entry.textOnly || entry.study.artifactId !== `board-study/${entry.shotId}`)) ctx.addIssue({ code: "custom", path: ["entries", position, "study"], message: "study does not belong to an eligible shot" });
  }
  const retired = new Set<string>();
  for (const [position, entry] of index.retiredStudies.entries()) {
    const key = `${entry.study.artifactId}/${entry.study.revision}/${entry.study.digest}`;
    if (entry.study.artifactId !== `board-study/${entry.shotId}` || entry.plan.artifactId !== "production-plan" ||
      (entry.prohibition.artifactId !== "constraints" && entry.prohibition.artifactId !== `shot-contract/${entry.shotId}`) || retired.has(key)) {
      ctx.addIssue({ code: "custom", path: ["retiredStudies", position], message: "invalid or duplicate retired study" });
    }
    retired.add(key);
  }
});
export type StudioBoardIndex = z.infer<typeof studioBoardIndexSchema>;
export type StudioRetiredStudy = StudioBoardIndex["retiredStudies"][number];

export function studioBoardIndexPath(address: StudioAddress, revision: number): string {
  return `${studioArtifactRevisionPath(address.accountId, address.productionId, "board", revision)}/boardIndex/current`;
}

/** The sidecar is authoritative only when its canonical bytes match the board revision's digest. */
export function parseStudioBoardIndex(value: unknown, digest: string): StudioBoardIndex {
  const parsed = studioBoardIndexSchema.safeParse(value);
  if (!parsed.success || studioDigest(parsed.data) !== digest) throw new StateValueIntegrityError("board index is invalid or does not match its revision");
  return parsed.data;
}

export async function readStudioBoardIndex(reader: StudioReader, address: StudioAddress, revision: number, digest: string): Promise<StudioBoardIndex | null> {
  const raw = await reader.get<unknown>(studioBoardIndexPath(address, revision));
  return raw === null ? null : parseStudioBoardIndex(raw, digest);
}
