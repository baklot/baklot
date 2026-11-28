/**
 * Narration, Music and Sound effects as the person reads them (L-PROD 7.3): the stage's reel in the player with its track emphasized, and a
 * table with one row for each line, cue or scene saying what it is, how it was made and where it stands. The call region prices what a Send
 * back would start (3.6) from the same units the driver would make, so the line shown is the one admission quotes.
 */
import type { StudioReviewSource } from "../../../../core/src/studio/review-media.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import type { StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { STUDIO_KEPT_CUE, STUDIO_KEPT_LINE, studioAudioAnchorUnit, studioAudioFrontStep, studioAudioUnitsOf, type StudioAudioStage, type StudioAudioUnit } from "./production-audio-read.ts";
import { UNKNOWN_MAKER } from "./production-stage-support.ts";
import { StudioReelUnavailable, studioReelPlan, studioReelReviewSource } from "./reels.ts";
import { studioPlayerMade, type StudioReviewRuntime } from "./review-media.ts";
import { noteStates, readStageCalls, readStageNoteSends, readStageNotes, readStageNotesHead, readStageCallsHead } from "./stage-calls.ts";
import { generationNames, studioNothingMade, type StudioBlock, type StudioStageMade } from "./stage-view.ts";
import type { StudioStageContext, StudioStartsItem } from "./stages/generic.ts";
import { measurementReason } from "./check-words.ts";
import { readStudioProductionView } from "./controller.ts";
import { readStudioProductionChecks, type StudioShotCheck } from "./production-checks.ts";

const TRACK: Readonly<Record<StudioAudioStage, { readonly id: string; readonly title: string }>> = {
  voice: { id: "A1", title: "The narration" }, score: { id: "A2", title: "The music" }, sound: { id: "A3", title: "The sound effects" },
};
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
  const blocks: StudioBlock[] = [{ type: "table", head, rows }];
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

/**
 * What the call starts, as the cost-ceiling enumerator prices it: Accept starts nothing; Send back remakes the noted units, one try each.
 * Each unit is one admitted operation, and admission refuses an operation above its class cap, so the ceiling's quantity is the count of
 * operations (one per unit), never the characters or seconds the vendor bills by: those set the quote under the cap, not the bound over it.
 */
export async function studioAudioStartItems(ctx: StudioStageContext, stage: StudioAudioStage, call: "accept" | "send_back" | "choose"): Promise<readonly StudioStartsItem[]> {
  if (call !== "send_back") return [];
  const state = (await readStudioProductionView(ctx.rt.db, ctx.address, ctx.reads.release)).state;
  const listed = studioAudioUnitsOf(state, stage);
  if (listed.kind !== "ready" || !state.plan.ok) return [];
  const noted = await studioAudioNotedUnits(ctx, stage, listed.units, state.plan.plan);
  const operationClass = stage === "voice" ? "final-voice" : stage === "score" ? "score" : "sound-effect";
  return noted.map((): StudioStartsItem => ({ stageId: stage, operationClass, quantity: 1, attempts: 1 }));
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
