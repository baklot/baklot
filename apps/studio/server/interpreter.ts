import { loadStudioPack } from "../../../packages/pipeline/src/hosted/studio/pack/load.ts";
/**
 * The studio's hosted change interpreter (Phase D, IN3; decisions L76 to L82). The pipeline interpreter is built over a text
 * port, which this module supplies from the providers' transports (IN2), the saved keys in the vault at the credential
 * revision, and the one vendor fetch the process holds. Locally that fetch is the guard that serves the wire fakes; deployed
 * it is the platform fetch. Nothing here stores a key, a prompt or an answer: the interpreter records digests and usage.
 */
import { createHostedChangeInterpreter, type InterpretationWireRequest, type PreparedInterpretationCall, type StudioTextPort } from "../../../packages/pipeline/src/hosted/studio/interpretation.ts";
import type { StudioChangeInterpreter } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { countTextInput, prepareTextRequest, sendTextRequest, type PreparedTextRequest } from "../../../packages/providers/src/text-interpretation.ts";
import { lookupTextModelFacts, type TextProvider } from "../../../packages/providers/src/text-model-facts.ts";
import type { CredentialProvider } from "../../../packages/cli/src/hosted-vault/credential-vault.ts";
import type { StudioServerDeps } from "./deps.ts";
import { studioVault } from "./vault.ts";

export interface StudioInterpreterOptions {
 /** The clock skew the lease check tolerates; the same bound the controller uses. */
 readonly maxClockSkewMs: number;
}

function isTextProvider(value: string): value is TextProvider {
 return value === "openai" || value === "gemini";
}

/** The prepared request a call carries as its handle. A handle this port did not make is refused, never sent. */
function preparedOf(call: PreparedInterpretationCall): PreparedTextRequest {
 const handle: unknown = call.handle;
 if (typeof handle !== "object" || handle === null) throw new Error("the interpretation call was not prepared by the studio text port");
 if (typeof Reflect.get(handle, "transportDigest") !== "string" || typeof Reflect.get(handle, "countBody") !== "string") {
  throw new Error("the interpretation call was not prepared by the studio text port");
 }
 return handle as PreparedTextRequest;
}

function callOf(prepared: PreparedTextRequest): PreparedInterpretationCall {
 return {
  transport: { endpointId: prepared.endpointId, url: prepared.url, method: prepared.method, bodyDigest: prepared.bodyDigest },
  parameters: {
   outputCap: prepared.parameters.outputCap,
   thinkingDisabled: prepared.parameters.thinkingDisabled,
   instructionsDigest: prepared.instructionsDigest,
   schemaDigest: prepared.schemaDigest,
  },
  handle: prepared,
 };
}

/**
 * The text port over the providers' transports. Count and send both reach the vendor through `deps.vendorFetch`. The
 * interpreter opens the hosted scope and permit around them; this port does not.
 */
export function studioTextPortOf(deps: StudioServerDeps): StudioTextPort {
 return {
  factsOf(provider, model) {
   if (!isTextProvider(provider)) return null;
   const found = lookupTextModelFacts(provider, model, loadStudioPack().code.providerData.text);
   return found.ok ? found.facts : null;
  },
  prepare(model, request: InterpretationWireRequest) {
   if (!isTextProvider(model.provider)) throw new Error(`no text transport for ${model.provider}`);
   const found = lookupTextModelFacts(model.provider, model.model, loadStudioPack().code.providerData.text);
   if (!found.ok) throw new Error(found.reason);
   return callOf(prepareTextRequest(found.facts, request));
  },
  async count(call, options) {
   const outcome = await countTextInput(preparedOf(call), {
    resolveCredential: options.resolveCredential,
    authorize: options.authorize,
    arm: options.arm,
    fetchImpl: deps.vendorFetch,
   });
   if (!outcome.ok) return { ok: false, status: outcome.status };
   return { ok: true, inputTokens: outcome.evidence.inputTokens, evidenceDigest: outcome.evidence.evidenceDigest };
  },
  async send(call, options) {
   const outcome = await sendTextRequest(preparedOf(call), { apiKey: options.apiKey, fetchImpl: deps.vendorFetch });
   if (!outcome.ok) return { ok: false, status: outcome.status };
   const { providerResponseId, answer, receipt, model } = outcome.response;
   return { ok: true, providerResponseId, answer, receipt, model };
  },
 };
}

/** The account's saved key for one provider at one credential revision, read from the vault. Null when none is held. */
export function keysOf(deps: Pick<StudioServerDeps, "db" | "vaultMaster" | "clock">): (accountId: string, provider: string, credentialRevision: number) => Promise<string | null> {
 const vault = studioVault(deps);
 return async (accountId, provider, credentialRevision) => {
  if (!isTextProvider(provider)) return null;
  const credential: CredentialProvider = provider;
  return vault.retrieveForWorker({ accountId }, credential, credentialRevision);
 };
}

/** The change interpreter the studio runtime carries. It is always present; a request is held until the owner has set its limits and a key is saved. */
export function studioChangeInterpreterOf(deps: StudioServerDeps, options: StudioInterpreterOptions): StudioChangeInterpreter {
 return createHostedChangeInterpreter({
  db: deps.db,
  text: studioTextPortOf(deps),
  keys: keysOf(deps),
  clock: () => deps.clock.now(),
  maxClockSkewMs: options.maxClockSkewMs,
 });
}
