import { loadStudioPack } from "./pack/load.ts";
import { studioStudyAwaitingPrice, studioStudyHeldPrice } from "./study-price.ts";
import { studioAnimaticAwaitingPrice, studioAnimaticHeldPrice } from "./animatic-price.ts";
import { studioPriceConfirmations } from "./decision-price.ts";
import { STUDIO_AGENT_ROLES } from "../../../../core/src/studio/agent-roles.ts";
import { studioAgentReadSchema, type StudioAgentCandidate, type StudioAgentRead } from "../../../../core/src/studio/agent-work.ts";
import { statusReasonCodeSchema, type ArtifactRef, type ControlMedium, type CreativeStation, type Principal, type StatusReasonCode, type WorkflowStatus } from "../../../../core/src/studio/common.ts";
import { STUDIO_LOUDNESS_STANDARDS } from "../../../../core/src/studio/loudness-standards.ts";
import type { StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import { studioGuaranteeIdSchema } from "../../../../core/src/studio/guarantees.ts";

import { validateBrief, type Brief } from "../../../../core/src/studio/documents/brief.ts";
import { validateMasterSpec } from "../../../../core/src/studio/documents/master-spec.ts";
import { validateRecordingSet } from "../../../../core/src/studio/documents/recording-set.ts";
import { validateShotContract } from "../../../../core/src/studio/documents/shot-contract.ts";
import type { StudioStageDefinition } from "../../../../core/src/studio/stage.ts";
import type { StudioProjectKind } from "../../../../core/src/studio/projects.ts";
import { sharedAssetDefinitionOf } from "../../../../core/src/studio/shared-assets.ts";
import { validateStudioPointer, validateStudioRevision, type StudioPointer, type StudioRevision } from "../../../../core/src/studio/revision.ts";
import { STUDIO_INSTRUMENTS, studioCheckOnStage, studioInstrumentOnStage } from "./instruments/index.ts";
import type { StageNoteAnchor } from "../../../../core/src/studio/stage-note.ts";
import type { StageCall } from "../../../../core/src/studio/stage-call.ts";
import { hostedArtifactProductionGrantPath, type ArtifactProductionGrant } from "../artifact-grants.ts";
import { readOwnedArtifact } from "../artifact-registry-v2.ts";
import { BudgetRepository, type Budget } from "../budget-state.ts";
import { loadProviderCatalog } from "../provider-catalog.ts";
import { hostedActionPath, hostedProductionPath, StateConflict, type Action, type Json, type Production, type StateDatabase } from "../production-state.ts";
import { canonicalStateJson, loadJsonValue, StateValueIntegrityError } from "../state-values.ts";
import type { WorkflowBinding, WorkflowEvidence } from "../workflow-graph.ts";
import type { StudioAgentWorkRecord } from "./agent-ports.ts";
import { agentReadPath, readAgentWork, readStageAgentReadHead, readStageAgentState } from "./agent-records.ts";
import { agentWorkAvailability } from "./agent-availability.ts";
import { loadStudioAgentTasks } from "./agent-instructions.ts";
import { candidateNotes, readStudioAgentCandidateView, studioCandidateLineage } from "./agent-candidates.ts";
import { studioShotCandidateQuote, type StudioShotCandidateQuote } from "./shot-plan-quote.ts";
import { studioShotElementOffer } from "./shot-elements.ts";
import { readStudioShotAcceptance } from "./shot-acceptance.ts";
import type { StudioShotFilter, StudioShotPlanBlock, StudioShotsView, StudioShotView } from "./shot-phases.ts";
import { readStudioArtifact, type StudioArtifactRead } from "./artifact-store.ts";
import { STUDIO_RECORDINGS_CLOSED_LINE, STUDIO_RECORDINGS_CLOSED_WORDS, studioRecordingsOpen } from "./audio/recording-gate.ts";
import { captureStudioAudioConsent, captureStudioCopiedConsent, studioAudioReviewConsent, studioConsentHeldLine, studioCopiedConsent, type StudioConsentHeldReason, type StudioCopiedConsent, type StudioRecordingConsent } from "./audio/consent.ts";
import { studioAnchorPointsAt, studioAnchorWords, textAt } from "./anchors.ts";
import { productionMedium, readStudioCommission } from "./commission-store.ts";
import { studioArtifactPointerPath, studioArtifactRevisionPath, studioDigest, studioProductionScope, studioSubjectKey, type StudioArtifactSnapshot, type StudioBindingState, type StudioCheckRead, type StudioEffectiveSource, type StudioPerson, type StudioRuntime, type StudioSubject } from "./contract.ts";
import { outstandingStudioActions, type StudioAddress } from "./controller-core.ts";
import { unitViewOf, type StudioProductionView } from "./controller.ts";
import { STUDIO_HELD_CHECK, STUDIO_UNCONFIRMED_CHECK, STUDIO_UNCONFIRMED_READ, studioAuthorityDecides, studioAuthorityUnarmed, studioCheckArming, studioCheckStanding, studioConfirmedCall, studioInstrumentCost, studioSubjectMedia, type StudioConfirmedChecks, type StudioJudgeCatalogOffer } from "./control-standing.ts";
import { studioAssetVersionRefs } from "./effective.ts";
import { studioContinuationCounts } from "./follow-on.ts";
import { CHECK_WORDS, measurementReason } from "./check-words.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioEvidenceNode } from "./dependency-graph.ts";
import { isImportedState } from "./imported-kind.ts";
import type * as ImportedReaders from "./imported.ts";
import { STUDIO_GATE_ACTION_KIND } from "./kind.ts";
import { studioArtifactCurrency, studioDecisionBinding, studioEvidenceNodes, studioRecordedDecisionBinding } from "./graph.ts";
import { studioInterpretationAvailability } from "./interpretation-availability.ts";
import { studioJoinNeedsHuman } from "./joins/gate-actions.ts";
import { studioJoinRepairs, studioStageInputsFor, studioTransitionsRole, type StudioJoinRepair } from "./joins/applicability.ts";
import { readStudioLedger, type LedgerReadout, type LedgerRow } from "./provider-views.ts";
import { studioReviewSequence } from "./review.ts";
import { HUMAN_CURRENCY_KEYS } from "./human-currency.ts";
import type { StudioPlayerSource } from "./review-media.ts";
import { readStudioLayerArtifact } from "./scope-store.ts";
import { readCurrentStudioSharedFreeze } from "./shared-freeze.ts";
import { readStudioShareOffer } from "./share-offer.ts";
import { readStudioPlacement, type StudioPlacementView } from "./projects.ts";
import {
  assertStageBindingSourceCurrent, loadStageBindingSource, stageBindingFrom, studioStageBindingOf, noteStates, pendingPlayerCheckLine, readStageCalls,
  readStageCallsHead, readStageNotes, readStageNotesHead, readStageNoteSends, readStagePinsFence, stageCallFence, stageCallState, stageViewDigest, studioStageAudioSourcesDigest,
  STUDIO_PLAYER_CALL_NOT_READY, StudioStageCallRefused, type StudioDecisionCall, type StudioNoteState, type StudioStageBinding, type StudioStageBindingSource,
  type StudioStageCallView, type StudioStageCallsHead, type StudioStageNotesHead, type StudioStagePinsFence, type StudioStageReviewMediaFence, type StudioStageSourceFence,
} from "./stage-calls.ts";
import { makerAvailability } from "./stage-executor.ts";
import { effectiveStageDefinition, loadStudioStageRegistry, studioEvidenceStation, type StudioStageRegistry, type StudioStageScope } from "./stage-registry.ts";
import { studioStageDocumentInputs, studioStageModuleFor } from "./stages/modules.ts";
import { studioCallStartsDetailed, studioEditorialCandidateStartsDetailed, studioEditorialHeldMake, studioEditorialHeldMakeStartsDetailed, studioStartsDigest, studioStartsMedia, type StudioStageStartsDetail } from "./starts.ts";
import { EDITORIAL_PRICE_LINE, studioEditorialPriceAwaiting } from "./editorial/price.ts";
import { studioPersistedTechnique } from "./made-technique.ts";
import { readStudioStudyRouteHold } from "./study-request.ts";
import { loadStudioTechniqueRegistry } from "./techniques.ts";
import { readStudioTitle, STUDIO_COPY, STUDIO_NO_KEY_TEXT, StudioViewRefused, type StudioReads } from "./views.ts";
import { readStudioArchived, readStudioListedProductions } from "./production-listing.ts";
import { readStudioWorkFence, StudioWorkStopped, type StudioWorkFence } from "./resume-hold.ts";

export type StageId = CreativeStation;
export type StageStamp = "passed" | "held" | "failed" | "stale" | "waiting_human" | "pending";
export interface StageLink { readonly id: StageId; readonly label: string }
export interface StudioLineLink { readonly text: string; readonly path: string }

export function studioEditorialStaleLine(stageId: StageId, version: number, medium: "picture" | "audio"): string | null {
  const lock = medium === "audio" ? "the edit" : "picture";
  if (stageId === "mix" || stageId === "titles-captions") return `Made from version ${version}. Runs again when ${lock} is locked.`;
  if (stageId === "qc") return `Last run on version ${version}. Runs again on the locked ${medium === "audio" ? "edit" : "picture"}.`;
  return null;
}
export function studioEditorialLockWords(medium: "picture" | "audio"): { readonly word: string; readonly line: string } {
  return medium === "audio"
    ? { word: "Waiting for the edit lock", line: "This stage waits for the edit lock: the cut has to stop changing first." }
    : { word: "Waiting for picture lock", line: "This stage waits for picture lock: the cut has to stop changing first." };
}
export type StudioViewer =
  | { readonly kind: "owner" }
  | { readonly kind: "member"; readonly role: "approver" | "screener" | "delegate" };

export interface StudioSpendView {
  readonly spentMicros: number;
  readonly reservedMicros: number;
  readonly budgetMicros: number | null;
  readonly leftMicros: number | null;
  readonly line: string;
}
export interface StudioHomeView {
  readonly canCreate: boolean;
  readonly archived: number;
  readonly items: readonly {
    readonly productionId: string; readonly title: string; readonly form: string | null; readonly formWord: string; readonly scope: string;
    readonly waiting: StageLink & { readonly stamp: StageStamp; readonly word: string };
    readonly followOn: number;
    readonly spend: StudioSpendView;
  }[];
}
export interface StudioProductionFrameView {
  readonly viewer: StudioViewer;
  readonly productionId: string; readonly title: string; readonly scope: string;
  readonly waiting: StageId;
  /** Picture productions, owner only. The count is of distinct shots with an action. */
  readonly shots?: { readonly href: string; readonly waiting: number };
  readonly spend: StudioSpendView;
  /**
   * True while the production's work is held: restored from the archive and not yet resumed (resume-hold.ts). A page
   * says so; it authorizes nothing, since every write reads the fence again in its own transaction.
   */
  readonly paused: boolean;
  readonly followOn: number;
  /** Present on an imported production: where it came from and when, for the banner every page of it carries. */
  readonly imported?: { readonly sourceWords: string; readonly importedAt: string };
  readonly phases: readonly {
    readonly id: string; readonly name: string; readonly number: string;
    readonly stages: readonly (StageLink & { readonly purpose: string; readonly stamp: StageStamp; readonly word: string })[];
  }[];
}
export interface StudioFrom {
  readonly scope: StudioProjectKind;
  readonly line: string;
  readonly links: readonly StudioLineLink[];
  readonly note: string | null;
}
export interface StudioShareOffer {
  readonly question: string;
  readonly button: string;
  readonly names: readonly string[];
}
/**
 * A generation request as the person reads it: the stored request, each required guarantee with the sentence the
 * guarantees registry gives it, or null once the registry no longer names it.
 */
export type StudioCandidateGeneration = Omit<NonNullable<StudioAgentCandidate["generation"]>, "requirements"> & {
  readonly requirements: readonly (NonNullable<StudioAgentCandidate["generation"]>["requirements"][number] & { readonly says: string | null })[];
};
/** The request with its guarantees' sentences, so the page prints the registry's words without bundling the registry. */
export function studioCandidateGeneration(generation: NonNullable<StudioAgentCandidate["generation"]>): StudioCandidateGeneration {
  const guarantees = loadStudioTechniqueRegistry().guarantees.guarantees;
  return {
    ...generation,
    requirements: generation.requirements.map((requirement) => {
      const id = studioGuaranteeIdSchema.safeParse(requirement.guarantee);
      return { ...requirement, says: id.success ? guarantees[id.data].says : null };
    }),
  };
}
export type StudioCandidatePreview = {
  readonly candidateId: string;
  readonly viewDigest: string;
  readonly targetDigest: string;
  readonly notes: readonly StudioStageNote[];
  readonly role: StudioAgentCandidate["role"];
  /** The role's words in the roles registry: what the page calls the agent that made it. */
  readonly roleLabel: string;
  readonly executor: StudioAgentCandidate["executor"];
  readonly createdAt: string;
  readonly answers: StudioAgentCandidate["answers"];
  readonly expectedEffects: readonly string[];
  readonly goesOutOfDate: readonly string[];
  readonly checks: { readonly state: "validated"; readonly line: string };
  /** Owner-only shot forecasts and the prospective study price, bound to the candidate view. */
  readonly shotQuote?: StudioShotCandidateQuote;
  readonly shotPlan?: StudioShotPlanBlock;
} & (
    | { readonly kind: "made"; readonly documents: readonly { readonly artifactId: string; readonly base: { readonly revision: number; readonly digest: string } | null; readonly digest: string; readonly content: Json }[] }
    | { readonly kind: "generation_request"; readonly generation: StudioCandidateGeneration }
  );
export interface StudioStageView {
  readonly viewer: StudioViewer;
  readonly productionId: string;
  readonly productionTitle: string;
  readonly stage: StageLink & {
    readonly phase: { readonly id: string; readonly name: string; readonly number: string };
    readonly craft: string | null; readonly purpose: string; readonly question: string | null;
    readonly kind: "authoring" | "gate" | "decision" | "projection";
  };
  readonly status: StudioStageStatus;
  readonly version: number | null;
  readonly call: StudioStageCall;
  readonly made: StudioStageMade;
  readonly candidate?: StudioCandidatePreview | null;
  /** Mix only (L-EDIT 3.5.2, 6.7): the loudness standards the owner chooses among, and the one the policy names. */
  readonly loudness?: StudioLoudnessChoice;
  readonly madeWhen: string | null;
  readonly inherited: readonly StudioFrom[];
  readonly share: StudioShareOffer | null;
  readonly change: StudioStageChange | null;
  readonly notes: readonly StudioStageNote[];
  readonly tools: readonly StudioStageMeasurement[];
  readonly agents: readonly StudioStageRead[];
  readonly empty: { readonly tools: string; readonly agents: string };
  readonly versions: readonly StudioStageVersion[];
  readonly inputs: readonly (StageLink & { readonly stamp: StageStamp; readonly word: string })[] | "every";
  readonly feeds: readonly (StageLink & { readonly stamp: StageStamp; readonly word: string })[];
  readonly spend: StudioSpendView;
  readonly costNote: string | null;
  readonly costEmpty: string | null;
  readonly cost: readonly StudioStageCost[];
  readonly files: readonly StudioStageFile[];
  readonly delivery: StudioDeliveryView | null;
  readonly detailsNote: readonly string[];
  readonly next: StageLink | null;
  readonly viewDigest: string;
  /** True on a view of an imported production: its page draws the stage with the generic blocks, and nothing on it can change or spend. */
  readonly imported?: true;
}
export interface StudioDeliveryView {
  readonly release: { readonly line: string; readonly current: boolean };
  readonly files: readonly StudioDeliveryFile[];
  readonly links: readonly StudioDeliveryLinkItem[];
  readonly owner: boolean;
  readonly timeline: { readonly name: string; readonly path: string } | null;
  readonly again: { readonly kind: "masters" | "package" | "export"; readonly line: string; readonly workId: string } | null;
  readonly exportable: boolean;
  readonly note: string | null;
  /** Why no file can be linked, in one sentence: a member, a studio with no signer, or nothing released. Null when something can be. */
  readonly why: string | null;
  /** Archive only: the audit exports and the words around them. Every other stage leaves it out. */
  readonly archive?: StudioDeliveryArchive;
}
export interface StudioDeliveryFile {
  readonly key: string; readonly label: string; readonly format: string; readonly size: string;
  readonly digest: string; readonly linkable: boolean;
}
/** Archive's export area. `exports` are the finished exports, newest first; each names its file in `files` by key and carries its own links, and `links` on the view holds the same links as one flat list. */
export interface StudioDeliveryArchive {
  readonly exports: readonly StudioDeliveryExport[];
  /** The sentence printed beside the Make an audit export button: none made yet, being made, could not be made. Null when there is nothing to say. */
  readonly line: string | null;
}
/** The sentence a member reads in `delivery.why`, in place of any link or export control. One home for the words: the stage modules and the member projection print these. */
export const STUDIO_DELIVERY_MEMBER_WHY = {
  destinations: "Only the owner of this production can get a link to these files.",
  archive: "Only the owner of this production can get a link to an audit export or make one.",
} as const;
/** Why nothing is linkable when the studio has no signer, for the owner. */
export const STUDIO_DELIVERY_NO_SIGNER_WHY = "The studio cannot make links here, so no file has Get a link.";
export interface StudioDeliveryExport {
  readonly number: number;
  readonly workId: string;
  /** The key of this export's file in the view's `files` (`export:<workId>`). */
  readonly fileKey: string;
  /** `Audit export <n>, made <day> at <HH:MM> for the release.` or `... on request.` */
  readonly line: string;
  /** The Digest check: every archived file matches, or how many do not. */
  readonly digestLine: string;
  /** Present when the Digest check failed: the line that names the failing files. */
  readonly checkLine?: string;
  /** As asked: whether the export holds every record the production had. */
  readonly askedLine: string;
  readonly links: readonly StudioDeliveryLinkItem[];
}
/** One link to a released file or an export, as the owner's page lists it. `path` is the studio download path while the link is live, never a storage URL. */
export interface StudioDeliveryLinkItem {
  readonly linkId: string;
  readonly fileKey: string;
  readonly state: "live" | "expired" | "stopped";
  /** The sentence the page prints: when it was made and until when it works, or when it stopped. */
  readonly line: string;
  readonly path: string | null;
}
export interface StudioStageStatus {
  readonly stamp: StageStamp;
  readonly word: string;
  readonly line: string;
  readonly links: readonly StudioLineLink[];
  readonly engine: { readonly status: WorkflowStatus; readonly reason: StatusReasonCode | null; readonly missing: string | null } | null;
}

/** Scratch inputs alone cannot make the sound screening ready for a person. */
export function studioSoundScreeningStatus(status: StudioStageStatus, medium: "picture" | "audio", stage: StageId, version: number | null): StudioStageStatus {
  return medium === "audio" && stage === "screening" && version === null && status.word === "Waiting for you"
    ? { ...status, stamp: "pending", word: "Not started", line: "Waiting for the listening rough.", links: [] }
    : status;
}
/** Each line is a complete server-printed sentence, with amounts from studioMoney. */
export interface StudioStageStarts {
  readonly accept: { readonly line: string; readonly links: readonly StudioLineLink[] } | null;
  readonly sendBack: { readonly line: string; readonly links: readonly StudioLineLink[] } | null;
}
/** One call's price confirmation: `needed` shows the owner the price and a Confirm button; `confirmed` says what was confirmed. */
export interface StudioPriceConfirmation {
  readonly state: "needed" | "confirmed";
  readonly line: string;
  /** Owner only: the individual operations the confirmation covers or leaves held. */
  readonly work?: readonly { readonly label: string; readonly subject: string | null; readonly quantity: number; readonly attempts: number; readonly state: "priced" | "held" | "connected"; readonly maximum: string | null }[];
}
export interface StudioPriceConfirmations {
  readonly accept: StudioPriceConfirmation | null;
  readonly sendBack: StudioPriceConfirmation | null;
  /** By choice id, for a decision with model choices: each choice that starts paid work. */
  readonly choices?: Readonly<Record<string, StudioPriceConfirmation>>;
}
export type StudioStageCall = (
  | { readonly kind: "not_applicable"; readonly text: string; readonly go: StageLink | null; readonly next: StageLink | null }
  | {
    readonly kind: "decide"; readonly question: string | null;
    readonly heading?: string | null;
    readonly note?: string | null;
    readonly choices?: readonly StudioEscalationChoice[] | null;
    readonly starts: StudioStageStarts | null;
    /** The digest of `starts`, sent back with the call so a price that changed since the page was read is refused as such. */
    readonly startsDigest?: string;
    readonly accept: { readonly label: string; readonly enabled: boolean; readonly why: string | null; readonly whyLinks: readonly StudioLineLink[]; readonly passkey: boolean; readonly hasPasskey: boolean };
    readonly sendBack: { readonly enabled: boolean; readonly passkey: boolean };
    readonly invite: StudioLineLink | null;
    /** Owner only: whether the owner has confirmed the price of what a member's decision on each call would start. */
    readonly priceConfirmation?: StudioPriceConfirmations;
  }
  | { readonly kind: "made"; readonly outcome: "accepted" | "sent_back"; readonly by: string; readonly at: string; readonly line: string; readonly passkey: boolean; readonly question: string | null; readonly next: StageLink | null; readonly sendBack?: { readonly enabled: boolean; readonly passkey: false }; readonly starts?: StudioStageStarts | null; readonly startsDigest?: string }
  | { readonly kind: "running"; readonly line: string; readonly question: string | null; readonly target: StageLink | null }
  | { readonly kind: "waiting"; readonly line: string; readonly question: string | null; readonly target: StageLink | null; readonly invite: StudioLineLink | null; readonly retry?: boolean; readonly confirmMake?: boolean; readonly renderRetry?: boolean; /** The digest of the price the owner's Make again confirms, named by the press so a price that changed since is refused. */ readonly priceDigest?: string }
) & { readonly links: readonly StudioLineLink[] };
/** One standard of contracts/studio/loudness-standards.json, as the Mix stage prints it: `${name}: ${targetLufs} LUFS, loudest peak ${maxTruePeakDbfs} dB`. */
export interface StudioLoudnessOption {
  readonly id: string;
  readonly name: string;
  readonly targetLufs: number;
  readonly maxTruePeakDbfs: number;
}
/**
 * How loud the film plays (L-EDIT 6.7): every standard the owner may choose, the standard the production's policy names
 * (its numbers as the policy recorded them) or null before one is chosen, and whether this reader is the one who chooses.
 */
export interface StudioLoudnessChoice {
  readonly standards: readonly StudioLoudnessOption[];
  readonly chosen: StudioLoudnessOption | null;
  readonly canChoose: boolean;
}
/**
 * The editorial render the shown version waits on, or failed in (L-EDIT 5.7, 6.11), and `missing` with no id when none was
 * asked for. The page reads the render by its id while it is queued or running, asks the render route when there is none,
 * and its Try again posts the render route; a review copy is not asked for until the render is made.
 */
export interface StudioMadeRender {
  readonly renderId: string | null;
  readonly state: "missing" | "queued" | "running" | "failed";
}
export type StudioStageMade = (
  | { readonly kind: "not_applicable"; readonly text: string }
  | { readonly kind: "nothing"; readonly text: string }
  | { readonly kind: "document"; readonly madeBy: StudioMadeBy | null; readonly blocks: readonly StudioBlock[] }
  | { readonly kind: "table" | "checks"; readonly madeBy: StudioMadeBy; readonly blocks: readonly StudioBlock[] }
  | { readonly kind: "board"; readonly madeBy: StudioMadeBy; readonly board: StudioBoard }
  | { readonly kind: "player"; readonly madeBy: StudioMadeBy; readonly player: StudioPlayerSource; readonly blocks: readonly StudioBlock[]; readonly render?: StudioMadeRender }
) & { readonly callReadiness?: { readonly ready: true; readonly requiresPlayer?: StageId } | { readonly ready: false; readonly line: string } };

export function studioNothingMade(): Extract<StudioStageMade, { readonly kind: "nothing" }> {
  return { kind: "nothing", text: "Nothing here yet." };
}

/** The Mix stage's loudness choice from the policy and the standards catalog. A policy names only a listed standard (policy.ts). */
export function studioLoudnessChoice(policy: StudioPolicySnapshot, canChoose: boolean): StudioLoudnessChoice {
  const standards = STUDIO_LOUDNESS_STANDARDS.standards.map(({ id, name, targetLufs, maxTruePeakDbfs }) => ({ id, name, targetLufs, maxTruePeakDbfs }));
  const chosen = policy.programLoudness;
  if (chosen === undefined) return { standards, chosen: null, canChoose };
  const listed = standards.find((standard) => standard.id === chosen.standard);
  if (listed === undefined) throw new StateValueIntegrityError(`the policy names loudness standard ${chosen.standard}, which is not listed`);
  return { standards, chosen: { id: listed.id, name: listed.name, targetLufs: chosen.targetLufs, maxTruePeakDbfs: chosen.maxTruePeakDbfs }, canChoose };
}
export type StudioMadeBy =
  | {
    readonly maker: { readonly kind: "person"; readonly name: string }
    | { readonly kind: "agent"; readonly role: string; readonly label: string; readonly executor: "hosted" | "connected"; readonly model: string | null; readonly client: string | null }
    | { readonly kind: "generation"; readonly provider: string; readonly model: string; readonly technique: { readonly id: string; readonly name: string } | null; readonly providerName: string; readonly modelName: string; readonly link: boolean }
    | { readonly kind: "tool"; readonly tool: string; readonly label: string; readonly version: string | null }
    | { readonly kind: "system"; readonly label: string; /** A whole sentence to print instead of `Made by <label>`, when the system's words say more (an import). */ readonly line?: string };
    readonly at: string;
  }
  | { readonly maker: { readonly kind: "unknown"; readonly label: "Maker not recorded" }; readonly at: null };
export type StudioBlock =
  | { readonly type: "rows"; readonly rows: readonly (readonly [string, string])[] }
  | { readonly type: "read"; readonly text: string; readonly links?: readonly StudioLineLink[] }
  | { readonly type: "heading"; readonly text: string }
  | { readonly type: "list"; readonly items: readonly string[] }
  | { readonly type: "quote"; readonly text: string }
  | { readonly type: "points"; readonly items: readonly (readonly [string, string])[] }
  | { readonly type: "uploads"; readonly items: readonly { readonly id: string; readonly label: string; readonly line: string; readonly action: "add" | "replace" | null; readonly path: string; readonly accept: readonly string[] }[] }
  | { readonly type: "table"; readonly head: readonly string[]; readonly rows: readonly (readonly string[])[] }
  | { readonly type: "page"; readonly artifactId: string | null; readonly revision: number | null; readonly note: string; readonly scenes: readonly { readonly id: string; readonly heading: string; readonly purpose: string; readonly lines: readonly { readonly id: string; readonly beatId: string; readonly text: string; readonly path: string; readonly hold: { readonly frames: number; readonly intent: string; readonly line: string } | null }[] }[] }
  | StudioShotPlanBlock
  | { readonly type: "beats"; readonly beats: readonly { readonly id: string; readonly order: number; readonly purpose: string; readonly line: string | null }[] }
  | { readonly type: "sketch"; readonly shotId: string; readonly media: StudioMediaRef; readonly caption: string }
  | { readonly type: "source"; readonly entries: readonly { readonly id: string | null; readonly claim: string; readonly supportingPassage: string | null; readonly useLimit: string | null; readonly published: string | null; readonly note: string | null }[] }
  // `media` is null while the mark has no picture yet; `caption` then carries the server's sentence.
  | { readonly type: "mark"; readonly media: StudioMediaRef | null; readonly background: string; readonly caption: string }
  | { readonly type: "swatches"; readonly items: readonly { readonly name: string; readonly hex: string; readonly use: string }[] }
  | { readonly type: "stills"; readonly round: { readonly version: number; readonly line: string } | null; readonly line: string; readonly cards: readonly StudioStillCard[] }
  | { readonly type: "shot-details"; readonly shots: readonly StudioShotDetail[] }
  | { readonly type: "archive"; readonly rows: readonly { readonly what: string; readonly version: number; readonly date: string | null; readonly digest: string; readonly record: string }[] }
  | { readonly type: "release"; readonly gates: readonly (StageLink & { readonly stamp: StageStamp; readonly word: string })[] }
  | { readonly type: "board"; readonly board: StudioBoard }
  | { readonly type: "records"; readonly records: readonly StudioRecordItem[] };
/** One record of an imported production, as the Imported records block lists it. */
export interface StudioRecordItem {
  readonly recordId: string; readonly name: string; readonly kind: "document" | "image" | "video" | "audio" | "other";
  readonly summary: string; readonly recordedAt: string | null; readonly held: boolean;
  /** A held image, video or audio file, served like any media of the stage. */
  readonly media: StudioMediaRef | null;
  /** Why a held recording is not played, in the words the page shows; null when it is playable or is not a recording. */
  readonly playbackHold: string | null;
  readonly durationSeconds: number | null;
  /** Where a held document's text is read; null for every other record. */
  readonly textUrl: string | null;
}
export interface StudioEscalationChoice {
  readonly id: string; readonly label: string; readonly line: string; readonly enabled: boolean;
  readonly why: string | null; readonly link: { readonly href: string; readonly label: string } | null;
}
/** What a held step's Try again shows: a bound price, free local work, or the reason it is held. */
export type StudioRetryPriceView = { readonly kind: "priced"; readonly line: string; readonly digest: string } | { readonly kind: "free" | "held"; readonly line: string };
export interface StudioStillCard {
  readonly shotId: string; readonly says: string;
  readonly still: StudioMediaRef | null; readonly sketch: StudioMediaRef | null;
  readonly contract: readonly (readonly [string, string])[];
  readonly source: string; readonly stamp: StageStamp; readonly word: string; readonly line: string; readonly tries: string;
  readonly earlier: readonly { readonly still: StudioMediaRef; readonly reason: string; readonly date: string }[];
  /** Omitted from the member projection. */
  readonly shotHref?: string;
  /** Owner only: a held step and the price its Try again confirms. Omitted from member cards. */
  readonly retry?: { readonly stageId: "sources" | "takes"; readonly retryId: string; readonly price: StudioRetryPriceView } | null;
}
export interface StudioShotDetail {
  readonly shotId: string; readonly still: StudioMediaRef | null;
  readonly contract: readonly (readonly [string, string])[];
  readonly checks: readonly string[]; readonly read: string | null;
  readonly stamp: StageStamp; readonly word: string; readonly line: string; readonly tries: string;
}
export interface StudioBoard {
  readonly cards: readonly { readonly shotId: string; readonly label: string; readonly frames: number; readonly textOnly: boolean; readonly exclusion: string | null; readonly clauses: readonly string[]; readonly line: string; readonly sketch: StudioMediaRef | null }[];
}
export interface StudioMediaRef { readonly artifactId: string; readonly revision: number; readonly digest: string; readonly url: string; readonly kind: "image" | "video" | "audio" | "timeline" }
export type { StudioPlayerFocus, StudioPlayerSource } from "./review-media.ts";
export interface StudioStageChange {
  readonly target: { readonly artifactId: string; readonly baseRevision: number; readonly label: string };
  readonly targets: readonly { readonly artifactId: string; readonly baseRevision: number; readonly label: string }[];
  readonly available: boolean;
  readonly hold: string | null;
  readonly holdLinks: readonly StudioLineLink[];
  readonly link: { readonly href: string; readonly label: string } | null;
}
export interface StudioStageNote {
  readonly id: string; readonly author: string; readonly createdAt: string; readonly when: string; readonly body: string;
  readonly madeOn: number | null; readonly anchor: StudioNoteAnchor | null;
  readonly anchorWords: string;
  readonly pointsAt: "same" | "changed" | null;
  readonly pointsAtLine: string | null;
  readonly unansweredIn: number | null;
  readonly unansweredLine: string | null;
  readonly mayAnswer: boolean;
  readonly state: "open" | "sent" | "answered" | "withdrawn";
  readonly answer: { readonly author: string; readonly body: string; readonly createdAt: string; readonly when: string; readonly version: number | null } | null;
  readonly mayWithdraw: boolean;
}
export type StudioNoteAnchor = StageNoteAnchor;
/** An accepted set whose call record matches the release. Counts are present only when the call records both. */
export interface StudioStageConfirmation {
  readonly medium: ControlMedium;
  readonly confirmedBy: string;
  readonly confirmedAt: string;
  readonly line: string;
  readonly goodCount?: number;
  readonly badCount?: number;
}
export interface StudioStageMeasurement {
  readonly lead: string;
  readonly value: string;
  readonly tool: string;
  readonly status: "passed" | "held" | "failed" | "pending";
  readonly detail: {
    readonly command: string | null; readonly input: readonly string[]; readonly sha256: string;
    readonly values: Readonly<Record<string, string | number>> | null; readonly ran: string | null; readonly ranWhen: string | null; readonly note: string | null;
    readonly record: { readonly instrument: string; readonly check: string | null; readonly planRevision: number | null; readonly notRequiredFor: string | null };
    readonly decides?: boolean;
    readonly confirmations?: readonly StudioStageConfirmation[];
    readonly measuredTool?: string;
    readonly toolVersion?: string;
    readonly modelRead?: StudioCheckRead | null;
  };
}
export interface StudioStageRead {
  readonly role: string; readonly read: string; readonly status: "passed" | "held" | "pending"; readonly answered: string | null;
  readonly detail: { readonly watched: string; readonly source: string | null; readonly executor: "hosted" | "connected"; readonly model: string | null; readonly client: string | null; readonly decides?: boolean; readonly confirmations?: readonly StudioStageConfirmation[] };
  readonly waiting: { readonly state: "waiting" | "connect"; readonly text: string; readonly links: readonly StudioLineLink[] } | null;
}
export interface StudioStageVersion { readonly version: number; readonly date: string; readonly when: string; readonly summary: string; readonly by: string; readonly origin: string; readonly proposalId: string | null }
export interface StudioStageCost { readonly provider: string; readonly model: string; readonly providerName: string; readonly modelName: string; readonly link: boolean; readonly quoted: string; readonly reserved: string; readonly hasReservation: boolean; readonly spent: string | null; readonly provisional: boolean; readonly record: string; readonly exact: { readonly quotedMicros: number; readonly reservedMicros: number; readonly spentMicros: number | null } }
export interface StudioStageFile { readonly name: string; readonly bytes: number; readonly sha256: string }

const UNCONFIRMED_CHECK = STUDIO_UNCONFIRMED_CHECK;

export const STAGE_STATUS_WORDS = ["Accepted", "Waiting for you", "Sent back", "Out of date", "Not started", "Not needed", "In progress", "Held", "Failed", "Waiting for picture lock", "Waiting for the edit lock", "Cancelled", "Imported"] as const;
export const STAGE_REASON_LINES: Readonly<Record<StatusReasonCode, string>> = {
  evidence_missing: "A check ran but its result was not recorded.",
  instrument_unavailable: "A check could not run, so nothing was judged.",
  unarmed: STUDIO_HELD_CHECK,
  inconclusive: "A read came back without an answer.",
  policy_invalid: "Who decides this is not set for this production.",
  binding_unavailable: "What this was checked against could not be worked out.",
  outputs_incomplete: "Its checks passed, but some of what it makes is missing.",
  clause_unmeasured: "A shot asks for something no check can confirm yet. A person is the check.",
  prohibition: "The contract forbids what was asked for.",
  rights_missing: "A likeness, voice or source licence is not on record for this use.",
  rights_withdrawn: "A rights grant it relies on was withdrawn.",
  handle_deficit: "A transition needs more footage than the shots either side have.",
  spend_refused: "This would go over a spending limit.",
  budget_breached: "A spending limit was breached. Nothing more is spent until it is cleared.",
  quote_unavailable: "No current price is available for any allowed model.",
  route_unavailable: "No allowed model can do this with the keys saved.",
  credential_unavailable: "A key this needs is missing or was changed.",
  provider_unavailable: "The provider is not answering.",
  submission_unknown: "The provider did not confirm how this job ended.",
  feedback_unresolved: "Each open note needs an answer first.",
  not_started: "",
  upstream_not_passed: "Something it is made from changed.",
  decision_required: "",
  binding_moved: "It changed after it was checked or decided. The call is made again.",
  gate_failed: "A check did not pass.",
  work_unusable: "What came back could not be used, so nothing was made.",
  context_too_large: "What this stage reads is more than any allowed model can take at once.",
  no_technique: "Nothing the studio can use can do this yet.",
};

export interface StudioStageViewOptions {
  readonly reads: StudioReads; readonly hasPasskey: boolean; readonly timeZone: string; readonly includeCandidate?: boolean;
  readonly allowTimelineSource?: (stageId: StageId, version: number) => Promise<boolean>;
}

interface DecisionView {
  readonly ready: boolean;
  readonly why: string | null;
  readonly viewDigest: string;
  readonly current: StudioDecisionCall | null;
  readonly invite?: StudioLineLink | null;
  readonly heading?: string | null;
  readonly note?: string | null;
  readonly choices?: readonly StudioEscalationChoice[] | null;
}
interface RecordedStageDecision { readonly call: StudioDecisionCall; readonly subjectKey: string }
type NotApplicable = StudioStageRegistry["frame"]["notApplicable"][number];
type EngineStatus = NonNullable<StudioStageStatus["engine"]>;
type StageArtifactRead = StudioArtifactRead & { readonly effectiveDigest?: string; readonly sourceLayer?: StudioEffectiveSource["layer"] };
interface StageProjection {
  readonly definition: StudioStageDefinition;
  readonly notApplicable: NotApplicable | null;
  readonly binding: StudioStageBinding | null;
  readonly artifacts: readonly StageArtifactRead[] | null;
  readonly source: StudioStageSourceFence | null;
  readonly callsHead: StudioStageCallsHead | null;
  readonly watchCallsHead: boolean;
  readonly calls: readonly StageCall[];
  readonly notesHead: StudioStageNotesHead | null;
  readonly notes: readonly StudioNoteState[];
  readonly decisionStage: boolean;
  readonly decisionView: DecisionView | null;
  readonly current: StageCall | StudioDecisionCall | null;
  readonly engine: EngineStatus | null;
  readonly version: number | null;
  readonly status: StudioStageStatus;
  /** A prepared Release whose binding and own prerequisites hold: its other stages are checked once every stage is projected. */
  readonly releasePending?: true;
  readonly shotAcceptancePending?: true;
  readonly deliveryWork: { readonly state: string; readonly workId: string | null } | null;
}
interface StudioProjection {
  readonly registry: StudioStageRegistry;
  readonly source: StudioStageBindingSource;
  readonly production: StudioProductionView;
  readonly placement: StudioPlacementView | null;
  readonly spend: StudioSpendView | null;
  readonly title: string;
  readonly brief: Brief | null;
  readonly scope: StudioStageScope;
  readonly stages: ReadonlyMap<StageId, StageProjection>;
}

/** Sound skips stages its medium does not need; picture retains the registry's exact sequence. */
function nextStageId(projection: StudioProjection, stageId: StageId): StageId | undefined {
  const order = projection.registry.inPhaseOrder;
  const position = order.findIndex((item) => item.id === stageId);
  for (let index = position + 1; index < order.length; index++) {
    const candidate = order[index]!.id;
    if (projection.scope.medium !== "audio" || projection.stages.get(candidate)?.notApplicable === null) return candidate;
  }
  return undefined;
}

// The workflow evaluator currently returns these strings, rather than reason codes.
const ENGINE_REASON_CODES: Readonly<Record<string, StatusReasonCode>> = {
  "Gate evidence is missing": "evidence_missing",
  "Gate instrument unavailable": "instrument_unavailable",
  "Current evidence binding unavailable or invalid": "binding_unavailable",
  "Evidence does not match current bindings": "binding_moved",
  "Gate authority policy unavailable or invalid": "policy_invalid",
  "Persisted gate failed": "gate_failed",
  "instrument evidence failed": "gate_failed",
  "agent evidence failed": "gate_failed",
  "Gate has not run": "not_started",
  "Required eligible human approvals missing": "decision_required",
};

function reasonCode(reason: string): StatusReasonCode | null {
  const explicit = statusReasonCodeSchema.safeParse(reason.split(":", 1)[0]);
  return explicit.success ? explicit.data : ENGINE_REASON_CODES[reason] ?? null;
}

/** The line a stage prints for an engine reason, or an empty line when the reason has no words. */
export function studioStageReasonLine(reason: string): string {
  const code = reasonCode(reason);
  return code === null ? "" : STAGE_REASON_LINES[code];
}

function assertPerson(address: StudioAddress, person: StudioPerson): void {
  if (person.kind !== "person" || person.accountId !== address.accountId) {
    throw new StudioViewRefused("not_found", "studio production not found");
  }
}

function briefOf(production: StudioProductionView): Brief | null {
  const content = production.state.artifacts.get("brief")?.content;
  if (content === undefined || content === null) return null;
  const checked = validateBrief(content);
  if (!checked.valid) throw new StateValueIntegrityError("the production brief is invalid");
  return checked.value;
}

function scopeOf(brief: Brief | null, registry: StudioStageRegistry, placement: StudioPlacementView | null): string {
  const project = placement?.chain[placement.chain.length - 1]?.title;
  const description = brief === null ? "" : `${registry.frame.formWords[brief.form]} · ${registry.frame.storyWords[brief.story]}`;
  return [project, description].filter(Boolean).join(" · ");
}


function matches(id: string, pattern: string): boolean {
  const parts = id.split("/");
  const expected = pattern.split("/");
  // A placeholder stands for any text inside its segment, so `bridge/{from}~{to}` matches `bridge/SH02~SH03`.
  return parts.length === expected.length && expected.every((part, index) => {
    if (part === "*") return true;
    const literal = part.split(/\{[^}]+\}/g).map((piece) => piece.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    return new RegExp(`^${literal.join(".+")}$`).test(parts[index]!);
  });
}
export { matches as studioStagePatternMatches };

function selectedNode(stage: StudioStageDefinition, node: StudioEvidenceNode, scope?: StudioStageScope): boolean {
  if ((scope === undefined ? node.station : studioEvidenceStation(loadStudioStageRegistry(), node.station, scope)) === stage.id) return true;
  return stage.evidence.selectors.some((selector) => selector.gate === node.gate && selector.authority === node.authority
    && (selector.authority !== "instrument" || selector.instrument === undefined || selector.instrument === node.instrument));
}

function stageEngine(stage: StudioStageDefinition, production: StudioProductionView, scope?: StudioStageScope): EngineStatus | null {
  const evaluation = production.evaluation;
  if (production.run === null || evaluation === null) return null;
  if (stage.id === "bridges" && studioJoinNeedsHuman(production)) {
    return { status: "waiting_human", reason: null, missing: null };
  }
  const candidates: EngineStatus[] = [];
  for (const unit of evaluation.units) {
    const view = unitViewOf(evaluation.graph, unit.unit.id);
    if (view === undefined) continue;
    for (const gate of view.gates) {
      const belongs = studioEvidenceNodes(production.state, scope?.medium).some((node) => node.gate === gate.id
        && node.unitKind === unit.unit.kind && matches(unit.unit.id, node.unit) && selectedNode(stage, node, scope)
        && (stage.id !== "bridges" || node.authority !== "instrument" || studioAuthorityDecides({
          nodes: [node], release: production.state.release, confirmed: production.checkCalls, catalog: production.checkCatalog,
          mediaOf: (item) => studioSubjectMedia({ state: production.state, unit: unit.unit, node: item }),
        })));
      const decision = stage.decision !== null && stage.decision.gate === gate.id
        && STUDIO_DEPENDENCY_GRAPH().decisions.some((node) => node.stage === stage.decision?.humanStage
          && node.gate === gate.id && (node.subject === "production" ? unit.unit.kind === "intent" || unit.unit.kind === "cut" || unit.unit.kind === "deliver" : unit.unit.kind === "shot"));
      if (!belongs && !decision) continue;
      if (gate.status === "failed" && gate.reason === "Human review rejected") continue;
      candidates.push({ status: gate.status, reason: reasonCode(gate.reason), missing: gate.reason });
    }
  }
  const priority: readonly WorkflowStatus[] = ["failed", "held", "stale", "running", "waiting_provider", "waiting_agent", "cancelled"];
  return priority.flatMap((status) => candidates.filter((candidate) => candidate.status === status))[0] ?? candidates[0] ?? null;
}

function dayMonth(iso: string, formatter: Intl.DateTimeFormat): string {
  return formatter.format(new Date(iso));
}

export function studioDayMonth(iso: string, timeZone: string): string {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", timeZone: timeZone || "UTC" });
  } catch {
    formatter = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
  }
  return dayMonth(iso, formatter);
}

export function studioStageStatusOf(stage: StudioStageDefinition, notApplicable: NotApplicable | null, engine: EngineStatus | null,
  current: StageCall | StudioDecisionCall | null, binding: Pick<StudioStageBinding, "artifacts" | "evidence"> | null, version: number | null,
  production: StudioProductionView, person: StudioPerson, grants: StudioReads["agentGrants"], timeZone = "UTC",
  sentNotes: readonly StudioNoteState[] = [], work: readonly { readonly state: StudioAgentWorkRecord["state"]; readonly noteIds: readonly string[] }[] = [],
  medium: "picture" | "audio" = "picture", moduleStatus: StudioStageStatus | null = null): StudioStageStatus {
  const result = (stamp: StageStamp, word: string, line = "", links: readonly StudioLineLink[] = []): StudioStageStatus => ({ stamp, word, line, links, engine });
  if (notApplicable !== null) return result("pending", "Not needed");
  if (engine?.status === "failed") return result("failed", "Failed", engine.reason === null ? "" : STAGE_REASON_LINES[engine.reason]);
  if (engine?.status === "held") return result("held", "Held", engine.reason === null ? "" : STAGE_REASON_LINES[engine.reason]);
  if (engine?.status === "stale") return result("stale", "Out of date", engine.reason === null ? "" : STAGE_REASON_LINES[engine.reason]);
  if (engine?.status === "running" || engine?.status === "waiting_provider" || engine?.status === "waiting_agent") {
    const grant = grants.find((item) => item.revokedAt === null);
    const line = engine.status === "waiting_agent"
      ? grant === undefined ? "Connect an assistant to read it." : `Waiting for ${grant.clientName} to read it.`
      : version === null ? "" : `Running on version ${version}`;
    return result("pending", "In progress", line,
      engine.status === "waiting_agent" && grant === undefined ? [{ text: "Connect an assistant", path: "/account/agents" }] : []);
  }
  if (engine?.status === "cancelled") return result("pending", "Cancelled");
  if (moduleStatus !== null) return moduleStatus;
  // A sound-only First cut waits on no lock, but its timeline and sound edit derive from the recording set: after a take is replaced it
  // can no longer be locked, so an acceptance of the old cut must not still read Accepted.
  if ((stage.flow.waitsForLock || stage.id === "cut") && current !== null && ("call" in current ? current.call === "accept" : current.outcome === "accepted")) {
    for (const ref of binding?.artifacts ?? []) {
      const currency = studioArtifactCurrency(production.state, ref.artifactId);
      if (currency.recorded !== null && !currency.current) return result("stale", "Out of date");
    }
  }
  if (current !== null) {
    const accepted = "call" in current ? current.call === "accept" : current.outcome === "accepted";
    if (accepted) {
      const who = "actor" in current ? current.actor.accountId === person.accountId ? "you" : "a person" : current.by;
      const at = "createdAt" in current ? current.createdAt : current.at;
      const date = dayMonth(at, new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", timeZone }));
      return result("passed", "Accepted", `Accepted by ${who}, ${date}`);
    }
    const sent = new Set(sentNotes.filter((note) => note.state === "sent").map((note) => note.note.id));
    const revising = work.some((item) => (item.state === "queued" || item.state === "running") && item.noteIds.some((id) => sent.has(id)));
    return result("held", "Sent back", revising && version !== null ? `Version ${version + 1} in progress` : "Waiting for a new version");
  }
  for (const ref of binding?.artifacts ?? []) {
    const currency = studioArtifactCurrency(production.state, ref.artifactId);
    if (currency.recorded !== null && !currency.current) return result("stale", "Out of date");
  }
  if ((binding?.artifacts.length ?? 0) > 0 || (binding?.evidence.length ?? 0) > 0) {
    return result("waiting_human", "Waiting for you", version === null ? "" : `Version ${version}`);
  }
  const locked = production.evaluation?.qualified.get("locked")?.get("cut");
  if (stage.flow.waitsForLock && (locked === undefined || "unavailable" in locked)) return result("pending", studioEditorialLockWords(medium).word);
  return result("pending", "Not started");
}

async function recordedDecision(db: StateDatabase, person: StudioPerson, reads: StudioReads,
  production: StudioProductionView, stage: StudioStageDefinition): Promise<RecordedStageDecision | null> {
  if (stage.decision === null || production.review.head === null) return null;
  const candidates = production.review.versions.flatMap((record) => record.decisions).filter((decision) => {
    if (decision.stage !== stage.decision?.humanStage || decision.decision === undefined) return false;
    if (production.review.head?.current[studioSubjectKey(decision.stage, decision.subject)] !== decision.version) return false;
    const live = studioRecordedDecisionBinding(production.state, decision.stage, decision.subject);
    return live.ok && HUMAN_CURRENCY_KEYS.every((key) => live.binding[key] === decision.digests[key]);
  });
  candidates.sort((a, b) => b.committedSequence - a.committedSequence);
  const current = candidates[0];
  if (current === undefined) return null;
  return {
    call: {
      outcome: current.decision === "approve" ? "accepted" : "sent_back",
      by: await principalName(db, person, current.actor, reads.agentGrants), at: current.createdAt
    },
    subjectKey: studioSubjectKey(current.stage, current.subject),
  };
}


async function projectOnce(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, options: StudioStageViewOptions,
  selected: StageId | null, includeSpend: boolean): Promise<StudioProjection> {
  const { db } = rt;
  const registry = loadStudioStageRegistry();
  const [source, title, notesHead, spend, commission] = await Promise.all([
    loadStageBindingSource(db, address, options.reads.release),
    readStudioTitle(db, address),
    selected === null ? Promise.resolve(null) : readStageNotesHead(db, address, selected),
    includeSpend ? spendOf(db, address, selected ?? undefined) : Promise.resolve(null),
    readStudioCommission(db, address),
  ]);
  const production = await source.productionView();
  const placement = await readStudioPlacement(db, address);
  const boundPlacement = production.state.layers?.placement;
  if ((placement === null) !== (boundPlacement === undefined)
    || (placement !== null && boundPlacement !== undefined
      && (placement.projectId !== boundPlacement.projectId || placement.seriesId !== boundPlacement.seriesId
        || studioDigest(placement.chain.map(({ projectId, kind }) => ({ projectId, kind }))) !== studioDigest(boundPlacement.chain)))) {
    throw new StudioStageCallRefused("view_changed", "the production placement changed while the stage was being read");
  }
  if (title === null) throw new StateValueIntegrityError("studio production has no title record");
  const brief = briefOf(production);
  const scope: StudioStageScope = { medium: commission?.medium ?? "picture", form: commission?.form ?? brief?.form ?? null, story: commission?.story ?? brief?.story ?? null, seriesId: placement?.seriesId ?? null };
  const relocationScope = scope.medium === "audio" ? scope : undefined;
  const projections = await Promise.all(registry.inPhaseOrder.map(async (base): Promise<StageProjection> => {
    const effective = effectiveStageDefinition(registry, base.id, scope);
    const { definition } = effective;
    const notApplicable: NotApplicable | null = definition.id === "bridges" && studioTransitionsRole(production.state) === "not_applicable"
      ? { stage: "bridges", when: { medium: "picture" }, text: "Not needed. This film has one shot, so there is nothing to join.", go: null }
      : effective.notApplicable;
    const module = studioStageModuleFor(definition.id, scope.medium);
    const [binding, decisionView] = await Promise.all([
      notApplicable !== null && definition.id === "bridges" && scope.medium === "picture"
        ? Promise.resolve(studioStageBindingOf([], [])) : stageBindingFrom(db, address, source, definition, relocationScope),
      definition.decision !== null && module.decision !== undefined
        && (selected === definition.id || definition.decision.applies === "when_open")
        ? module.decision.view(rt, address, person, options.reads) : Promise.resolve(null),
    ]);
    const decisionStage = definition.decision !== null
      && (definition.decision.applies === "always" || (module.decision !== undefined && decisionView?.ready === true));
    const initialEngine = stageEngine(definition, production, relocationScope);
    const engineBlocksCall = initialEngine !== null && ["failed", "held", "stale", "running", "waiting_provider", "waiting_agent", "cancelled"].includes(initialEngine.status);
    // A call on an empty binding cannot be recorded. Other stages need calls only when they can affect their status.
    const watchCallsHead = selected === definition.id || (notApplicable === null && !engineBlocksCall && !decisionStage
      && (binding.artifacts.length > 0 || binding.evidence.length > 0));
    const [callsHead, decisionRecord, records, artifacts] = await Promise.all([
      watchCallsHead ? readStageCallsHead(db, address, definition.id) : Promise.resolve(null),
      decisionStage && definition.decision?.applies === "always" && (selected === definition.id || notApplicable === null)
        ? recordedDecision(db, person, options.reads, production, definition) : Promise.resolve(null),
      selected === definition.id && notesHead !== null ? readStageNotes(db, address, definition.id, notesHead) : Promise.resolve([]),
      selected === definition.id && includeSpend ? boundArtifacts(db, address, binding, source.snapshots, production.state) : Promise.resolve(null),
    ]);
    const calls = callsHead === null ? [] : await readStageCalls(db, address, definition.id, callsHead);
    const decisionCurrent = definition.decision?.applies === "when_open" ? decisionView?.current ?? null : decisionRecord?.call ?? null;
    const current = decisionStage ? decisionCurrent : stageCallState(calls, binding.digest);
    const engine = initialEngine;
    const sends = records.length > 0 ? await readStageNoteSends(db, address, definition.id, calls, scope) : [];
    const notes = noteStates(records.filter(({ note }) => note.target === undefined), sends);
    const version = definition.artifacts.primary === null ? null
      : binding.artifacts.find((item) => item.artifactId === definition.artifacts.primary)?.revision ?? null;
    // Placed checks bind existing work but are not, by themselves, a stage's work to accept.
    const readinessBinding = binding.artifacts.length === 0 && binding.evidence.length > 0
      ? await stageBindingFrom(db, address, source, definition, relocationScope, false) : binding;
    let releasePending = false;
    let baseStatus = studioStageStatusOf(definition, notApplicable, engine, current, readinessBinding, version, production, person, options.reads.agentGrants, options.timeZone, [], [], scope.medium);
    if (module.status !== undefined && notApplicable === null && (definition.id === "release" || definition.id === "package" || !["failed", "held", "stale", "running", "waiting_provider", "waiting_agent", "cancelled"].includes(engine?.status ?? ""))) {
      const moduleStatus = await module.status({ db, address, definition, production, timeZone: options.timeZone, now: (rt.clock ?? Date.now)() });
      // Release's current call wins over an older voided freeze; Handoff reports its own work.
      const releaseStatus = definition.id === "release" && moduleStatus !== null;
      const own = releaseStatus || (definition.id === "package" && moduleStatus !== null);
      let pendingRelease = false;
      let blockedRelease: StudioStageStatus | null = null;
      if (releaseStatus && moduleStatus?.stamp === "stale" && current === null) {
        const subject = { kind: "production" as const };
        const currentVersion = production.review.head?.current[studioSubjectKey("package", subject)];
        const review = production.review.versions.find((item) => item.version.version === currentVersion
          && item.version.stage === "package" && item.version.subject.kind === "production");
        if (review !== undefined) {
          const live = studioDecisionBinding(production.state, "package", subject);
          pendingRelease = live.ok && HUMAN_CURRENCY_KEYS.every((key) => live.binding[key] === review.version.binding[key]);
          // A prepared review that has lost a prerequisite (a right withdrawn, the package check no longer standing) is blocked, not waiting for the person.
          // The page and the frame read the same prerequisite, so they agree; it does not read the frame, which would recurse.
          if (pendingRelease) {
            const { studioReleasePrerequisiteWhy } = await import("./delivery/release.ts");
            const why = await studioReleasePrerequisiteWhy(rt, address, options.reads);
            if (why !== null) {
              pendingRelease = false;
              blockedRelease = { stamp: "held", word: "Held", line: why, links: [], engine: null };
            }
          }
        }
      }
      const currentRelease = releaseStatus && (current !== null || pendingRelease);
      releasePending = pendingRelease;
      baseStatus = studioStageStatusOf(definition, notApplicable, own ? null : engine, current, readinessBinding, version, production, person, options.reads.agentGrants, options.timeZone, [], [], scope.medium, currentRelease ? null : blockedRelease ?? moduleStatus);
    }
    // A take round binds the copy of the Takes reel, not an artifact owned by Shot review.
    // An undecided, ready round is work for a person even when this stage has no checks of its own.
    if (definition.decision?.applies === "when_open" && decisionView?.ready && decisionView.choices === null
      && current === null && notApplicable === null && !engineBlocksCall && baseStatus.stamp === "pending") {
      baseStatus = { ...baseStatus, stamp: "waiting_human", word: "Waiting for you", line: "" };
    }
    const baseResolved = definition.id === "bridges" && selected === "bridges" && current !== null && "call" in current
      && current.call === "send_back" && current.noteIds.length > 0 && current.noteIds.every((id) =>
        notes.some((note) => note.note.id === id && (note.state === "answered" || note.state === "withdrawn")));
    const planCandidate = definition.id === "shot-plan" && scope.medium === "picture" && current === null
      ? (await readStageAgentState(db, address, "shot-plan")).candidate : null;
    const acceptance = planCandidate?.state === "accepted" ? await readStudioShotAcceptance(db, address, planCandidate.candidateId) : null;
    const shotAcceptancePending = acceptance?.state === "pending" && studioDigest(acceptance.shotRefs) === studioDigest(binding.artifacts);
    const status = baseResolved
      ? { ...baseStatus, stamp: "waiting_human" as const, word: "Waiting for you", line: "The revision is closed. Accept Transitions to continue." }
      : shotAcceptancePending && baseStatus.stamp === "waiting_human"
        ? { ...baseStatus, stamp: "pending" as const, word: "In progress", line: "The accepted shot list is waiting for its checks." }
        : studioSoundScreeningStatus(baseStatus, scope.medium, definition.id, version);
    let deliveryWork: StageProjection["deliveryWork"] = null;
    if (selected === definition.id && (definition.id === "master-spec" || definition.id === "package")) {
      // Delivery work imports the stage registry, so loading it eagerly creates a registry cycle.
      const { readStudioDeliveryWorkView } = await import("./delivery/work.ts");
      const work = await readStudioDeliveryWorkView(db, address, definition.id === "master-spec" ? "masters" : "package", { now: (rt.clock ?? Date.now)(), timeZone: options.timeZone });
      deliveryWork = { state: work.state, workId: work.workId };
    }
    if (selected === definition.id && definition.id === "archive") {
      // The page offers Make an audit export only while no export is being made, so the latest export's state is part of what the page was read from.
      const { readStudioExportState } = await import("./delivery/work.ts");
      const exported = await readStudioExportState(db, address, (rt.clock ?? Date.now)());
      deliveryWork = { state: exported.state, workId: exported.work?.workId ?? null };
    }
    return {
      definition, notApplicable, binding, artifacts, source: source.source, callsHead, watchCallsHead, calls,
      notesHead: selected === definition.id ? notesHead : null, notes, decisionStage, decisionView, current, engine, version, status, deliveryWork,
      ...(shotAcceptancePending ? { shotAcceptancePending: true as const } : {}),
      ...(releasePending ? { releasePending: true as const } : {})
    };
  }));
  // A prepared Release is Waiting for you only if the stages readiness reads are still accepted: the same projected stamps, the same line.
  if (projections.some((item) => item.releasePending === true)) {
    const { studioReleaseWaitingLine } = await import("./delivery/release.ts");
    const stamps = new Map(projections.map((item) => [item.definition.id, item.status.stamp] as const));
    const waiting = studioReleaseWaitingLine(stamps);
    if (waiting !== null) {
      const index = projections.findIndex((item) => item.releasePending === true);
      const held: StudioStageStatus = { stamp: "held", word: "Held", line: waiting, links: [], engine: null };
      const { releasePending: _pending, ...rest } = projections[index]!;
      projections[index] = { ...rest, status: held };
    }
  }
  return { registry, source, production, placement, spend, title, brief, scope, stages: new Map(projections.map((item) => [item.definition.id, item])) };
}

async function withProjection<T>(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, options: StudioStageViewOptions,
  selected: StageId | null, includeSpend: boolean, build: (projection: StudioProjection, options: StudioStageViewOptions) => Promise<T>,
  finalize?: (projection: StudioProjection, result: T) => Promise<T>): Promise<T> {
  assertPerson(address, person);
  let timeZone = options.timeZone || "UTC";
  try { new Intl.DateTimeFormat("en-GB", { timeZone }); } catch { timeZone = "UTC"; }
  const normalizedOptions = { ...options, timeZone };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const projection = await projectOnce(rt, address, person, normalizedOptions, selected, includeSpend);
      const result = await build(projection, normalizedOptions);
      const watched = projection.registry.inPhaseOrder.map((stage) => projection.stages.get(stage.id)!)
        .filter((stage) => stage.watchCallsHead);
      const [heads, notes] = await Promise.all([
        Promise.all(watched.map((stage) => readStageCallsHead(rt.db, address, stage.definition.id))),
        selected === null ? Promise.resolve(null) : readStageNotesHead(rt.db, address, selected),
      ]);
      await assertStageBindingSourceCurrent(rt.db, address, projection.source);
      if (studioDigest(heads) !== studioDigest(watched.map((stage) => stage.callsHead))
        || (selected !== null && studioDigest(notes) !== studioDigest(projection.stages.get(selected)!.notesHead))) {
        throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
      }
      return finalize === undefined ? result : await finalize(projection, result);
    } catch (error) {
      if (!(error instanceof StudioStageCallRefused) || error.code !== "view_changed" || attempt === 1) throw error;
    }
  }
  throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
}

function link(projection: StudioProjection, id: StageId): StageLink {
  const stage = projection.stages.get(id);
  if (stage === undefined) throw new StateValueIntegrityError(`unknown stage ${id}`);
  return { id, label: stage.definition.label };
}

function statusLink(projection: StudioProjection, id: StageId): StageLink & { readonly stamp: StageStamp; readonly word: string } {
  const stage = projection.stages.get(id);
  if (stage === undefined) throw new StateValueIntegrityError(`unknown stage ${id}`);
  return { id, label: stage.definition.label, stamp: stage.status.stamp, word: stage.status.word };
}

/** Formats whole cents in two places and other amounts in four, without rounding nonzero values to zero. */
export function studioMoney(micros: number): string {
  if (!Number.isSafeInteger(micros) || micros < 0) throw new StateValueIntegrityError("invalid money amount");
  if (micros > 0 && micros < 100) return "under $0.0001";
  if (micros % 10_000 === 0) {
    const cents = micros / 10_000;
    return `$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
  }
  const units = Math.floor(micros / 100) + (micros % 100 >= 50 ? 1 : 0);
  return `$${Math.floor(units / 10_000)}.${String(units % 10_000).padStart(4, "0")}`;
}

/** Formats a micro-dollar amount exactly, retaining at least two decimal places. */
export function studioExactMoney(micros: number): string {
  if (!Number.isSafeInteger(micros) || micros < 0) throw new StateValueIntegrityError("invalid money amount");
  const dollars = Math.floor(micros / 1_000_000);
  const fraction = String(micros % 1_000_000).padStart(6, "0").replace(/0+$/, "").padEnd(2, "0");
  return `$${dollars}.${fraction}`;
}

async function spendOf(db: StateDatabase, address: StudioAddress, stageId?: StageId): Promise<StudioSpendView> {
  const budgets = new BudgetRepository(db, address.accountId);
  const budget = stageId === undefined ? await budgets.getProductionBudget(address.productionId)
    : await budgets.getStationBudget(address.productionId, stageId);
  if (budget !== null && ![budget.limitMicros, budget.spentMicros, budget.reservedMicros]
    .every((value) => Number.isSafeInteger(value) && value >= 0)) {
    throw new StateValueIntegrityError("the budget is invalid");
  }
  // A stage's spend is its ledger rows or its station record, whichever is larger. The production total is its budget record.
  const figures = stageId === undefined ? { spentMicros: budget?.spentMicros ?? 0, reservedMicros: budget?.reservedMicros ?? 0 }
    : studioStageFigures((await readStudioLedger(db, address)).rows, stageId, budget);
  const { spentMicros, reservedMicros } = figures;
  const budgetMicros = budget !== null && budget.limitMicros > 0 ? budget.limitMicros : null;
  const leftMicros = budgetMicros === null ? null : Math.max(0, budgetMicros - spentMicros - reservedMicros);
  const reserved = reservedMicros > 0 ? ` · ${studioMoney(reservedMicros)} reserved for work in progress` : "";
  const line = stageId === undefined
    ? budgetMicros === null ? `No spending limit set. Nothing can be spent until you set one.${reserved}`
      : `${studioMoney(spentMicros)} spent of ${studioMoney(budgetMicros)}${reserved}`
    : `${budgetMicros !== null ? `${studioMoney(spentMicros)} spent of ${studioMoney(budgetMicros)} on this stage`
      : spentMicros === 0 && reservedMicros === 0 ? "Nothing spent on this stage." : `${studioMoney(spentMicros)} spent on this stage`}${reserved}`;
  return { spentMicros, reservedMicros, budgetMicros, leftMicros, line };
}

/**
 * A stage's spend and reservation: its ledger rows or its station budget record, whichever is larger, so earlier work
 * recorded before the ledger still counts. spend.ts reads a stage through this function too, so the two never disagree.
 */
export function studioStageFigures(rows: readonly LedgerRow[], stageId: StageId, budget: Budget | null): { readonly spentMicros: number; readonly reservedMicros: number; readonly limitMicros: number | null } {
  let listedSpent = 0;
  let listedReserved = 0;
  for (const row of rows) {
    if (row.stationId !== stageId) continue;
    listedSpent += row.spentMicros;
    listedReserved += row.reservedMicros;
  }
  if (!Number.isSafeInteger(listedSpent) || !Number.isSafeInteger(listedReserved)) throw new StateConflict("spend amount overflow");
  return {
    spentMicros: Math.max(listedSpent, budget?.spentMicros ?? 0),
    reservedMicros: Math.max(listedReserved, budget?.reservedMicros ?? 0),
    limitMicros: budget?.limitMicros ?? null,
  };
}

export function readStudioProductionSpend(db: StateDatabase, address: StudioAddress): Promise<StudioSpendView> {
  return spendOf(db, address);
}

function frameOf(projection: StudioProjection, address: StudioAddress, spend: StudioSpendView): Omit<StudioProductionFrameView, "paused" | "followOn"> {
  const ordered = projection.registry.inPhaseOrder.map((stage) => projection.stages.get(stage.id)!);
  const waiting = ordered.find((stage) => stage.status.stamp === "waiting_human")
    ?? ordered.find((stage) => stage.status.stamp !== "passed" && stage.status.word !== "Not needed");
  return {
    viewer: { kind: "owner" }, productionId: address.productionId, title: projection.title, scope: scopeOf(projection.brief, projection.registry, projection.placement),
    waiting: waiting?.definition.id ?? "archive", spend,
    phases: projection.registry.frame.phases.map((phase, index) => ({
      id: phase.id, name: phase.name, number: String(index + 1).padStart(2, "0"),
      stages: phase.stages.map((id) => ({ ...statusLink(projection, id), purpose: projection.stages.get(id)!.definition.purpose })),
    })),
  };
}

/** The imported-production readers when the production is an import, else null. Loaded on demand: a studio production never needs them. */
async function importedReaders(db: StateDatabase, address: StudioAddress): Promise<typeof ImportedReaders | null> {
  const production = await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  return production !== null && isImportedState(production.state) ? import("./imported.ts") : null;
}

export async function readStudioProductionFrame(rt: StudioRuntime, address: StudioAddress, person: StudioPerson,
  options: StudioStageViewOptions): Promise<StudioProductionFrameView> {
  const imported = await importedReaders(rt.db, address);
  if (imported !== null) return imported.readImportedProductionFrame(rt.db, address, person, options);
  const frame = await withProjection(rt, address, person, options, null, true, async (projection) => {
    if (projection.spend === null) throw new StateValueIntegrityError("production spending was not read");
    const result = frameOf(projection, address, projection.spend);
    if (projection.scope.medium !== "picture" || options.includeCandidate === false) return result;
    // The shot read model reaches the greenlight/check modules that depend on the stage registry.
    const { studioShotsPath, studioShotsWaiting } = await import("./shot-phases.ts");
    return { ...result, shots: { href: studioShotsPath(address.productionId), waiting: studioShotsWaiting(shotReadContext(projection, person)) } };
  });
  return { ...frame, ...await studioWorkSummary(rt.db, address) };
}

function shotReadContext(projection: StudioProjection, owner: StudioPerson) {
  const plan = requireStage(projection, "shot-plan");
  return {
    production: projection.production,
    owner,
    accepted: plan.current !== null && "call" in plan.current && plan.current.call === "accept" && plan.status.stamp === "passed",
    stageStatus: (id: StageId) => requireStage(projection, id).status,
  };
}

/** The list and opened shot share the same owner and binding fences. Neither read creates an approval. */
export async function readStudioOwnerShots(rt: StudioRuntime, address: StudioAddress, person: StudioPerson,
  options: StudioStageViewOptions, request: { readonly filter: StudioShotFilter } | { readonly shotId: string }): Promise<StudioShotsView | StudioShotView> {
  assertPerson(address, person);
  if (await importedReaders(rt.db, address) !== null) throw new StudioViewRefused("not_found", "shots not found");
  return withProjection(rt, address, person, options, null, false, async (projection) => {
    if (projection.scope.medium !== "picture") throw new StudioViewRefused("not_found", "shots not found");
    const { projectStudioShotRows, studioShotsList, studioOpenedShot } = await import("./shot-phases.ts");
    const context = shotReadContext(projection, person);
    const data = await projectStudioShotRows(rt, address, context, "shotId" in request ? request.shotId : undefined);
    if ("filter" in request) return studioShotsList(address, projection.title, context.accepted, data.rows, request.filter);
    if (data.rows.length === 0) throw new StudioViewRefused("not_found", "shot not found");
    const { paused } = await studioWorkSummary(rt.db, address);
    const availability = paused || rt.interpreter === null ? null : await studioInterpretationAvailability(rt.db, address, "shot-plan");
    const hold = paused ? "Resume the production to request a change." : availability === null ? STUDIO_COPY.changeUnavailable
      : availability.status === "available" ? null : `${availability.hold.why} ${availability.hold.clears}`;
    const opened = await studioOpenedShot(rt, address, projection.title, projection.production, data, hold);
    if (opened === null) throw new StudioViewRefused("not_found", "shot not found");
    return opened;
  });
}

/**
 * Read the hold and its follow-on count in one snapshot, so a paused frame never reports running follow-on work.
 * Invalid hold metadata still reads as paused; an invalid count is not silently reported as zero.
 */
async function studioWorkSummary(db: StateDatabase, address: StudioAddress): Promise<{ readonly paused: boolean; readonly followOn: number }> {
  return db.transaction(async (tx) => {
    let fence: StudioWorkFence;
    try {
      fence = await readStudioWorkFence(tx, address);
    } catch (error) {
      if (error instanceof StateConflict) return { paused: true, followOn: 0 };
      throw error;
    }
    if (fence.state !== "active") return { paused: true, followOn: 0 };
    if (fence.epoch === null) return { paused: false, followOn: 0 };
    return { paused: false, followOn: (await studioContinuationCounts(tx, address)).held };
  });
}

export async function readStudioHomeView(rt: StudioRuntime, accountId: string, person: StudioPerson,
  options: StudioStageViewOptions): Promise<StudioHomeView> {
  if (person.kind !== "person" || person.accountId !== accountId) throw new StudioViewRefused("not_found", "studio production not found");
  const { index, archived } = await rt.db.transaction(async (tx) => ({
    index: await readStudioListedProductions(tx, accountId),
    archived: (await readStudioArchived(tx, accountId)).size,
  }));
  const items = await Promise.all(index.map(async ({ productionId }) => {
    const imported = await importedReaders(rt.db, { accountId, productionId });
    if (imported !== null) return imported.readImportedHomeItem(rt.db, { accountId, productionId }, person, options);
    const address = { accountId, productionId };
    return withProjection(rt, address, person, options, null, true, async (projection) => {
      if (projection.spend === null) throw new StateValueIntegrityError("production spending was not read");
      const spend = projection.spend;
      const frame = frameOf(projection, address, spend);
      const { followOn } = await studioWorkSummary(rt.db, address);
      return {
        productionId, title: frame.title, form: projection.brief?.form ?? null,
        formWord: projection.brief === null ? "" : projection.registry.frame.formWords[projection.brief.form], scope: frame.scope,
        waiting: statusLink(projection, frame.waiting), spend, followOn
      };
    });
  }));
  return { items, canCreate: true, archived };
}

function playerDigest(made: StudioStageMade | null, pins: StudioStagePinsFence | null): string | null {
  if (made?.kind !== "player") return null;
  const player = made.player;
  return studioDigest({
    stageId: player.stageId, current: player.current, state: player.state, records: [...player.records].sort(),
    timelines: player.timelines.map((timeline) => ({ version: timeline.version, record: timeline.otio.artifactId, timeline: timeline.otio.digest })),
    ...(pins === null ? {} : { pins })
  });
}
type PlayerCallReadiness = NonNullable<StudioStageMade["callReadiness"]>;

async function effectivePlayerCallReadiness(
  made: StudioStageMade,
  hook: ((made: StudioStageMade) => Promise<PlayerCallReadiness>) | undefined,
): Promise<PlayerCallReadiness> {
  if (made.kind === "player" && made.player.state !== "ready") return { ready: false, line: STUDIO_PLAYER_CALL_NOT_READY };
  return hook === undefined ? { ready: true } : hook(made);
}

function playerReviewMediaFence(made: StudioStageMade | null): StudioStageReviewMediaFence | undefined {
  if (made?.kind !== "player") return undefined;
  const player = made.player;
  if (!player.timelines.some((timeline) => timeline.version === player.current)) return undefined;
  return {
    stageId: player.stageId, current: player.current,
    copies: player.timelines.map((timeline) => ({
      version: timeline.version, recordId: timeline.otio.artifactId,
      viewingDigests: [...new Set([timeline.otio.digest, ...Object.values(timeline.media).map((ref) => ref.digest)])].sort(),
    })),
  };
}

/** What the stage's call starts and the most it can cost, when the stage has a call to make. Null when it has none. */
async function startsOf(rt: StudioRuntime, address: StudioAddress, stage: StageProjection, includeCandidate: boolean): Promise<StudioStageStartsDetail | null> {
  if (stage.notApplicable !== null) return null;
  const id = stage.definition.id;
  if (includeCandidate && id === "shot-plan") {
    const candidate = (await readStageAgentState(rt.db, address, id)).candidate;
    if (candidate?.state === "current" && candidate.kind === "made") {
      const work = await readAgentWork(rt.db, address, candidate.workId);
      if (work?.context?.items.some((item) => item.kind === "elements" && item.id === "shot-design")) return (await studioShotCandidateQuote(rt, address, candidate)).starts;
    }
  }
  const heldMake = includeCandidate ? await studioEditorialHeldMake(rt, address, id) : null;
  if (heldMake !== null) {
    const price = await studioEditorialHeldMakeStartsDetailed(rt, address, heldMake);
    if (price !== null) return price;
  }
  if (includeCandidate && (id === "continuity" || id === "picture" || id === "mix" || id === "titles-captions")) {
    const waiting = await studioEditorialPriceAwaiting(rt, address, id);
    if (waiting !== null) return studioEditorialCandidateStartsDetailed(rt, address, waiting.stageId);
  }
  if (includeCandidate && ["bridges", "cut", "sound-edit", "picture", "mix", "titles-captions"].includes(id)) {
    const candidate = (await readStageAgentState(rt.db, address, id)).candidate;
    if (candidate?.state === "current") {
      if (id !== "bridges") return studioEditorialCandidateStartsDetailed(rt, address, id);
      const [records, sends] = await Promise.all([readStageNotes(rt.db, address, id), readStageNoteSends(rt.db, address, id)]);
      const hasOpenNote = noteStates(candidateNotes(records, candidate), sends).some((note) => note.state === "open");
      return studioEditorialCandidateStartsDetailed(rt, address, id, hasOpenNote);
    }
  }
  if (includeCandidate && (id === "sound-edit" || id === "bridges") && stage.status.stamp === "passed" && stage.current !== null && "call" in stage.current && stage.current.call === "accept") {
    return studioEditorialCandidateStartsDetailed(rt, address, id);
  }
  if (stage.status.stamp !== "waiting_human") return null;
  // A candidate accepts a document, not the stage's separately priced media-starting call.
  if (stage.definition.decision === null && (await readStageAgentState(rt.db, address, id)).candidate?.state === "current") return null;
  return studioCallStartsDetailed(rt, address, id);
}

/** A rebuilt production whose old release was voided keeps that Out of date label, and still offers the new decision (and its notes) once the handoff is ready: preparing it opens the round. */
function releaseOffersDecision(stage: StageProjection): boolean {
  return stage.definition.id === "release" && stage.status.word === "Out of date" && stage.current === null && stage.decisionStage && stage.decisionView?.ready === true;
}

const startsMedia = studioStartsMedia;

async function currentCallView(rt: StudioRuntime, address: StudioAddress, projection: StudioProjection, stage: StageProjection, made: StudioStageMade | null = null, pins: StudioStagePinsFence | null = null, detail: StudioStageStartsDetail | null = null, repair?: StudioJoinRepair): Promise<StudioStageCallView> {
  if (stage.binding === null || stage.source === null) throw new StateValueIntegrityError("the selected stage has no binding");
  const reviewMedia = playerReviewMediaFence(made);
  // Only a measured animatic has render checks to bind. An uploaded clip has a player and a media_ready act too.
  const measured = stage.definition.id === "animatic" ? projection.production.state.artifacts.get("animatic") : undefined;
  const acceptNotReadyLine = measured?.animatic !== undefined && !stage.decisionStage && stage.status.stamp === "waiting_human"
    && stage.engine?.status === "pending" && stage.engine.reason === "not_started"
    && made?.kind === "player" && made.player.state === "ready" && made.player.current === measured.revision
    && !stage.notes.some((note) => note.state === "open" || note.state === "sent")
    ? await pendingPlayerCheckLine(rt.db, address, stage.definition.id, made.player) : undefined;
  const startsDigest = detail === null ? null : studioStartsDigest(detail);
  const audioSources = projection.scope.medium === "audio" ? await studioStageAudioSourcesDigest(rt, address, stage.binding, stage.definition.artifacts.primary) : null;
  const callDigest = stageViewDigest({
    binding: stage.binding, status: stage.status, notes: stage.notes, current: stage.current,
    decisionViewDigest: stage.decisionView?.viewDigest ?? null, player: playerDigest(made, pins), starts: startsDigest, audioSources
  });
  return {
    stageId: stage.definition.id, decisionStage: stage.decisionStage,
    waiting: stage.status.stamp === "waiting_human" || releaseOffersDecision(stage), version: stage.version, binding: stage.binding,
    ...((stage.definition.id === "sound-edit" || stage.definition.id === "bridges") && stage.status.stamp === "passed" && !stage.decisionStage && stage.current !== null && "call" in stage.current && stage.current.call === "accept" ? { reopenable: true } : {}),
    viewDigest: stage.deliveryWork === null ? callDigest : studioDigest({ callDigest, deliveryWork: stage.deliveryWork }),
    ...(startsDigest === null ? {} : { startsDigest }),
    ...(detail === null ? {} : { startsCeilings: detail.ceilings, startsPaidWork: detail.startsPaidWork, startsMediaWork: { accept: startsMedia(detail, "accept"), sendBack: startsMedia(detail, "sendBack") } }),
    decisionViewDigest: stage.decisionView?.viewDigest ?? null,
    fence: stageCallFence(stage.binding, stage.callsHead, stage.notesHead, stage.source), ...(pins === null ? {} : { pins }),
    ...(reviewMedia === undefined ? {} : { reviewMedia }),
    ...(repair === undefined ? {} : { joinRepair: { joinId: repair.joinId, words: repair.words } }),
    ...(acceptNotReadyLine === undefined ? {} : { acceptNotReadyLine }),
    ...(made?.callReadiness?.ready === false ? { notReadyLine: made.callReadiness.line } : {}),
    ...(made?.callReadiness?.ready === true && made.callReadiness.requiresPlayer !== undefined ? { playerRequired: made.callReadiness.requiresPlayer } : {}),
  };
}


function requireStage(projection: StudioProjection, id: StageId): StageProjection {
  const selected = projection.stages.get(id);
  if (selected === undefined) throw new StudioViewRefused("not_found", "stage not found");
  return selected;
}

export async function readStudioStageCallView(rt: StudioRuntime, address: StudioAddress, person: StudioPerson,
  stageId: StageId, options: StudioStageViewOptions): Promise<StudioStageCallView> {
  if (loadStudioStageRegistry().byId[stageId] === undefined) throw new StudioViewRefused("not_found", "stage not found");
  const imported = await importedReaders(rt.db, address);
  if (imported !== null) return imported.readImportedStageCallView(rt.db, address, person, stageId, options);
  const needsReadiness = studioStageModuleFor(stageId, await productionMedium(rt.db, address)).callReadiness !== undefined;
  const hasMedia = "media" in rt && Boolean(rt.media);
  return withProjection(rt, address, person, options, stageId, needsReadiness || hasMedia, async (projection, normalizedOptions) => {
    const selected = requireStage(projection, stageId);
    const starts = await startsOf(rt, address, selected, normalizedOptions.includeCandidate !== false);
    if (needsReadiness && selected.status.stamp === "waiting_human") {
      const page = await viewOnce(rt, address, person, stageId, normalizedOptions, projection);
      const pins = page.made.kind === "player" && page.made.player.stageId !== stageId
        ? await readStagePinsFence(rt.db, address, page.made.player.stageId) : null;
      const view = await currentCallView(rt, address, projection, selected, page.made, pins, starts, stageId === "bridges" ? studioJoinRepairs(projection.production.state)[0] : undefined);
      if (view.viewDigest !== page.viewDigest) throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
      return view;
    }
    if (!hasMedia) return currentCallView(rt, address, projection, selected, null, null, starts, stageId === "bridges" ? studioJoinRepairs(projection.production.state)[0] : undefined);
    const { made, module, context } = stageMadeOf(rt, address, person, normalizedOptions, selected, projection);
    let result = await made;
    if (result.kind === "player" || (selected.notApplicable === null && module.callReadiness !== undefined)) {
      const readiness = await effectivePlayerCallReadiness(result, module.callReadiness === undefined
        ? undefined : async (shown) => module.callReadiness!(await context, shown));
      result = { ...result, callReadiness: readiness };
    }
    const pins = result.kind === "player" && result.player.stageId !== stageId
      ? await readStagePinsFence(rt.db, address, result.player.stageId) : null;
    return currentCallView(rt, address, projection, selected, result, pins, starts, stageId === "bridges" ? studioJoinRepairs(projection.production.state)[0] : undefined);
  });
}

export async function principalName(db: StateDatabase, person: StudioPerson, principal: Principal,
  grants: StudioReads["agentGrants"]): Promise<string> {
  if (principal.kind === "person") {
    if (principal.accountId === person.accountId) return "you";
    const account = await db.get<{ readonly format: string; readonly email: string }>(`studioAccounts/${principal.accountId}`);
    return account?.format === "studio-account-v1" && typeof account.email === "string" ? account.email : "a person";
  }
  if (principal.kind === "agent") return grants.find((grant) => grant.clientId === principal.clientId)?.clientName ?? principal.clientId;
  return principal.component;
}

async function boundArtifacts(db: StateDatabase, address: StudioAddress, binding: StudioStageBinding,
  snapshots: readonly StudioArtifactSnapshot[], state: StudioBindingState): Promise<StageArtifactRead[]> {
  return Promise.all(binding.artifacts.map(async (ref) => {
    const snapshot = snapshots.find((item) => item.artifactId === ref.artifactId && item.revision === ref.revision && item.digest === ref.digest);
    if (snapshot === undefined) throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
    const sources = state.layers?.sources.get(ref.artifactId);
    if (sources !== undefined && sources.length > 0) {
      const reads = await Promise.all(sources.map(async (source) => {
        const found = source.layer.kind === "production"
          ? await readStudioArtifact(db, { ...address, artifactId: source.artifactId, revision: source.revision })
          : await readStudioLayerArtifact(db, address.accountId, source.layer, source.artifactId, source.revision);
        if (found === null || found.revision.digest !== source.digest || (source.layer.kind === "production" && found.pointer.revision !== source.revision)) {
          throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
        }
        return found;
      }));
      const actual = reads[reads.length - 1]!;
      return { ...actual, content: snapshot.content, effectiveDigest: snapshot.digest, sourceLayer: sources[sources.length - 1]!.layer };
    }
    const [pointerResult, recordResult] = await Promise.allSettled([
      db.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, ref.artifactId)),
      db.get<StudioRevision>(studioArtifactRevisionPath(address.accountId, address.productionId, ref.artifactId, ref.revision)),
    ]);
    if (pointerResult.status === "rejected") throw pointerResult.reason;
    const pointer = pointerResult.value;
    if (pointer === null) throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
    if (!validateStudioPointer(pointer).valid) throw new StateValueIntegrityError("invalid artifact pointer");
    if (ref.revision > pointer.revision) throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
    if (recordResult.status === "rejected") throw recordResult.reason;
    const revision = recordResult.value;
    if (revision === null) throw new StateValueIntegrityError("artifact revision record missing");
    if (!validateStudioRevision(revision).valid || revision.artifactId !== ref.artifactId || revision.revision !== ref.revision
      || (ref.revision === pointer.revision && revision.digest !== pointer.digest)) {
      throw new StateValueIntegrityError("artifact revision record does not match its pointer");
    }
    if (revision.digest !== ref.digest || pointer.revision !== ref.revision || revision.type !== snapshot.type) {
      const item = await readStudioArtifact(db, { ...address, artifactId: ref.artifactId, revision: ref.revision });
      if (item === null || item.revision.digest !== ref.digest || item.pointer.revision !== ref.revision) {
        throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
      }
      return item;
    }
    return { pointer, revision, content: snapshot.content };
  }));
}

async function madeByOf(db: StateDatabase, address: StudioAddress, person: StudioPerson, stage: StudioStageDefinition,
  artifacts: readonly StudioArtifactRead[], reads: StudioReads): Promise<StudioMadeBy | null> {
  const latest = [...artifacts].sort((a, b) => b.revision.createdAt.localeCompare(a.revision.createdAt))[0]?.revision;
  if (latest === undefined) return null;
  if (latest.generator !== undefined) {
    const technique = await studioPersistedTechnique(db, address, latest);
    return { maker: { kind: "generation", provider: latest.generator.provider, model: latest.generator.model, technique, ...generationNames(latest.generator.provider, latest.generator.model), link: true }, at: latest.createdAt };
  }
  if (latest.author.kind === "person") {
    return { maker: { kind: "person", name: await principalName(db, person, latest.author, reads.agentGrants) }, at: latest.createdAt };
  }
  if (latest.author.kind === "agent") {
    const role = stage.maker.kind === "agent" ? stage.maker.role : stage.readers[0];
    const name = await principalName(db, person, latest.author, reads.agentGrants);
    return {
      maker: {
        kind: "agent", role: role ?? "agent", label: role === undefined ? name : STUDIO_AGENT_ROLES[role].label,
        executor: "connected", model: null, client: name
      }, at: latest.createdAt
    };
  }
  return { maker: { kind: "system", label: latest.author.component }, at: latest.createdAt };
}

function stageMadeOf(rt: StudioRuntime, address: StudioAddress, person: StudioPerson,
  options: StudioStageViewOptions, selected: StageProjection, projection: StudioProjection) {
  if (selected.artifacts === null) throw new StateValueIntegrityError("stage artifacts were not read");
  const artifacts = selected.artifacts;
  const primary = artifacts.find((item) => item.revision.artifactId === selected.definition.artifacts.primary) ?? null;
  const module = studioStageModuleFor(selected.definition.id, projection.scope.medium);
  const context = madeByOf(rt.db, address, person, selected.definition, artifacts, options.reads).then((maker) => ({
    rt, address, person, reads: options.reads, hasPasskey: options.hasPasskey, timeZone: options.timeZone || "UTC",
    definition: selected.definition, artifacts, primary, madeBy: maker,
    binding: projection.production.state, placement: projection.placement,
    effective: primary === null || primary.content === null ? null
      : { content: primary.content, digest: primary.effectiveDigest ?? primary.revision.digest, revision: selected.version ?? primary.revision.revision },
  }));
  const made: Promise<StudioStageMade> = selected.notApplicable !== null
    ? Promise.resolve({ kind: "not_applicable", text: selected.notApplicable.text })
    : context.then((ctx) => module.made(ctx));
  return { artifacts, primary, module, context, made };
}

async function noteViews(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, reads: StudioReads,
  stage: StageProjection, formatter: Intl.DateTimeFormat, made: Promise<StudioStageMade>, medium: StudioStageScope["medium"],
  allowTimelineSource?: StudioStageViewOptions["allowTimelineSource"]): Promise<StudioStageNote[]> {
  const notes = stage.notes, version = stage.version;
  const artifacts = stage.binding?.artifacts ?? [];
  const revisions = new Map(artifacts.map((ref) => [ref.artifactId, ref.revision]));
  const documents = new Map<string, StudioArtifactRead | null>();
  const key = (artifactId: string, revision: number): string => JSON.stringify([artifactId, revision]);
  for (const artifact of stage.artifacts ?? []) documents.set(key(artifact.revision.artifactId, artifact.revision.revision), artifact);
  const missingDocuments = new Map<string, { readonly artifactId: string; readonly revision: number }>();
  for (const { note } of notes) if (note.anchor?.kind === "line") {
    const id = key(note.anchor.artifactId, note.anchor.revision);
    if (!documents.has(id)) missingDocuments.set(id, note.anchor);
  }
  await Promise.all([...missingDocuments].map(async ([id, anchor]) => {
    documents.set(id, await readStudioArtifact(rt.db, { ...address, artifactId: anchor.artifactId, revision: anchor.revision }));
  }));
  const lineText = (artifactId: string, revision: number, path: string): string | null => {
    const content = documents.get(key(artifactId, revision))?.content;
    return content === undefined || content === null ? null : textAt(content, path);
  };
  const currentRevision = (artifactId: string): number | null => revisions.get(artifactId) ?? null;
  const images: { readonly ref: ArtifactRef; readonly objectId: string }[] = [];
  if (notes.some(({ note }) => note.anchor?.kind === "region" || note.anchor?.kind === "object")) {
    const shown = await made;
    const addBoard = (board: StudioBoard): void => {
      for (const card of board.cards) if (!card.textOnly && card.sketch !== null) images.push({ ref: card.sketch, objectId: card.shotId });
    };
    if (shown.kind === "board") addBoard(shown.board);
    if (shown.kind === "document" || shown.kind === "table" || shown.kind === "checks" || shown.kind === "player") {
      for (const block of shown.blocks) {
        if (block.type === "sketch") images.push({ ref: block.media, objectId: block.shotId });
        if (block.type === "stills") for (const card of block.cards) if (card.still !== null) images.push({ ref: card.still, objectId: card.shotId });
        if (block.type === "board") addBoard(block.board);
      }
    }
  }
  const currentImages = images.filter((image) => artifacts.some((ref) =>
    ref.artifactId === image.ref.artifactId && ref.revision === image.ref.revision && ref.digest === image.ref.digest));
  const allImageRefs = currentImages.map((image) => image.ref);
  const imageRefsByObject = new Map<string, ArtifactRef[]>();
  for (const image of currentImages) {
    const refs = imageRefsByObject.get(image.objectId) ?? [];
    refs.push(image.ref);
    imageRefsByObject.set(image.objectId, refs);
  }
  const hook = studioStageModuleFor(stage.definition.id, medium).reviewSource;
  const versions = new Set<number>();
  if (notes.some(({ note }) => note.anchor?.kind === "timeline" && note.anchor.item !== null)) {
    if (version !== null) versions.add(version);
    for (const { note } of notes) if (note.anchor?.kind === "timeline" && note.anchor.item !== null && note.madeOn.version !== null) versions.add(note.madeOn.version);
  }
  const sources = new Map(await Promise.all([...versions].map(async (number) => {
    const permitted = allowTimelineSource === undefined || await allowTimelineSource(stage.definition.id, number);
    const source = permitted ? await hook?.(rt, address, number, stage.definition.id) ?? null : null;
    return [number, source !== null && source.productionId === address.productionId && source.stageId === stage.definition.id && source.version === number ? source : null] as const;
  })));
  return Promise.all(notes.map(async ({ note, answer, state }) => {
    const [author, answerAuthor] = await Promise.all([
      principalName(rt.db, person, note.author, reads.agentGrants),
      answer === null ? Promise.resolve(null) : principalName(rt.db, person, answer.author, reads.agentGrants),
    ]);
    const objectId = note.anchor?.kind === "object" ? note.anchor.objectId : null;
    const currentArtifacts = objectId === null ? allImageRefs : imageRefsByObject.get(objectId) ?? [];
    const pointsAt = note.anchor === null ? null : studioAnchorPointsAt(note.anchor,
      note.madeOn.version === null ? null : sources.get(note.madeOn.version) ?? null,
      version === null ? null : sources.get(version) ?? null, { lineText, currentRevision, currentArtifacts });
    const pointsAtLine = pointsAt === null || version === null || version === note.madeOn.version ? null
      : pointsAt === "same" ? `Version ${version} still shows what this points at.` : `What this points at changed in version ${version}.`;
    const unansweredIn = state === "sent" && version !== null && note.madeOn.version !== null && version > note.madeOn.version ? version : null;
    return {
      id: note.id, author, createdAt: note.createdAt, when: dayMonth(note.createdAt, formatter), body: note.body, madeOn: note.madeOn.version,
      anchor: note.anchor, anchorWords: studioAnchorWords(note.anchor, {
        lineText: (id, revision, path) =>
          currentRevision(id) === revision ? lineText(id, revision, path) : null
      }), pointsAt, pointsAtLine,
      unansweredIn, unansweredLine: unansweredIn === null ? null : `Not answered in version ${unansweredIn}`,
      mayAnswer: state === "open" || state === "sent", state,
      answer: answer === null || answerAuthor === null ? null : {
        author: answerAuthor, body: answer.body, createdAt: answer.createdAt, when: dayMonth(answer.createdAt, formatter), version: answer.version
      },
      mayWithdraw: note.author.accountId === person.accountId && (state === "open" || state === "sent"),
    };
  }));
}

async function changeOf(rt: StudioRuntime, address: StudioAddress, stage: StageProjection, placement: StudioPlacementView | null): Promise<StudioStageChange | null> {
  const scope = stage.definition.change;
  if (scope === null || (stage.definition.id === "series-memory" && placement === null)) return null;
  const primary = stage.definition.artifacts.primary;
  let targets: StudioStageChange["targets"];
  if (primary !== null) {
    const revision = stage.binding?.artifacts.find((item) => item.artifactId === primary);
    if (revision === undefined) return null;
    targets = [{ artifactId: primary, baseRevision: revision.revision, label: stage.definition.label }];
  } else if (stage.definition.id === "shot-plan") {
    const artifacts = (stage.artifacts ?? []).filter((item) => item.revision.type === scope.artifactType);
    const shots = artifacts.map((item) => {
      const shot = validateShotContract(item.content);
      if (!shot.valid) throw new StateValueIntegrityError("a shot contract does not match its document schema");
      return { item, shot: shot.value };
    }).sort((a, b) => a.shot.ordinal - b.shot.ordinal || a.shot.id.localeCompare(b.shot.id));
    targets = shots.map(({ item, shot }) => ({
      artifactId: item.revision.artifactId, baseRevision: item.revision.revision,
      label: `${shot.id}: ${shot.subjectAction ?? shot.narrativePurpose}`,
    }));
  } else if (stage.definition.id === "master-spec") {
    const specs = (stage.artifacts ?? []).filter((item) => item.revision.type === scope.artifactType).map((item) => {
      const spec = validateMasterSpec(item.content);
      if (!spec.valid) throw new StateValueIntegrityError("the master specification does not match its document schema");
      return { item, spec: spec.value };
    }).sort((a, b) => a.spec.deliverableId.localeCompare(b.spec.deliverableId));
    const headings = specs.map(({ spec }) => spec.kind === "picture" ? `${spec.raster.width} by ${spec.raster.height} picture and sound` : "The soundtrack alone");
    targets = specs.map(({ item, spec }, index) => ({
      artifactId: item.revision.artifactId, baseRevision: item.revision.revision,
      label: headings.filter((heading) => heading === headings[index]).length > 1 ? `${headings[index]} (${spec.deliverableId})` : headings[index]!,
    }));
  } else {
    return null;
  }
  const target = targets[0];
  if (target === undefined) return null;
  if (rt.interpreter === null) return { target, targets, available: false, hold: STUDIO_COPY.changeUnavailable, holdLinks: [], link: null };
  const availability = await studioInterpretationAvailability(rt.db, address, stage.definition.id);
  if (availability.status === "available") return { target, targets, available: true, hold: null, holdLinks: [], link: null };
  const { hold } = availability;
  return {
    target, targets, available: false, hold: hold.reason === "credential_unavailable" ? STUDIO_NO_KEY_TEXT : `${hold.why} ${hold.clears}`,
    holdLinks: hold.link === null ? [] : [{ text: hold.link === "keys" ? "Save an OpenAI or Gemini key" : "Limits", path: `/account/${hold.link}` }],
    link: hold.link === null ? null : { href: `/account/${hold.link}`, label: hold.link === "keys" ? "Keys" : "Limits" }
  };
}

async function callOf(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, projection: StudioProjection, stage: StageProjection,
  options: StudioStageViewOptions, formatter: Intl.DateTimeFormat, starts: StudioStageStarts | null): Promise<StudioStageCall> {
  const definition = stage.definition;
  const nextId = nextStageId(projection, definition.id);
  const next = nextId === undefined ? null : link(projection, nextId);
  if (stage.notApplicable !== null) {
    return {
      kind: "not_applicable", text: stage.notApplicable.text, links: [],
      go: stage.notApplicable.go === null ? null : link(projection, stage.notApplicable.go), next
    };
  }
  if (stage.shotAcceptancePending === true) {
    const line = stage.status.line || "The accepted shot list is waiting for its checks.";
    return { kind: "running", line, question: null, target: null, links: [] };
  }
  const transitionsReleased = definition.id === "bridges" && await readCurrentStudioSharedFreeze(rt.db, address) !== null;
  // A shot that needs a choice is owed it whatever else the stage is doing: a failed or held engine gate, or a still whose tries are used before any take exists, never hides the choices.
  const choicesOwed = stage.decisionStage && stage.decisionView?.ready === true && stage.decisionView.choices != null;
  if (stage.status.stamp === "waiting_human" || choicesOwed || releaseOffersDecision(stage)) {
    const notesOpen = stage.notes.some((note) => note.state === "open" || note.state === "sent");
    const missingHandler = stage.decisionStage && studioStageModuleFor(definition.id, projection.scope.medium).decision === undefined;
    const needsPasskey = !notesOpen && !missingHandler && stage.decisionStage && !options.hasPasskey;
    const why = notesOpen ? "Each open note needs an answer, or withdraw it, before you accept."
      : missingHandler ? "This call is not built yet."
        : needsPasskey ? "Add a passkey"
          : stage.decisionStage && stage.decisionView?.ready === false ? stage.decisionView.why : null;
    return {
      kind: "decide", question: definition.question, starts, ...(starts === null ? {} : { startsDigest: studioDigest(starts) }), links: [], invite: stage.decisionView?.invite ?? null,
      ...(stage.decisionView?.heading === undefined ? {} : { heading: stage.decisionView.heading }),
      ...(stage.decisionView?.note === undefined ? {} : { note: stage.decisionView.note }),
      ...(stage.decisionView?.choices === undefined ? {} : { choices: stage.decisionView.choices }),
      accept: {
        label: definition.accept, enabled: why === null, why,
        whyLinks: needsPasskey ? [{ text: "Add a passkey", path: `/account/passkey?next=${encodeURIComponent(`/studio/${projection.production.production.id}/${definition.id}`)}` }] : [],
        passkey: stage.decisionStage, hasPasskey: options.hasPasskey
      },
      sendBack: { enabled: !transitionsReleased && !missingHandler && (!stage.decisionStage || options.hasPasskey) && (stage.decisionView?.ready ?? true), passkey: stage.decisionStage }
    };
  }
  if (stage.current !== null && (stage.status.word === "Accepted" || stage.status.word === "Sent back")) {
    const current = stage.current;
    const outcome = "call" in current ? current.call === "accept" ? "accepted" : "sent_back" : current.outcome;
    const by = "actor" in current ? await principalName(rt.db, person, current.actor, options.reads.agentGrants) : current.by;
    const at = "createdAt" in current ? current.createdAt : current.at;
    const who = by === "you" ? "You" : by;
    const action = outcome === "accepted" ? "accepted this" : "sent this back";
    const passkey = stage.decisionStage;
    const line = definition.id === "bridges" && outcome === "sent_back"
      ? "Transitions is being revised. First cut waits for it to be accepted."
      : `${who} ${action}${passkey ? " with a passkey" : ""} on ${dayMonth(at, formatter)}.`;
    return {
      kind: "made", outcome, by, at, line, links: [], passkey, question: definition.question, next,
      ...((definition.id === "sound-edit" || definition.id === "bridges") && outcome === "accepted" && !stage.decisionStage ? {
        sendBack: { enabled: !transitionsReleased, passkey: false as const }, starts, ...(starts === null ? {} : { startsDigest: studioDigest(starts) }),
      } : {}),
    };
  }
  const targetId = definition.flow.gateTarget ?? nextId;
  const target = targetId === undefined || targetId === null ? null : link(projection, targetId);
  if (stage.status.word === "In progress") {
    return {
      kind: "running", line: definition.flow.runningLine ?? stage.status.line,
      links: definition.flow.runningLine === null ? stage.status.links : [], question: definition.question, target
    };
  }
  const blockedInputs = definition.inputs[0] === "*" ? [] : studioStageInputsFor(definition.id,
    definition.inputs.filter((id): id is StageId => id !== "*"), projection.production.state)
    .filter((id) => { const status = projection.stages.get(id)!.status; return status.stamp !== "passed" && status.word !== "Not needed"; });
  if (definition.flow.gate !== null) {
    const waiting = definition.flow.gate.filter((id) => projection.stages.get(id)!.status.stamp !== "passed");
    const names: Partial<Record<StageId, string>> = { "cut-review": "picture lock", mix: "the mix", qc: "the final checks", package: "the handoff" };
    const words = waiting.map((id) => names[id] ?? projection.stages.get(id)!.definition.label);
    const joined = words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
    if (words.length > 0) return { kind: "waiting", line: `Release waits for ${joined}.`, links: [], question: definition.question, target: link(projection, waiting[0]!), invite: stage.decisionView?.invite ?? null };
  }
  if (stage.status.word === "Waiting for picture lock" || stage.status.word === "Waiting for the edit lock") {
    return { kind: "waiting", line: studioEditorialLockWords(projection.scope.medium).line, links: [], question: definition.question, target: link(projection, "cut-review"), invite: stage.decisionView?.invite ?? null };
  }
  if (blockedInputs.length > 0) {
    const input = link(projection, blockedInputs[0]!);
    return { kind: "waiting", line: `This stage starts when ${input.label} is accepted.`, links: [], question: definition.question, target: input, invite: stage.decisionView?.invite ?? null };
  }
  // A blocked Release says why in the words its readiness already uses ("Release waits for the mix.", the rights line), not an empty line.
  const releaseWhy = definition.id === "release" && stage.status.line === "" && stage.decisionView?.ready === false ? stage.decisionView.why : null;
  return { kind: "waiting", line: releaseWhy ?? stage.status.line, links: stage.status.links, question: definition.question, target, invite: stage.decisionView?.invite ?? null };
}

function sameBinding(a: WorkflowBinding, b: WorkflowBinding): boolean {
  return a.artifactDigest === b.artifactDigest && a.inputDigest === b.inputDigest
    && a.rubricDigest === b.rubricDigest && a.configDigest === b.configDigest
    && a.controlDigest === b.controlDigest && a.implementationDigest === b.implementationDigest;
}

const NEVER_READ = "This read is advice and never decides. A person is the check here.";

function measurementOf(value: unknown): { command: string; input: readonly string[]; sha256: string; values: Readonly<Record<string, string | number>>; ran: string; tool: string; toolVersion: string; read: StudioCheckRead | null } | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (!Array.isArray(item.command) || item.command.some((part) => typeof part !== "string")
    || !Array.isArray(item.input) || item.input.some((part) => typeof part !== "string")
    || typeof item.sha256 !== "string" || typeof item.ran !== "string" || !Number.isFinite(Date.parse(item.ran))
    || typeof item.tool !== "string" || typeof item.toolVersion !== "string"
    || item.values === null || typeof item.values !== "object" || Array.isArray(item.values)
    || Object.values(item.values).some((part) => typeof part !== "string" && (typeof part !== "number" || !Number.isFinite(part)))) return null;
  let read: StudioCheckRead | null = null;
  if (item.read !== null) {
    if (typeof item.read !== "object" || item.read === undefined || Array.isArray(item.read)) return null;
    const candidate = item.read as Record<string, unknown>;
    if (typeof candidate.instructionsDigest !== "string" || candidate.model === null || typeof candidate.model !== "object" || Array.isArray(candidate.model)) return null;
    const model = candidate.model as Record<string, unknown>;
    if (typeof model.provider !== "string" || typeof model.model !== "string") return null;
    read = { model: { provider: model.provider, model: model.model } as StudioCheckRead["model"], instructionsDigest: candidate.instructionsDigest };
  }
  return {
    command: item.command.join("; "), input: item.input as string[], sha256: item.sha256,
    values: item.values as Record<string, string | number>, ran: item.ran, tool: item.tool, toolVersion: item.toolVersion, read
  };
}

async function confirmedSets(db: StateDatabase, person: StudioPerson, node: StudioEvidenceNode, reads: StudioReads,
  formatter: Intl.DateTimeFormat, confirmed: StudioConfirmedChecks, catalog: readonly StudioJudgeCatalogOffer[]): Promise<StudioStageConfirmation[]> {
  const entry = reads.release.instruments[node.instrument];
  if (entry?.armed === undefined) return [];
  const confirmations: StudioStageConfirmation[] = [];
  for (const medium of node.media) {
    if (studioCheckArming({ node, medium, release: reads.release, confirmed, catalog }) === null) continue;
    const value = studioConfirmedCall(confirmed.get(`${node.instrument}\u0000${medium}`));
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    if (record.actor === null || typeof record.actor !== "object" || Array.isArray(record.actor)) continue;
    const actor = record.actor as Record<string, unknown>;
    if (actor.kind !== "person" || typeof actor.accountId !== "string") continue;
    const at = typeof record.at === "number" ? record.at : typeof record.at === "string" ? Date.parse(record.at) : NaN;
    if (!Number.isFinite(at) || !Number.isFinite(new Date(at).getTime())) continue;
    const confirmedBy = await principalName(db, person, { kind: "person", accountId: actor.accountId }, reads.agentGrants);
    const confirmedAt = new Date(at).toISOString();
    const when = dayMonth(confirmedAt, formatter);
    const goodCount = record.goodCount;
    const badCount = record.badCount;
    const hasCounts = typeof goodCount === "number" && Number.isSafeInteger(goodCount) && goodCount >= 0
      && typeof badCount === "number" && Number.isSafeInteger(badCount) && badCount >= 0;
    confirmations.push({
      medium, confirmedBy, confirmedAt,
      line: hasCounts ? `Examples confirmed by ${confirmedBy} on ${when}: ${goodCount} known good, ${badCount} known bad.`
        : `Examples confirmed by ${confirmedBy} on ${when}.`,
      ...(hasCounts ? { goodCount, badCount } : {}),
    });
  }
  return confirmations;
}

/** Reads of stage versions do not depend on a controller gate or a running plan. */
async function recordedStageReads(db: StateDatabase, address: StudioAddress, projection: StudioProjection, stage: StageProjection, reads: StudioReads, includeCandidate: boolean): Promise<StudioStageRead[]> {
  const state = includeCandidate
    ? await readStageAgentState(db, address, stage.definition.id)
    : { ...(await readStageAgentReadHead(db, address, stage.definition.id)), candidate: null };
  const result: StudioStageRead[] = [];
  for (const read of state.reads) {
    if (read.subject.kind === "gate") continue;
    if (read.subject.kind === "candidate") {
      if (!includeCandidate) continue;
      if (!state.candidate || state.candidate.candidateId !== read.subject.candidateId || state.candidate.state !== "current") continue;
      if (state.candidate.role === read.role) throw new StateValueIntegrityError("an agent read its own candidate");
    } else {
      const artifact = projection.production.state.artifacts.get(read.subject.artifactId);
      if (!artifact || artifact.revision !== read.subject.revision || artifact.digest !== read.subject.digest) continue;
    }
    if (read.workId === null) throw new StateValueIntegrityError("stage read has no work provenance");
    const work = await readAgentWork(db, address, read.workId);
    if (!work || work.state !== "done" || work.resultId !== read.readId || work.role !== read.role || work.stageId !== read.stageId
      || canonicalStateJson(work.subject) !== canonicalStateJson(read.subject) || work.context === null
      || work.contextDigest !== work.context.digest || work.context.digest !== studioDigest(work.context.items)
      || work.instructionsDigest !== read.instructionsDigest || canonicalStateJson(work.operationIds) !== canonicalStateJson(read.operationIds)
      || read.evidence.some((item) => !work.context!.items.some((entry) => entry.id === item.id && entry.digest === item.digest))) {
      throw new StateValueIntegrityError("stage read provenance is unavailable");
    }
    const citations = read.evidence.map((item) => `${item.id} (${item.digest})`).join(", ");
    const source = citations === "" ? read.source : `${read.source === null ? "" : `${read.source}. `}Cited: ${citations}`;
    const client = read.executor.clientId === null ? null
      : reads.agentGrants.find((grant) => grant.clientId === read.executor.clientId)?.clientName ?? read.executor.clientId;
    result.push({
      role: STUDIO_AGENT_ROLES[read.role].label,
      read: read.outcome === "inconclusive" ? `${read.text} A read came back without an answer.` : read.text,
      status: read.outcome === "no_concerns" ? "passed" : "held", answered: null,
      detail: { watched: read.watched, source, executor: read.executor.kind, model: read.executor.model, client, decides: false },
      waiting: null,
    });
  }
  return result;
}

async function evidenceOf(db: StateDatabase, address: StudioAddress, person: StudioPerson, projection: StudioProjection, stage: StageProjection,
  reads: StudioReads, formatter: Intl.DateTimeFormat, scope: StudioStageScope | undefined, includeCandidate: boolean): Promise<{ tools: StudioStageMeasurement[]; agents: StudioStageRead[] }> {
  const evaluation = projection.production.evaluation;
  const stationOf = (station: string) => scope === undefined ? station : studioEvidenceStation(projection.registry, station, scope);
  const stageReads = await recordedStageReads(db, address, projection, stage, reads, includeCandidate);
  if (evaluation === null || projection.production.run === null) return { tools: [], agents: stageReads };
  const latest = new Map<string, WorkflowEvidence>();
  for (const evidence of projection.production.run.evidence) {
    const unit = evaluation.units.find((item) => item.unit.id === evidence.unitId);
    const groups = unit?.instrumentBindings[evidence.gate];
    const live = evidence.authority === "human" ? unit?.bindings[evidence.gate] : evidence.authority === "instrument"
      ? evidence.cost === undefined ? groups?.judged === undefined && unit?.bindings[evidence.gate] !== undefined && sameBinding(evidence.binding, unit.bindings[evidence.gate]!)
        ? unit.bindings[evidence.gate] : groups?.judged === undefined ? unit?.authorityBindings[evidence.gate]?.instrument : undefined
        : groups?.[evidence.cost]
      : unit?.authorityBindings[evidence.gate]?.agent;
    if (unit === undefined || live === undefined || !sameBinding(evidence.binding, live)) continue;
    const nodes = studioEvidenceNodes(projection.production.state, scope?.medium).filter((node) => node.unitKind === unit.unit.kind
      && node.gate === evidence.gate && node.authority === evidence.authority && matches(unit.unit.id, node.unit));
    if (!nodes.some((node) => selectedNode(stage.definition, node, scope) || (node.authority === "instrument" && studioInstrumentOnStage(stage.definition, node, stationOf)))
      && !stage.definition.evidence.selectors.some((selector) => selector.gate === evidence.gate && selector.authority === evidence.authority)) continue;
    latest.set(`${evidence.unitId}\u0000${evidence.gate}\u0000${evidence.authority}\u0000${evidence.cost ?? "legacy"}`, evidence);
  }
  const tools: StudioStageMeasurement[] = [];
  const agents: StudioStageRead[] = [...stageReads];
  const represented = new Set<string>();
  const confirmationCache = new Map<string, Promise<StudioStageConfirmation[]>>();
  const confirmationsOf = (node: StudioEvidenceNode): Promise<StudioStageConfirmation[]> => {
    const key = `${node.instrument}\u0000${node.media.join("\u0000")}`;
    let found = confirmationCache.get(key);
    if (found === undefined) {
      found = confirmedSets(db, person, node, reads, formatter, projection.production.checkCalls, projection.production.checkCatalog);
      confirmationCache.set(key, found);
    }
    return found;
  };
  const outcomes = await Promise.all([...latest.values()].map(async (evidence) => ({
    evidence, action: await db.get<Action>(hostedActionPath(address.accountId, evidence.evidenceId)),
  })));
  for (const { evidence, action } of outcomes) {
    if (action === null || action.productionId !== address.productionId || action.result === null
      || typeof action.result !== "object" || Array.isArray(action.result)) {
      throw new StateValueIntegrityError(`gate evidence ${evidence.evidenceId} has no action outcome`);
    }
    const outcome = action.result;
    if (evidence.authority === "instrument") {
      const unit = evaluation.units.find((item) => item.unit.id === evidence.unitId)!;
      const possible = studioEvidenceNodes(projection.production.state, scope?.medium).filter((node) => node.unitKind === unit.unit.kind
        && node.gate === evidence.gate && node.authority === "instrument" && matches(unit.unit.id, node.unit));
      const checks = outcome.checks;
      const notRequired = outcome.notRequired;
      if (checks !== undefined && !Array.isArray(checks)) throw new StateValueIntegrityError(`gate evidence ${evidence.evidenceId} has invalid checks`);
      if (notRequired !== undefined && !Array.isArray(notRequired)) throw new StateValueIntegrityError(`gate evidence ${evidence.evidenceId} has invalid not-required entries`);
      const payload = action.payload;
      const planRevision = payload !== null && typeof payload === "object" && !Array.isArray(payload)
        && typeof payload.planRevision === "number" && Number.isSafeInteger(payload.planRevision) && payload.planRevision > 0
        ? payload.planRevision : null;
      const label = (value: string) => value.replace(/[-_]/g, " ").replace(/^./, (letter) => letter.toUpperCase());
      const ran = new Date(action.updatedAtMs).toISOString();
      const detail = {
        command: null, input: (stage.binding?.artifacts ?? []).map((item) => `${item.artifactId} revision ${item.revision}`),
        sha256: evidence.binding.inputDigest, values: null, ran, ranWhen: dayMonth(ran, formatter)
      };
      for (const raw of checks ?? []) {
        if (raw === null || typeof raw !== "object" || Array.isArray(raw) || typeof raw.instrument !== "string"
          || typeof raw.check !== "string" || (raw.result !== "pass" && raw.result !== "fail" && raw.result !== "held")
          || !Array.isArray(raw.reasons) || raw.reasons.some((reason) => typeof reason !== "string")) {
          throw new StateValueIntegrityError(`gate evidence ${evidence.evidenceId} has an invalid check`);
        }
        const owners = possible.filter((node) => node.instrument === raw.instrument);
        if (!studioCheckOnStage(stage.definition, possible, evidence.gate, raw.instrument, raw.check, stationOf)) continue;
        represented.add(`${evidence.unitId}\u0000${evidence.gate}\u0000${raw.instrument}`);
        const node = owners.find((item) => (scope === undefined ? item.station : studioEvidenceStation(projection.registry, item.station, scope)) === stage.definition.id) ?? (owners.length === 1 ? owners[0] : undefined);
        const measured = measurementOf(raw.measured);
        const instrument = STUDIO_INSTRUMENTS()[raw.instrument] ?? (measured === null && raw.decides !== false ? undefined : CHECK_WORDS[raw.instrument]);
        const instrumentId = raw.instrument;
        const checkId = raw.check;
        const medium = node === undefined ? null : raw.medium === undefined ? (node.media.length === 1 ? node.media[0]! : null)
          : typeof raw.medium === "string" && node.media.includes(raw.medium as ControlMedium) ? raw.medium as ControlMedium : null;
        const confirmations = node === undefined || medium === null ? [] : (await confirmationsOf(node))
          .filter((item) => item.medium === medium && reads.release.instruments[instrumentId]?.armed?.[item.medium]?.checks.includes(checkId));
        const standing = node === undefined || medium === null ? null : studioCheckStanding({
          node, medium, release: reads.release,
          confirmed: projection.production.checkCalls, catalog: projection.production.checkCatalog, judgeModel: null, check: checkId, judged: false
        });
        const brief = projection.production.state.artifacts.get("brief")?.content;
        const form = brief !== null && brief !== undefined && typeof brief === "object" && !Array.isArray(brief) ? brief.form : null;
        const inapplicable = typeof form === "string" && node?.requiredFor !== undefined && !(node.requiredFor as readonly string[]).includes(form);
        const doesNotDecide = raw.decides === false || outcome.decides === false || evidence.decides === false || inapplicable
          || standing === null || ("decides" in standing && standing.decides === false);
        const heldUnarmed = !doesNotDecide && standing !== null && "holds" in standing;
        const note = heldUnarmed ? STUDIO_HELD_CHECK : doesNotDecide
          ? (confirmations.length > 0 || (standing !== null && "decides" in standing && standing.decides === true)
            ? "This check does not decide. A person is the check here." : UNCONFIRMED_CHECK) : null;
        const code = raw.reasons.length === 0 ? null : reasonCode(raw.reasons[0] as string);
        const reason = measured === null || raw.reasons.length === 0 ? null : measurementReason(raw.reasons[0] as string, measured.values);
        const finding = typeof raw.value === "string" ? raw.value : raw.result === "pass" ? "Passed." : reason ?? (code !== null ? STAGE_REASON_LINES[code]
          : raw.result === "fail" ? "Did not pass." : "Could not run.");
        tools.push({
          lead: instrument?.labels?.[raw.check] ?? label(raw.check), value: note === null ? finding : `${finding} ${note}`,
          tool: instrument?.name ?? label(raw.instrument),
          status: heldUnarmed ? "held" : doesNotDecide ? "pending" : raw.result === "pass" ? "passed" : raw.result === "fail" ? "failed" : "held",
          detail: {
            ...detail,
            ...(measured === null ? {} : {
              command: measured.command, input: measured.input, sha256: measured.sha256, values: measured.values,
              ran: measured.ran, ranWhen: dayMonth(measured.ran, formatter), measuredTool: measured.tool, toolVersion: measured.toolVersion, modelRead: measured.read
            }),
            note: [...raw.reasons, ...(note === null ? [] : [note]), ...confirmations.map((item) => item.line)].join("; ") || null,
            record: { instrument: raw.instrument, check: raw.check, planRevision, notRequiredFor: null },
            ...(doesNotDecide ? { decides: false } : confirmations.length > 0 ? { decides: true } : {}),
            ...(confirmations.length > 0 ? { confirmations } : {}),
          },
        });
      }
      for (const raw of notRequired ?? []) {
        if (raw === null || typeof raw !== "object" || Array.isArray(raw) || typeof raw.instrument !== "string" || typeof raw.form !== "string") {
          throw new StateValueIntegrityError(`gate evidence ${evidence.evidenceId} has an invalid not-required entry`);
        }
        if (!possible.some((node) => node.instrument === raw.instrument && (selectedNode(stage.definition, node, scope) || studioInstrumentOnStage(stage.definition, node, stationOf)))) continue;
        represented.add(`${evidence.unitId}\u0000${evidence.gate}\u0000${raw.instrument}`);
        const instrument = STUDIO_INSTRUMENTS()[raw.instrument] as { readonly name?: string } | undefined;
        const name = instrument?.name ?? label(raw.instrument);
        tools.push({
          lead: name, tool: name, status: "pending", value: "Not required for this form. Not counted as passed.",
          detail: { ...detail, note: null, record: { instrument: raw.instrument, check: null, planRevision, notRequiredFor: raw.form } },
        });
      }
    } else if (evidence.authority === "agent") {
      const actor = outcome.actor;
      if (actor === null || typeof actor !== "object" || Array.isArray(actor) || actor.kind !== "agent" || typeof actor.clientId !== "string") continue;
      const client = reads.agentGrants.find((grant) => grant.clientId === actor.clientId)?.clientName ?? actor.clientId;
      const role = stage.definition.readers[0];
      const unit = evaluation.units.find((item) => item.unit.id === evidence.unitId)?.unit;
      const nodes = studioEvidenceNodes(projection.production.state, scope?.medium).filter((node) => node.unitKind === unit?.kind
        && node.gate === evidence.gate && node.authority === "agent" && matches(evidence.unitId, node.unit) && selectedNode(stage.definition, node, scope));
      const mediaOf = (node: StudioEvidenceNode) => unit === undefined ? null : studioSubjectMedia({ state: projection.production.state, unit, node });
      const standing = studioAuthorityDecides({
        nodes, release: reads.release, confirmed: projection.production.checkCalls,
        catalog: projection.production.checkCatalog, mediaOf
      });
      const confirmations = (await Promise.all(nodes.map(async (node) => {
        const media = mediaOf(node);
        return media === null ? [] : (await confirmationsOf(node)).filter((item) => media.includes(item.medium));
      }))).flat();
      let recorded: StudioAgentRead | null = null;
      if (typeof outcome.detail === "string" && outcome.detail.startsWith("agent read ")) {
        const match = /^agent read (read_[a-f0-9]{32})$/.exec(outcome.detail);
        if (match === null) throw new StateValueIntegrityError("invalid agent read reference");
        const parsed = studioAgentReadSchema.safeParse(await db.get(agentReadPath(address, match[1]!)));
        if (!parsed.success) throw new StateValueIntegrityError("agent read record is missing or invalid");
        recorded = parsed.data;
        const expectedResult = recorded.outcome === "no_concerns" ? "pass" : recorded.outcome === "concern" ? "fail" : "env_blocked";
        const expectedClient = recorded.executor.kind === "hosted" ? "studio-hosted" : recorded.executor.clientId;
        if (recorded.readId !== match[1] || recorded.productionId !== address.productionId || recorded.subject.kind !== "gate"
          || recorded.subject.actionId !== action.id || recorded.subject.unitId !== evidence.unitId || recorded.subject.gate !== evidence.gate
          || recorded.gate === null || recorded.gate.actionId !== action.id || recorded.gate.result !== expectedResult || expectedResult !== evidence.result
          || outcome.result !== expectedResult || actor.onBehalfOf !== address.accountId || actor.clientId !== expectedClient) {
          throw new StateValueIntegrityError("agent read does not match its gate evidence");
        }
        if (recorded.workId !== null) {
          const work = await readAgentWork(db, address, recorded.workId);
          if (!work || work.state !== "done" || work.resultId !== recorded.readId || work.role !== recorded.role
            || work.stageId !== recorded.stageId || work.subject?.kind !== "gate" || work.subject.actionId !== action.id
            || work.context === null || work.contextDigest !== work.context.digest || work.context.digest !== studioDigest(work.context.items)
            || work.instructionsDigest !== recorded.instructionsDigest || canonicalStateJson(work.operationIds) !== canonicalStateJson(recorded.operationIds)
            || recorded.evidence.some((item) => !work.context!.items.some((entry) => entry.id === item.id && entry.digest === item.digest))) {
            throw new StateValueIntegrityError("agent read provenance is unavailable");
          }
        } else if (recorded.executor.kind !== "connected" || recorded.assessmentDigest === null) {
          throw new StateValueIntegrityError("legacy agent read provenance is unavailable");
        }
      }
      const citations = recorded?.evidence.map((item) => `${item.id} (${item.digest})`).join(", ") ?? "";
      const readSource = recorded === null ? (typeof outcome.detail === "string" ? outcome.detail : null)
        : citations === "" ? recorded.source : `${recorded.source === null ? "" : `${recorded.source}. `}Cited: ${citations}`;
      const words = evidence.result === "pass" ? "No concerns." : evidence.result === "fail" ? "Raised a concern." : "Could not give an answer.";
      agents.push({
        role: recorded === null ? (role === undefined ? client : STUDIO_AGENT_ROLES[role].label) : STUDIO_AGENT_ROLES[recorded.role].label,
        read: `${words} ${recorded === null ? "Its written read was not kept for this version." : recorded.text} ${nodes.length === 0 ? NEVER_READ : standing ? STUDIO_UNCONFIRMED_READ : UNCONFIRMED_CHECK}${confirmations.length === 0 ? "" : ` ${confirmations.map((item) => item.line).join(" ")}`}`,
        status: "pending", answered: null,
        detail: {
          watched: recorded?.watched ?? evidence.unitId, source: readSource,
          executor: recorded?.executor.kind ?? "connected", model: recorded?.executor.model ?? null, client: recorded?.executor.kind === "hosted" ? null : client, decides: false,
          ...(confirmations.length > 0 ? { confirmations } : {}),
        },
        waiting: null,
      });
    }
  }
  for (const unit of evaluation.units) {
    for (const node of studioEvidenceNodes(projection.production.state, scope?.medium)) {
      if (node.authority !== "instrument" || node.unitKind !== unit.unit.kind || !matches(unit.unit.id, node.unit)
        || !(selectedNode(stage.definition, node, scope) || studioInstrumentOnStage(stage.definition, node, stationOf)) || represented.has(`${unit.unit.id}\u0000${node.gate}\u0000${node.instrument}`)) continue;
      const binding = unit.bindings[node.gate];
      if (binding === undefined) continue;
      const instrument = STUDIO_INSTRUMENTS()[node.instrument] as { readonly name?: string } | undefined;
      const label = instrument?.name ?? node.instrument.replace(/[-_]/g, " ").replace(/^./, (letter) => letter.toUpperCase());
      const judged = studioInstrumentCost({ node, state: projection.production.state, unit: unit.unit, release: reads.release, registry: STUDIO_INSTRUMENTS() }) === "judged";
      const staleJudged = judged && projection.production.run.evidence.some((item) => item.unitId === unit.unit.id
        && item.gate === node.gate && item.authority === "instrument" && (item.cost === "judged" || item.cost === undefined));
      const unconfirmed = instrument !== undefined && node.media.length === 1
        && reads.release.instruments[node.instrument]?.controls[node.media[0]!] === undefined;
      const waiting = unconfirmed ? `Waiting to run. ${node.decides === "required" ? STUDIO_HELD_CHECK : UNCONFIRMED_CHECK}` : "Waiting to run.";
      if (stationOf(node.station) !== stage.definition.id && !selectedNode(stage.definition, node, scope) && instrument !== undefined) {
        for (const [check, stages] of Object.entries(STUDIO_INSTRUMENTS()[node.instrument]?.stages ?? {})) {
          if (!stages.some((id) => stationOf(id) === stage.definition.id)) continue;
          tools.push({
            lead: STUDIO_INSTRUMENTS()[node.instrument]?.labels[check] ?? check, value: staleJudged ? "Out of date. This check needs to run again." : waiting, tool: label, status: "pending",
            detail: {
              command: null, input: (stage.binding?.artifacts ?? []).map((item) => `${item.artifactId} revision ${item.revision}`),
              sha256: binding.inputDigest, values: null, ran: null, ranWhen: null, note: null,
              record: { instrument: node.instrument, check, planRevision: null, notRequiredFor: null }
            },
          });
        }
        continue;
      }
      tools.push({
        lead: label, value: staleJudged ? "Out of date. This check needs to run again." : waiting, tool: label, status: "pending",
        detail: {
          command: null, input: (stage.binding?.artifacts ?? []).map((item) => `${item.artifactId} revision ${item.revision}`),
          sha256: binding.inputDigest, values: null, ran: null, ranWhen: null, note: null,
          decides: false,
          record: { instrument: node.instrument, check: null, planRevision: null, notRequiredFor: null },
        }
      });
    }
  }
  if (agents.length === 0 && stage.definition.readers.length > 0) {
    const pending = (await outstandingStudioActions(db, address)).some((action) => {
      if (action.kind !== STUDIO_GATE_ACTION_KIND || action.payload === null || typeof action.payload !== "object" || Array.isArray(action.payload)) return false;
      const payload = action.payload;
      if (payload.authority !== "agent" || typeof payload.gate !== "string" || typeof payload.unitId !== "string") return false;
      const unit = evaluation.units.find((item) => item.unit.id === payload.unitId);
      if (unit === undefined) return false;
      const live = unit.authorityBindings[payload.gate]?.agent;
      if (live === undefined || studioDigest(payload.binding) !== studioDigest(live)) return false;
      return studioEvidenceNodes(projection.production.state, scope?.medium).some((node) => node.unitKind === unit.unit.kind && node.gate === payload.gate
        && node.authority === "agent" && matches(payload.unitId as string, node.unit) && selectedNode(stage.definition, node, scope))
        || stage.definition.evidence.selectors.some((selector) => selector.gate === payload.gate && selector.authority === "agent");
    });
    const nodes = studioEvidenceNodes(projection.production.state, scope?.medium).filter((node) =>
      node.authority === "agent" && selectedNode(stage.definition, node, scope)
      && evaluation.units.some((unit) => unit.unit.kind === node.unitKind && matches(unit.unit.id, node.unit)));
    const standing = {
      nodes, release: reads.release, confirmed: projection.production.checkCalls, catalog: projection.production.checkCatalog,
      mediaOf: (node: StudioEvidenceNode) => {
        const unit = evaluation.units.find((item) => item.unit.kind === node.unitKind && matches(item.unit.id, node.unit))?.unit;
        return unit === undefined ? null : studioSubjectMedia({ state: projection.production.state, unit, node });
      }
    };
    const unarmed = studioAuthorityUnarmed(standing);
    if (pending || unarmed || stage.engine?.status === "waiting_agent") {
      const connected = reads.agentGrants.find((grant) => grant.revokedAt === null);
      const text = connected === undefined ? "Connect an assistant to read it." : `Waiting for ${connected.clientName} to read it.`;
      const advisory = nodes.length > 0 && !studioAuthorityDecides(standing);
      agents.push({
        role: STUDIO_AGENT_ROLES[stage.definition.readers[0]!].label,
        read: unarmed ? STUDIO_HELD_CHECK : advisory ? `${text} ${UNCONFIRMED_CHECK}` : text,
        status: advisory ? "pending" : "held", answered: null,
        detail: {
          watched: stage.definition.label, source: null, executor: "connected", model: null, client: connected?.clientName ?? null,
          ...(advisory ? { decides: false } : {})
        },
        waiting: unarmed ? null : {
          state: connected === undefined ? "connect" : "waiting", text,
          links: connected === undefined ? [{ text: "Connect an assistant", path: "/account/agents" }] : []
        }
      });
    }
  }
  return { tools, agents };
}

async function filesOf(db: StateDatabase, address: StudioAddress, artifacts: readonly StageArtifactRead[]): Promise<StudioStageFile[]> {
  return Promise.all(artifacts.map(async ({ revision, content, effectiveDigest }) => {
    let bytes: number;
    if (content !== null) {
      bytes = Buffer.byteLength(canonicalStateJson(content), "utf8");
    } else {
      const [metadata, grant] = await Promise.all([
        readOwnedArtifact(db, address.accountId, revision.digest),
        db.get<ArtifactProductionGrant>(hostedArtifactProductionGrantPath(address.accountId, revision.digest, address.productionId)),
      ]);
      if (metadata === null || grant?.digest !== revision.digest || grant.productionId !== address.productionId) {
        throw new StateValueIntegrityError(`media metadata or production grant missing for ${revision.artifactId}`);
      }
      bytes = metadata.bytes;
    }
    return { name: revision.artifactId, bytes, sha256: effectiveDigest ?? revision.digest };
  }));
}

async function versionsOf(db: StateDatabase, address: StudioAddress, person: StudioPerson, reads: StudioReads,
  primary: StageArtifactRead | null, formatter: Intl.DateTimeFormat): Promise<StudioStageVersion[]> {
  if (primary === null) return [];
  const revisions = await Promise.all(Array.from({ length: primary.revision.revision }, (_, index) =>
    index === 0 ? Promise.resolve(primary)
      : primary.sourceLayer !== undefined && primary.sourceLayer.kind !== "production"
        ? readStudioLayerArtifact(db, address.accountId, primary.sourceLayer, primary.revision.artifactId, primary.revision.revision - index)
        : readStudioArtifact(db, { ...address, artifactId: primary.revision.artifactId, revision: primary.revision.revision - index })));
  return Promise.all(revisions.filter((item): item is StudioArtifactRead => item !== null).map(async (item) => {
    return {
      version: item.revision.revision, date: item.revision.createdAt, when: dayMonth(item.revision.createdAt, formatter), summary: item.revision.summary,
      by: await principalName(db, person, item.revision.author, reads.agentGrants),
      origin: item.revision.origin, proposalId: item.revision.proposalId ?? null,
    };
  }));
}

/** The names an owner sees on a generation: the provider record's name and the catalog entry's name, each falling back to its id. */
export function generationNames(provider: string, model: string): { readonly providerName: string; readonly modelName: string } {
  const record = Object.hasOwn(loadStudioPack().code.providerData.records, provider) ? loadStudioPack().code.providerData.records[provider] : undefined;
  return { providerName: record?.name ?? provider, modelName: loadProviderCatalog().entry(provider, model)?.name ?? model };
}

function stageCosts(ledger: LedgerReadout, stageId: StageId): StudioStageCost[] {
  return ledger.rows.filter((row) => row.stationId === stageId).map((row) => {
    const record = ledger.operations.get(row.operationId);
    if (record === undefined) throw new StateValueIntegrityError("an operation is missing from its ledger");
    const reservedMicros = record.reservation?.status === "reserved" ? record.reservation.maximumMicros : 0;
    return {
      provider: row.provider, model: row.model, ...generationNames(row.provider, row.model), link: true, quoted: studioMoney(row.maximumMicros),
      reserved: studioMoney(reservedMicros), hasReservation: reservedMicros > 0,
      spent: row.settledMicros === null ? null : studioMoney(row.settledMicros),
      provisional: row.basis === "provisional", record: row.operationId,
      exact: { quotedMicros: row.maximumMicros, reservedMicros, spentMicros: row.settledMicros },
    };
  });
}

function movedInputLine(projection: StudioProjection, artifacts: readonly StageArtifactRead[]): string {
  for (const { revision, sourceLayer } of artifacts) for (const input of revision.inputs ?? []) {
    if (sourceLayer?.kind === "project") continue;
    const current = projection.production.state.artifacts.get(input.artifactId);
    if (current?.digest === input.digest) continue;
    const owner = projection.registry.inPhaseOrder.find((stage) => stage.artifacts.patterns.some((pattern) => matches(input.artifactId, pattern)));
    if (owner !== undefined) return `${projection.stages.get(owner.id)!.definition.label} has a new version`;
  }
  return "";
}

/** Show only the project revisions actually bound to this stage. */
function inheritedOf(projection: StudioProjection, stage: StageProjection): StudioFrom[] {
  const state = projection.production.state;
  const layers = state.layers;
  const placement = projection.placement;
  if (layers === undefined || placement === null || stage.binding === null) return [];
  const result: StudioFrom[] = [];
  for (const ref of stage.binding.artifacts) {
    const artifact = state.artifacts.get(ref.artifactId);
    if (artifact === undefined) continue;
    const definition = sharedAssetDefinitionOf(artifact.type);
    if (definition === undefined) continue;
    for (const source of layers.sources.get(ref.artifactId) ?? []) {
      if (source.layer.kind !== "project") continue;
      const projectId = source.layer.projectId;
      const project = placement.chain.find((entry) => entry.projectId === projectId);
      if (project === undefined) throw new StateValueIntegrityError("shared source is outside the production's project chain");
      const snapshot = layers.sourceSnapshots?.find((item) => item.layer.kind === "project" && item.layer.projectId === projectId
        && item.artifactId === source.artifactId && item.revision === source.revision && item.digest === source.digest);
      if (snapshot === undefined || snapshot.content === null || typeof snapshot.content !== "object" || Array.isArray(snapshot.content)) {
        throw new StateValueIntegrityError("shared source revision is unavailable");
      }
      const content = snapshot.content;
      const collection = definition.collection === undefined ? undefined : content[definition.collection.slice(1)];
      const items = Array.isArray(collection) ? collection.filter((item): item is { [key: string]: Json } =>
        item !== null && typeof item === "object" && !Array.isArray(item)) : [];
      const assets = studioAssetVersionRefs(source, artifact.type).map((asset) => {
        if (definition.assets === "domain") return { ...asset, name: definition.domains?.[asset.key]?.name ?? asset.key };
        if (definition.assets === "entry") {
          const item = items.find((entry) => definition.key !== undefined && entry[definition.key] === asset.key);
          return { ...asset, name: typeof item?.name === "string" ? item.name : asset.key };
        }
        return { ...asset, name: typeof content.name === "string" ? content.name : definition.name ?? asset.key };
      });
      const from = project.projectId === "own" ? "your own work" : project.title;
      for (const asset of assets) result.push({
        scope: project.kind, line: `From ${from}: ${asset.name}, version ${asset.version}. Change it there.`,
        links: [{ text: "Change it there", path: `/projects/${encodeURIComponent(projectId)}/shared/${artifact.type}/${encodeURIComponent(asset.key)}` }],
        note: null,
      });
    }
  }
  return result;
}

type HeldStage = Pick<StudioStageView,
  "stage" | "status" | "version" | "call" | "made" | "madeWhen" | "notes" | "tools" | "agents" | "detailsNote" |
  "versions" | "files" | "inherited" | "share" | "change" | "viewDigest"> & { readonly candidate?: StudioCandidatePreview | null };

/** The public digest of a held view: the digest of the view as it is shown, without its own digest field. */
function withPublicDigest<T extends { readonly viewDigest: string }>(held: T): T {
  const { viewDigest: _originalDigest, ...publicView } = held;
  return { ...held, viewDigest: studioDigest(publicView) };
}

/**
 * A closed recording gate holds each stage with copy appropriate to that stage.
 */
async function closedRecordingHeld<T extends HeldStage>(view: T, state: StudioBindingState): Promise<T> {
  const recording = view.stage.id === "voice";
  // The consent fence imports the stage registry while stage modules initialize.
  const { studioConsentStageHeldLine } = await import("./audio/consent-fence.ts");
  const line = recording ? STUDIO_RECORDINGS_CLOSED_LINE : view.stage.id === "pages" ? STUDIO_RECORDINGS_CLOSED_WORDS : studioConsentStageHeldLine("recordings_closed");
  const blocks: StudioBlock[] = [{ type: "read", text: line }];
  if (recording) {
    const set = state.artifacts.get("recording-set");
    const parsed = set === undefined ? null : validateRecordingSet(set.content);
    if (parsed !== null && !parsed.valid) throw new StateValueIntegrityError("the recording set does not match its document schema");
    const rows = (parsed?.value.items ?? []).map((item) => item.file === null ? [item.recordingId, "Not recorded", ""] : [item.recordingId, "Held", STUDIO_RECORDINGS_CLOSED_WORDS]);
    if (rows.length > 0) blocks.push({ type: "table", head: ["Recording", "Consent", "Words"], rows });
  }
  const held = {
    ...view,
    version: null,
    status: { stamp: "held", word: "Held", line, links: [], engine: null },
    call: { kind: "waiting", line, question: null, target: null, invite: null, links: [] },
    made: { kind: "document", madeBy: null, blocks },
    madeWhen: null, notes: [], tools: [], agents: [], detailsNote: [], versions: [], files: [],
    inherited: [], share: null, change: null,
    ...(view.candidate === undefined ? {} : { candidate: null }),
    viewDigest: "",
  } as T;
  return withPublicDigest(held);
}

/**
 * Hold uncovered material while keeping an independently covered audio candidate and the owner's recovery controls available.
 * A block can combine several documents, so a held input suppresses the notes, reads and details that accompany it.
 */
export async function prepareStudioStageDocumentHold<T extends Pick<StudioStageView,
  "stage" | "status" | "version" | "call" | "made" | "madeWhen" | "notes" | "tools" | "agents" | "detailsNote" |
  "versions" | "files" | "inherited" | "share" | "change" | "viewDigest"> & { readonly candidate?: StudioCandidatePreview | null }>(
    rt: StudioRuntime, address: StudioAddress, view: T, binding: StudioStageBinding, state: StudioBindingState, expectedFence: string,
  ): Promise<{ readonly view: T; readonly assertCurrent: (reader: Pick<StateDatabase, "get">) => Promise<void> }> {
  const snapshot = await captureStudioAudioConsent(rt.db, address);
  if ((state.medium ?? "picture") !== snapshot.medium) {
    throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
  }
  if (snapshot.medium === "audio" && snapshot.fence !== expectedFence) {
    throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
  }
  const patterns = studioStageDocumentInputs(view.stage.id, snapshot.medium);
  let currentTakes: ReadonlySet<string> | null = null;
  if (patterns.includes("@current-recordings")) {
    const ids = new Set<string>();
    const set = state.artifacts.get("recording-set");
    if (set !== undefined) {
      const parsed = validateRecordingSet(set.content);
      if (!parsed.valid) throw new StateValueIntegrityError("the recording set does not match its document schema");
      for (const item of parsed.value.items) {
        if (item.file === null) continue;
        const prefix = `recording/${item.recordingId}/`;
        const ordinal = item.file.artifactId.startsWith(prefix) ? item.file.artifactId.slice(prefix.length) : "";
        if (!/^[1-9][0-9]*$/.test(ordinal)) throw new StateValueIntegrityError("the recording set names an invalid recording");
        ids.add(item.file.artifactId);
        ids.add(`transcript/${item.recordingId}/${ordinal}`);
      }
    }
    currentTakes = ids;
  }
  const selected = new Map<string, ArtifactRef>();
  for (const ref of binding.artifacts) selected.set(ref.artifactId, ref);
  for (const artifact of state.artifacts.values()) {
    if (patterns.some((pattern) => matches(artifact.artifactId, pattern))) selected.set(artifact.artifactId, artifact);
  }
  if (patterns.includes("@audio-plan") && state.audioPlan?.ok) {
    for (const input of state.audioPlan.plan.contractDocuments) {
      const artifact = state.artifacts.get(input.artifactId);
      if (artifact === undefined || artifact.digest !== input.digest) {
        throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
      }
      selected.set(artifact.artifactId, artifact);
    }
  }
  if (patterns.includes("@transcripts")) {
    const set = state.artifacts.get("recording-set");
    if (set !== undefined) {
      const parsed = validateRecordingSet(set.content);
      if (!parsed.valid) throw new StateValueIntegrityError("the recording set does not match its document schema");
      for (const item of parsed.value.items) {
        if (item.file === null) continue;
        const prefix = `recording/${item.recordingId}/`;
        const ordinal = item.file.artifactId.startsWith(prefix) ? item.file.artifactId.slice(prefix.length) : "";
        if (!/^[1-9][0-9]*$/.test(ordinal)) throw new StateValueIntegrityError("the recording set names an invalid recording");
        const transcript = state.artifacts.get(`transcript/${item.recordingId}/${ordinal}`);
        if (transcript !== undefined) selected.set(transcript.artifactId, transcript);
      }
    }
  }
  if (currentTakes !== null) {
    for (const id of selected.keys()) {
      const type = state.artifacts.get(id)?.type;
      if ((type === "recording" || type === "transcript") && !currentTakes.has(id)) selected.delete(id);
    }
  }
  const refs: ArtifactRef[] = [];
  const copies: (StudioCopiedConsent | null)[] = [];
  const addProductionRef = async (ref: ArtifactRef) => {
    refs.push(ref);
    if (snapshot.medium !== "picture") return;
    const original = await readStudioArtifact(rt.db, { ...address, artifactId: ref.artifactId, revision: ref.revision });
    if (original === null || original.revision.digest !== ref.digest) {
      throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
    }
    if (original.revision.copiedFrom !== undefined) copies.push(await captureStudioCopiedConsent(rt.db, address.accountId, original.revision));
  };
  for (const ref of selected.values()) {
    const sources = state.layers?.sources.get(ref.artifactId);
    if (sources === undefined || sources.length === 0) {
      await addProductionRef(ref);
      continue;
    }
    for (const source of sources) {
      if (source.layer.kind === "production") await addProductionRef(source);
      else {
        const original = await readStudioLayerArtifact(rt.db, address.accountId, source.layer, source.artifactId, source.revision);
        if (original === null || original.revision.digest !== source.digest) {
          throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
        }
        copies.push(await captureStudioCopiedConsent(rt.db, address.accountId, original.revision));
      }
    }
  }
  if (patterns.includes("@series") && state.series !== null && state.series !== undefined) {
    const layer = { kind: "project" as const, projectId: state.series.seriesId };
    // A released production reads the series revisions it froze. The series' own pointer is free to move on, so the frozen revision is
    // held by its digest alone; an unfrozen production reads the pointer, so a pointer that moved is a view that changed.
    const frozen = state.layers?.freeze !== undefined && state.layers.freeze !== null;
    for (const artifact of state.series.artifacts.values()) {
      const original = await readStudioLayerArtifact(rt.db, address.accountId, layer, artifact.artifactId, artifact.revision);
      if (original === null || original.revision.digest !== artifact.digest
        || (!frozen && (original.pointer.revision !== artifact.revision || original.pointer.digest !== artifact.digest))) {
        throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
      }
      copies.push(await captureStudioCopiedConsent(rt.db, address.accountId, original.revision));
    }
  }
  const notes = [...view.notes, ...(view.candidate?.notes ?? [])];
  for (const note of notes) {
    if (note.anchor?.kind !== "line") continue;
    const artifact = await readStudioArtifact(rt.db, { ...address, artifactId: note.anchor.artifactId, revision: note.anchor.revision });
    if (artifact !== null) await addProductionRef(artifact.revision);
  }
  if (view.candidate?.kind === "made") {
    for (const document of view.candidate.documents) {
      if (document.base === null) continue;
      const selectedBase = selected.get(document.artifactId);
      if (selectedBase?.revision === document.base.revision && selectedBase.digest === document.base.digest) continue;
      await addProductionRef({ artifactId: document.artifactId, ...document.base });
    }
  }
  const primary = effectiveStageDefinition(loadStudioStageRegistry(), view.stage.id, { medium: snapshot.medium, form: null, story: null }).definition.artifacts.primary;
  const lastSource = primary === null ? undefined : state.layers?.sources.get(primary)?.at(-1);
  const history = await Promise.all(view.versions.map(async (version) => {
    if (primary === null) return { kind: "missing" as const };
    if (lastSource?.layer.kind === "project") {
      const artifact = await readStudioLayerArtifact(rt.db, address.accountId, lastSource.layer, primary, version.version);
      return artifact === null ? { kind: "missing" as const }
        : { kind: "project" as const, copy: await captureStudioCopiedConsent(rt.db, address.accountId, artifact.revision) };
    }
    const artifact = await readStudioArtifact(rt.db, { ...address, artifactId: primary, revision: version.version });
    if (artifact === null) return { kind: "missing" as const };
    if (snapshot.medium === "picture") return { kind: "project" as const, copy: await captureStudioCopiedConsent(rt.db, address.accountId, artifact.revision) };
    return { kind: "production" as const, ref: artifact.revision };
  }));
  const rightsMissing: StudioRecordingConsent = { covered: false, reason: "rights_missing", withdrawnAt: null };
  const historyConsent = async (reader: Pick<StateDatabase, "get">, item: typeof history[number], at: string): Promise<StudioRecordingConsent> => {
    if (item.kind === "missing") return snapshot.medium === "picture" ? { covered: true } : rightsMissing;
    if (item.kind === "project") return studioCopiedConsent(reader, item.copy, at);
    return snapshot.medium === "picture" ? { covered: true } : studioAudioReviewConsent(reader, address, at, snapshot, { refs: [item.ref], digests: [] });
  };
  const check = async (reader: Pick<StateDatabase, "get">): Promise<StudioRecordingConsent> => {
    const at = new Date((rt.clock ?? Date.now)()).toISOString();
    const own = await studioAudioReviewConsent(reader, address, at, snapshot, { refs, digests: [] });
    if (!own.covered) return own;
    for (const copy of copies) {
      const copied = await studioCopiedConsent(reader, copy, at);
      if (!copied.covered) return copied;
    }
    return { covered: true };
  };
  if (snapshot.medium === "audio") {
    // The fence imports the stage registry, which is still initializing when stage modules first load.
    const { studioConsentStageHeldLine, studioRecordingHeldVersionLine } = await import("./audio/consent-fence.ts");
    let candidateScope: { readonly refs: readonly ArtifactRef[]; readonly digests: readonly string[]; readonly held?: true } | null = null;
    if (view.candidate?.kind === "made") {
      try {
        candidateScope = await studioCandidateLineage(rt, address, view.candidate.candidateId);
      } catch (error) {
        if (error instanceof StudioWorkStopped) throw error;
        if (!(error instanceof StateConflict) && !(error instanceof StudioStageCallRefused
          && (error.code === "view_changed" || error.code === "not_ready"))) throw error;
        candidateScope = { refs: [], digests: [], held: true };
      }
    }
    const candidateSnapshot = candidateScope === null ? null : await captureStudioAudioConsent(rt.db, address, candidateScope);
    if (candidateSnapshot !== null && (candidateSnapshot.medium !== "audio" || candidateSnapshot.fence !== expectedFence)) {
      throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
    }
    // No candidate is covered by nothing to hold; a candidate with no readable lineage is held on rights.
    const candidateConsent = async (reader: Pick<StateDatabase, "get">, at: string): Promise<StudioRecordingConsent> => {
      if (candidateScope === null) return { covered: true };
      if (candidateScope.held === true || candidateSnapshot === null) return rightsMissing;
      return studioAudioReviewConsent(reader, address, at, candidateSnapshot, candidateScope);
    };
    // The covered flags are what the held check answers; `holds` keeps the consent each flag came from, so a hold names its reason.
    const result = await rt.db.transaction(async (tx) => {
      const at = new Date((rt.clock ?? Date.now)()).toISOString();
      const bound = await check(tx);
      const candidate = await candidateConsent(tx, at);
      const candidateOk = candidateScope !== null && candidate.covered;
      const visible = bound.covered ? candidateScope === null || candidateOk : candidateOk;
      const historyHolds = visible ? await Promise.all(history.map((item) => historyConsent(tx, item, at))) : [];
      return {
        bound: bound.covered, candidate: candidateOk, visible, history: historyHolds.map((hold) => hold.covered),
        holds: { bound, candidate, history: historyHolds },
      };
    });
    const assertCurrent = async (reader: Pick<StateDatabase, "get">): Promise<void> => {
      if (!result.visible) return;
      const at = new Date((rt.clock ?? Date.now)()).toISOString();
      if ((result.bound && !(await check(reader)).covered) || (result.candidate && !(await candidateConsent(reader, at)).covered)) {
        throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
      }
      for (const [index, allowed] of result.history.entries()) {
        if (allowed && !(await historyConsent(reader, history[index]!, at)).covered) {
          throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
        }
      }
    };
    if (result.bound && result.visible) {
      return { view: { ...view, versions: view.versions.filter((_, index) => result.history[index]) }, assertCurrent };
    }
    if (result.candidate) {
      // The current version is held on its own consent; earlier versions keep their own. Each names the reason it is held.
      const heldVersions = new Map<number, StudioConsentHeldReason>();
      view.versions.forEach((item, index) => {
        const consent = result.holds.history[index];
        if (consent !== undefined && !consent.covered) heldVersions.set(item.version, consent.reason);
      });
      if (!result.bound && heldVersions.size === 0 && view.version !== null && !result.holds.bound.covered) heldVersions.set(view.version, result.holds.bound.reason);
      const lines = [...heldVersions].map(([version, reason]) => studioRecordingHeldVersionLine(version, reason));
      const made = view.made.kind === "player" ? {
        ...view.made,
        player: {
          ...view.made.player,
          timelines: view.made.player.timelines.filter((item) => !heldVersions.has(item.version)),
          pins: view.made.player.pins.filter((note) => note.madeOn === null || !heldVersions.has(note.madeOn)),
        },
      } : view.made;
      return {
        view: {
          ...view, made, status: { ...view.status, line: [view.status.line, ...lines].filter(Boolean).join(" ") },
          notes: view.notes.filter((note) => note.madeOn === null && note.anchor === null),
          tools: [], agents: [], files: [], inherited: [], change: null,
          versions: view.versions.filter((_, index) => result.history[index]),
        },
        assertCurrent,
      };
    }
    // Nothing of this stage is covered: the held shape names the hold. A closed gate reads as main does; a withdrawn or missing consent keeps its own line.
    const hold = result.bound ? result.holds.candidate : result.holds.bound;
    if (hold.covered) throw new StateValueIntegrityError("a held stage has no hold reason");
    if (hold.reason === "recordings_closed") return { view: await closedRecordingHeld(view, state), assertCurrent };
    const closedWithdrawal = view.stage.id === "voice" && hold.reason === "rights_withdrawn" && !studioRecordingsOpen(rt.db);
    const uploads = !closedWithdrawal && view.stage.id === "voice" && "viewer" in view && view.viewer !== null
      && typeof view.viewer === "object" && "kind" in view.viewer && view.viewer.kind === "owner"
      && (view.made.kind === "document" || view.made.kind === "table" || view.made.kind === "checks" || view.made.kind === "player")
      ? view.made.blocks.filter((block) => block.type === "uploads") : [];
    const owner = "viewer" in view && view.viewer !== null && typeof view.viewer === "object"
      && "kind" in view.viewer && view.viewer.kind === "owner";
    const links = owner && view.stage.id !== "voice"
      ? [{ text: "Recording", path: `/studio/${encodeURIComponent(address.productionId)}/voice` }] : [];
    const recovery = view.call.kind === "waiting" ? {
      ...(view.call.confirmMake === undefined ? {} : { confirmMake: view.call.confirmMake }),
      ...(view.call.retry === undefined ? {} : { retry: view.call.retry }),
      ...(view.call.renderRetry === undefined ? {} : { renderRetry: view.call.renderRetry }),
    } : {};
    const line = studioConsentStageHeldLine(hold.reason);
    const held = {
      ...view, version: null,
      status: { stamp: "held", word: "Held", line, links, engine: null },
      call: { kind: "waiting", line, question: null, target: null, invite: null, links, ...recovery },
      made: { kind: "document", madeBy: null, blocks: [{ type: "read", text: line }, ...(closedWithdrawal ? [{ type: "read" as const, text: STUDIO_RECORDINGS_CLOSED_LINE }] : []), ...uploads] },
      madeWhen: null, notes: [], tools: [], agents: [], detailsNote: [], versions: [], files: [], inherited: [], share: null, change: null,
      ...(view.candidate === undefined ? {} : { candidate: null }),
      viewDigest: "",
    } as T;
    const ownerCanRecover = owner && (uploads.length > 0 || "confirmMake" in recovery || "retry" in recovery || "renderRetry" in recovery);
    if (ownerCanRecover) return { view: { ...held, viewDigest: view.viewDigest }, assertCurrent };
    return { view: withPublicDigest(held), assertCurrent };
  }
  const result = await rt.db.transaction(async (tx) => {
    const consent = await check(tx);
    const at = new Date((rt.clock ?? Date.now)()).toISOString();
    return { consent, history: consent.covered ? await Promise.all(history.map((item) => historyConsent(tx, item, at))) : [] };
  });
  const assertCurrent = async (reader: Pick<StateDatabase, "get">): Promise<void> => {
    if (!result.consent.covered) return;
    if (!(await check(reader)).covered) throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
    const at = new Date((rt.clock ?? Date.now)()).toISOString();
    for (const [index, allowed] of result.history.entries()) {
      if (allowed.covered && !(await historyConsent(reader, history[index]!, at)).covered) {
        throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
      }
    }
  };
  if (result.consent.covered) return { view: { ...view, versions: view.versions.filter((_, index) => result.history[index]?.covered) }, assertCurrent };
  if (result.consent.reason === "recordings_closed") return { view: await closedRecordingHeld(view, state), assertCurrent };
  const holdLine = studioConsentHeldLine(result.consent.reason);
  const held = {
    ...view,
    version: null,
    status: { stamp: "held", word: "Held", line: holdLine, links: [], engine: null },
    call: { kind: "waiting", line: holdLine, question: null, target: null, invite: null, links: [] },
    made: { kind: "document", madeBy: null, blocks: [{ type: "read", text: holdLine }] },
    madeWhen: null, notes: [], tools: [], agents: [], detailsNote: [], versions: [], files: [],
    inherited: [], share: null, change: null,
    ...(view.candidate === undefined ? {} : { candidate: null }),
    viewDigest: "",
  } as T;
  return { view: withPublicDigest(held), assertCurrent };
}

export async function holdStudioStageDocuments<T extends Pick<StudioStageView,
  "stage" | "status" | "version" | "call" | "made" | "madeWhen" | "notes" | "tools" | "agents" | "detailsNote" |
  "versions" | "files" | "inherited" | "share" | "change" | "viewDigest"> & { readonly candidate?: StudioCandidatePreview | null }>(
    rt: StudioRuntime, address: StudioAddress, view: T, binding: StudioStageBinding, state: StudioBindingState, expectedFence: string,
    captureConsent?: (assertCurrent: (reader: Pick<StateDatabase, "get">) => Promise<void>) => void,
  ): Promise<T> {
  const prepared = await prepareStudioStageDocumentHold(rt, address, view, binding, state, expectedFence);
  captureConsent?.(prepared.assertCurrent);
  return prepared.view;
}

async function viewOnce(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, stageId: StageId,
  options: StudioStageViewOptions, projection: StudioProjection): Promise<StudioStageView> {
  const selected = requireStage(projection, stageId);
  if (selected.binding === null) throw new StateValueIntegrityError("the selected stage has no binding");
  const { artifacts, primary, module, context, made } = stageMadeOf(rt, address, person, options, selected, projection);
  if (projection.spend === null) throw new StateValueIntegrityError("stage spending was not read");
  const formatter = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", timeZone: options.timeZone });
  const measurements = selected.notApplicable !== null || module.measurements === undefined
    ? Promise.resolve([]) : context.then((ctx) => module.measurements!(ctx));
  const includeCandidate = options.includeCandidate !== false;
  const agent = selected.notApplicable === null && includeCandidate ? await readStageAgentState(rt.db, address, stageId) : null;
  const currentCandidate = agent?.candidate;
  const candidateView = currentCandidate?.state !== "current" ? null : await readStudioAgentCandidateView(rt, address, {
    person, candidateId: currentCandidate.candidateId,
    ...(rt.agentReviewSource === undefined ? {} : { ports: { reviewSource: rt.agentReviewSource } }),
  });
  // The proposed rows and the Accept control show the same quote, including a hold that carries no price.
  const startsDetail = candidateView?.shotQuote === undefined ? await startsOf(rt, address, selected, includeCandidate) : candidateView.shotQuote.starts;
  const starts = startsDetail?.starts ?? null;
  const [notes, change, evidence, files, versions, ledger, initialMade, initialCall, extraMeasurements, details] = await Promise.all([
    noteViews(rt, address, person, options.reads, selected, formatter, made, projection.scope.medium, options.allowTimelineSource), changeOf(rt, address, selected, projection.placement),
    selected.notApplicable !== null && stageId === "bridges" && projection.scope.medium === "picture"
      ? Promise.resolve({ tools: [], agents: [] })
      : evidenceOf(rt.db, address, person, projection, selected, options.reads, formatter, projection.scope.medium === "audio" ? projection.scope : undefined, includeCandidate), filesOf(rt.db, address, artifacts),
    versionsOf(rt.db, address, person, options.reads, primary, formatter), readStudioLedger(rt.db, address), made,
    callOf(rt, address, person, projection, selected, options, formatter, starts), measurements,
    selected.notApplicable !== null || module.details === undefined ? Promise.resolve(null) : context.then((ctx) => module.details!(ctx)),
  ]);
  let madeResult = initialMade;
  if (includeCandidate && stageId === "shot-plan" && projection.scope.medium === "picture" && madeResult.kind === "table") {
    const context = shotReadContext(projection, person);
    if (context.accepted) {
      const { projectStudioShotRows, studioAcceptedShotPlan } = await import("./shot-phases.ts");
      const rows = await projectStudioShotRows(rt, address, context);
      madeResult = { ...madeResult, blocks: madeResult.blocks.map((block) => block.type === "shots" ? studioAcceptedShotPlan(block, rows) : block) };
    }
  }
  if (includeCandidate && stageId === "sources" && madeResult.kind === "table" && shotReadContext(projection, person).accepted) {
    const { studioShotsPath } = await import("./shot-phases.ts");
    madeResult = { ...madeResult, blocks: madeResult.blocks.map((block) => block.type !== "stills" ? block : {
      ...block, cards: block.cards.map((card) => ({ ...card, shotHref: studioShotsPath(address.productionId, card.shotId) })),
    }) };
  }
  let sourceFence: StudioStagePinsFence | null = null;
  if (madeResult.kind === "player") {
    const pagePins = notes.filter((note) => note.anchor?.kind === "timeline");
    let pins = pagePins;
    if (madeResult.player.stageId !== stageId) {
      const sourceStage = requireStage(projection, madeResult.player.stageId);
      const [notesHead, callsHead, review] = await Promise.all([
        readStageNotesHead(rt.db, address, sourceStage.definition.id), readStageCallsHead(rt.db, address, sourceStage.definition.id),
        sourceStage.definition.decision === null ? Promise.resolve(null) : studioReviewSequence(rt.db, address),
      ]);
      const [records, calls] = await Promise.all([
        readStageNotes(rt.db, address, sourceStage.definition.id, notesHead), readStageCalls(rt.db, address, sourceStage.definition.id, callsHead),
      ]);
      const sends = await readStageNoteSends(rt.db, address, sourceStage.definition.id, calls);
      const sourceNotes = noteStates(records.filter(({ note }) => note.target === undefined), sends).filter((entry) => entry.note.anchor?.kind === "timeline");
      const sourcePins = await noteViews(rt, address, person, options.reads, { ...sourceStage, notes: sourceNotes },
        formatter, Promise.resolve(madeResult), projection.scope.medium, options.allowTimelineSource);
      pins = [...sourcePins, ...pagePins];
      sourceFence = { stageId: sourceStage.definition.id, notesHead: studioDigest(notesHead), callsHead: studioDigest(callsHead), review };
    }
    madeResult = { ...madeResult, player: { ...madeResult.player, pins } };
  }
  const spend = projection.spend;
  let call = initialCall;
  if (madeResult.kind === "player" || (selected.notApplicable === null && module.callReadiness !== undefined)) {
    const readiness = await effectivePlayerCallReadiness(madeResult, module.callReadiness === undefined
      ? undefined : async (shown) => module.callReadiness!(await context, shown));
    madeResult = { ...madeResult, callReadiness: readiness };
    if (!readiness.ready && call.kind === "decide") {
      call = { ...call, accept: { ...call.accept, enabled: false, why: readiness.line, whyLinks: [] }, ...(stageId === "bridges" ? {} : { sendBack: { ...call.sendBack, enabled: false } }) };
    }
    if (stageId !== "bridges" && !readiness.ready && call.kind === "made" && call.sendBack !== undefined) {
      call = { ...call, sendBack: { ...call.sendBack, enabled: false } };
    }
  }
  const repair = stageId === "bridges" ? studioJoinRepairs(projection.production.state)[0] : undefined;
  if (repair !== undefined && call.kind === "decide") {
    call = { ...call, accept: { ...call.accept, enabled: false, why: repair.words, whyLinks: [] } };
  }
  const requiredInputs = selected.definition.inputs[0] === "*"
    ? projection.registry.inPhaseOrder.filter((stage) => stage.id !== stageId).map((stage) => stage.id)
    : studioStageInputsFor(stageId, selected.definition.inputs.filter((id): id is StageId => id !== "*"), projection.production.state);
  const inputsAccepted = requiredInputs.every((id) => {
    const status = projection.stages.get(id)?.status;
    return status?.stamp === "passed" || status?.word === "Not needed";
  });
  let stageWaitingLine = false;
  if (call.kind === "waiting" && madeResult.kind === "nothing" && inputsAccepted && module.waitingLine !== undefined) {
    const line = module.waitingLine(await context);
    if (line !== null) {
      call = { ...call, line };
      stageWaitingLine = true;
    }
  }
  let makeRefused = false;
  if (call.kind === "waiting" && madeResult.kind === "nothing" && inputsAccepted && module.canMake !== undefined) {
    const availability = await module.canMake(rt, address, { hasPasskey: options.hasPasskey });
    if (!availability.ok) {
      call = { ...call, line: availability.line, links: availability.links, ...(availability.renderRetry ? { renderRetry: true } : {}) };
      makeRefused = true;
    }
  }
  if (!makeRefused && !stageWaitingLine && call.kind === "waiting" && selected.status.word === "Not started") {
    const override = module.makerAvailability === undefined ? null : await module.makerAvailability(await context);
    if (override === "not_built") {
      call = { ...call, line: "The studio cannot make this stage yet." };
    } else if (call.line === "") {
      if (override === "ready") {
        call = { ...call, line: "This stage is being made." };
      } else if (override === "needs_executor" && selected.definition.maker.kind === "agent") {
        const role = STUDIO_AGENT_ROLES[selected.definition.maker.role].label.toLowerCase();
        call = {
          ...call, line: `This stage is made by the ${role}. Save a model key or connect an assistant to have it made.`,
          links: [{ text: "model key", path: "/account/keys" }, { text: "connect an assistant", path: "/account/agents" }]
        };
      } else if (override === null && selected.definition.maker.kind === "agent" && options.includeCandidate !== false) {
        const available = await agentWorkAvailability(rt, address, stageId, "make", {
          taskFor: (id) => loadStudioAgentTasks()[id],
          medium: projection.scope.medium,
        });
        if (available.state !== "ready") call = { ...call, line: available.line, links: available.links };
      } else if (override === null) {
        const availability = await makerAvailability(rt, address, selected.definition);
        if (availability === "ready") call = { ...call, line: "This stage is being made." };
        else if (availability === "not_built") call = { ...call, line: "The studio cannot make this stage yet." };
      }
    }
  }
  const phaseIndex = projection.registry.frame.phases.findIndex((phase) => phase.stages.includes(stageId));
  const phase = projection.registry.frame.phases[phaseIndex];
  if (phase === undefined) throw new StateValueIntegrityError("the stage has no phase");
  const nextId = nextStageId(projection, stageId);
  const inputs = selected.definition.inputs[0] === "*" ? "every" as const
    : studioStageInputsFor(stageId, selected.definition.inputs.filter((id): id is StageId => id !== "*"), projection.production.state)
      .map((id) => statusLink(projection, id));
  const feeds = projection.registry.inPhaseOrder.filter((stage) => stage.id !== stageId
    && (projection.stages.get(stage.id)!.definition.inputs[0] === "*" || studioStageInputsFor(stage.id,
      projection.stages.get(stage.id)!.definition.inputs.filter((id): id is StageId => id !== "*"), projection.production.state).includes(stageId)))
    .map((stage) => statusLink(projection, stage.id));
  let status = selected.status.word === "Out of date" && selected.status.engine?.status !== "stale"
    ? { ...selected.status, line: movedInputLine(projection, artifacts) } : selected.status;
  if (stageId === "cut" && studioTransitionsRole(projection.production.state) === "joins"
    && projection.stages.get("bridges")?.status.stamp !== "passed") {
    status = { ...status, line: "First cut waits for Transitions to be accepted." };
    if (call.kind === "waiting") call = { ...call, line: "First cut waits for Transitions to be accepted." };
  }
  const lock = projection.production.evaluation?.qualified.get("locked")?.get("cut");
  const lockedVersion = primary?.revision.inputs?.find((input) => input.artifactId === "edit-decision")?.revision;
  if (module.requiresRenderedGateInputs && status.word === "Out of date" && (lock === undefined || "unavailable" in lock) && lockedVersion !== undefined) {
    const line = studioEditorialStaleLine(stageId, lockedVersion, projection.scope.medium);
    if (line !== null) status = { ...status, line };
  }
  let candidatePreview: StudioCandidatePreview | null = null;
  if (agent !== null) {
    if (candidateView !== null) {
      const candidate = candidateView.candidate;
      const shared = {
        candidateId: candidate.candidateId, viewDigest: candidateView.viewDigest, targetDigest: candidateView.targetDigest,
        notes: await noteViews(rt, address, person, options.reads, { ...selected, notes: candidateView.notes, version: null }, formatter, made, projection.scope.medium, options.allowTimelineSource),
        role: candidate.role, roleLabel: STUDIO_AGENT_ROLES[candidate.role].label,
        executor: candidate.executor, createdAt: candidate.createdAt, answers: candidate.answers,
        expectedEffects: candidate.expectedEffects, goesOutOfDate: candidate.preview.goesOutOfDate,
        ...(candidateView.shotQuote === undefined ? {} : { shotQuote: candidateView.shotQuote }),
        checks: {
          state: "validated" as const, line: candidate.kind === "made"
            ? "The candidate passed validation. Previous-version results are separate."
            : "The request passed validation. Previous-version results are separate."
        },
      };
      if (candidate.kind === "made") {
        const documents = await Promise.all(candidate.documents.map(async (document) => ({
          artifactId: document.artifactId, base: document.base, digest: document.content.digest,
          content: await loadJsonValue(rt.db, studioProductionScope(address.accountId, address.productionId), document.content),
        })));
        let shotPlan: StudioShotPlanBlock | undefined;
        if (stageId === "shot-plan" && projection.scope.medium === "picture") {
          const { studioProposedShotPlan, studioShotDocuments } = await import("./shot-phases.ts");
          const { studioShotListRows } = await import("./stages/shot-plan.ts");
          const state = projection.production.state;
          const next = new Map(studioShotDocuments(projection.production).map(({ shot }) => [shot.id, shot]));
          for (const document of documents) {
            const shot = validateShotContract(document.content);
            if (!shot.valid || document.artifactId !== `shot-contract/${shot.value.id}`) throw new StateValueIntegrityError("a candidate shot does not match its artifact");
            next.set(shot.value.id, shot.value);
          }
          const shots = [...next.values()];
          const forecast = candidateView.shotQuote?.forecast ?? null;
          const offer = forecast === null ? null : await studioShotElementOffer(rt, address);
          if (offer !== null && forecast?.shots.some((item) => item.forecast.offerDigest !== offer.digest)) throw new StudioStageCallRefused("view_changed", "the shot design offer moved");
          shotPlan = studioProposedShotPlan(studioShotListRows(shots, state.artifacts.get("script")?.content, state.artifacts.get("constraints")?.content), shots, offer, forecast);
        }
        candidatePreview = { ...shared, kind: "made", documents, ...(shotPlan === undefined ? {} : { shotPlan }) };
      } else candidatePreview = { ...shared, kind: "generation_request", generation: studioCandidateGeneration(candidate.generation!) };
      status = { ...status, stamp: "waiting_human", word: "Waiting for you", line: "A candidate is waiting for you.", links: [], engine: null };
      // The candidate's own starts: a decision, an editorial accept, or a noneditorial accept that starts paid work (startsOf).
      const startsWithCandidate = selected.definition.decision !== null || ["bridges", "cut", "sound-edit", "picture", "mix", "titles-captions"].includes(stageId) || starts !== null;
      call = await callOf(rt, address, person, projection, { ...selected, status, notes: candidateView.notes }, options, formatter, startsWithCandidate ? starts : null);
      if (madeResult.kind === "player" && madeResult.callReadiness?.ready === false && call.kind === "decide") {
        call = { ...call, accept: { ...call.accept, enabled: false, why: madeResult.callReadiness.line, whyLinks: [] }, ...(stageId === "bridges" ? {} : { sendBack: { ...call.sendBack, enabled: false } }) };
      }
      if (call.kind === "decide") {
        const ordinaryNotesOpen = stageId === "shot-plan" && projection.scope.medium === "picture"
          && selected.notes.some(({ state }) => state === "open" || state === "sent");
        const unableToAccept = candidateView.shotQuote?.hold?.line
          ?? (ordinaryNotesOpen || candidateView.unresolvedWorkNotes ? "Each open note needs an answer, or withdraw it, before you accept." : null);
        if (unableToAccept !== null) {
          call = { ...call, accept: { ...call.accept, enabled: false, why: unableToAccept, whyLinks: [] } };
        }
        const projectHeld = candidate.kind === "made" && candidate.documents.some((document) =>
          projection.production.state.layers?.sources.get(document.artifactId)?.some((source) => source.layer.kind === "project") === true);
        if (candidate.kind === "generation_request" || projectHeld) {
          const why = projectHeld
            ? "This candidate includes project-held content. Change it through a shared proposal instead."
            : "A generation request is not a document to accept.";
          call = { ...call, accept: { ...call.accept, enabled: false, why, whyLinks: [] } };
        }
      }
    }
    const pending = [...agent.work].filter((work) => work.kind !== "read" &&
      (work.state === "queued" || work.state === "running" || work.state === "held" || work.state === "unusable"))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    const latestCall = selected.calls.at(-1);
    const withdrawnRevision = stageId === "bridges" && latestCall?.call === "send_back" && latestCall.noteIds.length > 0
      && latestCall.noteIds.every((id) => selected.notes.some((note) => note.note.id === id && (note.state === "answered" || note.state === "withdrawn")));
    if (pending !== undefined && agent.candidate?.state !== "current" && !withdrawnRevision) {
      const availability = await agentWorkAvailability(rt, address, stageId, pending.kind, {
        taskFor: (id) => loadStudioAgentTasks()[id],
        medium: projection.scope.medium,
      });
      const active = pending.state === "running";
      const priceHeld = pending.state === "held" && pending.hold?.detail === EDITORIAL_PRICE_LINE;
      // The consent fence imports the stage registry; defer it until registry initialization finishes.
      const recordingHold = projection.scope.medium === "audio" && pending.state === "held" && pending.hold?.reason === "binding_unavailable"
        ? await import("./audio/consent-fence.ts") : null;
      const workDetail = pending.hold?.detail;
      const consentReason: StudioConsentHeldReason | null = recordingHold === null || !recordingHold.isStudioConsentWorkHeldDetail(workDetail) ? null
        : workDetail === recordingHold.studioConsentWorkHeldDetail("recordings_closed", false) || workDetail === recordingHold.studioConsentWorkHeldDetail("recordings_closed", true) ? "recordings_closed" : "rights_withdrawn";
      const consentLine = consentReason === null || recordingHold === null ? null : recordingHold.studioConsentStageHeldLine(consentReason);
      const consentHeld = consentLine !== null;
      const makePrice = priceHeld && pending.kind === "make" && startsDetail?.quoteWorkId === pending.workId ? startsDetail : null;
      const confirmedPrice = typeof makePrice?.ceilings.accept === "number";
      const line = consentLine !== null ? consentLine
        : priceHeld ? makePrice?.starts.accept?.line ?? (pending.kind === "make" ? "Make again starts this with your connected assistant." : EDITORIAL_PRICE_LINE) : active ? (pending.executor === "assistant"
          ? `Waiting for ${options.reads.agentGrants.find((grant) => pending.lease?.owner === `assistant:${grant.clientId}`)?.clientName ?? "your assistant"} to make it.`
          : "This stage is being made.")
          : availability.state === "ready" ? availability.line || "This stage is being made." : availability.line;
      const held = priceHeld || (!active && availability.state !== "ready");
      const retry = !consentHeld && ((!priceHeld && (pending.state === "held" || pending.state === "unusable" ||
        (pending.state === "queued" && line === "This stage could not start. Make again starts it.")))
        || (priceHeld && pending.kind === "make" && makePrice === null));
      const links = consentHeld ? [{ text: "Recording", path: `/studio/${encodeURIComponent(address.productionId)}/voice` }]
        : priceHeld ? makePrice?.starts.accept?.links ?? (pending.kind === "make" ? [] : [{ text: "Spending limits", path: "/account/limits" }]) : availability.links;
      const displayLine = stageId === "bridges" && pending.kind === "revise" && !held
        ? `Transitions is being revised. First cut waits for it to be accepted. ${line}` : line;
      status = { ...status, stamp: held ? "held" : "pending", word: held ? "Held" : "In progress", line: displayLine, links };
      call = { kind: "waiting", line: displayLine, question: selected.definition.question, target: null, invite: null, links, ...(retry ? { retry: true } : {}), ...(confirmedPrice ? { confirmMake: true } : {}) };
    }
  }
  // A study (or the animatic's sources) with no finite price waits for one; Make again on this row prices it, at the amount the row shows.
  const awaitingPrice = selected.notApplicable === null && rt.media !== undefined ? await studioStudyAwaitingPrice(rt.db, address, stageId) : null;
  const awaitingAnimatic = selected.notApplicable === null && awaitingPrice === null && stageId === "animatic" ? await studioAnimaticAwaitingPrice(rt, address) : null;
  const heldPrice = awaitingPrice !== null ? await studioStudyHeldPrice(rt, address, awaitingPrice.request)
    : awaitingAnimatic !== null ? await studioAnimaticHeldPrice(rt, address, awaitingAnimatic) : null;
  if (heldPrice !== null) {
    const links = [...heldPrice.links];
    status = { ...status, stamp: "held", word: "Held", line: heldPrice.line, links };
    call = { kind: "waiting", line: heldPrice.line, question: selected.definition.question, target: null, invite: null, links, retry: true, ...(heldPrice.digest === null ? {} : { priceDigest: heldPrice.digest }) };
  }
  if (projection.scope.medium === "audio" && stageId === "screening" && selected.notApplicable === null) {
    // The listening-price reader imports stage pricing, which imports this module.
    const { studioListeningAwaitingPrice, studioListeningHeldPrice } = await import("./audio/listening-price.ts");
    const waiting = await studioListeningAwaitingPrice(rt, address);
    if (waiting !== null) {
      const price = await studioListeningHeldPrice(rt, address, waiting);
      const links = [...price.links];
      status = { ...status, stamp: "held", word: "Held", line: price.line, links };
      call = {
        kind: "waiting", line: price.line, question: selected.definition.question, target: null, invite: null, links,
        ...(price.digest === null ? {} : { retry: true, priceDigest: price.digest })
      };
    }
  }
  if (projection.scope.medium !== "audio" && (stageId === "voice" || stageId === "score" || stageId === "sound") && selected.notApplicable === null) {
    // The audio price reader uses stage pricing, which imports this module.
    const { studioAudioAwaitingPrice, studioAudioHeldPrice } = await import("./audio/held-price.ts");
    const waiting = await studioAudioAwaitingPrice(rt, address, stageId);
    if (waiting !== null) {
      const price = await studioAudioHeldPrice(rt, address, waiting);
      const links = [...price.links];
      status = { ...status, stamp: "held", word: "Held", line: price.line, links };
      call = {
        kind: "waiting", line: price.line, question: selected.definition.question, target: null, invite: null, links,
        ...(price.digest === null ? {} : { retry: true, priceDigest: price.digest })
      };
    }
  }
  if (projection.scope.medium !== "audio" && stageId === "takes" && selected.notApplicable === null) {
    // Lip sync pricing uses the stage view through the pricing engine.
    const { studioLipSyncAwaitingPrice, studioLipSyncHeldPrice } = await import("./audio/lipsync-price.ts");
    const waiting = await studioLipSyncAwaitingPrice(rt, address);
    if (waiting !== null) {
      const price = await studioLipSyncHeldPrice(rt, address, waiting);
      const links = [...price.links];
      status = { ...status, stamp: "held", word: "Held", line: price.line, links };
      call = {
        kind: "waiting", line: price.line, question: selected.definition.question, target: null, invite: null, links,
        ...(price.digest === null ? {} : { retry: true, priceDigest: price.digest })
      };
    }
  }
  const waitingEditorialPrice = selected.notApplicable === null ? await studioEditorialPriceAwaiting(rt, address, stageId) : null;
  if (waitingEditorialPrice !== null && startsDetail?.quoteWorkId === undefined) {
    const priced = typeof startsDetail?.ceilings.accept === "number";
    const links = priced ? startsDetail?.starts.accept?.links ?? [] : [{ text: "Spending limits", path: "/account/limits" }];
    const line = priced ? `${startsDetail?.starts.accept?.line ?? ""} Press Make again to confirm this price.`
      : stageId === "continuity" ? EDITORIAL_PRICE_LINE : "The follow-on work waits for a confirmed price. Set the Spending limits, then return here to confirm it.";
    status = { ...status, stamp: "held", word: "Held", line, links };
    call = { kind: "waiting", line, question: selected.definition.question, target: null, invite: null, links, ...(priced ? { retry: true } : {}) };
  }
  if (stageId === "storyboard" && selected.notApplicable === null && await readStudioStudyRouteHold(rt.db, address, "storyboard")) {
    status = { ...status, stamp: "held", word: "Held", line: "The storyboard study waits for a verified image route.", links: [] };
  }
  // The owner confirms the price of what a member's decision starts, first: each paid call says whether this owner has confirmed it.
  if (call.kind === "decide") call = { ...call, priceConfirmation: await studioPriceConfirmations(rt, address, stageId, startsDetail, call.choices, options.reads) };
  const callView = await currentCallView(rt, address, projection, selected, madeResult, sourceFence, startsDetail, repair);
  if (call.kind === "decide" && call.accept.enabled && candidatePreview === null && callView.acceptNotReadyLine !== undefined) {
    call = { ...call, accept: { ...call.accept, enabled: false, why: callView.acceptNotReadyLine, whyLinks: [] } };
  }
  if ((call.kind === "decide" || call.kind === "made") && callView.startsDigest !== undefined && call.starts != null) call = { ...call, startsDigest: callView.startsDigest };
  const cost = stageCosts(ledger, stageId);
  const listedSpent = cost.reduce((sum, row) => sum + (row.exact.spentMicros ?? 0), 0);
  const costNote = spend.spentMicros > listedSpent ? "Earlier work on this stage is counted in the total and is not listed here yet." : null;
  const costEmpty = cost.length === 0 && spend.spentMicros === 0 && spend.reservedMicros === 0 ? "No generation at this stage." : null;
  const result: StudioStageView = {
    viewer: { kind: "owner" }, productionId: address.productionId, productionTitle: projection.title,
    stage: {
      id: stageId, label: selected.definition.label, phase: { id: phase.id, name: phase.name, number: String(phaseIndex + 1).padStart(2, "0") },
      craft: selected.definition.craft, purpose: selected.definition.purpose, question: selected.definition.question, kind: selected.definition.kind
    },
    status, version: selected.version, call, made: madeResult, candidate: candidatePreview, inherited: inheritedOf(projection, selected), share: await readStudioShareOffer(rt.db, address, stageId),
    // The owner chooses how loud the film plays, on Mix alone; the view reads the policy the stage was read under.
    ...(stageId === "mix" ? { loudness: studioLoudnessChoice(projection.production.state.policy, true) } : {}),
    madeWhen: madeResult.kind === "nothing" || madeResult.kind === "not_applicable" || madeResult.madeBy === null || madeResult.madeBy.at === null ? null : dayMonth(madeResult.madeBy.at, formatter),
    change, notes, tools: [...evidence.tools, ...extraMeasurements, ...(details?.tools ?? [])], agents: evidence.agents,
    empty: { tools: selected.definition.empty.tools ?? "No tool measures this stage.", agents: selected.definition.empty.agents ?? "No agent has read this stage." },
    versions, inputs, feeds, spend, cost, costEmpty, costNote, files: [...files, ...(details?.files ?? [])], delivery: details?.delivery ?? null, detailsNote: selected.definition.detailsNote ?? [],
    next: nextId === undefined ? null : link(projection, nextId), viewDigest: callView.viewDigest,
  };
  if (sourceFence !== null) {
    if (studioDigest(await readStagePinsFence(rt.db, address, sourceFence.stageId)) !== studioDigest(sourceFence)) {
      throw new StudioStageCallRefused("view_changed", "the stage changed while it was being read");
    }
  }
  return result;
}

export async function readStudioStageView(rt: StudioRuntime, address: StudioAddress, person: StudioPerson,
  stageId: StageId, options: StudioStageViewOptions, beforeConsent?: () => Promise<void>,
  captureConsent?: (assertCurrent: (reader: Pick<StateDatabase, "get">) => Promise<void>) => void): Promise<StudioStageView> {
  if (loadStudioStageRegistry().byId[stageId] === undefined) throw new StudioViewRefused("not_found", "stage not found");
  const imported = await importedReaders(rt.db, address);
  if (imported !== null) {
    const result = await imported.readImportedStageView(rt.db, address, person, stageId, options);
    if (beforeConsent !== undefined) await beforeConsent();
    return result;
  }
  return withProjection(rt, address, person, options, stageId, true,
    (projection, normalizedOptions) => viewOnce(rt, address, person, stageId, normalizedOptions, projection),
    async (projection, result) => {
      const binding = requireStage(projection, stageId).binding;
      if (binding === null) throw new StateValueIntegrityError("the selected stage has no binding");
      if (beforeConsent !== undefined) await beforeConsent();
      return holdStudioStageDocuments(rt, address, result, binding, projection.production.state, projection.source.source.artifacts, captureConsent);
    });
}
