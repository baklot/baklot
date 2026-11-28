/**
 * Lip sync (L-PROD 3.4, technique `speak-a-line`): a generated shot whose person speaks a line the studio recorded. After the shot's take
 * passed its checks and the line's voice take is current, one `lip-sync` media job gives the take to the voice, and its result is the
 * shot's next take. The shot's record names the voice file the performance is conditioned on; a voice take of another file is not it,
 * so the shot is held and says so. A take that already carries the line's voice is done, and a step that ended held or failed is not
 * made again here: a person's Try again or Send back does that.
 */
import type { StatusReasonCode } from "../../../../core/src/studio/common.ts";
import { StateConflict } from "../production-state.ts";
import { StudioAdmissionHeld } from "./admission.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { AUDIO_UNIT, type StudioArtifactSnapshot, type StudioInputRef, type StudioRuntime } from "./contract.ts";
import { StudioControllerRefused, type StudioAddress } from "./controller-core.ts";
import { unitViewOf } from "./controller.ts";
import { graphStateOf } from "./evaluation.ts";
import { studioArtifactInputDigest } from "./graph.ts";
import { enqueueStudioMediaJob, type StudioMediaJobInput } from "./media-jobs.ts";
import { studioAudioUnitsOf, readStudioMediaStep } from "./production-audio-read.ts";
import { studioLipSyncInputDigest } from "./production-lipsync-binding.ts";
import type { StudioProductionRead, StudioProductionShotRead } from "./production-read.ts";
import { takeNumberOf } from "./production-stage-support.ts";

/** What a shot needs of lip sync now: the take and the voice take to join, or why it cannot be done. */
export type StudioLipSyncNeed =
  | { readonly kind: "due"; readonly take: StudioArtifactSnapshot; readonly voice: StudioArtifactSnapshot; readonly lineId: string }
  | { readonly kind: "held"; readonly reason: StatusReasonCode; readonly detail: string };

/** The shots whose take is waiting for lip sync, with the take and voice to join, or with why not. A shot with no line, or already synced, is not listed. */
export async function readStudioLipSyncNeeds(rt: StudioRuntime, address: StudioAddress, read: StudioProductionRead): Promise<ReadonlyMap<string, StudioLipSyncNeed>> {
  const needs = new Map<string, StudioLipSyncNeed>();
  const state = read.view.state;
  const voice = studioAudioUnitsOf(state, "voice");
  if (voice.kind !== "ready") return needs;
  for (const item of read.shots) {
    const need = await needOf(rt, address, read, item, voice.units);
    if (need !== null) needs.set(item.shot.id, need);
  }
  return needs;
}

async function needOf(rt: StudioRuntime, address: StudioAddress, read: StudioProductionRead, item: StudioProductionShotRead, voices: readonly { readonly key: string; readonly take: StudioArtifactSnapshot | null; readonly current: boolean; readonly shotId: string | null }[]): Promise<StudioLipSyncNeed | null> {
  const { shot } = item;
  const audio = shot.performance.audio;
  if (shot.performance.characters.kind !== "present" || audio.mode !== "audio_conditioned_performance") return null;
  const lineIds = [...(shot.narrationCueId === null ? [] : [shot.narrationCueId]), ...("dialogue" in audio ? audio.dialogue.map((line) => line.id) : [])];
  const unit = voices.find((candidate) => lineIds.some((id) => candidate.key === `line/${id}`));
  if (unit === undefined || !item.take.ok || !item.take.current || item.gates.technical !== "passed") return null;
  const take = read.view.state.artifacts.get(item.take.artifactId);
  if (take === undefined) return null;
  const made = await readStudioArtifact(rt.db, { ...address, artifactId: take.artifactId });
  if (made?.revision.inputs?.some((input) => input.artifactId.startsWith("voice-take/")) === true) return null;
  const evaluation = read.view.evaluation;
  const checked = evaluation !== null && unitViewOf(evaluation.graph, AUDIO_UNIT.id)?.gates.find((gate) => gate.id === "technical")?.status === "passed";
  return studioLipSyncReadiness({ take, unit, inputAudioDigest: audio.inputAudioDigest, audioChecksPassed: checked });
}

export const STUDIO_LIPSYNC_WAITS_FOR_CHECKS = "The audio checks have not passed on the voice yet, so it is not joined to the take. Nothing is spent until they have.";

/**
 * What a shot that speaks a recorded line needs now. The voice is joined to the take only once the line has a current voice take, the shot
 * list names that very file, and the audio checks (which hear the take back and compare its words with the line) have passed on it: a
 * paid make does not run on a voice nobody has checked.
 */
export function studioLipSyncReadiness(input: {
  readonly take: StudioArtifactSnapshot;
  readonly unit: { readonly key: string; readonly take: StudioArtifactSnapshot | null; readonly current: boolean };
  readonly inputAudioDigest: string | null;
  readonly audioChecksPassed: boolean;
}): StudioLipSyncNeed {
  const { unit } = input;
  if (unit.take === null || !unit.current) return { kind: "held", reason: "not_started", detail: "The line this shot speaks has no current voice take yet." };
  if (input.inputAudioDigest !== unit.take.digest) return { kind: "held", reason: "decision_required", detail: "The shot list names a different voice file than the line's current voice take." };
  if (!input.audioChecksPassed) return { kind: "held", reason: "not_started", detail: STUDIO_LIPSYNC_WAITS_FOR_CHECKS };
  return { kind: "due", take: input.take, voice: unit.take, lineId: unit.key.slice("line/".length) };
}

export interface StudioLipSyncContext {
  readonly rt: StudioRuntime;
  readonly address: StudioAddress;
  readonly read: StudioProductionRead;
  readonly epoch: string | null;
  readonly hold: (unit: string, reason: StatusReasonCode, detail: string) => void;
}

async function inputRefOf(rt: StudioRuntime, address: StudioAddress, snapshot: StudioArtifactSnapshot, prefix: "video/" | "audio/"): Promise<StudioInputRef | null> {
  const media = await rt.media?.store.stat(address, snapshot.digest);
  if (media === null || media === undefined || media.digest !== snapshot.digest || !media.mediaType.startsWith(prefix)) return null;
  return { artifactId: snapshot.artifactId, revision: snapshot.revision, digest: snapshot.digest, mediaType: media.mediaType, durationSeconds: media.durationSeconds ?? null };
}

/** Enqueues the first lip sync that is due. Returns the action it queued, or null when nothing is due or every due shot is held. */
export async function stepStudioLipSync(ctx: StudioLipSyncContext, needs: ReadonlyMap<string, StudioLipSyncNeed>): Promise<string | null> {
  const { rt, address } = ctx;
  for (const [shotId, need] of needs) {
    const unit = `shot/${shotId}`;
    if (need.kind === "held") {
      ctx.hold(unit, need.reason, need.detail);
      continue;
    }
    const n = takeNumberOf(need.take.artifactId);
    if (n === null) continue;
    const step = { unit: { kind: "lip-sync", id: shotId }, operationClass: "lip-sync" as const, attempt: n + 1 };
    const front = await readStudioMediaStep(rt.db, address, step);
    if (front.kind === "in_flight") return front.actionId;
    if (front.kind === "held" || front.kind === "failed") {
      ctx.hold(unit, "not_started", front.kind === "held" ? `Held: ${front.detail}` : `Failed: ${front.detail}`);
      continue;
    }
    const [video, audio] = await Promise.all([inputRefOf(rt, address, need.take, "video/"), inputRefOf(rt, address, need.voice, "audio/")]);
    if (video === null || audio === null) {
      ctx.hold(unit, "not_started", "The take or its voice is not in the media store.");
      continue;
    }
    const artifactId = `take/${shotId}/${n + 1}`;
    const bound = studioArtifactInputDigest(graphStateOf(ctx.read.view.state), artifactId);
    if (!bound.ok) {
      ctx.hold(unit, "binding_unavailable", bound.reasons.join("; "));
      continue;
    }
    const joined = [
      { artifactId: need.take.artifactId, revision: need.take.revision, digest: need.take.digest },
      { artifactId: need.voice.artifactId, revision: need.voice.revision, digest: need.voice.digest },
    ];
    const input: StudioMediaJobInput = {
      operationClass: "lip-sync", unit: step.unit, stationId: "takes", scope: null, draft: { kind: "lip_sync", video, audio }, technique: "speak-a-line", pin: null,
      attempt: step.attempt, plannedInputDigest: studioLipSyncInputDigest(bound.digest, joined),
      result: {
        artifactId, type: "take", summary: `${shotId}, moved to the line's voice`,
        inputs: joined,
      },
    };
    try {
      return (await enqueueStudioMediaJob(rt.db, address, input, { ...(rt.clock === undefined ? {} : { clock: rt.clock }), expectedWorkEpoch: ctx.epoch })).actionId;
    } catch (error) {
      if (error instanceof StudioAdmissionHeld) ctx.hold(unit, "not_started", error.detail);
      else if (error instanceof StudioControllerRefused) ctx.hold(unit, "not_started", error.message);
      else if (error instanceof StateConflict) {
        if (/outstanding/.test(error.message)) return null;
        ctx.hold(unit, "not_started", error.message);
      } else throw error;
    }
  }
  return null;
}
