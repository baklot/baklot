import { expect, test } from "bun:test";
import { hooks } from "./index.ts";

test("plan preflight refuses a malformed plan", () => {
 expect(hooks.planPreflight({}, { isProven: () => false }).result).toBe("fail");
});

test("join timing uses one frame tolerance and holds missing evidence", () => {
 const check = hooks.joinSoundTiming;
 expect(check.toleranceFrames).toBe(1);
 const input = { unit: "frames" as const, rate: 24, tolerance: check.toleranceFrames, bed: null, joins: [{ from: "a", to: "b", at: 10, relation: "j_cut" as const, overlap: 3, before: null, after: { lineId: "line", start: 8 } }] };
 expect(check.check(input).result).toBe("pass");
 expect(check.check({ ...input, joins: [{ ...input.joins[0]!, after: { lineId: "line", start: 10 } }] }).result).toBe("fail");
 expect(check.check({ ...input, joins: [{ ...input.joins[0]!, after: null }] }).result).toBe("held");
});
