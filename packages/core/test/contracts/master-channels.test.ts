import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { MASTER_SPEC_SCHEMA_SHA256, validateMasterSpec } from "../../src/studio/documents/master-spec.ts";
import { readJson, repoPath, schemaIdOf, validatorFor } from "./harness.ts";

const schemaPath = "contracts/studio/documents/master-spec.schema.json";
const picture = readJson("contracts/studio/documents/master-spec/valid-sample-ep01-master-spec.json") as Record<string, unknown> & { audio: Record<string, unknown> };
const schema = validatorFor(schemaIdOf(schemaPath));

test("picture master schema and runtime accept only mono and stereo while retaining the audio format constraints", () => {
 expect(createHash("sha256").update(readFileSync(repoPath(schemaPath))).digest("hex")).toBe(MASTER_SPEC_SCHEMA_SHA256);
 for (const channels of [1, 2]) {
  const spec = { ...picture, audio: { ...picture.audio, channels } };
  expect(schema(spec)).toBe(true);
  expect(validateMasterSpec(spec).valid).toBe(true);
 }
 for (const audio of [
  ...[0, 3, 1.5, null, "1"].map(channels => ({ ...picture.audio, channels })),
  { ...picture.audio, codec: "mp3" },
  { ...picture.audio, sampleRate: 44100 },
  { ...picture.audio, extra: true },
 ]) {
  const spec = { ...picture, audio };
  expect(schema(spec)).toBe(false);
  expect(validateMasterSpec(spec).valid).toBe(false);
 }
});
