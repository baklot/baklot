/**
 * The registry defines which document fields a stage may change and the bounds of a proposal.
 * Paths are exact JSON Pointers with tokens for an array index or a keyed member.
 */
import type { ArtifactType, CreativeStation, StudioMedium } from "../../../../core/src/studio/common.ts";
import type { ChangeOperation } from "../../../../core/src/studio/change-proposal.ts";
import type { StudioStageChangeScope } from "../../../../core/src/studio/stage.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "./stage-registry.ts";
import { studioChangeRules } from "./change-rules/index.ts";

export type StudioChangeScope = StudioStageChangeScope & {
 readonly stageId: CreativeStation;
 readonly operationRestrictions?: Readonly<Record<string, readonly ChangeOperation["op"][]>>;
};


/** Default proposal bounds used by stage definitions. */
export const STUDIO_CHANGE_BOUNDS = { maxOperations: 8, maxChangedBytes: 2_000 } as const;


/** The scope of a target type, or null when no stage permits changes to it. */
export function changeScopeOf(type: ArtifactType, medium: StudioMedium = "picture"): StudioChangeScope | null {
 const registry = loadStudioStageRegistry();
 const stage = registry.inPhaseOrder.map((entry) => effectiveStageDefinition(registry, entry.id, { medium, form: null, story: null }))
  .find((entry) => (medium === "picture" || entry.notApplicable === null) && entry.definition.change?.artifactType === type)?.definition;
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
