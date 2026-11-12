/**
 * The pass loop and the locks of a studio production (Phase C3 slice S8; L32 to L35 of
 * docs/plans/studio-application/phase-c3-c4/DISPATCH.md).
 *
 * Every function here is one transition. It reads the view, decides, and commits through commitStudioTransition, which
 * checks the production revision, the controller head and the outstanding actions before it writes (L18). A refusal names
 * its reasons and writes nothing.
 *
 * Intent lock (L34): every intent gate has passed, so the intent unit takes its pass loop and its outputs (the plan, board
 * and animatic digests), intent locks, and the produce units reconcile to the plan's shots. Resolve (L35): every produce
 * unit whose gates have all passed takes its pass loop and its live outputs. Produce lock (L33): every produce unit has
 * passed, so the cut manifest is written, produce locks and deliver is created.
 */
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import { getDefaultPipelineSpec } from "../../gates.ts";
import type { BacklotRunState, StationRunState, UnitBeat, UnitRunState } from "../../run.ts";
import type { StationSlug } from "../../schema.ts";
import { StateConflict, type Json, type StateDatabase } from "../production-state.ts";
import {
 AUDIO_UNIT,
 CUT_UNIT,
 DELIVER_UNIT,
 INTENT_UNIT,
 STUDIO_UNIT_GATES,
 shotUnit,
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
 type StudioAddress,
 type StudioCommitted,
} from "./controller-core.ts";

/** A transition's result: the committed production and head, and the unit ids the transition resolved or reconciled. */
export type StudioLockResult = StudioCommitted & { readonly units: readonly string[] };

/** The view of a production that may move: started, active, and bound to the current plan pointer. */
type LockableView = StudioProductionView & { readonly head: StudioControllerHead; readonly run: StudioRunValue; readonly evaluation: StudioEvaluation };

/** The unit kinds the produce station carries (03 section 1.2). Each one resolves to its live outputs (L35). */
const PRODUCE_KINDS: readonly string[] = ["shot", "audio", "cut"];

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

function stationOf(run: BacklotRunState, slug: StationSlug): StationRunState {
 const station = run.stations.find((item) => item.slug === slug);
 if (station === undefined) throw new StudioControllerRefused(`the run holds no ${slug} station`, [slug]);
 return station;
}

/** The pass loop of a station's units (L34): make, challenge and the terminal resolve worker, from the station spec. */
function passLoopOf(slug: StationSlug, at: string): UnitBeat[] {
 const station = getDefaultPipelineSpec().stations.find((item) => item.slug === slug);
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

/** The produce units of the plan's shots, then audio and cut (L34). A kept unit keeps its state; a new one starts pending. */
function produceUnitsOf(existing: readonly UnitRunState[], shotIds: readonly string[]): UnitRunState[] {
 const held = new Map(existing.map((unit) => [unit.id, unit] as const));
 const wanted: readonly StudioUnitRef[] = [...shotIds.map((shotId) => shotUnit(shotId)), AUDIO_UNIT, CUT_UNIT];
 return wanted.map(
  (ref) => held.get(ref.id) ?? { id: ref.id, outputs: [], requiredGates: [...STUDIO_UNIT_GATES[ref.kind as "shot" | "audio" | "cut"]], beats: [], gates: {} },
 );
}

/** The deliver unit, created by the produce lock (L33). Kept when the station already holds it. */
function withDeliverUnit(units: readonly UnitRunState[]): UnitRunState[] {
 if (units.some((unit) => unit.id === DELIVER_UNIT.id)) return [...units];
 return [...units, { id: DELIVER_UNIT.id, outputs: [], requiredGates: [...STUDIO_UNIT_GATES.deliver], beats: [], gates: {} }];
}

/** The cut manifest a produce lock writes (L33): the edit decision, the cut lock decisions, the masters and every produce unit's bindings. */
function cutManifestOf(view: LockableView) {
 const cutLockDecisionIds = view.human.evidence
  .filter((item) => item.unitId === CUT_UNIT.id && item.gate === "cut_lock")
  .map((item) => item.evidenceId)
  .sort();
 const masterDigests = [...view.state.artifacts.values()]
  .filter((artifact) => artifact.type === "master")
  .map((artifact) => ({ artifactId: artifact.artifactId, digest: artifact.digest }))
  .sort((a, b) => (a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0));
 const unitBindings = Object.fromEntries(view.evaluation.units.filter((item) => PRODUCE_KINDS.includes(item.unit.kind)).map((item) => [item.unit.id, item.bindings]));
 return { editDecisionDigest: view.state.artifacts.get("edit-decision")?.digest ?? null, cutLockDecisionIds, masterDigests, unitBindings };
}

/** Commits one lock or resolve transition: the fences are the view's revision and head, and no action may be outstanding. */
async function commitLock(db: StateDatabase, address: StudioAddress, view: LockableView, run: StudioRunValue, kind: string, payload: Json, options: StudioGateLeaseOptions): Promise<StudioCommitted> {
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
 const view = await lockableView(db, address, options.release);
 const intent = unitViewOf(view.evaluation.graph, INTENT_UNIT.id);
 if (intent === undefined) throw new StudioControllerRefused("the run holds no intent unit", [INTENT_UNIT.id]);
 const notPassed = intent.gates.filter((gate) => gate.status !== "passed");
 if (notPassed.length > 0) {
  throw new StudioControllerRefused("intent is not locked: its gates have not all passed", notPassed.map((gate) => `${gate.id} is ${gate.status}: ${gate.reason}`));
 }
 const outputs = liveResolveOutputs(INTENT_UNIT, view.state);
 if (outputs === null) throw new StudioControllerRefused("intent has no current plan, board and animatic to lock", ["production-plan, board or animatic is missing"]);
 const plan = view.state.plan;
 if (!plan.ok) throw new StudioControllerRefused("the plan does not compile", plan.failures.map((failure) => `${failure.field}: ${failure.reason}`));

 const at = iso(nowOf(options));
 const run = view.run.run;
 const intentUnit = stationOf(run, "intent").units.find((unit) => unit.id === INTENT_UNIT.id);
 if (intentUnit === undefined) throw new StudioControllerRefused("the run holds no intent unit", [INTENT_UNIT.id]);
 const produce = stationOf(run, "produce");
 const produceUnits = produceUnitsOf(produce.units, plan.plan.shots.map((shot) => shot.id));
 const units = produceUnits.map((unit) => unit.id);
 const removed = produce.units.map((unit) => unit.id).filter((id) => !units.includes(id));
 const next: BacklotRunState = {
  ...run,
  updatedAt: at,
  activeStationIndex: run.stations.findIndex((station) => station.slug === "produce"),
  stations: run.stations.map((station): StationRunState => {
   if (station.slug === "intent") return { ...station, status: "locked", lockedAt: at, units: [{ ...intentUnit, outputs, beats: passLoopOf("intent", at) }] };
   if (station.slug === "produce") return { ...station, status: station.status === "locked" ? "locked" : "active", units: produceUnits };
   return station;
  }),
 };
 const committed = await commitLock(db, address, view, { ...view.run, run: next }, "studio.lock", asJson({ station: "intent", outputs, units, removed }), options);
 return { ...committed, units };
}

/**
 * Resolves every produce unit whose gates have all passed (L35): the unit takes its pass loop and its live outputs (the
 * accepted take, the audio media, or the edit decision). A unit whose recorded outputs no longer match is resolved again.
 * Idempotent: with nothing to resolve it commits nothing and returns the production and head unchanged.
 */
export async function resolveStudioUnits(db: StateDatabase, address: StudioAddress, options: StudioGateLeaseOptions): Promise<StudioLockResult> {
 const view = await lockableView(db, address, options.release);
 const at = iso(nowOf(options));
 const resolved: string[] = [];
 const passLoop = passLoopOf("produce", at);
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
 const committed = await commitLock(db, address, view, { ...view.run, run: next }, "studio.resolve", asJson({ station: "produce", resolved }), options);
 return { ...committed, units: resolved };
}

/**
 * Locks produce (L33). Refused naming each unit that has not passed, and refused until intent has locked. With every produce
 * unit passed, one transition writes the cut manifest into the studio.lock history event, locks produce, and creates the
 * deliver unit. The revision moves once.
 */
export async function lockStudioProduce(db: StateDatabase, address: StudioAddress, options: StudioGateLeaseOptions): Promise<StudioLockResult> {
 const view = await lockableView(db, address, options.release);
 const intent = view.evaluation.graph.stations.find((station) => station.id === "intent");
 if (intent?.status !== "passed") throw new StudioControllerRefused("produce waits for intent to lock", [`intent is ${intent?.status ?? "absent"}`]);
 if (stationOf(view.run.run, "produce").status === "locked") throw new StateConflict("produce is already locked");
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
   if (station.slug === "deliver") return { ...station, status: "active", units: withDeliverUnit(station.units) };
   return station;
  }),
 };
 const ids = units.map((unit) => unit.id);
 const committed = await commitLock(db, address, view, { ...view.run, run: next }, "studio.lock", asJson({ station: "produce", manifest: cutManifestOf(view) }), options);
 return { ...committed, units: ids };
}
