/**
 * Ports. Every external capability the engine uses enters through one of these.
 *
 * Cut on CAPABILITY, not on vendor. There is no vendor-specific provider interface
 * and there never will be: adapters implement these, and the controller never
 * learns a vendor name beyond an opaque `id` used for routing and cost.
 */

import type {
  ArtifactDigest,
  Candidate,
  CanonVersion,
  CostReservation,
  DepartmentId,
  RubricPack,
  RubricVersion,
  ShotContract,
  ShotId,
  Verdict,
} from "./domain.ts";
import type { GateId } from "./measures.ts";
import type { Citation, GateArming } from "./gate-controls.ts";
import type { NativeSpeech, SpeechConflict, SpeechSpan } from "./speech.ts";

// ---------------------------------------------------------------------------
// Content-addressed store
// ---------------------------------------------------------------------------

export interface StoredArtifact {
  readonly digest: ArtifactDigest;
  readonly bytes: number;
  readonly mediaType: string;
  /** Absolute local path. Always a real file: a provider's expiring result URL
   *  is not storage, and an artifact is not complete until its bytes are here
   *  and its digest verified. */
  readonly path: string;
}

export interface ArtifactStore {
  put(source: Uint8Array | string, mediaType: string): Promise<StoredArtifact>;
  get(digest: ArtifactDigest): Promise<StoredArtifact | null>;
  /** Recompute the digest from bytes on disk. Used by the freshness guard, and
   *  by any assembler before it accepts a constituent. */
  verify(digest: ArtifactDigest): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Temporary provider inputs
// ---------------------------------------------------------------------------

/** A short-lived public URL used only to hand content-addressed bytes to a
 * provider that cannot accept bytes directly. The digest remains the identity;
 * the URL is transport and never durable storage. */
export interface HostedAsset {
  readonly digest: ArtifactDigest;
  readonly url: string;
  readonly expiresAt: string | null;
}

export interface TemporaryAssetHost {
  readonly id: string;
  publish(asset: StoredArtifact, filename: string): Promise<HostedAsset>;
}

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------

/**
 * A subject bound into a generation from several angles at once.
 *
 * `referenceImages` below is positional: index 0 is the first frame and index
 * 1 the last. It cannot express "here is the same object from the front, the
 * back and the edge", which is the conditioning a rigid product needs. Binding
 * one front view and letting the model infer the rest is the documented cause
 * of invented rear geometry and a cable port that moves between takes.
 *
 * Providers that cannot bind elements MUST refuse a request carrying them
 * rather than silently dropping the extra views, which is how this went
 * unnoticed previously.
 */
export interface BoundElement {
  /** Referenced in the prompt as `@name`. Generators supporting elements charge character overhead per mention. */
  readonly name: string;
  readonly description: string;
  /** Two to four stills of the same subject from different angles. */
  readonly images: readonly ArtifactDigest[];
  /** A 3 to 8 second rotation. The strongest available conditioning for a rigid object. */
  readonly video?: ArtifactDigest;
}

export class ElementsUnsupportedError extends Error {
  constructor(providerId: string) {
    super(
      `Provider '${providerId}' cannot bind multi-angle elements but the request supplies ` +
      `them. Dropping the extra views silently would leave the model guessing every ` +
      `hidden side of the product.`
    );
    this.name = "ElementsUnsupportedError";
  }
}

export interface GenerationRequest {
  readonly shot: ShotContract;
  readonly prompt: string;
  readonly negativePrompt: string | null;
  readonly referenceImages: readonly ArtifactDigest[];
  /**
   * Subjects bound from multiple angles. Providers supporting this MUST use it
   * in preference to inferring geometry; providers that do not MUST throw
   * `ElementsUnsupportedError` when it is non-empty.
   */
  readonly elements?: readonly BoundElement[];
  readonly frames: number;
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly seed: number | null;
  /** Opaque, model-specific. Included in the generation fingerprint verbatim. */
  readonly settings: Readonly<Record<string, string | number | boolean>>;
}

export interface Submission {
  /** Persist this BEFORE awaiting the result. Resume reconciles against it. */
  readonly providerJobId: string;
  /** Upper bound the provider commits to, in cents. `null` means unbounded,
   *  and the controller will refuse to admit it under a hard spend cap. */
  readonly maxCents: number | null;
}

export type GenerationOutcome =
  | { readonly kind: "ready"; readonly bytes: Uint8Array; readonly mediaType: string; readonly costCents: number }
  | { readonly kind: "pending" }
  | { readonly kind: "failed"; readonly reason: string; readonly retryable: boolean };

export interface VideoGenerator {
  readonly id: string;
  readonly models: readonly string[];
  /** Longest single shot this generator will produce, in seconds. The planner
   *  refuses to emit a shot contract longer than the chosen generator allows
   *  rather than discovering it at submit time. */
  maxShotSeconds(model: string): number;

  submit(model: string, req: GenerationRequest, idempotencyKey: string): Promise<Submission>;
  poll(providerJobId: string): Promise<GenerationOutcome>;
  cancel(providerJobId: string): Promise<void>;
}

export interface SpeechRequest {
  readonly text: string;
  readonly voiceId: string;
  readonly settings: Readonly<Record<string, string | number | boolean>>;
}

export interface SpeechGenerator {
  readonly id: string;
  synthesize(req: SpeechRequest): Promise<{ bytes: Uint8Array; mediaType: string; costCents: number }>;
}

export interface MusicRequest {
  readonly prompt: string;
  readonly seconds: number;
  readonly instrumental: boolean;
  /** Provider-specific model identity. Hosted callers must select it explicitly. */
  readonly model?: string;
}

export interface LipSyncRequest {
  readonly video: StoredArtifact;
  readonly audio: StoredArtifact;
  readonly mode: "lite" | "basic" | "pro";
  readonly settings: Readonly<Record<string, string | number | boolean>>;
}

export interface LipSyncGenerator {
  readonly id: string;
  submit(req: LipSyncRequest, idempotencyKey: string): Promise<Submission>;
  poll(providerJobId: string): Promise<GenerationOutcome>;
  cancel(providerJobId: string): Promise<void>;
}

export interface MusicGenerator {
  readonly id: string;
  compose(req: MusicRequest): Promise<{ bytes: Uint8Array; mediaType: string; costCents: number }>;
}

// ---------------------------------------------------------------------------
// Gates
// ---------------------------------------------------------------------------

/**
 * Deterministic, free, and run before every paid evaluation.
 *
 * Catches the defects that would otherwise be paid for twice: truncated
 * downloads, wrong duration, missing audio, black frames, wrong dimensions.
 * A model asked to judge a black file will sometimes answer confidently.
 */
export interface TechnicalReport {
  readonly digest: ArtifactDigest;
  readonly ok: boolean;
  readonly durationFrames: number | null;
  readonly fps: number | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly hasAudio: boolean;
  readonly meanLuma: number | null;
  /** Measured delivery loudness. Null when the artifact carries no audio or
   *  no loudness expectation was declared. */
  readonly loudness: LoudnessMeasurement | null;
  /** Named offenders, never a bare boolean. */
  readonly failures: readonly string[];
}

export interface TechnicalGate {
  inspect(digest: ArtifactDigest, expect: TechnicalExpectation): Promise<TechnicalReport>;
}

export interface TechnicalExpectation {
  readonly frames: number;
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly requireAudio: boolean;
  /** Some shots are legitimately dark or static. Intent decides, not a global
   *  threshold. */
  readonly allowStatic: boolean;
  readonly allowDark: boolean;
  /** A mix nobody measured is a mix nobody approved. When present, integrated
   *  loudness, loudness range, and true peak must land inside these bounds. */
  readonly loudness?: LoudnessExpectation | undefined;
}

/**
 * Delivery loudness envelope for a broadcast-adjacent spot.
 *
 * Derived by measuring the official Starlink Mini 30-second spot used as the
 * benchmark reference: -22.5 LUFS integrated, 3.0 LU range, -6.1 dBFS peak.
 * The first real commercial this engine produced shipped at -13.0 LUFS with a
 * 19.5 LU range and passed every other gate, which is why this exists.
 */
export const BROADCAST_DELIVERY_LOUDNESS: LoudnessExpectation = {
  targetLufs: -22.5,
  toleranceLu: 1.5,
  maxLoudnessRangeLu: 6,
  maxTruePeakDbfs: -3,
};

/** EBU R128 measurement of a delivery artifact. */
export interface LoudnessMeasurement {
  readonly integratedLufs: number;
  readonly loudnessRangeLu: number;
  readonly truePeakDbfs: number;
}

/**
 * Delivery loudness bounds. Derived from the reference a delivery must sit
 * beside, not from a number somebody liked.
 */
export interface LoudnessExpectation {
  readonly targetLufs: number;
  readonly toleranceLu: number;
  readonly maxLoudnessRangeLu: number;
  readonly maxTruePeakDbfs: number;
}

/**
 * The semantic gate for model-based video and audio quality verification.
 *
 * Contract obligations, all enforced by the controller and not by trust:
 *  - the returned Verdict's binding fields must match what was requested
 *  - a missing, malformed, timed-out, or `inconclusive` result is NEVER a pass
 *  - the reviewer sees the bytes that will ship, not the plan that made them
 */
export interface SemanticGateRequest {
  readonly artifactDigest: ArtifactDigest;
  readonly shotIds: readonly ShotId[];
  readonly departments: readonly DepartmentId[];
  readonly requiredVisible: readonly string[];
  readonly prohibited: readonly string[];
  readonly referenceImages: readonly ArtifactDigest[];
  readonly canonVersion: CanonVersion;
  readonly rubricVersion: RubricVersion;
  readonly pack?: RubricPack | string | undefined;
  /** Window into a longer artifact. Omit for whole-artifact review. */
  readonly window: { readonly offsetFrames: number; readonly frames: number } | null;
  readonly fps: number;
}

export interface SemanticGate {
  readonly id: string;
  readonly version: string;
  /** Shortest media this gate will accept, in seconds. Below it the caller must
   *  widen the window to include neighbours rather than pad the clip. */
  readonly minSeconds: number;
  readonly maxSeconds: number;
  readonly maxBytes: number;

  review(req: SemanticGateRequest): Promise<Verdict>;
}

export type SemanticReviewer = SemanticGate;

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------
export interface RemotionTechCalloutSpec {
  readonly kind: "tech_callout";
  readonly type?: "tech_callout" | undefined;
  readonly title: string;
  readonly subtitle: string;
  readonly metric: string;
  readonly coordinates: {
    readonly x: number;
    readonly y: number;
  };
  readonly icon?: string | undefined;
  readonly startFrame: number;
  readonly durationInFrames: number;
}

export interface RemotionTelemetryPillSpec {
  readonly kind: "telemetry_pill";
  readonly type?: "telemetry_pill" | undefined;
  readonly text: string;
  readonly status: "connected" | "searching";
  readonly pingMs?: number | undefined;
  readonly startFrame: number;
  readonly durationInFrames: number;
  readonly position?: "top-left" | "top-right" | undefined;
}

export interface RemotionLocationKickerSpec {
  readonly kind: "location_kicker";
  readonly type?: "location_kicker" | undefined;
  readonly locationName: string;
  readonly coordinatesText: string;
  readonly startFrame: number;
  readonly durationInFrames: number;
}

export interface RemotionEndCardSpec {
  readonly kind: "end_card";
  readonly type?: "end_card" | undefined;
  readonly headline: string;
  readonly subheadline: string;
  readonly productTagline: string;
  readonly ctaText: string;
  readonly startFrame: number;
  readonly durationInFrames: number;
}

/**
 * Brand-system overlays. These carry no HUD chrome and render the real vector
 * mark rather than retyping the brand name, which is what the brand gate checks.
 */
export interface RemotionBrandLowerThirdSpec {
  readonly kind: "brand_lower_third";
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly kicker?: string | undefined;
  readonly startFrame: number;
  readonly durationInFrames: number;
}

export interface RemotionBrandStatChipSpec {
  readonly kind: "brand_stat_chip";
  readonly value: string | number;
  readonly unit: string;
  readonly label?: string | undefined;
  readonly position?: "top-left" | "top-right" | "bottom-left" | "bottom-right" | undefined;
  readonly startFrame: number;
  readonly durationInFrames: number;
}

export interface RemotionBrandEndCardSpec {
  readonly kind: "brand_end_card";
  readonly tagline?: string | undefined;
  readonly ctaText?: string | undefined;
  readonly subtext?: string | undefined;
  readonly startFrame: number;
  readonly durationInFrames: number;
}

/**
 * Hand-lettered title for a period theatrical short, laid over the painting.
 *
 * The copy is burned in verbatim. The lettering rides above an optional iris,
 * so it stays readable as the picture irises in from black or out to it.
 * Every color comes from the production's own palette.
 */
export interface RemotionPeriodTitleSpec {
  readonly kind: "period_title";
  /** Burned-in copy, verbatim. */
  readonly text: string;
  /**
   * "stacked" letters a short leading word ("The") small above the rest, the
   * title-card convention; "line" letters the copy on one line.
   */
  readonly layout: "stacked" | "line";
  /** Centre of the lettering block, in composition pixels. */
  readonly center: { readonly x: number; readonly y: number };
  /** Font size of the main lettering, in composition pixels. */
  readonly sizePx: number;
  readonly palette: {
    /** Fill of the main lettering. */
    readonly fill: string;
    /** Fill of a stacked leading word. */
    readonly leadFill: string;
    /** Outline on every letter. */
    readonly ink: string;
    /** Offset block shadow behind the letters. */
    readonly shadow: string;
  };
  readonly startFrame: number;
  readonly durationInFrames: number;
  /** Frames to dissolve the lettering on. 0 = present from the first frame. */
  readonly dissolveInFrames: number;
  /** Frames to dissolve the lettering off. 0 = present to the last frame. */
  readonly dissolveOutFrames: number;
  /**
   * Iris on the picture beneath the lettering. Radius keyframes are relative
   * to the title's start frame and interpolate with an ease in and out; a
   * radius past the farthest frame corner leaves the picture uncovered.
   */
  readonly iris?: {
    readonly center: { readonly x: number; readonly y: number };
    readonly keys: readonly { readonly frame: number; readonly radiusPx: number }[];
  } | undefined;
}

export type RemotionGraphicSpec =
  | RemotionTechCalloutSpec
  | RemotionTelemetryPillSpec
  | RemotionLocationKickerSpec
  | RemotionEndCardSpec
  | RemotionBrandLowerThirdSpec
  | RemotionBrandStatChipSpec
  | RemotionBrandEndCardSpec
  | RemotionPeriodTitleSpec;

/**
 * A bed under a stretch of the cut (wind, birdsong, room tone), by artifact
 * digest. The assembler verifies and stages it like every other constituent.
 */
export interface AssemblyBedPlacement {
  readonly id: string;
  readonly digest: ArtifactDigest;
  readonly startFrame: number;
  readonly durationInFrames: number;
  readonly volume?: number | undefined;
  readonly fadeInFrames?: number | undefined;
  readonly fadeOutFrames?: number | undefined;
}

/** A one-shot effect, by artifact digest, played from its trigger frame. */
export interface AssemblyEffectPlacement {
  readonly id: string;
  readonly digest: ArtifactDigest;
  readonly triggerFrame: number;
  /** Cut the effect after this many frames. Omit to play the whole file. */
  readonly durationInFrames?: number | undefined;
  readonly volume?: number | undefined;
}

/** A stretch of the cut, in timeline frames, where quiet is a decision rather than a defect. */
export interface IntentionalSilence {
  readonly startFrame: number;
  /** Exclusive. */
  readonly endFrame: number;
  /** Why the quiet is wanted; a declaration with no reason is refused. */
  readonly reason: string;
}

export type AssemblyShot =
  | {
    /** Existing accepted video constituent. Omitted only for legacy callers and resolves to media. */
    readonly renderKind?: "media" | undefined;
    readonly shotId: ShotId;
    readonly digest: ArtifactDigest;
    readonly inFrame: number;
    readonly outFrame: number;
    readonly nativeSpeech?: NativeSpeech | undefined;
  }
  | {
    /** A registered deterministic Remotion composition, rendered directly into the cut. */
    readonly renderKind: "composed";
    readonly shotId: ShotId;
    readonly compositionId: string;
    readonly props: unknown;
    readonly durationInFrames: number;
    readonly digest?: ArtifactDigest | undefined;
  };

export interface AssemblyRequest {
  readonly productionId: string;
  /**
   * Ordered, already-accepted constituents. Media shots MUST be re-verified
   * against the artifact store. Composed shots are checked against the
   * statically bundled Remotion registry before any bundle is written.
   */
  readonly shots: readonly AssemblyShot[];
  readonly narration: readonly {
    readonly digest: ArtifactDigest;
    readonly startFrame: number;
    readonly cueId?: string | undefined;
    readonly speakerId?: string | undefined;
    readonly text?: string | undefined;
    /** Music level while this cue speaks. Omit for the request's ducked level. */
    readonly duckTo?: number | undefined;
    /** Volume scaling for this cue. Default 1. */
    readonly volume?: number | undefined;
  }[];
  readonly music: ArtifactDigest | null;
  /** Music level between lines. Default 0.3. */
  readonly musicVolume?: number | undefined;
  /** Music level under a line that sets no level of its own. Default 0.12. */
  readonly musicDuckedVolume?: number | undefined;
  readonly captionsDigest: ArtifactDigest | null;
  readonly ambientBeds?: readonly AssemblyBedPlacement[];
  readonly soundEffects?: readonly AssemblyEffectPlacement[];
  readonly graphics?: readonly RemotionGraphicSpec[] | undefined;
  /** Frames over which picture and mix resolve at the tail, so the cut ends rather than stops. */
  readonly resolveFrames?: number | undefined;
  /** 0 when the score composes its own ending and must not be faded. */
  readonly musicResolveFrames?: number | undefined;
  /**
   * Quiet the production wants on purpose (a beat before a punchline, a score
   * that drops out under a whisper). The audio cohesion gate holds the bed to
   * no 0.25 s below -45 dB everywhere else; each declared stretch needs a reason.
   */
  readonly intentionalSilences?: readonly IntentionalSilence[] | undefined;
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly provenance?: Record<string, unknown> | undefined;
}

export interface TimelineBundleReference {
  readonly contentDigest: ArtifactDigest;
  readonly archiveDigest: ArtifactDigest;
  readonly directory: string;
}
export type AssemblyOutcome =
  | {
    readonly kind: "rendered";
    readonly digest: ArtifactDigest;
    readonly frames: number;
    readonly speech: readonly SpeechSpan[];
    readonly shotBoundaries: readonly number[];
    /** Head and tail frames over which the bed deliberately arrives and settles. */
    readonly cadence: { readonly establishFrames: number; readonly resolveFrames: number };
    /** The clean composite before post steps, when the assembler was asked to keep it. */
    readonly composite?: ArtifactDigest | undefined;
    readonly timelineBundle?: TimelineBundleReference | undefined;
  }
  | { readonly kind: "incomplete"; readonly missing: readonly ShotId[]; readonly stale: readonly ShotId[] }
  | { readonly kind: "talk_over"; readonly conflicts: readonly SpeechConflict[] };

export interface Assembler {
  readonly id: string;
  assemble(req: AssemblyRequest): Promise<AssemblyOutcome>;
}


// ---------------------------------------------------------------------------
// Video Conformance
// ---------------------------------------------------------------------------

export interface ConformanceTarget {
  readonly fps: number;
  readonly frames: number;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
}

export interface VideoConformerRequest {
  readonly rawArtifact: StoredArtifact;
  readonly target: ConformanceTarget;
  readonly failures: readonly string[];
}

export interface VideoConformer {
  readonly id: string;
  conform(req: VideoConformerRequest): Promise<StoredArtifact>;
}
// ---------------------------------------------------------------------------
// Gates and spend
// ---------------------------------------------------------------------------

export interface SpendPort {
  reserve(kind: CostReservation["kind"], maxCents: number, label: string): { readonly id: string } | null; // null = refused under the cap
  settle(id: string, cents: number): void;
  release(id: string): void;
}

export type ShotGateStatus = "pass" | "fail" | "unarmed" | "env_blocked" | "not_run";

export interface ShotGateOutcome {
  readonly gate: GateId;
  readonly status: ShotGateStatus;
  readonly decides: boolean; // false = advisory, recorded only
  readonly causes: readonly string[];
  readonly failures: readonly string[];
  readonly citations: readonly Citation[];
  readonly configDigest: ArtifactDigest | null;
  readonly reportDigest: ArtifactDigest | null;
  readonly costCents: number | null;
  readonly verdict?: Verdict | undefined;
}

export interface ShotGateReport {
  readonly shotId: ShotId;
  readonly artifactDigest: ArtifactDigest;
  readonly measuresDigest: ArtifactDigest;
  readonly window: {
    readonly fromFrame: number;
    readonly toFrame: number;
  } | null;
  readonly decision: "accepted" | "rejected" | "held";
  readonly outcomes: readonly ShotGateOutcome[];
  readonly arming: readonly GateArming[];
  readonly corrections: readonly string[];
  readonly reviewStripDigest: ArtifactDigest;
  readonly costCents: number | null;
  readonly holdReasons?: readonly string[] | undefined;
}

export interface PlateCheck {
  readonly shotId: ShotId;
  readonly decision: "pass" | "fail" | "held" | "not_applicable";
  readonly outcomes: readonly ShotGateOutcome[];
  readonly costCents: number | null;
}

export interface GateRunContext {
  readonly runId: string;
  readonly fps: number;
  readonly spend: SpendPort;
  readonly canonVersion?: CanonVersion | undefined;
  readonly rubricVersion?: RubricVersion | undefined;
  readonly referenceImages?: readonly ArtifactDigest[] | undefined;
}

export interface CutWindow {
  readonly contract: ShotContract;
  readonly sourceDigest: ArtifactDigest;
  readonly fromFrame: number;
  readonly toFrame: number;
  readonly sourceFromFrame: number;
}

export interface ShotGateRunner {
  readonly id: string;
  checkPlates(req: GenerationRequest, ctx: GateRunContext): Promise<PlateCheck>; // referenceImages[0] first, [1] last (ports.ts:69-70)
  inspectShot(contract: ShotContract, artifact: StoredArtifact, ctx: GateRunContext): Promise<ShotGateReport>;
  inspectCut(
    cut: {
      readonly artifact: ArtifactDigest;
      readonly graphicsFree: StoredArtifact | null;
      readonly graphics: readonly { readonly startFrame: number; readonly durationInFrames: number }[];
      readonly windows: readonly CutWindow[];
    },
    ctx: GateRunContext,
  ): Promise<readonly ShotGateReport[]>;
  getRequiredCredentialsForShot?(
    contract: ShotContract,
    options?: { readonly hasReferenceImages?: boolean }
  ): Array<{ readonly gate: GateId | string; readonly credential: string }>;
}

// ---------------------------------------------------------------------------
// Candidate helpers
// ---------------------------------------------------------------------------

export type { Candidate };
