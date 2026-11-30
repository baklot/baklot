import { describe, expect, test } from "bun:test";
import type { StudioBindingState } from "../../src/hosted/studio/contract.ts";
import { studioJoinRepairs, studioStageInputsFor, studioTransitionsRole } from "../../src/hosted/studio/joins/applicability.ts";

const inputs = ["takes", "voice", "score", "sound", "bridges"] as const;
const intent = { schemaVersion: 1, id: "SH001~SH002", from: "SH001", to: "SH002", intent: "Join the shots.", method: "cut", frames: 0, audioRelation: "none" } as const;
function state(shots: number, options: { medium?: "picture" | "audio"; intent?: object; transitions?: object[]; passages?: object[]; narration?: object[] } = {}): StudioBindingState {
  const artifacts = new Map();
  if (options.intent) artifacts.set("transition-intent/SH001~SH002", { artifactId: "transition-intent/SH001~SH002", type: "transition-intent", revision: 1, digest: "intent", content: options.intent, inputDigest: null });
  return {
    medium: options.medium, artifacts, plan: {
      ok: true, plan: {
        shots: Array.from({ length: shots }, (_, i) => ({ id: `SH00${i + 1}` })), passages: options.passages ?? [],
        transitions: options.transitions ?? [], narration: options.narration ?? [],
      }
    }
  } as unknown as StudioBindingState;
}

describe("Transitions applicability", () => {
  test("one shot is not applicable and First cut has only the four original inputs", () => {
    const single = state(1);
    expect(studioTransitionsRole(single)).toBe("not_applicable");
    expect(studioStageInputsFor("cut", inputs, single)).toEqual(["takes", "voice", "score", "sound"]);
    expect(studioStageInputsFor("mix", inputs, single)).toEqual(inputs);
  });
  test("a join requires an accepted Transitions input; no joins and sound keep their earlier inputs", () => {
    const joined = state(2, { intent });
    expect(studioTransitionsRole(joined)).toBe("joins");
    expect(studioStageInputsFor("cut", inputs, joined)).toEqual(inputs);
    const without = state(2);
    expect(studioTransitionsRole(without)).toBe("no_joins");
    expect(studioStageInputsFor("cut", inputs, without)).toEqual(inputs.slice(0, 4));
    const audio = state(1, { medium: "audio" });
    expect(studioTransitionsRole(audio)).toBe("sound");
    expect(studioStageInputsFor("cut", ["voice", "score", "sound"], audio)).toEqual(["voice", "score", "sound"]);
    const broken = { ...without, plan: { ok: false, failures: [] } } as StudioBindingState;
    expect(studioTransitionsRole(broken)).toBe("joins");
    expect(studioStageInputsFor("cut", inputs, broken)).toEqual(inputs);
    expect(studioTransitionsRole(state(2, { passages: [{ id: "P1", segments: ["SH001", "SH002"] }] }))).toBe("joins");
  });
  test("repairs cover malformed intents and legacy contract overlaps use the plain-cut fallback", () => {
    const broken = state(2, { intent: { ...intent, method: "effect", frames: 0, audioRelation: "j_cut", effect: { kind: "unknown", parameters: { amount: 1 } } } });
    expect(studioJoinRepairs(broken).map((item) => item.reason)).toEqual(["overlap_missing", "frames_invalid", "effect_unknown", "line_missing"]);
    expect(studioJoinRepairs(broken).every((item) => item.words.includes("Write a note on it and Send back."))).toBe(true);
    const fixed = state(2, { intent: { ...intent, audioRelation: "j_cut", audioOverlapFrames: 6 }, narration: [{ placement: { shotId: "SH002" } }] });
    expect(studioJoinRepairs(fixed)).toEqual([]);
    const match = { schemaVersion: 1, id: intent.id, from: intent.from, to: intent.to, intent: intent.intent, method: "match", frames: 6, correspondence: "graphic", audioRelation: "j_cut" };
    expect(studioJoinRepairs(state(2, { transitions: [match] }))).toEqual([]);
    const withLength = { ...match, audioOverlapFrames: 6 };
    // A match with a valid J-cut and no line to carry it plays as a plain cut: no repair, nothing for a person to fix here.
    expect(studioJoinRepairs(state(2, { transitions: [withLength] }))).toEqual([]);
    // A working intent on the same join replaces the match, and the intent's own repairs apply.
    const replaced = state(2, { transitions: [withLength], intent: { ...intent, audioRelation: "j_cut" } });
    expect(studioJoinRepairs(replaced).map((item) => item.reason)).toEqual(["overlap_missing", "line_missing"]);
    // With the line placed the match plays as written, and a working intent no longer replaces it.
    expect(studioJoinRepairs(state(2, { transitions: [withLength], intent: { ...intent, audioRelation: "j_cut" }, narration: [{ placement: { shotId: "SH002" } }] }))).toEqual([]);
    expect(studioJoinRepairs(state(2, { transitions: [{ ...match, audioRelation: "none" }] }))).toEqual([]);
  });
});
