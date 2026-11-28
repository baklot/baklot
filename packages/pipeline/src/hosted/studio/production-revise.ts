/**
 * What a person's Send back and an agent's request ask the production to make again (L-PROD 3.3, 3.4, 4.8). The agent turns the notes
 * into one request (a unit, a steering note, the guarantees the change needs); this validates it against what the stage really makes,
 * wakes the driver with it, and reads it back for the driver. The units are the stage's own: `line/<id>` for Narration, `cue/<k>` for
 * Music, `scene/<id>` for Sound effects, and a shot for Takes and Shot review. `audio` asks for every unit of an audio stage. A request
 * that names anything else is refused and starts nothing. The request starts no spend of its own: the Send back it answers is the
 * person's act that the ceiling was shown for.
 */
import { studioAgentCandidateHeadSchema, studioAgentCandidateSchema, type StudioAgentCandidate } from "../../../../core/src/studio/agent-work.ts";
import type { CreativeStation } from "../../../../core/src/studio/common.ts";
import { StateConflict } from "../production-state.ts";
import { agentCandidateHeadPath, agentCandidatePath } from "./agent-records.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import type { StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { readStudioProductionView } from "./controller.ts";
import { studioActAnchorShot } from "./production-authority.ts";
import { readStudioAudioOwed, studioAudioUnitsOf, type StudioAudioStage, type StudioAudioUnit } from "./production-audio-read.ts";
import type { StudioProductionRead } from "./production-read.ts";
import { readStageCalls, readStageNotes } from "./stage-calls.ts";

/** The stages whose generation requests the production answers. */
export const STUDIO_REVISE_STAGES = ["takes", "shot-review", "voice", "score", "sound"] as const satisfies readonly CreativeStation[];
export type StudioReviseStage = (typeof STUDIO_REVISE_STAGES)[number];

export const studioReviseStageOf = (stageId: string): StudioReviseStage | null => STUDIO_REVISE_STAGES.find((stage) => stage === stageId) ?? null;

export interface StudioReviseRequest {
  readonly stageId: string;
  readonly candidateId: string;
  readonly generation: { readonly unit: string; readonly steeringNote: string; readonly requirements: readonly { readonly guarantee: string; readonly reason: string }[] };
  readonly noteIds: readonly string[];
}

export type StudioReviseUnits =
  | { readonly ok: true; readonly keys: readonly string[] }
  | { readonly ok: false; readonly reason: string };

/** The unit keys an audio stage's request may name, resolved against what the stage makes. */
export function studioAudioReviseUnits(unit: string, units: readonly StudioAudioUnit[]): StudioReviseUnits {
  if (unit === "audio") return units.length === 0 ? { ok: false, reason: "The stage makes nothing yet." } : { ok: true, keys: units.map((item) => item.key) };
  return units.some((item) => item.key === unit) ? { ok: true, keys: [unit] } : { ok: false, reason: `${unit} is not something this stage makes.` };
}

/** The shot a picture request names: `shot/<id>`, `take/<id>` or `still/<id>`, resolved against the shot list. */
export function studioPictureReviseShot(unit: string, shotIds: readonly string[]): { readonly ok: true; readonly shotId: string } | { readonly ok: false; readonly reason: string } {
  const match = /^(?:shot|take|still)\/([A-Za-z0-9][A-Za-z0-9._~-]*)$/.exec(unit);
  if (match === null || !shotIds.includes(match[1]!)) return { ok: false, reason: `${unit} is not a shot of this production.` };
  return { ok: true, shotId: match[1]! };
}

/**
 * Validates a generation request against the stage and wakes the driver with it. A request that names a unit the stage does not make
 * is refused before anything is started.
 */
export async function studioProductionRevise(rt: StudioRuntime, address: StudioAddress, request: StudioReviseRequest): Promise<void> {
  const stage = studioReviseStageOf(request.stageId);
  if (stage === null) throw new StateConflict(`${request.stageId} makes nothing from a request`);
  const view = await readStudioProductionView(rt.db, address, rt.release ?? null);
  const shotIds = view.state.plan.ok ? view.state.plan.plan.shots.map((shot) => shot.id) : [];
  const listed = stage === "voice" || stage === "score" || stage === "sound" ? studioAudioUnitsOf(view.state, stage) : null;
  const picture = studioPictureReviseShot(request.generation.unit, shotIds);
  const checked: StudioReviseUnits = listed === null
    ? picture.ok ? { ok: true, keys: [picture.shotId] } : picture
    : listed.kind === "ready" ? studioAudioReviseUnits(request.generation.unit, listed.units) : { ok: false, reason: listed.reason };
  if (!checked.ok) throw new StateConflict(checked.reason);
  // An agent turns the person's notes into a request. It may word the change and name the guarantees, never widen the Send back: a unit the
  // newest Send back did not note is refused here, and the driver makes only noted units whatever a stored request names.
  const noted: ReadonlySet<string> | null = listed === null
    ? await studioNotedShots(rt, address, stage, shotIds)
    : listed.kind === "ready" && view.state.plan.ok ? new Set((await readStudioAudioOwed(rt.db, address, stage as StudioAudioStage, listed.units, view.state.plan.plan))?.units.keys() ?? []) : null;
  const outside = noted === null ? checked.keys : checked.keys.filter((key) => !noted.has(key));
  if (outside.length > 0) throw new StateConflict(noted === null || noted.size === 0 ? "Nothing was sent back to ask this of." : `${outside.join(", ")} ${outside.length === 1 ? "was" : "were"} not named by the Send back.`);
  await rt.production?.afterAct(rt, address, { kind: "agent_request", stageId: stage, candidateId: request.candidateId });
}

/** What a unit is asked for again with: the words, and when the ask was made. */
export interface StudioRevisedUnit { readonly steering: string; readonly at: number; readonly requirements: readonly string[]; /** The agent request the ask is answering, or null for a person's note alone. */ readonly candidateId: string | null }

async function currentRequest(rt: StudioRuntime, address: StudioAddress, stage: StudioReviseStage): Promise<StudioAgentCandidate | null> {
  const rawHead = await rt.db.get<unknown>(agentCandidateHeadPath(address, stage));
  const head = rawHead === null ? null : studioAgentCandidateHeadSchema.safeParse(rawHead);
  if (head === null || !head.success || head.data.candidateId === null) return null;
  const raw = await rt.db.get<unknown>(agentCandidatePath(address, head.data.candidateId));
  const parsed = raw === null ? null : studioAgentCandidateSchema.safeParse(raw);
  if (parsed === null || !parsed.success || parsed.data.state !== "current" || parsed.data.kind !== "generation_request" || parsed.data.generation === null) return null;
  return parsed.data;
}

/**
 * The current generation request of a stage that answers the person's newest Send back, with its units resolved, or null. A request older
 * than the newest call answered an earlier ask; a stage whose newest call is an Accept has nothing asked of it.
 */
export async function readStudioRequestedUnits(rt: StudioRuntime, address: StudioAddress, stage: StudioReviseStage, resolve: (unit: string) => readonly string[] | null): Promise<ReadonlyMap<string, StudioRevisedUnit> | null> {
  const candidate = await currentRequest(rt, address, stage);
  if (candidate === null || candidate.generation === null) return null;
  const last = (await readStageCalls(rt.db, address, stage)).at(-1);
  const at = Date.parse(candidate.createdAt);
  if (last === undefined || last.call !== "send_back" || Date.parse(last.createdAt) > at) return null;
  const keys = resolve(candidate.generation.unit);
  if (keys === null) return null;
  const asked = new Map<string, StudioRevisedUnit>();
  const requirements = candidate.generation.requirements.map((item) => item.guarantee);
  for (const key of keys) asked.set(key, { steering: candidate.generation.steeringNote, at, requirements, candidateId: candidate.candidateId });
  return asked;
}

const STEERING_LINE = 200;
const STEERING_LINES = 8;

/** A note's words as the lines a take is steered by, each within the bound a request line has. */
export function studioSteeringLines(words: string): readonly string[] {
  return words.split("\n").map((line) => line.trim().slice(0, STEERING_LINE)).filter((line) => line !== "").slice(0, STEERING_LINES);
}

/** The shots the notes of a Send back are pinned to, with the notes' words. A note pinned to no shot names none. */
export async function studioNotedShotsOfCall(rt: StudioRuntime, address: StudioAddress, stage: StudioReviseStage, noteIds: readonly string[], shotIds: readonly string[]): Promise<ReadonlySet<string>> {
  return new Set((await notedShotBodies(rt, address, stage, noteIds, shotIds)).keys());
}

async function notedShotBodies(rt: StudioRuntime, address: StudioAddress, stage: StudioReviseStage, noteIds: readonly string[], shotIds: readonly string[]): Promise<Map<string, string[]>> {
  const bodies = new Map<string, string[]>();
  for (const { note, withdrawal } of await readStageNotes(rt.db, address, stage)) {
    if (!noteIds.includes(note.id) || withdrawal !== null || note.anchor === null) continue;
    const shotId = studioActAnchorShot(note.anchor);
    if (shotId !== null && shotIds.includes(shotId)) bodies.set(shotId, [...(bodies.get(shotId) ?? []), note.body]);
  }
  return bodies;
}

/** The shots the newest Send back of Takes or Shot review names, or null when the newest call is not a Send back. */
export async function studioNotedShots(rt: StudioRuntime, address: StudioAddress, stage: StudioReviseStage, shotIds: readonly string[]): Promise<ReadonlySet<string> | null> {
  const last = (await readStageCalls(rt.db, address, stage)).at(-1);
  if (last === undefined || last.call !== "send_back") return null;
  return new Set((await notedShotBodies(rt, address, stage, last.noteIds, shotIds)).keys());
}

/**
 * The shots the newest Send back of Takes or Shot review asks a take of: each shot a note is pinned to, with the notes' words, unless the
 * shot's take is newer than the call. An agent's current request for the stage replaces the words. A note pinned to no shot asks for
 * nothing (the call's ceiling is for the shots it names).
 */
export async function readStudioTakeAsks(rt: StudioRuntime, address: StudioAddress, read: StudioProductionRead): Promise<ReadonlyMap<string, StudioRevisedUnit>> {
  const asks = new Map<string, StudioRevisedUnit>();
  const shotIds = read.shots.map((item) => item.shot.id);
  for (const stage of ["takes", "shot-review"] as const) {
    const last = (await readStageCalls(rt.db, address, stage)).at(-1);
    if (last === undefined || last.call !== "send_back") continue;
    const at = Date.parse(last.createdAt);
    const bodies = await notedShotBodies(rt, address, stage, last.noteIds, shotIds);
    const requested = await readStudioRequestedUnits(rt, address, stage, (unit) => {
      const named = studioPictureReviseShot(unit, shotIds);
      return named.ok ? [named.shotId] : null;
    });
    for (const [shotId, words] of bodies) {
      const steering = requested?.get(shotId)?.steering ?? words.join("\n");
      const item = read.shots.find((entry) => entry.shot.id === shotId);
      if (item === undefined || !item.take.ok) continue;
      const made = await readStudioArtifact(rt.db, { ...address, artifactId: item.take.artifactId });
      if (made !== null && Date.parse(made.revision.createdAt) >= at) continue;
      const previous = asks.get(shotId);
      if (previous === undefined || previous.at < at) asks.set(shotId, { steering, at, requirements: requested?.get(shotId)?.requirements ?? [], candidateId: requested?.get(shotId)?.candidateId ?? null });
    }
  }
  return asks;
}
