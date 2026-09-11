/**
 * Backlot station and pipeline schema definitions.
 *
 * Station ordering is the methodology's invariant.
 * The six stations are ordered and required: frame, specify, shape, build, prove, harden.
 * Ordering is sequenced strictly by the cost of discovering a defect late, so it
 * belongs in code rather than in a configuration file that could reorder it.
 *
 * Catching a misjudged premise at Frame costs minutes of discussion; discovering
 * that visual identity drifts after rendering shots requires reshooting sequences.
 */

export const ORDERED_STATION_SLUGS = [
  "frame",
  "specify",
  "shape",
  "build",
  "prove",
  "harden",
] as const;

export type StationSlug = (typeof ORDERED_STATION_SLUGS)[number];

export function isStationSlug(value: string): value is StationSlug {
  return (ORDERED_STATION_SLUGS as readonly string[]).includes(value);
}

/**
 * Specification for an individual station in the pipeline.
 */
export interface StationSpec {
  /** Machine identifier for the station, strictly matching the ordered slugs */
  readonly slug: StationSlug;
  /** Human-readable station label (e.g. "The Brief", "Verification") */
  readonly label: string;
  /** Purpose and responsibility of the station */
  readonly description: string;
  /** Risk class eliminated by this station (e.g. "making-the-wrong-thing") */
  readonly kills: string;
  /** Artifact filename locked by this station upon completion */
  readonly lockedArtifact: string;
  /** Input artifact filenames required before this station may begin */
  readonly inputs: readonly string[];
  /** Explorer role names assigned to preliminary investigation */
  readonly explorers: readonly string[];
  /** Worker role names forming the pass loop (make, challenge, resolve) */
  readonly workers: readonly string[];
  /** Reviewer role names auditing station output */
  readonly reviewers: readonly string[];
  /** Quality gate verbs required by this station's units (e.g. "technical", "review") */
  readonly gates: readonly string[];
  /** Full prose specification body from STATION.md */
  readonly body?: string | undefined;
}

/**
 * Guidance on what constitutes a single unit of work at different production scales.
 */
export interface ScaleGuidance {
  /** 30s to 90s commercial spot (unit is Shot) */
  readonly spot: string;
  /** 10m to 30m episodic series (unit is Scene) */
  readonly episode: string;
  /** 60m to 120m cinematic feature (unit is Sequence) */
  readonly feature: string;
}

/**
 * Specification for a complete production pipeline (factory).
 */
export interface PipelineSpec {
  /** Factory identifier (e.g. "film") */
  readonly id: string;
  /** Narrative description of the pipeline's purpose */
  readonly description: string;
  /** The six ordered stations (frame, specify, shape, build, prove, harden) */
  readonly stations: readonly StationSpec[];
  /** Default rubric pack identifier for semantic evaluation (e.g. "film") */
  readonly defaultRubricPack: string;
  /** Scale guidance defining unit boundaries across spot, episode, and feature */
  readonly scaleGuidance: ScaleGuidance;
}

/**
 * Validation result for the pass loop invariant.
 * A station must declare at least three workers forming make, challenge, resolve,
 * with resolve terminal.
 */
export interface PassLoopValidation {
  readonly valid: boolean;
  readonly reason?: string | undefined;
  readonly make?: string | undefined;
  readonly challenge?: string | undefined;
  readonly resolve?: string | undefined;
}

/**
 * Validates the pass loop invariant for a station's declared workers.
 *
 * The pass loop is an invariant: a station must declare at least three workers
 * forming make, challenge, resolve, with resolve terminal.
 */
export function validatePassLoop(
  workers: readonly string[],
  terminalWorkerDeclared = true
): PassLoopValidation {
  if (workers.length < 3) {
    const list = workers.length > 0 ? workers.join(", ") : "none";
    return {
      valid: false,
      reason: `Station must declare at least 3 workers forming make, challenge, resolve with resolve terminal (found ${workers.length}: ${list})`,
    };
  }

  const make = workers[0];
  const challenge = workers[1];
  const resolve = workers[workers.length - 1];

  if (!terminalWorkerDeclared) {
    return {
      valid: false,
      reason: `Terminal worker '${resolve}' must be marked terminal`,
      make,
      challenge,
      resolve,
    };
  }

  return {
    valid: true,
    make,
    challenge,
    resolve,
  };
}
