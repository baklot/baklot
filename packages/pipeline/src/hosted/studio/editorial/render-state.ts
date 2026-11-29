import type { StudioEditorialRender } from "../../../../../core/src/studio/editorial-render.ts";
import type { StudioStageMade } from "../stage-view.ts";

type FailureCode = NonNullable<StudioEditorialRender["failure"]>["code"];
type PlayerMade = Extract<StudioStageMade, { readonly kind: "player" }>;

/** Why a render failed, in the words of L-EDIT 6.11, one sentence for each failure code a render record can carry. */
export const STUDIO_RENDER_FAILURE_WORDS: Readonly<Record<FailureCode, string>> = {
  too_large: "It uses more files than one render can take.",
  short_source: "A take or a recording is shorter than the cut asks.",
  unsupported_join: "It has a join the studio cannot render yet.",
  timeout: "The render took longer than the worker allows.",
  worker_unavailable: "The studio's render worker did not answer.",
  source_missing: "A file this needs is missing.",
  input_mismatch: "A file did not match its recorded digest.",
  invalid_plan: "The render failed.",
  render_failed: "The render failed.",
};

/** The made region's line for a failed render (L-EDIT 6.11). */
export function studioRenderFailureLine(code: FailureCode): string {
  return `The cut could not be rendered. ${STUDIO_RENDER_FAILURE_WORDS[code]}`;
}

/** Measurement jobs are inputs to a render, not the render itself. */
export function studioMeasurementFailureLine(code: FailureCode): string {
  return `The studio could not measure the files. ${STUDIO_RENDER_FAILURE_WORDS[code]}`;
}

/**
 * A made region whose shown version comes from an editorial render, given the render record of that version (or of the
 * candidate shown), or null when none was asked for. Until the render is finished the region names it, so the page reads the
 * render by its id, or asks the render route when there is none, instead of asking for a review copy that cannot be made
 * yet (L-EDIT 5.7). A failed render is L-F's failed state with the words of 6.11, and its Try again posts the render route.
 * A finished render leaves the region as the review copy has it.
 */
export function withEditorialRender<T extends PlayerMade>(made: T, record: StudioEditorialRender | null): T {
  if (record === null) return { ...made, render: { renderId: null, state: "missing" } };
  if (record.state === "finished") return made;
  if (record.state === "failed") {
    return {
      ...made,
      player: { ...made.player, state: "failed", line: record.kind === "probe" || record.kind === "pauses"
        ? studioMeasurementFailureLine(record.failure?.code ?? "render_failed") : studioRenderFailureLine(record.failure?.code ?? "render_failed"), records: [] },
      render: { renderId: record.renderId, state: "failed" },
    };
  }
  return { ...made, render: { renderId: record.renderId, state: record.state } };
}
