import type { ArtifactRef } from "../../../../core/src/studio/common.ts";
import { withArtifactScope } from "../../../../core/src/gcs-store.ts";
import { StateConflict, type StateTransaction } from "../production-state.ts";
import { canonicalStateJson } from "../state-values.ts";
import { readStudioArtifact, studioArtifactFence, writeStudioArtifact } from "./artifact-store.ts";
import { studioDigest, type StudioRuntime } from "./contract.ts";
import { loadStudioBindingState } from "./controller.ts";
import type { StudioAddress } from "./controller-core.ts";
import { studioArtifactCurrency, studioArtifactInputDigest } from "./graph.ts";

export interface StudioBoardEntry {
  readonly shotId: string;
  readonly textOnly: boolean;
  readonly study: ArtifactRef | null;
}

/** Derive the ordered board from the current plan and only current, permitted studies. */
export async function deriveStudioBoard(rt: StudioRuntime, address: StudioAddress): Promise<{ readonly revision: number; readonly digest: string; readonly entries: readonly StudioBoardEntry[] } | null> {
  if (rt.media === undefined) return null;
  const fence = await studioArtifactFence(rt.db, address);
  const state = await loadStudioBindingState(rt.db, address, rt.release ?? null);
  if (!state.plan.ok) return null;
  const inputs: ArtifactRef[] = [];
  const entries: StudioBoardEntry[] = [];
  for (const shot of state.plan.plan.shots) {
    const contract = state.artifacts.get(`shot-contract/${shot.id}`);
    if (contract === undefined) throw new StateConflict(`shot contract ${shot.id} is unavailable`);
    inputs.push({ artifactId: contract.artifactId, revision: contract.revision, digest: contract.digest });
    const textOnly = state.plan.plan.prohibitions.some((item) => item.kind === "generated_imagery" && (item.scope === "production" || item.shotId === shot.id));
    const artifactId = `board-study/${shot.id}`;
    const snapshot = state.artifacts.get(artifactId);
    const study = !textOnly && snapshot !== undefined && studioArtifactCurrency(state, artifactId).current
      ? { artifactId, revision: snapshot.revision, digest: snapshot.digest }
      : null;
    if (study !== null) inputs.push(study);
    entries.push({ shotId: shot.id, textOnly, study });
  }
  const digest = studioDigest(entries);
  const current = await readStudioArtifact(rt.db, { ...address, artifactId: "board" });
  if (current?.pointer.digest === digest) return { revision: current.pointer.revision, digest, entries };
  const binding = studioArtifactInputDigest(state, "board");
  if (!binding.ok) throw new StateConflict(`board inputs are unavailable: ${binding.reasons.join("; ")}`);
  const guard = async (tx: StateTransaction) => {
    if (await studioArtifactFence(tx, address) !== fence) throw new StateConflict("board inputs moved");
  };
  const bytes = new TextEncoder().encode(canonicalStateJson(entries));
  const stored = await withArtifactScope({ untilMs: Date.now() + rt.leaseMs }, () => rt.media!.store.put({ ...address, unitId: "storyboard", operation: "studio-records" }, bytes, "application/json", guard));
  if (stored.digest !== digest) throw new StateConflict("board content digest changed");
  const revision = await writeStudioArtifact(rt.db, {
    ...address, artifactId: "board", type: "board", baseRevision: current?.pointer.revision ?? null,
    content: null, digest, author: { kind: "system", component: "studio-records" }, origin: "transform",
    summary: "Storyboard index", inputs, inputDigest: binding.digest,
  }, { ...(rt.clock === undefined ? {} : { clock: rt.clock }), guard });
  return { revision: revision.revision, digest, entries };
}
