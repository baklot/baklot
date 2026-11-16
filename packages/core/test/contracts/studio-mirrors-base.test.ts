import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { STUDIO_COMMON_DEFS, STUDIO_COMMON_SCHEMA_SHA256, studioCommonDefValidators } from "../../src/studio/common.ts";
import { STUDIO_COMMISSION_SCHEMA_SHA256, validateStudioCommission } from "../../src/studio/commission.ts";
import { STUDIO_POLICY_SCHEMA_SHA256, studioPolicyDefValidators, validateStudioPolicySnapshot } from "../../src/studio/policy.ts";
import { STUDIO_GATE_RELEASE_SCHEMA_SHA256, validateStudioGateRelease } from "../../src/studio/gate-release.ts";
import { readJson, schemaIdOf, validatorFor } from "./harness";
import { runMirrorAgreement, zodMirror } from "./mirror-agreement";

/** Phase C1 slice P0: the base mirrors. Each schema's fixtures agree with its zod mirror. */

runMirrorAgreement("contracts/studio/common.schema.json", zodMirror(null, studioCommonDefValidators), STUDIO_COMMON_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/policy.schema.json", zodMirror(validateStudioPolicySnapshot, studioPolicyDefValidators), STUDIO_POLICY_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/gate-release.schema.json", zodMirror(validateStudioGateRelease), STUDIO_GATE_RELEASE_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/commission.schema.json", zodMirror(validateStudioCommission), STUDIO_COMMISSION_SCHEMA_SHA256);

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

describe("commission", () => {
  const valid = readJson("contracts/studio/commission/valid-film-brief.json") as Record<string, unknown>;
  const acceptsSchema = validatorFor(schemaIdOf("contracts/studio/commission.schema.json"));
  const fields = (value: unknown) => {
    const result = validateStudioCommission(value);
    return result.valid ? [] : result.failures.map((failure) => failure.field);
  };

  test("accepts the picture film, audio podcast and commercial campaign", () => {
    for (const value of [
      valid,
      { ...valid, form: "podcast", medium: "audio", container: "episode", story: "documentary/interview" },
      { ...valid, form: "commercial", container: "campaign" },
    ]) {
      expect(acceptsSchema(value)).toBe(true);
      expect(validateStudioCommission(value).valid).toBe(true);
    }
  });

  test("refuses inconsistent form, medium and container combinations in the mirror", () => {
    const invalid = [
      { value: { ...valid, form: "podcast", medium: "picture", container: "episode" }, field: "medium" },
      { value: { ...valid, form: "film", container: "campaign" }, field: "container" },
      { value: { ...valid, form: "podcast", medium: "audio", container: "standalone" }, field: "container" },
      { value: { ...valid, form: "episodic", container: "standalone" }, field: "container" },
    ];
    for (const { value, field } of invalid) {
      expect(acceptsSchema(value)).toBe(true);
      expect(fields(value)).toContain(field);
    }
  });

  test("counts ask characters and refuses the first character above the limit", () => {
    expect(validateStudioCommission({ ...valid, ask: "a".repeat(1999) + "\u{2000B}" }).valid).toBe(true);
    const tooLong = { ...valid, ask: "a".repeat(2000) + "\u{2000B}" };
    expect(acceptsSchema(tooLong)).toBe(true);
    expect(fields(tooLong)).toContain("ask");
    expect(fields({ ...valid, ask: " " })).toContain("ask");
  });

  test("requires a person and rejects split story values and an unknown field", () => {
    for (const value of [
      { ...valid, createdBy: { kind: "system", component: "test" } },
      { ...valid, story: "documentary" },
      { ...valid, story: "interview" },
      { ...valid, unexpected: true },
    ]) {
      expect(acceptsSchema(value)).toBe(false);
      expect(validateStudioCommission(value).valid).toBe(false);
    }
  });
});

test("the common artifact type accepts the two animatic inputs", () => {
  const validate = studioCommonDefValidators["#/$defs/artifactType"]!;
  const schema = validatorFor(`${schemaIdOf("contracts/studio/common.schema.json")}#/$defs/artifactType`);
  for (const type of ["scratch-narration", "temp-score"]) {
    expect(schema(type)).toBe(true);
    expect(validate(type).valid).toBe(true);
  }
});
