/**
 * What the Sources, Takes and Shot review stage modules read from the engine to print their words (L-PROD 7.3): the open round,
 * who approved a still and when, why a check failed, which shot the person stopped. Each function reads state already loaded
 * by the production read; only the media, account and note lookups touch the database.
 */
import type { StudioReviewSource } from "../../../../core/src/studio/review-media.ts";
import type { StudioReviewDecision } from "../../../../core/src/studio/review.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { studioAnchorShot } from "./anchors.ts";
import { shotUnit, studioDigest, studioSubjectKey, type StudioRuntime } from "./contract.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import type { StudioProductionRead, StudioProductionShotRead } from "./production-read.ts";
import { StudioReelUnavailable, studioReelPlan, studioReelReviewSource } from "./reels.ts";
import { studioCurrentVersion, type StudioReviewState } from "./review.ts";
import { studioMediaRef } from "./media-store.ts";
import { noteStates, readStageCalls, readStageCallsHead, readStageNoteSends, readStageNotes, readStageNotesHead, type StageId, type StudioNoteState } from "./stage-calls.ts";
import { CHECK_WORDS, measurementReason } from "./check-words.ts";
import type { StudioMadeBy, StudioMediaRef } from "./stage-view.ts";
import { studioLastAttempt } from "./production-authority.ts";
import { studioRouteHoldWords } from "./production-words.ts";
import type { StudioStageContext } from "./stages/generic.ts";

export const UNKNOWN_MAKER: StudioMadeBy = { maker: { kind: "unknown", label: "Maker not recorded" }, at: null };

/** The day and month, the way the page prints them. The stage context carries no time zone, so it is UTC. */
export function dayMonthOf(iso: string): string {
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(iso));
}

/** A person as the page names them: `you`, their email, or `a person`. */
export async function personNameOf(ctx: Pick<StudioStageContext, "rt" | "person">, accountId: string): Promise<string> {
  if (accountId === ctx.person.accountId) return "you";
  const account = await ctx.rt.db.get<{ format: string; email: string }>(`studioAccounts/${accountId}`);
  return account?.format === "studio-account-v1" ? account.email : "a person";
}

/** A picture the production owns, as the page asks for it, or null when the artifact or its media is not there. */
export async function imageRefOf(ctx: StudioStageContext, stageId: StageId, artifactId: string): Promise<StudioMediaRef | null> {
  const snapshot = ctx.binding.artifacts.get(artifactId);
  if (snapshot === undefined || ctx.rt.media === undefined) return null;
  const media = await ctx.rt.media.store.stat(ctx.address, snapshot.digest);
  if (media === null || !media.mediaType.startsWith("image/")) return null;
  return studioMediaRef({ productionId: ctx.address.productionId, stageId, artifactId, revision: snapshot.revision, digest: snapshot.digest, kind: "image" });
}

export interface StudioOpenStillRound {
  readonly version: number;
  /** Its place among the production's still rounds, from 1. */
  readonly n: number;
  /** The shots it still waits on. */
  readonly shotIds: readonly string[];
}

/** The newest still round that still waits on a shot's still. */
export function openStillRoundOf(review: StudioReviewState): StudioOpenStillRound | null {
  const rounds = review.versions.filter((record) => record.version.stage === "still" && record.version.round !== undefined);
  for (let at = rounds.length - 1; at >= 0; at -= 1) {
    const record = rounds[at]!;
    const open = record.version.round!.items.filter((item) =>
      review.head?.current[studioSubjectKey("still", { kind: "shot", shotId: item.shotId })] === record.version.version
      && !record.decisions.some((decision) => decision.subject.kind === "shot" && decision.subject.shotId === item.shotId)).map((item) => item.shotId);
    if (open.length > 0) return { version: record.version.version, n: at + 1, shotIds: open };
  }
  return null;
}

/** The newest approval of a shot's still in any round of stills. */
export function stillApprovalOf(review: StudioReviewState, shotId: string): StudioReviewDecision | null {
  let latest: StudioReviewDecision | null = null;
  for (const record of review.versions) {
    if (record.version.stage !== "still") continue;
    for (const decision of record.decisions) {
      if (decision.decision !== "approve" || decision.subject.kind !== "shot" || decision.subject.shotId !== shotId) continue;
      if (latest === null || decision.committedSequence > latest.committedSequence) latest = decision;
    }
  }
  return latest;
}

/** The day the person stopped a shot, while the shot's newest escalation decision is the stop. */
export function stoppedOnOf(review: StudioReviewState, shotId: string): string | null {
  const decision = studioCurrentVersion(review, "escalation", { kind: "shot", shotId })?.decisions.at(-1);
  return decision?.outcome?.kind === "stop_shot" ? decision.createdAt : null;
}

function reasonsOf(item: StudioProductionShotRead, gate: string, result: "fail" | "held"): string | null {
  const words: string[] = [];
  for (const entry of item.checks) {
    if (entry.gate !== gate || entry.check.result !== result) continue;
    for (const reason of entry.check.reasons) words.push(measurementReason(reason, entry.check.measured?.values ?? {}) ?? reason);
  }
  return words.length === 0 ? null : words.join(" ");
}

/** The words of the checks that failed a shot's gate, or null when none recorded a reason. */
export function failedWordsOf(item: StudioProductionShotRead, gate: string): string | null {
  return reasonsOf(item, gate, "fail");
}

/** Why a shot's gate is held: the engine's wait, else the held checks' words. */
export function heldLineOf(read: StudioProductionRead, item: StudioProductionShotRead, gate: string): string | null {
  const waiting = read.view.evaluation?.units.find((unit) => unit.unit.id === shotUnit(item.shot.id).id)?.waiting[gate];
  return waiting ?? reasonsOf(item, gate, "held");
}

/** A held generation may carry only a closed route code, never a provider's error or admission detail. */
export function routeHoldLineOf(read: StudioProductionRead, item: StudioProductionShotRead, kind: "still" | "take"): string | null {
  if (read.view.run === null) return null;
  const last = studioLastAttempt(read.view.run, item.shot.id, kind)?.attempt;
  if (last?.outcome !== "held") return null;
  return studioRouteHoldWords((last as typeof last & { readonly routeHoldKind?: unknown }).routeHoldKind);
}

/** One line of What the checks found: the check's label, and what it found in words. */
export function checkLineOf(entry: StudioProductionShotRead["checks"][number]): string {
  const { instrument, check, result, reasons, measured } = entry.check;
  const label = CHECK_WORDS[instrument]?.labels[check] ?? check;
  if (result === "pass") return `${label}: Passed.`;
  const words = reasons.map((reason) => measurementReason(reason, measured?.values ?? {}) ?? reason).join(" ");
  const head = result === "fail" ? "Failed." : "Held.";
  return words === "" ? `${label}: ${head}` : `${label}: ${head} ${words}`;
}

/** The same ordinary notes used to construct and sign a send-back decision. */
export async function readStudioDecisionNotes(db: StudioReader, address: StudioAddress, stageId: StageId): Promise<readonly StudioNoteState[]> {
  const [noteHead, callHead] = await Promise.all([readStageNotesHead(db, address, stageId), readStageCallsHead(db, address, stageId)]);
  const [records, calls] = await Promise.all([readStageNotes(db, address, stageId, noteHead), readStageCalls(db, address, stageId, callHead)]);
  return noteStates(records.filter(({ note }) => note.target === undefined), await readStageNoteSends(db, address, stageId, calls));
}

/** Bind each open note's identity, anchor and exact text, in the order used in the signed decision. */
export function studioSendBackNotesDigest(notes: readonly StudioNoteState[]): string {
  return studioDigest(notes.filter(({ state }) => state === "open").map(({ note }) => ({ id: note.id, anchor: note.anchor, body: note.body })));
}

/** The shots a stage's open notes are pinned to. A note on part of a picture is an edit; any other pin asks for the whole again. */
export async function notedShotsOf(ctx: Pick<StudioStageContext, "rt" | "address">, stageId: StageId): Promise<ReadonlyMap<string, "region" | "whole">> {
  const notes = await readStudioDecisionNotes(ctx.rt.db, ctx.address, stageId);
  const shots = new Map<string, "region" | "whole">();
  for (const { note, state } of notes) {
    if (state !== "open" || note.anchor === null) continue;
    const shotId = studioAnchorShot(note.anchor);
    if (shotId === null) continue;
    if (note.anchor.kind === "region") {
      if (!shots.has(shotId)) shots.set(shotId, "region");
    } else shots.set(shotId, "whole");
  }
  return shots;
}

/** What each shot says: the lines of its voice, in order. A shot with no voice says nothing. */
export function saysOf(read: StudioProductionRead): ReadonlyMap<string, string> {
  const says = new Map<string, string>();
  for (const line of read.voiceLines) says.set(line.shotId, [says.get(line.shotId), line.text].filter((part): part is string => part !== undefined).join(" "));
  return says;
}

/** The take number in `take/<shot>/<n>`, or null for any other id. */
export function takeNumberOf(artifactId: string): number | null {
  const match = /^take\/[^/]+\/([1-9][0-9]*)$/.exec(artifactId);
  return match === null ? null : Number(match[1]);
}

/**
 * The review source of one version of the takes reel, for the stage that shows it. The reel is shown only with the exact media
 * revisions it was made from, so a version made from inputs that have since changed has no source: the player says it is gone.
 */
export async function takesReelReviewSource(rt: StudioRuntime, address: StudioAddress, version: number, stageId: "takes" | "shot-review"): Promise<StudioReviewSource | null> {
  if (rt.media === undefined) return null;
  const reel = await readStudioArtifact(rt.db, { ...address, artifactId: "reel/takes", revision: version });
  if (reel === null || reel.revision.inputs === undefined || reel.revision.inputDigest === undefined) return null;
  const stored = await rt.media.store.stat(address, reel.revision.digest);
  if (stored === null || stored.digest !== reel.revision.digest || stored.mediaType !== "video/mp4") return null;
  try {
    const plan = await studioReelPlan(rt, address, "takes");
    return studioReelReviewSource(plan, {
      revision: reel.revision.revision, digest: reel.revision.digest, mediaType: stored.mediaType,
      inputs: reel.revision.inputs, inputDigest: reel.revision.inputDigest,
    }, address, stageId);
  } catch (error) {
    if (error instanceof StudioReelUnavailable) return null;
    throw error;
  }
}
