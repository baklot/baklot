import { describe, expect, test } from "bun:test";
import { elevenLabsRequestShape } from "../src/elevenlabs-request-shape.ts";

const speech = { kind: "speech", voice: { provider: "elevenLabs", id: "voice-1" }, settings: null } as const;
const sound = { kind: "sound_effect", durationSeconds: 1 } as const;

describe("ElevenLabs request shape", () => {
  test("speech requires its own valid voice and correct operation class", () => {
    for (const operationClass of ["scratch-narration", "final-voice"]) expect(elevenLabsRequestShape({ model: "eleven_v3", operationClass }, speech)).toEqual({ usable: true });
    expect(elevenLabsRequestShape({ model: "eleven_v3", operationClass: "sound-effect" }, speech)).toEqual({ usable: false, reason: "operationClass" });
    expect(elevenLabsRequestShape({ model: "eleven_v3" }, { ...speech, voice: { provider: "atlasCloud", id: "voice" } })).toEqual({ usable: false, reason: "voice" });
    expect(elevenLabsRequestShape({ model: "eleven_v3" }, { ...speech, voice: { provider: "elevenLabs", id: "../voice" } })).toEqual({ usable: false, reason: "voice" });
  });
  test("settings are limited to documented types, range and model", () => {
    for (const n of [0, 1]) expect(elevenLabsRequestShape({ model: "eleven_v4" }, { ...speech, settings: { clone_strength: n, use_speaker_boost: true } })).toEqual({ usable: true });
    for (const n of [-0.1, 1.1, NaN]) expect(elevenLabsRequestShape({ model: "eleven_v4" }, { ...speech, settings: { clone_strength: n } })).toEqual({ usable: false, reason: "voiceSetting:clone_strength" });
    expect(elevenLabsRequestShape({ model: "eleven_v3" }, { ...speech, settings: { clone_strength: 0.5 } })).toEqual({ usable: false, reason: "voiceSetting:clone_strength" });
    expect(elevenLabsRequestShape({ model: "eleven_v4" }, { ...speech, settings: { stability: 0.5 } })).toEqual({ usable: false, reason: "voiceSetting:stability" });
    expect(elevenLabsRequestShape({ model: "eleven_v4" }, { ...speech, settings: { use_speaker_boost: 1 } })).toEqual({ usable: false, reason: "voiceSetting:use_speaker_boost" });
  });
  test("sound model, class and bounded duration match the transport", () => {
    for (const model of ["eleven_text_to_sound_v2", "eleven_text_to_sound_v3"]) for (const durationSeconds of [1, 22]) expect(elevenLabsRequestShape({ model, operationClass: "sound-effect" }, { ...sound, durationSeconds })).toEqual({ usable: true });
    expect(elevenLabsRequestShape({ model: "other", operationClass: "sound-effect" }, sound)).toEqual({ usable: false, reason: "soundModel" });
    for (const durationSeconds of [0, 23, NaN]) expect(elevenLabsRequestShape({ model: "eleven_text_to_sound_v2" }, { ...sound, durationSeconds })).toEqual({ usable: false, reason: "durationSeconds" });
    expect(elevenLabsRequestShape({ model: "eleven_text_to_sound_v2", operationClass: "final-voice" }, sound)).toEqual({ usable: false, reason: "operationClass" });
    expect(elevenLabsRequestShape({ model: "eleven_v3" }, { kind: "music" })).toEqual({ usable: false, reason: "requestKind" });
  });
});
