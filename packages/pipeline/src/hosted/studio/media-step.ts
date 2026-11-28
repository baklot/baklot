import type { OperationClass } from "../../../../core/src/operation-classes.ts";
import { hostedActionId } from "../controller.ts";
import { studioDigest } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";

/**
 * The logical step of a media job and the action that carries it. Both are made from the step alone, never from the job's input, so
 * the same step names the same action however often it is asked for. Kept apart from the engine that sends the job so the stage
 * pages, which may not import it, can find the action a unit's next make is carried by.
 */
export function studioMediaStep(
  address: StudioAddress, value: { readonly unit: { readonly kind: string; readonly id: string }; readonly operationClass: OperationClass; readonly attempt: number },
): { readonly logicalStepId: string; readonly actionId: string } {
  const logicalStepId = `media/${value.unit.kind}/${value.unit.id}/${value.operationClass}/${value.attempt}`;
  return { logicalStepId, actionId: hostedActionId(address.productionId, logicalStepId, studioDigest(logicalStepId)) };
}
