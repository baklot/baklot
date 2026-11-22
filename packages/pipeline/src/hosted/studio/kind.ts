/**
 * Leaf constants for studio-v1 productions. This module imports nothing, so every studio module and the shared
 * operation code can import it without a cycle. The values are persisted; changing one is a schema change.
 */

/** `state.hostedAdmission` of a studio production. Every outbox-v2 reader checks this first and refuses it. */
export const STUDIO_ADMISSION = "studio-v1";
/** `state.stateFormat` of a studio production. */
export const STUDIO_STATE_FORMAT = "studio-state-v1";
/** `format` of the studio controller head at `<production>/controller/current`. */
export const STUDIO_HEAD_FORMAT = "studio-controller-v1";
/** `format` of an artifact index at `<production>/artifactIndex/<type>`. */
export const STUDIO_ARTIFACT_INDEX_FORMAT = "studio-artifact-index-v1";
/** `format` of a studio run value. */
export const STUDIO_RUN_FORMAT = "studio-run-v1";
/** `kind` of a studio gate action, as stored in `hostedAccounts/<acct>/actions/`. */
export const STUDIO_GATE_ACTION_KIND = "studio.gate";
/** `payload.format` of a studio gate action. */
export const STUDIO_GATE_ACTION_FORMAT = "studio-gate-action-v1";
/** `kind` of a studio generation action (a still or a take), as stored in `hostedAccounts/<acct>/actions/`. */
export const STUDIO_GENERATE_ACTION_KIND = "studio.generate";
/** `payload.format` of a studio generation action. */
export const STUDIO_GENERATE_ACTION_FORMAT = "studio-generate-action-v1";
/** `kind` and `payload.format` of a studio media action. */
export const STUDIO_MEDIA_ACTION_KIND = "studio.media";
export const STUDIO_MEDIA_ACTION_FORMAT = "studio-media-action-v1";
/** `kind` of a studio interpretation action: one hosted change interpretation, one operation (L78). */
export const STUDIO_INTERPRET_ACTION_KIND = "studio.interpret";
/** `payload.format` of a studio interpretation action. */
export const STUDIO_INTERPRET_ACTION_FORMAT = "studio-interpret-action-v1";
/** The short-lived action enclosing a hosted agent model call. */
export const STUDIO_AGENT_WORK_ACTION_KIND = "studio.agent-work";
export const STUDIO_AGENT_WORK_ACTION_FORMAT = "studio-agent-work-action-v1";
/** `format` of the review head at `<production>/review/head`. */
export const STUDIO_REVIEW_HEAD_FORMAT = "studio-review-v1";
/** `format` of a review version's state at `<production>/reviewVersionStates/<version>`. */
export const STUDIO_REVIEW_VERSION_STATE_FORMAT = "studio-review-version-state-v1";
/** `format` of a review challenge at `<production>/reviewChallenges/<challengeId>`. */
export const STUDIO_REVIEW_CHALLENGE_FORMAT = "studio-review-challenge-v1";
/** Version of the work epoch bound into a review challenge. */
export const STUDIO_REVIEW_CHALLENGE_EPOCH_FORMAT = "studio-review-challenge-epoch-v1";
/** `format` of a challenge's consumption record at `<production>/reviewChallenges/<challengeId>/consumed/current`. */
export const STUDIO_REVIEW_CONSUMED_FORMAT = "studio-review-consumed-v1";
/** `format` of a change proposal record at `<production>/proposals/<base64url(proposalId)>`. */
export const STUDIO_PROPOSAL_FORMAT = "studio-proposal-v1";
/** `format` of a commission at `<production>/commission`. */
export const STUDIO_COMMISSION_FORMAT = "studio-commission-v1";
/** `format` of a quoted change request at `<production>/changeRequests/<base64url(requestId)>`. */
export const STUDIO_CHANGE_REQUEST_FORMAT = "studio-change-request-v1";
/** `format` of the marker recording a change request's submission. */
export const STUDIO_CHANGE_REQUEST_SENT_FORMAT = "studio-change-request-sent-v1";
/** `format` of a proposal's decision at `<production>/proposals/<base64url(proposalId)>/decision/current`. */
export const STUDIO_PROPOSAL_DECISION_FORMAT = "studio-proposal-decision-v1";
/** `format` of the ordered stage call index at `<production>/stageCalls/<stageId>`. */
export const STUDIO_STAGE_CALL_HEAD_FORMAT = "studio-stage-call-head-v1";
/** `format` of the ordered stage note index at `<production>/stageNotes/<stageId>`. */
export const STUDIO_STAGE_NOTE_HEAD_FORMAT = "studio-stage-note-head-v1";

/** True when a production state is studio-v1. Every outbox-v2 reader checks the same fields and refuses a studio production. */
export function isStudioState(state: unknown): boolean {
 if (typeof state !== "object" || state === null || Array.isArray(state)) return false;
 const fields = state as Record<string, unknown>;
 return fields["hostedAdmission"] === STUDIO_ADMISSION && fields["stateFormat"] === STUDIO_STATE_FORMAT;
}
