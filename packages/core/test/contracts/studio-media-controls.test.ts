import { describe, expect, test } from "bun:test";
import { renderGateRelease, repoInput } from "../../../../scripts/studio/gate-release.ts";
import { STUDIO_MEDIA_CONTROLS_SCHEMA_SHA256, mediaControlsSchema, validateStudioMediaControls } from "../../src/studio/media-controls.ts";
import { STUDIO_CHECK_CONFIRMATION_SCHEMA_SHA256, hasStudioReleaseOrderedChecks, validateStudioCheckConfirmation } from "../../src/studio/check-confirmation.ts";
import { STUDIO_CHECK_CONFIRMERS_SCHEMA_SHA256, isStudioCheckConfirmer, validateStudioCheckConfirmers } from "../../src/studio/check-confirmers.ts";
import { readJson, schemaIdOf, validatorFor } from "./harness";
import { runMirrorAgreement, zodMirror } from "./mirror-agreement";

const mediaSchema = "contracts/studio/media-controls.schema.json";
const confirmationSchema = "contracts/studio/check-confirmation.schema.json";
const confirmersSchema = "contracts/studio/check-confirmers.schema.json";

runMirrorAgreement(mediaSchema, zodMirror(validateStudioMediaControls), STUDIO_MEDIA_CONTROLS_SCHEMA_SHA256);
runMirrorAgreement(confirmationSchema, zodMirror(validateStudioCheckConfirmation), STUDIO_CHECK_CONFIRMATION_SCHEMA_SHA256);
runMirrorAgreement(confirmersSchema, zodMirror(validateStudioCheckConfirmers), STUDIO_CHECK_CONFIRMERS_SCHEMA_SHA256);

const media = mediaControlsSchema.parse(readJson("contracts/studio/media-controls/valid-measurement.json"));
const confirmation = readJson("contracts/studio/check-confirmation/valid-measurement.json");
const confirmers = readJson("manifests/studio-checks/confirmers.json");

function mutate(value: unknown, path: readonly (string | number)[], change: { set: unknown } | { remove: true }): unknown {
  const result: unknown = structuredClone(value);
  let parent: unknown = result;
  for (const part of path.slice(0, -1)) {
    if (typeof parent !== "object" || parent === null) throw new Error("fixture path is not an object");
    parent = Reflect.get(parent, String(part));
  }
  if (typeof parent !== "object" || parent === null || path.length === 0) throw new Error("fixture path has no parent");
  const key = String(path[path.length - 1]);
  if ("remove" in change) Reflect.deleteProperty(parent, key);
  else Reflect.set(parent, key, change.set);
  return result;
}
function remove(value: unknown, path: readonly (string | number)[]): unknown {
  return mutate(value, path, { remove: true });
}
function set(value: unknown, path: readonly (string | number)[], next: unknown): unknown {
  return mutate(value, path, { set: next });
}
function agrees(schema: string, validate: (value: unknown) => { valid: boolean }, value: unknown, expected: boolean): void {
  expect(validatorFor(schemaIdOf(schema))(value)).toBe(expected);
  expect(validate(value).valid).toBe(expected);
}

describe("media controls contract", () => {
  test("all manifest, control, media, source and provenance required fields are enforced by both validators", () => {
    const fields: readonly (readonly (string | number)[])[] = [
      ...["schemaVersion", "instrument", "medium", "kind", "controls", "absent"].map((field) => [field]),
      ...["id", "label", "check", "expect", "subject", "input", "where", "provenance"].map((field) => ["controls", 0, field]),
      ...["kind", "media"].map((field) => ["controls", 0, "subject", field]),
      ...["role", "sha256", "mediaType", "bytes"].map((field) => ["controls", 0, "subject", "media", 0, field]),
      ...["class", "decision", "decidedBy", "decidedAt", "why", "source"].map((field) => ["controls", 0, "provenance", field]),
      ...["path", "sha256", "locator"].map((field) => ["controls", 0, "provenance", "source", field]),
      ...["label", "sha256", "why", "source"].map((field) => ["absent", 0, field]),
    ];
    for (const field of fields) agrees(mediaSchema, validateStudioMediaControls, remove(media, field), false);
  });

  test("each provenance class keeps its source decision and requires the class-specific history", () => {
    const requirements = [[1, "from"], [1, "tool"], [1, "command"], [2, "from"], [2, "tool"], [2, "command"], [2, "what"], [3, "from"], [3, "how"]] as const;
    for (const [index, field] of requirements) {
      agrees(mediaSchema, validateStudioMediaControls, remove(media, ["controls", index, "provenance", field]), false);
    }
    agrees(mediaSchema, validateStudioMediaControls, media, true);
  });

  test("made examples are allowed for measurements and never for reads", () => {
    let made = set(media, ["controls"], [media.controls[2]]);
    agrees(mediaSchema, validateStudioMediaControls, made, true);
    made = set(made, ["kind"], "read");
    agrees(mediaSchema, validateStudioMediaControls, made, false);
    made = set(made, ["controls", 0, "provenance"], media.controls[1]!.provenance);
    agrees(mediaSchema, validateStudioMediaControls, made, true);
  });

  test("a failing example must name the expected reason", () => {
    let missing = set(media, ["controls", 0, "expect"], "not_pass");
    agrees(mediaSchema, validateStudioMediaControls, missing, false);
    missing = set(missing, ["controls", 0, "reason"], "wrong_size");
    agrees(mediaSchema, validateStudioMediaControls, missing, true);
    missing = set(missing, ["controls", 0, "reason"], " ");
    agrees(mediaSchema, validateStudioMediaControls, missing, false);
  });

  test("all five media, seven subject kinds and JSON expectations remain readable", () => {
    for (const medium of ["image", "photoreal", "cel_animation", "audio", "document"]) {
      for (const kind of ["still", "take", "voice-take", "score-take", "sound", "mix", "bundle"]) {
        const example = set(set(media, ["medium"], medium), ["controls", 0, "subject", "kind"], kind);
        agrees(mediaSchema, validateStudioMediaControls, example, true);
      }
    }
    for (const input of [null, true, 1, "word", [1, null, { any: "key" }], { nested: [false] }]) {
      const example = set(media, ["controls", 0, "input"], input);
      agrees(mediaSchema, validateStudioMediaControls, example, true);
    }
  });

  test("overflowing numbers fail at the input pointer in both validators, including nested values", () => {
    const overflow = readJson("contracts/studio/media-controls/invalid-input-overflow.json");
    const schema = validatorFor(schemaIdOf(mediaSchema));
    expect(schema(overflow)).toBe(false);
    expect(schema.errors?.some((error) => error.instancePath === "/controls/0/input" && error.keyword === "anyOf")).toBe(true);
    const mirror = validateStudioMediaControls(overflow);
    expect(mirror.valid).toBe(false);
    if (mirror.valid) throw new Error("the overflowing input passed the mirror");
    expect(mirror.failures.some((failure) => failure.field === "controls[0].input")).toBe(true);
    for (const input of [Infinity, -Infinity, NaN, [1, Infinity], { nested: [0, { number: -Infinity }] }]) {
      agrees(mediaSchema, validateStudioMediaControls, set(media, ["controls", 0, "input"], input), false);
    }
    agrees(mediaSchema, validateStudioMediaControls, readJson("contracts/studio/media-controls/valid-nested-input.json"), true);
  });

  test("frame and seconds windows are closed and cannot mix coordinate systems", () => {
    for (const where of [null, { fromFrame: 0, toFrame: 3 }, { fromSeconds: 0.25, toSeconds: 2.5 }]) {
      const example = set(media, ["controls", 0, "where"], where);
      agrees(mediaSchema, validateStudioMediaControls, example, true);
    }
    for (const where of [{ fromFrame: 0, toSeconds: 1 }, { fromFrame: 0, toFrame: 1, extra: true }, { fromFrame: 0.5, toFrame: 1 }, { fromSeconds: -1, toSeconds: 1 }]) {
      const example = set(media, ["controls", 0, "where"], where);
      agrees(mediaSchema, validateStudioMediaControls, example, false);
    }
  });

  test("unknown properties are refused on every closed record", () => {
    const paths: readonly (readonly (string | number)[])[] = [[], ["controls", 0], ["controls", 0, "subject"], ["controls", 0, "subject", "media", 0], ["controls", 0, "provenance"], ["controls", 0, "provenance", "source"], ["absent", 0]];
    for (const path of paths) {
      const example = set(media, [...path, "extra"], true);
      agrees(mediaSchema, validateStudioMediaControls, example, false);
    }
  });
});

describe("confirmation contract", () => {
  test("all binding fields are required and both count fields remain optional", () => {
    for (const field of ["schemaVersion", "instrument", "medium", "callId", "recordDigest", "manifestDigest", "runId", "runDigest", "confirmedAt", "confirmedBy", "checks", "judge"]) {
      agrees(confirmationSchema, validateStudioCheckConfirmation, remove(confirmation, [field]), false);
    }
    agrees(confirmationSchema, validateStudioCheckConfirmation, remove(confirmation, ["goodCount"]), true);
    agrees(confirmationSchema, validateStudioCheckConfirmation, remove(confirmation, ["badCount"]), true);
  });

  test("judge offer, nullable identity, instructions and unique checks use release definitions", () => {
    let example = set(confirmation, ["judge"], {
      model: { provider: "gemini", model: "gemini-3.8-flash" },
      identity: null,
      instructionsDigest: `sha256:${"c".repeat(64)}`,
    });
    agrees(confirmationSchema, validateStudioCheckConfirmation, example, true);
    example = set(example, ["judge", "identity"], "shared-model");
    agrees(confirmationSchema, validateStudioCheckConfirmation, example, true);
    for (const field of ["model", "identity", "instructionsDigest"]) {
      agrees(confirmationSchema, validateStudioCheckConfirmation, remove(example, ["judge", field]), false);
    }
    example = set(example, ["checks"], ["size", "size"]);
    agrees(confirmationSchema, validateStudioCheckConfirmation, example, false);
  });

  test("release ordering is enforced separately from the equivalent structural validators", () => {
    let example = set(confirmation, ["checks"], ["size", "blank"]);
    agrees(confirmationSchema, validateStudioCheckConfirmation, example, true);
    expect(hasStudioReleaseOrderedChecks(example)).toBe(false);
    example = set(example, ["checks"], ["blank", "size"]);
    expect(hasStudioReleaseOrderedChecks(example)).toBe(true);
    example = set(example, ["callId"], "not-a-call");
    expect(hasStudioReleaseOrderedChecks(example)).toBe(false);
  });
});

describe("confirmer authorization data", () => {
  test("the committed list authorizes the named normalized account only", () => {
    agrees(confirmersSchema, validateStudioCheckConfirmers, confirmers, true);
    expect(isStudioCheckConfirmer(confirmers, "jason@waldrip.net")).toBe(true);
    expect(isStudioCheckConfirmer(confirmers, "other@example.com")).toBe(false);
    expect(isStudioCheckConfirmer(confirmers, "Jason@waldrip.net")).toBe(false);
  });

  test("a missing file, missing list, empty list or invalid list never grants access", () => {
    for (const value of [null, undefined, {}, { schemaVersion: 1 }, { schemaVersion: 1, confirmers: [] }, { schemaVersion: 1, confirmers: ["jason@waldrip.net"], everyone: true }, { schemaVersion: 1, confirmers: ["Jason@waldrip.net"] }]) {
      expect(isStudioCheckConfirmer(value, "jason@waldrip.net")).toBe(false);
      expect(isStudioCheckConfirmer(value, "other@example.com")).toBe(false);
    }
  });
  test("the gate release does not depend on the confirmer list in either location", () => {
    const input = repoInput();
    const expected = renderGateRelease(input);
    const paths = ["manifests/studio-controls/confirmers.json", "manifests/studio-checks/confirmers.json"];
    expect(input.controls.some((control) => paths.includes(control.file))).toBe(false);
    for (const file of paths) {
      for (const list of [confirmers, { schemaVersion: 1, confirmers: [] }]) {
        const bytes = new TextEncoder().encode(JSON.stringify(list));
        expect(renderGateRelease({ ...input, controls: [...input.controls, { file, bytes }] })).toBe(expected);
      }
    }
  });
});
