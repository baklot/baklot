import { expect, test } from "bun:test";
import type { Cast } from "../../../core/src/studio/documents/cast.ts";
import { voiceContinuityOf } from "../../src/hosted/studio/voice-continuity-check.ts";

const narrator = { role: "narrator", id: "reader", name: "Reader", provider: "elevenLabs", voiceId: "voice-1" } as const;
const lines = [{ lineId: "intro", speakerId: narrator.id }];
const spoken = { lineId: "intro", provider: narrator.provider, voiceId: narrator.voiceId, settings: null };
const pinned = { ...spoken, model: "eleven_v4" };

test("a pinned narrator without settings expects the draft's null settings and a verified model", () => {
 const cast: Cast = { schemaVersion: 1, members: [{ ...narrator, model: pinned.model }] };
 expect(voiceContinuityOf(cast, [pinned], lines).result).toBe("pass");
 expect(voiceContinuityOf(cast, [spoken], lines)).toMatchObject({
  result: "held", reasons: ["binding_unavailable: a line has no bound operation or speaker voice"],
 });
 for (const change of [{ model: "eleven_v3" }, { provider: "atlasCloud" }, { voiceId: "voice-2" }, { settings: {} }]) {
  expect(voiceContinuityOf(cast, [{ ...pinned, ...change }], lines)).toMatchObject({
   result: "fail", reasons: ["gate_failed: voice for line intro differs from its speaker"],
  });
 }
});

test("a character's dialogue follows the model and settings of its own voice", () => {
 const voice = { provider: "atlasCloud", voiceId: "voice-2", model: "elevenlabs/v3/text-to-speech", settings: { stability: 0.4 } };
 const cast: Cast = {
  schemaVersion: 1, members: [
   { ...narrator, model: pinned.model }, { role: "character", id: "guide", name: "Guide", visualIdentity: "Blue coat", voice },
  ]
 };
 const dialogue = [...lines, { lineId: "reply", speakerId: "guide" }];
 const { model, ...unverified } = { ...voice, lineId: "reply" };
 const reply = { ...unverified, model };
 expect(voiceContinuityOf(cast, [reply, pinned], dialogue).result).toBe("pass");
 expect(voiceContinuityOf(cast, [unverified, pinned], dialogue).result).toBe("held");
 expect(voiceContinuityOf(cast, [{ ...reply, model: pinned.model }, pinned], dialogue).result).toBe("fail");
 expect(voiceContinuityOf(cast, [{ ...reply, settings: {} }, pinned], dialogue).result).toBe("fail");
});

test("an unpinned narrator still requires settings and ignores the operation's model", () => {
 const cast: Cast = { schemaVersion: 1, members: [{ ...narrator, settings: {} }] };
 expect(voiceContinuityOf(cast, [{ ...spoken, settings: {} }], lines).result).toBe("pass");
 expect(voiceContinuityOf(cast, [{ ...pinned, settings: {} }], lines).result).toBe("pass");
 expect(voiceContinuityOf(cast, [pinned], lines).result).toBe("fail");
 expect(voiceContinuityOf({ schemaVersion: 1, members: [narrator] }, [spoken], lines).result).toBe("held");
});
