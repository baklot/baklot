import { STUDIO_TECHNIQUE_RUN_FORMAT, studioTechniqueRunSchema } from "../../../../../core/src/studio/technique-run.ts";
import type { StudioEditorialRender } from "../../../../../core/src/studio/editorial-render.ts";
import { readStudioAgentCandidate } from "../agent-candidates.ts";
import { readAgentWork } from "../agent-records.ts";
import { studioArtifactFence } from "../artifact-store.ts";
import { studioDigest, type StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import { readEditorialRender } from "./renders.ts";
import { STUDIO_TECHNIQUE_IMPLEMENTATION_DIGESTS } from "../release-data.ts";
import { assertStudioWorkActive } from "../resume-hold.ts";
import { readStudioTechniqueRun, studioTechniqueRunPath } from "../technique-runner.ts";
import { loadStudioTechniqueRegistry } from "../techniques.ts";

/** Persist only commands the completed worker actually ran, once for the candidate's work. */
export async function recordFinishingTechnique(rt: StudioRuntime, address: StudioAddress, render: StudioEditorialRender): Promise<void> {
  if (render.state !== "finished" || render.outcome?.status !== "ok" || render.subject.candidateId === null) return;
  const ask = render.kind === "graded" ? "grade-with-a-filter" : render.kind === "mix" ? "fit-music-to-picture" : null;
  const prefix = render.kind === "graded" ? "technique-grade-" : "technique-music-";
  if (!ask) return;
  const registry = loadStudioTechniqueRegistry();
  const technique = registry.techniques.find((entry) => entry.implementation?.asks.includes(ask));
  if (!technique || technique.guarantees.length !== 1) throw new Error(`no finishing technique for ${ask}`);
  const kind = { id: technique.id, guarantee: technique.guarantees[0]!.id, prefix };
  if (!kind) return;
  const commands = render.outcome.measurements.filter((item) => item.id.startsWith(kind.prefix));
  // A cut with no score does not claim that a music-fitting technique ran.
  if (!commands.length && render.kind === "mix") return;
  if (!commands.length) throw new Error("the graded render did not record its filter commands");
  const candidate = await readStudioAgentCandidate(rt.db, address, render.subject.candidateId);
  if (!candidate || candidate.state !== "current") return;
  const work = await readAgentWork(rt.db, address, candidate.workId);
  if (!work) throw new Error("the finishing candidate has no work record");
  const runId = `run_${work.workId.slice(5, 37)}`;
  const previous = await readStudioTechniqueRun(rt.db, address, runId);
  if (previous) {
    if (previous.techniqueId !== kind.id) throw new Error("the technique run belongs to another technique");
    return;
  }
  const implementationDigest = (STUDIO_TECHNIQUE_IMPLEMENTATION_DIGESTS() as Readonly<Record<string, string | undefined>>)[kind.id];
  if (!technique?.implementation || !implementationDigest) throw new Error(`the ${kind.id} technique is not registered`);
  const version = render.outcome.tool.version;
  const when = render.updatedAt;
  const run = studioTechniqueRunSchema.parse({ schemaVersion: 1, runId, techniqueId: kind.id, registryDigest: registry.digest, implementationDigest,
    requirements: [{ guarantee: kind.guarantee, from: { kind: "stage" } }],
    tools: commands.map((item) => ({ id: "ffmpeg", version, argv: item.argv })), models: [],
    measurements: commands.map((item) => ({ guarantee: kind.guarantee, tool: "ffmpeg", command: item.command, argv: item.argv,
      values: { inputDigest: item.input, renderId: render.renderId, ...item.values }, status: "pending" })),
    outputs: [], startedAt: render.createdAt, finishedAt: when });
  const fence = await studioArtifactFence(rt.db, address);
  const path = studioTechniqueRunPath(address, runId);
  await rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, render.workEpoch);
    const [current, saved, existing] = await Promise.all([
      readStudioAgentCandidate(tx, address, candidate.candidateId), readEditorialRender(tx, address, render.renderId), tx.get(path),
    ]);
    if (studioDigest(current) !== studioDigest(candidate) || studioDigest(saved) !== studioDigest(render) || await studioArtifactFence(tx, address) !== fence) {
      throw new Error("the finishing render or candidate moved before its technique record was written");
    }
    if (existing === null) tx.create(path, { format: STUDIO_TECHNIQUE_RUN_FORMAT, ...run });
  });
}
