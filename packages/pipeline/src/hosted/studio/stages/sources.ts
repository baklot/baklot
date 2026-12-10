/**
 * Sources (L-PROD 7.3): the stills of the film, one card to a shot, in the round a person accepts or sends back, and the ledger of
 * every file the film is made from. The still decision is the stage's handler; the driver opens the round.
 */
import { validateStudioSourceLedger } from "../../../../../core/src/studio/source-ledger.ts";
import { hostedProductionPath } from "../../production-state.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { studioApprovedShotStudy } from "../graph.ts";
import { stillDecision } from "../production-handlers.ts";
import { readStudioProductionRead } from "../production-read.ts";
import { readStudioRendererWait } from "../renderer-wait.ts";
import { dayMonthOf, failedWordsOf, heldLineOf, imageRefOf, notedShotsOf, openStillRoundOf, personNameOf, routeHoldLineOf, saysOf, stillApprovalOf, UNKNOWN_MAKER } from "../production-stage-support.ts";
import { studioRetryOffer } from "../production-authority.ts";
import { studioRetryBlock } from "../retry-prerequisites.ts";
// production-price reaches the stage view and the starts, which load the stage modules: it is loaded where it is used.
import { studioSourcesStartItems } from "../production-starts.ts";
import { studioBoundShotStarts } from "../shot-starts.ts";
import { studioShotContractRows, studioShotStudyHoldWords, studioStillCardWords, studioStillSourceWords, studioStillsLine, studioTriesLine } from "../production-words.ts";
import { studioNothingMade, type StudioBlock, type StudioStageMade, type StudioStillCard } from "../stage-view.ts";
import { genericStage, type StudioStageContext, type StudioStageModule, type StudioStartsContext, type StudioStartsItem } from "./generic.ts";

async function ledgerOf(ctx: StudioStageContext) {
  const stored = await ctx.rt.db.get<unknown>(`${hostedProductionPath(ctx.address.accountId, ctx.address.productionId)}/sourceLedger/current`);
  if (stored === null) return null;
  const checked = validateStudioSourceLedger(stored);
  if (!checked.valid) throw new StateValueIntegrityError("the source ledger does not match its schema");
  return checked.value;
}

async function made(ctx: StudioStageContext): Promise<StudioStageMade> {
  const [read, rendererWaits] = await Promise.all([
    readStudioProductionRead(ctx.rt, ctx.address, ctx.reads), readStudioRendererWait(ctx.rt.db, ctx.address),
  ]);
  if (read.plan === null) return studioNothingMade();
  const { plan } = read;
  const review = read.view.review;
  const round = openStillRoundOf(review);
  const says = saysOf(read);
  const budget = read.view.state.policy.stillAttemptBudget;
  const studyOf = new Map(read.shots.map(({ shot }) => [shot.id, studioApprovedShotStudy(read.view, shot.id)]));
  const stillRendererHeld = new Set(rendererWaits.filter(({ artifact }) => artifact === "shot-still").map(({ shotId }) => shotId));
  const cards: StudioStillCard[] = await Promise.all(read.shots.map(async (item): Promise<StudioStillCard> => {
    const shotId = item.shot.id;
    const stillId = item.still.ok ? item.still.artifactId : null;
    const study = studyOf.get(shotId)!;
    const approval = item.gates.still === "passed" ? stillApprovalOf(review, shotId) : null;
    const earlier: StudioStillCard["earlier"][number][] = [];
    for (const reject of item.attempts?.still.rejects ?? []) {
      const judged = review.versions.find((record) => record.version.version === reject.version)?.state.candidates?.[shotId];
      const decision = item.decisions.find((entry) => entry.id === reject.decisionId);
      if (judged === undefined || judged === stillId || decision === undefined) continue;
      const still = await imageRefOf(ctx, "sources", judged);
      if (still !== null) earlier.push({ still, reason: reject.reason, date: dayMonthOf(decision.createdAt) });
    }
    // A step that ended held started nothing and charged no try: only a person's Try again starts it again, named by the hold and by the inputs it would run under. An approved shot's first take is held, never its still.
    const approved = item.gates.still === "passed";
    const retryKind = approved ? "take" : "still";
    const offer = read.view.run === null || studioRetryBlock(read.view, shotId, retryKind, study) !== null ? null
      : studioRetryOffer(read.view.run, shotId, retryKind, item.attempts?.[retryKind].inputDigest ?? null);
    const priced = offer === null ? null : await (await import("../production-price.ts")).studioRetryHeldPrice(ctx.rt, ctx.address, read, shotId, retryKind, offer.retryId);
    // The amount stays on the server: the card shows the line and names the digest the press binds.
    const retry = offer === null || priced === null ? null : { ...offer, price: priced.kind === "priced" ? { kind: "priced" as const, line: priced.line, digest: priced.digest } : priced };
    const heldStudy = !study.ok && stillId === null;
    const words = heldStudy ? {
      stamp: study.reason === "board_unapproved" ? "pending" as const : "held" as const,
      word: study.reason === "board_unapproved" ? "Waits for Storyboard" : "Held",
      line: studioShotStudyHoldWords(study.reason),
    } : stillId === null && stillRendererHeld.has(shotId)
      ? { stamp: "held" as const, word: "Held", line: "The still renderer is unavailable." } : studioStillCardWords({
      gate: item.gates.still, stillMade: stillId !== null,
      approvedBy: approval === null ? null : await personNameOf(ctx, approval.actor.accountId),
      approvedOn: approval === null ? null : dayMonthOf(approval.createdAt),
      round: round !== null && round.shotIds.includes(shotId) ? round.n : null,
      exhausted: item.attempts?.escalation.required === true,
      heldLine: heldLineOf(read, item, "still"), failedWords: failedWordsOf(item, "still"),
      heldStepLine: retry === null ? null : routeHoldLineOf(read, item, retryKind),
      heldStep: retry === null ? null : approved ? "take" : "still",
    });
    return {
      shotId, says: says.get(shotId) ?? "",
      still: stillId === null ? null : await imageRefOf(ctx, "sources", stillId),
      sketch: study.ok ? await imageRefOf(ctx, "storyboard", study.study.artifactId) : null,
      contract: studioShotContractRows(item.shot, plan),
      source: studioStillSourceWords(item.shot.stillSource), ...words,
      tries: studioTriesLine(item.attempts?.still.used ?? 0, item.attempts?.still.budget ?? budget), earlier, retry,
    };
  }));
  const open = round === null ? null : { n: round.n, count: round.shotIds.length };
  const blocks: StudioBlock[] = [{
    type: "stills",
    round: round === null ? null : { version: round.version, line: `Round ${round.n}: ${round.shotIds.length} stills.` },
    line: open === null && cards.length > 0 && cards.every((card) => card.still === null && !studyOf.get(card.shotId)!.ok)
      ? "The stills wait for their approved sketches." : studioStillsLine({
      round: open, done: read.shots.filter((item) => item.still.ok && item.still.current).length, total: read.shots.length,
      allApproved: read.shots.length > 0 && read.shots.every((item) => item.gates.still === "passed"),
    }),
    cards,
  }];
  const ledger = await ledgerOf(ctx);
  if (ledger !== null) {
    const bad = ledger.files.filter((file) => !file.matched).length;
    blocks.push(
      { type: "heading", text: "Every file the film is made from" },
      { type: "table", head: ["What", "How many", "Made with"], rows: ledger.rows.map((row) => [row.what, String(row.count), row.madeWith.join("; ")]) },
      { type: "rows", rows: [["Digest check", bad === 0 ? `${ledger.files.length} media files, each matching its digest.` : `${bad} of ${ledger.files.length} media files do not match their digest.`]] },
    );
  }
  return { kind: "table", madeBy: ctx.madeBy ?? UNKNOWN_MAKER, blocks };
}

/** What the round's call starts: the takes the accepted stills let begin, or the stills sent back. */
async function starts(ctx: StudioStartsContext, call: "accept" | "send_back" | "choose"): Promise<readonly StudioStartsItem[]> {
  if (call === "choose") return [];
  const read = await readStudioProductionRead(ctx.rt, ctx.address, ctx.reads);
  const round = openStillRoundOf(read.view.review);
  if (read.plan === null || round === null) return [];
  const noted = await notedShotsOf(ctx, "sources");
  if (call === "accept" && round.shotIds.some((shotId) => noted.has(shotId))) return [];
  const shots = read.shots.filter((item) => round.shotIds.includes(item.shot.id)).map((item) => {
    const note = noted.get(item.shot.id);
    const left = (item.attempts?.still.budget ?? read.view.state.policy.stillAttemptBudget) - (item.attempts?.still.used ?? 0) - (note === undefined ? 0 : 1);
    const hasPassedTake = item.take.ok && item.take.current && item.gates.technical === "passed";
    return {
      shot: item.shot, hasPassedTake,
      stillAttemptsRemaining: Math.max(0, left), note: note === undefined ? null : note === "region" ? "region" as const : "still" as const,
      planned: (note === undefined ? !hasPassedTake : left > 0) ? studioBoundShotStarts(read, item.shot.id, { stillAttemptsRemaining: Math.max(0, left) }) : undefined,
    };
  });
  return studioSourcesStartItems({ call, shots });
}

export const stage: StudioStageModule = {
  ...genericStage, made, starts,
  /** Read when asked: production-handlers reaches this registry through the stage view, so it may still be loading when this module runs. */
  get decision() { return stillDecision; },
};
