import { expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioArtifactIndexPath, studioArtifactPointerPath, studioArtifactRevisionPath, studioDigest, type StudioPerson, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { loadStudioBindingState, recompileStudioPlan } from "../../src/hosted/studio/controller.ts";
import { readStudioPlacement } from "../../src/hosted/studio/projects.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { readStudioLayerArtifact, writeStudioLayerArtifacts } from "../../src/hosted/studio/scope-store.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { readStudioStageView, type StudioStageViewOptions } from "../../src/hosted/studio/stage-view.ts";
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import { seedStarterFixture } from "./fixtures/starter-production.ts";

const accountId = "stage-layer-inputs";
const person: StudioPerson = { kind: "person", accountId };
const now = Date.UTC(2026, 10, 16, 12);
const options: StudioStageViewOptions = { hasPasskey: false, timeZone: "UTC", reads: { release: STUDIO_GATE_RELEASE, agentGrants: [] } };

test("a stale picture stage ignores a project revision's base but reports a moved production input", async () => {
  const db = new MemoryStateDatabase();
  const rt: StudioRuntime = { db, clock: () => now, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: createIsProvenFromRegistry(loadControlsRegistry()), agentReadiness: fixedAgentReadiness(), interpreter: null };
  const address = { accountId, productionId: await seedStarterFixture(rt, accountId, "A series", "layer-inputs") };
  const placement = await readStudioPlacement(db, address);
  if (placement?.seriesId == null) throw new Error("series placement missing");
  const layer = { kind: "project", projectId: placement.seriesId } as const;
  const project = await readStudioLayerArtifact(db, accountId, layer, "canon");
  if (project === null || project.content === null) throw new Error("project canon missing");
  const brief = await readStudioArtifact(db, { ...address, artifactId: "brief" });
  if (brief === null || brief.content === null || typeof brief.content !== "object" || Array.isArray(brief.content)) throw new Error("brief missing");
  await db.transaction(async (tx) => {
    tx.delete(studioArtifactPointerPath(accountId, address.productionId, "canon"));
    tx.delete(studioArtifactIndexPath(accountId, address.productionId, "canon"));
    tx.delete(studioArtifactRevisionPath(accountId, address.productionId, "canon", 1));
  });
  await writeStudioArtifact(db, {
    ...address, artifactId: "mix", type: "mix", baseRevision: null,
    content: { schemaVersion: 2, standard: "ebu-r128", rule: "normalize", program: { targetLufs: -23, toleranceLu: 0.2, maxLoudnessRangeLu: null, maxTruePeakDbfs: -1 }, stems: { voice: { gainDb: 0 }, score: { gainDb: 0 }, bed: { gainDb: 0 }, effect: { gainDb: 0 } } },
    author: person, origin: "human_edit", summary: "A stale mix", lineage: { from: "human_input" }, inputDigest: studioDigest("obsolete"),
  }, { clock: () => now });

  // Current picture stages do not bind a project artifact and a currency-bearing production artifact together.
  // Bind both in this fixture to exercise the shared moved-input renderer through the public stage view.
  const patterns = loadStudioStageRegistry().byId.constitution.artifacts.patterns as string[];
  patterns.push("mix");
  try {
    const withoutBase = await readStudioStageView(rt, address, person, "constitution", options);
    expect(withoutBase.status.word).toBe("Out of date");
    expect(withoutBase.status.line).toBe("");
    const base = { artifactId: "canon", revision: project.revision.revision, digest: project.revision.digest };
    await writeStudioLayerArtifacts(db, accountId, [{ layer, artifactId: "canon", type: "canon", baseRevision: project.revision.revision, content: project.content, author: person, origin: "human_edit", summary: "Edit project canon", lineage: { from: "sources", refs: [base] } }], { clock: () => now });
    const current = await readStudioLayerArtifact(db, accountId, layer, "canon");
    expect(current?.revision.inputs).toEqual([base]);
    const binding = await loadStudioBindingState(db, address, STUDIO_GATE_RELEASE);
    expect(binding.layers?.sources.get("canon")?.at(-1)?.layer).toEqual(layer);
    const withBase = await readStudioStageView(rt, address, person, "constitution", options);
    expect(withBase.status.word).toBe("Out of date");
    expect(withBase.status.line).toBe(withoutBase.status.line);

    const input = { artifactId: "brief", revision: brief.revision.revision, digest: brief.revision.digest };
    await writeStudioArtifact(db, { ...address, artifactId: "canon", type: "canon", baseRevision: null, content: { schemaVersion: 1, scope: "production", entries: [] }, author: person, origin: "human_edit", summary: "Production canon", inputs: [input], lineage: { from: "sources", refs: [input] } }, { clock: () => now });
    await writeStudioArtifact(db, { ...address, artifactId: "brief", type: "brief", baseRevision: brief.revision.revision, content: { ...brief.content, title: "Changed brief" }, author: person, origin: "human_edit", summary: "Update brief", lineage: { from: "human_input" } }, { clock: () => now });
    expect((await recompileStudioPlan(db, address, { clock: () => now })).failures).toEqual([]);
    const productionBinding = await loadStudioBindingState(db, address, STUDIO_GATE_RELEASE);
    expect(productionBinding.layers?.sources.get("canon")?.at(-1)?.layer.kind).toBe("production");
    const moved = await readStudioStageView(rt, address, person, "constitution", options);
    expect(moved.status.word).toBe("Out of date");
    expect(moved.status.line).toBe("Brief has a new version");
  } finally {
    patterns.pop();
  }
});
