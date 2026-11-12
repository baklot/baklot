import { describe, expect, test } from "bun:test";
import { readJson, runFixtureDirectory, validatorFor, schemaIdOf } from "./harness";

/** Phase D slice B0: the document control manifest. Every fixture passes or fails at the rule its provenance names. */

const SCHEMA = "contracts/studio/document-controls.schema.json";
const FIXTURES = "contracts/studio/document-controls";

runFixtureDirectory(SCHEMA);

type Control = { expect: string; reason?: string };
type Manifest = { medium: string; controls: Control[] };

describe("document control manifests (phase D, L53)", () => {
  const validate = validatorFor(schemaIdOf(SCHEMA));

  test("a not_pass control without a reason is refused by the schema", () => {
    const manifest = structuredClone(readJson(`${FIXTURES}/valid-plan-preflight.json`)) as Manifest;
    const control = manifest.controls.find((candidate) => candidate.expect === "not_pass");
    expect(control).toBeDefined();
    delete control?.reason;
    expect(validate(manifest)).toBe(false);
  });

  test("a pass control may omit its reason", () => {
    const manifest = structuredClone(readJson(`${FIXTURES}/valid-plan-preflight.json`)) as Manifest;
    for (const control of manifest.controls) {
      if (control.expect === "pass") delete control.reason;
    }
    expect(validate(manifest)).toBe(true);
  });

  test("every valid fixture declares the document medium", () => {
    for (const name of ["valid-plan-preflight.json", "valid-board-index.json"]) {
      expect((readJson(`${FIXTURES}/${name}`) as Manifest).medium).toBe("document");
    }
  });
});
