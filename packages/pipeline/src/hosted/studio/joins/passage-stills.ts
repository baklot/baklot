import { randomBytes } from "node:crypto";
import type { ArtifactRef } from "../../../../../core/src/studio/common.ts";
import { StateConflict, type StateTransaction } from "../../production-state.ts";
import type { StudioRenderJob, StudioRenderOutcome } from "../agent-ports.ts";
import { prepareStudioArtifactRevision, prepareStudioArtifactWrite, readStudioArtifact, writePreparedStudioArtifactRevisions } from "../artifact-store.ts";
import { shotUnit, studioArtifactPointerPath, type StudioBindingState, type StudioRuntime } from "../contract.ts";
import { readStudioProductionView } from "../controller.ts";
import { sameStudioCommitFence, studioCommitFence, type StudioAddress } from "../controller-core.ts";
import { graphStateOf, studioCandidate } from "../evaluation.ts";
import { nextAttemptNumber } from "../generation.ts";
import { studioApprovedShotStudy, studioArtifactInputDigest } from "../graph.ts";
import { ownedMedia } from "../production-transforms.ts";
import { runStudioRenderJob } from "../render-receipt.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";

/**
 * Where a stitched passage's segment gets its still (L-IJ 3.3): segment k after the first starts on the last frame of segment k-1's
 * accepted take. `null` for a shot that is not a later segment of a stitched passage (it makes its still as any shot does), and an
 * `unavailable` reason while the previous segment has no accepted take: the still waits, it is not made from anything else.
 */
export type StudioPassageStillSource =
  | { readonly kind: "previous_take"; readonly fromShotId: string; readonly take: { readonly artifactId: string; readonly digest: string } }
  | { readonly unavailable: string };

export function passageStillSource(state: StudioBindingState, shotId: string): StudioPassageStillSource | null {
  if (!state.plan.ok) return null;
  for (const passage of state.plan.plan.passages) {
    if (passage.construction !== "stitched") continue;
    const at = passage.segments.indexOf(shotId);
    if (at < 1) continue;
    const fromShotId = passage.segments[at - 1]!;
    const entry = state.qualified?.get("accepted")?.get(shotUnit(fromShotId).id);
    if (entry === undefined || "unavailable" in entry) return { unavailable: `${fromShotId} has no accepted take for ${shotId} to start on` };
    return { kind: "previous_take", fromShotId, take: { artifactId: entry.artifactId, digest: entry.digest } };
  }
  return null;
}

/** The line a stitched segment's still waits with until the segment before it has an accepted take (L-IJ 3.3). */
export const STUDIO_PASSAGE_STILL_WAITS = "Waits for the take before it: this shot starts on its last frame.";

/** The author of every passage still: the studio, not a person and not a model. */
export const STUDIO_PASSAGE_STILL_COMPONENT = "studio.passage-still";

export type StudioPassageStillMade =
  /** The still was cut from the previous accepted take and written as `artifactId`. */
  | { readonly kind: "made"; readonly artifactId: string; readonly revision: number; readonly digest: string; readonly take: ArtifactRef }
  /** The shot's current still was already cut from this take and is current: nothing was cut and nothing was written. */
  | { readonly kind: "current"; readonly artifactId: string; readonly take: ArtifactRef };

/** The decoded picture of a `review-count` probe: one video stream with its counted frames (`nb_read_frames`), never the container's `nb_frames`. */
function decodedPicture(probe: StudioRenderOutcome): { readonly frames: number; readonly width: number; readonly height: number } | null {
 const streams = probe.values.streams;
 if (!Array.isArray(streams)) return null;
 const videos = (streams as readonly unknown[]).filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object" && !Array.isArray(entry) && "codec_type" in entry && entry.codec_type === "video");
 if (videos.length !== 1) return null;
 const video = videos[0]!;
 const counted = video.nb_read_frames;
 const frames = typeof counted === "string" && /^[1-9][0-9]*$/.test(counted) ? Number(counted) : null;
 const { width, height } = video;
 return frames === null || !Number.isSafeInteger(frames) || typeof width !== "number" || typeof height !== "number" ? null : { frames, width, height };
}

/** The size of a probed picture: a still has no frame count, so it is not read the way a take is. */
function sizeOf(probe: StudioRenderOutcome): { readonly width: number; readonly height: number } | null {
  const streams = probe.values.streams;
  if (!Array.isArray(streams)) return null;
  const videos = (streams as readonly unknown[]).filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object" && !Array.isArray(entry) && "codec_type" in entry && entry.codec_type === "video");
  const video = videos.length === 1 ? videos[0]! : undefined;
  return video !== undefined && typeof video.width === "number" && typeof video.height === "number" ? { width: video.width, height: video.height } : null;
}

/**
 * Cuts the still of a later segment of a stitched passage from the last frame of the previous segment's accepted take, and writes it as
 * `shot-still/{shotId}/{n}` (origin `transform`, author `studio.passage-still`, `inputs` the take). The worker's declared `ffmpeg/passage-still`
 * command cuts the frame (`frames - 1`, from a probe of the take); nothing is sent to a vendor and nothing is spent. A person approves the
 * still in a still round like any other. It reads the state fresh and writes only while the take it was cut from is still the accepted one,
 * the production unchanged, and both files owned and granted to the production.
 */
export async function extractStudioPassageStill(rt: StudioRuntime, address: StudioAddress, shotId: string, expectedEpoch: string | null = null): Promise<StudioPassageStillMade> {
  if (rt.tools === undefined || rt.media === undefined) throw new StateConflict("The passage still tool is unavailable.");
  const fence = await studioCommitFence(rt.db, address);
  const view = await readStudioProductionView(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE());
  if (!sameStudioCommitFence(fence, await studioCommitFence(rt.db, address))) throw new StateConflict("The shot changed while it was read.");
  const state = view.state;
  const source = passageStillSource(state, shotId);
  if (source === null) throw new StateConflict(`${shotId} is not a later segment of a stitched passage.`);
  const approved = studioApprovedShotStudy(view, shotId);
  if (!approved.ok) throw new StateConflict(`The still of ${shotId} needs its approved board study (${approved.reason}).`);
  const study = approved.study;
  if ("unavailable" in source) throw new StateConflict(STUDIO_PASSAGE_STILL_WAITS);
  const snapshot = state.artifacts.get(source.take.artifactId);
  if (snapshot === undefined || snapshot.type !== "take" || snapshot.digest !== source.take.digest || !snapshot.artifactId.startsWith(`take/${source.fromShotId}/`)) {
    throw new StateConflict(`The accepted take of ${source.fromShotId} is not current.`);
  }
  const take: ArtifactRef = { artifactId: snapshot.artifactId, revision: snapshot.revision, digest: snapshot.digest };

  const inputsCurrent = async (tx: StateTransaction): Promise<void> => {
    if (!sameStudioCommitFence(await studioCommitFence(tx, address), fence)) throw new StateConflict("The take, study or board approval moved while the still was cut.");
    const takePointer = await tx.get<{ revision: number; digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, take.artifactId));
    if (takePointer?.revision !== take.revision || takePointer.digest !== take.digest) throw new StateConflict("The take moved while the still was cut.");
    const studyPointer = await tx.get<{ artifactId: string; type: string; revision: number; digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, study.artifactId));
    if (studyPointer === null || studyPointer.artifactId !== study.artifactId || studyPointer.type !== "board-study" || studyPointer.revision !== study.revision || studyPointer.digest !== study.digest) {
      throw new StateConflict("The approved board study moved while the still was cut.");
    }
    await ownedMedia(tx, address, take, ["video/mp4"]);
  };

  // A still already cut from this take, and current, is the one to keep: cutting again would only repeat the same frame.
  const candidate = studioCandidate(state, "shot-still", shotId);
  if (candidate.ok && candidate.current) {
    const stored = await readStudioArtifact(rt.db, { ...address, artifactId: candidate.artifactId });
    const cutFromThisTake = stored?.revision.author.kind === "system" && stored.revision.author.component === STUDIO_PASSAGE_STILL_COMPONENT
      && stored.revision.inputs?.some((input) => input.artifactId === take.artifactId && input.revision === take.revision && input.digest === take.digest) === true
      && stored.revision.inputs?.some((input) => input.artifactId === study.artifactId && input.revision === study.revision && input.digest === study.digest) === true;
    if (cutFromThisTake) {
      await rt.db.transaction(inputsCurrent);
      return { kind: "current", artifactId: candidate.artifactId, take };
    }
  }

  const media = await rt.media.store.stat(address, take.digest);
  if (!media || media.digest !== take.digest || media.mediaType !== "video/mp4" || !Number.isSafeInteger(media.bytes) || media.bytes < 1) throw new StateConflict(`The take of ${source.fromShotId} has no media.`);
  const artifactId = `shot-still/${shotId}/${nextAttemptNumber(state, view.run, "still", shotId)}`;
  const context = studioArtifactInputDigest(graphStateOf(state), artifactId);
  if (!context.ok) throw new StateConflict(`The still's inputs are unavailable: ${context.reasons.join("; ")}`);

  const owner = { unitId: shotUnit(shotId).id, operation: `passage-still:${take.digest}` };
  const job = (body: Pick<StudioRenderJob, "command" | "params">, input: StudioRenderJob["inputs"][number]): StudioRenderJob =>
    ({ schemaVersion: 1, jobId: `tech_${randomBytes(16).toString("hex")}`, ...body, inputs: [input], deadlineMs: 600000 });
  const takeInput = { name: "take.mp4", digest: take.digest, bytes: media.bytes, mediaType: "video/mp4" } as const;
  // The decoded frame count comes from the take, and every tool call is fenced on the take and study.
  await rt.db.transaction(inputsCurrent);
  const picture = decodedPicture(await runStudioRenderJob(rt, address, job({ command: "ffprobe/review-count", params: { input: takeInput.name } }, takeInput), owner, expectedEpoch, inputsCurrent));
  if (picture === null || picture.frames < 1) throw new StateConflict(`The take of ${source.fromShotId} has no measurable picture.`);

  await rt.db.transaction(inputsCurrent);
  const made = await runStudioRenderJob(rt, address, job({
   command: "ffmpeg/passage-still", params: { input: takeInput.name, frame: `select=eq(n\\,${picture.frames - 1})`, output: "passage-still.png" },
  }, takeInput), owner, expectedEpoch, inputsCurrent);
  const output = made.outputs[0];
  if (made.outputs.length !== 1 || output === undefined || output.mediaType !== "image/png" || output.bytes < 1) throw new StateConflict("The tool made no still.");
  await rt.db.transaction(inputsCurrent);
  const measured = sizeOf(await runStudioRenderJob(rt, address, job(
   { command: "ffprobe/streams", params: { input: "still.png" } }, { name: "still.png", digest: output.digest, bytes: output.bytes, mediaType: "image/png" },
  ), owner, expectedEpoch, inputsCurrent));
  if (measured === null || measured.width !== picture.width || measured.height !== picture.height) throw new StateConflict("The still the tool made is not the take's size.");

  const outputRef: ArtifactRef = { artifactId, revision: 1, digest: output.digest };
  const recheck = async (tx: StateTransaction): Promise<void> => {
   await inputsCurrent(tx);
   await ownedMedia(tx, address, outputRef, ["image/png"]);
  };
  await rt.db.transaction(recheck);
  const prepared = await prepareStudioArtifactWrite(rt.db, {
    ...address, artifactId, type: "shot-still", baseRevision: null, content: null, digest: output.digest, inputDigest: context.digest, inputs: [take, study], lineage: { from: "sources", refs: [take, study] },
    author: { kind: "system", component: STUDIO_PASSAGE_STILL_COMPONENT }, origin: "transform", summary: `The last frame of the accepted take of ${source.fromShotId}, cut for ${shotId}`,
  });
  const madeAt = new Date((rt.clock ?? Date.now)()).toISOString();
  const written = await rt.db.transaction(async (tx) => {
    await recheck(tx);
    const revision = await prepareStudioArtifactRevision(tx, prepared, madeAt, expectedEpoch);
    writePreparedStudioArtifactRevisions(tx, [revision]);
    return revision.record.revision;
  });
  return { kind: "made", artifactId, revision: written, digest: output.digest, take };
}
