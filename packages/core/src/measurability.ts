import * as fs from "node:fs";
import * as path from "node:path";
import type { ShotContract } from "./domain.ts";
import {
  GATE_MEASURES,
  UNCONTROLLED_GATES,
  type ClaimKind,
  type GateId,
  type Medium,
  type NormalizedRect,
} from "./measures.ts";
import type { GateControl } from "./gate-controls.ts";

export type IsProvenPredicate = (
  gate: GateId,
  kind: ClaimKind,
  medium: Medium,
) => boolean;

export interface MeasurabilityOptions {
  readonly isProven: IsProvenPredicate;
  readonly elements?: readonly string[] | undefined;
}

export class MeasurabilityError extends Error {
  readonly reasons: readonly string[];

  constructor(message: string, reasons: readonly string[] = []) {
    super(message);
    this.name = "MeasurabilityError";
    this.reasons = reasons;
  }
}

/**
 * Checks whether a (gate, kind, medium) combination is proven in the controls registry.
 * A combination is proven when the controls include at least one real expected-fail
 * and at least one real expected-pass control.
 */
export function isProvenByControls(
  controls: readonly GateControl[],
  gate: GateId,
  kind: ClaimKind,
  medium: Medium,
): boolean {
  let hasRealFail = false;
  let hasRealPass = false;
  for (const c of controls) {
    if (
      c.gate === gate &&
      c.kind === kind &&
      c.medium === medium &&
      c.provenance === "real"
    ) {
      if (c.expect === "fail") hasRealFail = true;
      if (c.expect === "pass") hasRealPass = true;
      if (hasRealFail && hasRealPass) return true;
    }
  }
  return false;
}

export interface GateControlManifest {
  readonly schemaVersion: number;
  readonly gate: Exclude<GateId, "human">;
  readonly controls: readonly GateControl[];
}

export function defaultControlsRegistryDir(): string {
  return path.resolve(import.meta.dir, "../../../manifests/gate-controls");
}

/**
 * Loads gate controls from a directory of JSON manifests (defaults to
 * manifests/gate-controls). A missing directory proves nothing, so every
 * gate reads as unproven. A manifest that cannot be read or does not hold a
 * `controls` array throws, naming the file: a broken registry must never be
 * read as a smaller one.
 */
export function loadControlsRegistry(
  registryDir: string = defaultControlsRegistryDir(),
): readonly GateControl[] {
  const manifests = loadControlsManifests(registryDir);
  const controls: GateControl[] = [];
  for (const manifest of manifests) {
    controls.push(...manifest.controls);
  }
  return controls;
}

/**
 * Loads and returns all valid gate control manifests from a registry directory.
 * Throws naming the file if any JSON manifest is unreadable or malformed.
 */
export function loadControlsManifests(
  registryDir: string = defaultControlsRegistryDir(),
): readonly GateControlManifest[] {
  if (!fs.existsSync(registryDir)) {
    return [];
  }
  const manifests: GateControlManifest[] = [];
  for (const entry of fs.readdirSync(registryDir).sort()) {
    if (!entry.endsWith(".json")) continue;
    const fullPath = path.join(registryDir, entry);
    manifests.push(loadControlManifestFile(fullPath));
  }
  return manifests;
}

/**
 * Loads a single manifest file and validates its outer shape.
 * Throws naming the file if unreadable or malformed.
 */
export function loadControlManifestFile(filePath: string): GateControlManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch (err) {
    throw new Error(`gate-controls registry ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (parsed === null || typeof parsed !== "object") {
    throw new Error(`gate-controls registry ${filePath}: expected a JSON object`);
  }
  const rec = parsed as Record<string, unknown>;
  if (typeof rec["schemaVersion"] !== "number") {
    throw new Error(`gate-controls registry ${filePath}: missing or invalid numeric schemaVersion`);
  }
  if (typeof rec["gate"] !== "string" || rec["gate"] === "human" || !(rec["gate"] in GATE_MEASURES)) {
    throw new Error(`gate-controls registry ${filePath}: missing or invalid gate "${String(rec["gate"])}"`);
  }
  if (!Array.isArray(rec["controls"])) {
    throw new Error(`gate-controls registry ${filePath}: expected an object with a controls array`);
  }
  return {
    schemaVersion: rec["schemaVersion"],
    gate: rec["gate"] as Exclude<GateId, "human">,
    controls: rec["controls"] as readonly GateControl[],
  };
}

/**
 * Creates an IsProvenPredicate backed by a controls registry.
 */
export function createIsProvenFromRegistry(
  controls: readonly GateControl[] = loadControlsRegistry(),
): IsProvenPredicate {
  return (gate: GateId, kind: ClaimKind, medium: Medium) =>
    isProvenByControls(controls, gate, kind, medium);
}

/**
 * Evaluates whether a shot contract conforms to planning-time measurability rules.
 * Returns an array of refusal reasons, or an empty array if all checks pass.
 */
export function unmeasured(
  contract: ShotContract,
  options: MeasurabilityOptions,
): readonly string[] {
  const refusals: string[] = [];

  const requiredVisible = contract.requiredVisible ?? [];
  const measures = contract.measures;

  // Rule 1: requiredVisible is non-empty but measures is absent
  if (!measures) {
    if (requiredVisible.length > 0) {
      refusals.push(
        `requiredVisible is non-empty (${requiredVisible.length} item(s)) but measures is absent`,
      );
    }
    return refusals;
  }

  // Rule 2: Any requiredVisible entry doesn't have exactly one VisibleClause with identical text,
  // or a clause names text that isn't in the list.
  const clauses = measures.clauses ?? [];

  for (const reqText of requiredVisible) {
    const matching = clauses.filter((c) => c.clause === reqText);
    if (matching.length === 0) {
      refusals.push(
        `requiredVisible entry "${reqText}" does not have a matching VisibleClause`,
      );
    } else if (matching.length > 1) {
      refusals.push(
        `requiredVisible entry "${reqText}" matches ${matching.length} VisibleClauses (expected exactly one)`,
      );
    }
  }

  const reqSet = new Set(requiredVisible);
  for (const c of clauses) {
    if (!reqSet.has(c.clause)) {
      refusals.push(
        `VisibleClause "${c.clause}" names text that is not in requiredVisible`,
      );
    }
  }

  // Rule 3: A binding's gate doesn't measure that clause's kind
  // (so action/state/presence/path/circling bound only to semantic or human are refused)
  for (const c of clauses) {
    for (const b of c.measuredBy) {
      const allowedKinds = GATE_MEASURES[b.gate];
      if (!allowedKinds || !allowedKinds.includes(c.kind)) {
        refusals.push(
          `Binding gate "${b.gate}" does not measure clause kind "${c.kind}" for clause "${c.clause}"`,
        );
      }
    }
  }

  // Rule 4: A state or eye binding names a subject with no track,
  // or there's an eye binding without measures.eyes,
  // or an orbit binding without measures.orbit.
  const tracks = measures.tracks ?? [];
  const trackSubjects = new Set(tracks.map((t) => t.subject));

  let hasEyeBinding = false;
  let hasOrbitBinding = false;

  for (const c of clauses) {
    for (const b of c.measuredBy) {
      if (b.gate === "state_sequence") {
        if (!trackSubjects.has(b.subject)) {
          refusals.push(
            `state_sequence binding names subject "${b.subject}" which has no track in measures.tracks`,
          );
        }
      } else if (b.gate === "eye_state") {
        hasEyeBinding = true;
        if (!trackSubjects.has(b.subject)) {
          refusals.push(
            `eye_state binding names subject "${b.subject}" which has no track in measures.tracks`,
          );
        }
      } else if (b.gate === "orbit_motion") {
        hasOrbitBinding = true;
      }
    }
  }

  if (hasEyeBinding && !measures.eyes) {
    refusals.push(`eye binding present but measures.eyes is absent`);
  }

  if (hasOrbitBinding && !measures.orbit) {
    refusals.push(`orbit binding present but measures.orbit is absent`);
  }

  // Rule 5: isProven(gate, kind, medium) is false, meaning the registry doesn't declare
  // at least one real expected-fail and one real expected-pass control for that combination.
  const checkedProven = new Set<string>();
  for (const c of clauses) {
    for (const b of c.measuredBy) {
      if (!UNCONTROLLED_GATES.includes(b.gate)) {
        const key = `${b.gate}:${c.kind}:${measures.medium}`;
        if (!checkedProven.has(key)) {
          checkedProven.add(key);
          if (!options.isProven(b.gate, c.kind, measures.medium)) {
            refusals.push(
              `isProven("${b.gate}", "${c.kind}", "${measures.medium}") is false`,
            );
          }
        }
      }
    }
  }

  // Rule 6: A character:/prop: canon ref, or a passed element, has no track.
  const canonRefs = contract.canonRefs ?? [];
  for (const ref of canonRefs) {
    if (ref.key.startsWith("character:") || ref.key.startsWith("prop:")) {
      const suffix = ref.key.slice(ref.key.indexOf(":") + 1);
      const matchesTrack = tracks.some(
        (t) =>
          t.canonKey === ref.key ||
          t.canonKey === suffix ||
          t.element === ref.key ||
          t.element === suffix ||
          t.subject === ref.key ||
          t.subject === suffix ||
          t.subject.toLowerCase() === suffix.toLowerCase(),
      );
      if (!matchesTrack) {
        refusals.push(
          `Canon ref "${ref.key}" has no corresponding track in measures.tracks`,
        );
      }
    }
  }

  if (options.elements) {
    for (const el of options.elements) {
      const matchesTrack = tracks.some(
        (t) =>
          t.element === el ||
          t.subject === el ||
          t.canonKey === el ||
          t.subject.toLowerCase() === el.toLowerCase(),
      );
      if (!matchesTrack) {
        refusals.push(
          `Element "${el}" has no corresponding track in measures.tracks`,
        );
      }
    }
  }

  // Rule 7: A track has enters/exits but fewer than two states.
  for (const t of tracks) {
    if (t.enters !== undefined || t.exits !== undefined) {
      if (t.states.length < 2) {
        refusals.push(
          `Track "${t.subject}" declares enters/exits but has fewer than two states (${t.states.length} state(s))`,
        );
      }
    }
  }

  // Rule 8: observed is missing on a single-state track, or present on a multi-state one.
  for (const t of tracks) {
    if (t.states.length === 1) {
      if (t.observed === undefined) {
        refusals.push(
          `Single-state track "${t.subject}" is missing required "observed" field`,
        );
      }
    } else if (t.states.length > 1) {
      if (t.observed !== undefined) {
        refusals.push(
          `Multi-state track "${t.subject}" has ${t.states.length} states but declares "observed" (observed is only permitted on single-state tracks)`,
        );
      }
    }
  }

  // Rule 9: Eye windows fall outside [0, targetFrames - 1] or overlap; orbit region lies outside [0, 1].
  if (measures.eyes) {
    const maxFrame = contract.targetFrames - 1;
    const windows = measures.eyes.windows ?? [];

    for (const w of windows) {
      if (w.fromFrame < 0 || w.toFrame > maxFrame || w.fromFrame > w.toFrame) {
        refusals.push(
          `Eye window [${w.fromFrame}, ${w.toFrame}] falls outside valid range [0, ${maxFrame}]`,
        );
      }
    }

    let hasOverlap = false;
    for (let i = 0; i < windows.length; i++) {
      const w1 = windows[i]!;
      for (let j = i + 1; j < windows.length; j++) {
        const w2 = windows[j]!;
        if (w1.fromFrame <= w2.toFrame && w2.fromFrame <= w1.toFrame) {
          refusals.push(
            `Eye windows [${w1.fromFrame}, ${w1.toFrame}] and [${w2.fromFrame}, ${w2.toFrame}] overlap`,
          );
          hasOverlap = true;
          break;
        }
      }
      if (hasOverlap) break;
    }
  }

  if (measures.orbit) {
    const r = measures.orbit.region;
    if (
      r.x < 0 ||
      r.y < 0 ||
      r.x > 1 ||
      r.y > 1 ||
      r.width <= 0 ||
      r.height <= 0 ||
      r.x + r.width > 1 ||
      r.y + r.height > 1
    ) {
      refusals.push(
        `Orbit region {x: ${r.x}, y: ${r.y}, width: ${r.width}, height: ${r.height}} lies outside [0, 1]`,
      );
    }
  }

  return refusals;
}
