import { z } from "zod";
import { artifactIdSchema, artifactTypeSchema, digestSchema, nonEmptyStringSchema, nonNegativeIntegerSchema, opaqueAccountIdSchema, positiveIntegerSchema, productionIdSchema } from "./common.ts";
import { studioRevisionSchema } from "./revision.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const AUDIT_EXPORT_SCHEMA_SHA256 = "5913d1002200804e85d4967557b342a2c71cf08e6bc965f1dbfc3b0bb9781d1c";
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const json: z.ZodType<Json> = z.lazy(() => z.union([z.null(), z.boolean(), z.number().finite(), z.string(), z.array(json), z.record(z.string(), json)]));
const jsonArray = z.array(json);
const historyEntry = z.object({ format: z.literal("history-v1"), sequence: positiveIntegerSchema, previousDigest: digestSchema.nullable(), entryDigest: digestSchema, eventId: nonEmptyStringSchema, kind: nonEmptyStringSchema, productionRevisionBefore: nonNegativeIntegerSchema.optional(), productionRevisionAfter: nonNegativeIntegerSchema.optional(), payload: json }).strict();
const note = z.object({ note: json, answer: json, withdrawal: json }).strict();
export const auditExportSchema = z.object({
  schemaVersion: z.literal(1), format: z.literal("studio-audit-export-v1"),
  production: z.object({ productionId: productionIdSchema, accountId: opaqueAccountIdSchema, title: nonEmptyStringSchema, policyVersion: positiveIntegerSchema }).strict(),
  fence: z.object({ history: z.object({ sequence: nonNegativeIntegerSchema, tailDigest: digestSchema.nullable() }).strict(), review: z.object({ sequence: nonNegativeIntegerSchema.nullable() }).strict(), artifacts: z.string() }).strict(),
  history: z.array(historyEntry), policy: jsonArray,
  artifacts: z.array(z.object({ artifactId: artifactIdSchema, type: artifactTypeSchema, revisions: z.array(z.object({ record: studioRevisionSchema, content: json }).strict()) }).strict()),
  reviews: z.object({ head: json, versions: z.array(z.object({ version: json, state: json, decisions: jsonArray }).strict()) }).strict(),
  stageCalls: z.record(z.string(), jsonArray), stageNotes: z.record(z.string(), z.array(note)),
  gateOutcomes: z.array(z.object({ evidenceId: z.string(), unitId: z.string(), gate: z.string(), authority: z.string(), binding: json, result: z.string(), outcome: json }).strict()),
  operations: jsonArray, proposals: z.array(z.object({ proposal: json, decision: json }).strict()), agent: z.record(z.string(), json), reviewMedia: jsonArray,
  shared: z.object({ placement: json, freeze: json, rights: jsonArray }).strict(), delivery: z.object({ work: jsonArray, links: jsonArray }).strict(),
  media: z.array(z.object({ digest: digestSchema, bytes: nonNegativeIntegerSchema, mediaType: nonEmptyStringSchema }).strict()),
}).strict().superRefine((value, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  for (let i = 1; i < value.media.length; i++) if (value.media[i - 1]!.digest >= value.media[i]!.digest) issue(["media"], "digests must be sorted and unique");
  for (let i = 0; i < value.artifacts.length; i++) {
    const artifact = value.artifacts[i]!;
    if (i && value.artifacts[i - 1]!.artifactId >= artifact.artifactId) issue(["artifacts"], "artifact ids must be sorted and unique");
    for (let j = 1; j < artifact.revisions.length; j++) if (artifact.revisions[j - 1]!.record.revision >= artifact.revisions[j]!.record.revision) issue(["artifacts", i, "revisions"], "revisions must be ascending");
  }
  for (let i = 1; i < value.gateOutcomes.length; i++) if (value.gateOutcomes[i - 1]!.evidenceId > value.gateOutcomes[i]!.evidenceId) issue(["gateOutcomes"], "evidence ids must be sorted");
  const visit = (item: unknown, path: (string | number)[]): void => {
    if (typeof item === "string" && /^(?:http|sk-)/i.test(item)) issue(path, "URLs and credential-looking strings are forbidden");
    else if (Array.isArray(item)) item.forEach((entry, index) => visit(entry, [...path, index]));
    else if (item && typeof item === "object") for (const [key, entry] of Object.entries(item)) { if (/^(?:http|sk-)/i.test(key)) issue([...path, key], "URL or credential-looking key is forbidden"); visit(entry, [...path, key]); }
  };
  visit(value, []);
});
export type AuditExport = z.infer<typeof auditExportSchema>;
export function validateAuditExport(value: unknown): StudioValidationResult<AuditExport> { return validateWithZod(auditExportSchema, value); }
