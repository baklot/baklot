import { createHash } from "node:crypto";
import { mkdtemp, open, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { paidFetch } from "../../../core/src/spend-authority.ts";
import type { OperationClass } from "../../../core/src/operation-classes.ts";
import { elevenLabsRequestShape } from "../../../core/src/elevenlabs-request-shape.ts";
import type { StudioMediaTransport, StudioPreparedTransport, StudioSendContext, StudioSendResult } from "../../../pipeline/src/hosted/studio/contract.ts";
import { STUDIO_MEDIA_MAX_BYTES } from "../../../pipeline/src/hosted/studio/media-store.ts";
import { responseContainsCredential } from "../../../core/src/secret-scan.ts";

export const STUDIO_DIRECT_AUDIO_MAX_BYTES = STUDIO_MEDIA_MAX_BYTES;
export interface StudioElevenLabsTransportOptions {
  readonly fetch?: typeof fetch;
  /** Optional tighter bound and staging root for local callers and tests. */
  readonly maxBytes?: number;
  readonly spoolRoot?: string;
}
export class StudioElevenLabsRefused extends Error {
  constructor(message: string) { super(message); this.name = "StudioElevenLabsRefused"; }
}
interface Handle { readonly provider: "elevenLabs"; readonly model: string; readonly operationClass: OperationClass; readonly endpointId: "elevenlabs.tts" | "elevenlabs.sfx"; readonly url: string; readonly body: string }
const hash = (body: string): string => createHash("sha256").update(body).digest("hex");
const format = "?output_format=mp3_44100_128";

/** Copies only bounded response bytes into a caller-owned file. */
async function spoolDirectAudio(response: Response, file: FileHandle, maxBytes: number): Promise<number> {
  const rawLength = response.headers.get("content-length");
  const encoding = (response.headers.get("content-encoding") ?? "").trim().toLowerCase() || "identity";
  let length: number | null = null;
  if (rawLength !== null) {
    length = /^\d+$/.test(rawLength) ? Number(rawLength) : NaN;
    if (!Number.isSafeInteger(length) || length < 1 || (encoding === "identity" && length > maxBytes)) {
      if (response.body) await response.body.cancel().catch(() => { });
      throw new Error("Invalid audio length");
    }
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing audio");
  let size = 0;
  try {
    for (; ;) {
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value;
      if (chunk.byteLength > maxBytes - size || (encoding === "identity" && length !== null && chunk.byteLength > length - size)) throw new Error("Audio exceeds its bound");
      let written = 0;
      while (written < chunk.byteLength) {
        const result = await file.write(chunk, written, Math.min(1024 * 1024, chunk.byteLength - written), size + written);
        if (result.bytesWritten < 1) throw new Error("Audio staging failed");
        written += result.bytesWritten;
      }
      size += chunk.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => { });
    reader.releaseLock();
  }
  if (size < 1 || (encoding === "identity" && length !== null && length !== size) || (await file.stat()).size !== size) throw new Error("Audio length changed");
  return size;
}

async function readAudioBytes(file: FileHandle, buffer: Uint8Array, position: number): Promise<void> {
  let offset = 0;
  while (offset < buffer.byteLength) {
    const result = await file.read(buffer, offset, buffer.byteLength - offset, position + offset);
    if (result.bytesRead < 1) throw new Error("Audio staging changed");
    offset += result.bytesRead;
  }
}

/** Retains the existing credential rules without loading a large audio file. */
async function audioContainsCredential(file: FileHandle, size: number, credential: string): Promise<boolean> {
  const pageSize = 1024 * 1024;
  if (size <= pageSize) {
    const bytes = Buffer.allocUnsafe(size);
    await readAudioBytes(file, bytes, 0);
    return responseContainsCredential(bytes, credential);
  }
  if (!credential) return true;
  const raw = Buffer.from(credential);
  const escaped = Buffer.from(JSON.stringify(credential).slice(1, -1));
  const patterns = (raw.equals(escaped) ? [raw] : [raw, escaped]).filter(pattern => pattern.length <= size);
  const overlap = Math.max(0, ...patterns.map(pattern => pattern.length - 1));
  const buffer = Buffer.allocUnsafe(pageSize + overlap);
  const prefix = Buffer.allocUnsafe(3);
  await readAudioBytes(file, prefix, 0);
  const skip = prefix[0] === 0xef && prefix[1] === 0xbb && prefix[2] === 0xbf ? 3 : 0;
  let position = 0, tail = 0, leading = true;
  while (position < size) {
    const count = Math.min(pageSize, size - position);
    await readAudioBytes(file, buffer.subarray(tail, tail + count), position);
    const content = buffer.subarray(0, tail + count);
    if (patterns.some(pattern => content.includes(pattern))) return true;
    if (leading) {
      for (let index = tail + Math.max(0, skip - position); index < tail + count; index++) {
        const value = buffer[index]!;
        if (value === 0x20 || value === 0x0a || value === 0x0d || value === 0x09) continue;
        if (value === 0x7b || value === 0x5b || value === 0x22) return true;
        leading = false;
        break;
      }
    }
    tail = Math.min(overlap, content.length);
    if (tail) content.copy(buffer, 0, content.length - tail);
    position += count;
  }
  return false;
}

async function fileContainsCredential(path: string, size: number, credential: string): Promise<boolean> {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== size) throw new Error("Audio staging changed");
    return await audioContainsCredential(file, size, credential);
  } finally { await file.close(); }
}

/** Synchronous audio routes. Neither route requires a poll or a media download. */
export function createStudioElevenLabsTransport(options: StudioElevenLabsTransportOptions = {}): StudioMediaTransport {
  const maxAudioBytes = options.maxBytes ?? STUDIO_DIRECT_AUDIO_MAX_BYTES;
  if (!Number.isSafeInteger(maxAudioBytes) || maxAudioBytes < 1 || maxAudioBytes > STUDIO_DIRECT_AUDIO_MAX_BYTES) throw new StudioElevenLabsRefused("Invalid audio byte limit");
  const spoolRoot = options.spoolRoot ?? tmpdir();
  if (!isAbsolute(spoolRoot)) throw new StudioElevenLabsRefused("Invalid audio spool root");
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
      let directory: string | undefined, disposal: Promise<void> | undefined, response: Response | undefined;
      const dispose = (): Promise<void> => {
        disposal ??= Promise.resolve().then(async () => {
          if (directory !== undefined) await rm(directory, { recursive: true, force: true });
        }).catch(() => { });
        return disposal;
      };
      try {
        response = await paidFetch(endpoint, h.url, { method: "POST", headers: { "xi-api-key": context.apiKey, "content-type": "application/json", accept: "audio/mpeg" }, body: h.body, redirect: "error" }, options.fetch);
        const characterCost = response.headers.get("character-cost");
        const requestId = response.headers.get("request-id");
        if ((characterCost !== null && responseContainsCredential(characterCost, context.apiKey)) || (requestId !== null && responseContainsCredential(requestId, context.apiKey))) throw new Error();
        const receipt = { httpStatus: response.status, headers: characterCost === null ? {} : { "character-cost": characterCost } };
        if (!response.ok) throw new Error();
        const mediaType = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
        if (mediaType !== "audio/mpeg") throw new Error();
        directory = await mkdtemp(join(spoolRoot, "baklot-studio-send-"));
        const path = join(directory, "result");
        const handle = await open(path, "wx", 0o600);
        let bytes: number;
        try { bytes = await spoolDirectAudio(response, handle, maxAudioBytes); }
        finally { await handle.close(); }
        if (await fileContainsCredential(path, bytes, context.apiKey)) throw new Error();
        return { providerJobId: requestId || null, result: { file: { path, bytes, dispose }, mediaType }, receipt };
      } catch {
        if (response?.body && !response.body.locked) await response.body.cancel().catch(() => { });
        await dispose();
        throw new StudioElevenLabsRefused("ElevenLabs submission outcome is unknown");
      }
    },
  };
}
