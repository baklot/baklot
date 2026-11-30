import type { ArtifactRef } from "../../../../core/src/studio/common.ts";
import { withArtifactScope } from "../../../../core/src/gcs-store.ts";
import { StateConflict, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, canonicalStateJson, StateValueIntegrityError } from "../state-values.ts";
import { readStudioArtifact, studioArtifactFence, writeStudioArtifact } from "./artifact-store.ts";
import { readStudioBoardIndex, studioBoardIndexPath, studioBoardIndexSchema, type StudioRetiredStudy } from "./board-index-record.ts";
import { studioDigest, type StudioRuntime } from "./contract.ts";
import { loadStudioBindingState } from "./controller.ts";
import type { StudioAddress } from "./controller-core.ts";
import { studioArtifactCurrency, studioArtifactInputDigest } from "./graph.ts";
import { assertStudioWorkActive } from "./resume-hold.ts";

export interface StudioBoardEntry {
  readonly shotId: string;
  readonly textOnly: boolean;
  readonly study: ArtifactRef | null;
}

/** Derive the ordered board from the current plan and only current, permitted studies. */
export async function deriveStudioBoard(rt: StudioRuntime, address: StudioAddress, expectedEpoch: string | null): Promise<{ readonly revision: number; readonly digest: string; readonly entries: readonly StudioBoardEntry[] } | null> {
  if (rt.media === undefined) return null;
  const fence = await studioArtifactFence(rt.db, address);
  const state = await loadStudioBindingState(rt.db, address, rt.release ?? null);
  if (!state.plan.ok) return null;
  const current = await readStudioArtifact(rt.db, { ...address, artifactId: "board" });
  const previous = current === null ? null : await readStudioBoardIndex(rt.db, address, current.pointer.revision, current.pointer.digest);
  if (current?.revision.author.kind === "system" && current.revision.author.component === "studio-records" && previous === null) throw new StateValueIntegrityError("board index sidecar is missing");
  const retiredStudies: StudioRetiredStudy[] = [...(previous?.retiredStudies ?? [])];
  const inputs: ArtifactRef[] = [];
  const entries: StudioBoardEntry[] = [];
  for (const shot of state.plan.plan.shots) {
    const contract = state.artifacts.get(`shot-contract/${shot.id}`);
    if (contract === undefined) throw new StateConflict(`shot contract ${shot.id} is unavailable`);
    inputs.push({ artifactId: contract.artifactId, revision: contract.revision, digest: contract.digest });
    const textOnly = state.plan.plan.prohibitions.some((item) => item.kind === "generated_imagery" && (item.scope === "production" || item.shotId === shot.id));
    const artifactId = `board-study/${shot.id}`;
    const snapshot = state.artifacts.get(artifactId);
    const wasRetired = snapshot !== undefined && retiredStudies.some((item) => item.shotId === shot.id && item.study.revision === snapshot.revision && item.study.digest === snapshot.digest);
    if (textOnly && snapshot !== undefined && !wasRetired) {
      const plan = state.artifacts.get("production-plan");
      if (plan === undefined || plan.digest !== state.plan.digest) return null;
      const productionProhibition = state.plan.plan.prohibitions.some((item) => item.kind === "generated_imagery" && item.scope === "production");
      const prohibitionId = productionProhibition ? "constraints" : `shot-contract/${shot.id}`;
      const prohibition = await readStudioArtifact(rt.db, { ...address, artifactId: prohibitionId });
      if (prohibition === null) throw new StateConflict("the recorded imagery prohibition is unavailable");
      retiredStudies.push({
        shotId: shot.id, study: { artifactId, revision: snapshot.revision, digest: snapshot.digest },
        plan: { artifactId: plan.artifactId, revision: plan.revision, digest: plan.digest },
        prohibition: { artifactId: prohibitionId, revision: prohibition.revision.revision, digest: prohibition.revision.digest },
        actor: prohibition.revision.author, at: prohibition.revision.createdAt, origin: prohibition.revision.origin,
        ...(prohibition.revision.proposalId === undefined ? {} : { proposalId: prohibition.revision.proposalId }),
      });
    }
    const study = !textOnly && !wasRetired && snapshot !== undefined && studioArtifactCurrency(state, artifactId).current
      ? { artifactId, revision: snapshot.revision, digest: snapshot.digest } : null;
    if (study !== null) inputs.push(study);
    entries.push({ shotId: shot.id, textOnly, study });
  }
  const index = studioBoardIndexSchema.parse({ format: "studio-board-index-v1", entries, retiredStudies });
  assertStateMutationBudget([index]);
  const digest = studioDigest(index);
  if (current?.pointer.digest === digest) return { revision: current.pointer.revision, digest, entries };
  const binding = studioArtifactInputDigest(state, "board");
  if (!binding.ok) throw new StateConflict(`board inputs are unavailable: ${binding.reasons.join("; ")}`);
  const guard = async (tx: StateTransaction) => {
    if (await studioArtifactFence(tx, address) !== fence) throw new StateConflict("board inputs moved");
    await assertStudioWorkActive(tx, address, expectedEpoch);
  };
  const bytes = new TextEncoder().encode(canonicalStateJson(index));
  await assertStudioWorkActive(rt.db, address, expectedEpoch);
  const stored = await withArtifactScope({ untilMs: Date.now() + rt.leaseMs }, () => rt.media!.store.put({ ...address, unitId: "storyboard", operation: "studio-records" }, bytes, "application/json", guard, undefined, expectedEpoch));
  if (stored.digest !== digest) throw new StateConflict("board content digest changed");
  const revision = await writeStudioArtifact(rt.db, {
    ...address, artifactId: "board", type: "board", baseRevision: current?.pointer.revision ?? null,
    content: null, digest, author: { kind: "system", component: "studio-records" }, origin: "transform",
    summary: "Storyboard index", inputs, inputDigest: binding.digest, lineage: inputs.length > 0 ? { from: "sources", refs: inputs } : { from: "no_recording_content" },
  }, {
    ...(rt.clock === undefined ? {} : { clock: rt.clock }), expectedEpoch, guard: async (tx) => {
      await guard(tx);
      tx.create(studioBoardIndexPath(address, (current?.pointer.revision ?? 0) + 1), index);
    }
  });
  return { revision: revision.revision, digest, entries };
}
