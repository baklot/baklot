import type { OperationClass } from "../../../../../core/src/operation-classes.ts";
import type { StudioStageDefinition } from "../../../../../core/src/studio/stage.ts";
import type { StudioReviewSource } from "../../../../../core/src/studio/review-media.ts";
import { creativeStationSchema } from "../../../../../core/src/studio/common.ts";
import { studioMediaRef } from "../media-store.ts";
import { studioPlayerMade, type StudioReviewRuntime } from "../review-media.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { loadStudioStageRegistry } from "../stage-registry.ts";
import type { Json } from "../../production-state.ts";
import type { StudioAgentWorkRecord } from "../agent-ports.ts";
import type { StudioAudioConsentScope } from "../audio/consent.ts";
import type { StudioArtifactRead } from "../artifact-store.ts";
import type { StudioBindingState, StudioPerson, StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import type { StudioPlacementView } from "../projects.ts";
import type { StageId, StudioStageDecisionHandler } from "../stage-calls.ts";
import type { StudioMakerAvailability } from "../stage-executor.ts";
import { studioNothingMade, type StudioBlock, type StudioLineLink, type StudioMadeBy, type StudioStageMade, type StudioStageMeasurement } from "../stage-view.ts";
import type { StudioReads } from "../views.ts";
import type { StudioStoredMedia } from "../media-ports.ts";
import type { StateDatabase } from "../../production-state.ts";
import type { StudioProductionView } from "../controller.ts";
import type { StudioDeliveryView, StudioStageFile, StudioStageStatus } from "../stage-view.ts";

export interface StudioStageStatusContext {
  readonly db: StateDatabase;
  readonly address: StudioAddress;
  readonly definition: StudioStageDefinition;
  readonly production: StudioProductionView;
  readonly timeZone: string;
  readonly now: number;
}

export interface StudioStageDetails {
  readonly tools: readonly StudioStageMeasurement[];
  readonly files: readonly StudioStageFile[];
  readonly delivery: StudioDeliveryView | null;
}

export interface StudioStageContext {
  readonly rt: StudioRuntime;
  readonly address: StudioAddress;
  readonly person: StudioPerson;
  readonly timeZone: string;
  readonly reads: StudioReads;
  /** Whether the viewer has a passkey. Absent where a context is built without a viewer's options. */
  readonly hasPasskey?: boolean;
  readonly definition: StudioStageDefinition;
  readonly artifacts: readonly StudioArtifactRead[];
  readonly primary: StudioArtifactRead | null;
  readonly binding: StudioBindingState;
  readonly placement: StudioPlacementView | null;
  readonly effective: { readonly content: Json; readonly digest: string; readonly revision: number } | null;
  readonly madeBy: StudioMadeBy | null;
}

export interface StudioStartsItem {
  readonly stageId: StageId;
  readonly operationClass: OperationClass;
  readonly quantity: number;
  readonly attempts: number;
  readonly subject?: string;
}

/** What a stage hook reads to name the work a call starts: the runtime, the production and the release the pages are read under. */
export type StudioStartsContext = Pick<StudioStageContext, "rt" | "address" | "reads">;

export interface StudioStageModule {
  readonly made: (ctx: StudioStageContext) => Promise<StudioStageMade>;
  readonly decision?: StudioStageDecisionHandler;
  readonly status?: (ctx: StudioStageStatusContext) => Promise<StudioStageStatus | null>;
  readonly details?: (ctx: StudioStageContext) => Promise<StudioStageDetails>;
  /** Shot list reads the production's medium asynchronously; callers await this and fall back on null. */
  readonly makerAvailability?: (ctx: StudioStageContext) => StudioMakerAvailability | null | Promise<StudioMakerAvailability | null>;
  readonly measurements?: (ctx: StudioStageContext) => Promise<readonly StudioStageMeasurement[]>;
  /** Whether the call can be made now, read from the made the page shows (the same read, so the document and the readiness cannot disagree). `requiresPlayer` names a player whose exact fence the write must carry. */
  readonly callReadiness?: (ctx: StudioStageContext, made: StudioStageMade) => Promise<{ readonly ready: true; readonly requiresPlayer?: StageId } | { readonly ready: false; readonly line: string }>;
  readonly requiresRenderedGateInputs?: boolean;
  readonly waitingLine?: (ctx: StudioStageContext) => string | null;
  /** The state-only agent read passes `stat`, which reads granted-media state. A hook that otherwise reads only state sets `reviewSourceStateOnly`, and uses `stat` wherever it would read the media store. */
  readonly reviewSource?: (rt: StudioRuntime, address: StudioAddress, version: number, stageId: StudioStageDefinition["id"], stat?: StudioReviewStat) => Promise<StudioReviewSource | null>;
  readonly reviewSourceStateOnly?: true;
  /** A separate render owner prepares this source and emits media_ready once its copy is finished. */
  readonly reviewSourceDeferred?: true;
  /**
   * This stage's hosted agent work (its make, its revise and its reads) spends on a model that the call starting it cannot bound, so it waits
   * for the owner to confirm a stated price before anything is reserved or sent. Every module whose review copy is made elsewhere
   * (`reviewSourceDeferred`) has this without saying so; a module whose work starts from a call that prices nothing sets it.
   */
  readonly confirmsHostedPrice?: true;
  readonly starts?: (ctx: StudioStartsContext, call: "accept" | "send_back" | "choose", choice: string | null) => Promise<readonly StudioStartsItem[]>;
  /** This maker consumes its accepted media as references plus its own measured-facts context, never as a claimed read. */
  readonly makesFromMediaFacts?: true;
  readonly agentContext?: (rt: StudioRuntime, address: StudioAddress, work: StudioAgentWorkRecord) => Promise<{ readonly kind: string; readonly value: Json; readonly lineage: StudioAudioConsentScope } | null>;
  readonly checkCandidate?: (rt: StudioRuntime, address: StudioAddress, input: {
    readonly work: StudioAgentWorkRecord;
    readonly base: readonly { readonly artifactId: string; readonly revision: number; readonly digest: string; readonly content: Json }[];
    readonly documents: readonly { readonly artifactId: string; readonly content: Json }[];
    readonly answers: readonly { readonly noteId: string; readonly body: string }[];
  }) => Promise<readonly string[]>;
  readonly candidateRecorded?: (rt: StudioRuntime, address: StudioAddress, input: { readonly candidateId: string; readonly expectedEpoch: string | null }) => Promise<void>;
  readonly canMake?: (rt: StudioRuntime, address: StudioAddress, options?: { readonly hasPasskey: boolean }) => Promise<{ readonly ok: true } | { readonly ok: false; readonly line: string; readonly links: readonly StudioLineLink[]; readonly renderRetry?: true }>;
}

type StudioStageCallableHook = {
  [Key in keyof StudioStageModule]-?: NonNullable<StudioStageModule[Key]> extends (...args: never[]) => unknown ? Key : never;
}[keyof StudioStageModule] | "decision";

type StudioStageHookConsentClass = "projection" | "decision" | "review-source" | "agent-material" | "candidate" | "readiness" | "measurement" | "scheduling";

/** Classify the complete hook contract, including the decision handler's callable methods. */
export const STUDIO_STAGE_HOOK_CONSENT = {
  made: "projection",
  status: "projection",
  details: "projection",
  decision: "decision",
  makerAvailability: "readiness",
  measurements: "measurement",
  callReadiness: "readiness",
  waitingLine: "readiness",
  reviewSource: "review-source",
  starts: "scheduling",
  agentContext: "agent-material",
  checkCandidate: "candidate",
  candidateRecorded: "candidate",
  canMake: "readiness",
} as const satisfies Readonly<Record<StudioStageCallableHook, StudioStageHookConsentClass>>;

/** How a review source finds the stored file behind a digest: the media store, or the granted-media state when the read may not contact media. */
export type StudioReviewStat = (address: StudioAddress, digest: string) => Promise<StudioStoredMedia | null>;

/** Construct the same stage source from either execution or persisted metadata. */
export async function genericStudioReviewSource(
  rt: StudioRuntime, address: StudioAddress, version: number, stageId: StudioStageDefinition["id"],
  stat: StudioReviewStat,
): Promise<StudioReviewSource | null> {
  if (!creativeStationSchema.safeParse(stageId).success) return null;
  const definition = loadStudioStageRegistry().byId[stageId];
  const primary = definition.artifacts.primary;
  if (primary === null) return null;
  const artifact = await readStudioArtifact(rt.db, { ...address, artifactId: primary, revision: version });
  if (artifact === null) return null;
  const media = await stat(address, artifact.revision.digest);
  if (media === null || !(media.mediaType.startsWith("video/") || media.mediaType.startsWith("audio/"))) return null;
  const picture = media.mediaType.startsWith("video/");
  return {
    schemaVersion: 1, productionId: address.productionId, stageId, version, label: `Version ${version}`, title: definition.label,
    rate: null, frames: null, programs: [{ key: "DEFAULT_MEDIA", digest: media.digest, mediaType: media.mediaType }],
    tracks: [{
      id: picture ? "V1" : "A1", kind: picture ? "Video" : "Audio", label: picture ? "Picture" : "Sound",
      items: [{ id: primary, label: definition.label, description: null, start: 0, duration: 1, source: null }]
    }],
    markers: [], joins: null,
  };
}

export const genericStage: StudioStageModule = {
  async reviewSource(rt, address, version, stageId) {
    if (!("media" in rt) || !rt.media) return null;
    return genericStudioReviewSource(rt, address, version, stageId, (target, digest) => (rt as StudioReviewRuntime).media.store.stat(target, digest));
  },
  async made(ctx) {
    if (ctx.artifacts.length === 0 || ctx.madeBy === null) return studioNothingMade();
    if ("media" in ctx.rt && ctx.rt.media) {
      const store = (ctx.rt as StudioReviewRuntime).media.store;
      const owned = await Promise.all(ctx.artifacts.map((artifact) =>
        artifact.content === null ? store.stat(ctx.address, artifact.revision.digest) : Promise.resolve(null)));
      const primaryIndex = ctx.primary === null ? -1 : ctx.artifacts.findIndex((artifact) =>
        artifact.revision.artifactId === ctx.primary!.revision.artifactId && artifact.revision.revision === ctx.primary!.revision.revision
        && artifact.revision.digest === ctx.primary!.revision.digest);
      const primaryMedia = primaryIndex < 0 ? null : owned[primaryIndex] ?? null;
      if (ctx.primary !== null && ctx.primary.revision.artifactId === ctx.definition.artifacts.primary
        && (primaryMedia?.mediaType.startsWith("video/") || primaryMedia?.mediaType.startsWith("audio/"))) {
        const revision = ctx.primary.revision;
        return studioPlayerMade(ctx.rt as StudioReviewRuntime, ctx.address, {
          stageId: ctx.definition.id, madeBy: ctx.madeBy, title: ctx.definition.label,
          focus: primaryMedia.mediaType.startsWith("video/") ? "picture" : "sound",
          versions: revision.revision > 1 ? [revision.revision - 1, revision.revision] : [revision.revision],
        });
      }
      const sketches: Extract<StudioBlock, { readonly type: "sketch" }>[] = [];
      const other: string[] = [];
      for (const [index, { revision }] of ctx.artifacts.entries()) {
        const label = revision.artifactId === ctx.definition.artifacts.primary ? ctx.definition.label : revision.artifactId;
        if (!owned[index]?.mediaType.startsWith("image/")) {
          other.push(`${label}, version ${revision.revision}`);
          continue;
        }
        const shot = /^shot-still\/([A-Za-z0-9][A-Za-z0-9._~-]*)\/[1-9][0-9]*$/.exec(revision.artifactId)?.[1];
        const media = studioMediaRef({
          productionId: ctx.address.productionId, stageId: ctx.definition.id,
          artifactId: revision.artifactId, revision: revision.revision, digest: revision.digest, kind: "image"
        });
        const caption = revision.artifactId === ctx.definition.artifacts.primary
          ? label : `${shot === undefined ? label : `The still for ${shot}`}, version ${revision.revision}`;
        sketches.push({ type: "sketch", shotId: shot ?? revision.artifactId, media, caption });
      }
      if (sketches.length > 0) return {
        kind: "document", madeBy: ctx.madeBy,
        blocks: [...(other.length === 0 ? [] : [{ type: "list" as const, items: other }]), ...sketches]
      };
    }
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
