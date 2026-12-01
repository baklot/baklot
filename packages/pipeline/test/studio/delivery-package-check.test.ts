import { expect, test } from "bun:test";
import { studioPackageCheckPassed } from "../../src/hosted/studio/delivery/package-check.ts";
import type { StudioProductionView } from "../../src/hosted/studio/controller.ts";
import { studioPackageCheckWithStanding, studioPackageDecidingGroups } from "../../src/hosted/studio/delivery/package-standing.ts";
import { buildStudioBindingState } from "../../src/hosted/studio/binding-state.ts";
import { DELIVER_UNIT } from "../../src/hosted/studio/contract.ts";
import { confirmedProduceRelease, f1Policy, f1Release } from "./fixtures/synthetic-production.ts";

const binding = { artifactDigest: "current" };
const result = { unitId: "deliver", gate: "package", authority: "instrument", binding, result: "pass" };
const view = (evidence: unknown[], unit: unknown = {
  unit: { id: "deliver" }, instrumentBindings: {}, bindings: { package: binding }, authorityBindings: {}, decidingInstrumentGroups: { package: ["free"] },
}) => ({ run: { evidence }, evaluation: { units: [unit] } }) as unknown as StudioProductionView;

test("package check only accepts the latest current deciding instrument pass", () => {
  expect(studioPackageCheckPassed(view([]))).toBe(false);
  expect(studioPackageCheckPassed(view([{ ...result, result: "fail" }]))).toBe(false);
  expect(studioPackageCheckPassed(view([result]))).toBe(true);
  expect(studioPackageCheckPassed(view([result, { ...result, result: "fail" }]))).toBe(false);
  expect(studioPackageCheckPassed(view([{ ...result, binding: { artifactDigest: "old" } }]))).toBe(false);
  expect(studioPackageCheckPassed(view([{ ...result, decides: false }]))).toBe(false);
  expect(studioPackageCheckPassed(view([{ ...result, authority: "agent" }]))).toBe(false);
  const group = { unit: { id: "deliver" }, instrumentBindings: { package: { free: binding, judged: { artifactDigest: "other" } } }, bindings: {}, authorityBindings: {}, decidingInstrumentGroups: { package: ["free"] } };
  expect(studioPackageCheckPassed(view([{ ...result, cost: "free" }], group))).toBe(true);
  expect(studioPackageCheckPassed(view([result], group))).toBe(false);
});

test("package check counts evidence only while its group decides", () => {
  const { release, confirmed } = confirmedProduceRelease(f1Release());
  const state = buildStudioBindingState({ productionId: "f1", artifacts: [], policy: f1Policy(), release });
  const unit = { unit: DELIVER_UNIT, instrumentBindings: { package: { free: binding, judged: binding } }, bindings: {}, authorityBindings: {} };
  const evidence = { ...result, cost: "free" };
  const withStanding = (entries: unknown[], checkCalls: ReadonlyMap<string, unknown>) =>
    ({ ...view(entries, unit), state, checkCalls, checkCatalog: [] }) as StudioProductionView;
  expect(studioPackageDecidingGroups(withStanding([evidence], new Map()))).toEqual([]);
  expect(studioPackageDecidingGroups(withStanding([evidence], confirmed))).toEqual(["free"]);
  expect(studioPackageCheckWithStanding(withStanding([evidence], new Map()))).toBe(false);
  expect(studioPackageCheckWithStanding(withStanding([evidence], confirmed))).toBe(true);
  expect(studioPackageCheckWithStanding(withStanding([{ ...evidence, result: "fail" }], confirmed))).toBe(false);
  expect(studioPackageCheckWithStanding(withStanding([{ ...result, cost: "judged" }], confirmed))).toBe(false);
});
