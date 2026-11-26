import { readStudioArtifact } from "../artifact-store.ts";
import { StudioAccessRefused } from "../access.ts";
import { studioDigest, studioReviewConsumedPath } from "../contract.ts";
import { nowOf } from "../controller-core.ts";
import { readStudioReviewChallenge } from "../review.ts";
import { studioPlayerMade, type StudioReviewRuntime } from "../review-media.ts";
import { prepareStudioRoundCall, recordStudioRoundCall, studioRoundView } from "../rounds.ts";
import { SCREENING_ROUND } from "../screening.ts";
import type { StudioStageDecisionHandler } from "../stage-calls.ts";
import { studioNothingMade, type StudioMadeBy } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

/**
 * The screening call (X2): one subject, the production, decided on L-F's round helpers. Who may decide is the live policy's
 * answer (`studioEligibility` for the `screening` human stage): a screener who is neither the owner nor an approver. The
 * owner's view says who can make the call and links the invitation; a person who may not screen is refused as not found.
 */
export const decision: StudioStageDecisionHandler = {
  id: "screening",
  async view(rt, address, person, reads) {
    try {
      const view = await studioRoundView(rt, address, person, SCREENING_ROUND, reads);
      return { ready: view.ready, why: view.why, viewDigest: view.viewDigest, current: view.current, invite: view.invite };
    } catch (error) {
      // A viewer who holds no access to this production is not asked to make the call. The page must still read; the call
      // itself stays refused where it is prepared and recorded.
      if (!(error instanceof StudioAccessRefused)) throw error;
      return { ready: false, why: "You are not asked to make this call.", viewDigest: studioDigest({ screening: "not asked", person }), current: null, invite: null };
    }
  },
  prepare(rt, address, input) {
    return prepareStudioRoundCall(rt, address, SCREENING_ROUND, { person: input.person, viewDigest: input.viewDigest, call: input.call, reason: input.reason });
  },
  async prepared(rt, address, challengeId) {
    const challenge = await readStudioReviewChallenge(rt.db, address, challengeId);
    const expires = challenge === null ? NaN : Date.parse(challenge.expiresAt);
    if (challenge === null || challenge.challenge.stage !== "screening"
      || (challenge.challenge.decision !== "approve" && challenge.challenge.decision !== "reject")
      || !Number.isFinite(expires) || nowOf(rt) >= expires
      || await rt.db.get(studioReviewConsumedPath(address.accountId, address.productionId, challengeId)) !== null) return null;
    return { call: challenge.challenge.decision === "approve" ? "accept" : "send_back" };
  },
  record(rt, address, input, options) {
    return recordStudioRoundCall(rt, address, SCREENING_ROUND, { person: input.person, challengeId: input.challengeId, response: input.response }, {
      verifier: options.verifier, ...(options.prepareWrites === undefined ? {} : { prepareWrites: options.prepareWrites }),
    });
  },
};

/** The page shows the current animatic from frame 0, played straight through. Nothing is made at this stage. */
export const stage: StudioStageModule = {
  decision,
  async made(ctx) {
    const animatic = ctx.binding.artifacts.get("animatic");
    if (animatic === undefined || !("media" in ctx.rt) || !ctx.rt.media) return studioNothingMade();
    const stored = await readStudioArtifact(ctx.rt.db, { ...ctx.address, artifactId: "animatic", revision: animatic.revision });
    const author = stored?.revision.author;
    const madeBy: StudioMadeBy = stored !== null && stored !== undefined && author?.kind === "system"
      ? { maker: { kind: "system", label: author.component }, at: stored.revision.createdAt }
      : { maker: { kind: "unknown", label: "Maker not recorded" }, at: null };
    return studioPlayerMade(ctx.rt as StudioReviewRuntime, ctx.address, { stageId: "animatic", madeBy, title: "The animatic", focus: "screening", versions: [animatic.revision] });
  },
};
