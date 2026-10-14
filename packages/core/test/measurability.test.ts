import { describe, expect, it } from "bun:test";
import type { ArtifactDigest, CanonRef, DepartmentId, SceneId, ShotContract, ShotId } from "../src/domain.ts";
import type { GateControl } from "../src/gate-controls.ts";
import {
  isProvenByControls,
  unmeasured,
  type IsProvenPredicate,
  type MeasurabilityOptions,
} from "../src/measurability.ts";
import type { ShotMeasures } from "../src/measures.ts";

const alwaysProven: IsProvenPredicate = () => true;

function baseValidMeasures(): ShotMeasures {
  return {
    medium: "photoreal",
    renderStyle: "cinematic realism",
    forbidText: false,
    tracks: [
      {
        subject: "hero",
        canonKey: "character:hero",
        states: ["standing"],
        motion: "held",
        observed: "throughout",
      },
    ],
    clauses: [
      {
        clause: "hero stands in the light",
        kind: "presence",
        measuredBy: [{ gate: "state_sequence", subject: "hero" }],
      },
    ],
  };
}

function baseValidContract(overrides: Partial<ShotContract> = {}): ShotContract {
  return {
    id: "S01" as ShotId,
    sceneId: "scene_01" as SceneId,
    ordinal: 1,
    narrativePurpose: "Establish hero",
    requiredVisible: ["hero stands in the light"],
    prohibited: [],
    canonRefs: [{ key: "character:hero", digest: "sha256:0000000000000000000000000000000000000000000000000000000000000001" as ArtifactDigest }],
    targetFrames: 150,
    handleFrames: 12,
    requiredDepartments: [],
    waivedDepartments: [],
    permittedSubstitutions: [],
    narrationCueId: null,
    measures: baseValidMeasures(),
    ...overrides,
  };
}

describe("measurability (planning check)", () => {
  it("passes cleanly when all planning check rules are satisfied", () => {
    const contract = baseValidContract();
    const refusals = unmeasured(contract, { isProven: alwaysProven });
    expect(refusals).toHaveLength(0);
  });

  describe("Rule 1: absent measures with non-empty requiredVisible", () => {
    it("refuses when requiredVisible is non-empty but measures is absent", () => {
      const contract = baseValidContract({
        measures: undefined,
        requiredVisible: ["hero stands in the light"],
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.length).toBeGreaterThan(0);
      expect(refusals[0]).toContain("requiredVisible is non-empty");
      expect(refusals[0]).toContain("measures is absent");
    });

    it("does not refuse absent measures when requiredVisible is empty", () => {
      const contract = baseValidContract({
        measures: undefined,
        requiredVisible: [],
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals).toHaveLength(0);
    });
  });

  describe("Rule 2: requiredVisible and VisibleClause matching", () => {
    it("refuses when a requiredVisible entry has no matching VisibleClause", () => {
      const contract = baseValidContract({
        requiredVisible: ["hero stands in the light", "unmatched requirement"],
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.some((r) => r.includes('requiredVisible entry "unmatched requirement" does not have a matching VisibleClause'))).toBe(true);
    });

    it("refuses when a requiredVisible entry matches multiple VisibleClauses", () => {
      const m = baseValidMeasures();
      const contract = baseValidContract({
        measures: {
          ...m,
          clauses: [
            m.clauses[0]!,
            {
              clause: "hero stands in the light",
              kind: "look",
              measuredBy: [{ gate: "human" }],
            },
          ],
        },
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.some((r) => r.includes("matches 2 VisibleClauses"))).toBe(true);
    });

    it("refuses when a VisibleClause names text not in requiredVisible", () => {
      const m = baseValidMeasures();
      const contract = baseValidContract({
        measures: {
          ...m,
          clauses: [
            ...m.clauses,
            {
              clause: "rogue clause text not in requiredVisible",
              kind: "look",
              measuredBy: [{ gate: "human" }],
            },
          ],
        },
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.some((r) => r.includes('VisibleClause "rogue clause text not in requiredVisible" names text that is not in requiredVisible'))).toBe(true);
    });
  });

  describe("Rule 3: binding gate doesn't measure clause kind", () => {
    it("refuses action bound to semantic gate", () => {
      const m = baseValidMeasures();
      const contract = baseValidContract({
        requiredVisible: ["hero runs left to right"],
        measures: {
          ...m,
          clauses: [
            {
              clause: "hero runs left to right",
              kind: "action",
              measuredBy: [{ gate: "semantic", department: "character" as DepartmentId }],
            },
          ],
        },
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.some((r) => r.includes('Binding gate "semantic" does not measure clause kind "action"'))).toBe(true);
    });

    it("refuses state bound to human gate", () => {
      const m = baseValidMeasures();
      const contract = baseValidContract({
        requiredVisible: ["hero is wounded"],
        measures: {
          ...m,
          clauses: [
            {
              clause: "hero is wounded",
              kind: "state",
              measuredBy: [{ gate: "human" }],
            },
          ],
        },
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.some((r) => r.includes('Binding gate "human" does not measure clause kind "state"'))).toBe(true);
    });

    it("refuses circling bound to semantic gate", () => {
      const m = baseValidMeasures();
      const contract = baseValidContract({
        requiredVisible: ["vultures circling overhead"],
        measures: {
          ...m,
          clauses: [
            {
              clause: "vultures circling overhead",
              kind: "circling",
              measuredBy: [{ gate: "semantic", department: "camera" as DepartmentId }],
            },
          ],
        },
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.some((r) => r.includes('Binding gate "semantic" does not measure clause kind "circling"'))).toBe(true);
    });
  });

  describe("Rule 4: state or eye binding subject track; eye/orbit expectations", () => {
    it("refuses state_sequence binding naming a subject with no track", () => {
      const m = baseValidMeasures();
      const contract = baseValidContract({
        requiredVisible: ["villain appears"],
        measures: {
          ...m,
          clauses: [
            {
              clause: "villain appears",
              kind: "presence",
              measuredBy: [{ gate: "state_sequence", subject: "ghost_villain" }],
            },
          ],
        },
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.some((r) => r.includes('state_sequence binding names subject "ghost_villain" which has no track'))).toBe(true);
    });

    it("refuses eye_state binding naming a subject with no track", () => {
      const m = baseValidMeasures();
      const contract = baseValidContract({
        requiredVisible: ["hero blinks"],
        measures: {
          ...m,
          eyes: {
            subject: "missing_subject",
            windows: [{ fromFrame: 10, toFrame: 20, openEyes: 0 }],
            samplesPerWindow: 3,
          },
          clauses: [
            {
              clause: "hero blinks",
              kind: "state",
              measuredBy: [{ gate: "eye_state", subject: "missing_subject" }],
            },
          ],
        },
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.some((r) => r.includes('eye_state binding names subject "missing_subject" which has no track'))).toBe(true);
    });

    it("refuses eye_state binding when measures.eyes is absent", () => {
      const m = baseValidMeasures();
      const contract = baseValidContract({
        requiredVisible: ["hero blinks"],
        measures: {
          ...m,
          eyes: undefined,
          clauses: [
            {
              clause: "hero blinks",
              kind: "state",
              measuredBy: [{ gate: "eye_state", subject: "hero" }],
            },
          ],
        },
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.some((r) => r.includes("eye binding present but measures.eyes is absent"))).toBe(true);
    });

    it("refuses orbit_motion binding when measures.orbit is absent", () => {
      const m = baseValidMeasures();
      const contract = baseValidContract({
        requiredVisible: ["vultures circling"],
        measures: {
          ...m,
          orbit: undefined,
          clauses: [
            {
              clause: "vultures circling",
              kind: "circling",
              measuredBy: [{ gate: "orbit_motion" }],
            },
          ],
        },
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.some((r) => r.includes("orbit binding present but measures.orbit is absent"))).toBe(true);
    });
  });

  describe("Rule 5: isProven(gate, kind, medium) false", () => {
    it("refuses when isProven returns false for a gate/kind/medium", () => {
      const contract = baseValidContract();
      const refusals = unmeasured(contract, {
        isProven: (gate, kind, medium) => {
          if (gate === "state_sequence" && kind === "presence" && medium === "photoreal") {
            return false;
          }
          return true;
        },
      });
      expect(refusals.some((r) => r.includes('isProven("state_sequence", "presence", "photoreal") is false'))).toBe(true);
    });
  });

  describe("Rule 6: character/prop canon ref or passed element with no track", () => {
    it("refuses when character canon ref has no corresponding track", () => {
      const contract = baseValidContract({
        canonRefs: [
          { key: "character:hero", digest: "sha256:01" as ArtifactDigest },
          { key: "character:villain", digest: "sha256:02" as ArtifactDigest },
        ],
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.some((r) => r.includes('Canon ref "character:villain" has no corresponding track'))).toBe(true);
    });

    it("refuses when prop canon ref has no corresponding track", () => {
      const contract = baseValidContract({
        canonRefs: [
          { key: "character:hero", digest: "sha256:01" as ArtifactDigest },
          { key: "prop:magic_sword", digest: "sha256:03" as ArtifactDigest },
        ],
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.some((r) => r.includes('Canon ref "prop:magic_sword" has no corresponding track'))).toBe(true);
    });

    it("refuses when passed element has no corresponding track", () => {
      const contract = baseValidContract();
      const refusals = unmeasured(contract, {
        isProven: alwaysProven,
        elements: ["vulture_alpha"],
      });
      expect(refusals.some((r) => r.includes('Element "vulture_alpha" has no corresponding track'))).toBe(true);
    });

    it("accepts when passed element matches a track by element name", () => {
      const m = baseValidMeasures();
      const contract = baseValidContract({
        measures: {
          ...m,
          tracks: [
            ...m.tracks,
            {
              subject: "vulture",
              element: "vulture_alpha",
              states: ["gliding"],
              motion: "held",
              observed: "throughout",
            },
          ],
        },
      });
      const refusals = unmeasured(contract, {
        isProven: alwaysProven,
        elements: ["vulture_alpha"],
      });
      expect(refusals).toHaveLength(0);
    });
  });

  describe("Rule 7: enters/exits on fewer than two states", () => {
    it("refuses track declaring enters with only one state", () => {
      const m = baseValidMeasures();
      const contract = baseValidContract({
        measures: {
          ...m,
          tracks: [
            {
              subject: "hero",
              canonKey: "character:hero",
              states: ["standing"],
              enters: "left",
              motion: "held",
              observed: "throughout",
            },
          ],
        },
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.some((r) => r.includes('Track "hero" declares enters/exits but has fewer than two states (1 state(s))'))).toBe(true);
    });

    it("refuses track declaring exits with only one state", () => {
      const m = baseValidMeasures();
      const contract = baseValidContract({
        measures: {
          ...m,
          tracks: [
            {
              subject: "hero",
              canonKey: "character:hero",
              states: ["standing"],
              exits: "right",
              motion: "held",
              observed: "throughout",
            },
          ],
        },
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.some((r) => r.includes('Track "hero" declares enters/exits but has fewer than two states (1 state(s))'))).toBe(true);
    });

    it("accepts track declaring enters/exits with two or more states", () => {
      const m = baseValidMeasures();
      const contract = baseValidContract({
        measures: {
          ...m,
          tracks: [
            {
              subject: "hero",
              canonKey: "character:hero",
              states: ["offscreen_left", "center_frame"],
              enters: "left",
              motion: "travels",
            },
          ],
        },
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals).toHaveLength(0);
    });
  });

  describe("Rule 8: observed missing on single-state or present on multi-state", () => {
    it("refuses single-state track when observed is missing", () => {
      const m = baseValidMeasures();
      const contract = baseValidContract({
        measures: {
          ...m,
          tracks: [
            {
              subject: "hero",
              canonKey: "character:hero",
              states: ["standing"],
              motion: "held",
              observed: undefined,
            },
          ],
        },
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.some((r) => r.includes('Single-state track "hero" is missing required "observed" field'))).toBe(true);
    });

    it("refuses multi-state track when observed is present", () => {
      const m = baseValidMeasures();
      const contract = baseValidContract({
        measures: {
          ...m,
          tracks: [
            {
              subject: "hero",
              canonKey: "character:hero",
              states: ["sitting", "standing"],
              motion: "held",
              observed: "throughout",
            },
          ],
        },
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.some((r) => r.includes('Multi-state track "hero" has 2 states but declares "observed"'))).toBe(true);
    });
  });

  describe("Rule 9: eye windows outside range or overlapping; orbit region outside [0, 1]", () => {
    it("refuses eye window falling outside [0, targetFrames - 1]", () => {
      const m = baseValidMeasures();
      const contract = baseValidContract({
        targetFrames: 100, // maxFrame is 99
        requiredVisible: ["hero blinks"],
        measures: {
          ...m,
          clauses: [
            {
              clause: "hero blinks",
              kind: "state",
              measuredBy: [{ gate: "eye_state", subject: "hero" }],
            },
          ],
          eyes: {
            subject: "hero",
            windows: [{ fromFrame: 50, toFrame: 105, openEyes: 0 }],
            samplesPerWindow: 3,
          },
        },
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.some((r) => r.includes("Eye window [50, 105] falls outside valid range [0, 99]"))).toBe(true);
    });

    it("refuses eye window with negative fromFrame", () => {
      const m = baseValidMeasures();
      const contract = baseValidContract({
        targetFrames: 100,
        requiredVisible: ["hero blinks"],
        measures: {
          ...m,
          clauses: [
            {
              clause: "hero blinks",
              kind: "state",
              measuredBy: [{ gate: "eye_state", subject: "hero" }],
            },
          ],
          eyes: {
            subject: "hero",
            windows: [{ fromFrame: -5, toFrame: 20, openEyes: 0 }],
            samplesPerWindow: 3,
          },
        },
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.some((r) => r.includes("Eye window [-5, 20] falls outside valid range [0, 99]"))).toBe(true);
    });

    it("refuses overlapping eye windows", () => {
      const m = baseValidMeasures();
      const contract = baseValidContract({
        targetFrames: 100,
        requiredVisible: ["hero blinks"],
        measures: {
          ...m,
          clauses: [
            {
              clause: "hero blinks",
              kind: "state",
              measuredBy: [{ gate: "eye_state", subject: "hero" }],
            },
          ],
          eyes: {
            subject: "hero",
            windows: [
              { fromFrame: 10, toFrame: 30, openEyes: 0 },
              { fromFrame: 25, toFrame: 45, openEyes: 2 },
            ],
            samplesPerWindow: 3,
          },
        },
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.some((r) => r.includes("Eye windows [10, 30] and [25, 45] overlap"))).toBe(true);
    });

    it("refuses orbit region with x < 0 or y < 0", () => {
      const m = baseValidMeasures();
      const contract = baseValidContract({
        requiredVisible: ["vultures circling"],
        measures: {
          ...m,
          clauses: [
            {
              clause: "vultures circling",
              kind: "circling",
              measuredBy: [{ gate: "orbit_motion" }],
            },
          ],
          orbit: {
            subjects: "vultures",
            region: { x: -0.1, y: 0.1, width: 0.5, height: 0.5 },
            polarity: "dark",
            minTracks: 3,
            minDegrees: 180,
            maxStationaryFraction: 0.2,
            minBlobArea: 10,
            minTrackFraction: 0.5,
          },
        },
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.some((r) => r.includes("Orbit region") && r.includes("lies outside [0, 1]"))).toBe(true);
    });

    it("refuses orbit region where x + width > 1", () => {
      const m = baseValidMeasures();
      const contract = baseValidContract({
        requiredVisible: ["vultures circling"],
        measures: {
          ...m,
          clauses: [
            {
              clause: "vultures circling",
              kind: "circling",
              measuredBy: [{ gate: "orbit_motion" }],
            },
          ],
          orbit: {
            subjects: "vultures",
            region: { x: 0.6, y: 0.1, width: 0.5, height: 0.5 },
            polarity: "dark",
            minTracks: 3,
            minDegrees: 180,
            maxStationaryFraction: 0.2,
            minBlobArea: 10,
            minTrackFraction: 0.5,
          },
        },
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals.some((r) => r.includes("Orbit region") && r.includes("lies outside [0, 1]"))).toBe(true);
    });

    it("accepts valid eye windows and orbit region within bounds", () => {
      const m = baseValidMeasures();
      const contract = baseValidContract({
        targetFrames: 150,
        requiredVisible: ["hero blinks", "vultures circling"],
        measures: {
          ...m,
          clauses: [
            {
              clause: "hero blinks",
              kind: "state",
              measuredBy: [{ gate: "eye_state", subject: "hero" }],
            },
            {
              clause: "vultures circling",
              kind: "circling",
              measuredBy: [{ gate: "orbit_motion" }],
            },
          ],
          eyes: {
            subject: "hero",
            windows: [
              { fromFrame: 10, toFrame: 20, openEyes: 0 },
              { fromFrame: 50, toFrame: 70, openEyes: 2 },
            ],
            samplesPerWindow: 3,
          },
          orbit: {
            subjects: "vultures",
            region: { x: 0.1, y: 0.1, width: 0.6, height: 0.6 },
            polarity: "dark",
            minTracks: 3,
            minDegrees: 180,
            maxStationaryFraction: 0.2,
            minBlobArea: 10,
            minTrackFraction: 0.5,
          },
        },
      });
      const refusals = unmeasured(contract, { isProven: alwaysProven });
      expect(refusals).toHaveLength(0);
    });
  });

  describe("isProvenByControls", () => {
    function fakeControl(overrides: Partial<GateControl>): GateControl {
      return {
        id: "ctrl_1",
        gate: "state_sequence",
        kind: "presence",
        medium: "photoreal",
        expect: "pass",
        provenance: "real",
        clip: { digest: "sha256:0001" as ArtifactDigest, store: "test" },
        window: null,
        input: {
          gate: "state_sequence",
          renderStyle: "cinematic",
          tracks: [],
          stride: 5,
        },
        label: { by: "test", at: "2026-10-13", evidence: "test" },
        ...overrides,
      };
    }

    it("returns true only when both real expected-fail and real expected-pass controls exist", () => {
      const passControl = fakeControl({ id: "pass", expect: "pass", provenance: "real" });
      const failControl = fakeControl({ id: "fail", expect: "fail", provenance: "real" });

      expect(isProvenByControls([passControl, failControl], "state_sequence", "presence", "photoreal")).toBe(true);
      expect(isProvenByControls([passControl], "state_sequence", "presence", "photoreal")).toBe(false);
      expect(isProvenByControls([failControl], "state_sequence", "presence", "photoreal")).toBe(false);
    });

    it("does not count fixture controls towards isProven", () => {
      const fixtureFail = fakeControl({ id: "fail", expect: "fail", provenance: "fixture" });
      const realPass = fakeControl({ id: "pass", expect: "pass", provenance: "real" });

      expect(isProvenByControls([fixtureFail, realPass], "state_sequence", "presence", "photoreal")).toBe(false);
    });
  });
});
