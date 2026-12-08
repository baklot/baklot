import { localIdSchema, type ArtifactRef } from "../../../../core/src/studio/common.ts";
import { validateConstraints } from "../../../../core/src/studio/documents/constraints.ts";
import { validateShotContract, type ShotContract } from "../../../../core/src/studio/documents/shot-contract.ts";
import type { WorkflowStatus } from "../workflow-graph.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import { shotUnit, studioDigest, type StudioAttempt, type StudioMediaActionPayload, type StudioRuntime } from "./contract.ts";
import { gateStatusOf, type StudioProductionView } from "./controller.ts";
import { outstandingStudioActions, type StudioAddress } from "./controller-core.ts";
import { studioArtifactCurrency, studioArtifactInputDigest, studioApprovedShotStudy } from "./graph.ts";
import { CHECK_WORDS } from "./check-words.ts";
import { studioMediaRef } from "./media-store.ts";
import { STUDIO_GENERATE_ACTION_KIND, STUDIO_MEDIA_ACTION_FORMAT, STUDIO_MEDIA_ACTION_KIND } from "./kind.ts";
import { studioAttemptHeld, studioLastAttempt, studioRetryOffer } from "./production-authority.ts";
import { studioRetryBlock } from "./retry-prerequisites.ts";
import { studioShotAttempts } from "./attempts.ts";
import { readStudioProductionChecks } from "./production-checks.ts";
import { openStillRoundOf, stoppedOnOf } from "./production-stage-support.ts";
import { studioRouteHoldWords, studioShotContractRows, studioShotPhaseWords, studioShotStudyHoldWords, type StudioShotPhaseWords } from "./production-words.ts";
import { studioCurrentVersion, studioEligibility } from "./review.ts";
import { studioShotDesignForecast, studioShotElementOffer, type StudioShotDesignForecast, type StudioShotElementOffer, type StudioShotForecastRow } from "./shot-elements.ts";
import { loadStudioShotElementRegistry } from "./shot-element-registry.ts";
import { readStudioRendererWait } from "./renderer-wait.ts";
import { studioGreenlightView } from "./greenlight.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { readStudioProductionLibraryMedia } from "./production-library.ts";
import { studioMoney, type StageId, type StageLink, type StageStamp, type StudioMediaRef, type StudioStageStatus } from "./stage-view.ts";

export type { ShotPhaseState } from "./production-words.ts";
export type StudioShotFilter = "all" | "waiting";
type ShotSource = "generated" | "your clip" | "capture" | "composite";
const SOURCE_WORDS: Record<ShotContract["performance"]["source"]["kind"], ShotSource> = { generated: "generated", source_excerpt: "your clip", ui_capture: "capture", composite: "composite" };
const SHOT_LIST = { id: "shot-plan", label: "Shot list" } as const;
const BOARD = { id: "storyboard", label: "Storyboard" } as const;
const SOURCES = { id: "sources", label: "Sources" } as const;
const TAKES = { id: "takes", label: "Takes" } as const;
const REVIEW = { id: "shot-review", label: "Shot review" } as const;
const OWNER = { kind: "owner" } as const;

export interface StudioShotPhase extends StudioShotPhaseWords {
 readonly element: string;
 readonly label: string;
 readonly kind: "fixed" | "chosen" | "picture";
 readonly thumb: StudioMediaRef | null;
 readonly reason: string | null;
 readonly price: { readonly line: string; readonly maximumMicros: number | null } | null;
 readonly stage: StageLink;
 readonly waiting: { readonly what: "approve" | "try_again"; readonly label: string; readonly href: string } | null;
}

type Point = readonly [number, number];
export interface StudioShotFloorPlan {
 readonly subjects: readonly { readonly id: string; readonly label: string; readonly at: Point; readonly path?: readonly { readonly atFrame: number; readonly to: Point }[] }[];
 readonly camera: { readonly at: Point; readonly to?: Point };
 readonly axis: { readonly a: string; readonly b: string; readonly side: "left" | "right" } | null;
 readonly crossesLine: boolean;
}
export interface StudioShotPhaseDetail extends StudioShotPhase {
 readonly output: { readonly kind: "image" | "video"; readonly media: StudioMediaRef } | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "rows"; readonly rows: readonly (readonly [string, string])[] } | { readonly kind: "plan"; readonly diagram: StudioShotFloorPlan } | null;
 readonly checks: readonly { readonly label: string; readonly stamp: StageStamp; readonly word: string }[];
}
export interface StudioShotOfferRow {
 readonly element: string; readonly label: string; readonly sentence: string;
 readonly price: string | null; readonly available: boolean; readonly why: string | null;
}
export interface StudioShotRow {
 readonly shotId: string; readonly scene: string; readonly ordinal: number;
 readonly shows: string; readonly seconds: string; readonly source: ShotSource;
 readonly phases: readonly StudioShotPhase[]; readonly waiting: number; readonly href: string;
}
export interface StudioShotsView {
 readonly viewer: typeof OWNER; readonly productionId: string; readonly title: string; readonly accepted: boolean;
 readonly waiting: { readonly shots: number; readonly items: readonly { readonly label: string; readonly count: number; readonly stage: StageLink; readonly href: string }[] };
 readonly filter: StudioShotFilter; readonly shots: readonly StudioShotRow[]; readonly viewDigest: string;
}
export interface StudioShotView {
 readonly viewer: typeof OWNER; readonly productionId: string; readonly title: string;
 readonly shot: Omit<StudioShotRow, "phases"> & { readonly contract: readonly (readonly [string, string])[]; readonly previous: string | null; readonly next: string | null };
 readonly phases: readonly StudioShotPhaseDetail[];
 readonly add: readonly StudioShotOfferRow[];
 readonly change: { readonly artifactId: string; readonly baseRevision: number; readonly hold: string | null };
 readonly viewDigest: string;
}
export interface StudioShotPlanDesign {
 readonly phases: readonly StudioShotPhase[];
 readonly add: readonly StudioShotOfferRow[];
 readonly href: string | null;
}
export interface StudioShotPlanRow {
 readonly shot: string; readonly scene: string; readonly line: string; readonly seconds: string; readonly shows: string;
 readonly design?: StudioShotPlanDesign;
}
export interface StudioShotPlanBlock {
 readonly type: "shots"; readonly rows: readonly StudioShotPlanRow[]; readonly forecastLine?: string;
}


type ShotDocument = { readonly shot: ShotContract; readonly ref: ArtifactRef };
interface StudioShotRowsProjection {
 readonly docs: readonly ShotDocument[];
 readonly rows: readonly StudioShotRow[];
 readonly offer: StudioShotElementOffer | null;
 readonly forecast: StudioShotDesignForecast | null;
}
export function studioShotsPath(productionId: string, shotId?: string): string {
 return `/studio/${encodeURIComponent(productionId)}/shots${shotId === undefined ? "" : `/${encodeURIComponent(shotId)}`}`;
}

function stagePath(productionId: string, stage: StageLink): string {
 return `/studio/${encodeURIComponent(productionId)}/${stage.id}`;
}

interface ShotPhaseContext {
 readonly production: StudioProductionView;
 readonly accepted: boolean;
 readonly owner: { readonly kind: "person"; readonly accountId: string };
 readonly stageStatus: (id: StageId) => StudioStageStatus;
}

export function studioShotDocuments(view: StudioProductionView): readonly ShotDocument[] {
 const shots = [];
 for (const item of view.state.artifacts.values()) {
  if (item.type !== "shot-contract") continue;
  const parsed = validateShotContract(item.content);
  if (!parsed.valid || item.artifactId !== `shot-contract/${parsed.value.id}`) throw new StateValueIntegrityError("a shot contract does not match its artifact");
  shots.push({ shot: parsed.value, ref: { artifactId: item.artifactId, revision: item.revision, digest: item.digest } });
 }
 const order = new Map((view.state.plan.ok ? view.state.plan.plan.shots : []).map(({ id }, position) => [id, position]));
 return shots.sort((a, b) => (order.get(a.shot.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.shot.id) ?? Number.MAX_SAFE_INTEGER)
  || a.shot.ordinal - b.shot.ordinal || a.shot.id.localeCompare(b.shot.id));
}

function pictureConstraints(view: StudioProductionView) {
 const content = view.state.artifacts.get("constraints")?.content;
 if (content == null) return null;
 const result = validateConstraints(content);
 if (!result.valid) throw new StateValueIntegrityError("the constraints do not match their document schema");
 return result.value.timebase.kind === "picture" ? { fps: result.value.timebase.fps, prohibitions: result.value.prohibitions } : null;
}

function forecastPrice(row: StudioShotForecastRow | undefined): StudioShotPhase["price"] {
 if (row === undefined) return null;
 if (row.price.kind === "free") return { line: "No separate paid operation.", maximumMicros: 0 };
 if (row.price.kind === "held") return { line: `Forecast unavailable: ${row.price.line}`, maximumMicros: null };
 const labels = new Set(row.items.map(({ stageId }) => loadStudioStageRegistry().byId[stageId].label));
 return { line: `Up to ${studioMoney(row.price.maximumMicros)}${labels.size === 0 ? "" : ` for ${[...labels].join(", ")}`}${row.price.withinLimits ? "." : ", above current spending limits."}`, maximumMicros: row.price.maximumMicros };
}

function forecastLine(forecast: StudioShotDesignForecast): string {
 if (forecast.maximumMicros === null) return "A full forecast is unavailable. Each starting call confirms its own price.";
 return `This list plans up to ${studioMoney(forecast.maximumMicros)}. Each starting call confirms its own price.`;
}

function addOffer(shot: ShotContract, offer: StudioShotElementOffer | null): readonly StudioShotOfferRow[] {
 if (offer === null) return [];
 const registry = loadStudioShotElementRegistry();
 const selected = new Set(shot.design?.elements.map(({ element }) => element));
 return offer.elements.flatMap((item) => {
  const entry = registry.byId[item.id]!;
  if (entry.fixed || selected.has(item.id)) return [];
  const why = !entry.requires.sources.includes(shot.performance.source.kind) ? "This element is unavailable for this shot source."
   : !item.available ? item.line : selected.size >= 8 ? "This shot already has eight chosen elements."
    : entry.requires.elements.some((id) => !registry.byId[id]?.fixed && !selected.has(id)) ? "Add the required elements first." : null;
  return [{ element: item.id, label: entry.name, sentence: entry.sentence, available: why === null, why,
   price: !item.available || why !== null ? null : item.forecast.kind === "free" ? item.forecast.line : `Up to ${studioMoney(item.forecast.maximumMicros)} per shot.` }];
 });
}

function phase(element: string, status: StudioShotPhaseWords, price: StudioShotForecastRow | undefined, stage: StageLink, reason: string | null = null): StudioShotPhase {
 const known = loadStudioShotElementRegistry().byId[element];
 return { ...status, element, label: known?.name ?? "Take", kind: element === "take" ? "picture" : known?.fixed ? "fixed" : "chosen",
  thumb: null, reason, price: forecastPrice(price), stage, waiting: null };
}

function pickedPhases(shot: ShotContract, forecast: readonly StudioShotForecastRow[], proposed: boolean): StudioShotPhase[] {
 const registry = loadStudioShotElementRegistry();
 return (shot.design?.elements ?? []).map((choice) => {
  const known = registry.byId[choice.element];
  if (known === undefined) throw new StateValueIntegrityError("a shot names an unknown design element");
  const status = proposed ? studioShotPhaseWords("proposed", known.approval.line)
   : known.status === "built" ? studioShotPhaseWords("planned", known.approval.line)
    : studioShotPhaseWords("held", known.blockedBy[0]?.line ?? "This element is unavailable.");
  return phase(choice.element, status, forecast.find((row) => row.element === choice.element), SHOT_LIST, choice.reason);
 });
}

/** Use the exact quote carried by the candidate. A projection never supplies prices that were absent from its bound quote. */
export function studioProposedShotPlan(rows: readonly StudioShotPlanRow[], shots: readonly ShotContract[], offer: StudioShotElementOffer | null, forecast: StudioShotDesignForecast | null): StudioShotPlanBlock {
 const byId = new Map(shots.map((shot) => [shot.id, shot]));
 const priced = new Map(forecast?.shots.map((item) => [item.shotId, item.forecast.rows]));
 return { type: "shots", ...(forecast === null ? {} : { forecastLine: forecastLine(forecast) }), rows: rows.map((row) => {
  const shot = byId.get(row.shot);
  if (shot === undefined) return row;
  const prices = priced.get(shot.id) ?? [];
  const fixed = (id: string, stage: StageLink) => phase(id, studioShotPhaseWords("proposed", "Accepted with the Shot list."), prices.find((item) => item.element === id), stage);
  return { ...row, design: { href: null, add: addOffer(shot, offer), phases: [fixed("sketch", BOARD), fixed("still", SOURCES), ...pickedPhases(shot, prices, true), fixed("take", TAKES)] } };
 }) };
}

function wait(phase: StudioShotPhase, productionId: string, what: "approve" | "try_again", label: string): StudioShotPhase {
 return { ...phase, waiting: { what, label, href: stagePath(productionId, phase.stage) } };
}

/** Wait only when the existing Board greenlight can read its inputs and this owner may make the call. */
function canReviewBoard(context: ShotPhaseContext): boolean {
 const { production, owner } = context;
 const plan = production.state.artifacts.get("production-plan");
 return context.stageStatus(BOARD.id).stamp === "waiting_human" && plan !== undefined && production.run !== null
  && studioEligibility(production.state.policy, owner, "board", owner.accountId) !== null
  && studioGreenlightView({ productionId: production.production.id, state: production.state, run: production.run,
    plan, confirmed: production.checkCalls, catalog: production.checkCatalog }).ok;
}

function depictedShot(context: ShotPhaseContext, shot: ShotContract, prices: readonly StudioShotForecastRow[], boardReady: boolean,
 stillRound: ReadonlySet<string>, active: ReadonlySet<string>, renderer: ReadonlySet<string>) {
 const { production: view, stageStatus } = context;
 const shotId = shot.id;
 const productionId = view.production.id;
 const unit = shotUnit(shotId);
 const made = view.evaluation?.candidates[unit.id];
 const graph = view.evaluation?.graph;
 const gate = (name: string): WorkflowStatus | undefined => graph === undefined ? undefined : gateStatusOf(graph, unit.id, name);
 const acceptedStill = view.state.qualified?.get("approved")?.get(unit.id);
 const acceptedTake = view.state.qualified?.get("accepted")?.get(unit.id);
 const stillApproved = acceptedStill !== undefined && "artifactId" in acceptedStill;
 const takeApproved = acceptedTake !== undefined && "artifactId" in acceptedTake;
 const indexed = view.state.artifacts.get("board")?.boardIndex?.entries.find((entry) => entry.shotId === shotId);
 const currentStudy = studioApprovedShotStudy(view, shotId);
 const board = stageStatus(BOARD.id);
 const study = view.state.artifacts.get(`board-study/${shotId}`);
 const studyCurrent = study !== undefined && studioArtifactCurrency(view.state, study.artifactId).current;
 const textOnly = shot.prohibitions.some((item) => item.kind === "generated_imagery") || context.production.state.plan.ok
  && context.production.state.plan.plan.prohibitions.some((item) => item.scope === "production" && item.kind === "generated_imagery");
 const waitingBoard = !textOnly && !currentStudy.ok && currentStudy.reason === "board_unapproved" && boardReady && studyCurrent
  && indexed?.study?.digest === study.digest && indexed.study.revision === study.revision;
 const words = studioShotPhaseWords;
 const awaiting = (stage: StageLink, line = `Waits for ${stage.label}.`) => words("waiting_turn", line, `Waits for ${stage.label}`);
 const sketchStatus = textOnly ? words("words_only", shot.visualStudy ?? shot.subjectAction ?? shot.narrativePurpose)
  : currentStudy.ok ? words("approved", "Approved on Storyboard.")
   : waitingBoard ? words("waiting_human", "Approve the board on Storyboard.")
    : active.has(`${shotId}:sketch`) ? words("making", "The sketch is being made.", "Being made")
     : study !== undefined && (!studyCurrent || currentStudy.reason === "sketch_stale" || currentStudy.reason === "sketch_retired") ? words("stale", "The sketch is out of date. Open Storyboard for the current board.")
      : board.stamp === "held" ? words("held", board.line || "The board is held.")
       : studyCurrent ? words("making", "The sketch is being checked.", "Being checked") : awaiting(BOARD);
 const forPhase = (id: string, status: StudioShotPhaseWords, stage: StageLink) => phase(id, status, prices.find((row) => row.element === id), stage);
 let sketch = forPhase("sketch", sketchStatus, BOARD);
 if (waitingBoard) sketch = wait(sketch, productionId, "approve", "Approve the board");

 const last = (kind: "still" | "take") => view.run === null ? null : studioLastAttempt(view.run, shotId, kind)?.attempt ?? null;
 const stillLast = last("still"), takeLast = last("take");
 const held = (kind: "still" | "take", attempt: StudioAttempt | null) => {
  const unitWait = view.evaluation?.units.find((item) => item.unit.id === unit.id)?.waiting[kind === "still" ? "still" : "technical"];
  if (attempt === null || !studioAttemptHeld(attempt)) return unitWait ?? null;
  const record = attempt as typeof attempt & { readonly routeHoldKind?: unknown; readonly reason?: unknown };
  return record.reason === "renderer_unavailable" ? "The still renderer is unavailable." : studioRouteHoldWords(record.routeHoldKind) ?? unitWait ?? "The last attempt was held. Open the stage to see what can start it again.";
 };
 const retry = (kind: "still" | "take") => {
  if (view.run === null || studioRetryBlock(view, shotId, kind, currentStudy) !== null) return null;
  const attempts = studioShotAttempts({ state: view.state, run: view.run, review: view.review, policy: view.state.policy, shotId });
  return studioRetryOffer(view.run, shotId, kind, attempts[kind].inputDigest);
 };
 const isReviewableStill = currentStudy.ok && !stillApproved && stillRound.has(shotId) && gate("still") === "waiting_human" && made?.still.ok === true && made.still.current
  && studioEligibility(view.state.policy, context.owner, "still", context.owner.accountId) !== null;
 const stillStatus = !currentStudy.ok
  ? currentStudy.reason === "board_unapproved" || currentStudy.reason === "sketch_missing" && board.stamp === "pending"
   ? awaiting(BOARD, studioShotStudyHoldWords("board_unapproved"))
   : words(currentStudy.reason === "sketch_stale" || currentStudy.reason === "sketch_retired" ? "stale" : "held", studioShotStudyHoldWords(currentStudy.reason))
  : stillApproved ? words("approved", "Approved on Sources.")
   : isReviewableStill ? words("waiting_human", "Approve the still in its Sources round.")
    : gate("still") === "stale" || made?.still.ok === true && !made.still.current ? words("stale", "The still's inputs changed.")
     : gate("still") === "failed" ? words("failed", "A still check failed. Open Sources for the result.")
     : renderer.has(`${shotId}:still`) ? words("held", "The still renderer is unavailable.")
      : gate("still") === "held" || stillLast !== null && studioAttemptHeld(stillLast) ? words("held", held("still", stillLast) ?? "The still is held. Open Sources for its status.")
       : made?.still.ok === true ? words("making", "The still is being checked.", "Being checked")
        : active.has(`${shotId}:still`) ? words("making", "The still is being made.") : awaiting(SOURCES);
 let still = forPhase("still", stillStatus, SOURCES);
 if (isReviewableStill) still = wait(still, productionId, "approve", "Approve the still");
 else if (currentStudy.ok && stillStatus.state === "held" && stillLast !== null && studioAttemptHeld(stillLast) && retry("still") !== null) still = wait(still, productionId, "try_again", "Try again");

 const openTake = studioCurrentVersion(view.review, "take", { kind: "shot", shotId });
 const takeDigest = made?.take.ok === true && made.take.current ? made.take.digest : null;
 const isReviewableTake = currentStudy.ok && stillApproved && !takeApproved && gate("technical") === "passed" && takeDigest !== null
  && studioEligibility(view.state.policy, context.owner, "take", context.owner.accountId) !== null
  && openTake?.version.round?.items.some((item) => item.shotId === shotId && "takeDigest" in item && item.takeDigest === takeDigest) === true
  && !openTake.decisions.some((decision) => decision.subject.kind === "shot" && decision.subject.shotId === shotId);
 const takeStatus = !currentStudy.ok || !stillApproved ? awaiting(SOURCES, "The take waits for its still to be approved.")
  : takeApproved ? words("approved", "Approved on Shot review.")
   : isReviewableTake ? words("waiting_human", "Approve the take on Shot review.")
    : stoppedOnOf(view.review, shotId) !== null ? words("held", "You stopped this shot. Change it on the Shot list to go on.")
     : gate("technical") === "stale" || made?.take.ok === true && !made.take.current ? words("stale", "The take's inputs changed.")
      : renderer.has(`${shotId}:take`) ? words("held", "The take renderer is unavailable.")
      : gate("technical") === "failed" || gate("review") === "failed" ? words("failed", "A take check failed. Open Shot review for the result.")
       : gate("technical") === "held" || takeLast !== null && studioAttemptHeld(takeLast) ? words("held", held("take", takeLast) ?? "The take is held. Open Takes for its status.")
        : made?.take.ok === true ? words("making", "The take is being checked.", "Being checked")
         : active.has(`${shotId}:take`) ? words("making", "The take is being made.") : awaiting(TAKES);
 let take = forPhase("take", takeStatus, takeStatus.state === "waiting_human" || takeStatus.state === "approved" || takeStatus.state === "failed" ? REVIEW : TAKES);
 if (isReviewableTake) take = wait(take, productionId, "approve", "Approve the take");
 else if (takeStatus.state === "held" && takeLast !== null && studioAttemptHeld(takeLast) && retry("take") !== null) take = wait(take, productionId, "try_again", "Try again");
 return {
  phases: [sketch, still, ...pickedPhases(shot, prices, false), take],
  study: currentStudy.ok ? currentStudy.study : !textOnly && studyCurrent && currentStudy.reason === "board_unapproved" ? study : null,
  still: currentStudy.ok ? view.state.artifacts.get(stillApproved ? acceptedStill.artifactId : made?.still.ok && made.still.current ? made.still.artifactId : "") ?? null : null,
 };
}

const NO_ACTIVE: ReadonlySet<string> = new Set();

/** The frame uses the same per-shot action predicate as Shots, without looking up any provider forecasts or media. */
export function studioShotsWaiting(context: ShotPhaseContext): number {
 if (!context.accepted) return 0;
 const round = new Set(openStillRoundOf(context.production.review)?.shotIds);
 const boardReady = canReviewBoard(context);
 return studioShotDocuments(context.production).filter(({ shot }) => depictedShot(context, shot, [], boardReady, round, NO_ACTIVE, NO_ACTIVE).phases.some((item) => item.waiting !== null)).length;
}

async function activePictures(rt: StudioRuntime, address: StudioAddress, view: StudioProductionView): Promise<ReadonlySet<string>> {
 const active = new Set<string>();
 for (const action of await outstandingStudioActions(rt.db, address)) {
  if (action.kind === STUDIO_MEDIA_ACTION_KIND) {
   const job = action.payload as unknown as Partial<StudioMediaActionPayload> | null;
   const prefix = "board-study/";
   if (job?.format !== STUDIO_MEDIA_ACTION_FORMAT || job.operationClass !== "board-study" || job.stationId !== "storyboard" || job.scope !== null
    || job.result?.type !== "board-study" || typeof job.result.artifactId !== "string" || !job.result.artifactId.startsWith(prefix)) continue;
   const shot = localIdSchema.safeParse(job.result.artifactId.slice(prefix.length));
   if (!shot.success) continue;
   const binding = studioArtifactInputDigest(view.state, job.result.artifactId);
   if (binding.ok && binding.digest === job.artifactInputDigest) active.add(`${shot.data}:sketch`);
  } else if (action.kind === STUDIO_GENERATE_ACTION_KIND) {
   const payload = action.payload as { readonly artifact?: string; readonly shotId?: string } | null;
   const phase = payload?.artifact === "shot-still" ? "still" : payload?.artifact === "take" ? "take" : null;
   if (phase !== null && typeof payload?.shotId === "string") active.add(`${payload.shotId}:${phase}`);
  }
 }
 return active;
}

async function shotImage(rt: StudioRuntime, address: StudioAddress, stage: StageLink, ref: ArtifactRef | null): Promise<StudioMediaRef | null> {
 if (ref === null || rt.media === undefined) return null;
 const stored = await rt.media.store.stat(address, ref.digest);
 return stored?.mediaType.startsWith("image/") === true ? studioMediaRef({ ...ref, productionId: address.productionId, stageId: stage.id, kind: "image" }) : null;
}

/** The frame already read the authoritative production. This read prices only the requested shots and does not open a round. */
export async function projectStudioShotRows(rt: StudioRuntime, address: StudioAddress, context: ShotPhaseContext, only?: string): Promise<StudioShotRowsProjection> {
 const constraints = pictureConstraints(context.production);
 const docs = context.accepted ? studioShotDocuments(context.production) : [];
 const selected = only === undefined ? docs : docs.filter(({ shot }) => shot.id === only);
 if (selected.length === 0 || constraints === null) return { docs, rows: [], offer: null, forecast: null } as const;
 const [[offer, forecast], active, waits] = await Promise.all([
  rt.db.transaction((tx) => Promise.all([studioShotElementOffer(rt, address, tx),
    studioShotDesignForecast(rt, address, selected.map(({ shot }) => shot), constraints.fps, constraints.prohibitions, tx)])),
  activePictures(rt, address, context.production), readStudioRendererWait(rt.db, address),
 ]);
 const renderer = new Set(waits.map(({ shotId, artifact }) => `${shotId}:${artifact === "shot-still" ? "still" : "take"}`));
 const round = new Set(openStillRoundOf(context.production.review)?.shotIds);
 const boardReady = canReviewBoard(context);
 const prices = new Map(forecast.shots.map(({ shotId, forecast: priced }) => [shotId, priced.rows]));
 const rows = await Promise.all(selected.map(async ({ shot }): Promise<StudioShotRow> => {
  const projected = depictedShot(context, shot, prices.get(shot.id) ?? [], boardReady, round, active, renderer);
  const [sketch, still] = await Promise.all([shotImage(rt, address, BOARD, projected.study), shotImage(rt, address, SOURCES, projected.still)]);
  const phases = projected.phases.map((item) => item.element === "sketch" ? { ...item, thumb: sketch } : item.element === "still" ? { ...item, thumb: still } : item);
  return { shotId: shot.id, scene: shot.sceneId, ordinal: shot.ordinal, shows: shot.subjectAction ?? shot.narrativePurpose,
   seconds: (shot.targetFrames / constraints.fps).toFixed(1), source: SOURCE_WORDS[shot.performance.source.kind], phases,
   waiting: phases.filter((item) => item.waiting !== null).length, href: studioShotsPath(address.productionId, shot.id) };
 }));
 return { docs, rows, offer, forecast };
}

export function studioShotsList(address: StudioAddress, title: string, accepted: boolean, rows: readonly StudioShotRow[], filter: StudioShotFilter): StudioShotsView {
 const items = new Map<string, StudioShotsView["waiting"]["items"][number]>();
 let waiting = 0;
 for (const row of rows) {
  if (row.waiting === 0) continue;
  waiting += 1;
  const seen = new Set<string>();
  for (const { stage, waiting: action } of row.phases) {
   if (action === null) continue;
   const key = `${stage.id}:${action.what}`;
   if (seen.has(key)) continue;
   seen.add(key);
   items.set(key, { label: action.label, stage, href: action.href, count: (items.get(key)?.count ?? 0) + 1 });
  }
 }
 const view = { viewer: OWNER, productionId: address.productionId, title, accepted, filter,
  waiting: { shots: waiting, items: [...items.values()] }, shots: filter === "waiting" ? rows.filter((row) => row.waiting > 0) : rows };
 return { ...view, viewDigest: studioDigest(view) };
}

export function studioAcceptedShotPlan(block: StudioShotPlanBlock, data: StudioShotRowsProjection): StudioShotPlanBlock {
 const byId = new Map(data.rows.map((row) => [row.shotId, row]));
 const docs = new Map(data.docs.map(({ shot }) => [shot.id, shot]));
 return { ...block, ...(data.forecast === null ? {} : { forecastLine: forecastLine(data.forecast) }), rows: block.rows.map((row) => {
  const projected = byId.get(row.shot), shot = docs.get(row.shot);
  return projected === undefined || shot === undefined ? row : { ...row, design: { phases: projected.phases, add: addOffer(shot, data.offer), href: projected.href } };
 }) };
}

function planOutput(shot: ShotContract, element: string): StudioShotPhaseDetail["output"] {
 const choice = shot.design?.elements.find((item) => item.element === element);
 const params = choice?.params;
 if (params === undefined || loadStudioShotElementRegistry().params[element]?.(params) !== true) return null;
 if (element === "floor-plan") return { kind: "plan", diagram: params as unknown as StudioShotFloorPlan };
 if (element !== "camera") return null;
 const camera = params as { readonly size: string; readonly angle: string; readonly lensMm: number; readonly move: { readonly kind: string; readonly direction?: string; readonly speed: string }; readonly endFraming?: string; readonly protect?: string };
 return { kind: "rows", rows: [["Framing", camera.size.replaceAll("-", " ")], ["Angle", camera.angle], ["Lens", `${camera.lensMm} mm`],
  ["Move", [camera.move.kind, camera.move.direction, camera.move.kind === "static" ? undefined : camera.move.speed].filter(Boolean).join(", ")],
  ...(camera.endFraming === undefined ? [] : [["End framing", camera.endFraming] as const]), ...(camera.protect === undefined ? [] : [["Protect", camera.protect] as const])] };
}

/** Only a current take behind an approved still is playable here. The owner Library route rechecks indexed media and consent on each read. */
async function shotTakeVideo(rt: StudioRuntime, address: StudioAddress, view: StudioProductionView, row: StudioShotRow): Promise<StudioMediaRef | null> {
 if (rt.media === undefined || !row.phases.some((item) => item.element === "still" && item.state === "approved")) return null;
 const unit = shotUnit(row.shotId).id;
 const approved = view.state.qualified?.get("accepted")?.get(unit);
 const candidate = view.evaluation?.candidates[unit]?.take;
 const take = approved !== undefined && "artifactId" in approved ? approved : candidate?.ok && candidate.current ? candidate : null;
 if (take === null) return null;
 const snapshot = view.state.artifacts.get(take.artifactId);
 if (snapshot?.type !== "take" || snapshot.digest !== take.digest) return null;
 const { artifactId, revision, digest } = snapshot;
 const stored = await readStudioProductionLibraryMedia(rt, address, { artifactId, revision, digest });
 if (stored?.mediaType !== "video/mp4") return null;
 const query = new URLSearchParams({ artifact: artifactId, revision: String(revision) });
 return { artifactId, revision, digest, kind: "video", url: `/api/studio/productions/${encodeURIComponent(address.productionId)}/library/media/${digest.slice(7)}?${query}` };
}

export async function studioOpenedShot(rt: StudioRuntime, address: StudioAddress, title: string, view: StudioProductionView,
 data: StudioShotRowsProjection, hold: string | null): Promise<StudioShotView | null> {
 const row = data.rows[0];
 if (row === undefined) return null;
 const index = data.docs.findIndex(({ shot }) => shot.id === row.shotId);
 const doc = data.docs[index];
 if (doc === undefined) return null;
 const { shot, ref } = doc;
 const planned = view.state.plan.ok ? view.state.plan.plan.shots.find(({ id }) => id === shot.id) : undefined;
 const contract = planned === undefined || !view.state.plan.ok ? [["What it is for", shot.narrativePurpose] as const] : studioShotContractRows(planned, view.state.plan.plan);
 const [byUnit, video] = await Promise.all([readStudioProductionChecks(rt, address, view), shotTakeVideo(rt, address, view, row)]);
 const checks = byUnit.get(shotUnit(shot.id).id) ?? [];
 const phases: StudioShotPhaseDetail[] = row.phases.map((item) => ({ ...item,
  output: item.element === "take" && video !== null ? { kind: "video", media: video }
   : item.thumb !== null ? { kind: "image", media: item.thumb } : item.state === "words_only" ? { kind: "text", text: item.line } : planOutput(shot, item.element),
  checks: checks.filter(({ gate }) => item.element === "still" ? gate === "still" : item.element === "take" && (gate === "technical" || gate === "review")).map(({ check }) => ({
   label: CHECK_WORDS[check.instrument]?.labels[check.check] ?? check.check,
   stamp: check.result === "pass" ? "passed" : check.result === "fail" ? "failed" : "held", word: check.result === "pass" ? "Passed" : check.result === "fail" ? "Failed" : "Held",
  })),
 }));
 const { phases: _list, ...header } = row;
 const adjacent = (offset: number) => { const item = data.docs[index + offset]; return item === undefined ? null : item.shot.id; };
 const details = { viewer: OWNER, productionId: address.productionId, title, shot: { ...header, contract, previous: adjacent(-1), next: adjacent(1) },
  phases, add: addOffer(shot, data.offer), change: { artifactId: ref.artifactId, baseRevision: ref.revision, hold } };
 return { ...details, viewDigest: studioDigest(details) };
}
