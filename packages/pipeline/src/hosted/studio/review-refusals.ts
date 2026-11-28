/**
 * A refused review decision, kept as history (08 section 8 row 1; W2-REVIEW).
 *
 * A passkey decision the review engine refuses as stale (the version it was prepared on is no longer current, or what it was
 * prepared on moved) writes no decision. The owner still needs to know that a call was attempted, so the refusal is kept at
 * `<production>/reviewRefusals/<id>` with a head at `<production>/reviewRefusals/head` (a refusal id is `refusal-` and 64 hex, so it is never `head`). A refusal is history and never
 * authority: nothing that judges a gate, a decision or a stage reads it, it does not consume the challenge, and it holds no
 * reason text, no passkey data and no payload beyond what was attempted. Only the owner's Notes & calls lists it.
 *
 * Only the engine's own typed refusal is kept, never a generic changed-view conflict. The write is its own transaction after
 * the refused one, pinned to the work epoch the challenge was prepared under (as the engine's record is), so a paused,
 * archived or resumed production keeps nothing. It never throws: a refusal that cannot be kept does not change what the
 * person is told.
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
import { readStudioReviewChallenge, StudioDecisionRefused } from "./review.ts";
import type { StudioReviewHead } from "./review-records.ts";

export const STUDIO_REVIEW_REFUSAL_FORMAT = "review-refusal-v1";
export const STUDIO_REVIEW_REFUSAL_HEAD_FORMAT = "review-refusal-head-v1";
/** The refusals a production keeps. Past it the head carries one sticky `overflowed` flag and later refusals write nothing. */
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
  /** Set once, by the first refusal past the cap. A head that is already set is never written again. */
  overflowed: z.boolean(),
}).strict().refine((head) => new Set(head.ids).size === head.ids.length, "a refusal is listed once");

export type StudioReviewRefusal = z.infer<typeof refusalSchema>;
export type StudioReviewRefusalHead = z.infer<typeof headSchema>;
export interface StudioReviewRefusals {
  readonly head: StudioReviewRefusalHead | null;
  /** In the order they were kept. */
  readonly refusals: readonly StudioReviewRefusal[];
}

const rootOf = (address: StudioAddress): string => hostedProductionPath(address.accountId, address.productionId);

/** The record of one refusal, and the head that lists them, under the production. Tests name the records a refusal wrote by these. */
export function studioReviewRefusalPath(address: StudioAddress, id: string): string {
  return `${rootOf(address)}/reviewRefusals/${id}`;
}
export function studioReviewRefusalHeadPath(address: StudioAddress): string {
  return `${rootOf(address)}/reviewRefusals/head`;
}

function parseStored<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const checked = schema.safeParse(value);
  if (!checked.success) throw new StateValueIntegrityError(`invalid studio ${what}`);
  return checked.data;
}

/** Every refusal of the production, read through any reader. An invalid record is an integrity error, never skipped. */
export async function readStudioReviewRefusals(reader: StudioReader, address: StudioAddress): Promise<StudioReviewRefusals> {
  const stored = await reader.get<unknown>(studioReviewRefusalHeadPath(address));
  if (stored === null) return { head: null, refusals: [] };
  const head = parseStored(headSchema, stored, "review refusal head");
  if (head.productionId !== address.productionId) throw new StateValueIntegrityError("invalid studio review refusal head");
  const refusals: StudioReviewRefusal[] = [];
  for (const id of head.ids) {
    const refusal = parseStored(refusalSchema, await reader.get<unknown>(studioReviewRefusalPath(address, id)), "review refusal");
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
 * Keeps the review engine's own stale refusal of a call as history: a typed `StudioDecisionRefused` whose code is
 * `version_superseded` (the challenge's version is no longer current for a subject it names) or `binding_moved` (what the
 * decision was prepared on moved). Any other refusal, whatever code it carries (a changed view, a candidate that does not
 * match, a bad assertion), is not a stale decision attempt and is not kept. The challenge must be the actor's, unconsumed and
 * prepared under the work epoch that is active, as the engine's own record requires, so a paused, archived or resumed
 * production keeps nothing. Repeating a refusal leaves one record; past the cap one flag is set and later refusals write
 * nothing at all. It never throws.
 */
export async function recordStaleDecisionRefusal(rt: Pick<StudioRuntime, "db" | "clock">, address: StudioAddress,
  input: { readonly challengeId: string; readonly actor: Principal; readonly error: unknown }): Promise<void> {
  const refused = input.error;
  if (!(refused instanceof StudioDecisionRefused) || (refused.code !== "version_superseded" && refused.code !== "binding_moved")) return;
  const code = refused.code;
  try {
    const at = iso(nowOf(rt));
    await rt.db.transaction(async (tx) => {
      const challenge = await readStudioReviewChallenge(tx, address, input.challengeId);
      if (challenge === null || canonicalStateJson(challenge.actor) !== canonicalStateJson(input.actor)) return;
      // A historical challenge names no epoch and cannot authorize a decision, so there is nothing to pin its history to.
      if (challenge.preparedWorkEpoch === undefined) return;
      await assertStudioWorkActive(tx, address, challenge.preparedWorkEpoch.epoch);
      if ((await tx.get(studioReviewConsumedPath(address.accountId, address.productionId, input.challengeId))) !== null) return;
      const head = await tx.get<StudioReviewHead>(studioReviewHeadPath(address.accountId, address.productionId));
      if (head === null || head.format !== STUDIO_REVIEW_HEAD_FORMAT) return;
      const current = Object.fromEntries(challenge.subjectKeys.map((key) => [key, head.current[key] ?? null]));
      // The engine found the version superseded; the head must not contradict it.
      if (code === "version_superseded" && !challenge.subjectKeys.some((key) => current[key] !== challenge.challenge.version)) return;
      const id = `refusal-${studioDigest({ challengeId: input.challengeId, code }).slice("sha256:".length)}`;
      if ((await tx.get(studioReviewRefusalPath(address, id))) !== null) return;
      const stored = await tx.get<unknown>(studioReviewRefusalHeadPath(address));
      const kept = stored === null
        ? { format: STUDIO_REVIEW_REFUSAL_HEAD_FORMAT, productionId: address.productionId, ids: [], overflowed: false } satisfies StudioReviewRefusalHead
        : parseStored(headSchema, stored, "review refusal head");
      if (kept.ids.length >= STUDIO_REVIEW_REFUSAL_LIMIT) {
        if (!kept.overflowed) tx.set(studioReviewRefusalHeadPath(address), { ...kept, overflowed: true });
        return;
      }
      const refusal: StudioReviewRefusal = {
        format: STUDIO_REVIEW_REFUSAL_FORMAT, id, productionId: address.productionId, stage: challenge.challenge.stage,
        version: challenge.challenge.version, subjectKeys: [...challenge.subjectKeys], current, actor: input.actor,
        attempted: attemptOf(challenge.challenge), code, challengeId: input.challengeId, at, authority: "none",
      };
      tx.create(studioReviewRefusalPath(address, id), parseStored(refusalSchema, refusal, "review refusal"));
      tx.set(studioReviewRefusalHeadPath(address), { ...kept, ids: [...kept.ids, id] });
    });
  } catch (error) {
    console.error("Studio refused decision was not recorded", error instanceof Error ? error.name : typeof error);
  }
}
