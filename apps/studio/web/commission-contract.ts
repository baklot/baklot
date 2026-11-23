import type { StudioMedium } from "../../../packages/core/src/studio/common.ts";
import type { Brief } from "../../../packages/core/src/studio/documents/brief.ts";
import type { StudioPlacementChoice, StudioProductionForm, StudioProjectChoices, StudioProjectRefusalCode } from "../../../packages/pipeline/src/hosted/studio/projects.ts";
import type { StudioSiblingDefaults } from "../../../packages/pipeline/src/hosted/studio/commission.ts";

/** The hierarchy engine owns the project choices and their validation. */
export type { StudioPlacementChoice, StudioProductionForm, StudioProjectChoices, StudioProjectRefusalCode } from "../../../packages/pipeline/src/hosted/studio/projects.ts";
export type { StudioProjectKind } from "../../../packages/core/src/studio/projects.ts";
export type { StudioMedium } from "../../../packages/core/src/studio/common.ts";
export type { StudioSiblingDefaults } from "../../../packages/pipeline/src/hosted/studio/commission.ts";
export type StudioProductionStory = Brief["story"];

/** Form options share the server's nearest-continuity rule, including before a new project exists. */
export interface StudioNewProductionChoices extends StudioProjectChoices {
 readonly formsByContinuity: {
  readonly series: readonly StudioProductionForm[];
  readonly campaign: readonly StudioProductionForm[];
  readonly none: readonly StudioProductionForm[];
 };
 /** The first listed sibling's medium and story: the Picture or sound and Story fields start there. Null when there is none. */
 readonly siblingDefaults: StudioSiblingDefaults | null;
}

/** The signed-in owner's request to start a production from their own words. */
export interface StudioCommissionCreateBody {
 readonly from: "brief";
 readonly createToken: string;
 readonly title: string;
 readonly form: StudioProductionForm;
 readonly medium: StudioMedium;
 readonly story: StudioProductionStory;
 readonly ask: string;
 readonly choice: StudioPlacementChoice;
}

/** Validation and conflict errors outside this union use their own route codes. */
export type StudioCreateRefusalCode = Exclude<StudioProjectRefusalCode, "already_placed" | "conflict">;
