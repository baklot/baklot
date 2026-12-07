/**
 * Production domain contract.
 *
 * Vocabulary shared by the production engine:
 *
 *   Canon             the Living Blueprint. Characters, world rules, environments,
 *                     visual style, color language. The Source of Truth.
 *   ShotContract      one shot's full intent. What must be visible, what must not.
 *   DepartmentId        one specialist reviewer with one narrow rubric.
 *   Verdict           a department's machine-readable finding, bound to exact bytes.
 *   TargetedCorrection  regenerate only the failed element, not the whole shot.
 *   CreativeApproval  the human gate. Nothing exports without it.
 *
 */

import type {
  PrevizArtifact,
  PrevizCameraDeclaration,
  PrevizCameraExtrinsics,
  PrevizCameraMove,
  PrevizCameraMoveKind,
  PrevizDuration,
  PrevizFrameRecord,
  PrevizIntrinsics,
  PrevizMotionSignature,
  PrevizNormalizedBoundingBox,
  PrevizSubjectPlacement,
  ShotPrevizDeclaration,
} from "./previz-types.ts";
import type { ShotMeasures } from "./measures.ts";

export type {
  PrevizArtifact,
  PrevizCameraDeclaration,
  PrevizCameraExtrinsics,
  PrevizCameraMove,
  PrevizCameraMoveKind,
  PrevizDuration,
  PrevizFrameRecord,
  PrevizIntrinsics,
  PrevizMotionSignature,
  PrevizNormalizedBoundingBox,
  PrevizSubjectPlacement,
  ShotPrevizDeclaration,
};
// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

/** Stable identity for a shot across every regeneration attempt. Retry budget
 *  is counted against this, never against a prompt or a candidate. */
export type ShotId = string & { readonly __brand: "ShotId" };
export type SceneId = string & { readonly __brand: "SceneId" };
export type SequenceId = string & { readonly __brand: "SequenceId" };
export type ProductionId = string & { readonly __brand: "ProductionId" };

/** sha256 of the actual bytes of an artifact. Content address in the store. */
export type ArtifactDigest = string & { readonly __brand: "ArtifactDigest" };

/**
 * Hash over the RESOLVED inputs of a generation: canon version, prompt text,
 * model id, model settings, seed, reference asset digests, target duration and
 * technical target.
 *
 * This is deliberately NOT the output digest. Two attempts with an identical
 * fingerprint can produce different bytes, because generation is stochastic.
 * Cache lookups key on the fingerprint; verdicts key on the digest.
 */
export type GenerationFingerprint = string & { readonly __brand: "GenerationFingerprint" };

/** Monotonic version of the Living Blueprint. A canon change invalidates
 *  verdicts that were issued against an older canon. */
export type CanonVersion = string & { readonly __brand: "CanonVersion" };

/** Version of the department rubric set. Bumping it forces re-review without
 *  forcing regeneration. */
export type RubricVersion = string & { readonly __brand: "RubricVersion" };

// ---------------------------------------------------------------------------
// Departments: the per-shot review grid
// ---------------------------------------------------------------------------

/**
 * A review department: one specialist reviewer with one narrow question.
 *
 * Departments are DATA, not a type. The first cut of this file hardcoded a
 * seventeen-member union taken from one feature film's review grid, which
 * quietly made the engine that film's engine: a thirty second commercial has no
 * use for `celestial` and desperately needs `brand_compliance`, and a
 * documentary needs neither.
 *
 * So a production selects a RubricPack, and its departments are whatever that
 * pack declares. Shipped packs live in `@baklot/gates/packs`. Anyone can
 * write another one without touching the engine.
 */
export type DepartmentId = string & { readonly __brand: "DepartmentId" };

/**
 * Mint a DepartmentId.
 *
 * Deliberately not free: a bare string cannot become a department by accident.
 * Production code should read ids off its RubricPack rather than calling this,
 * so that a typo is a missing-department refusal at plan time instead of a
 * review that silently never runs. Pack authors and tests call it.
 */
export function departmentId(id: string): DepartmentId {
  if (!/^[a-z][a-z0-9_]*$/.test(id)) {
    throw new Error(`invalid department id ${JSON.stringify(id)}: expected snake_case`);
  }
  return id as DepartmentId;
}

/**
 * Standard audio department IDs.
 */
export const AUDIO_DEPARTMENT_IDS = [
  departmentId("sound_design"),
  departmentId("music_continuity"),
  departmentId("audio_clarity"),
  departmentId("audio_mix"),
] as const;

export const SOUND_DESIGN_DEPARTMENT = departmentId("sound_design");
export const MUSIC_CONTINUITY_DEPARTMENT = departmentId("music_continuity");
export const AUDIO_CLARITY_DEPARTMENT = departmentId("audio_clarity");
export const AUDIO_MIX_DEPARTMENT = departmentId("audio_mix");

export type AudioDepartmentId = (typeof AUDIO_DEPARTMENT_IDS)[number];

export const STANDARD_AUDIO_DEPARTMENTS: readonly DepartmentId[] = AUDIO_DEPARTMENT_IDS;

const AUDIO_DEPARTMENT_TABLE: Record<string, true> = {
  sound_design: true,
  music_continuity: true,
  audio_clarity: true,
  audio_mix: true,
};

export function isAudioDepartment(id: DepartmentId | string): boolean {
  return AUDIO_DEPARTMENT_TABLE[id] === true;
}

export interface DepartmentSpec {
  readonly id: DepartmentId;
  /** Human label for reports and the status screen. */
  readonly title: string;
  /**
   * The exact question the reviewer is asked about one shot. Must be answerable
   * from the frames alone. "Does the product label read correctly and remain
   * unwarped" is a department question. "Is this shot good" is not.
   */
  readonly question: string;
  readonly passCriteria: string;
  readonly failIndicators: readonly string[];
}

/**
 * A named set of departments. Versioned: bumping the version forces re-review
 * of everything judged under it, without forcing regeneration.
 */
export interface RubricPack {
  /** e.g. "film", "commercial", "episodic", "documentary" */
  readonly id: string;
  readonly version: RubricVersion;
  readonly description: string;
  readonly departments: readonly DepartmentSpec[];
}

/**
 * A shot may only require departments its production's pack declares.
 *
 * This is the same refusal as an unresolved canon key: a contract naming a
 * department that does not exist would be gated on a review that can never run,
 * which reads as "passed" and is the worst possible failure here.
 */
export function unknownDepartments(
  required: readonly DepartmentId[],
  pack: RubricPack,
): readonly DepartmentId[] {
  const declared = new Set(pack.departments.map((d) => d.id));
  return required.filter((d) => !declared.has(d));
}

// ---------------------------------------------------------------------------
// Shot contract
// ---------------------------------------------------------------------------

export interface CanonRef {
  /** e.g. "character:guide", "environment:harbor", "prop:lantern" */
  readonly key: string;
  /** Digest of the reference bundle at the canon version in force. Changing a
   *  reference image changes this, which changes the fingerprint. */
  readonly digest: ArtifactDigest;
}

export interface ShotContract {
  readonly id: ShotId;
  readonly sceneId: SceneId;
  readonly ordinal: number;

  /** Why this shot exists in the story. Used by the emotion and canon
   *  departments; never sent to the video model verbatim. */
  readonly narrativePurpose: string;

  /**
   * What a viewer MUST be able to see. This is the semantic contract the
   * semantic gate checks. Written as observable facts, not intentions:
   * "a red delivery van moves left to right", not "a sense of urgency".
   */
  readonly requiredVisible: readonly string[];

  /** What must NOT appear. Checked as hard failures. */
  readonly prohibited: readonly string[];

  readonly canonRefs: readonly CanonRef[];

  /** Frames, at the production frame rate. Canonical unit: never seconds. */
  readonly targetFrames: number;

  /** Extra frames generated on each side to give the editor transition handles.
   *  A shot with no handles cannot participate in a dissolve. */
  readonly handleFrames: number;

  /** Departments that must return `pass` for this shot. A shot may waive a
   *  department only with an explicit recorded reason. */
  readonly requiredDepartments: readonly DepartmentId[];
  readonly waivedDepartments: readonly { readonly department: DepartmentId; readonly reason: string }[];

  /** Ordered substitutions allowed if generation keeps failing. An empty list
   *  means the only escape is human escalation. */
  readonly permittedSubstitutions: readonly Substitution[];

  /** Narration cue this shot must sit under, if any. Timing is derived from the
   *  measured audio, never from an estimate. */
  readonly narrationCueId: string | null;

  /** Optional previz declaration defining 3D subject placement, camera moves, and framing. */
  readonly previz?: ShotPrevizDeclaration | undefined;

  /** Measures defining observable claims, continuity tracks, and gate expectations. */
  readonly measures?: ShotMeasures | undefined;
}

export type Substitution =
  | { readonly kind: "alternate_model"; readonly model: string }
  | { readonly kind: "still_frame"; readonly note: string }
  | { readonly kind: "stock"; readonly licensedSource: string }
  | { readonly kind: "human_escalation" };

// ---------------------------------------------------------------------------
// Candidates and lineage
// ---------------------------------------------------------------------------

/** One generated attempt at satisfying a ShotContract. */
export interface Candidate {
  readonly digest: ArtifactDigest;
  readonly shotId: ShotId;
  readonly fingerprint: GenerationFingerprint;
  readonly attempt: number;
  readonly provider: string;
  readonly model: string;
  /** Provider-side job identifier, persisted BEFORE the result is awaited so a
   *  crash can reconcile rather than resubmit. */
  readonly providerJobId: string | null;
  readonly createdAt: string;
}

/**
 * Retry accounting, keyed by ShotId.
 *
 * Amending the prompt produces a new fingerprint and a new candidate. It does
 * NOT reset these counters. That rule is the difference between a bounded loop
 * and an unbounded one.
 */
export interface ShotLineage {
  readonly shotId: ShotId;
  readonly generationAttempts: number;
  readonly substitutionsUsed: readonly Substitution["kind"][];
  readonly escalated: boolean;
}

// ---------------------------------------------------------------------------
// Verdicts
// ---------------------------------------------------------------------------

export type CheckResult = "pass" | "fail" | "unknown";

export interface DepartmentCheck {
  readonly department: DepartmentId;
  readonly result: CheckResult;
  /** Which requiredVisible / prohibited entry this check speaks to, when the
   *  finding is attributable to one. */
  readonly criterion: string | null;
  /** Seconds from the start of the EVALUATED MEDIA, which is not necessarily
   *  the start of the shot. `evaluationOffsetFrames` on the Verdict maps back. */
  readonly evidenceStart: number | null;
  readonly evidenceEnd: number | null;
  readonly reason: string;
}

/**
 * A department review of exactly one artifact.
 *
 * The binding fields exist so a verdict can never be reused for bytes it did
 * not judge. The controller re-derives all four and refuses a verdict whose
 * binding does not match the artifact it is about to accept.
 */
export interface Verdict {
  readonly shotIds: readonly ShotId[];
  readonly artifactDigest: ArtifactDigest;
  /** Digest of the surrounding context supplied to the reviewer: neighbouring
   *  shots, narration, canon reference images. */
  readonly contextDigest: ArtifactDigest;
  readonly canonVersion: CanonVersion;
  readonly rubricVersion: RubricVersion;

  readonly status: "pass" | "reject" | "inconclusive";
  readonly checks: readonly DepartmentCheck[];

  /** Where the evaluated media sits inside the artifact, so a window verdict on
   *  a long cut can be attributed to real frames. */
  readonly evaluationOffsetFrames: number;
  readonly evaluationFrames: number;

  readonly evaluator: string;
  readonly evaluatorVersion: string;
  readonly costCents: number;
  readonly createdAt: string;
}

// ---------------------------------------------------------------------------
// State machine
// ---------------------------------------------------------------------------

/**
 * A shot's lifecycle. Transitions are applied by a pure reducer in
 * `@baklot/core/reducer`; nothing else may write shot state.
 *
 * `technical_pass` is deliberately between generation and review: a semantic review
 * call on a black or truncated file wastes money and can return a confident
 * wrong answer.
 */
export type ShotState =
  | "planned"
  | "submitted"        // paid call in flight, providerJobId persisted
  | "submission_unknown" // crashed between submit and ack: reconcile, never resubmit
  | "generated"        // bytes downloaded, digest verified, stored
  | "technical_pass"
  | "technical_fail"
  | "reviewing"
  | "accepted"         // all required departments pass
  | "rejected"         // at least one required department failed, repair pending
  | "exhausted"        // retry budget spent, awaiting human
  | "blocked";         // human said stop, or a fallback would violate the brief

export type SceneState = "pending" | "assembling" | "reviewing" | "accepted" | "rejected";

/**
 * The final human gate. `accepted` on every shot and scene is NOT approval.
 * Nothing may be exported or delivered without a CreativeApproval row naming a
 * human and the exact digest they approved.
 */
export interface CreativeApproval {
  readonly artifactDigest: ArtifactDigest;
  readonly approvedBy: string;
  readonly canonVersion: CanonVersion;
  readonly note: string;
  readonly approvedAt: string;
}

// ---------------------------------------------------------------------------
// Cost
// ---------------------------------------------------------------------------

/**
 * Spend control. Reservations are taken BEFORE a paid call and settled after.
 *
 * Admission rule, enforced atomically:
 *   settled + outstanding + proposed <= capCents
 *
 * An operation whose maximum cost cannot be bounded in advance may not be
 * admitted under a hard cap. Advertise an attempt cap for those instead of
 * pretending to a dollar guarantee.
 */
export interface CostReservation {
  readonly id: string;
  readonly shotId: ShotId | null;
  readonly kind: "generation" | "evaluation" | "speech" | "music" | "render" | "storage";
  readonly maxCents: number;
  readonly settledCents: number | null;
  readonly state: "reserved" | "settled" | "cancelled" | "unknown";
  readonly createdAt: string;
}

export interface SpendPolicy {
  readonly capCents: number;
  readonly maxGenerationAttemptsPerShot: number;
  readonly maxEvaluationsPerArtifact: number;
  /** Hard ceiling on paid operations for the whole run, independent of cost. */
  readonly maxOperations: number;
}

// ---------------------------------------------------------------------------
// Shot Conformance
// ---------------------------------------------------------------------------

export interface ShotConformanceRecord {
  readonly rawDigest: ArtifactDigest;
  readonly conformedDigest: ArtifactDigest;
  readonly observed: {
    readonly fps: number | null;
    readonly frames: number | null;
    readonly width?: number | null;
    readonly height?: number | null;
    readonly failures: readonly string[];
  };
  readonly conformedTo: {
    readonly fps: number;
    readonly frames: number;
    readonly width?: number;
    readonly height?: number;
  };
  readonly createdAt: string;
}
