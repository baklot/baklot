/**
 * Shot review (L-PROD 7.3 and 3.5): the takes reel in the player, and beside it, for the shot the person selects, what the shot has
 * to show and what the checks found. It decides one shot's escalation, or the round of takes, on its own handler.
 */
import { escalationDecision } from "../production-handlers.ts";
import { STUDIO_LIPSYNC_UNAVAILABLE, studioLipSyncHeldLines } from "../production-audio-read.ts";
import { readStudioProductionRead } from "../production-read.ts";
import { checkLineOf, failedWordsOf, heldLineOf, imageRefOf, notedShotsOf, dayMonthOf, stoppedOnOf, takesReelReviewSource, UNKNOWN_MAKER } from "../production-stage-support.ts";
import { studioEscalationStartItems, studioTakesSendBackStartItems } from "../production-starts.ts";
import { studioBoundShotStarts } from "../shot-starts.ts";
import { studioShotContractRows, studioShotReviewWords, studioTriesLine } from "../production-words.ts";
import { studioPlayerMade, type StudioReviewRuntime } from "../review-media.ts";
import { studioNothingMade, type StudioBlock, type StudioShotDetail, type StudioStageMade } from "../stage-view.ts";
import { genericStage, type StudioStageContext, type StudioStageModule, type StudioStartsContext, type StudioStartsItem } from "./generic.ts";
import { TAKES_BEING_MADE } from "./takes.ts";

const FIXED_CHOICES: Readonly<Record<string, true>> = { still_frame: true, stock: true, amend_contract: true, stop_shot: true };

async function made(ctx: StudioStageContext): Promise<StudioStageMade> {
  const read = await readStudioProductionRead(ctx.rt, ctx.address, ctx.reads);
  if (read.plan === null || !read.shots.some((item) => item.take.ok)) return studioNothingMade();
  const { plan } = read;
  const madeBy = ctx.madeBy ?? UNKNOWN_MAKER;
  const budget = read.view.state.policy.stillAttemptBudget;
  const lipSyncHeld = new Set(studioLipSyncHeldLines(ctx.rt, read).map((line) => line.slice(0, line.indexOf(":"))));
  const shots: StudioShotDetail[] = await Promise.all(read.shots.map(async (item): Promise<StudioShotDetail> => {
    const stopped = stoppedOnOf(read.view.review, item.shot.id);
    const words = studioShotReviewWords({
      gate: item.gates.review, takeMade: item.take.ok, exhausted: item.attempts?.escalation.required === true,
      heldLine: heldLineOf(read, item, "review"), failedWords: failedWordsOf(item, "review"), stoppedOn: stopped === null ? null : dayMonthOf(stopped),
    });
    return {
      shotId: item.shot.id,
      still: item.approvedStill !== null && "artifactId" in item.approvedStill ? await imageRefOf(ctx, "sources", item.approvedStill.artifactId) : null,
      contract: studioShotContractRows(item.shot, plan),
      checks: [...(lipSyncHeld.has(item.shot.id) ? [STUDIO_LIPSYNC_UNAVAILABLE] : []), ...item.checks.map(checkLineOf)], read: null, ...words,
      tries: studioTriesLine(item.attempts?.take.used ?? 0, item.attempts?.take.budget ?? budget),
    };
  }));
  const blocks: StudioBlock[] = [...studioLipSyncHeldLines(ctx.rt, read).map((text): StudioBlock => ({ type: "read", text })), { type: "shot-details", shots }];
  const reel = ctx.binding.artifacts.get("reel/takes");
  const media = "media" in ctx.rt && ctx.rt.media;
  if (reel === undefined || !media) return { kind: "table", madeBy, blocks: [{ type: "read", text: TAKES_BEING_MADE }, ...blocks] };
  const last = reel.revision;
  const player = await studioPlayerMade(ctx.rt as StudioReviewRuntime, ctx.address, {
    stageId: "shot-review", madeBy, title: "The takes", focus: "picture", shotDetails: true, versions: last > 1 ? [last - 1, last] : [last],
  });
  return { ...player, blocks };
}

/** What the call starts: a take for each shot that carries a note in the round, or one more take or still on a model's choice. */
async function starts(ctx: StudioStartsContext, call: "accept" | "send_back" | "choose", choice: string | null): Promise<readonly StudioStartsItem[]> {
  const read = await readStudioProductionRead(ctx.rt, ctx.address, ctx.reads);
  if (read.plan === null) return [];
  if (call === "accept") return [];
  if (call === "send_back") {
    const noted = await notedShotsOf(ctx, "shot-review");
    return studioTakesSendBackStartItems({ shots: read.shots.map((item) => ({ shot: item.shot, noted: noted.has(item.shot.id), planned: noted.has(item.shot.id) ? studioBoundShotStarts(read, item.shot.id, { takeAttempts: 1 }) : undefined })) });
  }
  const owed = read.shots.find((item) => item.attempts?.escalation.required === true);
  if (owed === undefined || choice === null) return [];
  const model = !Object.hasOwn(FIXED_CHOICES, choice);
  return studioEscalationStartItems({ shot: owed.shot, context: owed.attempts!.escalation.stage ?? "take", model,
    planned: model && owed.shot.stillSource === "generated" ? studioBoundShotStarts(read, owed.shot.id, { stillAttemptsRemaining: 2, takeAttempts: 2 }) : undefined });
}

export const stage: StudioStageModule = {
  ...genericStage, made, starts,
  /** Read when asked: production-handlers reaches this registry through the stage view, so it may still be loading when this module runs. */
  get decision() { return escalationDecision; },
  reviewSource: (rt, address, version) => takesReelReviewSource(rt, address, version, "shot-review"),
};
