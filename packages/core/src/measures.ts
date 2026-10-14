import { createHash } from "node:crypto";
import type { ArtifactDigest, DepartmentId } from "./domain.ts";

export type Medium = "cel_animation" | "photoreal";
export type Side = "left" | "right" | "top" | "bottom";
export type ClaimKind = "presence" | "state" | "action" | "path" | "circling" | "look";

export type GateId =
  | "technical"
  | "motion_presence"
  | "shot_continuity"
  | "camera_stability"
  | "text_integrity"
  | "state_sequence"
  | "dissolve"
  | "eye_state"
  | "orbit_motion"
  | "plate_state"
  | "semantic"
  | "human";

/** Which requiredVisible kinds a gate can decide. The planning gate reads only this. */
export const GATE_MEASURES: Readonly<Record<GateId, readonly ClaimKind[]>> = {
  technical: [],
  motion_presence: [],
  shot_continuity: [],
  camera_stability: [],
  text_integrity: [],
  dissolve: [],
  plate_state: [],
  state_sequence: ["presence", "state", "action", "path"],
  eye_state: ["state"],
  orbit_motion: ["circling"],
  semantic: ["look"],
  human: ["look"],
};

export const UNCONTROLLED_GATES: readonly GateId[] = ["human"];

export interface NormalizedRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface HiddenRange {
  readonly artifactDigest: ArtifactDigest; // never carries to other bytes
  readonly fromFrame: number;
  readonly toFrame: number; // inclusive, that artifact's frames
  readonly reason: string;
  readonly verifiedBy: string;
  readonly evidence: string;
}

export interface ContinuityTrack {
  readonly subject: string; // as named to the vision model
  readonly element?: string | undefined; // bound element name
  readonly canonKey?: string | undefined; // canon ref key
  readonly states: readonly [string, ...string[]]; // [start, ..., end]; one entry = holds
  readonly motion: "travels" | "held"; // travels: motion_blur is clean; held: any smear is a defect
  readonly enters?: Side | undefined; // states[0] is off-screen
  readonly exits?: Side | undefined; // states.at(-1) is off-screen
  readonly minReversals?: number | undefined; // horizontal box-centre reversals (zigzag)
  readonly observed?: "throughout" | { readonly forAtLeastFrames: number } | undefined; // single-state tracks only, required there
  readonly hidden?: readonly HiddenRange[] | undefined;
}

export interface EyeWindow {
  readonly fromFrame: number;
  readonly toFrame: number;
  readonly openEyes: 0 | 1 | 2 | 3;
}

export interface EyeExpectation {
  readonly subject: string;
  readonly windows: readonly EyeWindow[];
  readonly samplesPerWindow: number;
}

export interface OrbitExpectation {
  readonly subjects: string;
  readonly region: NormalizedRect;
  readonly polarity: "dark" | "light";
  readonly minTracks: number;
  readonly minDegrees: number;
  readonly maxStationaryFraction: number;
  readonly minBlobArea: number;
  readonly minTrackFraction: number;
}

export type MeasuredBy =
  | { readonly gate: "state_sequence"; readonly subject: string }
  | { readonly gate: "eye_state"; readonly subject: string }
  | { readonly gate: "orbit_motion" }
  | { readonly gate: "semantic"; readonly department: DepartmentId }
  | { readonly gate: "human" };

export interface VisibleClause {
  readonly clause: string;
  readonly kind: ClaimKind;
  readonly measuredBy: readonly [MeasuredBy, ...MeasuredBy[]];
}

export interface ShotMeasures {
  readonly medium: Medium;
  readonly renderStyle: string;
  readonly forbidText: boolean;
  readonly clauses: readonly VisibleClause[];
  readonly tracks: readonly ContinuityTrack[];
  readonly eyes?: EyeExpectation | undefined;
  readonly orbit?: OrbitExpectation | undefined;
}

export class MeasuresError extends Error {
  constructor(
    readonly field: string,
    readonly reason: string,
  ) {
    super(`${field}: ${reason}`);
    this.name = "MeasuresError";
  }
}

const VALID_MEDIUMS: Record<Medium, true> = {
  cel_animation: true,
  photoreal: true,
};
const VALID_SIDES: Record<Side, true> = {
  left: true,
  right: true,
  top: true,
  bottom: true,
};
const VALID_CLAIM_KINDS: Record<ClaimKind, true> = {
  presence: true,
  state: true,
  action: true,
  path: true,
  circling: true,
  look: true,
};

export function parseShotMeasures(raw: unknown, where: string): ShotMeasures {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new MeasuresError(where, "expected an object");
  }
  const rawObj = raw as Record<string, unknown>;

  // medium
  if (typeof rawObj.medium !== "string" || !VALID_MEDIUMS[rawObj.medium as Medium]) {
    throw new MeasuresError(`${where}.medium`, "missing or invalid medium");
  }
  const medium = rawObj.medium as Medium;

  // renderStyle
  if (typeof rawObj.renderStyle !== "string" || rawObj.renderStyle.trim().length === 0) {
    throw new MeasuresError(`${where}.renderStyle`, "missing or empty renderStyle");
  }
  const renderStyle = rawObj.renderStyle;

  // forbidText
  if (typeof rawObj.forbidText !== "boolean") {
    throw new MeasuresError(`${where}.forbidText`, "missing or invalid forbidText, expected boolean");
  }
  const forbidText = rawObj.forbidText;

  // clauses
  if (!Array.isArray(rawObj.clauses)) {
    throw new MeasuresError(`${where}.clauses`, "missing or invalid clauses, expected array");
  }
  const clauses: VisibleClause[] = [];
  for (let i = 0; i < rawObj.clauses.length; i++) {
    const c = rawObj.clauses[i];
    const cWhere = `${where}.clauses[${i}]`;
    if (typeof c !== "object" || c === null || Array.isArray(c)) {
      throw new MeasuresError(cWhere, "expected an object");
    }
    const cObj = c as Record<string, unknown>;
    if (typeof cObj.clause !== "string" || cObj.clause.trim().length === 0) {
      throw new MeasuresError(`${cWhere}.clause`, "missing or empty clause");
    }
    if (typeof cObj.kind !== "string" || !VALID_CLAIM_KINDS[cObj.kind as ClaimKind]) {
      throw new MeasuresError(`${cWhere}.kind`, `invalid claim kind ${String(cObj.kind)}`);
    }
    const kind = cObj.kind as ClaimKind;

    if (!Array.isArray(cObj.measuredBy) || cObj.measuredBy.length === 0) {
      throw new MeasuresError(`${cWhere}.measuredBy`, "clause with empty measuredBy");
    }

    const measuredByList: MeasuredBy[] = [];
    for (let j = 0; j < cObj.measuredBy.length; j++) {
      const mb = cObj.measuredBy[j];
      const mbWhere = `${cWhere}.measuredBy[${j}]`;
      if (typeof mb !== "object" || mb === null || Array.isArray(mb)) {
        throw new MeasuresError(mbWhere, "expected an object");
      }
      const mbObj = mb as Record<string, unknown>;
      if (typeof mbObj.gate !== "string") {
        throw new MeasuresError(`${mbWhere}.gate`, "missing gate");
      }
      if (mbObj.gate === "state_sequence") {
        if (typeof mbObj.subject !== "string" || mbObj.subject.trim().length === 0) {
          throw new MeasuresError(`${mbWhere}.subject`, "state_sequence binding requires a subject");
        }
        measuredByList.push({ gate: "state_sequence", subject: mbObj.subject });
      } else if (mbObj.gate === "eye_state") {
        if (typeof mbObj.subject !== "string" || mbObj.subject.trim().length === 0) {
          throw new MeasuresError(`${mbWhere}.subject`, "eye_state binding requires a subject");
        }
        measuredByList.push({ gate: "eye_state", subject: mbObj.subject });
      } else if (mbObj.gate === "orbit_motion") {
        measuredByList.push({ gate: "orbit_motion" });
      } else if (mbObj.gate === "semantic") {
        if (typeof mbObj.department !== "string" || mbObj.department.trim().length === 0) {
          throw new MeasuresError(`${mbWhere}.department`, "semantic binding requires a department");
        }
        measuredByList.push({ gate: "semantic", department: mbObj.department as DepartmentId });
      } else if (mbObj.gate === "human") {
        measuredByList.push({ gate: "human" });
      } else {
        throw new MeasuresError(`${mbWhere}.gate`, `unsupported gate ${String(mbObj.gate)}`);
      }
    }

    const firstMeasuredBy = measuredByList[0];
    if (!firstMeasuredBy) {
      throw new MeasuresError(`${cWhere}.measuredBy`, "clause with empty measuredBy");
    }
    const measuredByTuple: readonly [MeasuredBy, ...MeasuredBy[]] = [
      firstMeasuredBy,
      ...measuredByList.slice(1),
    ];
    clauses.push({
      clause: cObj.clause,
      kind,
      measuredBy: measuredByTuple,
    });
  }

  // tracks
  if (!Array.isArray(rawObj.tracks)) {
    throw new MeasuresError(`${where}.tracks`, "missing or invalid tracks, expected array");
  }
  const tracks: ContinuityTrack[] = [];
  for (let i = 0; i < rawObj.tracks.length; i++) {
    const t = rawObj.tracks[i];
    const tWhere = `${where}.tracks[${i}]`;
    if (typeof t !== "object" || t === null || Array.isArray(t)) {
      throw new MeasuresError(tWhere, "expected an object");
    }
    const tObj = t as Record<string, unknown>;
    if (typeof tObj.subject !== "string" || tObj.subject.trim().length === 0) {
      throw new MeasuresError(`${tWhere}.subject`, "missing or empty subject");
    }

    if (!Array.isArray(tObj.states) || tObj.states.length === 0) {
      throw new MeasuresError(`${tWhere}.states`, "empty states");
    }
    const firstState = tObj.states[0];
    if (typeof firstState !== "string" || firstState.trim().length === 0) {
      throw new MeasuresError(`${tWhere}.states[0]`, "state must be a non-empty string");
    }
    const restStates: string[] = [];
    for (let sIdx = 1; sIdx < tObj.states.length; sIdx++) {
      const st = tObj.states[sIdx];
      if (typeof st !== "string" || st.trim().length === 0) {
        throw new MeasuresError(`${tWhere}.states[${sIdx}]`, "state must be a non-empty string");
      }
      restStates.push(st);
    }
    const states: readonly [string, ...string[]] = [firstState, ...restStates];

    if (tObj.motion !== "travels" && tObj.motion !== "held") {
      throw new MeasuresError(`${tWhere}.motion`, "invalid motion, expected 'travels' | 'held'");
    }

    if (tObj.enters !== undefined && (typeof tObj.enters !== "string" || !VALID_SIDES[tObj.enters as Side])) {
      throw new MeasuresError(`${tWhere}.enters`, `invalid enters side ${String(tObj.enters)}`);
    }
    if (tObj.exits !== undefined && (typeof tObj.exits !== "string" || !VALID_SIDES[tObj.exits as Side])) {
      throw new MeasuresError(`${tWhere}.exits`, `invalid exits side ${String(tObj.exits)}`);
    }

    // Single-state track rules:
    // - observed is required
    // - enters is prohibited
    // - exits is prohibited
    if (states.length === 1) {
      if (tObj.observed === undefined) {
        throw new MeasuresError(`${tWhere}.observed`, "single-state track requires observed");
      }
      if (tObj.enters !== undefined) {
        throw new MeasuresError(`${tWhere}.enters`, "enters on a one-state track");
      }
      if (tObj.exits !== undefined) {
        throw new MeasuresError(`${tWhere}.exits`, "exits on a one-state track");
      }
    } else {
      // Multi-state track rules:
      // - observed is prohibited
      if (tObj.observed !== undefined) {
        throw new MeasuresError(`${tWhere}.observed`, "observed is present on a multi-state track");
      }
    }

    let parsedObserved: ContinuityTrack["observed"] = undefined;
    if (tObj.observed !== undefined) {
      if (tObj.observed === "throughout") {
        parsedObserved = "throughout";
      } else if (typeof tObj.observed === "object" && tObj.observed !== null && !Array.isArray(tObj.observed)) {
        const obsObj = tObj.observed as Record<string, unknown>;
        if (typeof obsObj.forAtLeastFrames !== "number" || obsObj.forAtLeastFrames <= 0) {
          throw new MeasuresError(`${tWhere}.observed.forAtLeastFrames`, "expected positive number");
        }
        parsedObserved = { forAtLeastFrames: obsObj.forAtLeastFrames };
      } else {
        throw new MeasuresError(`${tWhere}.observed`, "invalid observed value");
      }
    }

    let parsedHidden: HiddenRange[] | undefined = undefined;
    if (tObj.hidden !== undefined) {
      if (!Array.isArray(tObj.hidden)) {
        throw new MeasuresError(`${tWhere}.hidden`, "expected array of hidden ranges");
      }
      parsedHidden = [];
      for (let hIdx = 0; hIdx < tObj.hidden.length; hIdx++) {
        const h = tObj.hidden[hIdx];
        const hWhere = `${tWhere}.hidden[${hIdx}]`;
        if (typeof h !== "object" || h === null || Array.isArray(h)) {
          throw new MeasuresError(hWhere, "expected an object");
        }
        const hObj = h as Record<string, unknown>;
        if (typeof hObj.artifactDigest !== "string" || hObj.artifactDigest.trim().length === 0) {
          throw new MeasuresError(`${hWhere}.artifactDigest`, "missing artifactDigest on hidden range");
        }
        if (typeof hObj.fromFrame !== "number" || !Number.isInteger(hObj.fromFrame) || hObj.fromFrame < 0) {
          throw new MeasuresError(`${hWhere}.fromFrame`, "expected non-negative integer");
        }
        if (typeof hObj.toFrame !== "number" || !Number.isInteger(hObj.toFrame) || hObj.toFrame < hObj.fromFrame) {
          throw new MeasuresError(`${hWhere}.toFrame`, "expected integer >= fromFrame");
        }
        if (typeof hObj.reason !== "string" || hObj.reason.trim().length === 0) {
          throw new MeasuresError(`${hWhere}.reason`, "missing reason");
        }
        if (typeof hObj.verifiedBy !== "string" || hObj.verifiedBy.trim().length === 0) {
          throw new MeasuresError(`${hWhere}.verifiedBy`, "missing verifiedBy");
        }
        if (typeof hObj.evidence !== "string" || hObj.evidence.trim().length === 0) {
          throw new MeasuresError(`${hWhere}.evidence`, "missing evidence");
        }
        parsedHidden.push({
          artifactDigest: hObj.artifactDigest as ArtifactDigest,
          fromFrame: hObj.fromFrame,
          toFrame: hObj.toFrame,
          reason: hObj.reason,
          verifiedBy: hObj.verifiedBy,
          evidence: hObj.evidence,
        });
      }
    }

    if (tObj.minReversals !== undefined && (typeof tObj.minReversals !== "number" || tObj.minReversals < 0)) {
      throw new MeasuresError(`${tWhere}.minReversals`, "expected non-negative number");
    }

    tracks.push({
      subject: tObj.subject,
      ...(typeof tObj.element === "string" ? { element: tObj.element } : {}),
      ...(typeof tObj.canonKey === "string" ? { canonKey: tObj.canonKey } : {}),
      states,
      motion: tObj.motion as "travels" | "held",
      ...(tObj.enters ? { enters: tObj.enters as Side } : {}),
      ...(tObj.exits ? { exits: tObj.exits as Side } : {}),
      ...(tObj.minReversals !== undefined ? { minReversals: tObj.minReversals } : {}),
      ...(parsedObserved !== undefined ? { observed: parsedObserved } : {}),
      ...(parsedHidden !== undefined ? { hidden: parsedHidden } : {}),
    });
  }

  // eyes
  let eyes: EyeExpectation | undefined = undefined;
  if (rawObj.eyes !== undefined) {
    const e = rawObj.eyes;
    const eWhere = `${where}.eyes`;
    if (typeof e !== "object" || e === null || Array.isArray(e)) {
      throw new MeasuresError(eWhere, "expected an object");
    }
    const eObj = e as Record<string, unknown>;
    if (typeof eObj.subject !== "string" || eObj.subject.trim().length === 0) {
      throw new MeasuresError(`${eWhere}.subject`, "missing or empty subject");
    }
    if (!Array.isArray(eObj.windows)) {
      throw new MeasuresError(`${eWhere}.windows`, "expected array of windows");
    }
    const windows: EyeWindow[] = [];
    for (let wIdx = 0; wIdx < eObj.windows.length; wIdx++) {
      const w = eObj.windows[wIdx];
      const wWhere = `${eWhere}.windows[${wIdx}]`;
      if (typeof w !== "object" || w === null || Array.isArray(w)) {
        throw new MeasuresError(wWhere, "expected an object");
      }
      const wObj = w as Record<string, unknown>;
      if (typeof wObj.fromFrame !== "number" || !Number.isInteger(wObj.fromFrame) || wObj.fromFrame < 0) {
        throw new MeasuresError(`${wWhere}.fromFrame`, "expected non-negative integer");
      }
      if (typeof wObj.toFrame !== "number" || !Number.isInteger(wObj.toFrame) || wObj.toFrame < wObj.fromFrame) {
        throw new MeasuresError(`${wWhere}.toFrame`, "expected integer >= fromFrame");
      }
      if (wObj.openEyes !== 0 && wObj.openEyes !== 1 && wObj.openEyes !== 2 && wObj.openEyes !== 3) {
        throw new MeasuresError(`${wWhere}.openEyes`, "expected 0 | 1 | 2 | 3");
      }
      windows.push({
        fromFrame: wObj.fromFrame,
        toFrame: wObj.toFrame,
        openEyes: wObj.openEyes,
      });
    }
    if (typeof eObj.samplesPerWindow !== "number" || eObj.samplesPerWindow <= 0) {
      throw new MeasuresError(`${eWhere}.samplesPerWindow`, "expected positive number");
    }
    eyes = {
      subject: eObj.subject,
      windows,
      samplesPerWindow: eObj.samplesPerWindow,
    };
  }

  // orbit
  let orbit: OrbitExpectation | undefined = undefined;
  if (rawObj.orbit !== undefined) {
    const o = rawObj.orbit;
    const oWhere = `${where}.orbit`;
    if (typeof o !== "object" || o === null || Array.isArray(o)) {
      throw new MeasuresError(oWhere, "expected an object");
    }
    const oObj = o as Record<string, unknown>;
    if (typeof oObj.subjects !== "string" || oObj.subjects.trim().length === 0) {
      throw new MeasuresError(`${oWhere}.subjects`, "missing or empty subjects");
    }
    if (typeof oObj.region !== "object" || oObj.region === null || Array.isArray(oObj.region)) {
      throw new MeasuresError(`${oWhere}.region`, "expected region object");
    }
    const r = oObj.region as Record<string, unknown>;
    if (
      typeof r.x !== "number" ||
      typeof r.y !== "number" ||
      typeof r.width !== "number" ||
      typeof r.height !== "number"
    ) {
      throw new MeasuresError(`${oWhere}.region`, "expected x, y, width, height numbers");
    }
    if (oObj.polarity !== "dark" && oObj.polarity !== "light") {
      throw new MeasuresError(`${oWhere}.polarity`, "expected 'dark' | 'light'");
    }
    if (typeof oObj.minTracks !== "number" || oObj.minTracks < 0) {
      throw new MeasuresError(`${oWhere}.minTracks`, "expected non-negative number");
    }
    if (typeof oObj.minDegrees !== "number" || oObj.minDegrees < 0) {
      throw new MeasuresError(`${oWhere}.minDegrees`, "expected non-negative number");
    }
    if (typeof oObj.maxStationaryFraction !== "number" || oObj.maxStationaryFraction < 0 || oObj.maxStationaryFraction > 1) {
      throw new MeasuresError(`${oWhere}.maxStationaryFraction`, "expected fraction between 0 and 1");
    }
    if (typeof oObj.minBlobArea !== "number" || oObj.minBlobArea < 0) {
      throw new MeasuresError(`${oWhere}.minBlobArea`, "expected non-negative number");
    }
    if (typeof oObj.minTrackFraction !== "number" || oObj.minTrackFraction < 0 || oObj.minTrackFraction > 1) {
      throw new MeasuresError(`${oWhere}.minTrackFraction`, "expected fraction between 0 and 1");
    }
    orbit = {
      subjects: oObj.subjects,
      region: { x: r.x, y: r.y, width: r.width, height: r.height },
      polarity: oObj.polarity,
      minTracks: oObj.minTracks,
      minDegrees: oObj.minDegrees,
      maxStationaryFraction: oObj.maxStationaryFraction,
      minBlobArea: oObj.minBlobArea,
      minTrackFraction: oObj.minTrackFraction,
    };
  }

  return {
    medium,
    renderStyle,
    forbidText,
    clauses,
    tracks,
    ...(eyes ? { eyes } : {}),
    ...(orbit ? { orbit } : {}),
  };
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  const entries = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${entries.join(",")}}`;
}

export function measuresDigest(m: ShotMeasures): ArtifactDigest {
  const json = canonicalJson(m);
  const hash = createHash("sha256").update(json, "utf8").digest("hex");
  return `sha256:${hash}` as ArtifactDigest;
}
