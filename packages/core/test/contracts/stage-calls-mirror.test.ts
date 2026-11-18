import { describe, expect, test } from "bun:test";
import { anchorSchema } from "../../src/studio/common.ts";
import { STUDIO_STAGE_CALL_SCHEMA_SHA256, studioStageCallDefValidators, validateStageCall } from "../../src/studio/stage-call.ts";
import { STUDIO_STAGE_NOTE_SCHEMA_SHA256, studioStageNoteDefValidators, validateStageNote } from "../../src/studio/stage-note.ts";
import { readJson, schemaIdOf, validatorFor } from "./harness.ts";
import { runMirrorAgreement, zodMirror } from "./mirror-agreement.ts";

runMirrorAgreement("contracts/studio/stage-call.schema.json", zodMirror(validateStageCall, studioStageCallDefValidators), STUDIO_STAGE_CALL_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/stage-note.schema.json", zodMirror(validateStageNote, studioStageNoteDefValidators), STUDIO_STAGE_NOTE_SCHEMA_SHA256);

describe("stage calls and notes", () => {
  test("every anchor kind is available to notes", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const anchors = [
      { kind: "frame", frame: 0 },
      { kind: "time", ms: 10 },
      { kind: "region", frame: 0, x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
      { kind: "line", artifactId: "script", path: "/lines/0/text", range: { from: 0, to: 5 }, revision: 1 },
      { kind: "object", objectId: "shot-1", digest },
    ];
    const note = readJson("contracts/studio/stage-note/valid-note.json") as Record<string, unknown>;
    for (const anchor of anchors) {
      expect(anchorSchema.safeParse(anchor).success).toBe(true);
      expect(validateStageNote({ ...note, anchor }).valid).toBe(true);
    }
    expect(anchorSchema.safeParse({ kind: "region", frame: 0, x: 0, y: 0, width: 0, height: 1 }).success).toBe(false);
  });

  test("a candidate note names only that candidate and never borrows an ordinary revision or anchor", () => {
    const note = readJson("contracts/studio/stage-note/valid-candidate-note.json") as Record<string, unknown>;
    const schema = validatorFor(schemaIdOf("contracts/studio/stage-note.schema.json"));
    expect(schema(note)).toBe(true);
    expect(validateStageNote(note).valid).toBe(true);
    for (const invalid of [
      { ...note, madeOn: { ...(note.madeOn as object), version: 1 } },
      { ...note, anchor: { kind: "frame", frame: 0 } },
      { ...note, target: { ...(note.target as object), candidateId: "cand_wrong" } },
    ]) {
      expect(schema(invalid)).toBe(false);
      expect(validateStageNote(invalid).valid).toBe(false);
    }
    expect(validateStageNote({ ...note, madeOn: { version: null, bindingDigest: `sha256:${"0".repeat(64)}` } }).valid).toBe(false);
  });

  test("review source ids round-trip through the schema and note mirror without narrowing old ids", () => {
    const schema = validatorFor(`${schemaIdOf("contracts/studio/common.schema.json")}#/$defs/anchor`);
    const anchor = { kind: "timeline", start: 0, duration: 60, rate: 30, track: "Picture 1", trackLabel: "Picture",
      item: "shot/1", itemLabel: "Shot 1" };
    const note = readJson("contracts/studio/stage-note/valid-note.json") as Record<string, unknown>;
    for (const value of [anchor, { ...anchor, track: "V1", item: "SH001" },
      { ...anchor, track: "A".repeat(501), item: "B".repeat(501) },
      { ...anchor, track: "\u{1D11E}".repeat(500), item: "\u{1D11E}".repeat(500) }]) {
      expect(schema(value)).toBe(true);
      expect(anchorSchema.safeParse(value).success).toBe(true);
      expect(validateStageNote({ ...note, anchor: value }).valid).toBe(true);
    }
    for (const value of [{ ...anchor, track: "" }, { ...anchor, item: "" },
      { ...anchor, item: `${"a".repeat(500)}/` }, { ...anchor, track: "\u{1D11E}".repeat(501) }]) {
      expect(schema(value)).toBe(false);
      expect(anchorSchema.safeParse(value).success).toBe(false);
    }
  });

  test("binding references must be sorted and unique by id", () => {
    const call = validateStageCall(readJson("contracts/studio/stage-call/valid-accept.json"));
    if (!call.valid) throw new Error("the acceptance fixture is invalid");
    const artifacts = call.value.binding.artifacts;
    expect(validateStageCall({ ...call.value, binding: { ...call.value.binding, artifacts: [...artifacts, { ...artifacts[0]!, revision: 2 }] } }).valid).toBe(false);
  });

  test("the contracts refuse an agent as the author of a stage call or note", () => {
    const actor = { kind: "agent", clientId: "assistant", onBehalfOf: "account_example" };
    const call = readJson("contracts/studio/stage-call/valid-accept.json") as Record<string, unknown>;
    const note = readJson("contracts/studio/stage-note/valid-note.json") as Record<string, unknown>;
    expect(validateStageCall({ ...call, actor }).valid).toBe(false);
    expect(validateStageNote({ ...note, author: actor }).valid).toBe(false);
  });

  test("note body limit counts Unicode characters", () => {
    const note = readJson("contracts/studio/stage-note/valid-note.json") as Record<string, unknown>;
    expect(validateStageNote({ ...note, body: "\u{1D11E}".repeat(2000) }).valid).toBe(true);
    expect(validateStageNote({ ...note, body: "\u{1D11E}".repeat(2001) }).valid).toBe(false);
  });
});
