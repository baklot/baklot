/**
 * What the production knows of its narration lines, music cues and sound beds (L-PROD 3.4): which units there are, the take each has,
 * whether it is current, what asked for it to be made again, and where the media job that makes the next one stands. The driver plans
 * from this and the Narration, Music and Sound effects pages print from it. It imports nothing that admits or sends, so the pages may
 * (the front door's import closure): the action a unit's next make is carried by is found by its step alone (media-step.ts).
 */
import type { ProductionPlanV3 } from "../../../../core/src/production-plan-v3.ts";
import type { OperationClass } from "../../../../core/src/operation-classes.ts";
import type { ModelRef } from "../../../../core/src/provider-vocabulary.ts";
import { castVoicePin, validateCast } from "../../../../core/src/studio/documents/cast.ts";
import type { StageNoteAnchor } from "../../../../core/src/studio/stage-note.ts";
import { hostedActionPath, type Action } from "../production-state.ts";
import type { StudioArtifactSnapshot, StudioBindingState, StudioMediaOutcome } from "./contract.ts";
import type { StudioProductionRead } from "./production-read.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import { graphStateOf } from "./evaluation.ts";
import { studioArtifactCurrency, studioArtifactInputDigest } from "./graph.ts";
import { studioMediaStep } from "./media-step.ts";
import { studioProductionScorePlan, studioProductionSoundBeds, studioProductionVoiceLines, studioAnimaticHoldTiming } from "./production-audio.ts";
import type { StudioReviewState } from "./review.ts";
import { readStudioFiniteCallBudgetId, studioCallBudgetId } from "./call-budget.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { readStageCalls, readStageNotes, type StageId } from "./stage-calls.ts";

/** The summaries of a take kept from the animatic, which is how the pages tell a kept take from a recorded one. */
export const STUDIO_KEPT_LINE = "The animatic's narration of this line, kept as the final voice.";
export const STUDIO_KEPT_CUE = "The animatic's music, kept as the first cue.";

export type StudioAudioStage = "voice" | "score" | "sound";
export const STUDIO_AUDIO_STAGES: readonly StudioAudioStage[] = ["voice", "score", "sound"];

type AudioClass = Extract<OperationClass, "final-voice" | "score" | "sound-effect">;

/** One unit a stage makes: a narration line, a music cue or a scene's sound bed, with the take that stands for it now. */
export interface StudioAudioUnit {
  readonly stage: StudioAudioStage;
  /** `line/<id>`, `cue/<k>` or `scene/<id>`: the unit as an agent's request and a person's note name it. */
  readonly key: string;
  /** The words the page and the reel use: `Line 4`, `Cue 2`, or the scene id. */
  readonly label: string;
  readonly operationClass: AudioClass;
  readonly mediaUnit: { readonly kind: "narration" | "score" | "sound"; readonly id: string };
  readonly voicePin?: ModelRef;
  /** The newest take, current or not. */
  readonly take: StudioArtifactSnapshot | null;
  readonly current: boolean;
  /** The artifact the next make writes, and the attempt that makes it. */
  readonly nextArtifactId: string;
  readonly nextAttempt: number;
  readonly startFrame: number | null;
  readonly endFrame: number | null;
  /** What the unit is: the line's words, the cue's frames, the bed's description. */
  readonly text: string;
  readonly speakerId: string | null;
  readonly shotId: string | null;
  /** The cue's or bed's length in seconds. */
  readonly seconds: number | null;
}

/** The animatic's own take of a line or the whole program, when it is current: what a kept take is made over, at no cost. */
export function studioAudioScratchOf(state: StudioBindingState, unit: StudioAudioUnit, units: readonly StudioAudioUnit[]): StudioArtifactSnapshot | null {
  const id = unit.stage === "voice" ? `scratch-narration/${unit.mediaUnit.id}` : unit.stage === "score" && units.length === 1 ? "temp-score" : null;
  const snapshot = id === null ? undefined : state.artifacts.get(id);
  if (snapshot === undefined || snapshot.content !== null) return null;
  // The graph binds the cast and line. A pinned voice also needs the generator that actually made the scratch take.
  if (unit.voicePin !== undefined) {
    const generator = state.scratchGenerators?.get(snapshot.artifactId);
    if (!generator || generator.revision !== snapshot.revision || generator.digest !== snapshot.digest
      || generator.provider !== unit.voicePin.provider || generator.model !== unit.voicePin.model) return null;
  }
  const digest = studioArtifactInputDigest(graphStateOf(state), snapshot.artifactId);
  return digest.ok && snapshot.inputDigest === digest.digest ? snapshot : null;
}

export type StudioAudioUnits =
  | { readonly kind: "ready"; readonly units: readonly StudioAudioUnit[] }
  | { readonly kind: "held"; readonly reason: string };

const TAKE_ID = {
  "voice-take": /^voice-take\/([A-Za-z0-9][A-Za-z0-9._-]*)\/([1-9][0-9]*)$/,
  sound: /^sound\/([A-Za-z0-9][A-Za-z0-9._-]*)\/([1-9][0-9]*)$/,
} as const;

/** The highest-numbered take of each group of `<type>/<group>/<n>`: the latest make of a line or a bed. */
function latestByGroup(state: StudioBindingState, type: "voice-take" | "sound"): ReadonlyMap<string, StudioArtifactSnapshot & { readonly n: number }> {
  const latest = new Map<string, StudioArtifactSnapshot & { readonly n: number }>();
  for (const artifact of state.artifacts.values()) {
    if (artifact.type !== type) continue;
    const match = TAKE_ID[type].exec(artifact.artifactId);
    if (match === null) continue;
    const n = Number(match[2]);
    const held = latest.get(match[1]!);
    if (held === undefined || n > held.n) latest.set(match[1]!, { ...artifact, n });
  }
  return latest;
}

const isCurrent = (state: StudioBindingState, artifact: StudioArtifactSnapshot | null): boolean =>
  artifact !== null && studioArtifactCurrency(graphStateOf(state), artifact.artifactId).current;

/** Every unit of one stage in plan order, with its newest take. A plan that does not compile, or a score whose cue breaks wait for the animatic, holds. */
export function studioAudioUnitsOf(state: StudioBindingState, stage: StudioAudioStage): StudioAudioUnits {
  if (!state.plan.ok) return { kind: "held", reason: "The shot list does not compile." };
  const plan: ProductionPlanV3 = state.plan.plan;
  try {
    if (stage === "voice") {
      const takes = latestByGroup(state, "voice-take");
      const cast = validateCast(state.artifacts.get("cast")?.content);
      const pins = new Map<string, ModelRef>();
      if (cast.valid) for (const member of cast.value.members) {
        const pin = castVoicePin(member);
        if (pin !== null) pins.set(member.id, pin);
      }
      return {
        kind: "ready",
        units: studioProductionVoiceLines(plan).map((line, index): StudioAudioUnit => {
          const take = takes.get(line.id) ?? null;
          const pin = pins.get(line.speakerId);
          return {
            stage, key: `line/${line.id}`, label: `Line ${index + 1}`, operationClass: "final-voice", mediaUnit: { kind: "narration", id: line.id },
            ...(pin === undefined ? {} : { voicePin: pin }),
            take, current: isCurrent(state, take), nextArtifactId: `voice-take/${line.id}/${(take?.n ?? 0) + 1}`, nextAttempt: (take?.n ?? 0) + 1,
            startFrame: line.startFrame, endFrame: null, text: line.text, speakerId: line.speakerId, shotId: line.shotId, seconds: null,
          };
        }),
      };
    }
    if (stage === "score") {
      const cues = studioProductionScorePlan(plan, state.policy.animaticSound.music, studioAnimaticHoldTiming(state));
      if (cues.kind === "held") return { kind: "held", reason: `The music ${cues.reason}.` };
      return {
        kind: "ready",
        units: cues.cues.map((cue): StudioAudioUnit => {
          const artifact = state.artifacts.get(`score-take/${cue.number}`);
          const take = artifact !== undefined && artifact.type === "score-take" ? artifact : null;
          return {
            stage, key: `cue/${cue.number}`, label: `Cue ${cue.number}`, operationClass: "score", mediaUnit: { kind: "score", id: `cue-${cue.number}` },
            take, current: isCurrent(state, take), nextArtifactId: `score-take/${cue.number}`, nextAttempt: (take?.revision ?? 0) + 1,
            startFrame: cue.startFrame, endFrame: cue.endFrame, text: `Music, ${cue.startFrame} to ${cue.endFrame}`, speakerId: null, shotId: null, seconds: cue.durationSeconds,
          };
        }),
      };
    }
    const takes = latestByGroup(state, "sound");
    return {
      kind: "ready",
      units: studioProductionSoundBeds(plan).map((bed): StudioAudioUnit => {
        const take = takes.get(bed.sceneId) ?? null;
        return {
          stage, key: `scene/${bed.sceneId}`, label: bed.sceneId, operationClass: "sound-effect", mediaUnit: { kind: "sound", id: bed.sceneId },
          take, current: isCurrent(state, take), nextArtifactId: `sound/${bed.sceneId}/${(take?.n ?? 0) + 1}`, nextAttempt: (take?.n ?? 0) + 1,
          startFrame: bed.startFrame, endFrame: bed.endFrame, text: bed.description, speakerId: null, shotId: null, seconds: bed.durationSeconds,
        };
      }),
    };
  } catch (error) {
    return { kind: "held", reason: error instanceof Error ? error.message : "The plan cannot say what this stage makes." };
  }
}

/** The unit a note's anchor points at, or null when it points at none (the whole stage is then asked for again). */
export function studioAudioAnchorUnit(anchor: StageNoteAnchor | null, units: readonly StudioAudioUnit[], plan: ProductionPlanV3): string | null {
  if (anchor === null) return null;
  if (anchor.kind === "time" && anchor.sourceCueId !== undefined) {
    const named = units.find((unit) => unit.key === `line/${anchor.sourceCueId}`);
    if (named !== undefined) return named.key;
  }
  const shotId = anchor.kind === "time" || anchor.kind === "frame" ? anchor.sourceShotId : undefined;
  const frame = anchor.kind === "time" ? Math.floor(anchor.ms * plan.fps / 1000) : anchor.kind === "frame" ? anchor.frame : null;
  if (shotId !== undefined) {
    const scene = plan.shots.find((shot) => shot.id === shotId)?.sceneId;
    const inShot = units.find((unit) => unit.key === `scene/${scene}` || unit.shotId === shotId);
    if (inShot !== undefined) return inShot.key;
  }
  if (frame === null) return null;
  const spans = units.filter((unit) => unit.startFrame !== null);
  const bounded = spans.find((unit) => unit.endFrame !== null && frame >= unit.startFrame! && frame < unit.endFrame);
  if (bounded !== undefined) return bounded.key;
  const lines = spans.filter((unit) => unit.endFrame === null && unit.startFrame! <= frame);
  return lines.at(-1)?.key ?? null;
}

/** A person's Send back that has not been answered: the units it asks to be made again, and the words that came with them. */
export interface StudioAudioOwed {
  readonly callId: string;
  /** When the call was recorded, in milliseconds. A take or a held step older than this has not answered it. */
  readonly at: number;
  /** Each unit asked for again, with the notes pinned to it (joined, possibly empty). */
  readonly units: ReadonlyMap<string, string>;
}

/**
 * The units the newest Send back of the stage asks for. A note pinned to a unit asks for that unit; a note pinned to none asks for every unit of
 * the stage. Nothing is stored for this: the call and its notes are what the person recorded, and a unit whose take is newer than the call has
 * answered it. A later Accept ends the ask.
 */
export async function readStudioAudioOwed(db: StudioReader, address: StudioAddress, stage: StudioAudioStage, units: readonly StudioAudioUnit[], plan: ProductionPlanV3): Promise<StudioAudioOwed | null> {
  const calls = await readStageCalls(db, address, stage satisfies StageId);
  const last = calls.at(-1);
  if (last === undefined || last.call !== "send_back") return null;
  const records = await readStageNotes(db, address, stage);
  const sent = records.filter((record) => last.noteIds.includes(record.note.id) && record.withdrawal === null);
  const pinned = new Map<string, string[]>();
  const loose: string[] = [];
  for (const { note } of sent) {
    const key = studioAudioAnchorUnit(note.anchor, units, plan);
    if (key === null) loose.push(note.body);
    else pinned.set(key, [...(pinned.get(key) ?? []), note.body]);
  }
  const owed = new Map<string, string>();
  if (loose.length > 0) for (const unit of units) owed.set(unit.key, [...(pinned.get(unit.key) ?? []), ...loose].join("\n"));
  else for (const [key, bodies] of pinned) owed.set(key, bodies.join("\n"));
  return owed.size === 0 ? null : { callId: last.id, at: Date.parse(last.createdAt), units: owed };
}

/** Where the media job that would make a unit's next take stands. */
export type StudioAudioStep =
  | { readonly kind: "none" }
  | { readonly kind: "in_flight"; readonly actionId: string }
  | { readonly kind: "held"; readonly reason: string; readonly detail: string; readonly at: number; readonly retryable: boolean }
  | { readonly kind: "failed"; readonly detail: string; readonly at: number }
  | { readonly kind: "result"; readonly at: number };

/** The step's action by its identity alone. A held or failed step that nothing has asked for again stays as it ended. */
export async function readStudioMediaStep(
  db: StudioReader, address: StudioAddress, step: { readonly unit: { readonly kind: string; readonly id: string }; readonly operationClass: OperationClass; readonly attempt: number },
): Promise<StudioAudioStep> {
  const { actionId } = studioMediaStep(address, step);
  const action = await db.get<Action>(hostedActionPath(address.accountId, actionId));
  if (action === null) return { kind: "none" };
  if (action.status === "pending" || action.status === "running") return { kind: "in_flight", actionId };
  const outcome = action.status === "succeeded" ? action.result as unknown as StudioMediaOutcome | null : null;
  if (outcome?.outcome === "result") return { kind: "result", at: action.updatedAtMs };
  if (outcome?.outcome === "held") return { kind: "held", reason: outcome.reason, detail: outcome.detail, at: action.updatedAtMs, retryable: outcome.reason !== "submission_unknown" };
  if (outcome?.outcome === "failed") return { kind: "failed", detail: outcome.reason, at: action.updatedAtMs };
  return { kind: "failed", detail: "The step ended without a result.", at: action.updatedAtMs };
}

/**
 * The first attempt not answered by a later request. Failed or other retryable holds before a Send back are passed over.
 * A price hold keeps its attempt for a newly confirmed request; an unknown submission keeps its reservation and cannot be retried.
 */
export async function studioAudioFrontStep(
  db: StudioReader, address: StudioAddress, unit: StudioAudioUnit, owedAt: number | null,
): Promise<{ readonly attempt: number; readonly step: StudioAudioStep }> {
  for (let attempt = unit.nextAttempt; attempt < unit.nextAttempt + 50; attempt += 1) {
    const step = await readStudioMediaStep(db, address, { unit: unit.mediaUnit, operationClass: unit.operationClass, attempt });
    if (step.kind === "none" || step.kind === "in_flight") return { attempt, step };
    if (step.kind === "result") continue;
    if (owedAt !== null && step.at < owedAt && (step.kind === "failed" || (step.retryable && step.reason !== "spend_refused"))) continue;
    return { attempt, step };
  }
  return { attempt: unit.nextAttempt + 50, step: { kind: "failed", detail: "Every attempt of this step has been used.", at: 0 } };
}

export const STUDIO_AUDIO_NO_PRICE = "No price was confirmed for this make. Set a spending limit, then confirm the Make again price on this stage.";

/** The decisions of a production's review, as budget resolution reads them. */
export type StudioReviewedDecisions = StudioReviewState;

/** One act that confirmed a price: the budget its record is under and when it was made. */
export interface StudioPriceAct { readonly budgetId: string; readonly at: string }

/** The approvals of a decision stage a person recorded, each with the budget its challenge confirmed: `decision:<challengeId>`. */
export function studioDecisionPriceActs(review: StudioReviewedDecisions | null, humanStage: string, shotId: string | null): readonly StudioPriceAct[] {
  if (review === null) return [];
  return review.versions.flatMap((version) => version.decisions)
    .filter((decision) => decision.stage === humanStage && decision.decision === "approve" && decision.actor.kind === "person" && (shotId === null ? decision.subject.kind === "production" : decision.subject.kind === "shot" && decision.subject.shotId === shotId))
    .map((decision) => ({ budgetId: studioCallBudgetId("decision", decision.challengeId), at: decision.createdAt }));
}

/** The newest act's finite budget. Different budgets at the newest instant are ambiguous; an older act never supplies a fallback. */
export async function studioNewestFiniteBudget(db: StudioReader, address: StudioAddress, acts: readonly StudioPriceAct[]): Promise<string | null> {
  let newest: StudioPriceAct | undefined;
  let ambiguous = false;
  for (const act of acts) {
    if (newest === undefined || act.at > newest.at) {
      newest = act;
      ambiguous = false;
    } else if (act.at === newest.at && act.budgetId !== newest.budgetId) {
      ambiguous = true;
    }
  }
  return newest === undefined || ambiguous ? null : readStudioFiniteCallBudgetId(db, address, newest.budgetId);
}

/**
 * The budget a paid make draws on: the Send back that asked for the unit, else the newest act that confirmed a price on one of the stage's
 * input stages (an Accept, or for a decision stage such as the screening, the passkey decision). A missing finite ceiling or a tie between
 * different budgets holds the make.
 */
export async function studioAudioConfirmedBudget(db: StudioReader, address: StudioAddress, stage: StudioAudioStage, owedCallId: string | null, review: StudioReviewedDecisions | null = null): Promise<string | null> {
  if (owedCallId !== null) return readStudioFiniteCallBudgetId(db, address, studioCallBudgetId("stage_call", owedCallId));
  const acts: StudioPriceAct[] = [];
  const registry = loadStudioStageRegistry();
  for (const input of registry.byId[stage].inputs) {
    if (input === "*") continue;
    const definition = registry.byId[input as keyof typeof registry.byId];
    if (definition.decision !== null) {
      acts.push(...studioDecisionPriceActs(review, definition.decision.humanStage, null));
      continue;
    }
    const accept = (await readStageCalls(db, address, input satisfies string as StageId)).filter((call) => call.call === "accept").at(-1);
    if (accept !== undefined) acts.push({ budgetId: studioCallBudgetId("stage_call", accept.id), at: accept.createdAt });
  }
  return studioNewestFiniteBudget(db, address, acts);
}

/**
 * The shots whose person speaks a line the studio records: each one's take is joined to that line's voice, whether the take there now was
 * made before or is the replacement a Send back asks for. Reads only the production, so a call's price can name it before anything is made.
 */
export function studioLipSyncSpeakingShots(read: StudioProductionRead): readonly string[] {
  const voice = studioAudioUnitsOf(read.view.state, "voice");
  if (voice.kind !== "ready") return [];
  return read.shots.filter((item) => {
    const audio = item.shot.performance.audio;
    if (item.shot.performance.characters.kind !== "present" || audio.mode !== "audio_conditioned_performance") return false;
    const lineIds = [...(item.shot.narrationCueId === null ? [] : [item.shot.narrationCueId]), ...("dialogue" in audio ? audio.dialogue.map((line) => line.id) : [])];
    return voice.units.some((unit) => lineIds.some((id) => unit.key === `line/${id}`));
  }).map((item) => item.shot.id);
}

/**
 * The single hold on lip sync. A lip sync joins a voice to a take, and what comes back is judged only by a measurement that the take's speech matches
 * the line; nothing records that measurement yet, so a synced take could never advance. Until a path that records and consumes it exists, no lip sync
 * is started (no enqueue, no reservation), none is priced, and the shots it concerns say so. The code behind it stays, and runs where the runtime says
 * speech is verified (`lipSyncSpeechVerified`), which no production runtime sets.
 */
export const STUDIO_LIPSYNC_UNAVAILABLE = "Lip sync is not available yet: nothing here can check that the picture matches the speech, so this shot is held rather than paid for.";

export function studioLipSyncOpen(rt: { readonly lipSyncSpeechVerified?: true }): boolean {
  return rt.lipSyncSpeechVerified === true;
}

/** One line for each speaking shot, saying the plain reason it is held. Empty when lip sync is open or no shot speaks. */
export function studioLipSyncHeldLines(rt: { readonly lipSyncSpeechVerified?: true }, read: StudioProductionRead): readonly string[] {
  if (studioLipSyncOpen(rt)) return [];
  return studioLipSyncSpeakingShots(read).map((shotId) => `${shotId}: ${STUDIO_LIPSYNC_UNAVAILABLE}`);
}
