import { describe, expect, test } from "bun:test";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioEvidenceNode } from "../../src/hosted/studio/dependency-graph.ts";
import { studioAuthorityDecides, studioAuthorityUnarmed } from "../../src/hosted/studio/control-standing.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { evaluateWorkflowGate, type WorkflowBinding, type WorkflowEvidence, type WorkflowGraphInput } from "../../src/hosted/workflow-graph.ts";

/**
 * A passage's measuring gate and an unarmed check (D3 c). `passage-join-instruments` is a tool check with committed controls, so it decides
 * on them; with no controls it is unarmed and the passage holds, saying a person is the check. An unarmed required gate never satisfies a
 * resolution, however the records on it read.
 */
const NODES = (STUDIO_DEPENDENCY_GRAPH().evidence as readonly StudioEvidenceNode[]).filter((node) => node.instrument === "passage-join-instruments");
const standing = (release: StudioGateRelease | null) => ({ nodes: NODES, release, confirmed: new Map(), catalog: [], mediaOf: () => ["photoreal" as const] });
const withoutControls = (release: StudioGateRelease): StudioGateRelease => ({
  ...release, instruments: { ...release.instruments, "passage-join-instruments": { ...release.instruments["passage-join-instruments"]!, controls: {} } },
});

describe("the passage's measuring check", () => {
  test("is required: a tool check that decides on its committed controls, and holds without them", () => {
    expect(NODES.map((node) => [node.gate, node.authority, node.decides])).toEqual([["technical", "instrument", "required"]]);
    expect(studioAuthorityUnarmed(standing(STUDIO_GATE_RELEASE()))).toBe(false);
    expect(studioAuthorityDecides(standing(STUDIO_GATE_RELEASE()))).toBe(true);
    expect(studioAuthorityUnarmed(standing(withoutControls(STUDIO_GATE_RELEASE())))).toBe(true);
    expect(studioAuthorityUnarmed(standing(null))).toBe(true);
  });
});

const digest = (value: string) => `sha256:${value.repeat(64)}`;
const binding: WorkflowBinding = { artifactDigest: digest("a"), inputDigest: digest("b"), rubricDigest: digest("c"), configDigest: digest("d"), controlDigest: digest("e"), implementationDigest: digest("f") };
const pass: WorkflowEvidence = { station: "produce", unitId: "passage/P1", gate: "technical", binding, evidenceId: "instrument", instrumentAvailable: true, result: "pass", authority: "instrument" };
const input = (unit: object, evidence: readonly WorkflowEvidence[]): WorkflowGraphInput => ({
  productionId: "p", pipeline: { id: "film" }, run: {},
  units: [{ station: "produce", unitId: "passage/P1", unitKind: "passage", dependsOn: [], bindings: { technical: binding }, status: "pending", ...unit }],
  policies: [{ station: "produce", unitKind: "passage", gate: "technical", authorities: ["instrument"] }],
  evidence,
} as unknown as WorkflowGraphInput);
const gate = (graph: WorkflowGraphInput, run: "pass" | "env_blocked" | null = "pass") => evaluateWorkflowGate(graph, "produce", "passage/P1", "technical", binding, run ?? undefined);

describe("an unarmed required gate never satisfies a resolution", () => {
  test("it holds as unarmed whatever the run reads and whatever evidence stands on it; armed, a deciding pass resolves it", () => {
    const unarmed = { unarmedAuthorities: { technical: ["instrument"] } };
    for (const run of ["pass", "env_blocked", null] as const) expect(gate(input(unarmed, [pass]), run).status).not.toBe("passed");
    expect(gate(input(unarmed, [pass])).status).toBe("held");
    expect(gate(input(unarmed, [pass])).reason).toBe("unarmed");
    expect(gate(input(unarmed, []), null).status).not.toBe("passed");
    expect(gate(input({}, [pass])).status).toBe("passed");
    expect(gate(input({}, [])).status).not.toBe("passed");
  });

  test("a gate whose only authority does not decide passes on nothing, which is why a check that must decide is marked required, not when armed", () => {
    // The shape the passage's gates had: both checks `when_armed`, so each authority dropped as non-deciding and the gate read passed with no evidence.
    expect(gate(input({ nonDecidingAuthorities: { technical: ["instrument"] } }, []), null).status).toBe("passed");
  });
});
