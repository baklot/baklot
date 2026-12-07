import { loadStudioPack } from "../../../packages/pipeline/src/hosted/studio/pack/load.ts";
import type { FetchImpl } from "../../../packages/core/src/spend-authority.ts";
import { operationTransportDigest } from "../../../packages/pipeline/src/hosted/operation-state.ts";
import { StateConflict } from "../../../packages/pipeline/src/hosted/production-state.ts";
import type { StudioPreparedTransport } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import type { StudioModelPort } from "../../../packages/pipeline/src/hosted/studio/model-call.ts";
import { consumeStudioConsentWireGrant } from "../../../packages/pipeline/src/hosted/studio/audio/consent-fence.ts";
import { deleteGeminiFile, uploadGeminiFile } from "../../../packages/providers/src/gemini-files.ts";
import { countTextInput, prepareTextRequest, sendTextRequest, type PreparedTextRequest } from "../../../packages/providers/src/text-interpretation.ts";
import { lookupTextModelFacts } from "../../../packages/providers/src/text-model-facts.ts";
import { textModelFactsOf, textProviderOf } from "./model-facts.ts";

function preparedOf(call: StudioPreparedTransport): PreparedTextRequest {
 const handle = call.handle;
 if (typeof handle !== "object" || handle === null || typeof Reflect.get(handle, "transportDigest") !== "string" || typeof Reflect.get(handle, "countBody") !== "string") throw new Error("the model call was not prepared by the studio model port");
 const prepared = handle as PreparedTextRequest;
 if (prepared.endpointId !== call.transport.endpointId || prepared.url !== call.transport.url || prepared.method !== call.transport.method || prepared.bodyDigest !== call.transport.bodyDigest) throw new Error("the model call's transport changed");
 return prepared;
}

/** The same provider request builder used by Change, plus the free Files API for media. */
export function studioModelPortOf(vendorFetch: FetchImpl): StudioModelPort {
 return {
  factsOf(provider, model) {
   return textModelFactsOf(provider, model);
  },
  prepare(model, operationClass, request) {
   if (!textProviderOf(model.provider)) throw new Error(`no model transport for ${model.provider}`);
   const facts = lookupTextModelFacts(model.provider, model.model, loadStudioPack().code.providerData.text);
   if (!facts.ok) throw new Error(facts.reason);
   if (typeof request.schema !== "object" || request.schema === null || Array.isArray(request.schema)) throw new Error("the answer schema must be an object");
   const prepared = prepareTextRequest(facts.facts, {
    instructions: request.instructions, userMessage: "", schemaName: "studio_model_result", schema: request.schema,
    parts: request.parts, maxOutputTokens: request.maxOutputTokens,
   });
   return { operationClass, transport: { endpointId: prepared.endpointId, url: prepared.url, method: prepared.method, bodyDigest: prepared.bodyDigest }, handle: prepared };
  },
  async count(call, options) {
   const result = await countTextInput(preparedOf(call), { ...options, fetchImpl: vendorFetch });
   return result.ok ? { ok: true, inputTokens: result.evidence.inputTokens, evidenceDigest: result.evidence.evidenceDigest } : { ok: false, status: result.status };
  },
  async send(call, options) {
   // The grant is spent only as the request reaches fetch, so a refusal before that point leaves it unspent and no request was sent.
   const prepared = preparedOf(call);
   if (operationTransportDigest(call.transport) !== options.consent.transportDigest) throw new StateConflict("recording consent wire clearance unavailable");
   const result = await sendTextRequest(prepared, {
    apiKey: options.apiKey,
    fetchImpl: (input, init) => {
     consumeStudioConsentWireGrant(options.consent);
     return vendorFetch(input, init);
    },
   });
   return result.ok ? { ok: true, ...result.response } : { ok: false, status: result.status };
  },
  upload(bytes, mediaType, options) {
   return uploadGeminiFile(bytes, mediaType, { ...options, fetchImpl: vendorFetch });
  },
  delete(name, options) {
   return deleteGeminiFile(name, { ...options, fetchImpl: vendorFetch });
  },
 };
}
