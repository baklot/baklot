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
  test("a model application records the ceiling the passkey allowed, and only a model application does", () => {
    expect(validateStudioEscalationApplied(readJson(`${FIXTURES}/invalid-model-without-ceiling.json`)).valid).toBe(false);
    const model = readJson(`${FIXTURES}/valid-model.json`) as Record<string, unknown>;
    expect(validateStudioEscalationApplied(model).valid).toBe(true);
    expect(validateStudioEscalationApplied({ ...model, ceilingMicros: 0 }).valid).toBe(false);
    expect(validateStudioEscalationApplied({ ...model, ceilingMicros: 1.5 }).valid).toBe(false);
    const stop = readJson(`${FIXTURES}/valid-stop.json`) as Record<string, unknown>;
    expect(validateStudioEscalationApplied({ ...stop, ceilingMicros: 1_000_000 }).valid).toBe(false);
  });
});
