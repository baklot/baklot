/**
 * The change scope of the change pipeline (Phase D, slice B7; 06 sections 2 to 4, decision L57). It names the station that
 * owns a target type, the field paths a request may edit and the bounds of one proposal. No other type has editable paths
 * in Phase D. Paths are exact JSON Pointers, with `*` matching one array index.
 */
import type { ArtifactType } from "../../../../core/src/studio/common.ts";

export type StudioChangeScope = {
 readonly artifactType: "script";
 /** The station that owns the type. A request names the station whose budget it draws on (`script` maps to `pages`). */
 readonly stationId: "pages";
 readonly editablePaths: readonly string[];
 readonly maxOperations: number;
 readonly maxChangedBytes: number;
};

/** L57's bounds: at most 8 operations and 2,000 changed UTF-8 bytes per proposal. These are lead numbers. */
export const STUDIO_CHANGE_BOUNDS = { maxOperations: 8, maxChangedBytes: 2_000 } as const;

/** Station 16 field 4, with correction 10: beat ids and their order are never edited. */
export const STUDIO_EDITABLE_PATHS = {
 script: ["/scenes/*/heading", "/scenes/*/argumentPurpose", "/lines/*/text", "/lines/*/beatId", "/lines/*/hold", "/lines/*/hold/frames", "/lines/*/hold/intent"],
} as const satisfies Readonly<Record<"script", readonly string[]>>;

const SCOPES: Readonly<Partial<Record<ArtifactType, StudioChangeScope>>> = {
 script: { artifactType: "script", stationId: "pages", editablePaths: STUDIO_EDITABLE_PATHS.script, ...STUDIO_CHANGE_BOUNDS },
};

/** The scope of a target type, or null when no request may change that type in this phase. */
export function changeScopeOf(type: ArtifactType): StudioChangeScope | null {
 return Object.hasOwn(SCOPES, type) ? (SCOPES[type] ?? null) : null;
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
