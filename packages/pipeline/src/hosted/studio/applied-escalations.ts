import { recordIdSchema } from "../../../../core/src/studio/common.ts";
import { validateStudioEscalationApplied, type StudioEscalationApplied } from "../../../../core/src/studio/escalation-applied.ts";
import { hostedProductionPath, StateConflict, type StateTransaction } from "../production-state.ts";
import { studioDigest } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import type { StudioReviewState } from "./review.ts";

type Reader = Pick<StateTransaction, "get">;

export function studioEscalationAppliedPath(address: StudioAddress, decisionId: string): string {
 if (!recordIdSchema.safeParse(decisionId).success) throw new StateConflict("invalid escalation decision id");
 return `${hostedProductionPath(address.accountId, address.productionId)}/escalationApplied/${decisionId}`;
}

/** The claim on the take a held still or licensed footage decision makes. It is made before the render, so one decision renders once. */
export function studioEscalationClaimPath(address: StudioAddress, decisionId: string): string {
 if (!recordIdSchema.safeParse(decisionId).success) throw new StateConflict("invalid escalation decision id");
 return `${hostedProductionPath(address.accountId, address.productionId)}/escalationClaim/${decisionId}`;
}

/** A malformed application is an integrity error, not an absent application. */
export async function readStudioEscalationApplied(reader: Reader, address: StudioAddress, decisionId: string): Promise<StudioEscalationApplied | null> {
 const value = await reader.get<unknown>(studioEscalationAppliedPath(address, decisionId));
 if (value === null) return null;
 const checked = validateStudioEscalationApplied(value);
 if (!checked.valid || checked.value.decisionId !== decisionId) throw new StateConflict("invalid escalation application record");
 return checked.value;
}

/** A substitution decision with its matching durable application. Only a model one opens a new attempt budget; a held still or licensed footage makes a take. */
export async function loadStudioAppliedEscalations(reader: Reader, address: StudioAddress, review: StudioReviewState): Promise<readonly StudioEscalationApplied[]> {
 const applied: StudioEscalationApplied[] = [];
 for (const record of review.versions) for (const decision of record.decisions) {
  const outcome = decision.outcome;
  if (decision.stage !== "escalation" || decision.subject.kind !== "shot" || outcome?.kind !== "execute_substitution") continue;
  const marker = await readStudioEscalationApplied(reader, address, decision.id);
  if (marker === null) continue;
  if (marker.shotId !== decision.subject.shotId || studioDigest(marker.outcome) !== studioDigest(outcome)) throw new StateConflict("escalation application does not match its decision");
  applied.push(marker);
 }
 return applied;
}
