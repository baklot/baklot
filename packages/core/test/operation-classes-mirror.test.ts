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

  test("OPERATION_CLASS_IDS lists the thirteen classes in file order", () => {
    const classes = asObject(asObject(readJson(DATA)).classes);
    expect<string[]>([...OPERATION_CLASS_IDS]).toEqual(Object.keys(classes));
    expect(OPERATION_CLASS_IDS).toHaveLength(13);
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

  test("owningStation returns the fixed station of each fixed class and requires a station for model-review, gate-instrument and change-interpretation", () => {
    for (const operationClass of OPERATION_CLASS_IDS) {
      const { owningStation: owner } = OPERATION_CLASSES[operationClass];
      if (owner.kind === "fixed") {
        expect(owningStation(operationClass)).toBe(owner.station);
        expect(owningStation(operationClass, "elsewhere")).toBe(owner.station);
      }
    }
    for (const operationClass of ["model-review", "gate-instrument", "change-interpretation"] as const) {
      expect(OPERATION_CLASSES[operationClass].owningStation).toEqual({ kind: "requesting" });
      expect(() => owningStation(operationClass)).toThrow("must be given");
      expect(() => owningStation(operationClass, "  ")).toThrow("must be given");
      expect(owningStation(operationClass, "direction-book")).toBe("direction-book");
    }
  });
});
