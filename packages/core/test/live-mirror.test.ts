import { describe, expect, test } from "bun:test";
import {
  STUDIO_LIVE_SCHEMA_SHA256,
  studioLiveDefValidators,
  validateStudioLiveHead,
  validateStudioPresence,
} from "../src/studio/live.ts";
import { readJson, schemaIdOf, validatorFor } from "./contracts/harness.ts";
import { runMirrorAgreement, zodMirror } from "./contracts/mirror-agreement.ts";

const schema = "contracts/studio/live.schema.json";
const fixtures = "contracts/studio/live";
const mirror = zodMirror(validateStudioLiveHead, studioLiveDefValidators);
runMirrorAgreement(schema, mirror, STUDIO_LIVE_SCHEMA_SHA256);

type Obj = Record<string, unknown>;
const fixture = (name: string): Obj => readJson(`${fixtures}/${name}`) as Obj;

function expectAgreement(value: unknown, target: string | undefined, valid: boolean): void {
  const validate = validatorFor(schemaIdOf(schema) + (target ?? ""));
  expect(validate(value)).toBe(valid);
  expect(mirror(value, target).valid).toBe(valid);
}

describe("the live feed contract", () => {
  test("a head's events are ascending and the last one's seq is the head's seq", () => {
    const head = fixture("valid-head.json");
    const events = head["events"] as Obj[];
    expectAgreement(head, undefined, true);
    expectAgreement({ ...head, seq: 0, events: [] }, undefined, true);
    const result = validateStudioLiveHead({ ...head, events: [events[1], events[0]] });
    expect(result.valid).toBe(false);
    if (result.valid) throw new Error("descending events were accepted");
    expect(result.failures.some((failure) => failure.field === "events[1].seq")).toBe(true);
    expect(validateStudioLiveHead({ ...head, seq: 4 }).valid).toBe(false);
  });

  test("an event names every stage or a unique, non-empty list, and a unique set of known kinds", () => {
    const event = (fixture("valid-head.json")["events"] as Obj[])[0]!;
    expectAgreement(event, "#/$defs/event", true);
    expectAgreement({ ...event, stages: "all" }, "#/$defs/event", true);
    for (const stages of [[], ["storyboard", "storyboard"], ["not-a-stage"], "some"]) expectAgreement({ ...event, stages }, "#/$defs/event", false);
    for (const kinds of [[], ["artifact", "artifact"], ["unknown"], ["artifact", "call", "note", "team", "work", "import", "artifact"]]) expectAgreement({ ...event, kinds }, "#/$defs/event", false);
    expectAgreement({ ...event, seq: 0 }, "#/$defs/event", false);
    expectAgreement({ ...event, at: "2026-11-20 10:00:00" }, "#/$defs/event", false);
  });

  test("a production keeps each person once and at most twenty people", () => {
    const presence = fixture("valid-presence.json");
    const viewers = presence["viewers"] as Obj[];
    expect(validateStudioPresence(presence).valid).toBe(true);
    const twice = validateStudioPresence({ ...presence, viewers: [viewers[0], { ...viewers[1], accountId: viewers[0]!["accountId"] }] });
    expect(twice.valid).toBe(false);
    if (twice.valid) throw new Error("a person twice was accepted");
    expect(twice.failures.some((failure) => failure.field === "viewers[1].accountId")).toBe(true);
    expectAgreement({ ...presence, viewers: [{ ...viewers[0], stageId: "not-a-stage" }] }, "#/$defs/presence", false);
  });

  test("the polling answer carries the same events, a reset flag and the names of the others", () => {
    const changes = fixture("valid-changes.json");
    expectAgreement(changes, "#/$defs/changes", true);
    expectAgreement({ ...changes, reset: "no" }, "#/$defs/changes", false);
    expectAgreement({ ...changes, presence: [{ name: "", stageId: null }] }, "#/$defs/changes", false);
    expectAgreement({ ...changes, presence: [{ name: "Another reviewer", stageId: "storyboard", accountId: "acct-1" }] }, "#/$defs/changes", false);
    const { seq: _seq, ...withoutSeq } = changes;
    expectAgreement(withoutSeq, "#/$defs/changes", false);
  });
});
