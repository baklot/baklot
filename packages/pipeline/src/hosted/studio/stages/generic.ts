import type { StudioStageDefinition } from "../../../../../core/src/studio/stage.ts";
import type { StudioReviewSource } from "../../../../../core/src/studio/review-media.ts";
import type { StudioArtifactRead } from "../artifact-store.ts";
import type { StudioPerson, StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import type { StudioStageDecisionHandler } from "../stage-calls.ts";
import { studioNothingMade, type StudioMadeBy, type StudioStageMade } from "../stage-view.ts";
import type { StudioReads } from "../views.ts";

export interface StudioStageContext {
  readonly rt: StudioRuntime;
  readonly address: StudioAddress;
  readonly person: StudioPerson;
  readonly reads: StudioReads;
  readonly definition: StudioStageDefinition;
  readonly artifacts: readonly StudioArtifactRead[];
  readonly primary: StudioArtifactRead | null;
  readonly madeBy: StudioMadeBy | null;
}

export interface StudioStageModule {
  readonly made: (ctx: StudioStageContext) => Promise<StudioStageMade>;
  readonly decision?: StudioStageDecisionHandler;
  readonly reviewSource?: (rt: StudioRuntime, address: StudioAddress, version: number) => Promise<StudioReviewSource | null>;
}

export const genericStage: StudioStageModule = {
  async made(ctx) {
    if (ctx.artifacts.length === 0 || ctx.madeBy === null) return studioNothingMade();
    return {
      kind: "document",
      madeBy: ctx.madeBy,
      blocks: [{
        type: "list",
        items: ctx.artifacts.map(({ revision }) =>
          `${revision.artifactId === ctx.definition.artifacts.primary ? ctx.definition.label : revision.artifactId}, version ${revision.revision}`),
      }],
    };
  },
};
