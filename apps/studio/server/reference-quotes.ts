import { loadStudioPack } from "../../../packages/pipeline/src/hosted/studio/pack/load.ts";
import { quoteFromRate, SERVICE_CAPABILITY } from "../../../packages/cli/src/studio/quote-source.ts";
import type { CatalogEntry, FactSource } from "../../../packages/core/src/provider-catalog-entry.ts";
import { studioRouteFor } from "../../../packages/core/src/provider-endpoints.ts";
import type { OperationClass } from "../../../packages/core/src/operation-classes.ts";
import { categoryOfClass } from "../../../packages/core/src/provider-records.ts";
import { StateConflict } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { TariffRepository } from "../../../packages/pipeline/src/hosted/tariff-state.ts";
import type { StudioGenerationRequest, StudioInputRef, StudioMediaRequest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { interpretationQuote } from "../../../packages/pipeline/src/hosted/studio/interpretation-pricing.ts";
import type { StudioReferenceQuote, StudioReferenceQuotePort, StudioReferenceSource } from "../../../packages/pipeline/src/hosted/studio/reference-quote.ts";
import type { StudioServerDeps } from "./deps.ts";
import { textModelFactsOf } from "./model-facts.ts";

function sourceOf(source: FactSource): StudioReferenceSource {
 return { label: source.title ?? source.url ?? source.kind, url: source.url ?? null, observedAt: source.observedAt };
}

/** Only fields consumed by quoteFromRate matter. No request leaves this process. */
function referenceRequest(entry: CatalogEntry, cls: OperationClass): StudioGenerationRequest | StudioMediaRequest | null {
 const job = loadStudioPack().code.providerData.categories.find((category) => category.id === categoryOfClass(cls))?.referenceJob;
 if (job === undefined) return null;
 const common = { schemaVersion: 1 as const, operationClass: cls, provider: entry.provider, model: entry.model };
 const input: StudioInputRef = { artifactId: "reference", revision: 1, digest: "reference", mediaType: "video/mp4", durationSeconds: job.seconds ?? null };
 switch (cls) {
  case "shot-video": return { ...common, shotId: "reference", prompt: "", steering: [], width: 0, height: 0, aspect: "16:9", fps: null, frames: null, durationSeconds: job.seconds ?? null, audioMode: null, startFrame: null, seed: null };
  case "poc-study": case "board-study": case "shot-still":
   return job.width === undefined || job.height === undefined ? null : { ...common, kind: "image", prompt: "", steering: [], width: job.width, height: job.height, aspect: "16:9" };
  case "still-edit": return { ...common, kind: "image_edit", base: input, instruction: "", area: null };
  case "shot-edit": return { ...common, kind: "video_edit", base: input, instruction: "", area: null };
  case "model-3d": return { ...common, kind: "mesh", images: [], textured: false };
  case "scratch-narration": case "final-voice":
   return job.characters === undefined ? null : { ...common, kind: "speech", text: "x".repeat(job.characters), voice: { provider: "elevenLabs", id: "reference" }, languageCode: null, settings: null };
  case "sound-effect": return job.seconds === undefined ? null : { ...common, kind: "sound_effect", description: "", durationSeconds: job.seconds };
  case "lip-sync": return { ...common, kind: "lip_sync", video: input, audio: input };
  case "temp-score": case "score": return job.seconds === undefined ? null : { ...common, kind: "music", brief: "", title: "", durationSeconds: job.seconds, instrumental: true };
  default: return null;
 }
}

/** Offline reference prices use the same sourced rates and tariff verifier as admission. */
export function studioReferenceQuotes(deps: StudioServerDeps, accountId: string): StudioReferenceQuotePort {
 const tariffs = new TariffRepository(deps.db, accountId, deps.pricing?.trustedTariffKeys ?? {}, () => deps.clock.now());
 return {
  async quote(entry, operationClass): Promise<StudioReferenceQuote> {
   const common = { provider: entry.provider, model: entry.model, operationClass };
   const none = (): StudioReferenceQuote => ({ ...common, basis: "none", maximumMicroUsd: null, source: null });
   if (entry.provider === "atlasCloud") return { ...common, basis: "vendor_prices_each_request", maximumMicroUsd: null, source: "value" in entry.listPrice ? sourceOf(entry.listPrice.source) : null };
   if (entry.provider === "oxen") {
    const route = studioRouteFor(entry.provider, operationClass);
    if (route === null) return none();
    try {
     const tariff = await deps.db.transaction((tx) => tariffs.currentInTransaction(tx, route.endpointId, entry.model));
     if (tariff.statement.capability !== SERVICE_CAPABILITY[operationClass]) return none();
     return { ...common, basis: "tariff", maximumMicroUsd: tariff.statement.maximumMicros, source: { label: tariff.statement.evidenceUrl, url: tariff.statement.evidenceUrl, observedAt: new Date(tariff.statement.validFromMs).toISOString(), dateKind: "valid_from" } };
    } catch (error) { if (error instanceof StateConflict) return none(); throw error; }
   }
   if (categoryOfClass(operationClass) === "language") {
    const facts = textModelFactsOf(entry.provider, entry.model);
    const job = loadStudioPack().code.providerData.categories.find((category) => category.id === "language")?.referenceJob;
    if (facts === null || job?.inputTokens === undefined || job.outputTokens === undefined) return none();
    const maximum = interpretationQuote(facts, { countedInput: job.inputTokens, outputCap: job.outputTokens, today: new Date(deps.clock.now()).toISOString().slice(0, 10) });
    if (maximum === null || maximum < 1) return none();
    return { ...common, basis: "token_rate", maximumMicroUsd: maximum, source: { label: facts.rateSource.url, url: facts.rateSource.url, observedAt: facts.rateSource.observedAt } };
   }
   const request = referenceRequest(entry, operationClass);
   if (request === null || !("value" in entry.quoteRate)) return none();
   const maximum = quoteFromRate(entry, request);
   if (maximum === null) return none();
   // A per-character price has a smaller valid request than the reference job: one billable character, priced by admission's own function.
   const minimum = "kind" in request && request.kind === "speech" ? quoteFromRate(entry, { ...request, text: "x" }) : undefined;
   return { ...common, basis: "catalog_rate", maximumMicroUsd: maximum, ...(minimum === undefined ? {} : { minimumMicroUsd: minimum }), source: sourceOf(entry.quoteRate.source) };
  }
 };
}
