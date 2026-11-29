import { expect, test } from "bun:test";
import { studioPackageCheckPassed } from "../../src/hosted/studio/delivery/package-check.ts";
import type { StudioProductionView } from "../../src/hosted/studio/controller.ts";

const binding = { artifactDigest: "current" };
const result = { unitId: "deliver", gate: "package", authority: "instrument", binding, result: "pass" };
const view = (evidence: unknown[], unit: unknown = {
  unit: { id: "deliver" }, instrumentBindings: {}, bindings: { package: binding }, authorityBindings: {},
}) => ({ run: { evidence }, evaluation: { units: [unit] } }) as unknown as StudioProductionView;

test("package check only accepts the latest current deciding instrument pass", () => {
  expect(studioPackageCheckPassed(view([]))).toBe(false);
  expect(studioPackageCheckPassed(view([{ ...result, result: "fail" }]))).toBe(false);
  expect(studioPackageCheckPassed(view([result]))).toBe(true);
  expect(studioPackageCheckPassed(view([result, { ...result, result: "fail" }]))).toBe(false);
  expect(studioPackageCheckPassed(view([{ ...result, binding: { artifactDigest: "old" } }]))).toBe(false);
  expect(studioPackageCheckPassed(view([{ ...result, decides: false }]))).toBe(false);
  expect(studioPackageCheckPassed(view([{ ...result, authority: "agent" }]))).toBe(false);
  const group = { unit: { id: "deliver" }, instrumentBindings: { package: { free: binding, judged: { artifactDigest: "other" } } }, bindings: {}, authorityBindings: {} };
  expect(studioPackageCheckPassed(view([{ ...result, cost: "free" }], group))).toBe(true);
  expect(studioPackageCheckPassed(view([result], group))).toBe(false);
});
