import { validateProductionPlanV3 } from "@baklot/core/src/production-plan-v3.ts";
import { validateProductionPlanAudioV1 } from "@baklot/core/src/production-plan-audio-v1.ts";
import type { StudioBindingState, StudioInstrumentResult } from "@baklot/pipeline/src/hosted/studio/contract.ts";
import type { StudioDocumentInstrumentEntry } from "@baklot/pipeline/src/hosted/studio/instruments/index.ts";

const instrument = "basic-plan-schema";

function result(outcome: "pass" | "fail" | "held", reasons: readonly string[]): StudioInstrumentResult {
 return { instrument, result: outcome, checks: [{ instrument, check: "valid", result: outcome, reasons }] };
}

/** Checks schema validity, not the availability or quality of the production's media. */
export function checkPlan(medium: unknown, plan: unknown): StudioInstrumentResult {
 if (medium !== "picture" && medium !== "audio") return result("fail", ["unsupported plan medium"]);
 const validation = medium === "audio" ? validateProductionPlanAudioV1(plan) : validateProductionPlanV3(plan);
 return validation.valid
  ? result("pass", [])
  : result("fail", validation.failures.map(({ field, reason }) => `${field}: ${reason}`));
}

function run(state: StudioBindingState): StudioInstrumentResult {
 const audio = state.medium === "audio";
 const resolution = audio ? state.audioPlan : state.plan;
 if (resolution === undefined || resolution === null || !resolution.ok) {
  return result("held", ["compiled plan is unavailable"]);
 }
 return checkPlan(audio ? "audio" : "picture", resolution.plan);
}

export const planSchemaInstrument: StudioDocumentInstrumentEntry = {
 name: "Plan schema",
 labels: { valid: "Compiled plan validates" },
 controlsFile: "basic-plan-schema.json",
 input: "plan",
 run,
 runControl: (input) => {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
   return result("fail", ["control input must be an object"]);
  }
  const record = input as Record<string, unknown>;
  return checkPlan(record.medium, record.plan);
 },
};
