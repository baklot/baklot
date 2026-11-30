import { describe, expect, test } from "bun:test";
import type { ProductionPlanShotV3 } from "../../../core/src/production-plan-v3.ts";
import {
  studioEscalationStartItems, studioShotVideoSeconds, studioShotWork, studioSourcesStartItems, studioTakesAcceptStartItems, studioTakesSendBackStartItems,
} from "../../src/hosted/studio/production-starts.ts";

const FPS = 24;

/** A shot the way plan-compile makes it: its requirements carry the duration with both handles in it. */
function shot(id: string, stillSource: ProductionPlanShotV3["stillSource"] = "generated", handleFrames = 0): ProductionPlanShotV3 {
 return { id, stillSource, targetFrames: 120, handleFrames, narrationCueId: null,
  requirements: { durationSeconds: (120 + 2 * handleFrames) / FPS },
  performance: { characters: { kind: "none" }, audio: { mode: "none" } } } as unknown as ProductionPlanShotV3;
}

test("all local picture source kinds are transforms and never appear on send-back prices", () => {
 for (const source of ["composite", "source_excerpt", "ui_capture"] as const) {
  const local = shot("SH01", source);
  expect(studioShotWork(local, "still")).toEqual({ mode: "transform", operationClass: null });
  expect(studioShotWork(local, "take")).toEqual({ mode: "transform", operationClass: null });
  expect(studioSourcesStartItems({ call: "send_back", shots: [{ shot: local, hasPassedTake: false, stillAttemptsRemaining: 2, note: "region" }] })).toEqual([]);
  expect(studioTakesSendBackStartItems({ shots: [{ shot: local, noted: true }] })).toEqual([]);
 }
 expect(studioShotWork(shot("SH02"), "still")).toEqual({ mode: "generation", operationClass: "shot-still" });
 expect(studioShotWork(shot("SH02"), "take")).toEqual({ mode: "generation", operationClass: "shot-video" });
});

describe("Sources call starts", () => {
 test("accept prices two attempts only for generated shots without a passed take", () => {
  expect(studioSourcesStartItems({ call: "accept", shots: [
   { shot: shot("SH01"), hasPassedTake: false, stillAttemptsRemaining: 4, note: null },
   { shot: shot("SH02"), hasPassedTake: true, stillAttemptsRemaining: 4, note: null },
   { shot: shot("SH03", "composite"), hasPassedTake: false, stillAttemptsRemaining: 4, note: null },
  // C-A: each price item identifies its shot.
  ] })).toEqual([{ stageId: "takes", operationClass: "shot-video", subject: "SH01", quantity: 5, attempts: 2 }]);
 });
 test("send back prices generated stills and takes, never a region edit or local transform", () => {
  expect(studioSourcesStartItems({ call: "send_back", shots: [
   { shot: shot("SH01"), hasPassedTake: false, stillAttemptsRemaining: 4, note: "region" },
   { shot: shot("SH02"), hasPassedTake: false, stillAttemptsRemaining: 2, note: "still" },
   { shot: shot("SH03"), hasPassedTake: false, stillAttemptsRemaining: 4, note: null },
   { shot: shot("SH04", "composite"), hasPassedTake: false, stillAttemptsRemaining: 4, note: "region" },
  ] })).toEqual([
   { stageId: "sources", operationClass: "shot-still", subject: "SH01", quantity: 1, attempts: 4 },
   { stageId: "sources", operationClass: "shot-still", subject: "SH02", quantity: 1, attempts: 2 },
   { stageId: "takes", operationClass: "shot-video", subject: "SH03", quantity: 5, attempts: 2 },
  ]);
 });
 test("cannot price an acceptance which would approve an open note", () => {
  expect(() => studioSourcesStartItems({ call: "accept", shots: [{ shot: shot("SH01"), hasPassedTake: false, stillAttemptsRemaining: 4, note: "region" }] })).toThrow("open note");
 });
});

describe("every shot-video forecast bills the duration admission bills, handles included", () => {
 // 120 frames at 24 a second is 5 seconds. Five frames of handle at each end make it 130 frames, 5.4 seconds, and the quote bills 6.
 const handled = shot("SH01", "generated", 5);
 // C-A: the duration belongs to this shot, not an anonymous aggregate.
 const video = { stageId: "takes", operationClass: "shot-video", subject: "SH01" } as const;
 test("the duration is the plan's requirement, rounded up", () => {
  expect(studioShotVideoSeconds(shot("SH01"))).toBe(5);
  expect(studioShotVideoSeconds(handled)).toBe(6);
  expect(studioShotVideoSeconds(shot("SH01", "generated", 12))).toBe(6);
  expect(() => studioShotVideoSeconds({ ...handled, requirements: { durationSeconds: 0 } } as unknown as ProductionPlanShotV3)).toThrow("invalid duration");
 });
 test("Sources, Takes and Shot review price a take for the handled duration, in every call that makes one", () => {
  expect(studioSourcesStartItems({ call: "accept", shots: [{ shot: handled, hasPassedTake: false, stillAttemptsRemaining: 4, note: null }] }))
   .toEqual([{ ...video, quantity: 6, attempts: 2 }]);
  expect(studioTakesSendBackStartItems({ shots: [{ shot: handled, noted: true }] })).toEqual([{ ...video, quantity: 6, attempts: 1 }]);
  expect(studioEscalationStartItems({ shot: handled, context: "take", model: true })).toEqual([{ ...video, quantity: 6, attempts: 2 }]);
  expect(studioTakesAcceptStartItems({ agentReviews: true, shots: [{ shot: handled, hasTake: true }] }))
   .toEqual([{ stageId: "shot-review", operationClass: "model-review", subject: "SH01", quantity: 6, attempts: 1 }]);
 });
 test("a person's round and every no-cost escalation choice price nothing", () => {
  expect(studioTakesAcceptStartItems({ agentReviews: false, shots: [{ shot: handled, hasTake: true }] })).toEqual([]);
  expect(studioEscalationStartItems({ shot: handled, context: "take", model: false })).toEqual([]);
  expect(studioEscalationStartItems({ shot: handled, context: "still", model: true })).toEqual([{ stageId: "sources", operationClass: "shot-still", subject: "SH01", quantity: 1, attempts: 2 }]);
 });
});
