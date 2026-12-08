import { expect, test } from "bun:test";
import type { EngineGate } from "../../../core/src/studio/common.ts";
import { buildStudioBindingState } from "../../src/hosted/studio/binding-state.ts";
import { INTENT_UNIT, studioDigest, type StudioArtifactSnapshot } from "../../src/hosted/studio/contract.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioEvidenceNode } from "../../src/hosted/studio/dependency-graph.ts";
import { resolveStudioSelector, studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { STUDIO_STARTER, studioStarterPolicy } from "../../src/hosted/studio/starter.ts";
import { starterEffectiveContent } from "./fixtures/starter-effective.ts";

const owner = { kind: "person" as const, accountId: "binding-owner" };
const productionId = "binding-production";
const policy = studioStarterPolicy(productionId, owner, "2026-11-16T00:00:00.000Z");
const artifacts: StudioArtifactSnapshot[] = STUDIO_STARTER.documents.map((doc) => {
 const content = starterEffectiveContent(doc.artifactId, doc.content);
 return { artifactId: doc.artifactId, type: doc.type, revision: 1, digest: studioDigest(content), content, inputDigest: null };
});
const state = buildStudioBindingState({ productionId, artifacts, policy, release: STUDIO_GATE_RELEASE() });
/** The starter is a picture production; an absent restriction applies to both media. */
const nodes = (STUDIO_DEPENDENCY_GRAPH().evidence as unknown as readonly StudioEvidenceNode[])
 .filter((node) => node.requiredForMedium === undefined || node.requiredForMedium.includes("picture"));
const byText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

test("every resolving starter intent gate retains all six legacy binding digests without armed media", () => {
 expect(Object.values(STUDIO_GATE_RELEASE().instruments).every((entry) => entry.armed === undefined)).toBe(true);
 for (const gate of ["plan", "board", "greenlight", "animatic", "screening"] as const satisfies readonly EngineGate[]) {
  const bound = studioGateBinding(state, INTENT_UNIT, gate);
  if (!bound.ok) throw new Error(`${gate}: ${bound.reasons.join("; ")}`);
  const matching = nodes.filter((node) => node.unitKind === "intent" && node.gate === gate);
  const nonhuman = matching.filter((node) => node.authority !== "human");
  const implementations = [...new Set(nonhuman.map((node) => node.instrument))].sort(byText)
   .map((instrument) => ({ instrument, implementationDigest: STUDIO_GATE_RELEASE().instruments[instrument]!.implementationDigest }));
  const controls = new Map<string, { instrument: string; medium: string; controlDigest: string | null }>();
  for (const node of nonhuman) for (const medium of node.media) {
   controls.set(`${node.instrument}/${medium}`, { instrument: node.instrument, medium, controlDigest: STUDIO_GATE_RELEASE().instruments[node.instrument]!.controls[medium] ?? null });
  }
  const first = matching.map((node) => {
   const selector = node.inputs.find((item) => item.edge === "binds")?.selector;
   if (selector === undefined) throw new Error("missing selector");
   const resolution = resolveStudioSelector(state, selector, INTENT_UNIT.params);
   if ("unavailable" in resolution) throw new Error(resolution.unavailable);
   return { selector: resolution.selector, entries: resolution.entries.map(({ id, digest }) => ({ id, digest })) };
  });
  const all = bound.resolutions.map((resolution) => ({ selector: resolution.selector, entries: resolution.entries.map(({ id, digest }) => ({ id, digest })) }));
  const rule = policy.gates.find((item) => item.station === "intent" && item.unitKind === "intent" && item.gate === gate);
  if (rule === undefined) throw new Error(`missing policy ${gate}`);
  expect(bound.binding).toEqual({
   artifactDigest: studioDigest(first), inputDigest: studioDigest(all), rubricDigest: rule.rubricDigest, configDigest: rule.configDigest,
   controlDigest: studioDigest([...controls.values()].sort((a, b) => byText(a.instrument, b.instrument) || byText(a.medium, b.medium))),
   implementationDigest: studioDigest(implementations),
  });
 }
});

test("an armed set changes the control slot without changing the other five binding digests", () => {
 const before = studioGateBinding(state, INTENT_UNIT, "plan");
 if (!before.ok) throw new Error(before.reasons.join("; "));
 const id = "plan-preflight";
 const entry = STUDIO_GATE_RELEASE().instruments[id]!;
 const armed = { confirmation: { callId: `check-call-${studioDigest("call")}`, recordDigest: studioDigest("record") }, checks: ["schema"], judge: null };
 const release = { ...STUDIO_GATE_RELEASE(), instruments: { ...STUDIO_GATE_RELEASE().instruments,
  [id]: { ...entry, armed: { document: armed } } } };
 const after = studioGateBinding({ ...state, release }, INTENT_UNIT, "plan");
 if (!after.ok) throw new Error(after.reasons.join("; "));
 expect(after.binding.controlDigest).not.toBe(before.binding.controlDigest);
 const { controlDigest: _before, ...oldOthers } = before.binding;
 const { controlDigest: _after, ...newOthers } = after.binding;
 expect(newOthers).toEqual(oldOthers);
});
