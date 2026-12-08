import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { OPERATION_CLASSES, OPERATION_CLASSES_DATA_SHA256, OPERATION_CLASS_IDS } from "../src/operation-classes.ts";

const dataBytes = readFileSync(new URL("../../../contracts/operation-classes.json", import.meta.url));
const data = JSON.parse(dataBytes.toString()) as { schemaVersion: number; classes: Record<string, unknown> };

describe("operation classes mirror", () => {
  test("the contract classes and their order equal the runtime mirror", () => {
    expect(data.schemaVersion).toBe(1);
    expect(data.classes).toStrictEqual(OPERATION_CLASSES);
    expect(Object.keys(data.classes)).toEqual([...OPERATION_CLASS_IDS]);
  });

  test("the data sha256 equals the mirror pin", () => {
    expect(createHash("sha256").update(dataBytes).digest("hex")).toBe(OPERATION_CLASSES_DATA_SHA256);
  });
});
