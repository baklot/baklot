import { loadStudioPack } from "./pack/load.ts";
import { lookupTextModelFacts } from "../../../../providers/src/text-model-facts.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../provider-catalog.ts";
import { readStudioPolicy } from "./production.ts";
import { studioClassReadiness } from "./class-readiness.ts";
import { quoteRefusal, type InterpretationMediaKind } from "./interpretation-pricing.ts";
import type { StudioAgentReadinessPort } from "./agent-ports.ts";

/**
 * The agent readiness port backed by the providers lane: the sourced model facts, the saved keys and the spending caps
 * decide whether a model can do the work. It is read-only. It never selects or sends a model request, and it reserves or
 * quotes nothing. A model without captured facts is refused. The server supplies the port on the runtime. The studio
 * facade never imports this module, so the facade's import closure holds no providers module (front-door.test.ts).
 *
 * The catalog is read through the given source. The process uses providersAgentReadiness, which reads the process catalog.
 */
export function providersAgentReadinessOver(catalogOf: () => ProviderCatalog): StudioAgentReadinessPort {
  return async (rt, address, input) => {
    const catalog = catalogOf();
    const policy = await readStudioPolicy(rt.db, address);
    const now = (rt.clock ?? Date.now)();
    const available = await studioClassReadiness(rt.db, address.accountId, input.operationClass, {
      commercial: policy.nonCommercial !== true, pin: null, draft: "any", catalog, now,
    });
    if (available.kind === "no_cap") return { state: "held", reason: "spend_refused", cause: "cap_unset" };
    if (available.kind === "needs_key") return { state: "held", reason: "credential_unavailable", cause: "key_missing" };
    if (available.kind !== "ready") return { state: "held", reason: "route_unavailable", cause: "model_unavailable" };
    const capability = input.medium === "image" ? "readsImages" : input.medium === "video" ? "readsVideo" : input.medium === "audio" ? "readsAudio" : null;
    const modalities: InterpretationMediaKind[] = input.medium === "video" ? ["video", "image", "audio"] : input.medium === "text" ? [] : [input.medium];
    const eligible = available.candidates.some(({ provider, model }) => {
      if (provider !== "openai" && provider !== "gemini") return false;
      const entry = catalog.entry(provider, model);
      const fact = capability === null ? null : entry?.capabilities[capability];
      if (capability !== null && (fact === undefined || fact === null || !("value" in fact) || fact.value !== true)) return false;
      const facts = lookupTextModelFacts(provider, model, loadStudioPack().code.providerData.text);
      return facts.ok && quoteRefusal(facts.facts, new Date(now).toISOString().slice(0, 10), { outputCap: input.maxOutputTokens, modalities }) === null;
    });
    return eligible ? { state: "ready" } : { state: "held", reason: "route_unavailable", cause: "model_unavailable" };
  };
}

/** The port the process supplies: the providers lane's facts over the process catalog. */
export const providersAgentReadiness: StudioAgentReadinessPort = providersAgentReadinessOver(loadProviderCatalog);
