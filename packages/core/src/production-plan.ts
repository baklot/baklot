import { z } from "zod";
import { productionPlanV3Schema } from "./production-plan-v3.ts";
import { productionPlanAudioV1Schema } from "./production-plan-audio-v1.ts";
import { validateWithZod, type StudioValidationResult } from "./studio/validation.ts";

export const PRODUCTION_PLAN_SCHEMA_SHA256 = "682ad536bd980816ce2838e55599d6b9b33fffa23e5947cd10f8b28c66dc2924";
export const productionPlanSchema = z.union([productionPlanV3Schema, productionPlanAudioV1Schema]);
export type ProductionPlan = z.infer<typeof productionPlanSchema>;
export function validateProductionPlan(value: unknown): StudioValidationResult<ProductionPlan> {
  return validateWithZod(productionPlanSchema, value);
}
