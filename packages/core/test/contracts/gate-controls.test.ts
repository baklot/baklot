import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { GATE_MEASURES } from "../../src/measures";
import { loadControlManifestFile } from "../../src/measurability";
import { COMMON_ID, expectRejected, readJson, repoPath, runFixtureDirectory, schemaIdOf, validatorFor } from "./harness";

/** Slice G, DISPATCH section 4: the gate controls schema, proven by the eleven real manifests and committed fixtures. */

const SCHEMA = "contracts/gate-controls.schema.json";
const SCHEMA_ID = schemaIdOf(SCHEMA);
const FIXTURES = "contracts/gate-controls";
const MANIFESTS = "manifests/gate-controls";
const REGISTRY = "packages/gates/src/controls/registry.ts";
const BASE = `${FIXTURES}/valid-technical-photoreal.json`;
const MANIFEST_PATHS = readdirSync(repoPath(MANIFESTS))
  .filter((name) => name.endsWith(".json"))
  .map((name) => `${MANIFESTS}/${name}`)
  .sort();

type Json = Record<string, unknown>;

function clone(value: unknown): Json {
  return JSON.parse(JSON.stringify(value)) as Json;
}

function controlAt(value: Json, index: number): Json {
  const controls = value["controls"] as Json[];
  const control = controls[index];
  if (!control) throw new Error(`no control at index ${index}`);
  return control;
}

function gateEnum(): string[] {
  const schema = readJson(SCHEMA) as { $defs: { gateId: { enum: string[] } } };
  return schema.$defs.gateId.enum;
}

/** VALID_MEDIUMS as written in the registry source (it is not exported). */
function validMediumsFromRegistry(): string[] {
  const text = readFileSync(repoPath(REGISTRY), "utf8");
  const block = /const VALID_MEDIUMS: Record<string, true> = \{([^}]*)\};/.exec(text);
  if (!block) throw new Error(`VALID_MEDIUMS not found in ${REGISTRY}`);
  return [...(block[1] ?? "").matchAll(/(\w+):\s*true/g)].map((match) => match[1] ?? "");
}

runFixtureDirectory(SCHEMA);

describe("gate enum", () => {
  test("equals the GATE_MEASURES keys minus human", () => {
    const expected = Object.keys(GATE_MEASURES)
      .filter((gate) => gate !== "human")
      .sort();
    expect([...gateEnum()].sort()).toEqual(expected);
  });
});

describe("medium enum", () => {
  test("accepts every value in VALID_MEDIUMS", () => {
    const mediums = validMediumsFromRegistry();
    expect(mediums.length).toBeGreaterThan(0);
    const controlMedium = validatorFor(`${COMMON_ID}#/$defs/controlMedium`);
    const validate = validatorFor(SCHEMA_ID);
    for (const medium of mediums) {
      expect(controlMedium(medium)).toBe(true);
      const value = clone(readJson(BASE));
      controlAt(value, 0)["medium"] = medium;
      expect(validate(value)).toBe(true);
    }
  });
});

describe("real manifests", () => {
  test("the external list names every manifest in manifests/gate-controls/, and there are eleven", () => {
    const provenance = readJson(`${FIXTURES}/provenance.json`) as { external?: string[] };
    expect([...(provenance.external ?? [])].sort()).toEqual(MANIFEST_PATHS);
    expect(MANIFEST_PATHS.length).toBe(11);
  });

  test("the repository loader accepts every manifest", () => {
    for (const rel of MANIFEST_PATHS) {
      expect(loadControlManifestFile(repoPath(rel)).gate).toBeDefined();
    }
  });
});

describe("inline mutations", () => {
  const id = SCHEMA_ID;

  test("gate human at the manifest root is rejected", () => {
    const value = clone(readJson(BASE));
    value["gate"] = "human";
    expectRejected(id, value, { instancePath: "/gate", keyword: "enum" });
  });

  test("a manifest gate that differs from its controls is rejected", () => {
    const value = clone(readJson(BASE));
    value["gate"] = "dissolve";
    expectRejected(id, value, { instancePath: "/controls/0/gate", keyword: "const" });
  });

  test("a medium outside controlMedium is rejected", () => {
    const value = clone(readJson(BASE));
    controlAt(value, 0)["medium"] = "video";
    expectRejected(id, value, { instancePath: "/controls/0/medium", keyword: "enum" });
  });

  test("mustCite on a pass control is rejected", () => {
    const value = clone(readJson(BASE));
    controlAt(value, 0)["mustCite"] = { subject: null, fromFrame: 0, toFrame: 0 };
    expectRejected(id, value, { instancePath: "/controls/0/mustCite", keyword: "false schema" });
  });

  test("an unknown key on a control is rejected", () => {
    const value = clone(readJson(BASE));
    controlAt(value, 0)["extra"] = true;
    expectRejected(id, value, { instancePath: "/controls/0", keyword: "additionalProperties" });
  });

  test("openEyes outside 0 to 3 is rejected", () => {
    const value = clone(readJson(`${MANIFESTS}/eye_state.json`));
    const input = controlAt(value, 0)["input"] as { eyes: { windows: Json[] } };
    const window = input.eyes.windows[0];
    if (!window) throw new Error("eye_state controls[0] has no window");
    window["openEyes"] = 4;
    expectRejected(id, value, { instancePath: "/controls/0/input/eyes/windows/0/openEyes", keyword: "enum" });
  });

  test("a multi-state track with observed is rejected (observed is single-state only)", () => {
    const value = clone(readJson(`${MANIFESTS}/dissolve.json`));
    const input = controlAt(value, 1)["input"] as { tracks: Json[] };
    const track = input.tracks[0];
    if (!track) throw new Error("dissolve controls[1] has no track");
    expect((track["states"] as unknown[]).length).toBeGreaterThan(1);
    track["observed"] = "throughout";
    expectRejected(id, value, { instancePath: "/controls/1/input/tracks/0/observed", keyword: "false schema" });
  });
});
