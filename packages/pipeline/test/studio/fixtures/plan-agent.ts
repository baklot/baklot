import type { StateDatabase } from "../../../src/hosted/production-state.ts";
import type { StudioAddress } from "../../../src/hosted/studio/controller-core.ts";
import { studioDigest } from "../../../src/hosted/studio/contract.ts";
import { completeStudioPlanAssessment, readStudioPlanBound, type StudioAgentPrincipal } from "../../../src/hosted/studio/plan-assessment.ts";

/**
 * A connected agent's plan assessment, through the service path (B11, milestone M3): the agent reads its bound plan, then
 * records a passing assessment with its challenge. No model, no network: the verdict is the test's.
 */
export async function completePlanAssessment(db: StateDatabase, address: StudioAddress, clientId: string, nowMs: number): Promise<void> {
  const principal: StudioAgentPrincipal = { kind: "agent", clientId, onBehalfOf: address.accountId };
  const bound = await readStudioPlanBound(db, address, { productionId: address.productionId, principal });
  await completeStudioPlanAssessment(
    db,
    address,
    {
      productionId: address.productionId,
      actionId: bound.actionId,
      challengeId: bound.challengeId,
      outcome: "pass",
      summary: "The plan matches the brief and the series bible.",
      evidence: [{ id: "plan", digest: studioDigest(bound.binding) }],
      principal,
    },
    { clock: () => nowMs, leaseMs: 30_000, maxClockSkewMs: 1_000 },
  );
}
