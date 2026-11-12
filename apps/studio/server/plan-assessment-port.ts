/**
 * The engine port the agent surface calls (AG0, L87). The MCP layer depends on these types alone and never imports the
 * engine. AG1 provides `completeStudioPlanAssessment` and its read; the deps wiring adapts them to this interface.
 *
 * A refusal is any error whose `code` is one of PLAN_REFUSAL_CODES. The MCP layer returns it to the agent as a tool
 * error carrying that code. Any other error is reported as `internal_error` and its message is not sent.
 */

/** The principal an MCP call acts as: a connected agent, on behalf of the account whose grant it holds (common.ts). */
export interface StudioAgentPrincipal {
  readonly kind: "agent";
  readonly clientId: string;
  readonly onBehalfOf: string;
}

export const PLAN_OUTCOMES = ["pass", "reject", "inconclusive"] as const;
export type StudioPlanOutcome = (typeof PLAN_OUTCOMES)[number];

export interface StudioPlanEvidence {
  readonly id: string;
  readonly digest: string;
}

export const PLAN_REFUSAL_CODES = ["not_found", "not_owner", "stale_challenge", "binding_moved", "already_completed", "invalid_outcome"] as const;
export type StudioPlanRefusalCode = (typeof PLAN_REFUSAL_CODES)[number];

/** What `studio_plan_read_bound` returns. `plan`, `binding` and `resultSchema` are the engine's types, passed through. */
export interface StudioPlanBoundRead {
  readonly actionId: string;
  readonly challengeId: string;
  readonly planRevision: number;
  readonly binding: unknown;
  readonly plan: unknown;
  /** Always empty in this slice (L87). */
  readonly references: readonly unknown[];
  readonly instruction: string;
  readonly resultSchema: unknown;
}

export interface StudioPlanCompleteInput {
  readonly productionId: string;
  readonly actionId: string;
  readonly challengeId: string;
  readonly outcome: StudioPlanOutcome;
  readonly summary: string;
  readonly evidence: readonly StudioPlanEvidence[];
  readonly principal: StudioAgentPrincipal;
}

/** The gate outcome the completed action recorded: pass, fail or held (L87). */
export interface StudioPlanCompleted {
  readonly actionId: string;
  readonly result: "pass" | "fail" | "held";
}

export interface StudioPlanAssessmentPort {
  readBound(input: { readonly productionId: string; readonly principal: StudioAgentPrincipal }): Promise<StudioPlanBoundRead>;
  complete(input: StudioPlanCompleteInput): Promise<StudioPlanCompleted>;
}

export function isPlanRefusalCode(code: string): code is StudioPlanRefusalCode {
  return (PLAN_REFUSAL_CODES as readonly string[]).includes(code);
}
