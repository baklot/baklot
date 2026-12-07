import { z } from "zod";
import type { Json } from "../../../production-state.ts";
import { studioDigest } from "../../contract.ts";

/**
 * How a model reads one instrument's judged checks (#279). A judge is confirmed on its instructions, so the instructions are
 * part of what the release binds: `studioJudgedReadDigest` is the `instructionsDigest` of the judge a confirmation records,
 * and a read whose digest is any other is refused before a model is asked. The answer is fixed here, so a confirmation run
 * and a gate run read one shape. A verdict read lets the model decide: it answers with a verdict for every requested check,
 * with reason codes taken from the read's own list. A classified read keeps the decision in code: the model only says what
 * it sees, in the answer schema the read carries, and `classify` turns that answer into each check's result.
 */
export interface StudioJudgedRead {
 /** What the model is told. Changing a word of it makes a new judge, which has to be confirmed again. */
 readonly instructions: string;
 /** The reason codes a failing check may name. The answer may name no other. */
 readonly reasons: readonly string[];
 /** The most the model may write. */
 readonly maxOutputTokens: number;
 /** Present when the model classifies and code decides (picture-reads.ts). Absent: the model answers with the verdicts themselves. */
 readonly classified?: StudioClassifiedAnswer;
}

/** One check's result from a classified answer, before the port attaches what it measured. */
export type StudioClassifiedVerdict = {
 readonly check: string;
 readonly result: "pass" | "fail" | "held";
 readonly reasons: readonly string[];
 readonly values: Readonly<Record<string, string | number>>;
};

/** What a classified read asks the model, and how its answer becomes results. */
export interface StudioClassifiedAnswer {
 /** JSON Schema (2020-12) of the answer. A confirmed digest binds it. */
 readonly answerSchema: Json;
 /** What the model is asked about this subject, from the subject's input. Null when the input is not one this read takes: nothing is asked. */
 readonly question: (input: Json) => string | null;
 /** The results of the requested checks for a schema-valid answer, or why the answer cannot be read. */
 readonly classify: (answer: Json, input: Json, checks: readonly string[]) => readonly StudioClassifiedVerdict[] | { readonly unavailable: string };
}

const CODE = /^[a-z][a-z0-9_]*$/;
const MAX_REASONS = 8;

/** The digest a confirmed judge carries for this read. The order of the reason codes does not change it. A classified read binds its answer schema too. */
export function studioJudgedReadDigest(read: StudioJudgedRead): string {
 return studioDigest({
  format: "studio-judged-read-v1", instructions: read.instructions, reasons: [...read.reasons].sort(),
  ...(read.classified === undefined ? {} : { answerSchema: read.classified.answerSchema }),
 });
}

/** Whether the read can be asked at all: instructions to give, and reason codes a failure can name. */
export function studioJudgedReadValid(read: StudioJudgedRead): boolean {
 return read.instructions.trim() !== "" && read.reasons.length > 0
  && new Set(read.reasons).size === read.reasons.length && read.reasons.every((reason) => CODE.test(reason))
  && Number.isSafeInteger(read.maxOutputTokens) && read.maxOutputTokens >= 1 && read.maxOutputTokens <= 16384;
}

/** The schema the model answers to: a classified read's own, or one verdict per check, each a pass or a fail with its reason codes. */
export function studioJudgedAnswerSchema(checks: readonly string[], read: StudioJudgedRead): Json {
 if (read.classified !== undefined) return read.classified.answerSchema;
 return {
  type: "object", additionalProperties: false, required: ["checks"],
  properties: {
   checks: {
    type: "array",
    items: {
     type: "object", additionalProperties: false, required: ["check", "result", "reasons"],
     properties: {
      check: { type: "string", enum: [...checks] },
      result: { type: "string", enum: ["pass", "fail"] },
      reasons: { type: "array", items: { type: "string", enum: [...read.reasons] } },
     },
    },
   },
  },
 };
}

export type StudioJudgedVerdict = { readonly check: string; readonly result: "pass" | "fail"; readonly reasons: readonly string[] };

const answerSchema = z.object({
 checks: z.array(z.object({ check: z.string(), result: z.enum(["pass", "fail"]), reasons: z.array(z.string()).max(MAX_REASONS) }).strict()),
}).strict();

/**
 * The verdicts of an answer, in the order the checks were asked, or null when the answer is not a complete reading of them:
 * a check missing, named twice or not asked for, a reason the read does not list, a pass that names a reason, or a fail that
 * names none.
 */
export function studioJudgedVerdicts(answer: unknown, checks: readonly string[], read: StudioJudgedRead): readonly StudioJudgedVerdict[] | null {
 const parsed = answerSchema.safeParse(answer);
 if (!parsed.success) return null;
 const verdicts = parsed.data.checks;
 if (verdicts.length !== checks.length || new Set(verdicts.map((verdict) => verdict.check)).size !== verdicts.length) return null;
 if (verdicts.some((verdict) => !checks.includes(verdict.check) || verdict.reasons.some((reason) => !read.reasons.includes(reason)) || (verdict.result === "pass") !== (verdict.reasons.length === 0))) return null;
 return checks.map((check) => verdicts.find((verdict) => verdict.check === check)!);
}
