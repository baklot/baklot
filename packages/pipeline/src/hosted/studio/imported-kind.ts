/** Admission and state format of a read-only imported production. */
export const IMPORTED_ADMISSION = "imported-v1";
export const IMPORTED_STATE_FORMAT = "imported-state-v1";

/** Recognizes the kind without validating the rest of its state. */
export function isImportedState(state: unknown): boolean {
  if (typeof state !== "object" || state === null || Array.isArray(state)) return false;
  const fields = state as Record<string, unknown>;
  return fields["hostedAdmission"] === IMPORTED_ADMISSION && fields["stateFormat"] === IMPORTED_STATE_FORMAT;
}
