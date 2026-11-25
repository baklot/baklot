import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020";
import type { ErrorObject, ValidateFunction } from "ajv";

/** Shared helpers for the contract proofs under contracts/. Other slices use this file and do not edit it. */

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const ID_ORIGIN = "https://backlot.local/";
export const COMMON_ID = `${ID_ORIGIN}contracts/studio/common.schema.json`;

export type Rejection = { layer: "schema"; instancePath: string; keyword: string } | { layer: "mirror"; field: string };
export type MirrorResult = { valid: true } | { valid: false; failures: { field: string; reason: string }[] };
/** A zod mirror or hand check. `target` is "#/$defs/<name>" for a $defs record, or undefined for the root. */
export type Mirror = (value: unknown, target: string | undefined) => MirrorResult;

interface ProvenanceEntry {
  class: "converted" | "authored-from-facts" | "upgraded" | "synthetic";
  sources: string[];
  assumptions: string[];
  dropped: string[];
  target?: string;
  external?: string[];
  rejects?: Rejection;
}
interface Provenance {
  schemaVersion: 1;
  fixtures: Record<string, ProvenanceEntry>;
  external?: string[];
}

export function repoPath(rel: string): string {
  return resolve(repoRoot, rel);
}

export function readJson(rel: string): unknown {
  return JSON.parse(readFileSync(repoPath(rel), "utf8"));
}

export function writeJsonFixture(rel: string, value: unknown): void {
  const path = repoPath(rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function schemaIdOf(rel: string): string {
  return `${ID_ORIGIN}${rel}`;
}

/** Every `*.schema.json` under contracts/, as repository paths, sorted. */
export function schemaFiles(): string[] {
  const out: string[] = [];
  const visit = (dirRel: string): void => {
    for (const entry of readdirSync(repoPath(dirRel), { withFileTypes: true })) {
      const rel = `${dirRel}/${entry.name}`;
      if (entry.isDirectory()) visit(rel);
      else if (entry.name.endsWith(".schema.json")) out.push(rel);
    }
  };
  visit("contracts");
  return out.sort();
}

function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("non-finite number in a digested value");
    return JSON.stringify(value);
  }
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const source = value as Record<string, unknown>;
    return `{${Object.keys(source)
      .sort()
      .map((key) => {
        if (source[key] === undefined) throw new Error(`undefined value at ${key}`);
        return `${JSON.stringify(key)}:${canonicalJson(source[key])}`;
      })
      .join(",")}}`;
  }
  throw new Error(`non-JSON value of type ${typeof value}`);
}

/** Same algorithm as hostedContentDigest (packages/pipeline/src/hosted/intent.ts:41-51). */
export function canonicalDigest(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

const FINDING_SHAPE = {
  type: "object",
  additionalProperties: false,
  required: ["ref", "status", "note"],
  properties: {
    ref: { type: "string", minLength: 1 },
    status: { enum: ["open", "closed_by_schema"] },
    note: { type: "string", minLength: 1 },
  },
};

let instance: Ajv2020 | undefined;

/** The one Ajv 2020 instance for every schema under contracts/. Strict, with union types allowed (plan v2 uses them). */
export function contractsAjv(): Ajv2020 {
  if (instance) return instance;
  const ajv = new Ajv2020({ strict: true, allErrors: true, allowUnionTypes: true, multipleOfPrecision: 12 });
  ajv.addKeyword({
    keyword: "x-finding",
    schemaType: ["object", "array"],
    metaSchema: { anyOf: [FINDING_SHAPE, { type: "array", minItems: 1, items: FINDING_SHAPE }] },
  });
  for (const rel of schemaFiles()) ajv.addSchema(readJson(rel) as Record<string, unknown>);
  instance = ajv;
  return ajv;
}

/** `id` may include a `#/$defs/<name>` fragment. */
export function validatorFor(id: string): ValidateFunction {
  const validate = contractsAjv().getSchema(id);
  if (!validate) throw new Error(`no schema registered as ${id}`);
  return validate as ValidateFunction;
}

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function describeErrors(errors: ErrorObject[] | null | undefined): string {
  if (!errors || errors.length === 0) return "no errors";
  return errors.map((e) => `${e.instancePath || "(root)"} ${e.keyword}: ${e.message ?? ""}`).join("; ");
}

function hasError(errors: ErrorObject[] | null | undefined, at: { instancePath: string; keyword: string }): boolean {
  return (errors ?? []).some((e) => e.instancePath === at.instancePath && e.keyword === at.keyword);
}

/** Inline mutation case: the schema must reject `value` at this path with this keyword. */
export function expectRejected(id: string, value: unknown, at: { instancePath: string; keyword: string }): void {
  const validate = validatorFor(id);
  check(!validate(value), `${id} accepted an instance that should be rejected at ${at.instancePath} ${at.keyword}`);
  check(hasError(validate.errors, at), `${id} rejected, but not at ${at.instancePath} ${at.keyword}: ${describeErrors(validate.errors)}`);
}

/**
 * Registers the fixture proof for one schema. Data file `contracts/<name>.json` (if present) is the real instance.
 * Fixtures sit in `contracts/<path>/<name>/` as valid-*.json and invalid-*.json, with a provenance.json.
 * `provenance.external` lists real instances outside contracts/; each is validated against the schema root.
 * `schemaLayerOnly` is for the generic conventions run: a fixture declared as a mirror rejection must still pass the
 * schema there, and the slice's own test, which supplies the mirror, proves the mirror leg.
 */
export function runFixtureDirectory(schemaRel: string, options: { mirror?: Mirror; schemaLayerOnly?: boolean } = {}): void {
  const schemaId = schemaIdOf(schemaRel);
  const base = schemaRel.replace(/\.schema\.json$/, "");
  const dataRel = `${base}.json`;
  const hasData = existsSync(repoPath(dataRel));
  const fixtureNames = existsSync(repoPath(base))
    ? readdirSync(repoPath(base)).filter((name) => /^(valid|invalid)-.+\.json$/.test(name)).sort()
    : [];
  const validNames = fixtureNames.filter((name) => name.startsWith("valid-"));
  const invalidNames = fixtureNames.filter((name) => name.startsWith("invalid-"));
  const provenancePath = `${base}/provenance.json`;
  const externalRels = existsSync(repoPath(provenancePath)) ? ((readJson(provenancePath) as Provenance).external ?? []) : [];

  describe(schemaRel, () => {
    test("has a valid instance (data file, valid-* fixture or external entry)", () => {
      check(hasData || validNames.length > 0 || externalRels.length > 0, `${schemaRel} has no valid instance`);
    });

    test("has at least one invalid-* fixture", () => {
      check(invalidNames.length > 0, `${schemaRel} has no invalid-* fixture`);
    });

    test("provenance.json covers every fixture and validates", () => {
      check(existsSync(repoPath(provenancePath)), `${provenancePath} is missing`);
      const provenance = readJson(provenancePath);
      const validProvenance = validatorFor(`${COMMON_ID}#/$defs/fixtureProvenance`);
      check(validProvenance(provenance), `${provenancePath} does not validate: ${describeErrors(validProvenance.errors)}`);
      const keys = Object.keys((provenance as Provenance).fixtures).sort();
      check(JSON.stringify(keys) === JSON.stringify(fixtureNames), `provenance keys ${JSON.stringify(keys)} do not match fixtures ${JSON.stringify(fixtureNames)}`);
    });

    for (const externalRel of externalRels) {
      test(`external instance ${externalRel} passes the schema${options.mirror ? " and the mirror" : ""}`, () => {
        check(existsSync(repoPath(externalRel)), `${externalRel} is listed as an external instance but does not exist`);
        const value = readJson(externalRel);
        const validate = validatorFor(schemaId);
        check(validate(value), `${externalRel}: ${describeErrors(validate.errors)}`);
        if (options.mirror) {
          const result = options.mirror(value, undefined);
          check(result.valid, `${externalRel} rejected by the mirror: ${result.valid ? "" : JSON.stringify(result.failures)}`);
        }
      });
    }

    if (hasData) {
      test(`${dataRel} passes the schema${options.mirror ? " and the mirror" : ""}`, () => {
        const value = readJson(dataRel);
        const validate = validatorFor(schemaId);
        check(validate(value), `${dataRel}: ${describeErrors(validate.errors)}`);
        if (options.mirror) {
          const result = options.mirror(value, undefined);
          check(result.valid, `${dataRel} rejected by the mirror: ${result.valid ? "" : JSON.stringify(result.failures)}`);
        }
      });
    }

    for (const name of validNames) {
      test(`${name} passes the schema${options.mirror ? " and the mirror" : ""}`, () => {
        const provenance = readJson(provenancePath) as Provenance;
        const target = provenance.fixtures[name]?.target;
        const value = readJson(`${base}/${name}`);
        const validate = validatorFor(schemaId + (target ?? ""));
        check(validate(value), `${name}: ${describeErrors(validate.errors)}`);
        if (options.mirror) {
          const result = options.mirror(value, target);
          check(result.valid, `${name} rejected by the mirror: ${result.valid ? "" : JSON.stringify(result.failures)}`);
        }
      });
    }

    for (const name of invalidNames) {
      test(`${name} is rejected at its declared layer, path and keyword`, () => {
        const provenance = readJson(provenancePath) as Provenance;
        const entry = provenance.fixtures[name];
        const rejects = entry?.rejects;
        check(rejects !== undefined, `${name} declares no rejects`);
        const value = readJson(`${base}/${name}`);
        const validate = validatorFor(schemaId + (entry?.target ?? ""));
        if (rejects.layer === "schema") {
          check(!validate(value), `${name} was declared as a schema rejection but the schema accepts it`);
          check(hasError(validate.errors, rejects), `${name} rejected, but not at ${rejects.instancePath} ${rejects.keyword}: ${describeErrors(validate.errors)}`);
          return;
        }
        check(validate(value), `${name} is declared as a mirror rejection, but the schema rejects it: its declared layer is wrong (${describeErrors(validate.errors)})`);
        if (options.schemaLayerOnly) return;
        check(options.mirror !== undefined, `${name} is declared as a mirror rejection, but no mirror was supplied`);
        const result = options.mirror(value, entry?.target);
        check(!result.valid, `${name} is declared as a mirror rejection, but the mirror accepts it`);
        check(result.failures.some((f) => f.field === rejects.field), `${name} rejected by the mirror, but not at ${rejects.field}: ${JSON.stringify(result.failures)}`);
      });
    }
  });
}
