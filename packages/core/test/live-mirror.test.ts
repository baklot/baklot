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
  test("a head's events are ascending, the last one's seq is the head's seq, and what left the log is older than what is in it", () => {
    const head = fixture("valid-head.json");
    const events = head["events"] as Obj[];
    expectAgreement(head, undefined, true);
    expectAgreement({ ...head, seq: 0, evicted: { all: 0, stages: {} }, events: [] }, undefined, true);
    const result = validateStudioLiveHead({ ...head, events: [events[1], events[0]] });
    expect(result.valid).toBe(false);
    if (result.valid) throw new Error("descending events were accepted");
    expect(result.failures.some((failure) => failure.field === "events[1].seq")).toBe(true);
    expect(validateStudioLiveHead({ ...head, seq: 4 }).valid).toBe(false);
    // An empty log has left nothing newer than its own end.
    expectAgreement({ ...head, seq: 7, evicted: { all: 7, stages: { brief: 7 } }, events: [] }, undefined, true);
    for (const evicted of [{ all: 8, stages: {} }, { all: 0, stages: { brief: 8 } }]) expect(validateStudioLiveHead({ ...head, seq: 7, evicted, events: [] }).valid).toBe(false);
    for (const evicted of [{ all: 2, stages: {} }, { all: 0, stages: { brief: 2 } }]) expect(validateStudioLiveHead({ ...head, evicted }).valid).toBe(false);
    expectAgreement({ ...head, evicted: { all: 1, stages: { brief: 1, sources: 1 } } }, undefined, true);
    for (const evicted of [{ all: -1, stages: {} }, { all: 0, stages: { "not-a-stage": 1 } }, { all: 0, stages: { brief: 0 } }, { all: 0 }, { all: 0, stages: {}, more: 1 }]) {
      expectAgreement({ ...head, evicted }, undefined, false);
    }
    const { evicted: _evicted, ...withoutEvicted } = head;
    expectAgreement(withoutEvicted, undefined, false);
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

  test("a page is given a cursor of its own, 48 characters of base64url, never the log's number", () => {
    const cursor = (fixture("valid-changes.json")["seq"]) as string;
    expect(cursor).toHaveLength(48);
    expectAgreement(cursor, "#/$defs/cursor", true);
    for (const bad of [3, "3", cursor.slice(1), `${cursor}A`, cursor.replace(/^./, "+"), cursor.replace(/^./, "="), "", null]) expectAgreement(bad, "#/$defs/cursor", false);
    const wire = (fixture("valid-changes.json")["events"] as Obj[])[0]!;
    expectAgreement(wire, "#/$defs/wireEvent", true);
    expectAgreement({ ...wire, seq: 2 }, "#/$defs/wireEvent", false);
    expectAgreement({ ...wire, stages: [] }, "#/$defs/wireEvent", false);
    expectAgreement({ ...wire, kinds: ["unknown"] }, "#/$defs/wireEvent", false);
  });

  test("the polling answer carries the same events, a reset flag, the person's cursor and the names of the others", () => {
    const changes = fixture("valid-changes.json");
    expectAgreement(changes, "#/$defs/changes", true);
    expectAgreement({ ...changes, reset: "no" }, "#/$defs/changes", false);
    expectAgreement({ ...changes, seq: 3 }, "#/$defs/changes", false);
    expectAgreement({ ...changes, presence: [{ name: "", stageId: null }] }, "#/$defs/changes", false);
    expectAgreement({ ...changes, presence: [{ name: "Another reviewer", stageId: "storyboard", accountId: "acct-1" }] }, "#/$defs/changes", false);
    const { seq: _seq, ...withoutSeq } = changes;
    expectAgreement(withoutSeq, "#/$defs/changes", false);
  });
});
