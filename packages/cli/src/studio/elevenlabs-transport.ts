import { createHash } from "node:crypto";
import { paidFetch } from "../../../core/src/spend-authority.ts";
import type { OperationClass } from "../../../core/src/operation-classes.ts";
import { elevenLabsRequestShape } from "../../../core/src/elevenlabs-request-shape.ts";
import type { StudioMediaTransport, StudioPreparedTransport, StudioSendContext, StudioSendResult } from "../../../pipeline/src/hosted/studio/contract.ts";
import { responseContainsCredential } from "../../../core/src/secret-scan.ts";

export interface StudioElevenLabsTransportOptions { readonly fetch?: typeof fetch }
export class StudioElevenLabsRefused extends Error {
  constructor(message: string) { super(message); this.name = "StudioElevenLabsRefused"; }
}
interface Handle { readonly provider: "elevenLabs"; readonly model: string; readonly operationClass: OperationClass; readonly endpointId: "elevenlabs.tts" | "elevenlabs.sfx"; readonly url: string; readonly body: string }
const hash = (body: string): string => createHash("sha256").update(body).digest("hex");
const format = "?output_format=mp3_44100_128";

/** Synchronous audio routes. Neither route requires a poll or a media download. */
export function createStudioElevenLabsTransport(options: StudioElevenLabsTransportOptions = {}): StudioMediaTransport {
  return {
    async prepare(request): Promise<StudioPreparedTransport> {
      if (!("kind" in request) || request.provider !== "elevenLabs") throw new StudioElevenLabsRefused("Not an ElevenLabs media request");
      const shape = elevenLabsRequestShape({ model: request.model, operationClass: request.operationClass }, request);
      if (!shape.usable) throw new StudioElevenLabsRefused(`Invalid ElevenLabs request: ${shape.reason}`);
      let endpointId: Handle["endpointId"], url: string, body: string;
      if (request.kind === "speech" && (request.operationClass === "scratch-narration" || request.operationClass === "final-voice")) {
        endpointId = "elevenlabs.tts";
        // sources/raw/fal/provider-docs/elevenLabs.md: text, voice_id, model_id, output_format; sources/raw/elevenLabs/models.md: language_code.
        url = `https://api.elevenlabs.io/v1/text-to-speech/${request.voice.id}${format}`;
        body = JSON.stringify({ text: request.text, model_id: request.model, ...(request.languageCode === null ? {} : { language_code: request.languageCode }), ...(request.settings === null ? {} : { voice_settings: request.settings }) });
      } else if (request.kind === "sound_effect" && request.operationClass === "sound-effect") {
        endpointId = "elevenlabs.sfx";
        // sources/raw/elevenLabs/sound-api.md: text, model_id, duration_seconds, output_format.
        url = `https://api.elevenlabs.io/v1/sound-generation${format}`;
        body = JSON.stringify({ text: request.description, duration_seconds: request.durationSeconds, model_id: request.model });
      } else throw new StudioElevenLabsRefused("ElevenLabs request kind and class do not match");
      const handle: Handle = Object.freeze({ provider: "elevenLabs", model: request.model, operationClass: request.operationClass, endpointId, url, body });
      return { operationClass: request.operationClass, transport: { endpointId, url, method: "POST", bodyDigest: hash(body) }, handle };
    },
    async send(prepared, context): Promise<StudioSendResult> {
      if (!context) throw new StudioElevenLabsRefused("An ElevenLabs send needs its operation and credential");
      // sources/raw/elevenLabs/response-headers.md documents speech character-cost and request-id.
      const h = prepared.handle as Handle | null;
      const op = context.operation;
      const speech = op.operationClass === "scratch-narration" || op.operationClass === "final-voice";
      const endpoint = speech ? "elevenlabs.tts" : "elevenlabs.sfx";
      const expectedUrl = speech ? /^https:\/\/api\.elevenlabs\.io\/v1\/text-to-speech\/[A-Za-z0-9_-]+\?output_format=mp3_44100_128$/ : /^https:\/\/api\.elevenlabs\.io\/v1\/sound-generation\?output_format=mp3_44100_128$/;
      if (!h || typeof h.body !== "string" || typeof h.url !== "string" || !expectedUrl.test(h.url) || (!speech && op.operationClass !== "sound-effect") || h.provider !== "elevenLabs" || op.provider !== h.provider || h.model !== op.model || h.operationClass !== op.operationClass || prepared.operationClass !== op.operationClass || h.endpointId !== endpoint || op.endpointId !== endpoint || prepared.transport.endpointId !== endpoint || prepared.transport.url !== h.url || prepared.transport.method !== "POST" || prepared.transport.bodyDigest !== hash(h.body) || !context.apiKey || h.body.includes(context.apiKey)) throw new StudioElevenLabsRefused("Prepared ElevenLabs request does not match its operation");
      let body: unknown;
      try { body = JSON.parse(h.body); } catch { throw new StudioElevenLabsRefused("Invalid ElevenLabs request"); }
      if (typeof body !== "object" || body === null || !("model_id" in body) || body.model_id !== op.model) throw new StudioElevenLabsRefused("ElevenLabs model does not match its operation");
      try {
        const response = await paidFetch(endpoint, h.url, { method: "POST", headers: { "xi-api-key": context.apiKey, "content-type": "application/json", accept: "audio/mpeg" }, body: h.body, redirect: "error" }, options.fetch);
        const characterCost = response.headers.get("character-cost");
        const requestId = response.headers.get("request-id");
        if ((characterCost !== null && responseContainsCredential(characterCost, context.apiKey)) || (requestId !== null && responseContainsCredential(requestId, context.apiKey))) throw new Error();
        const receipt = { httpStatus: response.status, headers: characterCost === null ? {} : { "character-cost": characterCost } };
        if (!response.ok) throw new Error();
        const mediaType = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
        if (mediaType !== "audio/mpeg") throw new Error();
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (!bytes.length || responseContainsCredential(bytes, context.apiKey)) throw new Error();
        return { providerJobId: requestId || null, result: { bytes, mediaType }, receipt };
      } catch { throw new StudioElevenLabsRefused("ElevenLabs submission outcome is unknown"); }
    },
  };
}
