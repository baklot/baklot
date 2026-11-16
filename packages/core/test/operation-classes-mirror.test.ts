import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { OPERATION_CLASSES, OPERATION_CLASSES_DATA_SHA256, OPERATION_CLASS_IDS, owningStation } from "../src/operation-classes.ts";
import { readJson, repoPath } from "./contracts/harness.ts";

/** Phase E contract A: the operation class mirror, pinned to contracts/operation-classes.json. */

const DATA = "contracts/operation-classes.json";

type Obj = Record<string, unknown>;

function asObject(value: unknown): Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`expected an object, got ${JSON.stringify(value)}`);
  return value as Obj;
}

describe("operation classes mirror", () => {
  test("OPERATION_CLASSES deep-equals contracts/operation-classes.json classes", () => {
    expect<unknown>(OPERATION_CLASSES).toStrictEqual(asObject(readJson(DATA)).classes);
  });

  test("OPERATION_CLASS_IDS lists seventeen classes in file order", () => {
    const classes = asObject(asObject(readJson(DATA)).classes);
    expect<string[]>([...OPERATION_CLASS_IDS]).toEqual(Object.keys(classes));
    expect(OPERATION_CLASS_IDS).toEqual([
      "poc-study", "board-study", "shot-still", "still-edit", "shot-video", "shot-edit", "model-3d",
      "scratch-narration", "final-voice", "temp-score", "score", "sound-effect", "lip-sync",
      "model-review", "gate-instrument", "change-interpretation", "agent-authoring",
    ]);
  });

  test("the data sha256 equals OPERATION_CLASSES_DATA_SHA256", () => {
    const digest = createHash("sha256").update(readFileSync(repoPath(DATA))).digest("hex");
    expect(digest).toBe(OPERATION_CLASSES_DATA_SHA256);
  });

  test("shot-video launches on kie, atlasCloud and oxen (correction 10)", () => {
    expect(OPERATION_CLASSES["shot-video"].launchProviders).toEqual(["kie", "atlasCloud", "oxen"]);
  });

  test("change-interpretation is routed by price on gemini and openai, and its open finding is closed (L76)", () => {
    expect(OPERATION_CLASSES["change-interpretation"].routedByPrice).toBe(true);
    expect(OPERATION_CLASSES["change-interpretation"].launchProviders).toEqual(["gemini", "openai"]);
    expect(asObject(readJson(DATA)).findings).toEqual([]);
  });
  test("new classes carry their job and capability requirements without unsourced launch providers", () => {
    expect(OPERATION_CLASSES["still-edit"]).toEqual({
      serviceCapabilities: ["image_edit"], spendClass: "still", owningStation: { kind: "requesting" },
      routedByPrice: true, launchProviders: [], job: "Changing a still by a note",
      sharedLibrary: true, requiredCapabilities: ["imageEdit"],
    });
    expect(OPERATION_CLASSES["shot-edit"]).toEqual({
      serviceCapabilities: ["video_edit"], spendClass: "production", owningStation: { kind: "requesting" },
      routedByPrice: true, launchProviders: [], job: "Changing a shot by a note",
      sharedLibrary: false, requiredCapabilities: ["videoEdit"],
    });
    expect(OPERATION_CLASSES["model-3d"]).toEqual({
      serviceCapabilities: ["mesh"], spendClass: "still", owningStation: { kind: "requesting" },
      routedByPrice: true, launchProviders: [], job: "3D models of products and characters",
      sharedLibrary: true, requiredCapabilities: ["imageTo3d"],
    });
    expect(OPERATION_CLASSES["model-review"].job).toBe("Reviewing the work");
    expect(OPERATION_CLASSES["model-review"].launchProviders).toEqual(["gemini", "openai"]);
    expect(OPERATION_CLASSES["gate-instrument"].launchProviders).toEqual(["gemini", "openai"]);
    expect(OPERATION_CLASSES["gate-instrument"].routedByPrice).toBe(false);
  });


  test("owningStation returns a fixed station and requires one for every requesting class", () => {
    for (const operationClass of OPERATION_CLASS_IDS) {
      const { owningStation: owner } = OPERATION_CLASSES[operationClass];
      if (owner.kind === "fixed") {
        expect(owningStation(operationClass)).toBe(owner.station);
        expect(owningStation(operationClass, "elsewhere")).toBe(owner.station);
      }
    }
    for (const operationClass of ["still-edit", "shot-edit", "model-3d", "model-review", "gate-instrument", "change-interpretation", "agent-authoring"] as const) {
      expect(OPERATION_CLASSES[operationClass].owningStation).toEqual({ kind: "requesting" });
      expect(() => owningStation(operationClass)).toThrow("must be given");
      expect(() => owningStation(operationClass, "  ")).toThrow("must be given");
      expect(owningStation(operationClass, "direction-book")).toBe("direction-book");
    }
  });
});
