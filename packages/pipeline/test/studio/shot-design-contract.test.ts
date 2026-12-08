import { describe, expect, test } from "bun:test";
import shot from "../../../../contracts/studio/documents/shot-contract/valid-sample-ep01-in01.json";
import { validateShotContract } from "../../../core/src/studio/documents/shot-contract.ts";
import { compiledShotContract } from "../../src/hosted/studio/plan-compile.ts";

describe("shot design contract", () => {
  const design = { elements: [{ element: "camera", reason: "Keep the lantern framed during the move.", params: { size: "close" } }] };

  test("preserves the old compiled identity and excludes design-only edits", () => {
    const original = compiledShotContract(shot);
    const changed = compiledShotContract({ ...shot, design });
    expect(original).toHaveProperty("digest", "sha256:962fca82893e62695f0916ec3b53bd3e12fcd6081722067de7ffc0ae1307ad9c");
    expect(changed).toEqual(original);
    expect(compiledShotContract({ ...shot, prompt: "A lantern falls from the bench.", design })).not.toEqual(original);
  });

  test("rejects duplicated element identifiers and multiline or overlong reasons", () => {
    const withElements = (elements: unknown[]) => ({ ...shot, design: { elements } });
    expect(validateShotContract(withElements(design.elements)).valid).toBe(true);
    expect(validateShotContract(withElements([design.elements[0], { element: "camera", reason: "Another reason" }])).valid).toBe(false);
    expect(validateShotContract(withElements([{ element: "camera", reason: "line one\nline two" }])).valid).toBe(false);
    expect(validateShotContract(withElements([{ element: "camera", reason: "x".repeat(121) }])).valid).toBe(false);
  });
});
