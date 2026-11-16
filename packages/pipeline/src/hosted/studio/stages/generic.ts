import type { StudioStageDefinition } from "../../../../../core/src/studio/stage.ts";
import type { Json } from "../../production-state.ts";
import type { StudioAgentWorkRecord } from "../agent-ports.ts";
import type { StudioArtifactRead } from "../artifact-store.ts";
import type { StudioPerson, StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import type { StudioStageDecisionHandler } from "../stage-calls.ts";
import type { StudioLineLink, StudioMadeBy, StudioStageMade } from "../stage-view.ts";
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
    if (ctx.artifacts.length === 0 || ctx.madeBy === null) return { kind: "nothing" };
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
