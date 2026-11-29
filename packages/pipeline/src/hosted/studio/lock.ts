/**
 * The pass loop and the locks of a studio production (Phase C3 slice S8; L32 to L35 of
 * docs/plans/studio-application/phase-c3-c4/DISPATCH.md).
 *
 * Every function here is one transition. It reads the view, decides, and commits through commitStudioTransition, which
 * checks the production revision, the controller head and the outstanding actions before it writes (L18). A refusal names
 * its reasons and writes nothing.
 *
 * Each transition captures the artifact fence and the review sequence beside the evaluation it acts on, and the commit
 * refuses, writing nothing, when either has moved since (S8 decision 1). A lock is therefore decided on the state it commits.
 *
 * Intent lock (L34): every intent gate has passed, so the intent unit takes its pass loop and its outputs (the plan, board
 * and animatic digests), intent locks, and the produce units reconcile to the plan's shots. Resolve (L35): every produce
 * unit whose gates have all passed takes its pass loop and its live outputs. Produce lock (L33): every produce unit has
 * passed, so the cut manifest is written, produce locks and deliver is created. A changed cut manifest locks again.
 */
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import { studioPipelineFor } from "./pipelines.ts";
import type { BacklotRunState, StationRunState, UnitBeat, UnitRunState } from "../../run.ts";
import type { PipelineSpec, StationSlug } from "../../schema.ts";
import { StateConflict, type Json, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { loadHistory } from "../state-history.ts";
import {
 studioDigest,
 studioFinalProgramArtifact,
 CUT_UNIT,
 DELIVER_UNIT,
 INTENT_UNIT,
 STUDIO_UNIT_GATES,
 studioProduceRefs,
 type StudioBindingState,
 shotUnit,
 studioArtifactPointerPath,
 studioProductionScope,
 studioUnitOf,
 type StudioControllerHead,
 type StudioRunValue,
 type StudioUnitRef,
} from "./contract.ts";
import { liveResolveOutputs, type StudioEvaluation } from "./evaluation.ts";
import { isStudioStarted, readStudioProductionView, unitViewOf, type StudioGateLeaseOptions, type StudioProductionView } from "./controller.ts";
import {
 StudioControllerRefused,
 asJson,
 assertActive,
 commitStudioTransition,
 iso,
 nowOf,
 readStudioPlanPointer,
 sameStudioCommitFence,
 studioCommitFence,
 type StudioAddress,
 type StudioCommitFence,
 type StudioCommitted,
} from "./controller-core.ts";
import { readStageCalls, readStageCallsHead, readStageSourceFence, stageCallState, type StageId, type StudioStageBindingRead, type StudioStageCallsHead } from "./stage-calls.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent } from "./audio/consent.ts";
import { validateRecordingSet } from "../../../../core/src/studio/documents/recording-set.ts";
import { validateSoundEdit } from "../../../../core/src/studio/documents/sound-edit.ts";
import { studioRecordingLineage } from "./editorial/audio-lineage.ts";
import type { ArtifactRef } from "../../../../core/src/studio/common.ts";

/** A transition's result: the committed production and head, and the unit ids the transition resolved or reconciled. */
export type StudioLockResult = StudioCommitted & { readonly units: readonly string[] };

/** The Final checks acceptance and the exact source on which it was revalidated after resolving units. */
export interface StudioProduceFinalAcceptance {
 readonly binding: StudioStageBindingRead;
 readonly callsHead: StudioStageCallsHead;
 /** The stages Final checks reads, each with the call it was accepted on. A call sent back after this was read refuses the lock. */
 readonly inputs?: readonly { readonly stageId: StageId; readonly binding: StudioStageBindingRead; readonly callsHead: StudioStageCallsHead | null }[];
}

/** The view of a production that may move: started, active, and bound to the current plan pointer. */
type LockableView = StudioProductionView & { readonly head: StudioControllerHead; readonly run: StudioRunValue; readonly evaluation: StudioEvaluation };

/** The unit kinds the produce station carries (03 section 1.2). Each one resolves to its live outputs (L35). */
const PRODUCE_KINDS: readonly string[] = ["shot", "audio", "cut"];

/** How many times a transition repeats its evaluation when the artifacts or the reviews move while it reads them. */
const CAPTURE_ATTEMPTS = 5;

async function lockableView(db: StateDatabase, address: StudioAddress, release: StudioGateRelease): Promise<LockableView> {
 const view = await readStudioProductionView(db, address, release);
 if (!isStudioStarted(view.production)) throw new StateConflict("intent is not started");
 assertActive(view.production);
 const plan = await readStudioPlanPointer(db, address);
 if (plan === null) throw new StudioControllerRefused("no production-plan to lock onto", ["production-plan has no revision"]);
 if (view.head === null || view.run === null || view.evaluation === null) throw new StateConflict("controller head is missing");
 if (view.head.planRevision !== plan.revision || view.head.planDigest !== plan.digest) throw new StateConflict("re-plan required: the head binds an earlier plan revision");
 return { ...view, head: view.head, run: view.run, evaluation: view.evaluation };
}

/**
 * The view of a production and the fence it was evaluated under (S8 decision 1). The fence is read before and after the view:
 * when it moved, the view is evaluated again, so the view and its fence name the same state.
 */
async function captureView(db: StateDatabase, address: StudioAddress, release: StudioGateRelease): Promise<{ readonly view: LockableView; readonly fence: StudioCommitFence }> {
 for (let attempt = 0; attempt < CAPTURE_ATTEMPTS; attempt++) {
  const before = await studioCommitFence(db, address);
  const view = await lockableView(db, address, release);
  if (sameStudioCommitFence(before, await studioCommitFence(db, address))) return { view, fence: before };
 }
 throw new StateConflict("the artifacts or the reviews moved while the transition was evaluated");
}

function stationOf(run: BacklotRunState, slug: StationSlug): StationRunState {
 const station = run.stations.find((item) => item.slug === slug);
 if (station === undefined) throw new StudioControllerRefused(`the run holds no ${slug} station`, [slug]);
 return station;
}

/** The pass loop of a station's units (L34): make, challenge and the terminal resolve worker, from the station spec. */
function passLoopOf(slug: StationSlug, at: string, pipeline: PipelineSpec): UnitBeat[] {
 const station = pipeline.stations.find((item) => item.slug === slug);
 const workers = station?.workers ?? [];
 const [make, challenge] = workers;
 const resolve = workers[workers.length - 1];
 if (workers.length < 3 || make === undefined || challenge === undefined || resolve === undefined) {
  throw new StudioControllerRefused(`the ${slug} station declares no pass loop`, [`${workers.length} workers declared`]);
 }
 return [
  { kind: "make", worker: make, note: "pass loop: make", at },
  { kind: "challenge", worker: challenge, note: "pass loop: challenge", at },
  { kind: "resolve", worker: resolve, note: "pass loop: resolve", at },
 ];
}

/** The produce units of the plan (a picture plan's shots, then audio and cut; sound: audio and cut) (L34). A kept unit keeps its state; a new one starts pending. */
function produceUnitsOf(existing: readonly UnitRunState[], refs: readonly StudioUnitRef[]): UnitRunState[] {
 const held = new Map(existing.map((unit) => [unit.id, unit] as const));
 return refs.map(
  (ref) => held.get(ref.id) ?? { id: ref.id, outputs: [], requiredGates: [...STUDIO_UNIT_GATES[ref.kind as "shot" | "audio" | "cut"]], beats: [], gates: {} },
 );
}

/**
 * The deliver unit, created by the produce lock (L33). Kept when the station already holds it. A new cut manifest sets its
 * outputs, which record the manifest the produce lock locked (S8 decision 5).
 */
function withDeliverUnit(units: readonly UnitRunState[], outputs: readonly string[]): UnitRunState[] {
 if (units.some((unit) => unit.id === DELIVER_UNIT.id)) return units.map((unit) => (unit.id === DELIVER_UNIT.id ? { ...unit, outputs: [...outputs] } : unit));
 return [...units, { id: DELIVER_UNIT.id, outputs: [...outputs], requiredGates: [...STUDIO_UNIT_GATES.deliver], beats: [], gates: {} }];
}

/** The cut manifest a produce lock writes (L33): the edit decision, the cut lock decisions, the masters and every produce unit's bindings. */
function cutManifestOf(view: StudioProductionView, evaluation: StudioEvaluation) {
 const cutLockDecisionIds = view.human.evidence
  .filter((item) => item.unitId === CUT_UNIT.id && item.gate === "cut_lock")
  .map((item) => item.evidenceId)
  .sort();
 const masterDigests = [...view.state.artifacts.values()]
  .filter((artifact) => artifact.type === "master")
  .map((artifact) => ({ artifactId: artifact.artifactId, digest: artifact.digest }))
  .sort((a, b) => (a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0));
 const unitBindings = Object.fromEntries(evaluation.units.filter((item) => PRODUCE_KINDS.includes(item.unit.kind)).map((item) => [item.unit.id, item.bindings]));
 return { editDecisionDigest: view.state.artifacts.get("edit-decision")?.digest ?? null, cutLockDecisionIds, masterDigests, unitBindings };
}

/** The cut manifest of the latest produce lock in the history, or null when the production never locked produce. */
async function lockedManifestOf(db: StateDatabase, address: StudioAddress, head: StudioControllerHead): Promise<Json | null> {
 const entries = await loadHistory(db, studioProductionScope(address.accountId, address.productionId), head);
 for (let index = entries.length - 1; index >= 0; index--) {
  const entry = entries[index]!;
  const payload = entry.payload;
  if (entry.kind !== "studio.lock" || payload === null || typeof payload !== "object" || Array.isArray(payload)) continue;
  if (payload.station === "produce" && "manifest" in payload) return payload.manifest;
 }
 return null;
}

/** The stored station flag can outlive its manifest. Compare it to every current produce binding. */
export async function studioProduceLockCurrent(db: StateDatabase, address: StudioAddress, view: StudioProductionView): Promise<boolean> {
 if (view.head === null || view.evaluation === null || view.run?.run.stations.find((station) => station.slug === "produce")?.status !== "locked") return false;
 const locked = await lockedManifestOf(db, address, view.head);
 if (locked === null) return false;
 const manifest = cutManifestOf(view, view.evaluation);
 return studioDigest(locked) === studioDigest(manifest);
}

/**
 * Commits one lock or resolve transition: the fences are the view's revision and head, the artifact and review fence the view
 * was evaluated under, and no action may be outstanding.
 */
async function commitLock(db: StateDatabase, address: StudioAddress, view: LockableView, fence: StudioCommitFence, run: StudioRunValue, kind: string, payload: Json, options: StudioGateLeaseOptions, guard?: (tx: StateTransaction) => Promise<void>): Promise<StudioCommitted> {
 const revision = view.production.revision;
 return commitStudioTransition(
  db,
  address,
  {
   expectedRevision: revision,
   expectedHead: { sequence: view.head.sequence, tailDigest: view.head.tailDigest },
   eventId: `${kind}:${revision + 1}`,
   kind,
   payload,
   run,
   fence,
   ...(guard === undefined ? {} : { guard }),
  },
  options,
 );
}

/**
 * Locks intent (L34). Refused until every intent gate has passed on the live evaluation. One transition writes the intent
 * unit's pass loop and its outputs (the plan, board and animatic digests), locks intent, and reconciles the produce units to
 * the plan's shots: a new shot gets a unit, a kept shot keeps its state, and a dropped shot's unit leaves the run. Its
 * evidence stays in the run's evidence. It runs again on every re-lock.
 */
export async function lockStudioIntent(db: StateDatabase, address: StudioAddress, options: StudioGateLeaseOptions): Promise<StudioLockResult> {
 const { view, fence } = await captureView(db, address, options.release);
 const intent = unitViewOf(view.evaluation.graph, INTENT_UNIT.id);
 if (intent === undefined) throw new StudioControllerRefused("the run holds no intent unit", [INTENT_UNIT.id]);
 const notPassed = intent.gates.filter((gate) => gate.status !== "passed");
 if (notPassed.length > 0) {
  throw new StudioControllerRefused("intent is not locked: its gates have not all passed", notPassed.map((gate) => `${gate.id} is ${gate.status}: ${gate.reason}`));
 }
 const outputs = liveResolveOutputs(INTENT_UNIT, view.state);
 if (outputs === null) throw new StudioControllerRefused("intent has no current plan, board and animatic to lock", ["production-plan, board or animatic is missing"]);
 const audio = (view.state.medium ?? "picture") === "audio";
 const plan = audio ? view.state.audioPlan : view.state.plan;
 if (plan === null || plan === undefined) throw new StudioControllerRefused("the plan does not compile", ["the audio plan is missing"]);
 if (!plan.ok) throw new StudioControllerRefused("the plan does not compile", plan.failures.map((failure) => `${failure.field}: ${failure.reason}`));

 const at = iso(nowOf(options));
 const run = view.run.run;
 const intentUnit = stationOf(run, "intent").units.find((unit) => unit.id === INTENT_UNIT.id);
 if (intentUnit === undefined) throw new StudioControllerRefused("the run holds no intent unit", [INTENT_UNIT.id]);
 const produce = stationOf(run, "produce");
 const pipeline = studioPipelineFor(view.state.medium ?? "picture");
 const produceUnits = produceUnitsOf(produce.units, studioProduceRefs(view.state));
 const units = produceUnits.map((unit) => unit.id);
 const removed = produce.units.map((unit) => unit.id).filter((id) => !units.includes(id));
 const next: BacklotRunState = {
  ...run,
  updatedAt: at,
  activeStationIndex: run.stations.findIndex((station) => station.slug === "produce"),
  stations: run.stations.map((station): StationRunState => {
   if (station.slug === "intent") return { ...station, status: "locked", lockedAt: at, units: [{ ...intentUnit, outputs, beats: passLoopOf("intent", at, pipeline) }] };
   if (station.slug === "produce") return { ...station, status: station.status === "locked" ? "locked" : "active", units: produceUnits };
   return station;
  }),
 };
 const committed = await commitLock(db, address, view, fence, { ...view.run, run: next }, "studio.lock", asJson({ station: "intent", outputs, units, removed }), options);
 return { ...committed, units };
}

/**
 * Resolves every produce unit whose gates have all passed (L35): the unit takes its pass loop and its live outputs (the
 * accepted take, the audio media, or the edit decision). A unit whose recorded outputs no longer match is resolved again.
 * Idempotent: with nothing to resolve it commits nothing and returns the production and head unchanged.
 */
export async function resolveStudioUnits(db: StateDatabase, address: StudioAddress, options: StudioGateLeaseOptions): Promise<StudioLockResult> {
 const { view, fence } = await captureView(db, address, options.release);
 const at = iso(nowOf(options));
 const resolved: string[] = [];
 const passLoop = passLoopOf("produce", at, studioPipelineFor(view.state.medium ?? "picture"));
 const units = stationOf(view.run.run, "produce").units.map((unit): UnitRunState => {
  const ref = studioUnitOf(unit.id);
  if (ref === null || !PRODUCE_KINDS.includes(ref.kind)) return unit;
  const judged = unitViewOf(view.evaluation.graph, unit.id);
  if (judged === undefined || judged.gates.length === 0 || judged.gates.some((gate) => gate.status !== "passed") || judged.status === "passed") return unit;
  const outputs = liveResolveOutputs(ref, view.state);
  if (outputs === null) return unit;
  resolved.push(unit.id);
  return { ...unit, outputs, beats: passLoop };
 });
 if (resolved.length === 0) return { production: view.production, head: view.head, units: [] };

 const next: BacklotRunState = {
  ...view.run.run,
  updatedAt: at,
  stations: view.run.run.stations.map((station): StationRunState => (station.slug === "produce" ? { ...station, units } : station)),
 };
 const committed = await commitLock(db, address, view, fence, { ...view.run, run: next }, "studio.resolve", asJson({ station: "produce", resolved }), options);
 return { ...committed, units: resolved };
}

/**
 * The exact recording revisions the locked cut is made from: those its sound edit places, and the program mix it made, whose
 * inputs name them. A take that was replaced stays indexed under its old artifact id, and is not part of the cut. Until a cut
 * exists there is nothing to name, so the current takes stand in for it.
 */
function lockedCutRecordings(state: StudioBindingState): ArtifactRef[] {
 const program = state.artifacts.get(studioFinalProgramArtifact(state.medium));
 const sound = validateSoundEdit(state.artifacts.get("sound-edit")?.content);
 const placed = studioRecordingLineage(sound.valid ? Object.values(sound.value.placements).map((placement) => placement.artifact) : []);
 if (program === undefined && placed.length === 0) {
  const set = validateRecordingSet(state.artifacts.get("recording-set")?.content);
  return studioRecordingLineage(set.valid ? set.value.items.flatMap((item) => item.file === null ? [] : [item.file]) : []);
 }
 return [...placed, ...(program === undefined ? [] : [{ artifactId: program.artifactId, revision: program.revision, digest: program.digest }])];
}

/**
 * A sound-only production locks only while every recording in its locked cut has consent on record. The check reads the rights again where the
 * lock commits (the returned fence runs in that transaction), so a withdrawal cannot slip in after the check. Null for a picture
 * production, whose rights the release covers.
 */
async function recordingConsentFence(db: StateDatabase, address: StudioAddress, view: LockableView, options: StudioGateLeaseOptions): Promise<((reader: Pick<StateTransaction, "get">) => Promise<void>) | null> {
 if (view.state.medium !== "audio") return null;
 const refs = lockedCutRecordings(view.state);
 const scope = { refs, digests: refs.map((ref) => ref.digest) };
 const snapshot = await captureStudioAudioConsent(db, address, scope);
 const check = async (reader: Pick<StateTransaction, "get">): Promise<void> => {
  const held = await studioAudioReviewConsent(reader, address, iso(nowOf(options)), snapshot, scope);
  if (!held.covered) throw new StudioControllerRefused("produce is not locked: a recording has no consent on record", [`recording consent is ${held.reason}`]);
 };
 await check(db);
 return check;
}

/**
 * Locks produce (L33). Refused naming each unit that has not passed, and refused until intent has locked. With every produce
 * unit passed, one transition writes the cut manifest into the studio.lock history event, locks produce, and creates the
 * deliver unit. The revision moves once. A produce lock on the same cut manifest as the latest one is refused as a duplicate;
 * a changed manifest with every unit passed locks again (S8 decision 5).
 */
export async function lockStudioProduce(db: StateDatabase, address: StudioAddress, options: StudioGateLeaseOptions & { readonly finalAcceptance?: StudioProduceFinalAcceptance }): Promise<StudioLockResult> {
 const { view, fence } = await captureView(db, address, options.release);
 const intent = view.evaluation.graph.stations.find((station) => station.id === "intent");
 if (intent?.status !== "passed") throw new StudioControllerRefused("produce waits for intent to lock", [`intent is ${intent?.status ?? "absent"}`]);
 const consentFence = await recordingConsentFence(db, address, view, options);
 const manifest = cutManifestOf(view, view.evaluation);
 const manifestDigest = studioDigest(manifest);
 if (stationOf(view.run.run, "produce").status === "locked") {
  const locked = await lockedManifestOf(db, address, view.head);
  if (locked !== null && studioDigest(locked) === manifestDigest) throw new StateConflict("produce is already locked on this cut manifest");
 }
 const units = view.evaluation.graph.stations.find((station) => station.id === "produce")?.units ?? [];
 if (units.length === 0) throw new StudioControllerRefused("produce has no units to lock", ["the run holds no produce unit"]);
 const notPassed = units.filter((unit) => unit.status !== "passed");
 if (notPassed.length > 0) {
  throw new StudioControllerRefused("produce is not locked: a unit has not passed", notPassed.map((unit) => `${unit.id} is ${unit.status}: ${unit.reason}`));
 }

 const at = iso(nowOf(options));
 const run = view.run.run;
 const next: BacklotRunState = {
  ...run,
  updatedAt: at,
  activeStationIndex: run.stations.findIndex((station) => station.slug === "deliver"),
  stations: run.stations.map((station): StationRunState => {
   if (station.slug === "produce") return { ...station, status: "locked", lockedAt: at };
   if (station.slug === "deliver") return { ...station, status: "active", units: withDeliverUnit(station.units, [manifestDigest]) };
   return station;
  }),
 };
 const ids = units.map((unit) => unit.id);
 const accepted = options.finalAcceptance;
 const finalArtifact = studioFinalProgramArtifact(view.state.medium);
 const acceptanceGuard = accepted === undefined ? undefined : async (tx: StateTransaction): Promise<void> => {
  const [calls, source, finished] = await Promise.all([
   readStageCallsHead(tx, address, "qc"),
   readStageSourceFence(tx, address, accepted.binding.source.series?.id ?? null),
   tx.get<{ readonly revision: number; readonly digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, finalArtifact)),
  ]);
  const ref = accepted.binding.binding.artifacts.find((item) => item.artifactId === finalArtifact);
  if (studioDigest(calls) !== studioDigest(accepted.callsHead) || studioDigest(source) !== studioDigest(accepted.binding.source)
   || ref === undefined || finished?.revision !== ref.revision || finished.digest !== ref.digest) {
   throw new StateConflict("the final checks acceptance or its render moved");
  }
  const call = stageCallState(await readStageCalls(tx, address, "qc", calls), accepted.binding.binding.digest);
  if (call?.call !== "accept" || studioDigest(call.binding) !== studioDigest(accepted.binding.binding)) {
   throw new StateConflict("the final checks acceptance or its assembly binding moved");
  }
  for (const input of accepted.inputs ?? []) {
   const head = await readStageCallsHead(tx, address, input.stageId);
   if (studioDigest(head) !== studioDigest(input.callsHead)) throw new StateConflict(`the ${input.stageId} call moved after final checks were accepted`);
   const held = head === null ? undefined : stageCallState(await readStageCalls(tx, address, input.stageId, head), input.binding.binding.digest);
   if (held?.call !== "accept") throw new StateConflict(`the ${input.stageId} acceptance was withdrawn after final checks were accepted`);
  }
 };
 const guard = consentFence === null ? acceptanceGuard : async (tx: StateTransaction): Promise<void> => {
  await consentFence(tx);
  await acceptanceGuard?.(tx);
 };
 const committed = await commitLock(db, address, view, fence, { ...view.run, run: next }, "studio.lock", asJson({ station: "produce", manifest }), options, guard);
 return { ...committed, units: ids };
}
