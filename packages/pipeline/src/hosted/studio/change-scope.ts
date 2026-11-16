/**
 * The registry defines which document fields a stage may change and the bounds of a proposal.
 * Paths are exact JSON Pointers with tokens for an array index or a keyed member.
 */
import type { ArtifactType, CreativeStation } from "../../../../core/src/studio/common.ts";
import type { ChangeOperation } from "../../../../core/src/studio/change-proposal.ts";
import { validateStudioCommission, type StudioCommission } from "../../../../core/src/studio/commission.ts";
import type { StudioStageChangeScope } from "../../../../core/src/studio/stage.ts";
import { hostedProductionPath, type StateDatabase } from "../production-state.ts";
import type { StudioAddress } from "./controller-core.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { studioChangeRules } from "./change-rules/index.ts";
import { STUDIO_COMMISSION_FORMAT } from "./kind.ts";

export type StudioChangeScope = StudioStageChangeScope & {
 readonly stageId: CreativeStation;
 readonly operationRestrictions?: Readonly<Record<string, readonly ChangeOperation["op"][]>>;
};

export type StudioCommissionRecord = {
 readonly format: typeof STUDIO_COMMISSION_FORMAT;
 readonly commission: StudioCommission;
};

/** Default proposal bounds used by stage definitions. */
export const STUDIO_CHANGE_BOUNDS = { maxOperations: 8, maxChangedBytes: 2_000 } as const;

/** The immutable commission record for a production. */
export function studioCommissionPath(address: StudioAddress): string {
 return `${hostedProductionPath(address.accountId, address.productionId)}/commission/current`;
}

/** Reads the validated immutable commission, or null for an earlier production. */
export async function readStudioCommission(db: StateDatabase, address: StudioAddress): Promise<StudioCommission | null> {
 const value = await db.get<unknown>(studioCommissionPath(address));
 if (value === null) return null;
 if (typeof value !== "object" || Array.isArray(value) || !("format" in value) || value.format !== STUDIO_COMMISSION_FORMAT || !("commission" in value)) {
  throw new Error("the production's commission is invalid");
 }
 const checked = validateStudioCommission(value.commission);
 if (!checked.valid || checked.value.productionId !== address.productionId) throw new Error("the production's commission is invalid");
 return checked.value;
}

/** The scope of a target type, or null when no stage permits changes to it. */
export function changeScopeOf(type: ArtifactType): StudioChangeScope | null {
 const stage = loadStudioStageRegistry().inPhaseOrder.find((entry) => entry.change?.artifactType === type);
 if (stage?.change === null || stage?.change === undefined) return null;
 const operationRestrictions = studioChangeRules(type)?.operationRestrictions;
 return { ...stage.change, stageId: stage.id, ...(operationRestrictions === undefined ? {} : { operationRestrictions }) };
}

/** Whether a pointer is exactly one of the scope's editable paths. */
export function isEditablePath(scope: StudioChangeScope, pointer: string, operation?: ChangeOperation["op"]): boolean {
 if (!pointer.startsWith("/") || /~(?![01])/.test(pointer)) return false;
 const parts = pointer.slice(1).split("/");
 return scope.editablePaths.some((pattern) => {
  if (!pattern.startsWith("/")) return false;
  const restriction = scope.operationRestrictions?.[pattern];
  const required = studioChangeRules(scope.artifactType)?.operationRestrictions?.[pattern];
  if (operation !== undefined && ((restriction !== undefined && !restriction.includes(operation)) || (required !== undefined && !required.includes(operation)))) return false;
  const tokens = pattern.slice(1).split("/");
  return tokens.length === parts.length && tokens.every((token, index) => {
   const part = parts[index]!;
   if (token === "*") return /^(0|[1-9][0-9]*)$/.test(part);
   if (token === "{key}") return part !== "" && part !== "-";
   if (token === "-") return part === "-" && operation === "insert";
   return token === part;
  });
 });
}

/** Whether a pointer names a typed prohibition, or a field below one. Validation 7 refuses any such operation. */
export function touchesProhibition(pointer: string): boolean {
 return pointer === "/prohibitions" || pointer.startsWith("/prohibitions/");
}
