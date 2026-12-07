import { loadStudioPack } from "./pack/load.ts";
import type { CatalogEntry } from "../../../../core/src/provider-catalog-entry.ts";
import type { OperationClass } from "../../../../core/src/operation-classes.ts";
import { categoryOfClass } from "../../../../core/src/provider-records.ts";

/** Normalize sourced prices to the reference job. Speech has no sourced duration bound. */
export function studioListedJobPrice(entry: CatalogEntry, operationClass: OperationClass): { micros: number | null; comparable: boolean } {
 const price = entry.listPrice;
 if (!("value" in price)) return { micros: null, comparable: false };
 const { amountMicroUsd, outputAmountMicroUsd, unit } = price.value;
 const category = categoryOfClass(operationClass);
 const reference = loadStudioPack().code.providerData.categories.find((item) => item.id === category)?.referenceJob;
 const speech = operationClass === "scratch-narration" || operationClass === "final-voice";
 let amount: number | null = null;
 switch (unit) {
  case "per_second_output": if (!speech && reference?.seconds !== undefined) amount = amountMicroUsd * reference.seconds; break;
  case "per_minute_output": if (!speech && reference?.seconds !== undefined) amount = amountMicroUsd * reference.seconds / 60; break;
  case "per_megapixel": if (reference?.width !== undefined && reference.height !== undefined) amount = amountMicroUsd * reference.width * reference.height / 1_000_000; break;
  case "per_1k_characters": if (speech && reference?.characters !== undefined) amount = amountMicroUsd * reference.characters / 1000; break;
  case "per_million_input_tokens":
   if (reference?.inputTokens !== undefined && reference.outputTokens !== undefined && outputAmountMicroUsd !== undefined) amount = (amountMicroUsd * reference.inputTokens + outputAmountMicroUsd * reference.outputTokens) / 1_000_000;
   break;
  case "per_million_output_tokens": break;
  case "per_image": if (category === "images") amount = amountMicroUsd; break;
  case "per_model": if (reference?.models !== undefined) amount = amountMicroUsd * reference.models; break;
  case "per_request":
  case "per_output": if (!speech) amount = amountMicroUsd; break;
  case "unstated": break;
 }
 if (amount === null || !Number.isFinite(amount) || amount < 0 || amount > Number.MAX_SAFE_INTEGER) return { micros: null, comparable: false };
 return { micros: Math.ceil(amount), comparable: true };
}
