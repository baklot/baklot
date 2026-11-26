/**
 * What a person's act covers (L-PROD). A step that ended held or unsent is retried only by an act whose call, decision or Try again
 * names that shot and that kind of spend: the same words the page showed before the act. A Sources still decision covers the shots
 * it judged (Approve starts that shot's take, Reject its new still); a Takes or Shot review send back starts the noted takes; a model
 * chosen on an escalation starts that shot's still or take; and the person's own Try again (`retry`) names one shot's held still or
 * take, which no round can name while the shot has no still or no take to judge. Accepting Takes reads takes and starts no video.
 * Finished work, an agent request and a call on any other stage cover nothing.
 *
 * An act covers one try of each step it names. The attempt a generation records carries the digest of the act it ran under (`by`), so a
 * step that any attempt of its history ran under this act has used it (`studioActUsedOnStep`), and only a new act covers the next try. The
 * queue also spends the act in the transaction that writes the generation, in a use record, so two deliveries that read the step before
 * either finished it cannot both try it, and admission holds an action that does not hold its act's use.
 *
 * Read from the durable call, its notes, the recorded decisions and the retry record, so the driver (which queues the retry) and
 * admission (which spends on it) ask the same question of the same records. Admission is on a technique's import closure, which the
 * release data digests and may not reach (gate-release.ts), so this module reads the records by their paths and imports neither the
 * stage calls nor the anchors module; `production-review.test.ts` pins its paths and its shot rule to those modules'.
 */
import type { CreativeStation } from "../../../../core/src/studio/common.ts";
import type { StageNoteAnchor } from "../../../../core/src/studio/stage-note.ts";
import { hostedProductionPath } from "../production-state.ts";
import { readStudioEscalationApplied } from "./applied-escalations.ts";
import { shotUnit, studioDigest, type StudioAttempt, type StudioGenerationAuthority, type StudioRunValue } from "./contract.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import type { StudioReviewState } from "./review.ts";

export const coverageKey = (shotId: string, kind: "still" | "take"): string => `${shotId}:${kind}`;

const CALL_ID = /^call_[A-Za-z0-9_-]{1,123}$/;
const NOTE_ID = /^note_[A-Za-z0-9_-]{1,123}$/;
const RETRY_ID = /^retry_[a-f0-9]{32}$/;

/** Where a stage's calls and notes are kept (stage-calls.ts: studioStageCallPath, studioStageNotePath), and where a Try again is kept. */
export const studioActPaths = {
  call: (address: StudioAddress, stageId: string, callId: string): string => `${hostedProductionPath(address.accountId, address.productionId)}/stageCalls/${stageId}/records/${callId}`,
  note: (address: StudioAddress, stageId: string, noteId: string): string => `${hostedProductionPath(address.accountId, address.productionId)}/stageNotes/${stageId}/records/${noteId}`,
  retry: (address: StudioAddress, retryId: string): string => `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/retries/${retryId}`,
  /** The use of one act on one step: the same act on the same shot and kind is the same key. */
  use: (address: StudioAddress, act: StudioGenerationAuthority, shotId: string, kind: "still" | "take"): string =>
    `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/uses/${studioDigest({ act: studioDigest(act), shotId, kind }).slice("sha256:".length)}`,
} as const;

/** The shot a note is pinned to (anchors.ts: studioAnchorShot). */
export function studioActAnchorShot(anchor: StageNoteAnchor): string | null {
  switch (anchor.kind) {
    case "timeline": return anchor.item;
    case "frame": case "time": return anchor.sourceShotId ?? null;
    case "region": return anchor.artifact?.artifactId.split("/")[1] ?? null;
    case "object": return anchor.objectId;
    case "line": return null;
  }
}

/** The stages a Try again is pressed on, and the step each retries: Sources makes the stills, Takes the takes. */
export const STUDIO_RETRY_STAGES = { sources: "still", takes: "take" } as const;
export type StudioRetryStage = keyof typeof STUDIO_RETRY_STAGES;

export const STUDIO_RETRY_FORMAT = "studio-retry-v1";

/**
 * A person's Try again on one held step, as it is kept. The id is derived from the hold the person saw and from the inputs the step would
 * run under, so a new hold, or a replan that moved the shot's inputs, is a new retry: a press the person made before the inputs changed
 * retries nothing the person has not seen.
 */
export interface StudioRetryRecord {
  readonly format: typeof STUDIO_RETRY_FORMAT;
  readonly id: string;
  readonly productionId: string;
  readonly stageId: StudioRetryStage;
  readonly shotId: string;
  readonly kind: "still" | "take";
  /** When the held attempt the person saw ended, and how many attempts of this kind the run held then. */
  readonly heldAt: string;
  readonly tries: number;
  /** The input digest of the step's context when the person pressed: what a retry would run under, as the page showed it. */
  readonly inputDigest: string;
  readonly actor: { readonly kind: "person"; readonly accountId: string };
  readonly createdAt: string;
}

/** The shot's newest still or take attempt, and how many of that kind the run holds. */
export function studioLastAttempt(run: StudioRunValue, shotId: string, kind: "still" | "take"): { readonly attempt: StudioAttempt; readonly tries: number } | null {
  const unitId = shotUnit(shotId).id;
  const attempts = (run.attempts ?? []).filter((item) => item.unitId === unitId && item.kind === kind);
  const attempt = attempts.at(-1);
  return attempt === undefined ? null : { attempt, tries: attempts.length };
}

/** A step is held when its newest attempt ended held or unsent: nothing was charged, and only an act that covers it tries it again. */
export const studioAttemptHeld = (attempt: StudioAttempt): boolean => attempt.outcome === "held" || attempt.outcome === "not_submitted";

/**
 * The Try again a page offers for a shot's held step: the stage it is pressed on and the id of the hold shown, or null while that step is
 * not held or its inputs do not resolve. `inputDigest` is the digest of the step's current input context, so the id names what a retry
 * would run under as well as the hold.
 */
export function studioRetryOffer(run: StudioRunValue, shotId: string, kind: "still" | "take", inputDigest: string | null): { readonly stageId: StudioRetryStage; readonly retryId: string } | null {
  const held = studioLastAttempt(run, shotId, kind);
  if (held === null || !studioAttemptHeld(held.attempt) || inputDigest === null) return null;
  const stageId: StudioRetryStage = kind === "still" ? "sources" : "takes";
  return { stageId, retryId: studioRetryId({ stageId, shotId, kind, heldAt: held.attempt.at, tries: held.tries, inputDigest }) };
}

/**
 * Whether this attempt ran under this act: the one try an act covers is spent. The journal delivers at least once, so the same call,
 * decision or Try again delivered again, or carried through the completions of its generations, covers a step it already tried no more.
 */
export const studioActUsed = (attempt: StudioAttempt, act: StudioGenerationAuthority): boolean => attempt.by !== undefined && attempt.by === studioDigest(act);

/**
 * Whether this act made ANY attempt of the shot's step, not only the newest. A completion an earlier act carried can arrive after a newer
 * act has tried the step again and ended held; the newest attempt then names the newer act, and the earlier act must not cover the step a
 * second time.
 */
export function studioActUsedOnStep(run: StudioRunValue, shotId: string, kind: "still" | "take", act: StudioGenerationAuthority): boolean {
  const unitId = shotUnit(shotId).id;
  return (run.attempts ?? []).some((item) => item.unitId === unitId && item.kind === kind && studioActUsed(item, act));
}

/**
 * Whether a Try again names the hold the run is in now, under the inputs the step would run under now: a retry covers the hold the person
 * saw with the inputs the person saw, never a later hold and never inputs a replan has moved. Any other act names no hold.
 */
export function studioRetryNamesHold(act: StudioGenerationAuthority, run: StudioRunValue, shotId: string, kind: "still" | "take", inputDigest: string | null): boolean {
  return act.kind !== "retry" || studioRetryOffer(run, shotId, kind, inputDigest)?.retryId === act.retryId;
}

/** The id of a Try again on this held step under these inputs: the same hold and inputs are the same retry, so a repeated press records and delivers it once. */
export function studioRetryId(input: { readonly stageId: StudioRetryStage; readonly shotId: string; readonly kind: "still" | "take"; readonly heldAt: string; readonly tries: number; readonly inputDigest: string }): string {
  return `retry_${studioDigest(input).slice("sha256:".length, "sha256:".length + 32)}`;
}

/** The retry record at an id, or null when it is missing or does not read as written. */
export function studioRetryRecordOf(value: unknown, address: StudioAddress, retryId: string): StudioRetryRecord | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Partial<Record<keyof StudioRetryRecord, unknown>>;
  const stage = record.stageId;
  if (record.format !== STUDIO_RETRY_FORMAT || record.id !== retryId || record.productionId !== address.productionId) return null;
  if (typeof stage !== "string" || !Object.hasOwn(STUDIO_RETRY_STAGES, stage) || record.kind !== STUDIO_RETRY_STAGES[stage as StudioRetryStage]) return null;
  if (typeof record.shotId !== "string" || record.shotId.length === 0 || typeof record.heldAt !== "string" || !Number.isSafeInteger(record.tries) || typeof record.inputDigest !== "string") return null;
  return value as StudioRetryRecord;
}

/** A person's own act: a call, a decision or a Try again. Only these can cover a held step: finished work and an agent request cover nothing. */
export const studioPersonsAct = (act: StudioGenerationAuthority): boolean => act.kind === "stage_call" || act.kind === "decision" || act.kind === "retry";

export const STUDIO_ACT_USE_FORMAT = "studio-act-use-v1";

/** The record that an act has tried one step. It is written in the transaction that queues the generation that tries it. */
export interface StudioActUseRecord {
  readonly format: typeof STUDIO_ACT_USE_FORMAT;
  readonly productionId: string;
  readonly shotId: string;
  readonly kind: "still" | "take";
  /** The digest of the act, as an attempt records it in `by`. */
  readonly act: string;
  /** The generation that tried the step under this act. */
  readonly actionId: string;
  readonly at: string;
}

/** The use record at a path, or null when it is missing or does not read as written for this act and step. */
export function studioActUseOf(value: unknown, address: StudioAddress, act: StudioGenerationAuthority, shotId: string, kind: "still" | "take"): StudioActUseRecord | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Partial<Record<keyof StudioActUseRecord, unknown>>;
  if (record.format !== STUDIO_ACT_USE_FORMAT || record.productionId !== address.productionId || record.shotId !== shotId || record.kind !== kind || record.act !== studioDigest(act)) return null;
  if (typeof record.actionId !== "string" || record.actionId.length === 0 || typeof record.at !== "string") return null;
  return value as StudioActUseRecord;
}

interface RecordedCall { readonly id?: unknown; readonly stageId?: unknown; readonly call?: unknown; readonly noteIds?: unknown }
interface RecordedNote { readonly id?: unknown; readonly anchor?: StageNoteAnchor | null }

/** The `<shot>:<still|take>` keys the act covers. A record that is missing or does not read as written covers nothing. */
export async function studioActCoverage(db: StudioReader, address: StudioAddress, review: StudioReviewState, act: StudioGenerationAuthority): Promise<ReadonlySet<string>> {
  const covered = new Set<string>();
  if (act.kind === "decision") {
    const ids = new Set(act.decisionIds);
    for (const record of review.versions) {
      for (const decision of record.decisions) {
        if (!ids.has(decision.id) || decision.subject.kind !== "shot") continue;
        const shotId = decision.subject.shotId;
        if (decision.stage === "still") covered.add(coverageKey(shotId, decision.decision === "reject" ? "still" : "take"));
        else if (decision.stage === "take" && decision.decision === "reject") covered.add(coverageKey(shotId, "take"));
        else if (decision.stage === "escalation" && decision.outcome?.kind === "execute_substitution" && "model" in decision.outcome) {
          const applied = await readStudioEscalationApplied(db, address, decision.id);
          if (applied !== null) covered.add(coverageKey(shotId, applied.context));
        }
      }
    }
    return covered;
  }
  if (act.kind === "retry") {
    if (!RETRY_ID.test(act.retryId)) return covered;
    const record = studioRetryRecordOf(await db.get<unknown>(studioActPaths.retry(address, act.retryId)), address, act.retryId);
    if (record !== null && record.stageId === act.stageId) covered.add(coverageKey(record.shotId, record.kind));
    return covered;
  }
  if (act.kind !== "stage_call" || !CALL_ID.test(act.callId)) return covered;
  // Sources is a decision stage, so its round is covered by the decisions above, never by a call.
  const stageId = act.stageId as CreativeStation;
  if (stageId !== "takes" && stageId !== "shot-review") return covered;
  const call = await db.get<RecordedCall>(studioActPaths.call(address, stageId, act.callId));
  if (call === null || call.id !== act.callId || call.stageId !== stageId || call.call !== "send_back" || !Array.isArray(call.noteIds)) return covered;
  for (const noteId of call.noteIds) {
    if (typeof noteId !== "string" || !NOTE_ID.test(noteId)) continue;
    const note = await db.get<RecordedNote>(studioActPaths.note(address, stageId, noteId));
    const shotId = note === null || note.id !== noteId || note.anchor == null ? null : studioActAnchorShot(note.anchor);
    if (shotId !== null) covered.add(coverageKey(shotId, "take"));
  }
  return covered;
}
