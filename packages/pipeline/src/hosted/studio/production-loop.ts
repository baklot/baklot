/**
 * A seamless loop of a take (L-PROD 3.3, technique `make-a-loop`): the take forward then back with a crossfade at the seam, measured
 * across the seam, and published as the shot's next take only when the seam does not jump. The technique makes and measures the loop;
 * publishing it is this request's (the technique's own note). The new take is checked and judged like any other: nothing here accepts it.
 */
import { randomBytes } from "node:crypto";
import { StateConflict } from "../production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "./artifact-store.ts";
import { studioArtifactPointerPath, type StudioArtifactSnapshot, type StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { graphStateOf } from "./evaluation.ts";
import { studioArtifactInputDigest } from "./graph.ts";
import type { StudioProductionRead } from "./production-read.ts";
import { takeNumberOf } from "./production-stage-support.ts";
import { makeStudioLoop, measureStudioLoopSeam } from "./techniques/make-a-loop.ts";

export type StudioLoopResult =
  | { readonly kind: "published"; readonly artifactId: string }
  | { readonly kind: "refused"; readonly line: string };

/** The guarantee an agent's request names when the shot has to loop. */
export const STUDIO_LOOP_GUARANTEE = "loop-seamless";

export const STUDIO_LOOP_SEAM_JUMPS = "The loop's seam jumps, so it was not made into a take.";

/**
 * Makes the loop of a shot's current take and publishes it as the next take. Refuses, writing nothing, when the seam jumps. The loop's
 * media is the technique's output, owned and granted by the render port that made it, and the write holds the take it was made from.
 */
export async function publishStudioLoop(rt: StudioRuntime, address: StudioAddress, read: StudioProductionRead, shotId: string, epoch: string | null): Promise<StudioLoopResult> {
  const item = read.shots.find((entry) => entry.shot.id === shotId);
  const candidate = item?.take;
  if (candidate === undefined || !candidate.ok || !candidate.current) return { kind: "refused", line: "The shot has no current take to loop." };
  const take: StudioArtifactSnapshot | undefined = read.view.state.artifacts.get(candidate.artifactId);
  const n = take === undefined ? null : takeNumberOf(take.artifactId);
  if (take === undefined || n === null) return { kind: "refused", line: "The shot has no current take to loop." };
  const takeRef = { artifactId: take.artifactId, revision: take.revision, digest: take.digest };
  const runId = `run_${randomBytes(16).toString("hex")}`;
  const made = await makeStudioLoop(rt, address, shotId, takeRef, runId, epoch);
  const seam = await measureStudioLoopSeam(rt, address, made, runId, epoch);
  if (seam.measurement.status === "failed") return { kind: "refused", line: STUDIO_LOOP_SEAM_JUMPS };
  const artifactId = `take/${shotId}/${n + 1}`;
  const bound = studioArtifactInputDigest(graphStateOf(read.view.state), artifactId);
  if (!bound.ok) return { kind: "refused", line: `The loop's inputs are unavailable: ${bound.reasons.join("; ")}` };
  const current = await readStudioArtifact(rt.db, { ...address, artifactId });
  if (current !== null) return { kind: "refused", line: `${artifactId} is already made.` };
  await writeStudioArtifact(rt.db, {
    ...address, artifactId, type: "take", baseRevision: null, content: null, digest: made.loop.digest, author: { kind: "system", component: "studio.production-loop" },
    origin: "transform", summary: `${shotId}, made into a seamless loop`, inputs: [takeRef], inputDigest: bound.digest,
  }, { ...(rt.clock === undefined ? {} : { clock: rt.clock }), expectedEpoch: epoch }, async (tx) => {
    const pointer = await tx.get<{ revision: number; digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, take.artifactId));
    if (pointer?.revision !== take.revision || pointer.digest !== take.digest) throw new StateConflict("The take moved while the loop was made.");
    return null;
  });
  return { kind: "published", artifactId };
}
