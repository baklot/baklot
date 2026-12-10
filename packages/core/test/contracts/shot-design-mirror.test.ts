import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import shot from "../../../../contracts/studio/documents/shot-contract/valid-sample-ep01-in01.json";
import { STUDIO_SHOT_CONTRACT_SCHEMA_SHA256, validateShotContract } from "../../src/studio/documents/shot-contract.ts";
import { STUDIO_SHOT_ELEMENT_SCHEMA_SHA256, validateStudioShotElement } from "../../src/studio/shot-element.ts";
import { repoPath, schemaIdOf, validatorFor } from "./harness.ts";

const shotSchema = "contracts/studio/documents/shot-contract.schema.json";
const elementSchema = "contracts/studio/shot-element.schema.json";
const camera = { element: "camera", reason: "Frame the reveal.", params: { size: "close" } };

describe("shot design schema mirrors", () => {
 test("schema pins match their files", () => {
  expect(createHash("sha256").update(readFileSync(repoPath(shotSchema))).digest("hex")).toBe(STUDIO_SHOT_CONTRACT_SCHEMA_SHA256);
  expect(createHash("sha256").update(readFileSync(repoPath(elementSchema))).digest("hex")).toBe(STUDIO_SHOT_ELEMENT_SCHEMA_SHA256);
 });
 test("old and optional-design contracts agree, including malformed reasons", () => {
  const validate = validatorFor(schemaIdOf(shotSchema));
  for (const value of [shot, { ...shot, design: { elements: [camera] } }, { ...shot, design: { elements: [{ ...camera, reason: "\u{1F3AC}".repeat(120) }] } }]) {
   expect(validate(value)).toBe(true);
   expect(validateShotContract(value).valid).toBe(true);
  }
  for (const reason of ["first\nsecond", "x".repeat(121), "\u{1F3AC}".repeat(121)]) {
   const value = { ...shot, design: { elements: [{ ...camera, reason }] } };
   expect(validate(value)).toBe(false);
   expect(validateShotContract(value).valid).toBe(false);
  }
  // JSON Schema cannot express uniqueness of one property across different objects; the runtime mirror enforces it.
  const duplicate = { ...shot, design: { elements: [camera, { ...camera, reason: "A second reason." }] } };
  expect(validateShotContract(duplicate).valid).toBe(false);
 });
 test("every public registry entry agrees with its schema mirror", () => {
  const validate = validatorFor(schemaIdOf(elementSchema));
  for (const file of readdirSync(repoPath("contracts/studio/shot-elements")).filter((name) => name.endsWith(".json"))) {
   const value = JSON.parse(readFileSync(repoPath(`contracts/studio/shot-elements/${file}`), "utf8"));
   expect({ file, accepted: validate(value), errors: validate.errors }).toMatchObject({ file, accepted: true, errors: null });
   expect(validateStudioShotElement(value).valid).toBe(true);
  }
  const entry = JSON.parse(readFileSync(repoPath("contracts/studio/shot-elements/camera.json"), "utf8"));
  for (const [length, accepted] of [[32, true], [33, false]] as const) {
   const value = { ...entry, name: "\u{1F3AC}".repeat(length) };
   expect(validate(value)).toBe(accepted);
   expect(validateStudioShotElement(value).valid).toBe(accepted);
  }
 });
});
