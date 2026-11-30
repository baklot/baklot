/**
 * The edit decision (phase 8, station 35; 02 section 7.5; SD11): the content digests and placements the cut lock binds.
 * It is derived from the timeline and the sound edit and from nothing else. The episode converter and the studio both
 * call deriveEditDecision, so the committed fixture and the revision the studio writes come from one function.
 */
import type { EditDecision } from "../../../../core/src/studio/documents/edit-decision.ts";
import { validateSoundEdit, type SoundEdit } from "../../../../core/src/studio/documents/sound-edit.ts";
import { validateTimeline, type Timeline } from "../../../../core/src/studio/documents/timeline.ts";
import type { StudioValidationResult } from "../../../../core/src/studio/validation.ts";
import { type Json, type StateDatabase } from "../production-state.ts";
import { canonicalStateJson } from "../state-values.ts";
import { writeStudioArtifact } from "./artifact-store.ts";
import { assertStudioConsentFence, prepareStudioConsentFence, studioConsentGatedDatabase } from "./audio/consent-fence.ts";
import { studioContentLineage } from "./audio/lineage.ts";
import { studioDigest } from "./contract.ts";
import { loadStudioBindingState, StudioControllerRefused, type StudioAddress, type StudioClockOptions } from "./controller.ts";
import { readStudioWorkFence } from "./resume-hold.ts";
import { studioArtifactInputDigest } from "./graph.ts";

export const EDIT_DECISION_ARTIFACT = "edit-decision";
const TIMELINE_ARTIFACT = "timeline";
const SOUND_EDIT_ARTIFACT = "sound-edit";

type TimelineItem = Timeline["items"][number];
type PlacementKind = EditDecision["placements"][number]["kind"];

/** One sound placement at its timeline frame. */
export interface ResolvedPlacement {
 readonly placementId: string;
 readonly kind: PlacementKind;
 readonly digest: string;
 readonly startFrame: number;
 readonly durationInFrames: number;
 readonly volume: number;
 readonly duckTo: number | undefined;
 readonly sourceInFrame: number;
 readonly fadeInFrames: number;
 readonly fadeOutFrames: number;
 readonly loop: boolean | undefined;
}

export interface StudioEditDecisionRederive {
 readonly changed: boolean;
 readonly pointer: { readonly revision: number; readonly digest: string } | null;
}

/** Refuses an input the M mirror rejects. The derivation never reads a document it has not validated. */
function checked<T>(result: StudioValidationResult<T>, document: string): T {
 if (result.valid) return result.value;
 throw new StudioControllerRefused(`${document} is not a valid document`, result.failures.map((failure) => `${failure.field}: ${failure.reason}`));
}

/** The span an item covers on its own source: the trim for a take, 0 to its duration otherwise. */
function itemSpan(item: TimelineItem): { inFrame: number; outFrame: number } {
 if (item.kind === "take") return { inFrame: item.inFrame, outFrame: item.outFrame };
 return { inFrame: 0, outFrame: item.durationInFrames };
}

/**
 * Timeline start frame of every item. A dissolve overlaps the item it leads into by its frames (otio-proof.ts:501-503);
 * a cut and an effect do not overlap.
 */
export function itemStarts(timeline: Timeline): Map<string, number> {
 const starts = new Map<string, number>();
 let start = 0;
 timeline.items.forEach((item, index) => {
  const key = item.kind === "passage" ? item.passageId : item.shotId;
  if (starts.has(key)) throw new Error(`item ${key} is placed twice`);
  starts.set(key, start);
  const next = timeline.transitions[index];
  const overlap = next !== undefined && next.method === "dissolve" ? next.frames : 0;
  const span = itemSpan(item);
  start += span.outFrame - span.inFrame - overlap;
 });
 return starts;
}

function resolveChecked(timeline: Timeline, soundEdit: SoundEdit): ResolvedPlacement[] {
 const starts = itemStarts(timeline);
 return Object.entries(soundEdit.placements).map(([placementId, placement]) => {
  const base = starts.get(placement.anchor.shotId);
  if (base === undefined) {
   throw new Error(`placement ${placementId} anchors to ${placement.anchor.shotId}, which is not on the timeline`);
  }
  return {
   placementId,
   kind: placement.kind,
   digest: placement.artifact.digest,
   startFrame: base + placement.anchor.offsetFrames,
   durationInFrames: placement.durationInFrames,
   volume: placement.volume,
   duckTo: placement.duckTo,
   sourceInFrame: placement.sourceInFrame,
   fadeInFrames: placement.fadeInFrames,
   fadeOutFrames: placement.fadeOutFrames,
   loop: placement.loop,
  };
 });
}

/** Every sound placement at its timeline frame, found through its anchor shot and offset. Both inputs are validated first. */
export function resolvePlacements(timeline: unknown, soundEdit: unknown): ResolvedPlacement[] {
 return resolveChecked(checked(validateTimeline(timeline), "timeline"), checked(validateSoundEdit(soundEdit), "sound edit"));
}

export function compareResolved(a: ResolvedPlacement, b: ResolvedPlacement): number {
 if (a.startFrame !== b.startFrame) return a.startFrame - b.startFrame;
 if (a.digest !== b.digest) return a.digest < b.digest ? -1 : 1;
 return a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0;
}

/**
 * The edit decision: content digests only, derived from the timeline and the sound edit (02 section 7.5; SD11). Both
 * inputs are validated by their mirrors first; the caption timing digest is the digest of the voice placements in cut order.
 */
export function deriveEditDecision(timeline: unknown, soundEdit: unknown): EditDecision {
 const checkedTimeline = checked(validateTimeline(timeline), "timeline");
 const checkedSoundEdit = checked(validateSoundEdit(soundEdit), "sound edit");

 const digestOf = new Map<string, string>();
 for (const item of checkedTimeline.items) {
  digestOf.set(item.kind === "passage" ? item.passageId : item.shotId, item.kind === "take" ? item.take.digest : item.digest);
 }

 const takes = checkedTimeline.items.map((item) => {
  const span = itemSpan(item);
  return { digest: item.kind === "take" ? item.take.digest : item.digest, inFrame: span.inFrame, outFrame: span.outFrame };
 });

 const transitions = checkedTimeline.transitions.map((transition) => {
  const from = digestOf.get(transition.from);
  const to = digestOf.get(transition.to);
  if (from === undefined || to === undefined) {
   throw new Error(`transition ${transition.from}~${transition.to} joins an unplaced item`);
  }
  return {
   from,
   to,
   method: transition.method,
   frames: transition.frames,
   audioRelation: transition.audioRelation,
   ...(transition.effect === undefined ? {} : { effect: transition.effect }),
  };
 });

 const resolved = resolveChecked(checkedTimeline, checkedSoundEdit).sort(compareResolved);
 const placements = resolved.map((placement) => ({
  kind: placement.kind,
  digest: placement.digest,
  startFrame: placement.startFrame,
  durationInFrames: placement.durationInFrames,
  volume: placement.volume,
  ...(placement.duckTo === undefined ? {} : { duckTo: placement.duckTo }),
  sourceInFrame: placement.sourceInFrame,
  fadeInFrames: placement.fadeInFrames,
  fadeOutFrames: placement.fadeOutFrames,
  ...(placement.loop === undefined ? {} : { loop: placement.loop }),
 }));

 const voices = resolved
  .filter((placement) => placement.kind === "voice")
  .map((placement) => ({ digest: placement.digest, startFrame: placement.startFrame, durationInFrames: placement.durationInFrames }));
 return {
  schemaVersion: 2,
  takes,
  transitions,
  placements,
  intentionalSilences: checkedSoundEdit.intentionalSilences.map(({ startFrame, endFrame }) => ({ startFrame, endFrame })),
  duckRampFrames: checkedSoundEdit.duckRampFrames,
  captionTimingSource: { source: "narration_cues", digest: studioDigest(voices) },
 };
}

/**
 * Derives the edit decision from the current timeline and sound edit. When the derived digest differs from the pointer,
 * writes a new edit-decision revision (origin transform, authored by the system). Never touches the production document,
 * the controller head or an action (L18).
 */
export async function rederiveStudioEditDecision(db: StateDatabase, address: StudioAddress, options: StudioClockOptions & { readonly summary?: string } = {}): Promise<StudioEditDecisionRederive> {
 const fence = options.expectedEpoch !== undefined ? { epoch: options.expectedEpoch } : await readStudioWorkFence(db, address);
 const state = await loadStudioBindingState(db, address);
 const timeline = state.artifacts.get(TIMELINE_ARTIFACT);
 const soundEdit = state.artifacts.get(SOUND_EDIT_ARTIFACT);
 if (timeline === undefined || soundEdit === undefined) {
  const absent = [TIMELINE_ARTIFACT, SOUND_EDIT_ARTIFACT].filter((id) => !state.artifacts.has(id));
  throw new StudioControllerRefused("the edit decision needs a current timeline and sound edit", absent.map((id) => `${id} has no current revision`));
 }

 const sourceRefs = [timeline, soundEdit].map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest }));
 const consent = await prepareStudioConsentFence({ db }, address, { refs: sourceRefs, digests: [] });
 const pointer = state.artifacts.get(EDIT_DECISION_ARTIFACT);
 const derived = deriveEditDecision(timeline.content, soundEdit.content);
 const digest = studioDigest(derived);
 if (pointer !== undefined && pointer.digest === digest) {
  if (consent.medium === "audio") await db.transaction((tx) => assertStudioConsentFence(tx, address, new Date((options.clock ?? Date.now)()).toISOString(), consent));
  return { changed: false, pointer: { revision: pointer.revision, digest } };
 }

 const inputs = studioArtifactInputDigest(state, EDIT_DECISION_ARTIFACT);
 if (!inputs.ok) throw new StudioControllerRefused(`${EDIT_DECISION_ARTIFACT} has no current input digest`, inputs.reasons);
 const recorded = await studioContentLineage(db, address, EDIT_DECISION_ARTIFACT, derived);
 const written = await writeStudioArtifact(
  studioConsentGatedDatabase(db, address, consent, () => new Date((options.clock ?? Date.now)()).toISOString()),
  {
   accountId: address.accountId,
   productionId: address.productionId,
   artifactId: EDIT_DECISION_ARTIFACT,
   type: EDIT_DECISION_ARTIFACT,
   baseRevision: pointer?.revision ?? null,
   content: JSON.parse(canonicalStateJson(derived)) as Json,
   digest,
   author: { kind: "system", component: "studio.edit-decision" },
   origin: "transform",
   summary: options.summary ?? "Derived the edit decision from the timeline and the sound edit",
   inputs: sourceRefs,
   lineage: { from: "sources", refs: [...sourceRefs, ...recorded] }, inputDigest: inputs.digest,
  },
  {
   ...(options.clock ? { clock: options.clock } : {}), expectedEpoch: fence.epoch,
   guard: (tx) => assertStudioConsentFence(tx, address, new Date((options.clock ?? Date.now)()).toISOString(), consent)
  },
 );
 return { changed: true, pointer: { revision: written.revision, digest: written.digest } };
}
