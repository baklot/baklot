import { createHash, type KeyLike } from "node:crypto";
import type { ProductionPlanShotV3, ProductionPlanV3 } from "../../../../core/src/production-plan-v3.ts";
import type { ProductionPlanAudioV1 } from "../../../../core/src/production-plan-audio-v1.ts";
import type { ArtifactRef, ArtifactType, AspectRatio, AudioMode, ControlMedium, CreativeStation, EngineGate, EngineStation, HumanStage, ModelCapability, OperationClass, Principal, StudioMedium, UnitKind } from "../../../../core/src/studio/common.ts";
import { validateStoredTransitionIntent } from "../../../../core/src/studio/documents/transition-intent.ts";
import type { StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { StudioDeliveryRuntime } from "./delivery-ports.ts";
import type { StudioProjectKind } from "../../../../core/src/studio/projects.ts";
import type { StudioAssetVersionRef } from "../../../../core/src/studio/asset-ref.ts";
import type { BacklotRunState } from "../../run.ts";
import { hostedProductionPath, type AccountId, type Json, type StateDatabase, type StateTransaction } from "../production-state.ts";
import type { OperationLedgerLayer } from "../operation-ledger.ts";
import type { HistoryHead } from "../state-history.ts";
import { canonicalStateJson, type JsonValueRef, type StateScope } from "../state-values.ts";
import type { WorkflowBinding, WorkflowEvidence } from "../workflow-graph.ts";
import type { SelectionQuote } from "../../../../core/src/provider-selection.ts";
import type { CatalogEntry } from "../../../../core/src/provider-catalog-entry.ts";
import type { SpendHoldReason } from "../../../../core/src/provider-vocabulary.ts";
import type { ModelRef } from "../../../../core/src/provider-vocabulary.ts";
import type { OperationTransport, ProviderOperation } from "../operation-state.ts";
import type { IsProvenPredicate } from "../../../../core/src/measurability.ts";
import type { ChangeProposal, ChangeRefusal, ChangeRequest } from "../../../../core/src/studio/change-proposal.ts";
import type { StudioAgentReadinessPort, StudioAgentReviewSourcePort, StudioHostedExecutor, StudioToolPort, StudioWorkDispatcher } from "./agent-ports.ts";
import type { StudioMediaRuntime } from "./media-ports.ts";
import type { StudioProgramWorker } from "../../../../bridge/src/program-client.ts";
import type { StudioMeasurePort } from "./instruments/media/port.ts";
import type { StudioResumeShotAcceptance } from "./resume-hold.ts";
import type { EditJudge } from "./edit-judge.ts";
import type { StudioProductionPort } from "./production-ports.ts";
import type { StudioBoardIndex } from "./board-index-record.ts";
import type { StudioAnimaticEvidenceRecord } from "./animatic-record.ts";
import {
  STUDIO_ADMISSION,
  STUDIO_ARTIFACT_INDEX_FORMAT,
  STUDIO_CHANGE_REQUEST_SENT_FORMAT,
  STUDIO_GATE_ACTION_FORMAT,
  STUDIO_GENERATE_ACTION_FORMAT,
  STUDIO_HEAD_FORMAT,
  STUDIO_PROPOSAL_DECISION_FORMAT,
  STUDIO_PROPOSAL_FORMAT,
  STUDIO_RUN_FORMAT,
  STUDIO_STATE_FORMAT,
} from "./kind.ts";

/** The production's `state` for a studio-v1 production. Commission writes it; every later transition updates it. */
export type StudioProductionState = {
  readonly hostedAdmission: typeof STUDIO_ADMISSION;
  readonly stateFormat: typeof STUDIO_STATE_FORMAT;
  readonly policyVersion: number;
  readonly engine: null | { readonly planRevision: number; readonly planDigest: string };
};

/** The controller head at `<production>/controller/current`. The fence for start, re-plan and finish. */
export type StudioControllerHead = HistoryHead & {
  readonly format: typeof STUDIO_HEAD_FORMAT;
  readonly accountId: string;
  readonly productionId: string;
  readonly productionRevision: number;
  readonly planRevision: number;
  readonly planDigest: string;
  readonly runRef: JsonValueRef;
  readonly held: null | { readonly code: string; readonly detail: string };
};

/** A studio run value, stored as the content of `<production>/stateValues/studio-run-<hex>`. */
export type StudioRunValue = {
  readonly format: typeof STUDIO_RUN_FORMAT;
  readonly run: BacklotRunState;
  readonly evidence: WorkflowEvidence[];
  /** Still and take attempts of the production's shots. Absent in a C1 run, so an absent field reads as none. */
  readonly attempts?: readonly StudioAttempt[];
};

/** The artifact index at `<production>/artifactIndex/<type>`: the current revision and digest of every artifact of a type. */
export type StudioArtifactIndex = {
  readonly format: typeof STUDIO_ARTIFACT_INDEX_FORMAT;
  readonly type: ArtifactType;
  readonly entries: Readonly<Record<string, { readonly revision: number; readonly digest: string }>>;
};

/** The payload of a studio gate action. The action id binds the gate to one binding and authority (L16). */
export type StudioGateActionPayload = {
  readonly format: typeof STUDIO_GATE_ACTION_FORMAT;
  readonly unitId: string;
  readonly unitKind: UnitKind;
  readonly gate: EngineGate;
  readonly authority: "instrument" | "agent";
  /** Instrument actions bind and run one cost group; absent denotes a stored legacy action. */
  readonly cost?: "free" | "judged";
  readonly binding: WorkflowBinding;
  readonly planRevision: number;
  readonly planDigest: string;
  /** Exact owner-accepted work and journal token, not a client-selected budget. */
  readonly shotAcceptance?: StudioResumeShotAcceptance;
};

/** The outcome an instrument or agent reports for one gate action. */
export type StudioGateOutcome = {
  readonly result: "pass" | "fail" | "env_blocked";
  readonly evidenceId: string;
  readonly instrumentAvailable: boolean;
  readonly detail: string;
  /** False when nothing in this outcome decides. Absent means it decides. */
  readonly decides?: false;
  /** The instrument checks behind the result, shown on screen and stored in the action result (L50). Absent when no instrument ran. */
  readonly checks?: readonly StudioInstrumentCheck[];
  /** The instruments the graph does not require for this production's form, each listed and never counted as passed (L84). */
  readonly notRequired?: readonly { readonly instrument: string; readonly form: string; readonly medium?: StudioMedium }[];
  /** Who made the assessment when it is not an instrument: a connected agent on behalf of an account (L87). */
  readonly actor?: Principal;
};

/** The outcome of one instrument check. `held` means the check could not decide: its reasons say why. */
export type StudioInstrumentOutcome = "pass" | "fail" | "held";

/** The model and instructions a hosted read or a judged check's model step used. */
export type StudioCheckRead = {
  readonly model: ModelRef;
  readonly instructionsDigest: string;
};

/** What one check measured, shown behind Details. */
export type StudioInstrumentMeasured = {
  /** Commands in order, each with its arguments joined by spaces. */
  readonly command: readonly string[];
  /** The subject's file labels, followed by its documents. */
  readonly input: readonly string[];
  /** The file digest, or the digest of ordered role and digest pairs for several files. */
  readonly sha256: string;
  readonly values: Readonly<Record<string, string | number>>;
  /** ISO 8601 UTC timestamp. */
  readonly ran: string;
  readonly tool: string;
  readonly toolVersion: string;
  /** The model step of a judged check, or null for a tool measurement. */
  readonly read: StudioCheckRead | null;
};

/** One check an instrument ran for a gate node: what it checked, what it found and the reason codes it produced. */
export type StudioInstrumentCheck = {
  readonly instrument: string;
  readonly check: string;
  readonly result: StudioInstrumentOutcome;
  readonly reasons: readonly string[];
  /** False when this check is recorded as advice rather than a deciding result. */
  readonly decides?: false;
  /** The measured subject's medium; absent in results written before media checks existed. */
  readonly medium?: ControlMedium;
  /** Present on media checks and on document checks that record a command. */
  readonly measured?: StudioInstrumentMeasured;
};

/** What one instrument reports: its overall result and every check it ran. */
export type StudioInstrumentResult = {
  readonly instrument: string;
  readonly result: StudioInstrumentOutcome;
  readonly checks: readonly StudioInstrumentCheck[];
};

/** The current revision of one artifact, as the binding reads it. `content` is null for media. */
export type StudioArtifactSnapshot = {
  readonly artifactId: string;
  readonly type: ArtifactType;
  readonly revision: number;
  readonly digest: string;
  readonly content: Json | null;
  readonly inputDigest: string | null;
  /** Present on board revisions made by the studio-records indexer. */
  readonly boardIndex?: StudioBoardIndex;
  /** Present on animatic revisions made by the animatic maker: the measurement, the timeline file and the files it names. */
  readonly animatic?: StudioAnimaticEvidenceRecord;
  /** Present on a take a lip sync made: the take and the voice take it joined, as recorded. Its input digest names both, so its currency reads them. */
  readonly joined?: readonly { readonly artifactId: string; readonly revision: number; readonly digest: string }[];
  /** Speech operation facts from a voice take's lineage. Only a verified pin supplies the model. */
  readonly voice?: { readonly provider: string; readonly voiceId: string; readonly settings: Json; readonly model?: string };
};

/** Generator evidence accompanies the exact revision, outside the content-addressed artifact snapshot. */
export type StudioScratchGenerator = ModelRef & Pick<StudioArtifactSnapshot, "revision" | "digest">;

type StudioBindingLayer = { readonly kind: "project"; readonly projectId: string };

type StudioBindingFreeze = {
  readonly schemaVersion: 1;
  readonly productionId: string;
  readonly decisionId: string;
  readonly frozenAt: string;
  readonly layers: readonly {
    readonly layer: StudioBindingLayer;
    readonly artifactId: string;
    readonly type: ArtifactType;
    readonly revision: number;
    readonly digest: string;
  }[];
};

/** The layer and keys that supplied an effective artifact, kept outside its content digest. */
export interface StudioEffectiveSource {
  readonly layer: StudioBindingLayer | { readonly kind: "production"; readonly productionId: string };
  readonly artifactId: string;
  readonly revision: number;
  readonly digest: string;
  readonly keys: readonly string[] | "whole";
  /** Canon domains present in this particular source revision, for versioned asset provenance. */
  readonly domains?: readonly string[];
}

/** The original content of one source included in a bound effective document. */
export type StudioBindingSourceSnapshot = StudioArtifactSnapshot & {
  readonly layer: StudioEffectiveSource["layer"];
};

/** One shot's compiled contract: the authored contract plus its inherited pointers (L5). */
export type StudioCompiledShotContract = {
  readonly shotId: string;
  readonly digest: string;
  readonly content: Json;
};

/** A failure from the compile. `artifactId` is absent when the failure is not about one document. */
export type StudioCompileFailure = {
  artifactId?: string;
  field: string;
  reason: string;
};

/** The compiled plan the engine executes against, or every reason it does not compile. */
export type StudioPlanResolution =
  | { readonly ok: true; readonly digest: string; readonly plan: ProductionPlanV3 }
  | { readonly ok: false; readonly failures: readonly StudioCompileFailure[] };

/** The compiled audio plan of a sound-only production, or every reason it does not compile. */
export type StudioAudioPlanResolution =
  | { readonly ok: true; readonly digest: string; readonly plan: ProductionPlanAudioV1 }
  | { readonly ok: false; readonly failures: readonly StudioCompileFailure[] };

/**
 * Everything a binding reads, resolved against current revisions. Keys: the artifact id for `artifacts`; the shot id
 * for `shotContracts`.
 */
export interface StudioBindingState {
  readonly productionId: string;
  readonly artifacts: ReadonlyMap<string, StudioArtifactSnapshot>;
  readonly scratchGenerators?: ReadonlyMap<string, StudioScratchGenerator>;
  readonly policy: StudioPolicySnapshot;
  /** The gate release the process runs (L20). Null when the process supplies none; then no gate binds. */
  readonly release: StudioGateRelease | null;
  readonly plan: StudioPlanResolution;
  /** `picture` when absent: a production without a commission, and every fixture written before the audio factory. */
  readonly medium?: StudioMedium;
  /** The audio plan of a sound-only production; null for picture. Absent only in fixtures written before the audio factory. */
  readonly audioPlan?: StudioAudioPlanResolution | null;
  readonly shotContracts: ReadonlyMap<string, StudioCompiledShotContract | { readonly unavailable: string }>;
  /** The qualified selectors (`@approved`, `@accepted`, `@locked`) resolved per unit. Absent: every qualifier is unavailable. */
  readonly qualified?: StudioQualifiedTable;
  /** Verified bytes of the current finished render, loaded only for its assembly gate. */
  readonly editorialEvidence?: {
    readonly finishedCutDigest: string;
    readonly editDecisionDigest: string;
    readonly timelineDigest: string;
    readonly archiveDigest: string;
    readonly mediaDigests: readonly string[];
    readonly timeline: {
      readonly takes: readonly { readonly digest: string; readonly inFrame: number; readonly outFrame: number }[];
      readonly transitions: readonly ({ readonly method: "cut" | "dissolve"; readonly frames: number } | { readonly method: "effect"; readonly frames: number; readonly effect: string })[]
    };
  };
  /** The series the production's own `series-state` names, with its artifacts, or null when the production has no episode state (L95). Absent: no series resolves. */
  readonly series?: { readonly seriesId: string; readonly artifacts: ReadonlyMap<string, StudioArtifactSnapshot> } | null;
  /** Provenance for effective documents is kept separately from their content digests. */
  readonly layers?: {
    readonly placement: {
      readonly productionId: string;
      readonly projectId: string;
      readonly chain: readonly { readonly projectId: string; readonly kind: StudioProjectKind }[];
      readonly seriesId: string | null;
      readonly placedAt: string;
      readonly placedBy: Principal;
    };
    readonly sources: ReadonlyMap<string, readonly StudioEffectiveSource[]>;
    /** Original revisions captured in the same fenced read as the effective documents. */
    readonly sourceSnapshots?: readonly StudioBindingSourceSnapshot[];
    readonly freeze: StudioBindingFreeze | null;
  };
}

/** A unit the studio runs: its kind, id and the parameters its selectors substitute. */
export type StudioUnitRef = {
  readonly kind: UnitKind;
  readonly id: string;
  readonly params: Readonly<Record<string, string>>;
};

export const INTENT_UNIT: StudioUnitRef = { kind: "intent", id: "intent", params: {} };

export const AUDIO_UNIT: StudioUnitRef = { kind: "audio", id: "audio", params: {} };

/** The artifact Final checks accepts and the production locks on: the finished cut of a picture production, the program mix of a sound-only one. */
export function studioFinalProgramArtifact(medium: StudioMedium | undefined): "finished-cut" | "program-mix" {
  return medium === "audio" ? "program-mix" : "finished-cut";
}
export const CUT_UNIT: StudioUnitRef = { kind: "cut", id: "cut", params: {} };
export const DELIVER_UNIT: StudioUnitRef = { kind: "deliver", id: "deliver", params: {} };

const SHOT_UNIT_PREFIX = "shot/";

/** The unit of one plan shot: `shot/<shotId>`, whose only parameter is the shot id (03 §1.2). */
export function shotUnit(shotId: string): StudioUnitRef {
  return { kind: "shot", id: `${SHOT_UNIT_PREFIX}${shotId}`, params: { shotId } };
}

const PASSAGE_UNIT_PREFIX = "passage/";
const BRIDGE_UNIT_PREFIX = "bridge/";

/** The unit of one plan passage: `passage/<id>`, whose parameter is the passage id (L-IJ 3.3). Its segments are shot units. */
export function passageUnit(id: string): StudioUnitRef {
  return { kind: "passage", id: `${PASSAGE_UNIT_PREFIX}${id}`, params: { id } };
}

/** The unit of one generated bridge: `bridge/<from>~<to>`, parameters the two shot ids (L-IJ 3.3). */
export function bridgeUnit(from: string, to: string): StudioUnitRef {
  return { kind: "bridge", id: `${BRIDGE_UNIT_PREFIX}${from}~${to}`, params: { from, to } };
}

/** The shot ids a passage joins, in order: the compiled plan's passage, else the passage document's own segments. Null when neither names it. */
export function studioPassageSegments(state: StudioBindingState, id: string): readonly string[] | null {
  if (state.plan.ok) {
    const planned = state.plan.plan.passages.find((passage) => passage.id === id);
    if (planned !== undefined) return planned.segments;
  }
  const content = state.artifacts.get(passageUnit(id).id)?.content;
  const segments = typeof content === "object" && content !== null && !Array.isArray(content) ? content["segments"] : undefined;
  return Array.isArray(segments) && segments.every((item) => typeof item === "string") ? segments as string[] : null;
}

/**
 * What a passage resolves to under the state (L-IJ 3.3): its segments and one digest over the passage document's revision and the accepted
 * take of each segment in segment order. Null until the passage document is current and every segment has an accepted take. A cut places a
 * passage by this digest, so a passage whose takes or document moved is no longer the one the cut names.
 */
export function studioPassageResolve(state: StudioBindingState, id: string): { readonly segments: readonly string[]; readonly digest: string } | null {
  const passage = state.artifacts.get(passageUnit(id).id);
  const segments = studioPassageSegments(state, id);
  if (passage === undefined || segments === null) return null;
  const takes: { readonly artifactId: string; readonly digest: string }[] = [];
  for (const shotId of segments) {
    const entry = state.qualified?.get("accepted")?.get(shotUnit(shotId).id);
    if (entry === undefined || !("digest" in entry)) return null;
    takes.push({ artifactId: entry.artifactId, digest: entry.digest });
  }
  return { segments, digest: studioDigest({ passage: { artifactId: passage.artifactId, revision: passage.revision, digest: passage.digest }, takes }) };
}

/** The unit a unit id names, or null for an id no studio unit carries. */
export function studioUnitOf(unitId: string): StudioUnitRef | null {
  if (unitId === INTENT_UNIT.id) return INTENT_UNIT;
  if (unitId === AUDIO_UNIT.id) return AUDIO_UNIT;
  if (unitId === CUT_UNIT.id) return CUT_UNIT;
  if (unitId === DELIVER_UNIT.id) return DELIVER_UNIT;
  if (unitId.startsWith(SHOT_UNIT_PREFIX) && unitId.length > SHOT_UNIT_PREFIX.length) return shotUnit(unitId.slice(SHOT_UNIT_PREFIX.length));
  if (unitId.startsWith(PASSAGE_UNIT_PREFIX) && unitId.length > PASSAGE_UNIT_PREFIX.length) return passageUnit(unitId.slice(PASSAGE_UNIT_PREFIX.length));
  if (unitId.startsWith(BRIDGE_UNIT_PREFIX)) {
    const [from, to, ...rest] = unitId.slice(BRIDGE_UNIT_PREFIX.length).split("~");
    if (from !== undefined && to !== undefined && from !== "" && to !== "" && rest.length === 0) return bridgeUnit(from, to);
  }
  return null;
}

/** The gates each produce and deliver unit kind carries. Checked against the graph's evidence nodes and the policy records. */
export const STUDIO_UNIT_GATES: Readonly<Record<"shot" | "audio" | "passage" | "bridge" | "cut" | "deliver", readonly EngineGate[]>> = {
  shot: ["still", "technical", "review"],
  audio: ["technical", "review"],
  passage: ["technical", "review"],
  bridge: ["bridge_continuity", "review"],
  cut: ["cut_lock", "assembly"],
  deliver: ["package"],
};

/** Takes one shot may generate under one take context: a first take and one repair. */
export const STUDIO_VIDEO_ATTEMPT_BUDGET = 2;

/** One resolved selector: its entries sorted by id. An empty list means the artifact is absent. A projection of a field the document does not carry has a null digest. */
export type StudioResolution = {
  readonly selector: string;
  readonly entries: readonly { readonly id: string; readonly digest: string | null }[];
};

export type StudioGateBindingResult =
  | { readonly ok: true; readonly binding: WorkflowBinding; readonly resolutions: readonly StudioResolution[] }
  | { readonly ok: false; readonly reasons: readonly string[] };

/** The qualifiers a selector may name: the approval, acceptance and lock of the artifact it resolves to. */
export type StudioQualifier = "approved" | "accepted" | "locked";

/** One unit's entry for a qualifier: the artifact that resolved it and its digest, or the reason it did not resolve. */
export type StudioQualifiedEntry = { readonly artifactId: string; readonly digest: string } | { readonly unavailable: string };

/** The resolved qualifiers of a production, by qualifier and then by unit id. */
export type StudioQualifiedTable = ReadonlyMap<StudioQualifier, ReadonlyMap<string, StudioQualifiedEntry>>;

/** The subject of a review decision: the production as a whole, or one shot. */
export type StudioSubject = { readonly kind: "production" } | { readonly kind: "shot"; readonly shotId: string };

export type StudioGenerationMode = "generation" | "transform";

/** One still or take attempt of a shot, kept in the run. A `not_submitted` or `held` entry does not count against a budget. */
export type StudioAttempt = {
  readonly unitId: string;
  readonly kind: "still" | "take";
  readonly n: number;
  readonly mode: StudioGenerationMode;
  readonly inputDigest: string;
  readonly operationId: string | null;
  readonly artifactId: string | null;
  readonly outcome: "result" | "failed" | "not_submitted" | "held";
  readonly at: string;
  /**
   * The digest of the person's act the action ran under, when it recorded one (`StudioGenerationAuthority`). A held step is
   * retried once by an act: an attempt this act already made, ended held again, is that retry used.
   */
  readonly by?: string;
};

/**
 * The act that covers a generation, as the driver ran under it: a person's call or decision on a stage, a person's Try again on one
 * shot, or work that finished. It is recorded on the action so what was spent can be traced to the act that allowed it, and so the
 * generation's completion goes on under the same act for the next shot that act covers.
 */
export type StudioGenerationAuthority =
  | { readonly kind: "stage_call"; readonly stageId: string; readonly callId: string }
  | { readonly kind: "retry"; readonly stageId: string; readonly retryId: string }
  | { readonly kind: "decision"; readonly stageId: string; readonly decisionIds: readonly string[] }
  | { readonly kind: "agent_request"; readonly stageId: string; readonly candidateId: string }
  | { readonly kind: "work_finished" };

/** The payload of a studio generation action, as stored in `hostedAccounts/<acct>/actions/`. */
export type StudioGenerateActionPayload = {
  readonly format: typeof STUDIO_GENERATE_ACTION_FORMAT;
  readonly unitId: string;
  readonly shotId: string;
  readonly artifact: "shot-still" | "take";
  readonly mode: StudioGenerationMode;
  readonly operationClass: "shot-still" | "shot-video" | null;
  readonly attempt: number;
  readonly logicalStepId: string;
  readonly expectedOrdinal: number;
  readonly inputDigest: string;
  readonly planRevision: number;
  readonly planDigest: string;
  /** The graph context retained for attempt accounting and artifact currency when request steering changes. */
  readonly contextDigest?: string;
  /** New stills bind the exact approved study; actions stored before this field have none. */
  readonly study?: ArtifactRef | null;
  /** New takes bind the exact approved still; actions stored before this field have none. */
  readonly startFrame?: ArtifactRef | null;
  /** Reserved for a bridge request, which its owning lane gates. A take with one is refused until that check is armed. */
  readonly endFrame?: ArtifactRef | null;
  readonly steering?: readonly string[];
  readonly technique?: string | null;
  /** The act the driver ran under when it queued this generation. Absent on actions queued before the driver existed. */
  readonly authority?: StudioGenerationAuthority;
};

/** The approved still a take starts from. */
export type StudioStartFrame = { readonly artifactId: string; readonly digest: string; readonly revision?: number };

/** The typed studio generation request. The transport prepares the exact wire request from it. */
export type StudioGenerationRequest = {
  readonly schemaVersion: 1;
  readonly operationClass: OperationClass;
  readonly shotId: string;
  readonly provider: string;
  readonly model: string;
  readonly prompt: string;
  readonly steering: readonly string[];
  readonly width: number;
  readonly height: number;
  readonly aspect: AspectRatio;
  readonly fps: number | null;
  readonly frames: number | null;
  readonly durationSeconds: number | null;
  readonly audioMode: AudioMode | null;
  readonly startFrame: StudioStartFrame | null;
  /** The transitions lane supplies this only after its bridge continuity check is armed. */
  readonly endFrame?: StudioStartFrame;
  readonly seed: null;
};

/** A stored input a provider reads through a signed URL bound to one action and digest. */
export interface StudioInputRef {
  readonly artifactId: string;
  readonly revision: number;
  readonly digest: string;
  readonly mediaType: string;
  readonly durationSeconds: number | null;
}

/** A region of a still or a frame, as fractions of its width and height. */
export interface StudioArea {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type StudioMediaRequestDraft =
  | { readonly kind: "image"; readonly prompt: string; readonly steering: readonly string[]; readonly width: number; readonly height: number; readonly aspect: AspectRatio }
  | { readonly kind: "image_edit"; readonly base: StudioInputRef; readonly instruction: string; readonly area: StudioArea | null }
  | { readonly kind: "video_edit"; readonly base: StudioInputRef; readonly instruction: string; readonly area: StudioArea | null }
  | { readonly kind: "mesh"; readonly images: readonly StudioInputRef[]; readonly textured: boolean }
  | { readonly kind: "speech"; readonly text: string; readonly voice: { readonly provider: "elevenLabs" | "atlasCloud"; readonly id: string }; readonly languageCode: string | null; readonly settings: Json | null }
  | { readonly kind: "sound_effect"; readonly description: string; readonly durationSeconds: number }
  | { readonly kind: "lip_sync"; readonly video: StudioInputRef; readonly audio: StudioInputRef }
  | { readonly kind: "music"; readonly brief: string; readonly title: string; readonly durationSeconds: number; readonly instrumental: boolean };

/** The draft with the chosen candidate, as a transport prepares it. */
export type StudioMediaRequest = StudioMediaRequestDraft & {
  readonly schemaVersion: 1;
  readonly operationClass: OperationClass;
  readonly provider: string;
  readonly model: string;
};

export interface StudioMediaResultTarget {
  readonly artifactId: string;
  readonly type: ArtifactType;
  readonly summary: string;
  readonly inputs: readonly ArtifactRef[];
}

/** The person call and source state that authorized an automatically scheduled study. */
export interface StudioStudyAuthorization {
  readonly stageId: "shot-plan" | "directions";
  readonly callId: string;
  readonly bindingDigest: string;
  readonly callsHeadDigest: string;
  /** Server-recorded candidate and confirmed work for a shot-design acceptance. Absent on older calls. */
  readonly shotStudy?: { readonly candidateId: string; readonly workDigest: string };
  /** The distinct owner action and finite budget that authorize this particular scheduled study. */
  readonly request?: {
    readonly stageId: "storyboard" | "proof-of-concept";
    readonly trigger: string;
    readonly epoch: string | null;
    readonly releaseHoldId?: string;
    readonly budgetId: string;
    readonly workDigest?: string;
  };
  readonly source: {
    readonly artifacts: string;
    readonly production: string;
    readonly controller: string;
    readonly reviewSequence: number | null;
    readonly series: { readonly id: string; readonly index: string } | null;
  };
}
/** The exact approvals and artifact bindings authorizing a sound-only listening rough source. */
export interface StudioListeningRoughAuthorization {
  readonly greenlightDecisionId: string;
  readonly stages: readonly {
    readonly id: "pages" | "bridges";
    readonly callId: string;
    readonly bindingDigest: string;
    readonly headDigest: string;
    readonly artifacts: readonly ArtifactRef[];
  }[];
}


/** The reviewed release's named study: the request, and the job identity it authorizes. */
export interface StudioStudySource {
  readonly stageId: "storyboard" | "proof-of-concept";
  readonly trigger: string;
  readonly logicalStepId: string;
  readonly inputDigest: string;
}

export interface StudioMediaActionPayload {
  readonly format: "studio-media-action-v1";
  readonly operationClass: OperationClass;
  readonly unit: { readonly kind: string; readonly id: string };
  readonly stationId: CreativeStation | null;
  readonly scope: OperationLedgerLayer | null;
  /** Present only on freeform work issued under a durable project asset request. */
  readonly assetGenerationRequestId?: string;
  readonly assetRef?: StudioAssetVersionRef;
  readonly draft: StudioMediaRequestDraft;
  readonly technique: string | null;
  readonly pin: null | { readonly provider: string; readonly model: string };
  readonly requiredCapabilities: readonly ModelCapability[];
  readonly result: StudioMediaResultTarget;
  readonly priorOutcome?: StudioMediaOutcome;
  readonly attempt: number;
  readonly logicalStepId: string;
  readonly expectedOrdinal: number;
  readonly inputDigest: string;
  /** Graph inputs captured for a board study, distinct from the action's idempotency digest. */
  readonly artifactInputDigest?: string;
  readonly studyAuthorization?: StudioStudyAuthorization;
  /** A paid animatic source: admission holds it unless the board's greenlight stands. Not part of the action's identity. */
  readonly requiresGreenlight?: true;
  readonly listeningAuthorization?: StudioListeningRoughAuthorization;
  /** A narration line's speaker and the terms it is made under: asked of the rights ledger at admission. */
  readonly voiceRights?: { readonly speakerId: string; readonly commercial: boolean; readonly lineId: string; readonly shotId?: string };
  /** Paid production audio: admitted only under a call or decision budget with a finite confirmed ceiling. */
  readonly requiresConfirmedPrice?: true;
}

/** Why a paid request was held: a spending reason, or a right the production relies on that no longer covers it (R7). */
export type StudioAdmissionHoldReason = SpendHoldReason | "rights_missing" | "rights_withdrawn";

export type StudioMediaOutcome =
  | { readonly outcome: "result"; readonly artifactId: string; readonly revision: number; readonly digest: string; readonly mediaType: string; readonly operationId: string; readonly provider: string; readonly model: string }
  | { readonly outcome: "failed"; readonly reason: string; readonly operationId: string | null }
  | { readonly outcome: "not_submitted"; readonly operationId: string | null }
  | { readonly outcome: "held"; readonly reason: StudioAdmissionHoldReason | "submission_unknown"; readonly detail: string };

export interface StudioMediaJobView {
  readonly actionId: string;
  readonly state: "queued" | "running" | "waiting_approval" | "done" | "held" | "failed";
  readonly outcome: StudioMediaOutcome | null;
  readonly operationId: string | null;
  readonly quotedMicros: number | null;
  readonly fee?: null | { readonly revision: number; readonly maximumMicros: number; readonly provider: string; readonly model: string; readonly status: "waiting_approval" | "approved" | "declined" };
}

/** A transport prepared for one class: the wire request the adapter will send, and the handle its send needs. */
export type StudioPreparedTransport = { readonly operationClass: OperationClass; readonly transport: OperationTransport; readonly handle: unknown };

/** A synchronous HTTP response's cost evidence. Header values are copied verbatim from the provider. */
export interface StudioSynchronousReceipt {
  readonly httpStatus: number;
  readonly headers: { readonly "character-cost"?: string };
}

/** Capacity for one direct-send result, reserved before the paid send. */
export interface StudioSpoolReservation {
  /** The most bytes this spool may hold. Production: STUDIO_MEDIA_MAX_BYTES. */
  readonly bytes: number;
  /** Absolute path of a private directory (0o700) created for this reservation; the transport writes only inside it. */
  readonly directory: string;
  /** True once removal of `directory` was verified and the bytes returned to the ledger. */
  readonly released: boolean;
  /** Removes `directory` and verifies it is gone (lstat ENOENT) before returning the bytes. Never rejects.
   *  Resolves true when the bytes were returned; false when removal failed, in which case the bytes stay reserved
   *  and the ledger retries removal later. Repeat calls after success resolve true. */
  release(): Promise<boolean>;
}

/** A synchronous result streamed to a file by the transport that received it. */
export interface StudioSpooledFile {
  /** Absolute path of a regular file this process created with exclusive create (`wx`, mode 0o600) inside a directory it created with mkdtemp.
   *  Fully written and closed before `send` returns. No other process can write it, and nothing reopens it for writing. */
  readonly path: string;
  /** Exact size in bytes: 1 <= bytes <= STUDIO_MEDIA_MAX_BYTES. */
  readonly bytes: number;
  /** Attempts to remove the file and its directory. Idempotent; never rejects.
   *  For direct-send results, this delegates to `StudioSpoolReservation.release()`; failed removal keeps the bytes accounted. */
  dispose(): Promise<void>;
}
export type StudioSendSource =
  | { readonly bytes: Uint8Array; readonly mediaType: string }
  | { readonly file: StudioSpooledFile; readonly mediaType: string };

/** The outcome of sending one prepared transport. A synchronous route returns bytes or a failure, and its job id is null until the provider accepts the request. An asynchronous submit returns its job id as `pending` and is polled by it (L46). */
export type StudioSendResult =
  | { readonly providerJobId: string | null; readonly result: StudioSendSource; readonly receipt?: StudioSynchronousReceipt }
  | { readonly providerJobId: string | null; readonly failed: string; readonly receipt?: StudioSynchronousReceipt }
  | { readonly providerJobId: string; readonly pending: true };

/** A provider's HTTP response, kept as poll or completion evidence for settlement (L46, L51). */
export interface StudioProviderResponse {
  readonly httpStatus: number;
  readonly responseBytes: Uint8Array;
}

/** One read of an acknowledged job: still running, finished with its media, or failed by the vendor with the response that said so. */
export type StudioPollResult =
  | { readonly state: "pending"; readonly nextPhase?: Json }
  | { readonly state: "result"; readonly bytes: Uint8Array; readonly mediaType: string; readonly evidence: StudioProviderResponse | null }
  | { readonly state: "failed"; readonly reason: string; readonly evidence: StudioProviderResponse | null };

/** What a send or poll needs beyond its prepared request: the operation, its credential and the download broker (L48). */
export interface StudioSendContext {
  readonly operation: {
    readonly operationClass: OperationClass;
    readonly id: string;
    readonly provider: string;
    readonly model: string;
    readonly credentialRevision: number;
    readonly endpointId: string;
    readonly providerJobId: string | null;
  };
  readonly accountId?: string;
  readonly apiKey: string;
  downloadMedia(endpointId: string, url: string): Promise<{ readonly bytes: Uint8Array; readonly mediaType: string }>;
}

/** Per-action publisher: an input is authorized under the preparing action's current lease. */
export interface StudioPrepareContext {
  readonly operationId?: string;
  readonly admittedTransportDigest?: string;
  publishInput(input: StudioInputRef): Promise<{ readonly url: string }>;
}

/** Omitted phase is the initial status read; a returned nextPhase is persisted for the next sweep. */
export type StudioPollContext = StudioSendContext & { readonly providerJobId: string; readonly phase?: Json | null };

/** Prepares and sends one generation through a provider. The process injects it; the engine never imports a provider. `send` makes one paid request (the submit); `poll` makes one read of an acknowledged job. */
export interface StudioMediaTransport {
  prepare(request: StudioGenerationRequest | StudioMediaRequest, context?: StudioPrepareContext): Promise<StudioPreparedTransport>;
  /** Recheck a process route hold before consuming a dispatch permit. */
  assertCanDispatch?(operation: ProviderOperation): void | Promise<void>;
  send(prepared: StudioPreparedTransport, context?: StudioSendContext): Promise<StudioSendResult>;
  poll?(context: StudioPollContext): Promise<StudioPollResult>;
}

/** Prices one candidate model for one request. The process injects it. A studio admission prepares the request first (L45) and passes `prepared` and `authorize`; `productionId` and `actionId` bind a provider quote's evidence (L44). The returned `ref` is the source's record: a tariff digest or a quote-evidence id. */
export interface StudioQuoteSource {
  quote(input: {
    readonly accountId: string;
    readonly productionId: string;
    readonly actionId: string;
    readonly candidate: ModelRef;
    readonly operationClass: OperationClass;
    readonly request: StudioGenerationRequest | StudioMediaRequest;
    readonly prepared: StudioPreparedTransport;
    authorize(transport: OperationTransport): Promise<void>;
  }): Promise<SelectionQuote | null>;
}

/** Why a credential is read outside an operation: a probe of the key itself, or a quote read under a held claim (E-L52). */
export type StudioCredentialPurpose =
  | { readonly kind: "probe" }
  | { readonly kind: "quote"; readonly claim: { readonly state: "held"; readonly provider: string; readonly credentialRevision: number } };

/** The process's credential readers (L48, L53): the credential a dispatched operation uses, and the credential a read uses at one revision for a stated purpose. */
export interface StudioCredentials {
  forOperation(operation: ProviderOperation): Promise<string | null>;
  forRead(provider: string, credentialRevision: number, purpose: StudioCredentialPurpose): Promise<string | null>;
}

/** The pricing trust a studio admission verifies tariffs and quote evidence with (L43, L44). `quoteMaxAgeMs` is server configuration with no default in code: null means no provider quote is current at dispatch. */
export interface StudioPricing {
  readonly trustedTariffKeys: Readonly<Record<string, KeyLike>>;
  readonly quoteMaxAgeMs: number | null;
}

/** Whether a person owns an account. Only an owner writes off, clears a breach or raises a limit (L54). */
export interface StudioAccountAuthority {
  isAccountOwner(accountId: string, actor: Principal): Promise<boolean>;
}

/** Renders a composite still or a transform from the plan's shot. The process injects it. */
export interface StudioStillRenderer {
  /** Maximum bytes returned by render, when the process supplies a bound. */
  readonly maxOutputBytes?: number;
  render(input: {
    readonly shotId: string;
    readonly artifact: "shot-still" | "take";
    readonly shot: ProductionPlanShotV3;
    readonly width: number;
    readonly height: number;
    readonly frames: number | null;
    /** A take's current approved still, which a transform starts from; null while making a still. */
    readonly startFrame: ArtifactRef | null;
  }): Promise<{ readonly bytes: Uint8Array; readonly mediaType: string; /** The still the renderer started from. A take is refused unless it names the bound one. */ readonly usedStartFrame?: ArtifactRef }>;
}

/** Verifies a person's passkey response to a review challenge and names the credential it used. The process injects it. */
export interface StudioAssertionVerifier {
  verify(input: { readonly challenge: Json; readonly response: Json }): Promise<{ readonly credentialId: string }>;
}

/** The engine station each unit kind executes at. */
export const UNIT_KIND_STATION: Record<UnitKind, EngineStation> = {
  intent: "intent",
  shot: "produce",
  audio: "produce",
  passage: "produce",
  bridge: "produce",
  cut: "produce",
  deliver: "deliver",
};

/** The document types the compile reads for plan v3, in no particular order. */
export const STUDIO_COMPILED_CONTRACT_TYPES: readonly ArtifactType[] = [
  "brief",
  "cast",
  "constraints",
  "deliverables",
  "canon",
  "references",
  "beats",
  "script",
  "voice-direction",
  "claims",
  "direction-book",
  "shot-contract",
  "transition",
  "passage",
];

/** The document types the compile cannot run without (L9). Every other compiled type is optional. */
export const STUDIO_REQUIRED_COMPILE_TYPES: readonly ArtifactType[] = ["brief", "constraints", "cast", "canon"];

/** The document types the compile reads for the audio plan (L-IJ 4.5), in no particular order. */
export const STUDIO_AUDIO_COMPILED_CONTRACT_TYPES: readonly ArtifactType[] = [
  "brief",
  "cast",
  "constraints",
  "deliverables",
  "canon",
  "references",
  "beats",
  "script",
  "voice-direction",
  "claims",
  "recording-plan",
];

/** The document types the audio compile cannot run without. */
export const STUDIO_AUDIO_REQUIRED_COMPILE_TYPES: readonly ArtifactType[] = ["brief", "constraints", "cast", "canon", "script", "voice-direction", "recording-plan"];

/**
 * The produce units a production runs, in order. Picture: one unit per plan shot, one per plan passage, one per generated bridge
 * without a replacement working intent, then audio and cut. Sound: audio and cut, never a shot, a passage or a bridge (L-IJ 3.3, 4.4).
 * A passage or bridge that leaves the plan leaves the run, as a dropped shot does. A picture plan that does not compile has no shot units.
 */
export function studioProduceRefs(state: StudioBindingState): readonly StudioUnitRef[] {
  if ((state.medium ?? "picture") === "audio" || !state.plan.ok) return [AUDIO_UNIT, CUT_UNIT];
  const plan = state.plan.plan;
  return [
    ...plan.shots.map((shot) => shotUnit(shot.id)),
    ...plan.passages.map((passage) => passageUnit(passage.id)),
    ...plan.transitions.filter((transition) => {
      if (transition.method !== "generated_bridge") return false;
      const adjacent = plan.shots.some((shot, index) => shot.id === transition.from && plan.shots[index + 1]?.id === transition.to);
      const inPassage = plan.passages.some((passage) => passage.segments.some((segment, index) => segment === transition.from && passage.segments[index + 1] === transition.to));
      if (!adjacent || inPassage) return true;
      const artifact = state.artifacts.get(`transition-intent/${transition.id}`);
      if (artifact === undefined) return true;
      const intent = validateStoredTransitionIntent(artifact.content);
      return !intent.valid || intent.value.id !== transition.id;
    }).map((transition) => bridgeUnit(transition.from, transition.to)),
    AUDIO_UNIT,
    CUT_UNIT,
  ];
}

/**
 * The passage and bridge units the plan names and the run does not hold (L-IJ 3.3). A run locked before the plan named a join, or before
 * the policy knew these units, holds none for it: a join nobody has judged, which the cut waits on and the intent lock reconciles.
 */
export function studioMissingJoinUnits(state: StudioBindingState, held: Iterable<string>): readonly string[] {
  const have = new Set(held);
  return studioProduceRefs(state).filter((ref) => (ref.kind === "passage" || ref.kind === "bridge") && !have.has(ref.id)).map((ref) => ref.id);
}

/** The pointers a compiled shot contract inherits from other documents (L5). */
export const SHOT_CONTRACT_INHERITS: Readonly<Partial<Record<ArtifactType, readonly string[]>>> = {
  "direction-book": ["/shotDefaults"],
  constraints: ["/timebase/aspect", "/timebase/resolution", "/timebase/fps", "/prohibitions"],
};

/**
 * The digest of every document revision, compiled view, resolution, binding input and plan.
 * It takes unknown because a validated plan or document is typed by its mirror, not as Json;
 * canonicalStateJson refuses any value that is not canonical JSON.
 */
export function studioDigest(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalStateJson(value), "utf8").digest("hex")}`;
}

/** Preserve the graph context while distinguishing requests that carry different changes: steering, a technique, a bridge frame. */
export function studioGenerationInputDigest(contextDigest: string, steering: readonly string[], technique: string | null, endFrame: StudioStartFrame | null = null): string {
  return steering.length === 0 && technique === null && endFrame === null ? contextDigest : studioDigest({ contextDigest, steering, technique, endFrame });
}

const pad20 = (value: number): string => String(value).padStart(20, "0");
const base64url = (text: string): string => Buffer.from(text, "utf8").toString("base64url");

export function studioProductionScope(accountId: AccountId, productionId: string): StateScope {
  return { kind: "production", accountId, productionId };
}

export function studioHeadPath(accountId: AccountId, productionId: string): string {
  return `${hostedProductionPath(accountId, productionId)}/controller/current`;
}

export function studioPolicyPath(accountId: AccountId, productionId: string, version: number): string {
  return `${hostedProductionPath(accountId, productionId)}/policy/${pad20(version)}`;
}

export function studioArtifactPointerPath(accountId: AccountId, productionId: string, artifactId: string): string {
  return `${hostedProductionPath(accountId, productionId)}/artifacts/${base64url(artifactId)}`;
}

export function studioArtifactRevisionPath(accountId: AccountId, productionId: string, artifactId: string, revision: number): string {
  return `${studioArtifactPointerPath(accountId, productionId, artifactId)}/revisions/${pad20(revision)}`;
}

/** The send marker is also the per-request claim fence. */
export function studioChangeSendPath(accountId: AccountId, productionId: string, requestId: string): string {
  return `${hostedProductionPath(accountId, productionId)}/changeRequests/${base64url(requestId)}/sent/current`;
}

export type StudioChangeSentResult =
  | { readonly kind: "proposal"; readonly proposalId: string }
  | { readonly kind: "requoted"; readonly requestId: string };
export type StudioChangeSendMarker =
  | { readonly format: typeof STUDIO_CHANGE_REQUEST_SENT_FORMAT; readonly state: "sending"; readonly claimId: string; readonly expiresAtMs: number }
  | { readonly format: typeof STUDIO_CHANGE_REQUEST_SENT_FORMAT; readonly state: "idle" }
  | { readonly format: typeof STUDIO_CHANGE_REQUEST_SENT_FORMAT; readonly result: StudioChangeSentResult };

export function studioArtifactIndexPath(accountId: AccountId, productionId: string, type: ArtifactType): string {
  return `${hostedProductionPath(accountId, productionId)}/artifactIndex/${type}`;
}

/** The key a review version is current under: one stage and one subject, `<stage>|production` or `<stage>|shot:<shotId>`. */
export function studioSubjectKey(stage: HumanStage, subject: StudioSubject): string {
  return subject.kind === "production" ? `${stage}|production` : `${stage}|shot:${subject.shotId}`;
}

export function studioReviewHeadPath(accountId: AccountId, productionId: string): string {
  return `${hostedProductionPath(accountId, productionId)}/review/head`;
}

export function studioReviewVersionPath(accountId: AccountId, productionId: string, version: number): string {
  return `${hostedProductionPath(accountId, productionId)}/reviewVersions/${pad20(version)}`;
}

export function studioReviewVersionStatePath(accountId: AccountId, productionId: string, version: number): string {
  return `${hostedProductionPath(accountId, productionId)}/reviewVersionStates/${pad20(version)}`;
}

export function studioReviewDecisionPath(accountId: AccountId, productionId: string, decisionId: string): string {
  return `${hostedProductionPath(accountId, productionId)}/reviewDecisions/${base64url(decisionId)}`;
}

export function studioReviewChallengePath(accountId: AccountId, productionId: string, challengeId: string): string {
  return `${hostedProductionPath(accountId, productionId)}/reviewChallenges/${base64url(challengeId)}`;
}

export function studioReviewConsumedPath(accountId: AccountId, productionId: string, challengeId: string): string {
  return `${studioReviewChallengePath(accountId, productionId, challengeId)}/consumed/current`;
}

/** The change proposal record at `<production>/proposals/<base64url(proposalId)>`. Created once, with the request. */
export type StudioProposalRecord = {
  readonly format: typeof STUDIO_PROPOSAL_FORMAT;
  readonly request: ChangeRequest;
  readonly proposal: ChangeProposal;
  readonly context: {
    readonly items: readonly { readonly kind: string; readonly id: string; readonly digest: string }[];
    readonly digest: string;
  };
  readonly validation: { readonly ok: true } | { readonly ok: false; readonly refusal: ChangeRefusal };
  readonly createdAt: string;
  /** The operations that interpreted the request: the cost shown is read from them, never stored here (L82). Empty for a fixture or a connected agent. */
  readonly operationIds: readonly string[];
};

/** The person who makes a request or a decision. Agents and systems never decide. */
export type StudioPerson = Extract<Principal, { readonly kind: "person" }>;

type StudioProposalDecisionBase = {
  readonly format: typeof STUDIO_PROPOSAL_DECISION_FORMAT;
  readonly actor: StudioPerson;
  readonly at: string;
  readonly reason?: string;
};

/** The decision on a proposal at `<production>/proposals/<base64url(proposalId)>/decision/current`. Created once. */
export type StudioProposalDecision =
  | (StudioProposalDecisionBase & { readonly outcome: "accepted"; readonly revision: ArtifactRef })
  | (StudioProposalDecisionBase & { readonly outcome: "rejected" });

/** One item the interpreter's context holds: its kind, id, digest and the bound content, which is never persisted. */
export type StudioChangeContextItem = { readonly kind: string; readonly id: string; readonly digest: string; readonly value: Json };

/** The context an interpreter saw. Its manifest and digest are kept; its content is not (L59). */
export type StudioChangeContext = { readonly items: readonly StudioChangeContextItem[]; readonly digest: string };
/** A read-only price for one interpretation. Amounts are in micro-USD. */
export type StudioInterpretationQuote =
  | { readonly kind: "held"; readonly reason: SpendHoldReason; readonly detail: string }
  | { readonly kind: "quoted"; readonly provider: string; readonly model: string; readonly maximumMicros: number; readonly capMicros: number; readonly quotedCandidates: number; readonly quoteDigest: string };

export interface StudioInterpretationInput {
  readonly address: { readonly accountId: string; readonly productionId: string };
  readonly stationId: string;
  readonly person: StudioPerson;
  readonly request: ChangeRequest;
  readonly context: StudioChangeContext;
  /** The claimed send that must still own the request when an operation is admitted and dispatched. */
  readonly sendClaimId?: string;
  /** Epoch captured when the request started; explicit null is a never-held production. */
  readonly workEpoch?: string | null;
  /** Request-only browser authority, checked before admitting a new external send. */
  readonly authorize?: (tx: StateTransaction) => Promise<void>;
}

/** An interpretation returns a typed proposal or a hold. A hold may follow a paid attempt of the same request and carries its operation ids. The front door validates `proposal`. */
export type StudioInterpretation =
  | { readonly kind: "proposal"; readonly proposal: unknown; readonly operationIds: readonly string[] }
  | { readonly kind: "held"; readonly reason: SpendHoldReason | "catalog_changed"; readonly detail: string; readonly operationIds?: readonly string[] }
  | { readonly kind: "over_quote"; readonly maximumMicros: number; readonly reason?: never; readonly detail?: never };

/** Interprets one change request into a typed proposal. The process injects it. A hosted interpreter admits an operation under a `studio.interpret` action (L78); a connected agent proposes through MCP and never reaches this port. */
export interface StudioChangeInterpreter {
  id: string;
  contextLimitBytes: number;
  quote(input: StudioInterpretationInput): Promise<StudioInterpretationQuote>;
  interpret(input: StudioInterpretationInput & { readonly ceilingMicros?: number }): Promise<StudioInterpretation>;
}

/**
 * The store a process writes and the deployment it serves. A hold cutover is bound to this actual store and this actual deployment,
 * so an attestation written for another database, copied from a local one, or drained for another rollout of the same commit never
 * opens Pause, Archive or Restore here. The revision is what a production created by this process names in its readiness receipt.
 */
export interface StudioStoreIdentity {
  /** The store's canonical name: projects/<project>/databases/<database> when deployed. */
  readonly database: string;
  /** The 40-character commit this process serves. */
  readonly sourceRevision: string;
  /**
   * The sha256 digest of the image this process runs (STUDIO_IMAGE_DIGEST). Each deploy builds and pushes its own image, so with the
   * commit it names one rollout: an attestation drained for another image, whatever its commit, does not hold here. Absent means no
   * attestation is accepted.
   */
  readonly imageDigest?: string;
  /**
   * The id of the App Hosting build, and of the rollout of it, this process was started from (STUDIO_ROLLOUT_ID): one per run and attempt of
   * the deploy workflow. The image does not name one, because two builds of a commit can run the same image. An attestation drained for
   * another rollout does not hold here. Absent means no attestation is accepted.
   */
  readonly rolloutId?: string;
  /**
   * The operator's Ed25519 public key (SPKI PEM) a writer attestation must be signed with. The runtime and media identities can
   * write this store, so a document there is evidence only when a key they do not hold signed it. Absent means no attestation is accepted.
   */
  readonly attestationPublicKey?: string;
  /** The configured protocol and complete writer inventory. An empty inventory never attests a deployment. */
  readonly holdWriterInventory?: { readonly protocol: string; readonly writers: readonly string[] };
  /** Name of the configured attestation signing secret, for operator tooling. */
  readonly holdAttestationSecretName?: string;
}

/** The editorial render port. `worker` is null in a process that cannot reach the render worker. */
export interface StudioEditorialRuntime {
  readonly worker: StudioProgramWorker | null;
  readonly jobs: { start(target: { readonly accountId: string; readonly productionId: string; readonly renderId: string }): Promise<boolean> };
}

/** What the front door is built over. `interpreter` null means Change is unavailable for the account. */
export interface StudioRuntime {
  /** Set only where a path records and consumes a speech verification of a lip-synced take. None does yet: lip sync is held, unpaid and unpriced. */
  readonly lipSyncSpeechVerified?: true;
  db: StateDatabase;
  /** Test-only simulation, accepted only for an in-memory database. It is not rollout evidence. */
  testOnlySimulatedHoldWriterCutover?: (reader: Pick<StateTransaction, "get">) => Promise<boolean>;
  /** Exercises the judged quote path only on an in-memory, non-production runtime; never rollout evidence. */
  testOnlyShotJudgedQuote?: true;
  /** Which store and revision this process is. Without it no attestation is accepted and no creation receipt is written. */
  identity?: StudioStoreIdentity;
  clock?: () => number;
  leaseMs: number;
  maxClockSkewMs: number;
  /** Built once from the controls registry. */
  isProven: IsProvenPredicate;
  /** Null means Change is unavailable for this account. */
  interpreter: StudioChangeInterpreter | null;
  /** The gate release used by post-act advancement, when not using the shipped release. */
  release?: StudioGateRelease;
  delivery?: StudioDeliveryRuntime;
  catalog?: readonly CatalogEntry[];
  /** Server-supplied result-route hold. Without it, paid shot elements are not offered. */
  shotRouteHold?: (provider: string, operationClass: OperationClass, model: string) => boolean;
  agentExecutor?: StudioHostedExecutor;
  workDispatcher?: StudioWorkDispatcher | undefined;
  /** The read-only readiness the agent availability lines read. Required: the process supplies the port it uses, and nothing falls back. */
  agentReadiness: StudioAgentReadinessPort;
  /** Strict listeners resolve this through the same admission check as agent bearer access. */
  connectedWorkAgent?: (accountId: string) => Promise<string | null>;
  agentReviewSource?: StudioAgentReviewSourcePort;
  media?: StudioMediaRuntime;
  measure?: StudioMeasurePort;
  /** Assembly's build as the judge of a cut's edit validity. The engine never imports assembly, so the process supplies it; without it the check holds. */
  editJudge?: EditJudge | undefined;
  tools?: StudioToolPort;
  production?: StudioProductionPort;
  /** Absent in a process with no editorial renders configured. */
  editorial?: StudioEditorialRuntime;
}

export function studioProposalPath(accountId: AccountId, productionId: string, proposalId: string): string {
  return `${hostedProductionPath(accountId, productionId)}/proposals/${base64url(proposalId)}`;
}

export function studioProposalDecisionPath(accountId: AccountId, productionId: string, proposalId: string): string {
  return `${studioProposalPath(accountId, productionId, proposalId)}/decision/current`;
}
