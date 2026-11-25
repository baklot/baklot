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
  test("a head's events are ascending, the last one's seq is the head's seq, and a position is never ahead of the log or of twenty held changes", () => {
    const head = fixture("valid-head.json");
    const events = head["events"] as Obj[];
    const none = { all: 0, owner: 0, stages: {} };
    expectAgreement(head, undefined, true);
    expectAgreement({ ...head, seq: 0, evicted: none, events: [] }, undefined, true);
    const result = validateStudioLiveHead({ ...head, events: [events[1], events[0]] });
    expect(result.valid).toBe(false);
    if (result.valid) throw new Error("descending events were accepted");
    expect(result.failures.some((failure) => failure.field === "events[1].seq")).toBe(true);
    expect(validateStudioLiveHead({ ...head, seq: 4 }).valid).toBe(false);

    // A change leaves the log from a place only when the twenty newer ones that name it are in it: until then no position is recorded.
    const held = (stages: unknown, from: number, count: number): Obj[] => Array.from({ length: count }, (_, index) => (
      { seq: from + index, at: "2026-11-20T10:00:00.000Z", stages, kinds: ["note"] }));
    const log = (stages: unknown, evicted: Obj, count: number): Obj => ({ ...head, seq: count + 1, evicted, events: held(stages, 2, count) });
    expectAgreement(log(["brief"], { ...none, stages: { brief: 1 } }, 20), undefined, true);
    expectAgreement(log("all", { ...none, all: 1 }, 20), undefined, true);
    expectAgreement(log("owner", { ...none, owner: 1 }, 20), undefined, true);
    for (const [stages, evicted] of [[["brief"], { ...none, stages: { brief: 2 } }], ["all", { ...none, all: 2 }], ["owner", { ...none, owner: 2 }]] as const) {
      // One position later, only nineteen of them follow it.
      expect(validateStudioLiveHead(log(stages, evicted, 20)).valid).toBe(false);
    }
    // The changes held for another place do not count for this one.
    expect(validateStudioLiveHead(log(["sources"], { ...none, stages: { brief: 1 } }, 20)).valid).toBe(false);
    expect(validateStudioLiveHead({ ...head, evicted: { ...none, stages: { brief: 1 } } }).valid).toBe(false);
    // A position is never ahead of the log's own end, and an empty log has left nothing.
    for (const evicted of [{ ...none, all: 4 }, { ...none, owner: 4 }, { ...none, stages: { brief: 4 } }]) expect(validateStudioLiveHead({ ...head, evicted }).valid).toBe(false);
    expect(validateStudioLiveHead({ ...head, seq: 7, evicted: { ...none, stages: { brief: 7 } }, events: [] }).valid).toBe(false);
    for (const evicted of [{ all: -1, owner: 0, stages: {} }, { all: 0, owner: 0, stages: { "not-a-stage": 1 } }, { all: 0, owner: 0, stages: { brief: 0 } }, { all: 0, stages: {} }, { all: 0, owner: 0 }, { all: 0, owner: 0, stages: {}, more: 1 }]) {
      expectAgreement({ ...head, evicted }, undefined, false);
    }
    const { evicted: _evicted, ...withoutEvicted } = head;
    expectAgreement(withoutEvicted, undefined, false);
  });

  test("an event names every stage or a unique, non-empty list, and a unique set of known kinds", () => {
    const event = (fixture("valid-head.json")["events"] as Obj[])[0]!;
    expectAgreement(event, "#/$defs/event", true);
    expectAgreement({ ...event, stages: "all" }, "#/$defs/event", true);
    expectAgreement({ ...event, stages: "owner" }, "#/$defs/event", true);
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
    // An entry for the owner alone is stored, and is told as one that names every stage: the wire never says "owner".
    expectAgreement({ ...wire, stages: "owner" }, "#/$defs/wireEvent", false);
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
