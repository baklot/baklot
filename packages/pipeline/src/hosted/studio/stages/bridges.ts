import { validateProductionPlanV3, type ProductionPlanV3 } from "../../../../../core/src/production-plan-v3.ts";
import { validateStoredTransitionIntent } from "../../../../../core/src/studio/documents/transition-intent.ts";
import type { StudioReviewSource } from "../../../../../core/src/studio/review-media.ts";
import type { StateDatabase } from "../../production-state.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import type { StudioAddress } from "../controller-core.ts";
import { studioPassageSegments, type StudioArtifactSnapshot } from "../contract.ts";
import { studioArtifactCurrency } from "../graph.ts";
import { loadStudioBindingState, readStudioProductionView, type StudioProductionView } from "../controller.ts";
import { studioJoinNeedsHuman, studioJoinReviewMarkers } from "../joins/gate-actions.ts";
import { readStageBinding, readStageCalls, readStageCallsHead } from "../stage-calls.ts";
import { stageCallState } from "../stage-call-state.ts";
import { studioJoinRepairs, studioTransitionsRole } from "../joins/applicability.ts";
import { STUDIO_BRIDGE_HELD_LINE } from "../joins/bridges.ts";
import { studioJoinLine, studioJoinsOf, studioPassageLine, studioPlanJoinLabel, type StudioJoin } from "../joins/joins.ts";
import { checkJoinCandidate, joinAgentContext } from "../joins/join-sheet.ts";
import { UNKNOWN_MAKER } from "../production-stage-support.ts";
import { studioPlayerMade, type StudioReviewRuntime } from "../review-media.ts";
import { readStudioProductionFrame, readStudioStageView, studioNothingMade, type StudioBlock } from "../stage-view.ts";
import type { StudioPerson, StudioRuntime } from "../contract.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import type { StudioReads } from "../views.ts";
import { stage as animaticStage } from "./animatic.ts";
import { genericStage, type StudioStageContext, type StudioStageModule } from "./generic.ts";

/** The most joins a review source may declare (the source schema's own bound). Past it the source declares none and the player finds each cut itself. */
const MAX_DECLARED_JOINS = 200;
const TEXT = 500;
/** Where a cut with no joins stands. `null` before a first cut is made. Only `open` and `passkey` name Cut review, the one route a join can be requested by. */
type JoinlessCut = "open" | "passkey" | "locked" | "other";
function noJoinsLine(cut: JoinlessCut | null): string {
 if (cut === null) return "No joins yet. First cut uses straight cuts unless you make Transitions first.";
 if (cut === "open") return "First cut was made with straight cuts. Pin a note on Cut review and send it back to request a dissolve.";
 if (cut === "passkey") return "First cut was made with straight cuts. Add a passkey in Cut review first, then pin a note there and send the cut back to request a dissolve.";
 if (cut === "locked") return "First cut was made with straight cuts, and the picture is locked.";
 return "First cut was made with straight cuts.";
}
/**
 * Read the owner's selected Cut review, including its decision and player readiness, before offering its Send back route. With the owner's real
 * passkey setting: ready and a passkey is `open`; ready apart from the passkey is `passkey`; anything else offers no route.
 */
async function joinlessCut(rt: StudioRuntime, address: StudioAddress, reads: StudioReads, hasTimeline: boolean, hasPasskey: boolean): Promise<JoinlessCut | null> {
 if (!hasTimeline) return null;
 const owner: StudioPerson = { kind: "person", accountId: address.accountId };
 const options = { reads, hasPasskey, timeZone: "UTC" };
 const stages = (await readStudioProductionFrame(rt, address, owner, options)).phases.flatMap((phase) => phase.stages);
 const cut = stages.find((stage) => stage.id === "cut");
 const review = stages.find((stage) => stage.id === "cut-review");
 if (review?.stamp === "passed") return "locked";
 if (cut?.word !== "Accepted") return "other";
 const route = async (withPasskey: boolean) => {
  const selected = await readStudioStageView(rt, address, owner, "cut-review", { ...options, hasPasskey: withPasskey });
  return selected.call.kind === "decide" && selected.call.sendBack.enabled;
 };
 if (await route(hasPasskey)) return "open";
 return !hasPasskey && await route(true) ? "passkey" : "other";
}
const clip = (value: string): string => [...value].slice(0, TEXT).join("");

/**
 * The words for one cut of the animatic, `{before} to {after}: {how}`, from the join object the production holds for that pair. A pair inside
 * a passage names its passage; a pair with no join written yet is named alone. With no plan to read, no handle shortfall is claimed.
 */
function joinLabel(before: string, after: string, plan: ProductionPlanV3 | null, artifacts: ReadonlyMap<string, StudioArtifactSnapshot>): string {
  if (plan !== null) {
    const passage = plan.passages.find((item) => item.segments.some((segment, index) => segment === before && item.segments[index + 1] === after));
    if (passage !== undefined) return `${before} to ${after}: inside passage ${passage.id}`;
  }
  const join = plan === null ? null : studioJoinsOf(plan, artifacts).joins.find((item) => item.from === before && item.to === after) ?? null;
  if (join !== null) return studioPlanJoinLabel(join, plan);
  // Without the plan only a working intent can be read, and only its own words are claimed.
  const intent = plan === null ? workingJoin(before, after, artifacts) : null;
  return intent === null ? `${before} to ${after}` : studioPlanJoinLabel(intent, null);
}

/** The working join between two shots when no plan is there to pair the shots, or null when none is written or it does not validate. */
function workingJoin(before: string, after: string, artifacts: ReadonlyMap<string, StudioArtifactSnapshot>): StudioJoin | null {
  const checked = validateStoredTransitionIntent(artifacts.get(`transition-intent/${before}~${after}`)?.content);
  return checked.valid ? { kind: "intent", from: before, to: after, document: checked.value } : null;
}

/**
 * The cut points of an animatic's picture, declared on its review source so the review copy cuts a window around each one and the player
 * loops it (L-IJ 3.2): a join is the frame the next shot starts on, and its words come from the join objects, not from the two item names.
 */
export function studioAnimaticJoins(source: StudioReviewSource, plan: ProductionPlanV3 | null, artifacts: ReadonlyMap<string, StudioArtifactSnapshot>): StudioReviewSource["joins"] {
  const track = source.tracks.find((item) => item.kind === "Video");
  if (track === undefined) return [];
  const items = [...track.items].sort((a, b) => a.start - b.start);
  const joins: NonNullable<StudioReviewSource["joins"]> = [];
  for (let index = 1; index < items.length; index++) {
    const before = items[index - 1]!, after = items[index]!;
    if (before.start + before.duration !== after.start) continue;
    joins.push({ at: after.start, before: clip(before.id), after: clip(after.id), label: clip(joinLabel(before.id, after.id, plan, artifacts)) });
  }
  return joins.length > MAX_DECLARED_JOINS ? null : joins;
}

/**
 * What a given animatic's joins are labelled from: the plan and working intents it records as inputs, never the production's current
 * documents. A missing or mismatched input contributes no label; older revisions without intent inputs claim no intent words.
 */
export async function studioAnimaticJoinsInputs(db: StateDatabase, address: StudioAddress, version: number): Promise<{ readonly plan: ProductionPlanV3 | null; readonly artifacts: ReadonlyMap<string, StudioArtifactSnapshot> }> {
  const animatic = await readStudioArtifact(db, { ...address, artifactId: "animatic", revision: version });
  if (animatic === null) return { plan: null, artifacts: new Map() };
  const planRef = animatic.revision.inputs?.find((ref) => ref.artifactId === "production-plan");
  const recorded = planRef === undefined ? null : await readStudioArtifact(db, { ...address, artifactId: "production-plan", revision: planRef.revision });
  const checked = recorded === null || recorded.revision.digest !== planRef?.digest ? null : validateProductionPlanV3(recorded.content);
  const plan = checked !== null && checked.valid && checked.plan !== undefined ? checked.plan : null;
  const artifacts = new Map<string, StudioArtifactSnapshot>();
  for (const ref of animatic.revision.inputs ?? []) {
    if (!ref.artifactId.startsWith("transition-intent/")) continue;
    const read = await readStudioArtifact(db, { ...address, artifactId: ref.artifactId, revision: ref.revision });
    if (read === null || read.revision.type !== "transition-intent" || read.revision.digest !== ref.digest) continue;
    artifacts.set(ref.artifactId, { artifactId: ref.artifactId, type: "transition-intent", revision: ref.revision, digest: ref.digest, content: read.content, inputDigest: null });
  }
  return { plan, artifacts };
}

/** The reel must contain every accepted take the measured joins bind, not just be a playable earlier reel. */
async function joinReviewReel(ctx: StudioStageContext, view: StudioProductionView) {
  if (ctx.madeBy === null || !ctx.binding.plan.ok) return null;
  const reel = ctx.binding.artifacts.get("reel/takes");
  if (reel === undefined || !studioArtifactCurrency(ctx.binding, "reel/takes").current || !ctx.rt.media) return null;
  const stored = await readStudioArtifact(ctx.rt.db, { ...ctx.address, artifactId: "reel/takes", revision: reel.revision });
  if (stored === null || stored.revision.digest !== reel.digest || !stored.revision.inputs) return null;
  const markers = new Set(studioJoinReviewMarkers(view).map((marker) => marker.id));
  if (markers.size === 0) return null;
  for (const { unit } of view.evaluation?.units ?? []) {
    if (!markers.has(`join-review/${unit.id}`)) continue;
    const shots = unit.kind === "passage" ? studioPassageSegments(view.state, unit.params["id"] ?? "")
      : unit.kind === "bridge" ? [unit.params["from"], unit.params["to"]] : null;
    if (shots === null || shots.some((shot) => shot === undefined)) return null;
    for (const shot of shots) {
      const accepted = view.state.qualified?.get("accepted")?.get(`shot/${shot}`);
      if (!accepted || !("digest" in accepted) || !stored.revision.inputs.some((input) =>
        input.artifactId === accepted.artifactId && input.digest === accepted.digest)) return null;
    }
    if (unit.kind === "bridge" && !stored.revision.inputs.some((input) =>
      input.artifactId.startsWith(`bridge-take/${unit.params["from"]}~${unit.params["to"]}/`))) return null;
  }
  const made = await studioPlayerMade(ctx.rt as StudioReviewRuntime, ctx.address, {
    stageId: "takes", madeBy: ctx.madeBy, title: "The takes", focus: "picture", versions: [reel.revision],
  });
  return made.player.state === "ready" ? made : null;
}

/**
 * Whether an Accept written now needs the takes reel to have played. A measured join the owner must decide needs it. So does one whose
 * review stands only on an earlier accept that a Send back opened a revision of (the lock it keeps does not replay the reel, a new Accept
 * does): the bound join markers say a measured join is at stake, and no accept is current on this binding.
 */
async function joinReviewNeedsReel(ctx: StudioStageContext, view: StudioProductionView): Promise<boolean> {
  if (studioJoinNeedsHuman(view)) return true;
  if (studioJoinReviewMarkers(view).length === 0) return false;
  const { binding } = await readStageBinding(ctx.rt.db, ctx.address, ctx.definition, ctx.reads.release);
  const calls = await readStageCalls(ctx.rt.db, ctx.address, "bridges", await readStageCallsHead(ctx.rt.db, ctx.address, "bridges"));
  return stageCallState(calls, binding.digest)?.call !== "accept";
}

/**
 * Transitions (L-IJ 3.2). The page lists every join in plain words, plan order: how the picture hands over, the sound across it, any
 * neighbour with too little footage to spare, and why. A passage is listed under Passages. A generated bridge is listed as held, and a
 * read says why the studio does not make one. Once the animatic exists the page plays it in the timeline player with a window around every
 * cut: the person selects a join, loops it with its sound, and plays it beside the version before.
 */
export const stage: StudioStageModule = {
  ...genericStage,
  reviewSourceStateOnly: true,
  confirmsHostedPrice: true,
  makesFromMediaFacts: true,
  agentContext: joinAgentContext,
  checkCandidate: checkJoinCandidate,
  waitingLine(ctx) {
    if (studioTransitionsRole(ctx.binding) !== "no_joins") return null;
    // With a timeline, canMake names the cut's state, which needs the production frame this hook cannot await.
    return ctx.binding.artifacts.has("timeline") ? null : noJoinsLine(null);
  },
  async canMake(rt, address, options) {
    const state = await loadStudioBindingState(rt.db, address, rt.release ?? null);
    const role = studioTransitionsRole(state);
    if (role === "not_applicable") return { ok: false, line: "Not needed. This film has one shot, so there is nothing to join.", links: [] };
    if (role === "no_joins" && state.artifacts.has("timeline")) {
      const cut = await joinlessCut(rt, address, { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: [] }, true, options?.hasPasskey ?? true);
      return { ok: false, line: noJoinsLine(cut), links: [] };
    }
    const repair = studioJoinRepairs(state)[0];
    if (repair !== undefined) return { ok: false, line: `${repair.words} (join_needs_repair:${repair.joinId})`, links: [] };
    return { ok: true };
  },
  async reviewSource(rt, address, version, stageId, stat) {
    if (stageId !== "bridges") return null;
    const source = await animaticStage.reviewSource!(rt, address, version, "animatic", stat);
    if (source === null) return null;
    const { plan, artifacts } = await studioAnimaticJoinsInputs(rt.db, address, version);
    const joins = studioAnimaticJoins(source, plan, artifacts);
    return { ...source, stageId: "bridges", title: "The animatic", joins };
  },
  async callReadiness(ctx, made) {
    // The view reads the release the call binds. The hosted runtime sets no release override, so `ctx.rt.release` is null there.
    const view = await readStudioProductionView(ctx.rt.db, ctx.address, ctx.reads.release);
    if (!await joinReviewNeedsReel(ctx, view)) return { ready: true };
    // The takes player the page shows is the one read: the copy cannot finish between the document and the readiness. The write carries its exact fence.
    if (made.kind === "player" && made.player.stageId === "takes" && made.player.state === "ready") return { ready: true, requiresPlayer: "takes" };
    return { ready: false, line: "The takes reel is not ready to play. Wait for the accepted takes before reviewing the join." };
  },
  async made(ctx) {
    if (studioTransitionsRole(ctx.binding) === "no_joins") {
      const hasTimeline = ctx.binding.artifacts.has("timeline");
      return { kind: "nothing", text: noJoinsLine(await joinlessCut(ctx.rt, ctx.address, ctx.reads, hasTimeline, ctx.hasPasskey ?? true)) };
    }
    if (ctx.madeBy === null || !ctx.binding.plan.ok) return studioNothingMade();
    const plan = ctx.binding.plan.plan;
    const { joins, replaced } = studioJoinsOf(plan, ctx.binding.artifacts);
    const blocks: StudioBlock[] = [];
    if (joins.length > 0) blocks.push({ type: "list", items: joins.map((join) =>
      join.kind === "contract" && join.document.method === "generated_bridge"
        ? `${join.from} to ${join.to} asks for a generated bridge, which the studio does not make yet. Write a note asking for a cut or a dissolve and Send back.`
        : studioJoinLine(join, plan)) });
    const repairs = studioJoinRepairs(ctx.binding);
    if (repairs.length > 0) blocks.push({ type: "list", items: repairs.map((repair) => repair.words) });
    if (replaced.length > 0) blocks.push({ type: "read", text: `A contract transition replaces the working join${replaced.length === 1 ? "" : "s"} ${replaced.map((item) => item.id).join(", ")}.` });
    if (plan.passages.length > 0) blocks.push({ type: "heading", text: "Passages" }, { type: "list", items: plan.passages.map((passage) => studioPassageLine(passage)) });
    if (plan.passages.some((passage) => passage.segments.some((shot) => {
      const accepted = ctx.binding.qualified?.get("accepted")?.get(`shot/${shot}`);
      return accepted === undefined || !("digest" in accepted);
    }))) blocks.push({ type: "read", text: "A passage waits for its accepted takes before its join can be reviewed." });
    const heldBridge = joins.some((join) => join.kind === "contract" && join.document.method === "generated_bridge");
    if (plan.passages.some((passage) => passage.construction === "bridged")) {
      blocks.push({ type: "read", text: STUDIO_BRIDGE_HELD_LINE });
    }
    if (plan.passages.length > 0 || heldBridge) {
      const view = await readStudioProductionView(ctx.rt.db, ctx.address, ctx.reads.release);
      if (await joinReviewNeedsReel(ctx, view)) {
        blocks.push({ type: "read", text: "The join needs your review." });
        const made = await joinReviewReel(ctx, view);
        if (made !== null) return { ...made, blocks };
        blocks.push({ type: "read", text: "The takes reel is not ready to play. Wait for the accepted takes before reviewing the join." });
        return { kind: "document", madeBy: ctx.madeBy, blocks };
      }
    }
    const animatic = ctx.binding.artifacts.get("animatic");
    if (animatic === undefined || !("media" in ctx.rt) || !ctx.rt.media) {
      if (joins.length === 0 && plan.passages.length === 0) return studioNothingMade();
      return { kind: "document", madeBy: ctx.madeBy, blocks };
    }
    if (!studioArtifactCurrency(ctx.binding, "animatic").current) blocks.push({ type: "read", text: "The player shows an animatic made before something it was made from changed." });
    const count = Math.min(animatic.revision, 5);
    const versions = Array.from({ length: count }, (_, index) => animatic.revision - count + index + 1);
    const made = await studioPlayerMade(ctx.rt as StudioReviewRuntime, ctx.address, {
      stageId: "bridges", madeBy: ctx.madeBy ?? UNKNOWN_MAKER, title: "The animatic", focus: "picture", versions,
    });
    return { ...made, blocks };
  },
};
