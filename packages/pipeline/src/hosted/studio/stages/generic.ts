import type { OperationClass } from "../../../../../core/src/operation-classes.ts";
import type { StudioStageDefinition } from "../../../../../core/src/studio/stage.ts";
import type { StudioReviewSource } from "../../../../../core/src/studio/review-media.ts";
import type { Json } from "../../production-state.ts";
import type { StudioAgentWorkRecord } from "../agent-ports.ts";
import type { StudioArtifactRead } from "../artifact-store.ts";
import type { StudioPerson, StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import type { StageId, StudioStageDecisionHandler } from "../stage-calls.ts";
import type { StudioMakerAvailability } from "../stage-executor.ts";
import { studioNothingMade, type StudioLineLink, type StudioMadeBy, type StudioStageMade, type StudioStageMeasurement } from "../stage-view.ts";
import type { StudioReads } from "../views.ts";

export interface StudioStageContext {
  readonly rt: StudioRuntime;
  readonly address: StudioAddress;
  readonly person: StudioPerson;
  readonly reads: StudioReads;
  readonly definition: StudioStageDefinition;
  readonly artifacts: readonly StudioArtifactRead[];
  readonly primary: StudioArtifactRead | null;
  readonly effective: { readonly content: Json; readonly digest: string; readonly revision: number } | null;
  readonly madeBy: StudioMadeBy | null;
}

export interface StudioStartsItem {
  readonly stageId: StageId;
  readonly operationClass: OperationClass;
  readonly quantity: number;
  readonly attempts: number;
}

export interface StudioStageModule {
  readonly made: (ctx: StudioStageContext) => Promise<StudioStageMade>;
  readonly decision?: StudioStageDecisionHandler;
  /** Shot list reads the production's medium asynchronously; callers await this and fall back on null. */
  readonly makerAvailability?: (ctx: StudioStageContext) => StudioMakerAvailability | null | Promise<StudioMakerAvailability | null>;
  readonly measurements?: (ctx: StudioStageContext) => Promise<readonly StudioStageMeasurement[]>;
  readonly callReadiness?: (ctx: StudioStageContext) => Promise<{ readonly ready: true } | { readonly ready: false; readonly line: string }>;
  readonly requiresRenderedGateInputs?: boolean;
  readonly waitingLine?: (ctx: StudioStageContext) => string | null;
  readonly reviewSource?: (rt: StudioRuntime, address: StudioAddress, version: number) => Promise<StudioReviewSource | null>;
  readonly starts?: (ctx: StudioStageContext, call: "accept" | "send_back" | "choose", choice: string | null) => Promise<readonly StudioStartsItem[]>;
  readonly agentContext?: (rt: StudioRuntime, address: StudioAddress, work: StudioAgentWorkRecord) => Promise<{ readonly kind: string; readonly value: Json } | null>;
  readonly checkCandidate?: (rt: StudioRuntime, address: StudioAddress, input: {
    readonly work: StudioAgentWorkRecord;
    readonly base: readonly { readonly artifactId: string; readonly revision: number; readonly digest: string; readonly content: Json }[];
    readonly documents: readonly { readonly artifactId: string; readonly content: Json }[];
    readonly answers: readonly { readonly noteId: string; readonly body: string }[];
  }) => Promise<readonly string[]>;
  readonly candidateRecorded?: (rt: StudioRuntime, address: StudioAddress, input: { readonly candidateId: string }) => Promise<void>;
  readonly canMake?: (rt: StudioRuntime, address: StudioAddress) => Promise<{ readonly ok: true } | { readonly ok: false; readonly line: string; readonly links: readonly StudioLineLink[] }>;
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
