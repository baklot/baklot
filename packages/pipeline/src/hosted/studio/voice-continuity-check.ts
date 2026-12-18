import { castVoicePin, type Cast } from "../../../../core/src/studio/documents/cast.ts";
import { studioDigest, type StudioArtifactSnapshot, type StudioInstrumentCheck } from "./contract.ts";

export type StudioVoiceOperation = NonNullable<StudioArtifactSnapshot["voice"]> & { readonly lineId: string };
export type StudioVoiceSpeaker = { readonly lineId: string; readonly speakerId: string };

/** Compares each generated line with its speaker from the bound voice-direction document. */
export function voiceContinuityOf(cast: Cast, operations: readonly StudioVoiceOperation[], lines: readonly StudioVoiceSpeaker[]): StudioInstrumentCheck {
 const instruments = "voice-continuity";
 const byLine = new Map(lines.map((line) => [line.lineId, line.speakerId]));
 if (byLine.size !== lines.length || operations.length === 0) return { instrument: instruments, check: "voice", result: "held", reasons: ["binding_unavailable: voice line assignments or operations"] };
 const failures: string[] = [];
 const missing: string[] = [];
 const seen = new Set<string>();
 for (const operation of operations) {
  const speaker = byLine.get(operation.lineId);
  const member = cast.members.find((item) => item.id === speaker);
  if (seen.has(operation.lineId) || speaker === undefined || member === undefined) { missing.push(operation.lineId); continue; }
  seen.add(operation.lineId);
  const pin = castVoicePin(member);
  const voice = member.role === "character" ? member.voice : member.role === "narrator" ? member : undefined;
  if (voice?.provider === undefined || (voice.settings === undefined && pin === null)) { missing.push(operation.lineId); continue; }
  if (operation.provider !== voice.provider || operation.voiceId !== voice.voiceId || studioDigest(operation.settings) !== studioDigest(voice.settings ?? null)
   || (pin !== null && operation.model !== undefined && operation.model !== pin.model)) failures.push(operation.lineId);
  else if (pin !== null && operation.model === undefined) missing.push(operation.lineId);
 }
 if (failures.length > 0) return { instrument: instruments, check: "voice", result: "fail", reasons: failures.map((id) => `gate_failed: voice for line ${id} differs from its speaker`) };
 if (missing.length > 0 || lines.some((line) => !seen.has(line.lineId))) return { instrument: instruments, check: "voice", result: "held", reasons: ["binding_unavailable: a line has no bound operation or speaker voice"] };
 return { instrument: instruments, check: "voice", result: "pass", reasons: [] };
}

