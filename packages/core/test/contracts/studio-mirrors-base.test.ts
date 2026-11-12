import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { STUDIO_COMMON_DEFS, STUDIO_COMMON_SCHEMA_SHA256, studioCommonDefValidators } from "../../src/studio/common.ts";
import { STUDIO_POLICY_SCHEMA_SHA256, studioPolicyDefValidators, validateStudioPolicySnapshot } from "../../src/studio/policy.ts";
import { STUDIO_GATE_RELEASE_SCHEMA_SHA256, validateStudioGateRelease } from "../../src/studio/gate-release.ts";
import { readJson } from "./harness";
import { runMirrorAgreement, zodMirror } from "./mirror-agreement";

/** Phase C1 slice P0: the base mirrors. Each schema's fixtures agree with its zod mirror. */

runMirrorAgreement("contracts/studio/common.schema.json", zodMirror(null, studioCommonDefValidators), STUDIO_COMMON_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/policy.schema.json", zodMirror(validateStudioPolicySnapshot, studioPolicyDefValidators), STUDIO_POLICY_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/gate-release.schema.json", zodMirror(validateStudioGateRelease), STUDIO_GATE_RELEASE_SCHEMA_SHA256);

interface CommonDefs {
  $defs: Record<string, { enum?: string[] }>;
}

describe("the common mirror covers the schema", () => {
  const defs = (readJson("contracts/studio/common.schema.json") as CommonDefs).$defs;

  test("every $defs entry has a zod schema, and no zod schema lacks an entry", () => {
    expect(Object.keys(STUDIO_COMMON_DEFS).sort()).toEqual(Object.keys(defs).sort());
  });

  test("every enum has exactly the members of its zod enum", () => {
    const zodDefs: Readonly<Record<string, z.ZodTypeAny>> = STUDIO_COMMON_DEFS;
    for (const [name, def] of Object.entries(defs)) {
      if (def.enum === undefined) continue;
      const schema = zodDefs[name];
      expect(schema).toBeInstanceOf(z.ZodEnum);
      expect([...(schema as z.ZodEnum<[string, ...string[]]>).options].sort()).toEqual([...def.enum].sort());
    }
  });
});
