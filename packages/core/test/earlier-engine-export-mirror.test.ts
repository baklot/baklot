import { describe, expect, test } from "bun:test";
import { STUDIO_EARLIER_ENGINE_EXPORT_SCHEMA_SHA256, validateEarlierEngineExport, validateEarlierEngineRecordsManifest } from "../src/studio/earlier-engine-export.ts";
import { readJson, schemaIdOf, validatorFor } from "./contracts/harness.ts";
import { runMirrorAgreement, zodMirror } from "./contracts/mirror-agreement.ts";

const schema = "contracts/studio/earlier-engine-export.schema.json";
const fixtures = "contracts/studio/earlier-engine-export";
const mirror = zodMirror(validateEarlierEngineExport, { "#/$defs/recordsManifest": validateEarlierEngineRecordsManifest });
runMirrorAgreement(schema, mirror, STUDIO_EARLIER_ENGINE_EXPORT_SCHEMA_SHA256);

describe("earlier engine manifests", () => {
  test("requires snapshot time and refuses extra fields", () => {
    const value = readJson(`${fixtures}/valid-manifest.json`) as Record<string, unknown>;
    const { snapshotTime: _, ...missing } = value;
    for (const candidate of [missing, { ...value, unknown: true }]) {
      expect(validatorFor(schemaIdOf(schema))(candidate)).toBe(false);
      expect(mirror(candidate, undefined).valid).toBe(false);
    }
  });
  test("requires a verified records file descriptor", () => {
    const value = readJson(`${fixtures}/valid-records-manifest.json`) as { files: Record<string, unknown>[] };
    for (const candidate of [{ ...value, files: [] }, { ...value, files: [{ ...value.files[0], sha256: "bad" }] }]) {
      expect(validatorFor(`${schemaIdOf(schema)}#/$defs/recordsManifest`)(candidate)).toBe(false);
      expect(mirror(candidate, "#/$defs/recordsManifest").valid).toBe(false);
    }
  });
});
