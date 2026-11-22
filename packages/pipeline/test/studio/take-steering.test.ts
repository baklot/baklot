import { describe, expect, test } from "bun:test";
import type { StudioInstrumentCheck } from "../../src/hosted/studio/contract.ts";
import { studioRepairSteering } from "../../src/hosted/studio/check-words.ts";

const sizeFailure: StudioInstrumentCheck = {
 instrument: "container-facts-ffprobe", check: "size", result: "fail", reasons: ["wrong_size"],
 measured: { command: ["ffprobe"], input: ["take/SH02/1"], sha256: `sha256:${"a".repeat(64)}`,
  values: { w: 1024, h: 576, W: 1920, H: 1080 }, ran: "2026-11-12T00:00:00.000Z", tool: "ffprobe", toolVersion: "1", read: null },
};

describe("take repair steering", () => {
 test("a measured deciding size failure carries the actual values", () => {
  expect(studioRepairSteering([sizeFailure])).toEqual(["Size: It is 1024 by 576; the plan asks for 1920 by 1080."]);
 });
 test("an advisory or editorial failure cannot initiate a technical repair", () => {
  expect(studioRepairSteering([{ ...sizeFailure, decides: false }, { ...sizeFailure, instrument: "claim-integrity", check: "claims" }])).toEqual([]);
 });
 test("unknown or unmeasured failures never become invented steering", () => {
  const { measured: _measured, ...withoutMeasurement } = sizeFailure;
  expect(() => studioRepairSteering([withoutMeasurement])).toThrow("no repair wording");
  expect(() => studioRepairSteering([{ ...sizeFailure, reasons: ["unknown_reason"] }])).toThrow("no repair wording");
  expect(() => studioRepairSteering([{ ...sizeFailure, measured: { ...sizeFailure.measured!, values: { w: 1024 } } }])).toThrow("no repair wording");
 });
});
