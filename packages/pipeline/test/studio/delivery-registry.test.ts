import { describe, expect, test } from "bun:test";
import { buildStudioBindingState } from "../../src/hosted/studio/binding-state.ts";
import { DELIVER_UNIT, studioDigest, type StudioArtifactSnapshot } from "../../src/hosted/studio/contract.ts";
import { resolveStudioSelector, studioArtifactCurrency, studioArtifactInputDigest, studioDecisionBinding, studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { f2ProduceFixture, f3ProduceFixture, withQualified } from "./parity/produce-state.ts";

describe("delivery registry bindings", () => {
  test("the sample episode reaches a current master with its own three accepted takes", async () => {
    const { productionId, artifacts, policy, release, produce } = await f2ProduceFixture();
    const state = withQualified(buildStudioBindingState({ productionId, artifacts, policy, release }), produce);
    for (const id of ["in01", "sh065", "sh082"]) {
      expect(state.qualified?.get("accepted")?.get(`shot/${id}`)).toMatchObject({ artifactId: `take/${id}/1` });
    }
    expect(studioArtifactCurrency(state, "master/16x9").current).toBe(true);
  });

  test("a picture master loses its locked edit if an agent replaces either required cut authority", async () => {
    const { productionId, artifacts, policy, release, produce } = await f3ProduceFixture();
    const stateFor = (snapshot: typeof policy) =>
      withQualified(buildStudioBindingState({ productionId, artifacts, policy: snapshot, release }), produce);
    const current = stateFor(policy);
    expect(studioArtifactCurrency(current, "master/picture").current).toBe(true);

    for (const replaced of ["human", "instrument"] as const) {
      const changed = structuredClone(policy);
      const cut = changed.gates.find((gate) => gate.unitKind === "cut" && gate.gate === "cut_lock")!;
      expect(cut.authorities).toContain(replaced);
      cut.authorities = cut.authorities.map((authority) => authority === replaced ? "agent" : authority);
      const state = stateFor(changed);
      expect(resolveStudioSelector(state, "edit-decision@locked", {}), replaced).toHaveProperty("unavailable");
      expect(studioArtifactCurrency(state, "master/picture").current, replaced).toBe(false);
    }
  });

  test("the new master inputs stale an old master while the package binds the master bytes", async () => {
    const fixture = await f3ProduceFixture();
    const stateFor = (artifacts: readonly StudioArtifactSnapshot[]) => withQualified(buildStudioBindingState({
      productionId: fixture.productionId, artifacts, policy: fixture.policy, release: fixture.release,
    }), fixture.produce);
    const state = stateFor(fixture.artifacts);
    const masterId = "master/picture";
    const current = studioArtifactInputDigest(state, masterId);
    if (!current.ok) throw new Error(current.reasons.join("; "));
    const oldSelectors = ["edit-decision@locked", "master-spec", "mix", "titles", "captions", "picture-treatment"];
    const oldResolutions = oldSelectors.map((selector) => {
      const resolved = resolveStudioSelector(state, selector, { deliverable: "picture" });
      if ("unavailable" in resolved) throw new Error(resolved.unavailable);
      return { selector: resolved.selector, entries: resolved.entries.map(({ id, digest }) => ({ id, digest })) };
    }).sort((a, b) => a.selector < b.selector ? -1 : a.selector > b.selector ? 1 : 0);
    const oldDigest = studioDigest(oldResolutions);
    expect(current.digest).not.toBe(oldDigest);
    const oldArtifacts = fixture.artifacts.map((artifact) => artifact.artifactId === masterId ? { ...artifact, inputDigest: oldDigest } : artifact);
    const oldState = stateFor(oldArtifacts);
    expect(studioArtifactCurrency(oldState, masterId).current).toBe(false);
    expect(studioArtifactCurrency(state, masterId).current).toBe(true);

    const gate = studioGateBinding(state, DELIVER_UNIT, "package");
    const decision = studioDecisionBinding(state, "package", { kind: "production" });
    expect(gate.ok).toBe(true);
    expect(decision.ok).toBe(true);
    expect(studioGateBinding(oldState, DELIVER_UNIT, "package")).toEqual(gate);
    expect(studioDecisionBinding(oldState, "package", { kind: "production" })).toEqual(decision);

    for (const artifactId of ["finished-cut", "program-mix", "master-spec/picture", "captions", "script"]) {
      expect(fixture.artifacts.some((artifact) => artifact.artifactId === artifactId)).toBe(true);
      const moved = fixture.artifacts.map((artifact) => artifact.artifactId === artifactId ? { ...artifact, digest: studioDigest({ changed: artifactId }) } : artifact);
      const newInput = studioArtifactInputDigest({ ...state, artifacts: new Map(moved.map((artifact) => [artifact.artifactId, artifact] as const)) }, masterId);
      expect(newInput.ok && newInput.digest !== current.digest).toBe(true);
    }
    const remastered = fixture.artifacts.map((artifact) => artifact.artifactId === masterId ? { ...artifact, digest: studioDigest("new master bytes") } : artifact);
    expect(studioGateBinding(stateFor(remastered), DELIVER_UNIT, "package")).not.toEqual(gate);
    expect(studioDecisionBinding(stateFor(remastered), "package", { kind: "production" })).not.toEqual(decision);
  }, 300_000);

  test("the package gate binds the master specification, the deliverables and the locked edit, so changing one alone moves its binding", async () => {
    const fixture = await f3ProduceFixture();
    const stateFor = (artifacts: readonly StudioArtifactSnapshot[]) => withQualified(buildStudioBindingState({
      productionId: fixture.productionId, artifacts, policy: fixture.policy, release: fixture.release,
    }), fixture.produce);
    const base = studioGateBinding(stateFor(fixture.artifacts), DELIVER_UNIT, "package");
    expect(base.ok).toBe(true);
    for (const artifactId of ["master-spec/picture", "deliverables"]) {
      expect(fixture.artifacts.some((artifact) => artifact.artifactId === artifactId)).toBe(true);
      const moved = fixture.artifacts.map((artifact) => artifact.artifactId === artifactId ? { ...artifact, digest: studioDigest({ changed: artifactId }) } : artifact);
      expect(studioGateBinding(stateFor(moved), DELIVER_UNIT, "package"), artifactId).not.toEqual(base);
    }
  }, 300_000);

  test("the package gate binds the revision of the master specification and of the locked edit besides their content: a revision-only write moves its binding", async () => {
    const fixture = await f3ProduceFixture();
    const stateFor = (artifacts: readonly StudioArtifactSnapshot[]) => withQualified(buildStudioBindingState({
      productionId: fixture.productionId, artifacts, policy: fixture.policy, release: fixture.release,
    }), fixture.produce);
    const base = stateFor(fixture.artifacts);
    const locked = base.qualified?.get("locked")?.get("cut");
    if (locked === undefined || "unavailable" in locked) throw new Error("the fixture has no locked edit decision");
    const gate = studioGateBinding(base, DELIVER_UNIT, "package");
    expect(gate.ok).toBe(true);
    for (const artifactId of ["master-spec/picture", locked.artifactId]) {
      expect(fixture.artifacts.some((artifact) => artifact.artifactId === artifactId), artifactId).toBe(true);
      // The same content under the next revision: the digest, the type and the inputs are as they were.
      const written = fixture.artifacts.map((artifact) => artifact.artifactId === artifactId ? { ...artifact, revision: artifact.revision + 1 } : artifact);
      expect(studioGateBinding(stateFor(written), DELIVER_UNIT, "package"), artifactId).not.toEqual(gate);
    }
  }, 300_000);
});
