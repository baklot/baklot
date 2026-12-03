import { expect, test } from "bun:test";
import "../src/remotion/project.ts";
import { getComposedShotComposition, validateComposedShot } from "../src/remotion/compositions.tsx";

test("the public catalog accepts the generic composition and refuses unknown ids", () => {
  const props = { background: "#000000", foreground: "#ffffff", label: "Example" };
  expect(getComposedShotComposition("color-field")).toBeDefined();
  expect(validateComposedShot("sample-shot", "color-field", props)).toEqual(props);
  expect(getComposedShotComposition("missing-composition")).toBeUndefined();
  expect(() => validateComposedShot("sample-shot", "missing-composition", props)).toThrow("unknown composition");
});
