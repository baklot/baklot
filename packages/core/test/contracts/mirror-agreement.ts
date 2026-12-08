import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import type { StudioValidationResult } from "../../src/studio/validation.ts";
import { readJson, repoPath, runFixtureDirectory, schemaIdOf, validatorFor, type Mirror } from "./harness";

/** A studio validator: the schema's root or one of its `$defs` entries. */
export type StudioValidator = (value: unknown) => StudioValidationResult<unknown>;

/**
 * Adapts zod validators to the harness mirror. `targets` maps `#/$defs/<name>` to a validator, and `rootValidate` is
 * used for fixtures without a target. A fixture that targets a name with no validator throws, so the gap is loud.
 */
export function zodMirror(rootValidate: StudioValidator | null, targets: Readonly<Record<string, StudioValidator>> = {}): Mirror {
  return (value, target) => {
    const validate = target === undefined ? rootValidate : targets[target];
    if (!validate) throw new Error(`no mirror validator for ${target ?? "the schema root"}`);
    const result = validate(value);
    return result.valid ? { valid: true } : { valid: false, failures: result.failures };
  };
}

/**
 * Registers the fixture proof for one schema with the mirror, then the mirror-agreement checks: the mirror rejects every
 * schema-layer invalid fixture, and the pinned sha256 is the sha256 of the schema file.
 */
export function runMirrorAgreement(schemaRel: string, mirror: Mirror, pinnedSha256: string, fixtureTargets: Readonly<Record<string, string>> = {}): void {
  const base = schemaRel.replace(/\.schema\.json$/, "");
  const hasProvenance = existsSync(repoPath(`${base}/provenance.json`));
  if (hasProvenance) runFixtureDirectory(schemaRel, { mirror });
  const provenance = hasProvenance
    ? readJson(`${base}/provenance.json`) as { fixtures: Record<string, { target?: string; rejects?: { layer: string } }> }
    : { fixtures: {} };
  if (!hasProvenance && existsSync(repoPath(base))) {
    for (const name of readdirSync(repoPath(base)).filter((item) => /^(valid|invalid)-.+\.json$/.test(item))) {
      test(`${schemaRel}: ${name} agrees with the mirror`, () => {
        const value = readJson(`${base}/${name}`);
        const target = fixtureTargets[name];
        const accepted = validatorFor(schemaIdOf(schemaRel) + (target ?? ""))(value);
        expect(accepted).toBe(name.startsWith("valid-"));
        expect(mirror(value, target).valid).toBe(accepted);
      });
    }
  }
  describe(`${schemaRel}: mirror agreement`, () => {
    for (const [name, entry] of Object.entries(provenance.fixtures)) {
      if (!name.startsWith("invalid-") || entry.rejects?.layer !== "schema") continue;
      test(`the mirror also rejects ${name}`, () => {
        expect(mirror(readJson(`${base}/${name}`), entry.target).valid).toBe(false);
      });
    }
    test("the pinned sha256 is the sha256 of the schema file", () => {
      expect(createHash("sha256").update(readFileSync(repoPath(schemaRel))).digest("hex")).toBe(pinnedSha256);
    });
  });
}
