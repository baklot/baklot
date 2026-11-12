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
