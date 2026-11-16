import { describe, expect, test } from "bun:test";
import { studioDocumentValidator } from "../../src/studio/documents/index.ts";
import { DELIVERY_MANIFEST_SCHEMA_SHA256, validateDeliveryManifest } from "../../src/studio/documents/delivery-manifest.ts";
import { DESTINATIONS_SCHEMA_SHA256, validateDestinations } from "../../src/studio/documents/destinations.ts";
import { readJson, schemaIdOf, validatorFor } from "./harness.ts";
import { runMirrorAgreement, zodMirror } from "./mirror-agreement.ts";

const MANIFEST = "contracts/studio/documents/delivery-manifest.schema.json";
const DESTINATIONS = "contracts/studio/documents/destinations.schema.json";
const MANIFEST_FIXTURE = "contracts/studio/documents/delivery-manifest/valid-picture-and-sound.json";
const LEGACY_FIXTURE = "contracts/studio/documents/delivery-manifest/valid-legacy-manifest.json";
const DESTINATIONS_FIXTURE = "contracts/studio/documents/destinations/valid-three-places.json";

runMirrorAgreement(MANIFEST, zodMirror(validateDeliveryManifest), DELIVERY_MANIFEST_SCHEMA_SHA256);
runMirrorAgreement(DESTINATIONS, zodMirror(validateDestinations), DESTINATIONS_SCHEMA_SHA256);

type ObjectValue = Record<string, any>;
const copy = (path: string): ObjectValue => structuredClone(readJson(path)) as ObjectValue;

describe("delivery document registration", () => {
  test("registers both documents while media types remain unregistered", () => {
    expect(studioDocumentValidator("master")).toBeUndefined();
    for (const [type, path] of [["delivery-manifest", MANIFEST_FIXTURE], ["destinations", DESTINATIONS_FIXTURE]] as const) {
      const validate = studioDocumentValidator(type);
      expect(validate).toBeDefined();
      expect(validate!(readJson(path)).valid).toBe(true);
      expect(validate!({ schemaVersion: 1 }).valid).toBe(false);
    }
  });

  test("preserves the complete formerly accepted manifest shape", () => {
    const legacy = copy(LEGACY_FIXTURE);
    legacy.outputs["16x9"].deliverableId = "another-id";
    legacy.outputs["16x9"].master.artifactId = "master/another-id";
    legacy.outputs["16x9"].specification.artifactId = "script";
    expect(validatorFor(schemaIdOf(MANIFEST))(legacy)).toBe(true);
    expect(validateDeliveryManifest(legacy).valid).toBe(true);
    expect(studioDocumentValidator("delivery-manifest")!(legacy).valid).toBe(false);
  });

  test("requires current output and handoff references to name their own deliverables", () => {
    const cases = [
      [(v: ObjectValue) => { v.outputs["16x9"].deliverableId = "other"; }, "outputs.16x9.deliverableId"],
      [(v: ObjectValue) => { v.outputs["16x9"].master.artifactId = "master/other"; }, "outputs.16x9.master.artifactId"],
      [(v: ObjectValue) => { v.outputs["16x9"].specification.artifactId = "master-spec/other"; }, "outputs.16x9.specification.artifactId"],
      [(v: ObjectValue) => { v.handoff.deliverableId = "other"; }, "handoff.deliverableId"],
    ] as const;
    for (const [mutate, field] of cases) {
      const value = copy(MANIFEST_FIXTURE);
      mutate(value);
      expect(validatorFor(schemaIdOf(MANIFEST))(value)).toBe(true);
      const result = validateDeliveryManifest(value);
      expect(result.valid).toBe(false);
      if (!result.valid) expect(result.failures.some((failure) => failure.field === field)).toBe(true);
    }
  });

  test("requires loudness range on current outputs and refuses picture fields on sound", () => {
    const noRange = copy(MANIFEST_FIXTURE);
    delete noRange.outputs.soundtrack.measuredLoudness.loudnessRangeLu;
    const raster = copy(MANIFEST_FIXTURE);
    raster.outputs.soundtrack.raster = { width: 1920, height: 1080 };
    for (const value of [noRange, raster]) {
      expect(validatorFor(schemaIdOf(MANIFEST))(value)).toBe(false);
      expect(validateDeliveryManifest(value).valid).toBe(false);
    }
  });

  test("enforces destination bounds and unique deliverables in both validators", () => {
    const cases: ((v: ObjectValue) => void)[] = [
      (v) => { v.destinations.youtube.deliverables = []; },
      (v) => { v.destinations.youtube.deliverables = ["16x9", "16x9"]; },
      (v) => { v.destinations.youtube.deliverables = Array.from({ length: 17 }, (_, i) => `id${i}`); },
      (v) => { v.destinations = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`place${i}`, { name: "Place", deliverables: ["16x9"] }])); },
      (v) => { v.destinations.youtube.name = "\u{10400}".repeat(81); },
      (v) => { v.destinations["bad/key"] = { name: "Place", deliverables: ["16x9"] }; },
    ];
    for (const mutate of cases) {
      const value = copy(DESTINATIONS_FIXTURE);
      mutate(value);
      expect(validatorFor(schemaIdOf(DESTINATIONS))(value)).toBe(false);
      expect(validateDestinations(value).valid).toBe(false);
    }
    const unicode = copy(DESTINATIONS_FIXTURE);
    unicode.destinations.youtube.name = "\u{10400}".repeat(80);
    expect(validatorFor(schemaIdOf(DESTINATIONS))(unicode)).toBe(true);
    expect(validateDestinations(unicode).valid).toBe(true);
  });
});
