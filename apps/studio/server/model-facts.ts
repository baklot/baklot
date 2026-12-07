import { loadStudioPack } from "../../../packages/pipeline/src/hosted/studio/pack/load.ts";
import { lookupTextModelFacts, type TextModelFacts, type TextProvider } from "../../../packages/providers/src/text-model-facts.ts";

/** The providers whose models the studio reads with. */
export function textProviderOf(provider: string): provider is TextProvider {
 return provider === "openai" || provider === "gemini";
}

/**
 * The sourced facts of a text model, or null for another provider or a model with none. They are parsed from the sourced
 * documents and need no transport, so the offline paid plan prices a read from them without loading a vendor client; the
 * studio's model port answers `factsOf` from this function too.
 */
export function textModelFactsOf(provider: string, model: string): TextModelFacts | null {
 if (!textProviderOf(provider)) return null;
 const result = lookupTextModelFacts(provider, model, loadStudioPack().code.providerData.text);
 return result.ok ? result.facts : null;
}
