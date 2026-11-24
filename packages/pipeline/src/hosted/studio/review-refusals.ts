/**
 * A refused review decision, kept as history (08 section 8 row 1; W2-REVIEW).
 *
 * A passkey decision prepared on a version that has since been replaced is refused and writes no decision. The owner still
 * needs to know that a call was attempted, so the refusal is kept at `<production>/reviewRefusals/<id>` with a head at
 * `<production>/reviewRefusalHead`. A refusal is history and never authority: nothing that judges a gate, a decision or a
 * stage reads it, it does not consume the challenge, and it holds no reason text, no passkey data and no payload beyond
 * what was attempted. Only the owner's Notes & calls lists it.
 *
 * The write is its own transaction after the refused one, behind the work fence, so a paused or archived production records
 * nothing. It never throws: a refusal that cannot be kept does not change what the person is told.
 */
import { z } from "zod";
import { decisionValueSchema, humanStageSchema, positiveIntegerSchema, principalSchema, type Principal } from "../../../../core/src/studio/common.ts";
import type { StudioReviewChallenge } from "../../../../core/src/studio/review.ts";
import { hostedProductionPath } from "../production-state.ts";
import { canonicalStateJson, StateValueIntegrityError } from "../state-values.ts";
import { studioDigest, studioReviewConsumedPath, studioReviewHeadPath, type StudioRuntime } from "./contract.ts";
import { iso, nowOf, type StudioAddress, type StudioReader } from "./controller-core.ts";
import { STUDIO_REVIEW_HEAD_FORMAT } from "./kind.ts";
import { assertStudioWorkActive } from "./resume-hold.ts";
import { readStudioReviewChallenge } from "./review.ts";
import type { StudioReviewHead } from "./review-records.ts";

export const STUDIO_REVIEW_REFUSAL_FORMAT = "review-refusal-v1";
export const STUDIO_REVIEW_REFUSAL_HEAD_FORMAT = "review-refusal-head-v1";
/** The refusals a production keeps. Later ones are counted in the head's `omitted` and not written. */
export const STUDIO_REVIEW_REFUSAL_LIMIT = 200;

const idSchema = z.string().regex(/^refusal-[a-f0-9]{64}$/);
const attemptedSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("decision"), value: decisionValueSchema }).strict(),
  z.object({ kind: z.literal("vector"), shots: positiveIntegerSchema }).strict(),
  z.object({ kind: z.literal("outcome") }).strict(),
]);
const refusalSchema = z.object({
  format: z.literal(STUDIO_REVIEW_REFUSAL_FORMAT),
  id: idSchema,
  productionId: z.string().min(1),
  stage: humanStageSchema,
  /** The version the call was prepared on. */
  version: positiveIntegerSchema,
  subjectKeys: z.array(z.string().min(1)).min(1),
  /** The version current for each subject key when the call was refused, null when the key has none. */
  current: z.record(z.string(), positiveIntegerSchema.nullable()),
  actor: principalSchema,
  attempted: attemptedSchema,
  code: z.enum(["version_superseded", "binding_moved"]),
  challengeId: z.string().min(1),
  at: z.string().datetime(),
  authority: z.literal("none"),
}).strict();
const headSchema = z.object({
  format: z.literal(STUDIO_REVIEW_REFUSAL_HEAD_FORMAT),
  productionId: z.string().min(1),
  ids: z.array(idSchema).max(STUDIO_REVIEW_REFUSAL_LIMIT),
  omitted: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).strict().refine((head) => new Set(head.ids).size === head.ids.length, "a refusal is listed once");

export type StudioReviewRefusal = z.infer<typeof refusalSchema>;
export type StudioReviewRefusalHead = z.infer<typeof headSchema>;
export interface StudioReviewRefusals {
  readonly head: StudioReviewRefusalHead | null;
  /** In the order they were kept. */
  readonly refusals: readonly StudioReviewRefusal[];
}

const rootOf = (address: StudioAddress): string => hostedProductionPath(address.accountId, address.productionId);

function parseStored<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const checked = schema.safeParse(value);
  if (!checked.success) throw new StateValueIntegrityError(`invalid studio ${what}`);
  return checked.data;
}

/** Every refusal of the production, read through any reader. An invalid record is an integrity error, never skipped. */
export async function readStudioReviewRefusals(reader: StudioReader, address: StudioAddress): Promise<StudioReviewRefusals> {
  const stored = await reader.get<unknown>(`${rootOf(address)}/reviewRefusalHead`);
  if (stored === null) return { head: null, refusals: [] };
  const head = parseStored(headSchema, stored, "review refusal head");
  if (head.productionId !== address.productionId) throw new StateValueIntegrityError("invalid studio review refusal head");
  const refusals: StudioReviewRefusal[] = [];
  for (const id of head.ids) {
    const refusal = parseStored(refusalSchema, await reader.get<unknown>(`${rootOf(address)}/reviewRefusals/${id}`), "review refusal");
    if (refusal.id !== id || refusal.productionId !== address.productionId) throw new StateValueIntegrityError("invalid studio review refusal");
    refusals.push(refusal);
  }
  return { head, refusals };
}

function attemptOf(challenge: StudioReviewChallenge): StudioReviewRefusal["attempted"] {
  if (challenge.decision !== undefined) return { kind: "decision", value: challenge.decision };
  if (challenge.vector !== undefined) return { kind: "vector", shots: challenge.vector.length };
  return { kind: "outcome" };
}

/**
 * Keeps the refusal of `input.error` as history when it is a stale call: the challenge is the actor's, still unconsumed, and
 * its version is no longer current for a subject it names (`version_superseded`), or the error says its binding moved
 * (`binding_moved`). Any other refusal, a call that is still current, a paused or archived production and a challenge that
 * is not the actor's record nothing. Repeating the same refusal leaves one record. It never throws.
 */
export async function recordStaleDecisionRefusal(rt: Pick<StudioRuntime, "db" | "clock">, address: StudioAddress,
  input: { readonly challengeId: string; readonly actor: Principal; readonly error: unknown }): Promise<void> {
  const code = input.error instanceof Error ? Reflect.get(input.error, "code") : undefined;
  if (code !== "version_superseded" && code !== "binding_moved" && code !== "view_changed") return;
  try {
    const at = iso(nowOf(rt));
    await rt.db.transaction(async (tx) => {
      await assertStudioWorkActive(tx, address);
      const challenge = await readStudioReviewChallenge(tx, address, input.challengeId);
      if (challenge === null || canonicalStateJson(challenge.actor) !== canonicalStateJson(input.actor)) return;
      if ((await tx.get(studioReviewConsumedPath(address.accountId, address.productionId, input.challengeId))) !== null) return;
      const head = await tx.get<StudioReviewHead>(studioReviewHeadPath(address.accountId, address.productionId));
      if (head === null || head.format !== STUDIO_REVIEW_HEAD_FORMAT) return;
      const current = Object.fromEntries(challenge.subjectKeys.map((key) => [key, head.current[key] ?? null]));
      const reason = challenge.subjectKeys.some((key) => current[key] !== challenge.challenge.version) ? "version_superseded"
        : code === "binding_moved" ? "binding_moved" : null;
      if (reason === null) return;
      const id = `refusal-${studioDigest({ challengeId: input.challengeId, code: reason }).slice("sha256:".length)}`;
      if ((await tx.get(`${rootOf(address)}/reviewRefusals/${id}`)) !== null) return;
      const stored = await tx.get<unknown>(`${rootOf(address)}/reviewRefusalHead`);
      const kept = stored === null
        ? { format: STUDIO_REVIEW_REFUSAL_HEAD_FORMAT, productionId: address.productionId, ids: [], omitted: 0 } satisfies StudioReviewRefusalHead
        : parseStored(headSchema, stored, "review refusal head");
      if (kept.ids.length >= STUDIO_REVIEW_REFUSAL_LIMIT) {
        tx.set(`${rootOf(address)}/reviewRefusalHead`, { ...kept, omitted: kept.omitted + 1 });
        return;
      }
      const refusal: StudioReviewRefusal = {
        format: STUDIO_REVIEW_REFUSAL_FORMAT, id, productionId: address.productionId, stage: challenge.challenge.stage,
        version: challenge.challenge.version, subjectKeys: [...challenge.subjectKeys], current, actor: input.actor,
        attempted: attemptOf(challenge.challenge), code: reason, challengeId: input.challengeId, at, authority: "none",
      };
      tx.create(`${rootOf(address)}/reviewRefusals/${id}`, parseStored(refusalSchema, refusal, "review refusal"));
      tx.set(`${rootOf(address)}/reviewRefusalHead`, { ...kept, ids: [...kept.ids, id] });
    });
  } catch (error) {
    console.error("Studio refused decision was not recorded", error instanceof Error ? error.name : typeof error);
  }
}
