import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { grantTestSpend, withSpendGrant } from "../../core/src/spend-authority.ts";
import { responseContainsCredential } from "../../core/src/secret-scan.ts";
import type { StudioMediaRequest, StudioSendContext, StudioSendResult, StudioSpooledFile } from "../../pipeline/src/hosted/studio/contract.ts";
import { checkedStudioSpooledFile } from "../../pipeline/src/hosted/studio/media-fetch.ts";
import { createElevenLabsWireFake, ELEVENLABS_FAKE_API_KEY, ELEVENLABS_FAKE_AUDIO_BYTES } from "../../providers/test/wire-fakes/elevenlabs.ts";
import { createStudioElevenLabsTransport, STUDIO_DIRECT_AUDIO_MAX_BYTES } from "../src/studio/elevenlabs-transport.ts";

const key = ELEVENLABS_FAKE_API_KEY;
const speech = (operationClass: "scratch-narration" | "final-voice"): Extract<StudioMediaRequest, { kind: "speech" }> => ({ schemaVersion: 1, operationClass, provider: "elevenLabs", model: "eleven_v3", kind: "speech", text: "A voice by the water", voice: { provider: "elevenLabs", id: "voice123" }, languageCode: "en", settings: null });
const sound: StudioMediaRequest = { schemaVersion: 1, operationClass: "sound-effect", provider: "elevenLabs", model: "eleven_text_to_sound_v2", kind: "sound_effect", description: "Rain on a window", durationSeconds: 3 };
function context(request: StudioMediaRequest): StudioSendContext {
  return { operation: { id: "operation-1", operationClass: request.operationClass, provider: "elevenLabs", model: request.model, endpointId: request.kind === "speech" ? "elevenlabs.tts" : "elevenlabs.sfx", credentialRevision: 1, providerJobId: null }, apiKey: key, async downloadMedia() { throw new Error("synchronous output must not download"); } };
}

async function withSpoolRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "baklot-audio-test-"));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}
function spooled(result: StudioSendResult): StudioSpooledFile {
  if (!("result" in result) || !("file" in result.result)) throw new Error("expected a file result");
  return result.result.file;
}

function streamedAudio(options: { chunks: readonly Uint8Array[]; length?: string; encoding?: string; failAfter?: number }) {
  const calls = { requests: 0, reads: 0, arrayBuffer: 0, cancelled: false };
  const fake = async () => {
    calls.requests++;
    let index = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        calls.reads++;
        if (options.failAfter === index) { controller.error(new Error(`upstream failed ${key}`)); return; }
        const next = options.chunks[index++];
        if (next === undefined) controller.close();
        else controller.enqueue(next);
      },
      cancel() { calls.cancelled = true; },
    }, { highWaterMark: 0 });
    const headers = new Headers({ "content-type": "audio/mpeg", "character-cost": "12", "request-id": "request_fake" });
    if (options.length !== undefined) headers.set("content-length", options.length);
    if (options.encoding !== undefined) headers.set("content-encoding", options.encoding);
    const response = new Response(body, { status: 200, headers });
    for (const method of ["arrayBuffer", "bytes", "blob", "text"]) {
      Object.defineProperty(response, method, { value: async () => { calls.arrayBuffer++; throw new Error("whole response buffering is forbidden"); } });
    }
    return response;
  };
  return { fetch: fake as typeof fetch, calls };
}

describe("ElevenLabs studio audio", () => {
  for (const request of [speech("scratch-narration"), speech("final-voice"), sound]) test(`${request.operationClass} prepares offline and sends exactly once`, async () => withSpoolRoot(async spoolRoot => {
    const fake = createElevenLabsWireFake();
    const transport = createStudioElevenLabsTransport({ fetch: fake.fetch as typeof fetch, spoolRoot });
    const prepared = await transport.prepare(request);
    expect(fake.requests).toHaveLength(0);
    const result = await withSpendGrant(grantTestSpend(), () => transport.send(prepared, context(request)));
    const file = spooled(result);
    try {
      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0]?.json).toEqual(request.kind === "speech" ? { text: request.text, model_id: request.model, language_code: "en" } : { text: "Rain on a window", duration_seconds: 3, model_id: request.model });
      expect(fake.requests[0]?.url).toContain("?output_format=mp3_44100_128");
      expect(transport.poll).toBeUndefined();
      expect(file.bytes).toBe(ELEVENLABS_FAKE_AUDIO_BYTES);
      expect((await readFile(file.path)).byteLength).toBe(ELEVENLABS_FAKE_AUDIO_BYTES);
      expect("receipt" in result && result.receipt?.httpStatus).toBe(200);
      if (request.kind === "speech") expect("receipt" in result && result.receipt?.headers["character-cost"]).toBe(String(request.text.length));
      expect(JSON.stringify(result)).not.toContain(key);
      expect(JSON.stringify(fake.requests)).not.toContain(key);
    } finally { await file.dispose(); }
  }));
  for (const request of [speech("final-voice"), sound]) test(`${request.operationClass} lost response remains unknown without retry`, async () => withSpoolRoot(async spoolRoot => {
    const fake = createElevenLabsWireFake(), transport = createStudioElevenLabsTransport({ fetch: fake.fetch as typeof fetch, spoolRoot });
    const prepared = await transport.prepare(request);
    fake.inject(request.kind === "speech" ? "elevenlabs.tts" : "elevenlabs.sfx", { kind: "network_after_accept" });
    await expect(withSpendGrant(grantTestSpend(), () => transport.send(prepared, context(request)))).rejects.toThrow("submission outcome is unknown");
    expect(fake.generations).toHaveLength(1);
    expect(fake.requests).toHaveLength(1);
  }));
  test("missing character cost remains absent and malicious headers and errors do not leak credentials", async () => withSpoolRoot(async spoolRoot => {
    const fake = createElevenLabsWireFake(), transport = createStudioElevenLabsTransport({ fetch: fake.fetch as typeof fetch, spoolRoot }), request = speech("final-voice");
    const prepared = await transport.prepare(request), ctx = context(request);
    fake.inject("elevenlabs.tts", { kind: "status", status: 200, body: new Uint8Array([1]), headers: { "content-type": "audio/mpeg" } });
    const result = await withSpendGrant(grantTestSpend(), () => transport.send(prepared, ctx));
    try { expect("receipt" in result && result.receipt?.headers).toEqual({}); }
    finally { await spooled(result).dispose(); }
    fake.inject("elevenlabs.tts", { kind: "status", status: 400, body: { message: key } });
    let error = "";
    try { await withSpendGrant(grantTestSpend(), () => transport.send(prepared, ctx)); } catch (e) { error = String(e); }
    expect(error).toContain("submission outcome is unknown");
    expect(error).not.toContain(key);
    fake.inject("elevenlabs.tts", { kind: "status", status: 200, body: new Uint8Array([1]), headers: { "content-type": "audio/mpeg", "character-cost": key } });
    await expect(withSpendGrant(grantTestSpend(), () => transport.send(prepared, ctx))).rejects.toThrow("submission outcome is unknown");
  }));
  test("documented voice settings reach the request and unknown settings are refused by name", async () => {
    const fake = createElevenLabsWireFake();
    const transport = createStudioElevenLabsTransport({ fetch: fake.fetch as typeof fetch });
    const request = { ...speech("final-voice"), model: "eleven_v4", settings: { clone_strength: 0.3, use_speaker_boost: true } };
    const prepared = await transport.prepare(request);
    const result = await withSpendGrant(grantTestSpend(), () => transport.send(prepared, context(request)));
    await spooled(result).dispose();
    const sent = fake.requests[0]?.json;
    expect(sent && typeof sent === "object" && "voice_settings" in sent ? sent.voice_settings : null).toEqual(request.settings);
    await expect(transport.prepare({ ...request, settings: { unsupported: 1 } })).rejects.toThrow("unsupported");
    for (const name of ["stability", "similarity_boost", "style", "speed"]) await expect(transport.prepare({ ...request, settings: { [name]: 0.5 } })).rejects.toThrow(name);
    await expect(transport.prepare({ ...request, settings: { clone_strength: 1.1 } })).rejects.toThrow("clone_strength");
    await expect(transport.prepare({ ...request, model: "eleven_v3" })).rejects.toThrow("clone_strength");
  });
  test("escaped credentials in a response header or error never escape", async () => {
    const fake = createElevenLabsWireFake(), transport = createStudioElevenLabsTransport({ fetch: fake.fetch as typeof fetch }), request = speech("final-voice");
    const prepared = await transport.prepare(request), ctx = context(request);
    const escaped = JSON.stringify(key).replace("x", "\\u0078");
    fake.inject("elevenlabs.tts", { kind: "status", status: 400, body: escaped });
    await expect(withSpendGrant(grantTestSpend(), () => transport.send(prepared, ctx))).rejects.toThrow("submission outcome is unknown");
    fake.inject("elevenlabs.tts", { kind: "status", status: 200, body: new Uint8Array([1]), headers: { "content-type": "audio/mpeg", "request-id": escaped } });
    await expect(withSpendGrant(grantTestSpend(), () => transport.send(prepared, ctx))).rejects.toThrow("submission outcome is unknown");
    fake.inject("elevenlabs.tts", { kind: "status", status: 200, body: new TextEncoder().encode(`{\"data\":${escaped}}`), headers: { "content-type": "audio/mpeg" } });
    await expect(withSpendGrant(grantTestSpend(), () => transport.send(prepared, ctx))).rejects.toThrow("submission outcome is unknown");
  });
  test("operation, destination, body and voice must match before any send", async () => {
    const fake = createElevenLabsWireFake(), transport = createStudioElevenLabsTransport({ fetch: fake.fetch as typeof fetch }), request = speech("final-voice");
    const prepared = await transport.prepare(request);
    await expect(transport.send(prepared, { ...context(request), operation: { ...context(request).operation, model: "another" } })).rejects.toThrow("does not match");
    await expect(transport.send({ ...prepared, transport: { ...prepared.transport, url: "https://evil.example/" } }, context(request))).rejects.toThrow("does not match");
    await expect(transport.prepare({ ...request, voice: { provider: "elevenLabs", id: "../other" } })).rejects.toThrow("voice");
    expect(fake.requests).toHaveLength(0);
  });
  test("the direct audio limit cannot be widened or configured to an invalid value", () => {
    expect(STUDIO_DIRECT_AUDIO_MAX_BYTES).toBe(2 * 1024 * 1024 * 1024);
    for (const maxBytes of [0, -1, 1.5, STUDIO_DIRECT_AUDIO_MAX_BYTES + 1]) {
      expect(() => createStudioElevenLabsTransport({ maxBytes })).toThrow("Invalid audio byte limit");
    }
    expect(() => createStudioElevenLabsTransport({ spoolRoot: "relative" })).toThrow("Invalid audio spool root");
  });
  for (const request of [speech("scratch-narration"), speech("final-voice"), sound]) test(`${request.operationClass} returns exact bounded chunked and declared-length audio`, async () => withSpoolRoot(async spoolRoot => {
    for (const headers of [{}, { length: "8" }, { length: "4", encoding: "gzip" }, { length: "9", encoding: "gzip" }]) {
      const fake = streamedAudio({ ...headers, chunks: [new Uint8Array([1, 2, 3, 4]), new Uint8Array([5, 6, 7, 8])] });
      const transport = createStudioElevenLabsTransport({ fetch: fake.fetch, maxBytes: 8, spoolRoot });
      const prepared = await transport.prepare(request);
      const result = await withSpendGrant(grantTestSpend(), () => transport.send(prepared, context(request)));
      const file = spooled(result);
      try {
        expect(isAbsolute(file.path)).toBe(true);
        expect(dirname(dirname(file.path))).toBe(spoolRoot);
        expect((await stat(file.path)).mode & 0o777).toBe(0o600);
        expect(file.bytes).toBe(8);
        expect(await checkedStudioSpooledFile(file)).toBe(file.path);
        expect(await readFile(file.path)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
        expect(result.providerJobId).toBe("request_fake");
        expect("receipt" in result && result.receipt?.headers["character-cost"]).toBe("12");
        expect(fake.calls.requests).toBe(1); expect(fake.calls.arrayBuffer).toBe(0); expect(fake.calls.reads).toBeGreaterThan(0);
      } finally { await file.dispose(); await file.dispose(); }
      expect(await readdir(spoolRoot)).toEqual([]);
    }
  }));
  test("oversized and invalid length headers refuse before reading and remove the spool", async () => withSpoolRoot(async spoolRoot => {
    const request = speech("final-voice");
    for (const headers of [{ length: "9" }, { length: "0" }, { length: "-1" }, { length: "1.5" }, { length: "9007199254740992" }, { length: "-1", encoding: "gzip" }]) {
      const fake = streamedAudio({ ...headers, chunks: [new Uint8Array([1])] });
      const transport = createStudioElevenLabsTransport({ fetch: fake.fetch, maxBytes: 8, spoolRoot });
      const prepared = await transport.prepare(request);
      await expect(withSpendGrant(grantTestSpend(), () => transport.send(prepared, context(request)))).rejects.toThrow("submission outcome is unknown");
      expect(fake.calls.requests).toBe(1); expect(fake.calls.reads).toBe(0);
      expect(fake.calls.arrayBuffer).toBe(0); expect(fake.calls.cancelled).toBe(true);
      expect(await readdir(spoolRoot)).toEqual([]);
    }
  }));
  for (const request of [speech("final-voice"), sound]) test(`${request.operationClass} bounds chunked audio and never retries an accepted overrun`, async () => withSpoolRoot(async spoolRoot => {
    for (const headers of [{}, { length: "4", encoding: "gzip" }]) {
      const fake = streamedAudio({ ...headers, chunks: [new Uint8Array(5).fill(1), new Uint8Array(4).fill(2)] });
      const transport = createStudioElevenLabsTransport({ fetch: fake.fetch, maxBytes: 8, spoolRoot });
      const prepared = await transport.prepare(request);
      await expect(withSpendGrant(grantTestSpend(), () => transport.send(prepared, context(request)))).rejects.toThrow("submission outcome is unknown");
      expect(fake.calls.requests).toBe(1); expect(fake.calls.reads).toBe(2);
      expect(fake.calls.arrayBuffer).toBe(0); expect(fake.calls.cancelled).toBe(true);
      expect(await readdir(spoolRoot)).toEqual([]);
    }
  }));
  test("short and overlong identity bodies, empty audio and interrupted streams remain unknown", async () => withSpoolRoot(async spoolRoot => {
    const request = speech("final-voice");
    for (const sample of [
      { length: "6", chunks: [new Uint8Array(4).fill(1)] },
      { length: "4", chunks: [new Uint8Array(5).fill(1)] },
      { length: "4", encoding: "", chunks: [new Uint8Array(5).fill(1)] },
      { chunks: [new Uint8Array(4).fill(1)], failAfter: 1 },
      { chunks: [] },
    ]) {
      const fake = streamedAudio(sample), transport = createStudioElevenLabsTransport({ fetch: fake.fetch, maxBytes: 8, spoolRoot });
      const prepared = await transport.prepare(request);
      let failure = "";
      try { await withSpendGrant(grantTestSpend(), () => transport.send(prepared, context(request))); } catch (error) { failure = String(error); }
      expect(failure).toContain("submission outcome is unknown"); expect(failure).not.toContain(key);
      expect(fake.calls.requests).toBe(1); expect(fake.calls.arrayBuffer).toBe(0);
      expect(await readdir(spoolRoot)).toEqual([]);
    }
  }));
  test("credentials split across audio chunks and oversized JSON-shaped bodies are not retained", async () => withSpoolRoot(async spoolRoot => {
    const request = speech("final-voice"), encoder = new TextEncoder();
    const escaped = JSON.stringify(key).replace("x", "\\u0078");
    const json = encoder.encode(`{\"data\":${escaped}}`);
    const largeJson = new Uint8Array(1024 * 1024 + 1).fill(0x20); largeJson[0] = 0x7b;
    const largeBinary = new Uint8Array(1024 * 1024 + 64).fill(0x61);
    largeBinary.set(encoder.encode(key), 1024 * 1024 - 5);
    const delayedJson = new Uint8Array(1024 * 1024 + 1).fill(0x20);
    delayedJson.set([0xef, 0xbb, 0xbf]); delayedJson[delayedJson.length - 1] = 0x7b;
    for (const chunks of [
      [encoder.encode(`prefix ${key.slice(0, 5)}`), encoder.encode(`${key.slice(5)} suffix`)],
      [json.subarray(0, 11), json.subarray(11)],
      [largeJson],
      [largeBinary],
      [delayedJson],
    ]) {
      const fake = streamedAudio({ chunks });
      const transport = createStudioElevenLabsTransport({ fetch: fake.fetch, spoolRoot });
      const prepared = await transport.prepare(request);
      let failure = "";
      try { await withSpendGrant(grantTestSpend(), () => transport.send(prepared, context(request))); } catch (error) { failure = String(error); }
      expect(failure).toContain("submission outcome is unknown"); expect(failure).not.toContain(key);
      expect(fake.calls.requests).toBe(1); expect(fake.calls.arrayBuffer).toBe(0);
      expect(await readdir(spoolRoot)).toEqual([]);
    }
  }));
  test("file scanner matches byte scanner around the 1 MiB boundary", async () => withSpoolRoot(async spoolRoot => {
    const request = speech("final-voice"), encoder = new TextEncoder(), boundary = 1024 * 1024;
    const below = new Uint8Array(boundary - 1).fill(0x61);
    const exact = new Uint8Array(boundary).fill(0x61);
    const above = new Uint8Array(boundary + 1).fill(0x61);
    const splitKey = new Uint8Array(boundary + 64).fill(0x61);
    splitKey.set(encoder.encode(key), boundary - 5);
    const escapedBinary = new Uint8Array(boundary + 64).fill(0x61);
    escapedBinary.set(encoder.encode(key.replace("x", "\\u0078")), boundary - 3);
    const largeJson = new Uint8Array(boundary + 1).fill(0x20); largeJson[0] = 0x7b;
    const bomJson = new Uint8Array(boundary + 1).fill(0x20); bomJson.set([0xef, 0xbb, 0xbf]); bomJson[bomJson.length - 1] = 0x22;
    const bomBinary = new Uint8Array(boundary + 1).fill(0x20); bomBinary.set([0xef, 0xbb, 0xbf]); bomBinary[bomBinary.length - 1] = 0x61;
    const escaped = encoder.encode(`{\"nested\":${JSON.stringify(key).replace("x", "\\u0078")}}`);
    for (const bytes of [below, exact, above, splitKey, escapedBinary, largeJson, bomJson, bomBinary, escaped]) {
      const split = Math.min(boundary - 3, bytes.length);
      const fake = streamedAudio({ chunks: [bytes.subarray(0, split), bytes.subarray(split)] });
      const transport = createStudioElevenLabsTransport({ fetch: fake.fetch, spoolRoot });
      const prepared = await transport.prepare(request);
      if (responseContainsCredential(bytes, key)) {
        await expect(withSpendGrant(grantTestSpend(), () => transport.send(prepared, context(request)))).rejects.toThrow("submission outcome is unknown");
      } else {
        const result = await withSpendGrant(grantTestSpend(), () => transport.send(prepared, context(request)));
        const file = spooled(result);
        try {
          expect(file.bytes).toBe(bytes.length);
          expect(await readFile(file.path)).toEqual(Buffer.from(bytes));
        } finally { await file.dispose(); }
      }
      expect(fake.calls.arrayBuffer).toBe(0);
      expect(await readdir(spoolRoot)).toEqual([]);
    }
  }));
  test("JSON-escaped credential bytes spanning the file-scan window are refused", async () => withSpoolRoot(async spoolRoot => {
    const request = speech("final-voice"), credential = "test\"credential", boundary = 1024 * 1024;
    const bytes = new Uint8Array(boundary + 64).fill(0x61);
    bytes.set(new TextEncoder().encode(JSON.stringify(credential).slice(1, -1)), boundary - 4);
    expect(responseContainsCredential(bytes, credential)).toBe(true);
    const fake = streamedAudio({ chunks: [bytes.subarray(0, boundary - 3), bytes.subarray(boundary - 3)] });
    const transport = createStudioElevenLabsTransport({ fetch: fake.fetch, spoolRoot });
    const prepared = await transport.prepare(request);
    await expect(withSpendGrant(grantTestSpend(), () => transport.send(prepared, { ...context(request), apiKey: credential }))).rejects.toThrow("submission outcome is unknown");
    expect(fake.calls.arrayBuffer).toBe(0); expect(await readdir(spoolRoot)).toEqual([]);
  }));
  test("dispose is idempotent even if the spool directory is already absent", async () => withSpoolRoot(async spoolRoot => {
    const request = sound, fake = streamedAudio({ chunks: [new Uint8Array([1, 2, 3])] });
    const transport = createStudioElevenLabsTransport({ fetch: fake.fetch, spoolRoot });
    const result = await withSpendGrant(grantTestSpend(), async () => transport.send(await transport.prepare(request), context(request)));
    const file = spooled(result);
    await rm(dirname(file.path), { recursive: true, force: true });
    await expect(file.dispose()).resolves.toBeUndefined();
    await expect(file.dispose()).resolves.toBeUndefined();
    expect(await readdir(spoolRoot)).toEqual([]);
  }));
});
