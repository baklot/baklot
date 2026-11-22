import { describe, expect, test } from "bun:test";
import { STUDIO_ESCALATION_APPLIED_SCHEMA_SHA256, validateStudioEscalationApplied } from "../../src/studio/escalation-applied.ts";
import { readJson } from "./harness";
import { runMirrorAgreement, zodMirror } from "./mirror-agreement";

const SCHEMA = "contracts/studio/escalation-applied.schema.json";
const FIXTURES = "contracts/studio/escalation-applied";
runMirrorAgreement(SCHEMA, zodMirror(validateStudioEscalationApplied), STUDIO_ESCALATION_APPLIED_SCHEMA_SHA256);

describe("escalation application routing is bound to its shot and model", () => {
  test("a model cannot be applied without routing", () => {
    const model = readJson(`${FIXTURES}/valid-model.json`) as Record<string, unknown>;
    const { routing: _routing, ...withoutRouting } = model;
    expect(validateStudioEscalationApplied(withoutRouting).valid).toBe(false);
  });
  test("a stop cannot write routing", () => {
    expect(validateStudioEscalationApplied(readJson(`${FIXTURES}/invalid-routing-on-stop.json`)).valid).toBe(false);
  });
  test("routing must belong to the shot", () => {
    const model = readJson(`${FIXTURES}/valid-model.json`) as { routing: Record<string, unknown> };
    expect(validateStudioEscalationApplied({ ...model, routing: { ...model.routing, artifactId: "routing/shot/SH04" } }).valid).toBe(false);
  });
  test("a model-less legacy substitution cannot be an application", () => {
    const model = readJson(`${FIXTURES}/valid-model.json`) as Record<string, unknown>;
    expect(validateStudioEscalationApplied({ ...model, outcome: { kind: "execute_substitution", substitution: "alternate_model" } }).valid).toBe(false);
  });
});
