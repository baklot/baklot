import { STUDIO_TECHNIQUE_RUN_FORMAT, studioTechniqueRunSchema } from "../../../../../core/src/studio/technique-run.ts";
import type { StudioAgentWorkRecord } from "../../../../../core/src/studio/agent-work.ts";
import type { StudioEditorialMediaFacts } from "../../../../../core/src/studio/editorial-render.ts";
import { studioArtifactFence } from "../artifact-store.ts";
import type { StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import { STUDIO_TECHNIQUE_IMPLEMENTATION_DIGESTS } from "../release-data.ts";
import { assertStudioWorkActive } from "../resume-hold.ts";
import { readStudioTechniqueRun, studioTechniqueRunPath } from "../technique-runner.ts";
import { loadStudioTechniqueRegistry } from "../techniques.ts";
import { timingProbeMeasurements } from "./timing-probes.ts";
import type { StudioTimingSheet } from "./timing.ts";


/** Record the actual probes and timing sheet once per work item, under its work fence. */
export async function recordTimingSheet(rt: StudioRuntime, address: StudioAddress, work: StudioAgentWorkRecord, timing: StudioTimingSheet, facts: ReadonlyMap<string, StudioEditorialMediaFacts>): Promise<void> {
  if (!timing.ok) return;
  const runId = `run_${work.workId.slice(5, 37)}`;
  const existing = await readStudioTechniqueRun(rt.db, address, runId);
  if (existing !== null) {
    if (existing.techniqueId !== "time-cut-to-narration") throw new Error("the timing run id belongs to another technique");
    return;
  }
  const registry = loadStudioTechniqueRegistry();
  const technique = registry.byId["time-cut-to-narration"];
  const digest = (STUDIO_TECHNIQUE_IMPLEMENTATION_DIGESTS() as Readonly<Record<string, string | undefined>>)["time-cut-to-narration"];
  if (!technique?.implementation || !digest) throw new Error("the narration timing technique is not registered");
  const path = studioTechniqueRunPath(address, runId);
  const fence = await studioArtifactFence(rt.db, address);
  const now = new Date((rt.clock ?? Date.now)()).toISOString();
  const measurements = await timingProbeMeasurements(rt, address, timing, facts);
  const run = studioTechniqueRunSchema.parse({
    schemaVersion: 1, runId, techniqueId: technique.id, registryDigest: registry.digest, implementationDigest: digest,
    requirements: [{ guarantee: "lines-land-on-shots", from: { kind: "stage" } }], tools: [], models: [],
    measurements, outputs: [], startedAt: now, finishedAt: now,
  });
  await rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, work.authorizedEpoch ?? null);
    if (await studioArtifactFence(tx, address) !== fence) throw new Error("the timing inputs changed");
    if (await tx.get(path) === null) tx.create(path, { format: STUDIO_TECHNIQUE_RUN_FORMAT, ...run });
  });
}
