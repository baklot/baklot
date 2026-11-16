/**
 * The registry defines which document fields a stage may change and the bounds of a proposal.
 * Paths are exact JSON Pointers, with `*` matching one array index.
 */
import type { ArtifactType, CreativeStation } from "../../../../core/src/studio/common.ts";
import type { StudioStageChangeScope } from "../../../../core/src/studio/stage.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";

export type StudioChangeScope = StudioStageChangeScope & {
 readonly stageId: CreativeStation;
};

/** Default proposal bounds used by stage definitions. */
export const STUDIO_CHANGE_BOUNDS = { maxOperations: 8, maxChangedBytes: 2_000 } as const;

/** The scope of a target type, or null when no stage permits changes to it. */
export function changeScopeOf(type: ArtifactType): StudioChangeScope | null {
 const stage = loadStudioStageRegistry().inPhaseOrder.find((entry) => entry.change?.artifactType === type);
 return stage?.change === null || stage?.change === undefined ? null : { ...stage.change, stageId: stage.id };
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function patternRegExp(pattern: string): RegExp {
 return new RegExp(`^${pattern.split("*").map(escapeRegExp).join("[0-9]+")}$`);
}

/** Whether a pointer is one of the scope's editable paths. Exact: a path below an editable path is not editable. */
export function isEditablePath(scope: StudioChangeScope, pointer: string): boolean {
 return scope.editablePaths.some((pattern) => patternRegExp(pattern).test(pointer));
}

/** Whether a pointer names a typed prohibition, or a field below one. Validation 7 refuses any such operation. */
export function touchesProhibition(pointer: string): boolean {
 return pointer === "/prohibitions" || pointer.startsWith("/prohibitions/");
}
