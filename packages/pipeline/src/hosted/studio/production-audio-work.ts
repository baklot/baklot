/**
 * The audio step of the production driver (L-PROD 3.4, 4.2 step 7): narration lines, music cues and sound beds, made one at a time in
 * that order once the stage's inputs are accepted. A unit is due when it has no current take, or when the person's newest Send back
 * asked for it. A line or a cue the animatic already made is kept as the final take at no cost; every other make is one media job
 * (L-PROV), admitted with its quote, reserve, rights cover and call budget like any paid work. A job that ended held or failed is
 * made again only after a Send back that came later, and a held `submission_unknown` never.
 */
import type { StatusReasonCode } from "../../../../core/src/studio/common.ts";
import { validateCast } from "../../../../core/src/studio/documents/cast.ts";
import { validateDirections } from "../../../../core/src/studio/documents/directions.ts";
import { StateConflict, type Json } from "../production-state.ts";
import { validateCanon } from "../../../../core/src/studio/documents/canon.ts";
import { StudioAdmissionHeld } from "./admission.ts";
import { readStudioArtifact, StudioArtifactConflict, writeStudioArtifact } from "./artifact-store.ts";
import { studioArtifactPointerPath, type StudioArtifactSnapshot, type StudioBindingState, type StudioMediaRequestDraft, type StudioRuntime } from "./contract.ts";
import { StudioControllerRefused, type StudioAddress } from "./controller-core.ts";
import { graphStateOf } from "./evaluation.ts";
import { studioArtifactInputDigest } from "./graph.ts";
import { readStudioCallBudget, studioCallBudgetId } from "./call-budget.ts";
import { readStudioSpeakerRightsHold } from "./production-rights.ts";
import { enqueueStudioMediaJob, type StudioMediaJobInput } from "./media-jobs.ts";
import { readStageCalls, type StageId } from "./stage-calls.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { studioAnimaticHoldTiming, studioProductionMusicDraft, studioProductionScorePlan, studioProductionSoundBeds, studioProductionSoundDraft, studioProductionSpeechDraft, studioProductionVoiceLines } from "./production-audio.ts";
import { STUDIO_KEPT_CUE, STUDIO_KEPT_LINE, readStudioAudioOwed, studioAudioScratchOf, studioAudioFrontStep, studioAudioUnitsOf, STUDIO_AUDIO_STAGES, type StudioAudioOwed, type StudioAudioStage, type StudioAudioUnit } from "./production-audio-read.ts";
import type { StudioProductionRead } from "./production-read.ts";

export { STUDIO_KEPT_CUE, STUDIO_KEPT_LINE } from "./production-audio-read.ts";
const SYSTEM = { kind: "system", component: "studio.production-audio" } as const;

/** What the driver lends this step. Holding a unit writes nothing; it only says why the unit waits. */
export interface StudioAudioStepContext {
  readonly rt: StudioRuntime;
  readonly address: StudioAddress;
  readonly read: StudioProductionRead;
  readonly epoch: string | null;
  /** Whether every input stage of the stage is accepted under its current binding. */
  readonly accepted: (stage: StudioAudioStage) => Promise<boolean>;
  readonly hold: (unit: string, reason: StatusReasonCode, detail: string) => void;
  /** Steering an agent's validated request attached to units, which wins over the words of the notes. */
  readonly requested?: (stage: StudioAudioStage) => Promise<{ readonly units: ReadonlyMap<string, string>; readonly at: number } | null>;
}

export interface StudioAudioStepResult {
  /** A take was kept: nothing is outstanding, and the driver reads again. */
  readonly kept: readonly string[];
  readonly enqueued: readonly string[];
}
/** What asked for a unit to be made again: the words that came with the ask, and when it was made. */
interface StudioAudioAsk {
  readonly steering: string | null;
  readonly at: number;
}


const ref = (snapshot: StudioArtifactSnapshot) => ({ artifactId: snapshot.artifactId, revision: snapshot.revision, digest: snapshot.digest });

/** The theme the client or series holds for its music, from the first music entry of the effective canon. */
function musicThemeOf(state: StudioBindingState): string | null {
  const content = state.artifacts.get("canon")?.content;
  const canon = content === null || content === undefined ? null : validateCanon(content);
  if (canon === null || !canon.valid) return null;
  for (const entry of canon.value.entries) {
    const description = entry.domain === "music" ? entry.body["description"] : undefined;
    if (typeof description === "string" && description.trim() !== "") return description;
  }
  return null;
}

type Draft = { readonly kind: "ready"; readonly draft: StudioMediaRequestDraft } | { readonly kind: "held"; readonly reason: StatusReasonCode; readonly detail: string };

/** The request a unit's make sends, from the production's own documents. */
function draftOf(state: StudioBindingState, unit: StudioAudioUnit, steering: string | null): Draft {
  if (!state.plan.ok) return { kind: "held", reason: "binding_unavailable", detail: "The shot list does not compile." };
  const plan = state.plan.plan;
  if (unit.stage === "voice") {
    const line = studioProductionVoiceLines(plan).find((item) => `line/${item.id}` === unit.key);
    const castContent = state.artifacts.get("cast")?.content;
    const cast = castContent === null || castContent === undefined ? null : validateCast(castContent);
    if (line === undefined) return { kind: "held", reason: "binding_unavailable", detail: "The line is not in the shot list." };
    if (cast === null || !cast.valid) return { kind: "held", reason: "rights_missing", detail: "The cast is not on record." };
    const made = studioProductionSpeechDraft(line, cast.value);
    return made.kind === "held" ? { kind: "held", reason: made.reason, detail: made.detail } : { kind: "ready", draft: made.draft };
  }
  if (unit.stage === "score") {
    const cues = studioProductionScorePlan(plan, state.policy.animaticSound.music, studioAnimaticHoldTiming(state));
    const cue = cues.kind === "ready" ? cues.cues.find((item) => `cue/${item.number}` === unit.key) : undefined;
    if (cue === undefined) return { kind: "held", reason: "binding_unavailable", detail: "The cue is not in the plan." };
    const directions = state.artifacts.get("directions")?.content;
    const checked = directions === null || directions === undefined ? null : validateDirections(directions);
    const chosen = checked?.valid === true && checked.value.chosen !== undefined ? checked.value.alternatives[checked.value.chosen] : undefined;
    if (chosen === undefined) return { kind: "held", reason: "decision_required", detail: "The music needs a chosen direction." };
    return { kind: "ready", draft: studioProductionMusicDraft(plan, cue, chosen.text, musicThemeOf(state), steering) };
  }
  const bed = studioProductionSoundBeds(plan).find((item) => `scene/${item.sceneId}` === unit.key);
  return bed === undefined ? { kind: "held", reason: "binding_unavailable", detail: "The scene is not in the plan." } : { kind: "ready", draft: studioProductionSoundDraft(bed, steering) };
}

function jobSummary(unit: StudioAudioUnit): string {
  if (unit.stage === "voice") return `Narration of ${unit.label}`;
  if (unit.stage === "score") return `Music for ${unit.label}`;
  return `Sound bed for ${unit.label}`;
}

/** Records a take over the animatic's bytes: the same file, no job, no cost. The write holds the scratch revision it was made over. */
async function keepTake(ctx: StudioAudioStepContext, unit: StudioAudioUnit, scratch: StudioArtifactSnapshot): Promise<boolean> {
  const { rt, address } = ctx;
  const state = graphStateOf(ctx.read.view.state);
  const bound = studioArtifactInputDigest(state, unit.nextArtifactId);
  if (!bound.ok) {
    ctx.hold(unit.key, "binding_unavailable", bound.reasons.join("; "));
    return false;
  }
  const current = await readStudioArtifact(rt.db, { ...address, artifactId: unit.nextArtifactId });
  try {
    await writeStudioArtifact(rt.db, {
      ...address, artifactId: unit.nextArtifactId, type: unit.stage === "voice" ? "voice-take" : "score-take", baseRevision: current?.pointer.revision ?? null,
      content: null, digest: scratch.digest, author: SYSTEM, origin: "transform", summary: unit.stage === "voice" ? STUDIO_KEPT_LINE : STUDIO_KEPT_CUE,
      inputs: [ref(scratch)], inputDigest: bound.digest,
    }, { ...(rt.clock === undefined ? {} : { clock: rt.clock }), expectedEpoch: ctx.epoch }, async (tx) => {
      const pointer = await tx.get<{ revision: number; digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, scratch.artifactId));
      if (pointer?.revision !== scratch.revision || pointer.digest !== scratch.digest) throw new StateConflict("The animatic's take moved while it was kept.");
      return null;
    });
  } catch (error) {
    if (error instanceof StudioArtifactConflict || error instanceof StateConflict) {
      ctx.hold(unit.key, "not_started", error.message);
      return false;
    }
    throw error;
  }
  return true;
}

export const STUDIO_AUDIO_NO_PRICE = "No price was confirmed for this make. Set a spending limit, then accept or send back again so the price is shown first.";

/**
 * The call budget a paid make draws on: the Send back that asked for the unit, else the newest Accept of one of the stage's input
 * stages, which is the call whose price line covered the first make. Null when no call recorded a confirmed price (a limit was not set,
 * or the call started nothing priced): nothing is queued then, since a make no confirmed price covers is not the person's to have spent.
 */
async function confirmedBudgetOf(ctx: StudioAudioStepContext, stage: StudioAudioStage, owedCallId: string | null): Promise<string | null> {
  let callId = owedCallId;
  if (callId === null) {
    let newest: { readonly id: string; readonly createdAt: string } | null = null;
    for (const input of loadStudioStageRegistry().byId[stage].inputs) {
      if (input === "*") continue;
      const accept = (await readStageCalls(ctx.rt.db, ctx.address, input satisfies string as StageId)).filter((call) => call.call === "accept").at(-1);
      if (accept !== undefined && (newest === null || accept.createdAt > newest.createdAt)) newest = accept;
    }
    callId = newest?.id ?? null;
  }
  if (callId === null) return null;
  const budgetId = studioCallBudgetId("stage_call", callId);
  return await readStudioCallBudget(ctx.rt.db, ctx.address, budgetId) === null ? null : budgetId;
}

/** The unit's enqueue refused or held at admission: nothing was sent, and the unit says why. */
function holdOfError(ctx: StudioAudioStepContext, unit: StudioAudioUnit, error: unknown): "waiting" | "held" {
  if (error instanceof StudioAdmissionHeld) {
    ctx.hold(unit.key, "not_started", error.detail);
    return "held";
  }
  if (error instanceof StudioControllerRefused) {
    ctx.hold(unit.key, "not_started", error.message);
    return "held";
  }
  if (error instanceof StateConflict) {
    // Another action is outstanding, or the plan moved between planning and enqueue: the next call looks again.
    if (/outstanding/.test(error.message)) return "waiting";
    ctx.hold(unit.key, "not_started", error.message);
    return "held";
  }
  throw error;
}

/**
 * Makes the first thing that is due: keeps one take, or enqueues one media job. Holds, and goes on to the next unit, for a unit that
 * cannot be made now. Returns what it did so the driver knows whether the engine is occupied.
 */
export async function stepStudioAudio(ctx: StudioAudioStepContext): Promise<StudioAudioStepResult> {
  const { rt, address, read } = ctx;
  const state = read.view.state;
  if (!state.plan.ok || rt.media === undefined) return { kept: [], enqueued: [] };
  for (const stage of STUDIO_AUDIO_STAGES) {
    const listed = studioAudioUnitsOf(state, stage);
    if (listed.kind === "held") {
      if (stage === "score") ctx.hold("score", "not_started", listed.reason);
      continue;
    }
    if (listed.units.length === 0) continue;
    const owed: StudioAudioOwed | null = await readStudioAudioOwed(rt.db, address, stage, listed.units, state.plan.plan);
    const requested = await ctx.requested?.(stage) ?? null;
    /** The words an agent's request or the person's notes give a unit, and when it was asked for; null when nothing asked for it. */
    const askOf = (unit: StudioAudioUnit): StudioAudioAsk | null => {
      // Only a unit the newest Send back names is asked for. A request an agent stored may word the change; it cannot add a unit.
      const fromNotes = owed?.units.get(unit.key);
      if (owed === null || fromNotes === undefined) return null;
      const fromAgent = requested?.units.get(unit.key);
      if (requested !== null && fromAgent !== undefined) return { steering: fromAgent === "" ? null : fromAgent, at: Math.max(requested.at, owed.at) };
      return { steering: fromNotes === "" ? null : fromNotes, at: owed.at };
    };
    // A unit someone asked for has its answer when its take is newer than the ask; any other unit is due while it has no current take.
    const due: { readonly unit: StudioAudioUnit; readonly ask: StudioAudioAsk | null }[] = [];
    for (const unit of listed.units) {
      const ask = askOf(unit);
      if (ask === null) {
        if (!unit.current) due.push({ unit, ask });
        continue;
      }
      if (unit.take !== null && unit.current) {
        const made = await readStudioArtifact(rt.db, { ...address, artifactId: unit.take.artifactId });
        const at = Date.parse(made?.revision.createdAt ?? "");
        if (Number.isFinite(at) && at >= ask.at) continue;
      }
      due.push({ unit, ask });
    }
    if (due.length === 0) continue;
    if (!await ctx.accepted(stage)) continue;
    for (const { unit, ask } of due) {
      if (ask === null) {
        const scratch = studioAudioScratchOf(state, unit, listed.units);
        if (scratch !== null && await keepTake(ctx, unit, scratch)) return { kept: [unit.key], enqueued: [] };
      }
      const owedAt = ask === null ? null : ask.at;
      const front = await studioAudioFrontStep(rt.db, address, unit, owedAt);
      if (front.step.kind === "in_flight") return { kept: [], enqueued: [front.step.actionId] };
      if (front.step.kind === "held") {
        ctx.hold(unit.key, "not_started", `Held: ${front.step.detail}`);
        continue;
      }
      if (front.step.kind === "failed") {
        ctx.hold(unit.key, "not_started", `Failed: ${front.step.detail}`);
        continue;
      }
      const draft = draftOf(state, unit, ask === null ? null : ask.steering);
      if (draft.kind === "held") {
        ctx.hold(unit.key, draft.reason, draft.detail);
        continue;
      }
      const bound = studioArtifactInputDigest(graphStateOf(state), unit.nextArtifactId);
      if (!bound.ok) {
        ctx.hold(unit.key, "binding_unavailable", bound.reasons.join("; "));
        continue;
      }
      // The speaker's own rights: the voice this line is made in must be covered for it, under the terms of the production's use.
      const voiceRights = stage === "voice" && unit.speakerId !== null ? { speakerId: unit.speakerId, commercial: state.policy.nonCommercial !== true } : undefined;
      if (voiceRights !== undefined) {
        const refused = await readStudioSpeakerRightsHold(rt.db, address, voiceRights, unit.mediaUnit.id, new Date((rt.clock ?? Date.now)()).toISOString());
        if (refused !== null) {
          ctx.hold(unit.key, refused.reason, refused.detail);
          continue;
        }
      }
      const input: StudioMediaJobInput = {
        operationClass: unit.operationClass, unit: unit.mediaUnit, stationId: stage, scope: null, draft: draft.draft, technique: null, pin: null,
        attempt: front.attempt, plannedInputDigest: bound.digest, ...(voiceRights === undefined ? {} : { voiceRights }),
        result: { artifactId: unit.nextArtifactId, type: unit.stage === "voice" ? "voice-take" : unit.stage === "score" ? "score-take" : "sound", summary: jobSummary(unit), inputs: [] },
      };
      const budgetId = await confirmedBudgetOf(ctx, stage, owed !== null && ask !== null ? owed.callId : null);
      if (budgetId === null) {
        ctx.hold(unit.key, "spend_refused", STUDIO_AUDIO_NO_PRICE);
        continue;
      }
      try {
        const queued = await enqueueStudioMediaJob(rt.db, address, input, { ...(rt.clock === undefined ? {} : { clock: rt.clock }), expectedWorkEpoch: ctx.epoch, spendBudgetId: budgetId });
        return { kept: [], enqueued: [queued.actionId] };
      } catch (error) {
        if (holdOfError(ctx, unit, error) === "waiting") return { kept: [], enqueued: [] };
      }
    }
  }
  return { kept: [], enqueued: [] };
}

export type { Json };
