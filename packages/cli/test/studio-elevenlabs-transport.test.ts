import { describe, expect, test } from "bun:test";
import { grantTestSpend, withSpendGrant } from "../../core/src/spend-authority.ts";
import type { StudioMediaRequest, StudioSendContext } from "../../pipeline/src/hosted/studio/contract.ts";
import { createElevenLabsWireFake, ELEVENLABS_FAKE_API_KEY, ELEVENLABS_FAKE_AUDIO_BYTES } from "../../providers/test/wire-fakes/elevenlabs.ts";
import { createStudioElevenLabsTransport } from "../src/studio/elevenlabs-transport.ts";

const key = ELEVENLABS_FAKE_API_KEY;
const speech = (operationClass: "scratch-narration" | "final-voice"): Extract<StudioMediaRequest, { kind: "speech" }> => ({ schemaVersion: 1, operationClass, provider: "elevenLabs", model: "eleven_v3", kind: "speech", text: "A voice by the water", voice: { provider: "elevenLabs", id: "voice123" }, languageCode: "en", settings: null });
const sound: StudioMediaRequest = { schemaVersion: 1, operationClass: "sound-effect", provider: "elevenLabs", model: "eleven_text_to_sound_v2", kind: "sound_effect", description: "Rain on a window", durationSeconds: 3 };
function context(request: StudioMediaRequest): StudioSendContext {
  return { operation: { id: "operation-1", operationClass: request.operationClass, provider: "elevenLabs", model: request.model, endpointId: request.kind === "speech" ? "elevenlabs.tts" : "elevenlabs.sfx", credentialRevision: 1, providerJobId: null }, apiKey: key, async downloadMedia() { throw new Error("synchronous output must not download"); } };
}

describe("ElevenLabs studio audio", () => {
  for (const request of [speech("scratch-narration"), speech("final-voice"), sound]) test(`${request.operationClass} prepares offline and sends exactly once`, async () => {
    const fake = createElevenLabsWireFake();
    const transport = createStudioElevenLabsTransport({ fetch: fake.fetch as typeof fetch });
    const prepared = await transport.prepare(request);
    expect(fake.requests).toHaveLength(0);
    const result = await withSpendGrant(grantTestSpend(), () => transport.send(prepared, context(request)));
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.json).toEqual(request.kind === "speech" ? { text: request.text, model_id: request.model, language_code: "en" } : { text: "Rain on a window", duration_seconds: 3, model_id: request.model });
    expect(fake.requests[0]?.url).toContain("?output_format=mp3_44100_128");
    expect(transport.poll).toBeUndefined();
    expect("result" in result && result.result.bytes.length).toBe(ELEVENLABS_FAKE_AUDIO_BYTES);
    expect("receipt" in result && result.receipt?.httpStatus).toBe(200);
    if (request.kind === "speech") expect("receipt" in result && result.receipt?.headers["character-cost"]).toBe(String(request.text.length));
    expect(JSON.stringify(result)).not.toContain(key);
    expect(JSON.stringify(fake.requests)).not.toContain(key);
  });
  for (const request of [speech("final-voice"), sound]) test(`${request.operationClass} lost response remains unknown without retry`, async () => {
    const fake = createElevenLabsWireFake(), transport = createStudioElevenLabsTransport({ fetch: fake.fetch as typeof fetch });
    const prepared = await transport.prepare(request);
    fake.inject(request.kind === "speech" ? "elevenlabs.tts" : "elevenlabs.sfx", { kind: "network_after_accept" });
    await expect(withSpendGrant(grantTestSpend(), () => transport.send(prepared, context(request)))).rejects.toThrow("submission outcome is unknown");
    expect(fake.generations).toHaveLength(1);
    expect(fake.requests).toHaveLength(1);
  });
  test("missing character cost remains absent and malicious headers and errors do not leak credentials", async () => {
    const fake = createElevenLabsWireFake(), transport = createStudioElevenLabsTransport({ fetch: fake.fetch as typeof fetch }), request = speech("final-voice");
    const prepared = await transport.prepare(request), ctx = context(request);
    fake.inject("elevenlabs.tts", { kind: "status", status: 200, body: new Uint8Array([1]), headers: { "content-type": "audio/mpeg" } });
    const result = await withSpendGrant(grantTestSpend(), () => transport.send(prepared, ctx));
    expect("receipt" in result && result.receipt?.headers).toEqual({});
    fake.inject("elevenlabs.tts", { kind: "status", status: 400, body: { message: key } });
    let error = "";
    try { await withSpendGrant(grantTestSpend(), () => transport.send(prepared, ctx)); } catch (e) { error = String(e); }
    expect(error).toContain("submission outcome is unknown");
    expect(error).not.toContain(key);
    fake.inject("elevenlabs.tts", { kind: "status", status: 200, body: new Uint8Array([1]), headers: { "content-type": "audio/mpeg", "character-cost": key } });
    await expect(withSpendGrant(grantTestSpend(), () => transport.send(prepared, ctx))).rejects.toThrow("submission outcome is unknown");
  });
  test("documented voice settings reach the request and unknown settings are refused by name", async () => {
    const fake = createElevenLabsWireFake();
    const transport = createStudioElevenLabsTransport({ fetch: fake.fetch as typeof fetch });
    const request = { ...speech("final-voice"), model: "eleven_v4", settings: { clone_strength: 0.3, use_speaker_boost: true } };
    const prepared = await transport.prepare(request);
    await withSpendGrant(grantTestSpend(), () => transport.send(prepared, context(request)));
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
});
