import { describe, expect, test } from "bun:test";
import type { ProductionPlanV3 } from "../../../core/src/production-plan-v3.ts";
import type { Cast } from "../../../core/src/studio/documents/cast.ts";
import {
 studioProductionMusicCues,
 studioProductionMusicDraft,
 studioProductionScorePlan,
 studioProductionSoundBeds,
 studioProductionSoundDraft,
 studioProductionSpeechDraft,
 studioProductionVoiceLines,
} from "../../src/hosted/studio/production-audio.ts";

type ShotFixture = {
 id: string; sceneId: string; targetFrames: number; sound?: string;
 performance: { audio: { mode: "none" } };
};
const shot = (id: string, sceneId: string, seconds: number, sound?: string): ShotFixture => ({
 id, sceneId, targetFrames: seconds * 24, ...(sound === undefined ? {} : { sound }), performance: { audio: { mode: "none" } },
});
function plan(shots: ShotFixture[], narration: unknown[] = []): ProductionPlanV3 {
 return { title: "A room", fps: 24, shots, narration } as unknown as ProductionPlanV3;
}

describe("production audio planning", () => {
 test("groups scenes into music cues and splits a long scene only at shot boundaries", () => {
  const picture = plan([shot("one", "a", 90), shot("two", "b", 100), shot("three", "b", 100), shot("four", "c", 10)]);
  const cues = studioProductionMusicCues(picture, null);
  expect(cues).toEqual([
   { number: 1, startFrame: 0, endFrame: 90 * 24, durationSeconds: 90 },
   { number: 2, startFrame: 90 * 24, endFrame: 300 * 24, durationSeconds: 210 },
  ]);
  expect(studioProductionMusicDraft(picture, cues[0]!, "Quiet piano", "A repeated note")).toEqual({
   kind: "music", brief: "Quiet piano\nTheme: A repeated note", title: "A room, cue 1", durationSeconds: 90, instrumental: true,
  });
 });

 test("honours measured hold boundaries and refuses unknown, unordered or oversized boundaries", () => {
  const picture = plan([shot("one", "a", 120), shot("two", "a", 120), shot("three", "b", 30)]);
  expect(studioProductionMusicCues(picture, [200 * 24]).map((cue) => cue.durationSeconds)).toEqual([200, 70]);
  expect(() => studioProductionMusicCues(picture, [201, 201])).toThrow("ordered program frames");
  expect(() => studioProductionMusicCues(picture, [])).toThrow("exceeds 240 seconds");
  expect(() => studioProductionMusicCues(plan([shot("one", "a", 241)]), null)).toThrow("exceeds the score duration limit");
 });

 test("holds authored breaks until the animatic resolves each hold id", () => {
  const picture = plan([shot("one", "a", 10), shot("two", "b", 10)]);
  const policy = { cueBreaks: ["hold-1"] };
  const timing = { animatic: { artifactId: "animatic", revision: 2, digest: `sha256:${"a".repeat(64)}` }, framesByHoldId: { "hold-1": 240 } };
  expect(studioProductionScorePlan(picture, policy, null)).toEqual({ kind: "held", reason: "waits for the animatic's timing" });
  expect(studioProductionScorePlan(picture, { cueBreaks: ["missing"] }, timing)).toEqual({ kind: "held", reason: "waits for the animatic's timing" });
  expect(studioProductionScorePlan(picture, policy, timing)).toEqual({
   kind: "ready", cues: [
    { number: 1, startFrame: 0, endFrame: 240, durationSeconds: 10 },
    { number: 2, startFrame: 240, endFrame: 480, durationSeconds: 10 },
   ]
  });
  expect(() => studioProductionScorePlan(picture, { cueBreaks: "hold-1" }, timing)).toThrow("invalid score cue break ids");
 });

 test("creates one bounded bed only for scenes with sound text", () => {
  const picture = plan([shot("one", "a", 8), shot("two", "a", 20, "Rain"), shot("three", "a", 2, "A door closes"), shot("four", "b", 8)]);
  const beds = studioProductionSoundBeds(picture);
  expect(beds).toEqual([{ sceneId: "a", startFrame: 0, endFrame: 30 * 24, description: "Rain; A door closes", durationSeconds: 22 }]);
  expect(studioProductionSoundDraft(beds[0]!)).toEqual({ kind: "sound_effect", description: "Rain; A door closes", durationSeconds: 22 });
 });

 test("takes voice and settings from the effective cast without guessing a provider", () => {
  const picture = plan([shot("one", "a", 5)], [{ id: "line-1", speakerId: "narrator", text: "The room is quiet.", placement: { shotId: "one", offsetFrames: 12 } }]);
  const [line] = studioProductionVoiceLines(picture);
  expect(line?.startFrame).toBe(12);
  const cast = { schemaVersion: 1, members: [{ role: "narrator", id: "narrator", name: "Narrator", provider: "elevenLabs", voiceId: "voice-1", settings: { stability: 0.5 } }] } as Cast;
  expect(studioProductionSpeechDraft(line!, cast)).toEqual({
   kind: "ready", draft: {
    kind: "speech", text: "The room is quiet.", voice: { provider: "elevenLabs", id: "voice-1" }, languageCode: null, settings: { stability: 0.5 },
   }
  });
  const missing = { schemaVersion: 1, members: [{ role: "narrator", id: "narrator", name: "Narrator", voiceId: "voice-1" }] } as Cast;
  expect(studioProductionSpeechDraft(line!, missing)).toMatchObject({ kind: "held", reason: "rights_missing" });
  expect(studioProductionSpeechDraft(line!, { schemaVersion: 1, members: [] })).toMatchObject({ kind: "held", reason: "rights_missing" });
 });

 test("each speaker keeps their own model out of the vendor settings and on the job", () => {
  const cast: Cast = {
   schemaVersion: 1, members: [
    { role: "narrator", id: "reader", name: "Reader", provider: "elevenLabs", model: "eleven_v4", voiceId: "reader-voice" },
    {
     role: "character", id: "guide", name: "Guide", visualIdentity: "Blue jacket",
     voice: { provider: "atlasCloud", model: "elevenlabs/v3/text-to-speech", voiceId: "guide-voice", settings: { stability: 0.2 } }
    },
   ]
  };
  const [line] = studioProductionVoiceLines(plan([shot("one", "a", 5)], [{ id: "line-1", speakerId: "reader", text: "Which way?", placement: { shotId: "one", offsetFrames: 0 } }]));
  expect(studioProductionSpeechDraft(line!, cast)).toMatchObject({
   kind: "ready", pin: { provider: "elevenLabs", model: "eleven_v4" }, draft: { voice: { id: "reader-voice" }, settings: null },
  });
  expect(studioProductionSpeechDraft({ ...line!, speakerId: "guide" }, cast)).toEqual({
   kind: "ready", pin: { provider: "atlasCloud", model: "elevenlabs/v3/text-to-speech" },
   draft: { kind: "speech", voice: { provider: "atlasCloud", id: "guide-voice" }, settings: { stability: 0.2 }, text: "Which way?", languageCode: null },
  });
 });

 test("does not invent a timeline position for dialogue without a placement", () => {
  const picture = plan([shot("one", "a", 5)]);
  const dialogueShot = {
   ...picture.shots[0]!, performance: {
    source: { kind: "generated" }, characters: { kind: "present", ids: ["speaker"] },
    audio: { mode: "native_joint", sceneIntent: "Talk", dialogue: [{ id: "spoken", speakerId: "speaker", text: "Hello", language: "en" }] }
   }
  };
  const withDialogue = { ...picture, shots: [dialogueShot] } as ProductionPlanV3;
  expect(studioProductionVoiceLines(withDialogue)).toMatchObject([{ id: "spoken", shotId: "one", startFrame: null }]);
 });

 test("refuses a line placed outside its shot and a repeated scene", () => {
  expect(() => studioProductionVoiceLines(plan([shot("one", "a", 5)], [{ id: "line-1", speakerId: "n", text: "Hi", placement: { shotId: "one", offsetFrames: 120 } }]))).toThrow("invalid shot placement");
  const picture = plan([shot("one", "a", 5), shot("two", "b", 5), shot("three", "a", 5)]);
  expect(() => studioProductionSoundBeds(picture)).toThrow("not contiguous");
  expect(() => studioProductionMusicCues(picture, null)).toThrow("not contiguous");
 });
});
