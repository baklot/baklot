/**
 * The use a provider view is read for. A view asks "for commercial work" or "for non-commercial work" because the studio's
 * licence step (selection step 3) differs between them. Commercial is the default, as it is for a production that carries no mark.
 */
export type StudioUse = "commercial" | "non_commercial";

export const STUDIO_USES: readonly StudioUse[] = ["commercial", "non_commercial"];

/** The `use` query value, or null when it is neither. An absent value is the caller's default, not an error. */
export function studioUseFromQuery(value: string | null): StudioUse | null {
  return value === "commercial" || value === "non_commercial" ? value : null;
}
