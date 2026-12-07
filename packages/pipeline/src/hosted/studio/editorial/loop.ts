import type { ProductionPlanShotV3 } from "../../../../../core/src/production-plan-v3.ts";
import { hasArtifactProductionGrant, hostedArtifactPath } from "../../artifact-grants.ts";
import type { OwnedArtifact } from "../../artifact-registry-v2.ts";
import { approvedStartFrame } from "../admission.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { readStudioProductionView } from "../controller.ts";
import { studioCandidate } from "../evaluation.ts";
import { randomBytes } from "node:crypto";
import { artifactRefSchema, recordIdSchema, type ArtifactRef } from "../../../../../core/src/studio/common.ts";
import type { StudioTechniqueRun } from "../../../../../core/src/studio/technique-run.ts";
import { hostedProductionPath, StateConflict, type Production, type StateTransaction } from "../../production-state.ts";
import type { StudioRenderJob, StudioRenderOutcome } from "../agent-ports.ts";
import { studioArtifactPointerPath, type StudioRuntime } from "../contract.ts";
import { sameStudioCommitFence, studioCommitFence, type StudioAddress, type StudioCommitFence } from "../controller-core.ts";
import { STUDIO_LOOP_CROSSFADE_FRAMES, STUDIO_LOOP_MAX_FRAMES, STUDIO_LOOP_MIN_FRAMES, studioLoopPalindromeGraph, studioLoopSeamGraph } from "../l-prod-graphs.ts";
import { runStudioRenderJob } from "../render-receipt.ts";
import type { StudioTechniqueResult } from "../techniques.ts";


const CROSSFADE_FRAMES = STUDIO_LOOP_CROSSFADE_FRAMES;

/** Inspect the existing source only. Text and marks still need a picture check, and seam quality needs its own measurement. */
export async function inspectLoopSource(rt: StudioRuntime, address: StudioAddress, shotId: string, take: ArtifactRef, runId: string, expectedEpoch: string | null) {
  const inspected = await probeApprovedTake(rt, address, shotId, take, runId, expectedEpoch);
  const streams = inspected.probe.values.streams;
  if (!Array.isArray(streams)) throw new StateConflict("the loop source has no measured streams");
  const video = (streams as readonly unknown[]).filter((entry): entry is Record<string, unknown> =>
    !!entry && typeof entry === "object" && !Array.isArray(entry) && "codec_type" in entry && entry.codec_type === "video");
  if (video.length !== 1) throw new StateConflict("the loop source needs one measured video stream");
  const raw = video[0]!.nb_frames;
  const frames = typeof raw === "string" && /^[1-9][0-9]*$/.test(raw) ? Number(raw) : raw;
  if (typeof frames !== "number" || !Number.isSafeInteger(frames) || frames < CROSSFADE_FRAMES) {
    throw new StateConflict("the loop source has too few measured frames for the crossfade");
  }
  return { ...inspected, sourceFrames: frames, crossfadeFrames: CROSSFADE_FRAMES };
}

function videoProperties(probe: StudioRenderOutcome): { frames: number; fps: number; width: number; height: number } {
  const streams = probe.values.streams;
  if (!Array.isArray(streams)) throw new StateConflict("the loop source has no measured streams");
  const videos = (streams as readonly unknown[]).filter((entry): entry is Record<string, unknown> =>
    !!entry && typeof entry === "object" && !Array.isArray(entry) && "codec_type" in entry && entry.codec_type === "video");
  if (videos.length !== 1) throw new StateConflict("the loop source needs one measured video stream");
  const video = videos[0]!;
  const frames = typeof video.nb_frames === "string" && /^[1-9][0-9]*$/.test(video.nb_frames) ? Number(video.nb_frames) : video.nb_frames;
  const rate = typeof video.avg_frame_rate === "string" ? /^([1-9][0-9]*)\/1$/.exec(video.avg_frame_rate) : null;
  const fps = rate ? Number(rate[1]) : NaN;
  const { width, height } = video;
  if (typeof frames !== "number" || !Number.isSafeInteger(frames) || frames < 1 ||
    !Number.isSafeInteger(fps) || fps < 1 || fps > 120 ||
    typeof width !== "number" || !Number.isSafeInteger(width) || width < 2 || width > 8192 || width % 2 !== 0 ||
    typeof height !== "number" || !Number.isSafeInteger(height) || height < 2 || height > 8192 || height % 2 !== 0) {
    throw new StateConflict("the loop source has invalid measured frames, frame rate or dimensions");
  }
  return { frames, fps, width, height };
}

function toolRecord(outcome: StudioRenderOutcome): StudioTechniqueResult["tools"][number] {
  return { ...outcome.tool, argv: [...outcome.argv] };
}

export interface StudioMadeLoop {
  readonly source: StudioApprovedTake;
  readonly sourceFrames: number;
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly loop: { readonly digest: string; readonly bytes: number; readonly frames: number };
  readonly tools: StudioTechniqueResult["tools"];
}

/** Produce the bounded palindrome, then measure its actual frame count before returning it. */
export async function makeStudioLoop(rt: StudioRuntime, address: StudioAddress, shotId: string, take: ArtifactRef, runId: string, expectedEpoch: string | null): Promise<StudioMadeLoop> {
  const inspected = await inspectLoopSource(rt, address, shotId, take, runId, expectedEpoch);
  const { frames, fps, width, height } = videoProperties(inspected.probe);
  if (frames < STUDIO_LOOP_MIN_FRAMES || frames > STUDIO_LOOP_MAX_FRAMES || frames * width * height > 2 ** 30) {
    throw new StateConflict("the loop source exceeds the measured frame or memory bounds");
  }
  const owner = { unitId: `technique/make-a-loop/${shotId}`, operation: runId };
  const input = { name: "take.mp4", digest: take.digest, bytes: inspected.source.takeBytes, mediaType: "video/mp4" as const };
  const job: StudioRenderJob = {
    schemaVersion: 1, jobId: `tech_${randomBytes(16).toString("hex")}`, command: "ffmpeg/loop-palindrome",
    params: { input: input.name, graph: studioLoopPalindromeGraph({ frames, fps }), output: "loop.mp4" },
    inputs: [input], deadlineMs: 600000,
  };
  await rt.db.transaction(inspected.source.recheck);
  const rendered = await runStudioRenderJob(rt, address, job, owner, expectedEpoch);
  const output = rendered.outputs[0]!;
  const check: StudioRenderJob = {
    schemaVersion: 1, jobId: `tech_${randomBytes(16).toString("hex")}`, command: "ffprobe/streams",
    params: { input: "loop.mp4" },
    inputs: [{ name: "loop.mp4", digest: output.digest, bytes: output.bytes, mediaType: "video/mp4" }], deadlineMs: 600000,
  };
  await rt.db.transaction(inspected.source.recheck);
  const measured = await runStudioRenderJob(rt, address, check, owner, expectedEpoch);
  const actual = videoProperties(measured);
  const expectedFrames = 2 * frames - CROSSFADE_FRAMES;
  if (actual.frames !== expectedFrames || actual.fps !== fps || actual.width !== width || actual.height !== height) {
    throw new StateConflict("the rendered loop does not match its measured frame count, frame rate or dimensions");
  }
  await rt.db.transaction(inspected.source.recheck);
  return {
    source: inspected.source, sourceFrames: frames, fps, width, height,
    loop: { digest: output.digest, bytes: output.bytes, frames: actual.frames },
    tools: [toolRecord(inspected.probe), toolRecord(rendered), toolRecord(measured)],
  };
}

const DECIMAL = "[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?";
const FRAME_LINE = new RegExp(`^frame:\\s*([0-9]+)\\s+pts:\\s*([+-]?[0-9]+)\\s+pts_time:\\s*(${DECIMAL})$`);
const SEAM_LINE = new RegExp(`^lavfi\\.signalstats\\.YMAX=(${DECIMAL})$`);

/** Accept only the complete sequence of ffmpeg metadata records. */
export function parseStudioSeamSeries(stdout: string, pairs: number): readonly number[] {
  if (!Number.isSafeInteger(pairs) || pairs < 1 || pairs > 2 * STUDIO_LOOP_MAX_FRAMES - CROSSFADE_FRAMES) {
    throw new StateConflict("invalid loop seam pair count");
  }
  const lines = stdout.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (lines.length !== 2 * pairs) throw new StateConflict("invalid loop seam output");
  const series: number[] = [];
  for (let i = 0; i < pairs; i++) {
    const frame = FRAME_LINE.exec(lines[2 * i]!);
    const value = SEAM_LINE.exec(lines[2 * i + 1]!);
    if (!frame || Number(frame[1]) !== i || !Number.isSafeInteger(Number(frame[2])) || !Number.isFinite(Number(frame[3])) ||
      !value || !Number.isFinite(Number(value[1])) || Number(value[1]) < 0 || Number(value[1]) > 255) {
      throw new StateConflict("invalid loop seam output");
    }
    series.push(Number(value[1]));
  }
  return series;
}

export function studioLoopSeamResult(series: readonly number[], sourceFrames: number): { seamMax: number; takeP99: number; threshold: number; passed: boolean } {
  if (!Number.isSafeInteger(sourceFrames) || sourceFrames < STUDIO_LOOP_MIN_FRAMES || sourceFrames > STUDIO_LOOP_MAX_FRAMES ||
    series.length !== 2 * sourceFrames - CROSSFADE_FRAMES) throw new StateConflict("invalid loop seam series");
  for (const value of series) {
    if (!Number.isFinite(value) || value < 0 || value > 255) throw new StateConflict("invalid loop seam series");
  }
  const motion = series.slice(0, sourceFrames - 13).sort((left, right) => left - right);
  const takeP99 = motion[Math.ceil(motion.length * 0.99) - 1]!;
  const seamMax = Math.max(...series.slice(sourceFrames - 13, sourceFrames), series[series.length - 1]!);
  const threshold = Math.max(1.5 * takeP99, 2);
  return { seamMax, takeP99, threshold, passed: seamMax <= threshold };
}

export async function measureStudioLoopSeam(rt: StudioRuntime, address: StudioAddress, made: StudioMadeLoop, runId: string, expectedEpoch: string | null): Promise<{
  measurement: StudioTechniqueRun["measurements"][number]; tools: StudioTechniqueResult["tools"];
}> {
  if (!rt.tools) throw new StateConflict("the render worker is unavailable");
  if (!recordIdSchema.safeParse(runId).success) throw new StateConflict("invalid technique run id");
  const quarterWidth = Math.floor(made.width / 4), quarterHeight = Math.floor(made.height / 4);
  if (quarterWidth < 10 || quarterHeight < 10 || quarterWidth > 2048 || quarterHeight > 2048 ||
    made.loop.frames !== 2 * made.sourceFrames - CROSSFADE_FRAMES) throw new StateConflict("invalid loop seam dimensions or frame count");
  const job: StudioRenderJob = {
    schemaVersion: 1, jobId: `tech_${randomBytes(16).toString("hex")}`, command: "ffmpeg/loop-seam",
    params: { input: "loop.mp4", graph: studioLoopSeamGraph({ quarterWidth, quarterHeight }) },
    inputs: [{ name: "loop.mp4", digest: made.loop.digest, bytes: made.loop.bytes, mediaType: "video/mp4" }], deadlineMs: 600000,
  };
  await rt.db.transaction(made.source.recheck);
  const outcome = await runStudioRenderJob(rt, address, job, { unitId: `technique/make-a-loop/${made.source.shot.id}`, operation: runId }, expectedEpoch);
  if (typeof outcome.values.stdout !== "string") throw new StateConflict("invalid loop seam output");
  const series = parseStudioSeamSeries(outcome.values.stdout, made.loop.frames);
  const result = studioLoopSeamResult(series, made.sourceFrames);
  await rt.db.transaction(made.source.recheck);
  return {
    measurement: {
      guarantee: "loop-seamless", tool: "ffmpeg", command: "loop-seam", argv: [...outcome.argv],
      values: {
        sourceFrames: made.sourceFrames, loopFrames: made.loop.frames, sourceDigest: made.source.take.digest, loopDigest: made.loop.digest,
        seamMax: result.seamMax, takeP99: result.takeP99, threshold: result.threshold,
      },
      status: result.passed ? "passed" : "failed",
    },
    tools: [...made.tools, toolRecord(outcome)],
  };
}


/** A source binding only. Frame match is a separate instrument, not a result of this preflight. */
export interface StudioApprovedTake {
  readonly shot: ProductionPlanShotV3;
  readonly still: ArtifactRef;
  readonly take: ArtifactRef;
  readonly takeBytes: number;
  readonly recheck: (tx: StateTransaction) => Promise<void>;
}

/** The release the runtime carries. The take preflight reads the stage policy from it, so a technique never defaults it. */
export function runtimeRelease(rt: StudioRuntime): NonNullable<StudioRuntime["release"]> {
  if (!rt.release) throw new StateConflict("the gate release is unavailable");
  return rt.release;
}

async function mediaIn(tx: StateTransaction, address: StudioAddress, ref: ArtifactRef, types: readonly string[]): Promise<OwnedArtifact> {
  const item = await tx.get<OwnedArtifact>(hostedArtifactPath(address.accountId, ref.digest));
  if (!item || item.digest !== ref.digest || !types.includes(item.mediaType) || !Number.isSafeInteger(item.bytes) || item.bytes < 1 || item.bytes > 536870912 ||
    !Number.isSafeInteger(item.verifiedAtMs) || item.verifiedAtMs < 1 || !await hasArtifactProductionGrant(tx, address.accountId, ref.digest, address.productionId)) {
    throw new StateConflict(`media is unavailable for ${ref.artifactId}`);
  }
  return item;
}

async function assertCurrent(tx: StateTransaction, address: StudioAddress, fence: StudioCommitFence, productionRevision: number, refs: readonly ArtifactRef[]): Promise<void> {
  const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (!production || production.revision !== productionRevision || production.status === "cancelled" || production.status === "completed") {
    throw new StateConflict("the production changed during the inspection");
  }
  if (!sameStudioCommitFence(fence, await studioCommitFence(tx, address))) throw new StateConflict("the approved take binding changed");
  for (const ref of refs) {
    const pointer = await tx.get<{ revision: number; digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, ref.artifactId));
    if (!pointer || pointer.revision !== ref.revision || pointer.digest !== ref.digest) throw new StateConflict("the approved take binding changed");
  }
}

/** Resolve approval and the current take from the engine, not from a caller-supplied approval flag. */
export async function prepareApprovedTake(rt: StudioRuntime, address: StudioAddress, shotId: string, take: ArtifactRef): Promise<StudioApprovedTake> {
  if (!artifactRefSchema.safeParse(take).success) throw new StateConflict("invalid take reference");
  const fence = await studioCommitFence(rt.db, address);
  const view = await readStudioProductionView(rt.db, address, runtimeRelease(rt));
  if (view.production.status === "cancelled" || view.production.status === "completed" || !view.state.plan.ok) throw new StateConflict("the production is unavailable");
  const shot = view.state.plan.plan.shots.find((entry) => entry.id === shotId);
  if (!shot || shot.performance.source.kind !== "generated" || shot.requirements.startFrame !== "required") throw new StateConflict("the shot does not require an approved generated start frame");
  const policy = view.state.policy.gates.find((gate) => gate.station === "produce" && gate.unitKind === "shot" && gate.gate === "still");
  if (!policy || !policy.authorities.includes("human") || policy.humanStage !== "still" || (policy.minimumHumanApprovals ?? 0) < 1) {
    throw new StateConflict("the shot has no person-approved still policy");
  }
  const approved = approvedStartFrame(view.state, shotId);
  if ("unavailable" in approved) throw new StateConflict(`the approved still is unavailable: ${approved.unavailable}`);
  const stillSnapshot = view.state.artifacts.get(approved.artifactId);
  if (!stillSnapshot || stillSnapshot.type !== "shot-still" || stillSnapshot.digest !== approved.digest || !approved.artifactId.startsWith(`shot-still/${shotId}/`)) {
    throw new StateConflict("the approved still is not current");
  }
  const still: ArtifactRef = { artifactId: approved.artifactId, revision: stillSnapshot.revision, digest: approved.digest };
  const candidate = studioCandidate(view.state, "take", shotId);
  const snapshot = view.state.artifacts.get(take.artifactId);
  if (!candidate.ok || !candidate.current || candidate.artifactId !== take.artifactId || candidate.digest !== take.digest ||
    !snapshot || snapshot.type !== "take" || snapshot.revision !== take.revision || snapshot.digest !== take.digest) {
    throw new StateConflict("the take is not the current candidate for the approved still");
  }
  for (const ref of [still, take]) {
    const stored = await readStudioArtifact(rt.db, { ...address, artifactId: ref.artifactId });
    if (!stored || stored.content !== null || stored.pointer.revision !== ref.revision || stored.pointer.digest !== ref.digest || stored.revision.digest !== ref.digest) {
      throw new StateConflict("the approved take binding changed");
    }
  }
  const revision = view.production.revision;
  const recheck = async (tx: StateTransaction) => {
    await assertCurrent(tx, address, fence, revision, [still, take]);
    await mediaIn(tx, address, still, ["image/png", "image/jpeg", "image/webp"]);
    await mediaIn(tx, address, take, ["video/mp4"]);
  };
  const media = await rt.db.transaction(async (tx) => {
    await assertCurrent(tx, address, fence, revision, [still, take]);
    const stillMedia = await mediaIn(tx, address, still, ["image/png", "image/jpeg", "image/webp"]);
    const takeMedia = await mediaIn(tx, address, take, ["video/mp4"]);
    return { stillMedia, takeMedia };
  });
  if (!rt.media) throw new StateConflict("the media store is unavailable");
  const [stillFile, takeFile] = await Promise.all([rt.media.store.stat(address, still.digest), rt.media.store.stat(address, take.digest)]);
  if (!stillFile || stillFile.digest !== still.digest || stillFile.bytes !== media.stillMedia.bytes || stillFile.mediaType !== media.stillMedia.mediaType ||
    !takeFile || takeFile.digest !== take.digest || takeFile.bytes !== media.takeMedia.bytes || takeFile.mediaType !== media.takeMedia.mediaType) {
    throw new StateConflict("the approved take media is unavailable");
  }
  await rt.db.transaction(recheck);
  return { shot, still, take, takeBytes: media.takeMedia.bytes, recheck };
}

/** Run the already-declared streams probe. Its output says nothing about whether frame zero matches. */
export async function probeApprovedTake(rt: StudioRuntime, address: StudioAddress, shotId: string, take: ArtifactRef, runId: string, expectedEpoch: string | null): Promise<{ readonly source: StudioApprovedTake; readonly probe: StudioRenderOutcome }> {
  if (!rt.tools) throw new StateConflict("the render worker is unavailable");
  if (!recordIdSchema.safeParse(runId).success) throw new StateConflict("invalid technique run id");
  const source = await prepareApprovedTake(rt, address, shotId, take);
  const job: StudioRenderJob = {
    schemaVersion: 1, jobId: `tech_${randomBytes(16).toString("hex")}`, command: "ffprobe/streams",
    params: { input: "take.mp4" }, inputs: [{ name: "take.mp4", digest: take.digest, bytes: source.takeBytes, mediaType: "video/mp4" }], deadlineMs: 600000,
  };
  const probe = await runStudioRenderJob(rt, address, job, { unitId: `technique/still-before-video/${shotId}`, operation: runId }, expectedEpoch);
  await rt.db.transaction(source.recheck);
  return { source, probe };
}

