import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { BACKLOT_PRODUCTION_PLAN_V2_SCHEMA_SHA256, validateProductionPlanV2 } from "../../src/production-plan-v2.ts";
import { BACKLOT_PRODUCTION_PLAN_V3_SCHEMA_SHA256, validateProductionPlanV3 } from "../../src/production-plan-v3.ts";
import { requirementCapabilitySchema } from "../../src/studio/common.ts";
import { COMMON_ID, type Mirror, readJson, repoPath, runFixtureDirectory, schemaIdOf, validatorFor } from "./harness";

/** Slice D (DISPATCH.md section 4): plan v3, its zod mirror and the compile map. */

const PLAN_V2 = "contracts/production-plan-v2.schema.json";
const PLAN_V2_FIXTURES = "contracts/production-plan-v2";
const PLAN_V3 = "contracts/production-plan-v3.schema.json";
const PLAN_V3_FIXTURES = "contracts/production-plan-v3";
const COMPILE_MAP = "contracts/studio/plan-compile-map.json";
const COMPILE_MAP_SCHEMA = "contracts/studio/plan-compile-map.schema.json";
const COMPILE_MAP_FIXTURES = "contracts/studio/plan-compile-map";
const COMMON = "contracts/studio/common.schema.json";
const REF_PREFIX = "https://backlot.local/contracts/";

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// ---------------------------------------------------------------------------
// The mirror, as the fixture runner sees it.
// ---------------------------------------------------------------------------

const planMirror: Mirror = (value) => {
  const result = validateProductionPlanV3(value);
  return result.valid ? { valid: true } : { valid: false, failures: result.failures };
};

// ---------------------------------------------------------------------------
// Compile map: leaves of plan v3, walked from the schema (the same walk the rows were generated from).
// ---------------------------------------------------------------------------

/** The keywords this walk reads. Committed schema files, checked by the harness, are the only input. */
interface SchemaNode {
  $ref?: string;
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode;
  additionalProperties?: SchemaNode | boolean;
  oneOf?: SchemaNode[];
  anyOf?: SchemaNode[];
  allOf?: SchemaNode[];
  [keyword: string]: unknown;
}
type Pair = [SchemaNode, string];

/** A committed schema file read as a schema node. The harness has already compiled every file under contracts/. */
function schemaFile(rel: string): SchemaNode {
  // Trusted boundary: the file is a committed schema that the harness compiles before this runs.
  return readJson(rel) as SchemaNode;
}

function deref(node: SchemaNode, file: string): Pair {
  let current = node;
  let currentFile = file;
  for (let guard = 0; guard < 50 && current.$ref !== undefined; guard++) {
    const ref = current.$ref;
    const hash = ref.indexOf("#");
    const url = hash === -1 ? ref : ref.slice(0, hash);
    const fragment = hash === -1 ? "" : ref.slice(hash + 1);
    const nextFile = url === "" ? currentFile : `contracts/${url.slice(REF_PREFIX.length)}`;
    let target: unknown = schemaFile(nextFile);
    for (const part of fragment.split("/").filter((p) => p !== "")) {
      target = member(target, part.replace(/~1/g, "/").replace(/~0/g, "~"));
    }
    current = target as SchemaNode;
    currentFile = nextFile;
  }
  return [current, currentFile];
}

function member(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !(key in value)) throw new Error(`no member ${key} in the schema`);
  const entry = Object.entries(value).find(([name]) => name === key);
  return entry?.[1];
}

/** Schema arms at one location: $ref followed, oneOf and anyOf expanded, if/then/not conditions ignored. */
function arms(pairs: Pair[]): Pair[] {
  const out: Pair[] = [];
  const stack: Pair[] = [...pairs];
  while (stack.length > 0) {
    const [raw, file] = stack.shift()!;
    const [node, nodeFile] = deref(raw, file);
    const combinator = node.oneOf !== undefined || node.anyOf !== undefined;
    if (!combinator) out.push([node, nodeFile]);
    for (const sub of [...(node.oneOf ?? []), ...(node.anyOf ?? [])]) stack.push([sub, nodeFile]);
    for (const sub of node.allOf ?? []) {
      if (["if", "then", "else", "not"].some((key) => key in sub)) continue;
      stack.push([sub, nodeFile]);
    }
  }
  return out;
}

/** Every terminal location under `ptr`. An object descends into its properties, an array of objects into `/*`. */
function leaves(pairs: Pair[], ptr: string, out: Set<string>): void {
  const all = arms(pairs);
  const objects = all.filter(([node]) => node.properties !== undefined);
  if (objects.length > 0) {
    if (all.some(([node]) => node.properties === undefined)) out.add(ptr);
    const names: string[] = [];
    for (const [node] of objects) for (const key of Object.keys(node.properties ?? {})) if (!names.includes(key)) names.push(key);
    for (const key of names) {
      const subs = objects
        .filter(([node]) => node.properties?.[key] !== undefined)
        .map(([node, file]): Pair => [node.properties?.[key] ?? {}, file]);
      leaves(subs, `${ptr}/${key}`, out);
    }
    return;
  }
  const items = all.filter(([node]) => node.items !== undefined).map(([node, file]): Pair => [node.items ?? {}, file]);
  if (items.length > 0 && arms(items).some(([node]) => node.properties !== undefined)) {
    leaves(items, `${ptr}/*`, out);
    return;
  }
  out.add(ptr);
}

/** Whether `rel` resolves in the document's schema. `*` is every array item or every map key. */
function pathExists(file: string, rel: string): boolean {
  let pairs: Pair[] = [[schemaFile(file), file]];
  for (const part of rel.split("/").filter((p) => p !== "")) {
    const next: Pair[] = [];
    for (const [node, nodeFile] of arms(pairs)) {
      if (part === "*") {
        if (node.items !== undefined) next.push([node.items, nodeFile]);
        else if (typeof node.additionalProperties === "object") next.push([node.additionalProperties, nodeFile]);
      } else if (node.properties?.[part] !== undefined) {
        next.push([node.properties[part], nodeFile]);
      }
    }
    if (next.length === 0) return false;
    pairs = next;
  }
  return true;
}

/** The schema that defines an artifact type, or undefined when the type has none (03 section 3.9 table). */
function documentSchemaFile(document: string): string | undefined {
  if (document === "production-plan") return PLAN_V3;
  if (document === "routing") return "contracts/studio/routing.schema.json";
  const file = `contracts/studio/documents/${document}.schema.json`;
  return existsSync(repoPath(file)) ? file : undefined;
}

interface CompileSource {
  document: string;
  path: string;
}
interface CompileRow {
  plan: string;
  from: CompileSource[];
  rule: "copy" | "derive";
  derivation?: string;
}
interface CompileFinding {
  ref: string;
  status: "open" | "closed_by_schema";
  note: string;
}
interface CompileMap {
  schemaVersion: 1;
  fields: CompileRow[];
  findings: CompileFinding[];
}

function readCompileMap(): CompileMap {
  // Trusted boundary: the data file is validated against the compile map schema by the fixture run in this file.
  return readJson(COMPILE_MAP) as CompileMap;
}

/**
 * Row checks for the compile map: each source names a document with a schema and a path that schema declares, and a
 * row with no source is either a constant or open with a finding. This is the mirror of the compile map fixtures.
 */
function compileRowFailures(value: unknown): { field: string; reason: string }[] {
  // Trusted boundary: the fixture run checks the schema first, and this runs only on schema-valid values.
  const map = value as Partial<CompileMap>;
  const failures: { field: string; reason: string }[] = [];
  const openRefs = new Set((map.findings ?? []).filter((f) => f.status === "open").map((f) => f.ref));
  (map.fields ?? []).forEach((row, k) => {
    row.from.forEach((source, j) => {
      const file = documentSchemaFile(source.document);
      if (file === undefined) {
        failures.push({ field: `fields[${k}].from[${j}].document`, reason: `${source.document} is not an artifact type with a schema` });
        return;
      }
      if (!pathExists(file, source.path)) {
        failures.push({ field: `fields[${k}].from[${j}].path`, reason: `${source.path} does not exist in ${file}` });
      }
    });
    const constant = row.derivation?.startsWith("the constant") === true;
    if (row.from.length === 0 && !constant && !openRefs.has(row.plan)) {
      failures.push({ field: `fields[${k}]`, reason: "a row with no source is open and must carry a finding" });
    }
  });
  return failures;
}

const compileRowsMirror: Mirror = (value) => {
  const failures = compileRowFailures(value);
  return failures.length === 0 ? { valid: true } : { valid: false, failures };
};

// ---------------------------------------------------------------------------
// Proofs
// ---------------------------------------------------------------------------

describe("plan v3: schema and zod mirror, fixture by fixture", () => {
  runFixtureDirectory(PLAN_V3, { mirror: planMirror });
});

describe("compile map: schema and row checks, fixture by fixture", () => {
  runFixtureDirectory(COMPILE_MAP_SCHEMA, { mirror: compileRowsMirror });
});

describe("plan v3: pins and plan v2", () => {
  test("the schema sha256 equals BACKLOT_PRODUCTION_PLAN_V3_SCHEMA_SHA256", () => {
    expect(createHash("sha256").update(readFileSync(repoPath(PLAN_V3))).digest("hex")).toBe(BACKLOT_PRODUCTION_PLAN_V3_SCHEMA_SHA256);
  });

  test("plan v2's schema sha256 is unchanged", () => {
    expect(createHash("sha256").update(readFileSync(repoPath(PLAN_V2))).digest("hex")).toBe(
      "468802dfb43a93f0eb9ffcb6371430745f674385fd162ec8788f876ee8e4f237",
    );
    expect(BACKLOT_PRODUCTION_PLAN_V2_SCHEMA_SHA256).toBe("468802dfb43a93f0eb9ffcb6371430745f674385fd162ec8788f876ee8e4f237");
  });

  for (const name of ["valid-native-joint.json", "valid-with-readout.json"]) {
    test(`plan v2 fixture ${name} still passes validateProductionPlanV2`, () => {
      const result = validateProductionPlanV2(readJson(`${PLAN_V2_FIXTURES}/${name}`));
      check(result.valid, `${name}: ${JSON.stringify(result.failures)}`);
    });
  }
});

describe("plan v3: the mirror and the schema agree on every fixture", () => {
  // Trusted boundary: provenance.json is validated against common#/$defs/fixtureProvenance by the fixture run above.
  const provenance = readJson(`${PLAN_V3_FIXTURES}/provenance.json`) as {
    fixtures: Record<string, { rejects?: { layer: "schema" | "mirror" } }>;
  };
  const schemaId = schemaIdOf(PLAN_V3);

  for (const name of Object.keys(provenance.fixtures)) {
    test(`${name}: both accept it, both reject it, or the schema accepts and the mirror rejects it as declared`, () => {
      const value = readJson(`${PLAN_V3_FIXTURES}/${name}`);
      const schemaAccepts = validatorFor(schemaId)(value);
      const mirrorAccepts = validateProductionPlanV3(value).valid;
      const layer = provenance.fixtures[name]?.rejects?.layer;
      const expected = layer === undefined ? { schema: true, mirror: true } : layer === "schema" ? { schema: false, mirror: false } : { schema: true, mirror: false };
      expect({ schema: schemaAccepts, mirror: mirrorAccepts }).toStrictEqual(expected);
    });
  }
  test("every shared requirement capability passes both plan validators, while startFrame and unknown capabilities do not", () => {
    const fixture = readJson(`${PLAN_V3_FIXTURES}/valid-requirement-capabilities.json`) as {
      shots: { requirements: { capabilities: string[] } }[];
    };
    const requirements = fixture.shots[0]?.requirements;
    check(requirements !== undefined, "the capability fixture has no shot");
    const schema = validatorFor(schemaId);
    for (const capability of requirementCapabilitySchema.options) {
      requirements.capabilities = [capability];
      expect(schema(fixture)).toBe(true);
      expect(validateProductionPlanV3(fixture).valid).toBe(true);
    }
    for (const capability of ["startFrame", "not_a_capability"]) {
      requirements.capabilities = [capability];
      expect(schema(fixture)).toBe(false);
      expect(validateProductionPlanV3(fixture).valid).toBe(false);
    }
  });


  test("the upgraded fixture parses to a plan with one still-first generated shot", () => {
    const result = validateProductionPlanV3(readJson(`${PLAN_V3_FIXTURES}/valid-upgraded-native-joint.json`));
    check(result.valid && result.plan !== undefined, JSON.stringify(result.failures));
    const shot = result.plan.shots[0];
    check(shot !== undefined, "the upgraded plan has no shot");
    expect({ stillSource: shot.stillSource, startFrame: shot.requirements.startFrame }).toStrictEqual({
      stillSource: "generated",
      startFrame: "required",
    });
  });

  test("the feature-coverage fixture carries a composite shot, a match, a stitched passage, prohibitions at both scopes and a 9:16 deliverable", () => {
    const result = validateProductionPlanV3(readJson(`${PLAN_V3_FIXTURES}/valid-feature-coverage.json`));
    check(result.valid && result.plan !== undefined, JSON.stringify(result.failures));
    const plan = result.plan;
    expect({
      composite: plan.shots.some((shot) => shot.stillSource === "composite"),
      match: plan.transitions.some((transition) => transition.method === "match"),
      stitched: plan.passages.some((passage) => passage.construction === "stitched"),
      scopes: [...new Set(plan.prohibitions.map((prohibition) => prohibition.scope))].sort(),
      vertical: plan.deliverables.some((deliverable) => deliverable.output.kind === "picture" && deliverable.output.aspect === "9:16"),
    }).toStrictEqual({ composite: true, match: true, stitched: true, scopes: ["production", "shot"], vertical: true });
  });
});

describe("compile map: completeness against plan v3", () => {
  const map = readCompileMap();

  test("every leaf property of plan v3 has exactly one row, and no row names a missing leaf", () => {
    const leafSet = new Set<string>();
    leaves([[schemaFile(PLAN_V3), PLAN_V3]], "", leafSet);
    check(leafSet.size > 0, "the walk found no leaves");
    const rowPlans = map.fields.map((row) => row.plan);
    expect(new Set(rowPlans).size).toBe(rowPlans.length);
    expect(rowPlans.filter((plan) => !leafSet.has(plan))).toStrictEqual([]);
    expect([...leafSet].filter((leaf) => !rowPlans.includes(leaf))).toStrictEqual([]);
  });

  test("every from.document is an artifact type with a schema", () => {
    // Trusted boundary: common.schema.json is a committed schema; its artifactType enum is read here.
    const common = readJson(COMMON) as { $defs: { artifactType: { enum: string[] } } };
    const types = new Set(common.$defs.artifactType.enum);
    const missing = map.fields.flatMap((row) =>
      row.from.filter((source) => !types.has(source.document) || documentSchemaFile(source.document) === undefined),
    );
    expect(missing).toStrictEqual([]);
  });

  test("every from.path exists in its document's schema", () => {
    const missing = map.fields.flatMap((row) =>
      row.from.filter((source) => {
        const file = documentSchemaFile(source.document);
        return file === undefined || !pathExists(file, source.path);
      }),
    );
    expect(missing).toStrictEqual([]);
  });

  test("every row has a source, a derivation, or an open finding", () => {
    const open = new Set(map.findings.filter((finding) => finding.status === "open").map((finding) => finding.ref));
    const unsourced = map.fields.filter((row) => row.from.length === 0 && !open.has(row.plan) && !row.derivation?.startsWith("the constant"));
    expect(unsourced.map((row) => row.plan)).toStrictEqual([]);
  });

  test("no open row remains: every row has a source or is a constant, and no finding is open", () => {
    const open = map.fields.filter((row) => row.from.length === 0 && !row.derivation?.startsWith("the constant")).map((row) => row.plan);
    expect(open).toStrictEqual([]);
    expect(map.findings.filter((finding) => finding.status === "open")).toStrictEqual([]);
  });

  test("the data file is the compile map schema's real instance and its fixture directory has a provenance file", () => {
    expect(validatorFor(schemaIdOf(COMPILE_MAP_SCHEMA))(map)).toBe(true);
    expect(existsSync(repoPath(`${COMPILE_MAP_FIXTURES}/provenance.json`))).toBe(true);
    expect(COMMON_ID).toBe(`${REF_PREFIX}studio/common.schema.json`);
  });
});
