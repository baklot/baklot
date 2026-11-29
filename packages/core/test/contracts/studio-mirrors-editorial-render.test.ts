import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import {
  STUDIO_CAPTION_RULES, STUDIO_CAPTION_RULES_DATA_SHA256, STUDIO_CAPTION_RULES_SCHEMA_SHA256,
  validateStudioCaptionRules,
} from "../../src/studio/caption-rules.ts";
import {
  STUDIO_PROGRAM_RENDER_SCHEMA_SHA256, studioProgramRenderDefValidators, validateStudioProgramRender,
} from "../../src/studio/program-render.ts";
import {
  STUDIO_EDITORIAL_RENDER_SCHEMA_SHA256, studioEditorialRenderDefValidators, validateStudioEditorialRecord,
  studioEditorialRenderId,
} from "../../src/studio/editorial-render.ts";
import { readJson, repoPath } from "./harness";
import { runMirrorAgreement, zodMirror } from "./mirror-agreement";

runMirrorAgreement("contracts/studio/caption-rules.schema.json", zodMirror(validateStudioCaptionRules), STUDIO_CAPTION_RULES_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/program-render.schema.json", zodMirror(validateStudioProgramRender, studioProgramRenderDefValidators), STUDIO_PROGRAM_RENDER_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/editorial-render.schema.json", zodMirror(validateStudioEditorialRecord, studioEditorialRenderDefValidators), STUDIO_EDITORIAL_RENDER_SCHEMA_SHA256);

describe("editorial contract data", () => {
  test("the sourced caption data matches its runtime copy and pin", () => {
    const path = "contracts/studio/caption-rules.json";
    expect(readJson(path)).toEqual(STUDIO_CAPTION_RULES);
    expect(createHash("sha256").update(readFileSync(repoPath(path))).digest("hex")).toBe(STUDIO_CAPTION_RULES_DATA_SHA256);
  });

  test("render identity separates kind, plan, stage, revision and candidate", () => {
    const first = `sha256:${"1".repeat(64)}`;
    const second = `sha256:${"2".repeat(64)}`;
    const subject = { stageId: "cut", version: 1, candidateId: null };
    const id = studioEditorialRenderId("cut", first, subject);
    expect(id).not.toBe(studioEditorialRenderId("finished", first, subject));
    expect(id).not.toBe(studioEditorialRenderId("cut", second, subject));
    expect(id).not.toBe(studioEditorialRenderId("cut", first, { ...subject, stageId: "picture" }));
    expect(id).not.toBe(studioEditorialRenderId("cut", first, { ...subject, version: 2 }));
    expect(id).not.toBe(studioEditorialRenderId("cut", first, { ...subject, version: null, candidateId: "candidate-1" }));
  });
});
