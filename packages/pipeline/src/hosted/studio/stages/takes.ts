/**
 * Takes (L-PROD 7.3): the takes reel in the player, and for each shot the take, what made it, whether it begins on its approved
 * still, and where its checks stand. Takes has no decision of its own: Accept and Send back are the stage's ordinary calls.
 */
import { readStudioArtifact } from "../artifact-store.ts";
import { readStudioProductionRead, type StudioProductionShotRead } from "../production-read.ts";
import { studioLipSyncHeldLines } from "../production-audio-read.ts";
import { failedWordsOf, heldLineOf, notedShotsOf, routeHoldLineOf, saysOf, takeNumberOf, takesReelReviewSource, UNKNOWN_MAKER } from "../production-stage-support.ts";
import { studioTakesAcceptStartItems, studioTakesSendBackStartItems } from "../production-starts.ts";
import { studioBoundShotStarts } from "../shot-starts.ts";
import { studioStartsOnStillWords, studioTakeMadeWithWords, studioTakeStateWords } from "../production-words.ts";
import { studioPlayerMade, type StudioReviewRuntime } from "../review-media.ts";
import { generationNames, studioNothingMade, type StudioBlock, type StudioStageMade } from "../stage-view.ts";
import { genericStage, type StudioStageContext, type StudioStageModule, type StudioStartsContext, type StudioStartsItem } from "./generic.ts";
import { studioAttemptHeld } from "../production-authority.ts";
import { stage as sourcesStage } from "./sources.ts";

const FRAME_MATCH = "technique-starts-on-still";
export const TAKES_BEING_MADE = "The takes are being put together for you to watch.";

/** What the Frame match instrument found for the shot's current take, or null while it has not looked. */
function frameMatchOf(item: StudioProductionShotRead): { readonly result: "pass" | "fail" | "held"; readonly levels: number | null } | null {
  const entry = item.checks.find((check) => check.check.instrument === FRAME_MATCH);
  if (entry === undefined) return null;
  const levels = entry.check.measured?.values["levels"];
  return { result: entry.check.result, levels: typeof levels === "number" ? levels : null };
}

async function rowOf(ctx: StudioStageContext, read: Awaited<ReturnType<typeof readStudioProductionRead>>, item: StudioProductionShotRead): Promise<readonly string[]> {
  const shotId = item.shot.id;
  const take = item.take.ok ? item.take : null;
  const n = take === null ? null : takeNumberOf(take.artifactId);
  let madeWith = "";
  if (take !== null) {
    const artifact = await readStudioArtifact(ctx.rt.db, { ...ctx.address, artifactId: take.artifactId });
    const generator = artifact?.revision.generator;
    const parent = artifact?.revision.inputs?.map((ref) => takeNumberOf(ref.artifactId)).find((value): value is number => value !== null) ?? null;
    madeWith = studioTakeMadeWithWords({
      transform: item.transform?.takeArtifactId === take.artifactId ? item.transform.kind : null,
      generation: generator === undefined ? null : generationNames(generator.provider, generator.model), fromTake: parent,
    });
  }
  return [
    shotId, n === null ? "" : `Take ${n} of ${item.attempts?.take.budget ?? 2}`, madeWith,
    take === null ? "" : studioStartsOnStillWords(frameMatchOf(item)),
    studioTakeStateWords({
      stillApproved: item.approvedStill !== null && "artifactId" in item.approvedStill, takeMade: take !== null, gate: item.gates.technical,
      exhausted: item.attempts?.take.exhausted === true, n, failedReason: failedWordsOf(item, "technical"), heldLine: heldLineOf(read, item, "technical"),
      heldStepLine: routeHoldLineOf(read, item, "take"),
    }),
  ];
}

async function made(ctx: StudioStageContext): Promise<StudioStageMade> {
  const read = await readStudioProductionRead(ctx.rt, ctx.address, ctx.reads);
  if (read.plan === null) return studioNothingMade();
  let heldTakes: Extract<StudioBlock, { type: "stills" }> | null = null;
  if ((read.view.run?.attempts ?? []).some((attempt) => attempt.kind === "take" && studioAttemptHeld(attempt))) {
    const sources = await sourcesStage.made(ctx);
    const stills = sources.kind === "table" ? sources.blocks.find((block) => block.type === "stills") : undefined;
    if (stills?.type === "stills") {
      const cards = stills.cards.filter((card) => card.retry?.stageId === "takes");
      if (cards.length > 0) heldTakes = { type: "stills", round: null, line: "Takes waiting to be tried again.", cards };
    }
  }
  if (heldTakes === null && !read.shots.some((item) => item.take.ok || routeHoldLineOf(read, item, "take") !== null)) return studioNothingMade();
  const madeBy = ctx.madeBy ?? UNKNOWN_MAKER;
  const says = saysOf(read);
  const lipSyncHeld = studioLipSyncHeldLines(ctx.rt, read);
  // With no take made, the table only explains holds: it lists no takes and says no take is being made.
  const taken = read.shots.filter((item) => item.take.ok);
  const takeList: StudioBlock[] = taken.length === 0 ? [] : [{ type: "list", items: taken.map((item) => `${item.shot.id}: ${says.get(item.shot.id) ?? ""}`) }];
  const making: StudioBlock[] = taken.length === 0 ? [] : [{ type: "read", text: TAKES_BEING_MADE }];
  const blocks: StudioBlock[] = [
    ...(heldTakes === null ? [] : [heldTakes]),
    ...lipSyncHeld.map((text): StudioBlock => ({ type: "read", text })),
    ...takeList,
    { type: "table", head: ["Shot", "Take", "Made with", "Starts on the still", "State"], rows: await Promise.all(read.shots.map((item) => rowOf(ctx, read, item))) },
  ];
  const media = "media" in ctx.rt && ctx.rt.media;
  if (ctx.primary === null || !media) return { kind: "table", madeBy, blocks: [...making, ...blocks] };
  const last = ctx.primary.revision.revision;
  const first = Math.max(1, last - 4);
  const player = await studioPlayerMade(ctx.rt as StudioReviewRuntime, ctx.address, {
    stageId: "takes", madeBy, title: "The takes", focus: "takes", versions: Array.from({ length: last - first + 1 }, (_, at) => first + at),
  });
  return { ...player, blocks };
}

/** What the call starts: Shot review's reads when an agent decides, or a take for each shot that carries a note. */
async function starts(ctx: StudioStartsContext, call: "accept" | "send_back" | "choose"): Promise<readonly StudioStartsItem[]> {
  if (call === "choose") return [];
  const read = await readStudioProductionRead(ctx.rt, ctx.address, ctx.reads);
  if (read.plan === null) return [];
  if (call === "accept") {
    const agentReviews = read.view.state.policy.gates.some((gate) => gate.station === "produce" && gate.unitKind === "shot" && gate.gate === "review" && gate.authorities.includes("agent"));
    return studioTakesAcceptStartItems({ agentReviews, shots: read.shots.map((item) => ({ shot: item.shot, hasTake: item.take.ok })) });
  }
  const noted = await notedShotsOf(ctx, "takes");
  return studioTakesSendBackStartItems({ shots: read.shots.map((item) => ({ shot: item.shot, noted: noted.has(item.shot.id), planned: noted.has(item.shot.id) ? studioBoundShotStarts(read, item.shot.id, { takeAttempts: 1 }) : undefined })) });
}

export const stage: StudioStageModule = {
  ...genericStage, made, starts,
  reviewSource: (rt, address, version) => takesReelReviewSource(rt, address, version, "takes"),
};
