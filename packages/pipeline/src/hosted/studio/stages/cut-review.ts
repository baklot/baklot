import { readStageAgentState } from "../agent-records.ts";
import { StudioAccessRefused } from "../access.ts";
import { studioDigest, studioReviewConsumedPath } from "../contract.ts";
import { openStudioCutReview } from "../controller.ts";
import { nowOf } from "../controller-core.ts";
import { cutLockReadiness } from "../editorial/readiness.ts";
import { editorialMeasurements } from "../editorial/measurements.ts";
import { readStudioReviewChallenge, type StudioDecisionWritePreparation } from "../review.ts";
import { prepareStudioRoundCall, recordStudioRoundCall, studioRoundView, type StudioRoundStage } from "../rounds.ts";
import { StudioStageCallRefused, type StudioStageDecisionHandler } from "../stage-calls.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { editorialMade, editorialReviewSource } from "./cut.ts";
import type { StudioStageModule } from "./generic.ts";

export const CUT_ROUND: StudioRoundStage = {
  stageId: "cut-review", humanStage: "cut", subject: { kind: "production" },
  open: openStudioCutReview, opensAtCall: true, reviewMedia: { stageId: "cut-review", artifactId: "edit-decision" },
};

export const decision: StudioStageDecisionHandler = {
  id: "cut-lock",
  async view(rt, address, person, reads) {
    const readiness = await cutLockReadiness(rt, address, person, reads);
    if (!readiness.ready) return { ready: false, why: readiness.why, viewDigest: studioDigest({ readiness, person }), current: null };
    try {
      const view = await studioRoundView(rt, address, person, CUT_ROUND, reads);
      return { ready: view.ready, why: view.why, viewDigest: view.viewDigest, current: view.current };
    } catch (error) {
      if (!(error instanceof StudioAccessRefused)) throw error;
      return { ready: false, why: "You are not asked to make this call.", viewDigest: studioDigest({ person, stage: "cut-review" }), current: null };
    }
  },
  async prepare(rt, address, input) {
    const readiness = await cutLockReadiness(rt, address, input.person, { release: rt.release ?? STUDIO_GATE_RELEASE, agentGrants: [] });
    if (!readiness.ready) throw new StudioStageCallRefused("not_ready", readiness.why ?? "The cut is not ready.");
    return prepareStudioRoundCall(rt, address, CUT_ROUND, { person: input.person, viewDigest: input.viewDigest, call: input.call, reason: input.reason });
  },
  async prepared(rt, address, challengeId) {
    const challenge = await readStudioReviewChallenge(rt.db, address, challengeId);
    const expires = challenge === null ? NaN : Date.parse(challenge.expiresAt);
    if (challenge === null || challenge.challenge.stage !== "cut"
      || (challenge.challenge.decision !== "approve" && challenge.challenge.decision !== "reject")
      || !Number.isFinite(expires) || nowOf(rt) >= expires
      || await rt.db.get(studioReviewConsumedPath(address.accountId, address.productionId, challengeId)) !== null) return null;
    return { call: challenge.challenge.decision === "approve" ? "accept" : "send_back" };
  },
  async record(rt, address, input, options) {
    const readiness = await cutLockReadiness(rt, address, input.person, { release: rt.release ?? STUDIO_GATE_RELEASE, agentGrants: [] });
    if (!readiness.ready) throw new StudioStageCallRefused("not_ready", readiness.why ?? "The cut is not ready.");
    const prepareWrites: StudioDecisionWritePreparation = Object.assign(async (reader: Parameters<StudioDecisionWritePreparation>[0], decisions: Parameters<StudioDecisionWritePreparation>[1]) => {
      const [cut, sound] = await Promise.all([readStageAgentState(reader, address, "cut"), readStageAgentState(reader, address, "sound-edit")]);
      if (cut.candidate?.state === "current" || sound.candidate?.state === "current") throw new StudioStageCallRefused("not_ready", "A new version is waiting for a call.");
      return options.prepareWrites ? options.prepareWrites(reader, decisions) : [];
    }, { stageId: options.prepareWrites?.stageId ?? "cut-review" as const });
    return recordStudioRoundCall(rt, address, CUT_ROUND, { person: input.person, challengeId: input.challengeId, response: input.response }, { verifier: options.verifier, prepareWrites });
  },
};

export const stage: StudioStageModule = {
  decision, made: editorialMade, reviewSource: editorialReviewSource, reviewSourceStateOnly: true, reviewSourceDeferred: true, measurements: editorialMeasurements,
};
