import { describe, expect, test } from "bun:test";
import type { ProductionPlanShotV3 } from "../../../core/src/production-plan-v3.ts";
import { studioSourcesStartItems } from "../../src/hosted/studio/production-starts.ts";

function shot(id: string, stillSource: "generated" | "composite" = "generated"): ProductionPlanShotV3 {
 return { id, stillSource, targetFrames: 120, narrationCueId: null,
  performance: { characters: { kind: "none" }, audio: { mode: "none" } } } as unknown as ProductionPlanShotV3;
}

describe("Sources call starts", () => {
 test("accept prices two attempts only for generated shots without a passed take", () => {
  expect(studioSourcesStartItems({ call: "accept", fps: 24, shots: [
   { shot: shot("SH01"), hasPassedTake: false, stillAttemptsRemaining: 4, note: null },
   { shot: shot("SH02"), hasPassedTake: true, stillAttemptsRemaining: 4, note: null },
   { shot: shot("SH03", "composite"), hasPassedTake: false, stillAttemptsRemaining: 4, note: null },
  ] })).toEqual([{ stageId: "takes", operationClass: "shot-video", quantity: 5, attempts: 2 }]);
 });
 test("send back prices a region edit, a new still and takes for the accepted remainder", () => {
  expect(studioSourcesStartItems({ call: "send_back", fps: 24, shots: [
   { shot: shot("SH01"), hasPassedTake: false, stillAttemptsRemaining: 4, note: "region" },
   { shot: shot("SH02"), hasPassedTake: false, stillAttemptsRemaining: 2, note: "still" },
   { shot: shot("SH03"), hasPassedTake: false, stillAttemptsRemaining: 4, note: null },
  ] })).toEqual([
   { stageId: "sources", operationClass: "still-edit", quantity: 1, attempts: 1 },
   { stageId: "sources", operationClass: "shot-still", quantity: 1, attempts: 4 },
   { stageId: "sources", operationClass: "shot-still", quantity: 1, attempts: 2 },
   { stageId: "takes", operationClass: "shot-video", quantity: 5, attempts: 2 },
  ]);
 });
 test("cannot price an acceptance which would approve an open note", () => {
  expect(() => studioSourcesStartItems({ call: "accept", fps: 24, shots: [{ shot: shot("SH01"), hasPassedTake: false, stillAttemptsRemaining: 4, note: "region" }] })).toThrow("open note");
 });
});
