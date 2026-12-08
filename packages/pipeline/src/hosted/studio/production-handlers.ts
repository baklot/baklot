/**
 * The decision of Shot review (L-PROD 3.5). One handler, id `escalation`, answers the two calls the stage can hold:
 *
 *  - an escalation, one shot at a time in plan order, for a shot that used its tries: the person chooses how it goes on,
 *    with one passkey, and the choice they were shown (with its ceiling) is recorded beside the challenge they sign;
 *  - the take round, while no confirmed judge decides the review gate: the person is the check, and one passkey accepts
 *    every take in the round or sends back the ones that carry a note.
 *
 * A model never decides either. The handler only prepares and records the person's call; applying a recorded outcome is the
 * driver's step.
 */
import type { StudioDecisionWritePreparation, StudioReviewVersionRecord } from "./review.ts";
import { studioCurrentVersion, readStudioReviewChallenge, type PreparedStudioDecision, type StudioReviewState } from "./review.ts";
import type { Json } from "../production-state.ts";
import { studioDigest, studioReviewConsumedPath, studioSubjectKey, type StudioPerson, type StudioRuntime } from "./contract.ts";
import { StudioAccessRefused } from "./access.ts";
import { nowOf, type StudioAddress } from "./controller-core.ts";
import { readStudioEscalationApplied } from "./applied-escalations.ts";
import {
  prepareStudioEscalationChoice, recordStudioEscalationConsent, studioEscalationChoices, studioEscalationChoicesDigest, studioEscalationConsentPath, studioEscalationRecordGuard,
  StudioEscalationRefused, type StudioEscalationChoice, type StudioEscalationConsent,
} from "./escalation.ts";
import { candidateAwaitsReview, readStudioProductionRead, type StudioProductionRead, type StudioProductionShotRead } from "./production-read.ts";
import { studioEscalationRoundStage, studioStillRoundStage, studioTakeRoundStage } from "./production-rounds.ts";
import { studioShotVideoSeconds } from "./production-starts.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { prepareStudioRoundCall, recordStudioRoundCall, studioRoundView, type StudioRoundStage } from "./rounds.ts";
import { StudioStageCallRefused, type StudioStageDecisionHandler } from "./stage-calls.ts";
import type { StudioReads } from "./views.ts";

const TAKE_ROUND_NOTE = "A person is the check here: this check has no confirmed examples yet. Accept approves every take in this round. To send one back, pin a note to it first.";
const STILL_ROUND_NOTE = "Accept approves every still in this round. To send one back, pin a note to it first.";
const ESCALATION_NOTE = "Choose how this shot goes on. Accepting a take that failed is not a choice.";
const NOTHING_OPEN = "Nothing is open for your call here yet.";

type Mode = { readonly kind: "escalation"; readonly shotId: string; readonly context: "still" | "take" } | { readonly kind: "take" } | null;

const readsOf = (rt: StudioRuntime): StudioReads => ({ release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: [] });

/** A refusal of the escalation engine is the stage call's refusal, so the route answers it with its own words. */
function asCallRefusal(error: unknown): never {
  if (error instanceof StudioEscalationRefused) throw new StudioStageCallRefused(error.code, error.message);
  throw error;
}

/** The shot's current escalation round has a decision that nothing more is owed on, or one that is waiting to be applied. */
async function escalationOwed(rt: StudioRuntime, address: StudioAddress, review: StudioReviewState, item: StudioProductionShotRead): Promise<boolean> {
  if (item.attempts === null || !item.attempts.escalation.required) return false;
  // Used tries stop more generation. A candidate that passed its checks and nobody sent back still waits for its round: no call is owed until it fails or is sent back.
  if (candidateAwaitsReview(review, item, item.attempts.escalation.stage ?? "take")) return false;
  const current = studioCurrentVersion(review, "escalation", { kind: "shot", shotId: item.shot.id });
  const decision = current?.decisions.at(-1);
  if (current === null || decision === undefined || decision.outcome === undefined) return true;
  if (decision.outcome.kind === "stop_shot" || decision.outcome.kind === "amend_contract") return false;
  // A choice that is not applied yet is the driver's to apply.
  if (await readStudioEscalationApplied(rt.db, address, decision.id) === null) return false;
  // A held still or licensed footage made a take, which waits for its checks and its round: the shot is owed a call again only once that take failed or is gone.
  if (!("model" in decision.outcome)) return !(item.transform?.decisionId === decision.id && item.transform.state === "in_flight");
  // A model choice that was applied and is used up again is owed anew.
  return true;
}

function openTakeItems(review: StudioReviewState, record: StudioReviewVersionRecord): number {
  return record.version.round?.items.filter((item) => review.head?.current[studioSubjectKey("take", { kind: "shot", shotId: item.shotId })] === record.version.version
    && !record.decisions.some((decision) => decision.subject.kind === "shot" && decision.subject.shotId === item.shotId)).length ?? 0;
}

async function modeOf(rt: StudioRuntime, address: StudioAddress, reads: StudioReads): Promise<{ readonly mode: Mode; readonly read: StudioProductionRead }> {
  const read = await readStudioProductionRead(rt, address, reads);
  for (const item of read.shots) {
    if (await escalationOwed(rt, address, read.view.review, item)) {
      return { mode: { kind: "escalation", shotId: item.shot.id, context: item.attempts?.escalation.stage ?? "take" }, read };
    }
  }
  if (read.view.review.versions.some((record) => record.version.stage === "take" && openTakeItems(read.view.review, record) > 0)) return { mode: { kind: "take" }, read };
  return { mode: null, read };
}

/** The exact subject and operation class the current escalation choice concerns. */
export async function studioEscalationPriceSubject(rt: StudioRuntime, address: StudioAddress, reads: StudioReads): Promise<{ readonly shotId: string; readonly context: "still" | "take"; readonly quantity: number } | null> {
  const { mode, read } = await modeOf(rt, address, reads);
  if (mode?.kind !== "escalation") return null;
  const shot = read.shots.find((item) => item.shot.id === mode.shotId)?.shot;
  if (shot === undefined) return null;
  return { shotId: mode.shotId, context: mode.context, quantity: mode.context === "take" ? studioShotVideoSeconds(shot) : 1 };
}

function headingOf(read: StudioProductionRead, shotId: string, context: "still" | "take"): string {
  const attempts = read.shots.find((item) => item.shot.id === shotId)?.attempts;
  if (context === "take") return `${shotId}: both takes failed their checks.`;
  return `${shotId}: its still was sent back ${attempts?.still.rejects.length ?? 0} times.`;
}

interface Shown {
  readonly round: StudioRoundStage;
  readonly roundView: Awaited<ReturnType<typeof studioRoundView>>;
  readonly choices: readonly StudioEscalationChoice[] | null;
  readonly viewDigest: string;
  readonly shotId: string | null;
}

async function shownOf(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, mode: NonNullable<Mode>, reads: StudioReads): Promise<Shown> {
  if (mode.kind === "take") {
    const round = studioTakeRoundStage([]);
    const roundView = await studioRoundView(rt, address, person, round, reads);
    return { round, roundView, choices: null, viewDigest: studioDigest({ mode: "take", round: roundView.viewDigest }), shotId: null };
  }
  // The choices and their ceilings are read first and bound into the round: the passkey's challenge covers what was shown.
  const choices = await studioEscalationChoices(rt, address, mode.shotId, reads);
  const choicesDigest = studioEscalationChoicesDigest(choices);
  const round = studioEscalationRoundStage(mode.shotId, choicesDigest);
  const roundView = await studioRoundView(rt, address, person, round, reads);
  return { round, roundView, choices, viewDigest: studioDigest({ mode: "escalation", shotId: mode.shotId, round: roundView.viewDigest, choices: choicesDigest }), shotId: mode.shotId };
}

export const escalationDecision: StudioStageDecisionHandler = {
  id: "escalation",

  async view(rt, address, person, reads) {
    const { mode, read } = await modeOf(rt, address, reads);
    if (mode === null) return { ready: false, why: NOTHING_OPEN, viewDigest: studioDigest({ mode: null, sequence: read.view.review.head?.sequence ?? null }), current: null };
    let shown: Shown;
    try {
      shown = await shownOf(rt, address, person, mode, reads);
    } catch (error) {
      if (error instanceof StudioEscalationRefused) return { ready: false, why: error.message, viewDigest: studioDigest({ mode: mode.kind, refused: error.code }), current: null };
      throw error;
    }
    return {
      ready: shown.roundView.ready, why: shown.roundView.why, viewDigest: shown.viewDigest, current: shown.roundView.current,
      heading: mode.kind === "escalation" ? headingOf(read, mode.shotId, mode.context) : null,
      note: mode.kind === "escalation" ? ESCALATION_NOTE : TAKE_ROUND_NOTE,
      choices: shown.choices,
    };
  },

  async prepare(rt, address, input): Promise<PreparedStudioDecision> {
    const reads = readsOf(rt);
    const { mode } = await modeOf(rt, address, reads);
    if (mode === null) throw new StudioStageCallRefused("not_ready", NOTHING_OPEN);
    let shown: Shown;
    try {
      shown = await shownOf(rt, address, input.person, mode, reads);
    } catch (error) {
      return asCallRefusal(error);
    }
    if (shown.viewDigest !== input.viewDigest) throw new StudioStageCallRefused("view_changed", "the stage changed while the call was prepared");
    try {
      if (mode.kind === "take") {
        if (input.choice !== undefined && input.choice !== null) throw new StudioStageCallRefused("invalid_body", "a take round has no choices");
        return await prepareStudioRoundCall(rt, address, shown.round, { person: input.person, viewDigest: shown.roundView.viewDigest, call: input.call, reason: input.reason });
      }
      if (input.choice === undefined || input.choice === null) throw new StudioStageCallRefused("invalid_body", "Choose how this shot goes on.");
      if (input.call !== "accept") throw new StudioStageCallRefused("invalid_body", "an escalation is decided by a choice");
      const selection = await prepareStudioEscalationChoice(rt, address, mode.shotId, input.choice, reads, studioEscalationChoicesDigest(shown.choices!));
      const prepared = await prepareStudioRoundCall(rt, address, shown.round, { person: input.person, viewDigest: shown.roundView.viewDigest, call: "accept", reason: null, outcome: selection.outcome });
      await recordStudioEscalationConsent(rt.db, address, { challengeId: prepared.challengeId, shotId: mode.shotId, selection });
      return prepared;
    } catch (error) {
      return asCallRefusal(error);
    }
  },

  async prepared(rt, address, challengeId) {
    const challenge = await readStudioReviewChallenge(rt.db, address, challengeId);
    const expires = challenge === null ? NaN : Date.parse(challenge.expiresAt);
    if (challenge === null || (challenge.challenge.stage !== "escalation" && challenge.challenge.stage !== "take")
      || !Number.isFinite(expires) || nowOf(rt) >= expires
      || await rt.db.get(studioReviewConsumedPath(address.accountId, address.productionId, challengeId)) !== null) return null;
    if (challenge.challenge.stage === "escalation") return { call: "accept" };
    return { call: challenge.challenge.vector?.some((item) => item.decision === "reject") ? "send_back" : "accept" };
  },

  async record(rt, address, input, options) {
    const challenge = await readStudioReviewChallenge(rt.db, address, input.challengeId);
    if (challenge === null) throw new StudioStageCallRefused("not_found", "no challenge of this actor has that id");
    let round: StudioRoundStage;
    if (challenge.challenge.stage === "take") round = studioTakeRoundStage([]);
    else if (challenge.challenge.stage === "escalation") {
      const shotId = challenge.subjectKeys.map((key) => /^escalation\|shot:(.+)$/.exec(key)?.[1]).find((id): id is string => id !== undefined);
      if (shotId === undefined) throw new StudioStageCallRefused("not_found", "the challenge names no shot");
      // The round is the one the call was prepared on: the choices and ceilings the person was shown are in its digest.
      const consent = await rt.db.get<StudioEscalationConsent>(studioEscalationConsentPath(address, input.challengeId));
      if (consent === null || consent.shotId !== shotId) throw new StudioStageCallRefused("not_found", "this call has no recorded choice");
      round = studioEscalationRoundStage(shotId, consent.choicesDigest);
    } else throw new StudioStageCallRefused("not_a_decision", "this stage decides escalations and take rounds");
    try {
      let recording = options;
      if (challenge.challenge.stage === "escalation") {
        // The choice and its ceiling are read again inside the transaction that spends the passkey: a cap that moved since the call was prepared refuses it, unspent.
        const shotId = round.subject.kind === "shot" ? round.subject.shotId : null;
        if (shotId === null) throw new StudioStageCallRefused("not_found", "the challenge names no shot");
        const guard = await studioEscalationRecordGuard(rt, address, { challengeId: input.challengeId, shotId, reads: readsOf(rt) });
        const outer = options.prepareWrites;
        const guarded: StudioDecisionWritePreparation = Object.assign(async (reader: Parameters<StudioDecisionWritePreparation>[0], decisions: Parameters<StudioDecisionWritePreparation>[1]) => {
          await guard(reader);
          return outer === undefined ? [] : outer(reader, decisions);
        }, outer?.stageId === undefined ? {} : { stageId: outer.stageId });
        recording = { ...options, prepareWrites: guarded };
      }
      return await recordStudioRoundCall(rt, address, round, { person: input.person, challengeId: input.challengeId, response: input.response as Json }, recording);
    } catch (error) {
      return asCallRefusal(error);
    }
  },
};

/**
 * The decision of Sources (L-PROD 3.1): the round of stills. One passkey accepts every still in the round or sends back the ones
 * that carry a note. The round is opened by the driver when every still is made and checked; the handler only prepares and
 * records the person's call.
 */
export const stillDecision: StudioStageDecisionHandler = {
  id: "still",

  async view(rt, address, person, reads) {
    let view: Awaited<ReturnType<typeof studioRoundView>>;
    try {
      view = await studioRoundView(rt, address, person, studioStillRoundStage([]), reads);
    } catch (error) {
      // A viewer who is not a person of the account cannot make this call; the page says so and the stage still reads.
      if (error instanceof StudioAccessRefused) return { ready: false, why: "You cannot make this call.", viewDigest: studioDigest({ refused: error.code }), current: null, heading: null, note: STILL_ROUND_NOTE, choices: null };
      throw error;
    }
    return { ready: view.ready, why: view.why, viewDigest: view.viewDigest, current: view.current, heading: null, note: STILL_ROUND_NOTE, choices: null };
  },

  async prepare(rt, address, input): Promise<PreparedStudioDecision> {
    if (input.choice !== undefined && input.choice !== null) throw new StudioStageCallRefused("invalid_body", "a still round has no choices");
    return prepareStudioRoundCall(rt, address, studioStillRoundStage([]), { person: input.person, viewDigest: input.viewDigest, call: input.call, reason: input.reason });
  },

  async prepared(rt, address, challengeId) {
    const challenge = await readStudioReviewChallenge(rt.db, address, challengeId);
    const expires = challenge === null ? NaN : Date.parse(challenge.expiresAt);
    if (challenge === null || challenge.challenge.stage !== "still" || !Number.isFinite(expires) || nowOf(rt) >= expires
      || await rt.db.get(studioReviewConsumedPath(address.accountId, address.productionId, challengeId)) !== null) return null;
    return { call: challenge.challenge.vector?.some((item) => item.decision === "reject") ? "send_back" : "accept" };
  },

  async record(rt, address, input, options) {
    const challenge = await readStudioReviewChallenge(rt.db, address, input.challengeId);
    if (challenge === null) throw new StudioStageCallRefused("not_found", "no challenge of this actor has that id");
    if (challenge.challenge.stage !== "still") throw new StudioStageCallRefused("not_a_decision", "this stage decides the round of stills");
    return recordStudioRoundCall(rt, address, studioStillRoundStage([]), { person: input.person, challengeId: input.challengeId, response: input.response as Json }, options);
  },
};
