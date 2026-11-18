import { expect, test } from "bun:test";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { studioRequestShape } from "../../src/hosted/studio/request-shape.ts";
import { createStudioKieTransport } from "../../../cli/src/studio/kie-transport.ts";
import { createStudioAtlasTransport } from "../../../cli/src/studio/atlas-transport.ts";
import { createStudioFalQueueTransport } from "../../../cli/src/studio/fal-queue-transport.ts";
import { createStudioElevenLabsTransport } from "../../../cli/src/studio/elevenlabs-transport.ts";
import { createStudioVideoTransport } from "../../../cli/src/studio/video-transport.ts";
import { createStudioStillTransport } from "../../../cli/src/studio/still-transport.ts";
import type { StudioMediaRequest } from "../../src/hosted/studio/contract.ts";

const base = loadProviderCatalog().entries[0]!;
const source = { kind: "provider_document" as const, observedAt: "2026-11-16", url: "https://example.org/model" };
const image = { artifactId: "input", revision: 1, digest: "sha256:" + "a".repeat(64), mediaType: "image/png", durationSeconds: null };

test("dependent mesh offers require a draft and reject unsupported image counts and textures", () => {
 const entry = { ...base, provider: "fixture", requestShape: { maxImages: { value: 2, source }, untextured: { value: false, source } } };
 expect(studioRequestShape(entry)).toEqual({ usable: false, reason: "depends_on_request" });
 expect(studioRequestShape(entry, { kind: "mesh", images: [image, image], textured: true })).toEqual({ usable: true });
 expect(studioRequestShape(entry, { kind: "mesh", images: [image, image, image], textured: true })).toEqual({ usable: false, reason: "maxImages" });
 expect(studioRequestShape(entry, { kind: "mesh", images: [image], textured: false })).toEqual({ usable: false, reason: "untextured" });
});

test("a rectangular edit is refused without a sourced matching fact", () => {
 const draft = { kind: "image_edit" as const, base: image, instruction: "change", area: { x: 0, y: 0, width: 0.5, height: 0.5 } };
 expect(studioRequestShape(base, draft)).toEqual({ usable: false, reason: "editArea" });
 expect(studioRequestShape({ ...base, requestShape: { editInput: { value: true, source }, editArea: { value: true, source } } }, draft)).toEqual({ usable: false, reason: "editArea" });
});

test("Atlas vocal and unsourced voice requests are refused", () => {
 const atlas = { ...base, provider: "atlasCloud", model: "elevenlabs/v3/text-to-speech", operationClasses: ["score" as const, "final-voice" as const] };
 expect(studioRequestShape(atlas)).toEqual({ usable: false, reason: "depends_on_request" });
 const music = { kind: "music" as const, brief: "quiet score", title: "score", durationSeconds: 20, instrumental: false };
 expect(studioRequestShape({ ...atlas, model: "suno/chirp-v6" }, music)).toEqual({ usable: false, reason: "instrumental" });
 const speech = { kind: "speech" as const, text: "hello", voice: { provider: "atlasCloud" as const, id: "voice" }, languageCode: null, settings: null };
 expect(studioRequestShape(atlas, speech)).toEqual({ usable: false, reason: "voiceModel" });
 expect(studioRequestShape({ ...atlas, requestShape: { voiceModel: { value: atlas.model, source } } }, speech)).toEqual({ usable: true });
});

test("Atlas edit filtering follows the transport rather than schema category alone", () => {
 const draft = { kind: "image_edit" as const, base: image, instruction: "change", area: null };
 const offer = { ...base, provider: "atlasCloud", requestShape: { editInput: { value: true as const, source } } };
 expect(studioRequestShape({ ...offer, model: "google/nano-banana/edit" }, draft)).toEqual({ usable: true });
 expect(studioRequestShape({ ...offer, model: "bytedance/seedream-v4.5/edit" }, draft)).toEqual({ usable: false, reason: "submitRoute" });
 expect(studioRequestShape({ ...offer, model: "bytedance/seedream-v5.0-pro/layer-decomposition" }, draft)).toEqual({ usable: false, reason: "editInput" });
});

test("KIE edit, lip sync and music follow the transport's shared shape rules", () => {
 const offer = { ...base, provider: "kie", operationClasses: ["shot-edit" as const] };
 const draft = { kind: "video_edit" as const, base: { ...image, durationSeconds: 5 }, instruction: "change", area: null };
 expect(studioRequestShape({ ...offer, model: "happyhorse/video-edit" }, draft)).toEqual({ usable: true });
 expect(studioRequestShape({ ...offer, model: "wan/2-7-videoedit" }, { ...draft, base: { ...image, durationSeconds: 11 } })).toEqual({ usable: false, reason: "durationSeconds" });
 expect(studioRequestShape({ ...offer, model: "unrecognized" }, draft)).toEqual({ usable: false, reason: "videoInput" });
 const music = { kind: "music" as const, brief: "quiet score", title: "score", durationSeconds: 5, instrumental: true };
 expect(studioRequestShape({ ...offer, model: "suno/v6" }, music)).toEqual({ usable: false, reason: "durationSeconds" });
 expect(studioRequestShape({ ...offer, model: "suno/v6" }, { ...music, durationSeconds: 20 })).toEqual({ usable: true });
 expect(studioRequestShape({ ...offer, model: "unrecognized" }, { ...music, durationSeconds: 20 })).toEqual({ usable: false, reason: "musicModel" });
 const lip = { kind: "lip_sync" as const, video: { ...image, durationSeconds: 5 }, audio: { ...image, durationSeconds: 5 } };
 expect(studioRequestShape({ ...offer, model: "volcengine/video-to-video-lip-sync" }, lip)).toEqual({ usable: true });
 expect(studioRequestShape({ ...offer, model: "volcengine/video-to-video-lip-sync" }, { ...lip, audio: { ...image, durationSeconds: 1 } })).toEqual({ usable: false, reason: "durationSeconds" });
 expect(studioRequestShape({ ...offer, model: "unrecognized" }, lip)).toEqual({ usable: false, reason: "lipSyncModel" });
});

test("generation compares each offer instead of the original request's provider and model", () => {
 const draft = { schemaVersion: 1 as const, operationClass: "shot-still" as const, shotId: "one", provider: "fal", model: "other",
  prompt: "a scene", steering: [], width: 1024, height: 1024, aspect: "1:1" as const, fps: null, frames: null,
  durationSeconds: null, audioMode: null, startFrame: null, seed: null };
 const atlas = { ...base, provider: "atlasCloud", model: "atlas:black-forest-labs/flux-dev", operationClasses: ["shot-still" as const] };
 expect(studioRequestShape(atlas)).toEqual({ usable: false, reason: "depends_on_request" });
 expect(studioRequestShape(atlas, draft)).toEqual({ usable: true });
 expect(studioRequestShape({ ...atlas, model: "unrouted" }, draft)).toEqual({ usable: false, reason: "stillModel" });
});

test("KIE filter and transport agree for representative media requests", async () => {
 const input = { ...image, durationSeconds: 5 };
 const cases: StudioMediaRequest[] = [
  { schemaVersion: 1, operationClass: "shot-edit", provider: "kie", model: "happyhorse/video-edit", kind: "video_edit", base: input, instruction: "change", area: null },
  { schemaVersion: 1, operationClass: "shot-edit", provider: "kie", model: "wan/2-7-videoedit", kind: "video_edit", base: { ...input, durationSeconds: 11 }, instruction: "change", area: null },
  { schemaVersion: 1, operationClass: "lip-sync", provider: "kie", model: "volcengine/video-to-video-lip-sync", kind: "lip_sync", video: input, audio: input },
  { schemaVersion: 1, operationClass: "lip-sync", provider: "kie", model: "volcengine/video-to-video-lip-sync", kind: "lip_sync", video: input, audio: { ...input, durationSeconds: 1 } },
  { schemaVersion: 1, operationClass: "score", provider: "kie", model: "suno/v6", kind: "music", brief: "quiet", title: "score", durationSeconds: 20, instrumental: true },
  { schemaVersion: 1, operationClass: "score", provider: "kie", model: "suno/v6", kind: "music", brief: "quiet", title: "score", durationSeconds: 5, instrumental: true },
 ];
 const transport = createStudioKieTransport();
 const context = { publishInput: async () => ({ url: "https://example.org/input" }) };
 for (const request of cases) {
  const offer = { ...base, provider: "kie", model: request.model };
  const usable = studioRequestShape(offer, request).usable;
  let prepared = false;
  try { await transport.prepare(request, context); prepared = true; } catch { /* Refusal is the observable prepare result. */ }
  expect(usable).toBe(prepared);
 }
});

test("Atlas filter and transport agree for representative media requests", async () => {
 const input = { ...image, durationSeconds: 5 };
 const cases: StudioMediaRequest[] = [
  { schemaVersion: 1, operationClass: "still-edit", provider: "atlasCloud", model: "google/nano-banana/edit", kind: "image_edit", base: input, instruction: "change", area: null },
  { schemaVersion: 1, operationClass: "still-edit", provider: "atlasCloud", model: "bytedance/seedream-v4.5/edit", kind: "image_edit", base: input, instruction: "change", area: null },
  { schemaVersion: 1, operationClass: "shot-edit", provider: "atlasCloud", model: "google/gemini-omni-flash/reference-to-video-developer", kind: "video_edit", base: { ...input, durationSeconds: 11 }, instruction: "change", area: null },
  { schemaVersion: 1, operationClass: "final-voice", provider: "atlasCloud", model: "elevenlabs/v3/text-to-speech", kind: "speech", text: "hello", voice: { provider: "atlasCloud", id: "voice" }, languageCode: null, settings: null },
  { schemaVersion: 1, operationClass: "final-voice", provider: "atlasCloud", model: "elevenlabs/v3/text-to-speech", kind: "speech", text: "hello", voice: { provider: "atlasCloud", id: "voice" }, languageCode: null, settings: { unsupported: true } },
  { schemaVersion: 1, operationClass: "score", provider: "atlasCloud", model: "suno/chirp-v6", kind: "music", brief: "quiet", title: "score", durationSeconds: 20, instrumental: true },
  { schemaVersion: 1, operationClass: "score", provider: "atlasCloud", model: "suno/chirp-v6", kind: "music", brief: "quiet", title: "score", durationSeconds: 20, instrumental: false },
 ];
 const transport = createStudioAtlasTransport();
 const context = { publishInput: async () => ({ url: "https://example.org/input" }) };
 for (const request of cases) {
  const offer = { ...base, provider: "atlasCloud", model: request.model, requestShape: {
   editInput: { value: true as const, source }, voiceModel: { value: request.model, source },
  } };
  const usable = studioRequestShape(offer, request).usable;
  let prepared = false;
  try { await transport.prepare(request, context); prepared = true; } catch { /* Refusal is the observable prepare result. */ }
  expect(usable).toBe(prepared);
 }
});

test("fal filter and transport agree on edit models and area", async () => {
 const cases: StudioMediaRequest[] = [
  { schemaVersion: 1, operationClass: "still-edit", provider: "fal", model: "fal-ai/flux-pro/kontext", kind: "image_edit", base: image, instruction: "change", area: null },
  { schemaVersion: 1, operationClass: "still-edit", provider: "fal", model: "fal-ai/not-a-model", kind: "image_edit", base: image, instruction: "change", area: null },
  { schemaVersion: 1, operationClass: "still-edit", provider: "fal", model: "fal-ai/flux-pro/kontext", kind: "image_edit", base: image, instruction: "change", area: { x: 0, y: 0, width: 0.5, height: 0.5 } },
 ];
 const transport = createStudioFalQueueTransport({});
 const context = { publishInput: async () => ({ url: "https://example.org/input" }) };
 for (const request of cases) {
  const offer = { ...base, provider: "fal", model: request.model, requestShape: { editInput: { value: true as const, source } } };
  let prepared = false;
  try { await transport.prepare(request, context); prepared = true; } catch { /* Refusal is the observable prepare result. */ }
  expect(studioRequestShape(offer, request).usable).toBe(prepared);
 }
});

test("ElevenLabs filter and transport agree on voice and sound request shapes", async () => {
 const cases: StudioMediaRequest[] = [
  { schemaVersion: 1, operationClass: "final-voice", provider: "elevenLabs", model: "eleven_v4", kind: "speech", text: "hello", voice: { provider: "elevenLabs", id: "voice" }, languageCode: null, settings: null },
  { schemaVersion: 1, operationClass: "final-voice", provider: "elevenLabs", model: "eleven_v4", kind: "speech", text: "hello", voice: { provider: "elevenLabs", id: "voice" }, languageCode: null, settings: { unsupported: true } },
  { schemaVersion: 1, operationClass: "final-voice", provider: "elevenLabs", model: "eleven_v4", kind: "speech", text: "hello", voice: { provider: "elevenLabs", id: "bad/voice" }, languageCode: null, settings: null },
  { schemaVersion: 1, operationClass: "final-voice", provider: "elevenLabs", model: "eleven_v3", kind: "speech", text: "hello", voice: { provider: "elevenLabs", id: "voice" }, languageCode: null, settings: { clone_strength: 0.5 } },
  { schemaVersion: 1, operationClass: "sound-effect", provider: "elevenLabs", model: "eleven_text_to_sound_v2", kind: "sound_effect", description: "wind", durationSeconds: 5 },
  { schemaVersion: 1, operationClass: "sound-effect", provider: "elevenLabs", model: "unknown", kind: "sound_effect", description: "wind", durationSeconds: 5 },
  { schemaVersion: 1, operationClass: "sound-effect", provider: "elevenLabs", model: "eleven_text_to_sound_v2", kind: "sound_effect", description: "wind", durationSeconds: 23 },
 ];
 const transport = createStudioElevenLabsTransport();
 for (const request of cases) {
  const offer = { ...base, provider: "elevenLabs", model: request.model };
  let prepared = false;
  try { await transport.prepare(request); prepared = true; } catch { /* Refusal is the observable prepare result. */ }
  expect(studioRequestShape(offer, request).usable).toBe(prepared);
 }
});

test("Oxen filter and transport agree on shot duration, model and resolution", async () => {
 const request = { schemaVersion: 1 as const, operationClass: "shot-video" as const, shotId: "one", provider: "oxen",
  model: "bytedance-seedance-2-0-fast-image-to-video", prompt: "a scene", steering: [], width: 1280, height: 720,
  aspect: "16:9" as const, fps: 24, frames: 120, durationSeconds: 5, audioMode: "none" as const,
  startFrame: { artifactId: "still", digest: image.digest }, seed: null };
 const transport = createStudioVideoTransport({ oxen: { targetRepo: "test" }, publishStartFrame: async () => ({ url: "https://example.org/still" }) });
 const context = { operationId: "op-1", publishInput: async () => ({ url: "https://example.org/input" }) };
 for (const draft of [request, { ...request, frames: 24 }, { ...request, height: 1024 }, { ...request, model: "unknown" }, { ...request, extraReference: "unexpected" }]) {
  const offer = { ...base, provider: "oxen", model: draft.model, operationClasses: ["shot-video" as const] };
  let prepared = false;
  try { await transport.prepare(draft, context); prepared = true; } catch { /* Refusal is the observable prepare result. */ }
  expect(studioRequestShape(offer, draft).usable).toBe(prepared);
 }
});

test("KIE filter and transport agree on shot model, duration and extra fields", async () => {
 const request = { schemaVersion: 1 as const, operationClass: "shot-video" as const, shotId: "one", provider: "kie",
  model: "kling-3.0/video", prompt: "a scene", steering: [], width: 1280, height: 720, aspect: "16:9" as const,
  fps: 24, frames: 120, durationSeconds: 5, audioMode: "none" as const, startFrame: { artifactId: "still", digest: image.digest }, seed: null };
 const transport = createStudioVideoTransport({ kie: {}, publishStartFrame: async () => ({ url: "https://example.org/still" }) });
 const context = { operationId: "op-1", publishInput: async () => ({ url: "https://example.org/input" }) };
 for (const draft of [request, { ...request, frames: 24 }, { ...request, model: "unknown" }, { ...request, extraReference: "unexpected" }]) {
  const offer = { ...base, provider: "kie", model: draft.model, operationClasses: ["shot-video" as const] };
  let prepared = false;
  try { await transport.prepare(draft, context); prepared = true; } catch { /* Refusal is the observable prepare result. */ }
  expect(studioRequestShape(offer, draft).usable).toBe(prepared);
 }
});

test("fal still filter and transport agree on model and resolution", async () => {
 const request = { schemaVersion: 1 as const, operationClass: "shot-still" as const, shotId: "one", provider: "fal",
  model: "fal-ai/flux/dev", prompt: "a scene", steering: [], width: 1024, height: 1024, aspect: "1:1" as const,
  fps: null, frames: null, durationSeconds: null, audioMode: null, startFrame: null, seed: null };
 const transport = createStudioStillTransport({ fal: { apiKey: "test" } });
 for (const draft of [request, { ...request, width: 0 }, { ...request, height: 0 }, { ...request, model: "unknown" }]) {
  const offer = { ...base, provider: "fal", model: draft.model, operationClasses: ["shot-still" as const] };
  let prepared = false;
  try { await transport.prepare(draft); prepared = true; } catch { /* Refusal is the observable prepare result. */ }
  expect(studioRequestShape(offer, draft).usable).toBe(prepared);
 }
 const study = { schemaVersion: 1 as const, operationClass: "poc-study" as const, provider: "fal", model: "fal-ai/flux/dev",
  kind: "image" as const, prompt: "a scene", steering: [], width: 1024, height: 1024, aspect: "1:1" as const };
 for (const draft of [study, { ...study, width: 0 }, { ...study, model: "unknown" }]) {
  const offer = { ...base, provider: "fal", model: draft.model, operationClasses: ["poc-study" as const] };
  let prepared = false;
  try { await transport.prepare(draft); prepared = true; } catch { /* Refusal is the observable prepare result. */ }
  expect(studioRequestShape(offer, draft).usable).toBe(prepared);
 }
});

test("fal candidate identity and mesh shapes follow the shared adapter contract", () => {
 const draft = { kind: "mesh" as const, images: [image], textured: false };
 const fact = { maxImages: { value: 1, source }, untextured: { value: true as const, source } };
 const offer = { ...base, provider: "fal", model: "fal-ai/hunyuan3d/v2", operationClasses: ["model-3d" as const], requestShape: fact };
 expect(studioRequestShape(offer, draft)).toEqual({ usable: true });
 expect(studioRequestShape({ ...offer, model: "fal-ai/trellis" }, draft)).toEqual({ usable: false, reason: "untextured" });
 expect(studioRequestShape(offer, { ...draft, textured: true, images: [image, image] })).toEqual({ usable: false, reason: "singleImage" });
 expect(studioRequestShape({ ...offer, model: "fal-ai/flux-pro/kontext" }, draft)).toEqual({ usable: false, reason: "modelKind" });
});

test("Atlas still filter and transport agree on model and aspect", async () => {
 const request = { schemaVersion: 1 as const, operationClass: "shot-still" as const, shotId: "one", provider: "atlasCloud",
  model: "atlas:black-forest-labs/flux-3/text-to-image", prompt: "a scene", steering: [], width: 1024, height: 1024,
  aspect: "1:1" as const, fps: null, frames: null, durationSeconds: null, audioMode: null, startFrame: null, seed: null };
 const transport = createStudioStillTransport({ atlas: { apiKey: "test" } });
 for (const draft of [request, { ...request, height: 700 }, { ...request, model: "unknown" }]) {
  const offer = { ...base, provider: "atlasCloud", model: draft.model, operationClasses: ["shot-still" as const] };
  let prepared = false;
  try { await transport.prepare(draft); prepared = true; } catch { /* Refusal is the observable prepare result. */ }
  expect(studioRequestShape(offer, draft).usable).toBe(prepared);
 }
});
