/**
 * The two escalation choices that make no new picture and cost nothing (L-PROD 3.5, 4.4): hold the approved still for the
 * shot's length (`l-prod/still-hold`), or cut the licensed footage the shot list names to the shot (`l-prod/source-conform`).
 *
 * Each runs one tool command through the render port, measures the file that came back against the plan, and hands the take
 * to the application that records the person's choice, so the take and the record are written in one transaction. Nothing
 * here reaches a provider, and nothing here decides: a person chose it, with a passkey.
 *
 * The named footage is the production's own `source/<licensedSource>` file. A shot list that names footage the production
 * does not hold, or holds without a licence on record, closes the choice with its reason rather than claiming a transform.
 */
import { randomBytes } from "node:crypto";
import type { ProductionPlanShotV3, ProductionPlanV3 } from "../../../../core/src/production-plan-v3.ts";
import type { ArtifactRef } from "../../../../core/src/studio/common.ts";
import { hasArtifactProductionGrant, hostedArtifactPath } from "../artifact-grants.ts";
import type { OwnedArtifact } from "../artifact-registry-v2.ts";
import { hostedProductionPath, StateConflict, type Production, type StateTransaction } from "../production-state.ts";
import { approvedStartFrame } from "./admission.ts";
import type { StudioRenderJob, StudioRenderOutcome } from "./agent-ports.ts";
import { studioArtifactPointerPath, type StudioBindingState, type StudioRuntime } from "./contract.ts";
import { readStudioProductionView } from "./controller.ts";
import { sameStudioCommitFence, studioCommitFence, type StudioAddress } from "./controller-core.ts";
import { graphStateOf } from "./evaluation.ts";
import { studioArtifactInputDigest } from "./graph.ts";
import { studioSourceConformGraph, studioStillHoldGraph } from "./l-prod-graphs.ts";
import { ledgerRights } from "./production-rights.ts";
import { runStudioRenderJob } from "./render-receipt.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { studioRightsCover } from "./rights-ledger.ts";
import { loadStudioPack } from "./pack/load.ts";
import { StudioPackNotLinkedError } from "./pack/api.ts";
import { loadStudioToolRegistry, studioRenderCommandAvailable } from "./tools.ts";

function transformAvailable(kind: StudioTransformKind): boolean {
  try {
    const registry = loadStudioToolRegistry();
    const render = loadStudioPack().code.render;
    return studioRenderCommandAvailable(kind === "still_frame" ? "ffmpeg/still-hold" : "ffmpeg/source-conform", registry, render)
      && studioRenderCommandAvailable("ffprobe/streams", registry, render);
  } catch (error) {
    if (error instanceof StudioPackNotLinkedError) return false;
    throw error;
  }
}

export type StudioTransformKind = "still_frame" | "stock";

/** What only the media store knows, read once when a shot's choices are read. A file's digest names its bytes for good. */
export interface StudioTransformFacts {
  /** The licensed footage's measured length in seconds, or null when none is held or its length was never measured. */
  readonly sourceSeconds: number | null;
}

/** One take the application records beside the person's choice. The guard runs in that same transaction. */
export interface StudioTransformMade {
  readonly artifactId: string;
  readonly digest: string;
  readonly inputDigest: string;
  readonly inputs: readonly ArtifactRef[];
  readonly summary: string;
  readonly component: string;
  readonly guard: (tx: StateTransaction) => Promise<void>;
}

export interface StudioTransformRequest {
  readonly shotId: string;
  readonly kind: StudioTransformKind;
  readonly decisionId: string;
  /** The highest take number the shot's context holds. The transform makes the next one. */
  readonly afterAttempt: number;
  readonly expectedEpoch: string | null;
}

export type StudioEscalationTransform = (rt: StudioRuntime, address: StudioAddress, request: StudioTransformRequest) => Promise<StudioTransformMade>;

const STILL_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
type StillType = typeof STILL_TYPES[number];
const stillType = (value: string): value is StillType => (STILL_TYPES as readonly string[]).includes(value);
const STILL_NAME: Readonly<Record<StillType, string>> = { "image/png": "still.png", "image/jpeg": "still.jpg", "image/webp": "still.webp" };

export const STUDIO_TRANSFORM_WORDS = {
  stillNotPermitted: "The shot list does not allow this shot to be a held still.",
  stockNotNamed: "The shot list names no licensed footage for this shot.",
  noApprovedStill: "There is no approved still for this shot.",
  stillToolUnavailable: "The still-hold tool is unavailable.",
  stockToolUnavailable: "The licensed footage transform is unavailable.",
  pictureTooLarge: "This shot's picture cannot be made at the plan's size.",
  footageNotHeld: "The production does not hold the footage the shot list names.",
  footageNoLicence: "That footage has no licence on record.",
  footageTooShort: "The licensed footage is shorter than this shot.",
} as const;

function planOf(state: StudioBindingState): { readonly plan: ProductionPlanV3; readonly shot: (shotId: string) => ProductionPlanShotV3 | undefined } | null {
  if (!state.plan.ok) return null;
  const plan = state.plan.plan;
  return { plan, shot: (shotId) => plan.shots.find((item) => item.id === shotId) };
}

/** The picture a take of this shot has: the plan's raster and rate, held for the shot's frames and its handles. Null when a tool graph cannot say it. */
function pictureOf(plan: ProductionPlanV3, shot: ProductionPlanShotV3): { readonly width: number; readonly height: number; readonly fps: number; readonly frames: number } | null {
  const picture = { width: plan.resolution.width, height: plan.resolution.height, fps: plan.fps, frames: shot.targetFrames + 2 * shot.handleFrames };
  try {
    studioStillHoldGraph(picture);
    return picture;
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

/** The artifact the shot list's licensed footage is held as, or null when the name is not a local id. */
function sourceIdOf(shot: ProductionPlanShotV3): string | null {
  for (const item of shot.permittedSubstitutions) {
    if (item.kind === "stock") return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(item.licensedSource) ? `source/${item.licensedSource}` : null;
  }
  return null;
}

const permits = (shot: ProductionPlanShotV3, kind: StudioTransformKind): boolean => shot.permittedSubstitutions.some((item) => item.kind === kind);

export async function studioTransformFacts(rt: StudioRuntime, address: StudioAddress, state: StudioBindingState, shotId: string): Promise<StudioTransformFacts> {
  const planned = planOf(state);
  const shot = planned?.shot(shotId);
  const id = shot === undefined ? null : sourceIdOf(shot);
  const source = id === null ? undefined : state.artifacts.get(id);
  if (source === undefined || source.type !== "source" || source.content !== null || rt.media === undefined) return { sourceSeconds: null };
  const media = await rt.media.store.stat(address, source.digest);
  const seconds = media?.durationSeconds ?? null;
  return { sourceSeconds: media !== null && media.digest === source.digest && media.mediaType === "video/mp4" && seconds !== null && Number.isFinite(seconds) && seconds > 0 ? seconds : null };
}

/** For each transform, the reason it is closed to this shot, or null when it is open. Reads only the reader, the state and the facts. */
export async function studioTransformClosed(
  rt: StudioRuntime, reader: Pick<StateTransaction, "get">, address: StudioAddress, state: StudioBindingState, shotId: string, facts: StudioTransformFacts, nowMs: number,
): Promise<Readonly<Record<StudioTransformKind, string | null>>> {
  const planned = planOf(state);
  const shot = planned?.shot(shotId);
  if (planned === null || shot === undefined) return { still_frame: STUDIO_TRANSFORM_WORDS.stillNotPermitted, stock: STUDIO_TRANSFORM_WORDS.stockNotNamed };
  const haveStill = !("unavailable" in approvedStartFrame(state, shotId));
  const tools = rt.tools !== undefined && rt.media !== undefined;
  const picture = pictureOf(planned.plan, shot);
  const still_frame = !permits(shot, "still_frame") ? STUDIO_TRANSFORM_WORDS.stillNotPermitted
    : !haveStill ? STUDIO_TRANSFORM_WORDS.noApprovedStill
      : !tools || !transformAvailable("still_frame") ? STUDIO_TRANSFORM_WORDS.stillToolUnavailable
        : picture === null ? STUDIO_TRANSFORM_WORDS.pictureTooLarge : null;
  let stock: string | null;
  if (!permits(shot, "stock")) stock = STUDIO_TRANSFORM_WORDS.stockNotNamed;
  else if (!haveStill) stock = STUDIO_TRANSFORM_WORDS.noApprovedStill;
  else if (!tools || !transformAvailable("stock")) stock = STUDIO_TRANSFORM_WORDS.stockToolUnavailable;
  else {
    const id = sourceIdOf(shot);
    const source = id === null ? undefined : state.artifacts.get(id);
    if (source === undefined || source.type !== "source" || source.content !== null) stock = STUDIO_TRANSFORM_WORDS.footageNotHeld;
    else {
      const coverage = studioRightsCover(await ledgerRights(reader, address), {
        kind: "source_licence", subject: source.digest, at: new Date(nowMs).toISOString(), scope: "shot", scopeId: shotId,
        terms: { commercialUse: state.policy.nonCommercial === true ? "prohibited" : "allowed" },
      });
      stock = !coverage.covered ? STUDIO_TRANSFORM_WORDS.footageNoLicence
        : picture === null ? STUDIO_TRANSFORM_WORDS.pictureTooLarge
          : facts.sourceSeconds === null || Math.floor(facts.sourceSeconds * picture.fps + 0.000001) < picture.frames ? STUDIO_TRANSFORM_WORDS.footageTooShort : null;
    }
  }
  return { still_frame, stock };
}

/** The measured picture of a probed file, or null when the probe does not describe exactly one video stream. */
export function measuredPicture(probe: StudioRenderOutcome): { readonly frames: number; readonly fps: number; readonly width: number; readonly height: number } | null {
  const streams = probe.values.streams;
  if (!Array.isArray(streams)) return null;
  const videos = (streams as readonly unknown[]).filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object" && !Array.isArray(entry) && "codec_type" in entry && entry.codec_type === "video");
  if (videos.length !== 1) return null;
  const video = videos[0]!;
  const frames = typeof video.nb_frames === "string" && /^[1-9][0-9]*$/.test(video.nb_frames) ? Number(video.nb_frames) : video.nb_frames;
  const rate = typeof video.avg_frame_rate === "string" ? /^([1-9][0-9]*)\/1$/.exec(video.avg_frame_rate) : null;
  const { width, height } = video;
  if (typeof frames !== "number" || !Number.isSafeInteger(frames) || rate === null || typeof width !== "number" || typeof height !== "number") return null;
  return { frames, fps: Number(rate[1]), width, height };
}

export async function ownedMedia(tx: StateTransaction, address: StudioAddress, ref: ArtifactRef, types: readonly string[]): Promise<void> {
  const item = await tx.get<OwnedArtifact>(hostedArtifactPath(address.accountId, ref.digest));
  if (!item || item.digest !== ref.digest || !types.includes(item.mediaType) || !Number.isSafeInteger(item.bytes) || item.bytes < 1
    || !await hasArtifactProductionGrant(tx, address.accountId, ref.digest, address.productionId)) throw new StateConflict(`media is unavailable for ${ref.artifactId}`);
}

/**
 * Makes the take the person's choice asks for. It reads the shot fresh, so it makes the take of the still that is approved now,
 * and its guard holds that still, the footage, its licence and its media current in the transaction that records the take.
 */
export const makeStudioTransformTake: StudioEscalationTransform = async (rt, address, request) => {
  if (rt.tools === undefined || rt.media === undefined) throw new StateConflict("The transform tool is unavailable.");
  if (!transformAvailable(request.kind)) throw new StateConflict("The transform tool is unavailable.");
  const fence = await studioCommitFence(rt.db, address);
  const view = await readStudioProductionView(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE());
  if (!sameStudioCommitFence(fence, await studioCommitFence(rt.db, address))) throw new StateConflict("The shot changed while it was read.");
  const state = view.state;
  const planned = planOf(state);
  const shot = planned?.shot(request.shotId);
  if (planned === null || shot === undefined) throw new StateConflict("The shot is not in the current plan.");
  const picture = pictureOf(planned.plan, shot);
  if (picture === null) throw new StateConflict(STUDIO_TRANSFORM_WORDS.pictureTooLarge);
  const approved = approvedStartFrame(state, request.shotId);
  if ("unavailable" in approved) throw new StateConflict(STUDIO_TRANSFORM_WORDS.noApprovedStill);
  const stillSnapshot = state.artifacts.get(approved.artifactId);
  if (stillSnapshot === undefined || stillSnapshot.type !== "shot-still" || stillSnapshot.digest !== approved.digest || !approved.artifactId.startsWith(`shot-still/${request.shotId}/`)) {
    throw new StateConflict("The approved still is not current.");
  }
  const still: ArtifactRef = { artifactId: stillSnapshot.artifactId, revision: stillSnapshot.revision, digest: stillSnapshot.digest };
  const planSnapshot = state.artifacts.get("production-plan");
  if (planSnapshot === undefined) throw new StateConflict("The production has no plan revision.");
  const artifactId = `take/${request.shotId}/${request.afterAttempt + 1}`;
  if (state.artifacts.has(artifactId)) throw new StateConflict(`${artifactId} is already made.`);
  const context = studioArtifactInputDigest(graphStateOf(state), artifactId);
  if (!context.ok) throw new StateConflict(`The take's inputs are unavailable: ${context.reasons.join("; ")}`);

  let source: ArtifactRef | null = null;
  let input: StudioRenderJob["inputs"][number];
  let job: Pick<StudioRenderJob, "command" | "params">;
  let component: string;
  let summary: string;
  if (request.kind === "still_frame") {
    if (!permits(shot, "still_frame")) throw new StateConflict(STUDIO_TRANSFORM_WORDS.stillNotPermitted);
    const media = await rt.media.store.stat(address, still.digest);
    if (!media || media.digest !== still.digest || !stillType(media.mediaType)) throw new StateConflict("The approved still's media is unavailable.");
    input = { name: STILL_NAME[media.mediaType], digest: still.digest, bytes: media.bytes, mediaType: media.mediaType };
    job = { command: "ffmpeg/still-hold", params: { input: input.name, graph: studioStillHoldGraph(picture), output: "hold.mp4" } };
    component = "studio.escalation.still-hold";
    summary = "The approved still, held for the shot";
  } else {
    if (!permits(shot, "stock")) throw new StateConflict(STUDIO_TRANSFORM_WORDS.stockNotNamed);
    const id = sourceIdOf(shot);
    const snapshot = id === null ? undefined : state.artifacts.get(id);
    if (snapshot === undefined || snapshot.type !== "source" || snapshot.content !== null) throw new StateConflict(STUDIO_TRANSFORM_WORDS.footageNotHeld);
    source = { artifactId: snapshot.artifactId, revision: snapshot.revision, digest: snapshot.digest };
    const media = await rt.media.store.stat(address, source.digest);
    const seconds = media?.durationSeconds ?? null;
    if (!media || media.digest !== source.digest || media.mediaType !== "video/mp4" || seconds === null || !Number.isFinite(seconds) || Math.floor(seconds * picture.fps + 0.000001) < picture.frames) {
      throw new StateConflict(STUDIO_TRANSFORM_WORDS.footageTooShort);
    }
    input = { name: "source.mp4", digest: source.digest, bytes: media.bytes, mediaType: "video/mp4" };
    job = { command: "ffmpeg/source-conform", params: { input: input.name, graph: studioSourceConformGraph({ ...picture, start: 0 }), output: "conformed.mp4" } };
    component = "studio.escalation.source-conform";
    summary = "The licensed footage, cut to the shot";
  }
  const refs: readonly ArtifactRef[] = source === null ? [still] : [still, source];
  const mediaOf = (ref: ArtifactRef): readonly string[] => ref === source ? ["video/mp4"] : STILL_TYPES;
  const inputsOf: readonly ArtifactRef[] = [{ artifactId: planSnapshot.artifactId, revision: planSnapshot.revision, digest: planSnapshot.digest }, ...refs];
  const clock = rt.clock ?? Date.now;
  const commercial = state.policy.nonCommercial !== true;
  const recheck = async (tx: StateTransaction, output: ArtifactRef | null): Promise<void> => {
    const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
    if (production === null || production.status === "cancelled" || production.status === "completed" || !sameStudioCommitFence(await studioCommitFence(tx, address), fence)) {
      throw new StateConflict("The shot's inputs moved while the take was made.");
    }
    for (const ref of refs) {
      const pointer = await tx.get<{ revision: number; digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, ref.artifactId));
      if (pointer?.revision !== ref.revision || pointer.digest !== ref.digest) throw new StateConflict("The approved still or the footage moved while the take was made.");
      await ownedMedia(tx, address, ref, mediaOf(ref));
    }
    if (output !== null) await ownedMedia(tx, address, output, ["video/mp4"]);
    if (source !== null) {
      // A listing of rights is a snapshot: the licence is read again in the transaction that records the take.
      const coverage = studioRightsCover(await ledgerRights(tx, address), { kind: "source_licence", subject: source.digest, at: new Date(clock()).toISOString(), scope: "shot", scopeId: request.shotId, terms: { commercialUse: commercial ? "allowed" : "prohibited" } });
      if (!coverage.covered) throw new StateConflict(STUDIO_TRANSFORM_WORDS.footageNoLicence);
    }
  };

  const owner = { unitId: `escalation/${request.shotId}`, operation: request.decisionId };
  const command = (body: Pick<StudioRenderJob, "command" | "params">, inputs: StudioRenderJob["inputs"]): StudioRenderJob => ({ schemaVersion: 1, jobId: `tech_${randomBytes(16).toString("hex")}`, ...body, inputs, deadlineMs: 600000 });
  await rt.db.transaction((tx) => recheck(tx, null));
  const made = await runStudioRenderJob(rt, address, command(job, [input]), owner, request.expectedEpoch);
  const output = made.outputs[0];
  if (made.outputs.length !== 1 || output === undefined || output.mediaType !== "video/mp4") throw new StateConflict("The tool made no picture.");
  const measured = measuredPicture(await runStudioRenderJob(rt, address, command(
    { command: "ffprobe/streams", params: { input: "made.mp4" } }, [{ name: "made.mp4", digest: output.digest, bytes: output.bytes, mediaType: "video/mp4" }],
  ), owner, request.expectedEpoch));
  if (measured === null || measured.frames !== picture.frames || measured.fps !== picture.fps || measured.width !== picture.width || measured.height !== picture.height) {
    throw new StateConflict("The picture the tool made is not the shot's length and size.");
  }
  const outputRef: ArtifactRef = { artifactId, revision: 1, digest: output.digest };
  await rt.db.transaction((tx) => recheck(tx, outputRef));
  return {
    artifactId, digest: output.digest, inputDigest: context.digest, inputs: inputsOf, summary, component,
    guard: (tx) => recheck(tx, outputRef),
  };
};
