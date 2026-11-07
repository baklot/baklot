import type { ArtifactDigest, DepartmentId } from "./domain.ts";
import type {
  ClaimKind,
  ContinuityTrack,
  EyeExpectation,
  GateId,
  Medium,
  OrbitExpectation,
} from "./measures.ts";
import type { SpendPort, TechnicalExpectation } from "./ports.ts";

export type ControlKind =
  | ClaimKind
  | "rendering"
  | "text"
  | "camera"
  | "motion"
  | "continuity"
  | "technical"
  | "plate";

export type ControlProvenance = "real" | "fixture";

export type ControlCadence =
  | { readonly kind: "on_config_change" }
  | { readonly kind: "max_age_hours"; readonly hours: number };

export type GateControlInput =
  | { readonly gate: "state_sequence"; readonly renderStyle: string; readonly tracks: readonly ContinuityTrack[]; readonly stride: number }
  | { readonly gate: "dissolve"; readonly renderStyle: string; readonly tracks: readonly ContinuityTrack[] }
  | { readonly gate: "eye_state"; readonly renderStyle: string; readonly tracks: readonly ContinuityTrack[]; readonly eyes: EyeExpectation }
  | { readonly gate: "orbit_motion"; readonly orbit: OrbitExpectation }
  | { readonly gate: "plate_state"; readonly renderStyle: string; readonly tracks: readonly ContinuityTrack[]; readonly position: "first" | "last" }
  | { readonly gate: "text_integrity"; readonly frames: readonly number[] }
  | { readonly gate: "camera_stability" }
  | { readonly gate: "motion_presence" }
  | { readonly gate: "shot_continuity" }
  | { readonly gate: "technical"; readonly expect: TechnicalExpectation }
  | { readonly gate: "semantic"; readonly departments: readonly DepartmentId[]; readonly requiredVisible: readonly string[]; readonly prohibited: readonly string[] };

export interface Citation {
  readonly subject: string | null;
  readonly frame: number | null;
}

export interface GateControl {
  readonly id: string;
  readonly gate: Exclude<GateId, "human">;
  readonly kind: ControlKind;
  readonly medium: Medium;
  readonly expect: "pass" | "fail";
  readonly provenance: ControlProvenance;
  readonly clip: {
    readonly digest: ArtifactDigest;
    readonly store: string; // store = "./.backlot/<store>"
  };
  readonly window: {
    readonly fromFrame: number;
    readonly toFrame: number;
  } | null;
  readonly input: GateControlInput;
  /** Expected fail only; checked structurally (subject equality, frame inside range), never by wording. */
  readonly mustCite?: {
    readonly subject: string | null;
    readonly fromFrame: number | null;
    readonly toFrame: number | null;
  } | null | undefined;
  readonly label: {
    readonly by: string;
    readonly at: string;
    readonly evidence: string;
  };
}

export interface GateControlRun {
  readonly controlId: string;
  readonly configDigest: ArtifactDigest;
  readonly verdict: "pass" | "fail" | "env_blocked";
  readonly citations: readonly Citation[];
  readonly matched: boolean;
  readonly reportDigest: ArtifactDigest;
  readonly costCents: number | null;
  readonly at: string;
}

export interface GateArming {
  readonly gate: GateId;
  readonly kind: ControlKind;
  readonly medium: Medium;
  readonly configDigest: ArtifactDigest;
  readonly status: "armed" | "unarmed" | "env_blocked";
  readonly runs: readonly GateControlRun[];
  readonly reason: string;
}

export interface ArmingPolicy {
  readonly requireProvenance: ControlProvenance; // production "real", path "fixture"
}

export interface ControlRunContext {
  readonly resolve: (clip: GateControl["clip"]) => Promise<string | null>;
  readonly spend: SpendPort;
  readonly put: (bytes: Uint8Array, mediaType: string) => Promise<ArtifactDigest>;
}

export interface GateControlExecutor {
  readonly gate: Exclude<GateId, "human">;
  readonly cadence: ControlCadence;
  configDigest(): Promise<ArtifactDigest>; // sha256 of {gate, implementation source digests, thresholds, endpoint, model, promptTemplateDigest}
  run(
    control: GateControl,
    ctx: ControlRunContext,
  ): Promise<Pick<GateControlRun, "verdict" | "citations" | "reportDigest" | "costCents">>;
}
