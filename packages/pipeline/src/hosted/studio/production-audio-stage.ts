/**
 * Narration, Music and Sound effects as the person reads them (L-PROD 7.3): the stage's reel in the player with its track emphasized, and a
 * table with one row for each line, cue or scene saying what it is, how it was made and where it stands. The call region prices what a Send
 * back would start (3.6) from the same units the driver would make, so the line shown is the one admission quotes.
 */
import type { StudioReviewSource } from "../../../../core/src/studio/review-media.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import type { StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { validateCast } from "../../../../core/src/studio/documents/cast.ts";
import { studioProductionSpeechDraft, studioProductionVoiceLines, studioUnsupportedVoiceSettings } from "./production-audio.ts";
import type { StudioBindingState } from "./contract.ts";
import { STUDIO_AUDIO_STAGES, STUDIO_KEPT_CUE, STUDIO_KEPT_LINE, studioAudioAnchorUnit, studioAudioConfirmedBudget, studioAudioFrontStep, studioAudioScratchOf, studioLipSyncOpen, studioLipSyncSpeakingShots, studioAudioUnitsOf, type StudioAudioStage, type StudioAudioUnit } from "./production-audio-read.ts";
import { UNKNOWN_MAKER } from "./production-stage-support.ts";
import { StudioReelUnavailable, studioReelPlan, studioReelReviewSource } from "./reels.ts";
import { studioPlayerMade, type StudioReviewRuntime } from "./review-media.ts";
import { noteStates, readStageCalls, readStageNoteSends, readStageNotes, readStageNotesHead, readStageCallsHead } from "./stage-calls.ts";
import { generationNames, studioNothingMade, type StudioBlock, type StudioStageMade } from "./stage-view.ts";
import type { StudioStageContext, StudioStartsItem } from "./stages/generic.ts";
import { measurementReason } from "./check-words.ts";
import { readStudioProductionView } from "./controller.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { readStudioProductionRead, type StudioProductionRead } from "./production-read.ts";
import { notedShotsOf, openStillRoundOf } from "./production-stage-support.ts";
import { readStudioProductionChecks, type StudioShotCheck } from "./production-checks.ts";

const TRACK: Readonly<Record<StudioAudioStage, { readonly id: string; readonly title: string }>> = {
  voice: { id: "A1", title: "The narration" }, score: { id: "A2", title: "The music" }, sound: { id: "A3", title: "The sound effects" },
};
export const STUDIO_AUDIO_UNPRICED = "What is still to be made here has no confirmed price, so nothing is sent. When a price is available, the owner can confirm it with Make again here.";
export const AUDIO_BEING_MADE = "The sound is being put together for you to hear.";

/** `m:ss` of a program frame. */
export function studioMinutesSeconds(frame: number, fps: number): string {
  const total = Math.floor(frame / fps);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** How a current take was made, in the words of the Narration, Music and Sound effects tables. */
export function studioAudioMadeWords(stage: StudioAudioStage, made: { readonly kept: boolean; readonly generation: { readonly modelName: string; readonly providerName: string } | null }): string {
  if (made.kept) return "Kept from the animatic";
  if (made.generation === null) return "Made with the studio's own tools";
  return `${stage === "voice" ? "Recorded" : "Made"} with ${made.generation.modelName} on ${made.generation.providerName}`;
}

async function stateWords(ctx: StudioStageContext, unit: StudioAudioUnit): Promise<string> {
  if (unit.take !== null && unit.current) {
    const artifact = await readStudioArtifact(ctx.rt.db, { ...ctx.address, artifactId: unit.take.artifactId });
    const generator = artifact?.revision.generator;
    const kept = artifact?.revision.summary === STUDIO_KEPT_LINE || artifact?.revision.summary === STUDIO_KEPT_CUE;
    return studioAudioMadeWords(unit.stage, { kept, generation: generator === undefined ? null : generationNames(generator.provider, generator.model) });
  }
  const front = await studioAudioFrontStep(ctx.rt.db, ctx.address, unit, null);
  if (front.step.kind === "in_flight") return "Being made";
  if (front.step.kind === "held") return `Held: ${front.step.detail}`;
  if (front.step.kind === "failed") return `Failed: ${front.step.detail}`;
  return unit.take === null ? "Not made yet" : "Out of date";
}

/** What the Heard back check found of one line's current take, or that it has not looked at it. */
export function studioHeardBackWords(unit: StudioAudioUnit, checks: readonly StudioShotCheck[]): string {
  if (unit.take === null || !unit.current) return "Not checked yet";
  const found = checks.find((entry) => entry.check.check === "words" && entry.check.measured?.input.some((label) => label.includes(unit.take!.artifactId)) === true);
  if (found === undefined || found.check.result === "held") return "Not checked yet";
  if (found.check.result === "pass") return "Every word";
  const reasons = found.check.reasons.map((reason) => measurementReason(reason, found.check.measured?.values ?? {}) ?? reason).join(" ");
  return reasons === "" ? "Not every word was heard back" : reasons;
}

/** What the cast voice's settings that the speech route refuses say before a Send back: each line, each setting named, and that the line will hold. Null when none. */
export function studioVoiceSettingWarning(state: StudioBindingState): string | null {
  if (!state.plan.ok) return null;
  const castContent = state.artifacts.get("cast")?.content;
  const cast = castContent === undefined || castContent === null ? null : validateCast(castContent);
  if (cast === null || !cast.valid) return null;
  const found: string[] = [];
  studioProductionVoiceLines(state.plan.plan).forEach((line, index) => {
    const drafted = studioProductionSpeechDraft(line, cast.value);
    if (drafted.kind !== "ready") return;
    const names = studioUnsupportedVoiceSettings(drafted.draft.voice.provider, drafted.draft.settings, drafted.pin?.model);
    if (names.length > 0) found.push(`Line ${index + 1}: ${names.join(", ")}`);
  });
  return found.length === 0 ? null : `This voice setting is not supported by the route and will hold the line when it is made again (${found.join("; ")}). Change the cast voice's settings first.`;
}

export async function studioAudioStageMade(ctx: StudioStageContext, stage: StudioAudioStage): Promise<StudioStageMade> {
  const view = await readStudioProductionView(ctx.rt.db, ctx.address, ctx.reads.release);
  const listed = studioAudioUnitsOf(view.state, stage);
  if (listed.kind !== "ready" || !listed.units.some((unit) => unit.take !== null)) return studioNothingMade();
  const madeBy = ctx.madeBy ?? UNKNOWN_MAKER;
  const fps = view.state.plan.ok ? view.state.plan.plan.fps : 24;
  const checks = stage === "voice" ? (await readStudioProductionChecks(ctx.rt, ctx.address, view, ["audio"])).get("audio") ?? [] : [];
  const rows = await Promise.all(listed.units.map(async (unit): Promise<readonly string[]> => {
    const state = await stateWords(ctx, unit);
    if (stage === "voice") return [unit.label, unit.text, studioHeardBackWords(unit, checks), state];
    if (stage === "score") return [unit.label, studioMinutesSeconds(unit.startFrame ?? 0, fps), studioMinutesSeconds(unit.endFrame ?? 0, fps), state];
    return [unit.label, unit.text, state];
  }));
  const head = stage === "voice" ? ["Line", "What is said", "Heard back", "State"] : stage === "score" ? ["Cue", "From", "To", "State"] : ["Scene", "What it sounds like", "State"];
  const warning = stage === "voice" ? studioVoiceSettingWarning(view.state) : null;
  // Units still to make with no confirmed price behind them (cues the animatic's timing unlocked after the Accept that priced the stage, say): said here, with the way to a price.
  const unpriced = listed.units.some((unit) => !unit.current) && await studioAudioConfirmedBudget(ctx.rt.db, ctx.address, stage, null, view.review) === null;
  const blocks: StudioBlock[] = [
    ...(warning === null ? [] : [{ type: "read" as const, text: warning }]),
    ...(unpriced ? [{ type: "read" as const, text: STUDIO_AUDIO_UNPRICED }] : []),
    { type: "table", head, rows },
  ];
  const media = "media" in ctx.rt && ctx.rt.media;
  if (ctx.primary === null || !media) return { kind: "table", madeBy, blocks: [{ type: "read", text: AUDIO_BEING_MADE }, ...blocks] };
  const last = ctx.primary.revision.revision;
  const first = Math.max(1, last - 4);
  const player = await studioPlayerMade(ctx.rt as StudioReviewRuntime, ctx.address, {
    stageId: stage, madeBy, title: TRACK[stage].title, focus: "sound", emphasize: [TRACK[stage].id], versions: Array.from({ length: last - first + 1 }, (_, at) => first + at),
  });
  return { ...player, blocks };
}

/**
 * The units a Send back made now would ask for: those a note is pinned to, or every unit when a note is pinned to none. The notes are still
 * open here (the call has not been recorded), which is the state the person is about to send.
 */
export async function studioAudioNotedUnits(ctx: Pick<StudioStageContext, "rt" | "address">, stage: StudioAudioStage, units: readonly StudioAudioUnit[], plan: Parameters<typeof studioAudioAnchorUnit>[2]): Promise<readonly StudioAudioUnit[]> {
  const { db } = ctx.rt;
  const [noteHead, callHead] = await Promise.all([readStageNotesHead(db, ctx.address, stage), readStageCallsHead(db, ctx.address, stage)]);
  const [records, calls] = await Promise.all([readStageNotes(db, ctx.address, stage, noteHead), readStageCalls(db, ctx.address, stage, callHead)]);
  const open = noteStates(records.filter(({ note }) => note.target === undefined), await readStageNoteSends(db, ctx.address, stage, calls)).filter((item) => item.state === "open");
  if (open.length === 0) return [];
  const keys = new Set<string>();
  for (const { note } of open) {
    const key = studioAudioAnchorUnit(note.anchor, units, plan);
    if (key === null) return units;
    keys.add(key);
  }
  return units.filter((unit) => keys.has(unit.key));
}

/** What the stage hooks read of their stage: the runtime, the production and the release the pages are read under. */
type AudioCallContext = Pick<StudioStageContext, "rt" | "address" | "reads">;

const CLASS_OF: Readonly<Record<StudioAudioStage, "final-voice" | "score" | "sound-effect">> = { voice: "final-voice", score: "score", sound: "sound-effect" };

/**
 * What the call starts, as the cost-ceiling enumerator prices it: Accept starts nothing; Send back remakes the noted units, one try each.
 * Each unit is one admitted operation, and admission refuses an operation above its class cap, so the ceiling's quantity is the count of
 * operations (one per unit), never the characters or seconds the vendor bills by: those set the quote under the cap, not the bound over it.
 */
export async function studioAudioStartItems(ctx: AudioCallContext, stage: StudioAudioStage, call: "accept" | "send_back" | "choose"): Promise<readonly StudioStartsItem[]> {
  if (call !== "send_back") return [];
  const state = (await readStudioProductionView(ctx.rt.db, ctx.address, ctx.reads.release)).state;
  const listed = studioAudioUnitsOf(state, stage);
  if (listed.kind !== "ready" || !state.plan.ok) return [];
  const noted = await studioAudioNotedUnits(ctx, stage, listed.units, state.plan.plan);
  return noted.map((unit): StudioStartsItem => ({ stageId: stage, operationClass: CLASS_OF[stage], subject: unit.key, quantity: 1, attempts: 1 }));
}

/**
 * The lip syncs a call on Sources, Takes or Shot review leaves owed: an Accept of Sources lets every shot that speaks a recorded line be
 * made and joined to its voice, and a Send back remakes the take of each noted shot, which is joined again. One operation each, one try;
 * the driver charges each to the newest call on those stages.
 */
export async function studioLipSyncCallItems(ctx: AudioCallContext, stageId: "sources" | "takes" | "shot-review", call: "accept" | "send_back", given?: StudioProductionRead): Promise<readonly StudioStartsItem[]> {
  // Held: no lip sync is started while nothing can check its speech, so none is priced (the preview is what admission would reserve).
  if (!studioLipSyncOpen(ctx.rt)) return [];
  const read = given ?? await readStudioProductionRead(ctx.rt, ctx.address, ctx.reads);
  const speaking = studioLipSyncSpeakingShots(read);
  if (speaking.length === 0) return [];
  const pending = await notedShotsOf(ctx, stageId);
  let shots: readonly string[] = [];
  if (stageId === "sources") {
    // The round approves the shots its vector approves (studioStillVector): all of them on an Accept, the unnoted ones on a Send back. Their
    // takes are made and joined to the voice under the price this decision confirms, so that is the set priced.
    const round = openStillRoundOf(read.view.review);
    if (round === null) return [];
    if (call === "accept") shots = round.shotIds.some((id) => pending.has(id)) ? [] : round.shotIds;
    else shots = pending.size === 0 ? [] : round.shotIds.filter((id) => !pending.has(id));
  } else if (call === "send_back") {
    // The take a noted shot is sent back for is replaced by a new one, which has no voice joined whatever the old one had.
    shots = [...pending.keys()];
  }
  return speaking.filter((id) => shots.includes(id)).map((id): StudioStartsItem => ({ stageId: "takes", operationClass: "lip-sync", subject: id, quantity: 1, attempts: 1 }));
}

/**
 * Everything a call on a stage starts of Narration, Music and Sound effects, for the one enumerator the price line is printed from:
 * a Send back on an audio stage remakes its noted units, and an Accept of an input stage lets the stages that wait for it make every unit
 * they have no current take of (the animatic's own take, kept at no cost, starts nothing). One operation for each unit, one try each. With no
 * media runtime the driver makes none of it, so nothing is priced.
 */
export async function studioAudioCallItems(ctx: AudioCallContext, stageId: string, call: "accept" | "send_back"): Promise<readonly StudioStartsItem[]> {
  if (ctx.rt.media === undefined) return [];
  if (stageId === "sources" || stageId === "takes" || stageId === "shot-review") return studioLipSyncCallItems(ctx, stageId, call);
  const own = STUDIO_AUDIO_STAGES.find((stage) => stage === stageId);
  if (own !== undefined) return studioAudioStartItems(ctx, own, call);
  if (call !== "accept") return [];
  const registry = loadStudioStageRegistry();
  // A decision stage (the screening) is decided with its own price, not an Accept: the make is charged to the Accept of a call-based input.
  const waiting = STUDIO_AUDIO_STAGES.filter((stage) => (registry.byId[stage].inputs as readonly string[]).includes(stageId));
  if (waiting.length === 0) return [];
  const state = (await readStudioProductionView(ctx.rt.db, ctx.address, ctx.reads.release)).state;
  if (!state.plan.ok) return [];
  const items: StudioStartsItem[] = [];
  for (const stage of waiting) {
    const listed = studioAudioUnitsOf(state, stage);
    if (listed.kind !== "ready") continue;
    for (const unit of listed.units) {
      if (!unit.current && studioAudioScratchOf(state, unit, listed.units) === null) items.push({ stageId: stage, operationClass: CLASS_OF[stage], subject: unit.key, quantity: 1, attempts: 1 });
    }
  }
  return items;
}

/** The review source of one version of a stage's audio reel, or null while its media or its inputs are not the current ones. */
export async function studioAudioReelReviewSource(rt: StudioRuntime, address: StudioAddress, version: number, stage: StudioAudioStage): Promise<StudioReviewSource | null> {
  if (rt.media === undefined) return null;
  const reel = await readStudioArtifact(rt.db, { ...address, artifactId: `reel/${stage}`, revision: version });
  if (reel === null || reel.revision.inputs === undefined || reel.revision.inputDigest === undefined) return null;
  const stored = await rt.media.store.stat(address, reel.revision.digest);
  if (stored === null || stored.digest !== reel.revision.digest || stored.mediaType !== "audio/mp4") return null;
  try {
    const plan = await studioReelPlan(rt, address, stage);
    return studioReelReviewSource(plan, { revision: reel.revision.revision, digest: reel.revision.digest, mediaType: stored.mediaType, inputs: reel.revision.inputs, inputDigest: reel.revision.inputDigest }, address, stage);
  } catch (error) {
    if (error instanceof StudioReelUnavailable) return null;
    throw error;
  }
}
