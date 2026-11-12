/**
 * Adapts the engine's plan assessment (packages/pipeline/src/hosted/studio/plan-assessment.ts, AG1) to the port the MCP
 * layer calls (plan-assessment-port.ts, AG0). The production is addressed by the account of the agent's grant: a production
 * of another account is not found under that account, so an agent reaches only its own account's productions. The engine
 * still checks the owner itself, for any caller that passes a different address.
 *
 * A refusal leaves the adapter as the engine's StudioPlanRefusal, carrying its code. The MCP layer maps that code and sends
 * any other error as internal_error without its message.
 */
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { completeStudioPlanAssessment, readStudioPlanBound, type StudioPlanCompleteOptions, type StudioPlanReadOptions } from "../../../packages/pipeline/src/hosted/studio/plan-assessment.ts";
import type { StudioAdvanceRuntime } from "../../../packages/pipeline/src/hosted/studio/loop.ts";
import type { StudioPlanAssessmentPort, StudioPlanBoundRead, StudioPlanCompleteInput, StudioPlanCompleted } from "./plan-assessment-port.ts";

export interface StudioPlanAssessmentAdapterOptions {
  readonly db: StateDatabase;
  readonly leaseMs: number;
  readonly maxClockSkewMs: number;
  readonly clock?: () => number;
  /** The gate release the process runs. Absent: the generated release. */
  readonly release?: StudioPlanReadOptions["release"];
  /** The loop's runtime, run after each recorded assessment (L87). Absent: the loop does not run here. */
  readonly loop?: StudioAdvanceRuntime;
}

export function createStudioPlanAssessmentAdapter(options: StudioPlanAssessmentAdapterOptions): StudioPlanAssessmentPort {
  const addressOf = (accountId: string, productionId: string) => ({ accountId, productionId });
  const completeOptions: StudioPlanCompleteOptions = {
    leaseMs: options.leaseMs,
    maxClockSkewMs: options.maxClockSkewMs,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.release === undefined ? {} : { release: options.release }),
    ...(options.loop === undefined ? {} : { loop: options.loop }),
  };
  const readOptions: StudioPlanReadOptions = options.release === undefined ? {} : { release: options.release };
  return {
    readBound: async (input): Promise<StudioPlanBoundRead> =>
      readStudioPlanBound(options.db, addressOf(input.principal.onBehalfOf, input.productionId), { productionId: input.productionId, principal: input.principal }, readOptions),
    complete: async (input: StudioPlanCompleteInput): Promise<StudioPlanCompleted> =>
      completeStudioPlanAssessment(options.db, addressOf(input.principal.onBehalfOf, input.productionId), input, completeOptions),
  };
}
