import { describe, expect, test } from "bun:test";
import { anchorSchema } from "../../src/studio/common.ts";
import { STUDIO_STAGE_CALL_SCHEMA_SHA256, studioStageCallDefValidators, validateStageCall } from "../../src/studio/stage-call.ts";
import { STUDIO_STAGE_NOTE_SCHEMA_SHA256, studioStageNoteDefValidators, validateStageNote } from "../../src/studio/stage-note.ts";
import { readJson } from "./harness.ts";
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
