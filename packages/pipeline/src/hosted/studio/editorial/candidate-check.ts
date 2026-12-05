import { findSpeechConflicts, type SpeechSpan } from "../../../../../core/src/speech.ts";
import type { StageNoteAnchor } from "../../../../../core/src/studio/stage-note.ts";
import { planTransitionOf } from "../../../../../core/src/studio/documents/index.ts";
import { validateSoundEdit } from "../../../../../core/src/studio/documents/sound-edit.ts";
import { validateTimeline } from "../../../../../core/src/studio/documents/timeline.ts";
import { validateScript } from "../../../../../core/src/studio/documents/script.ts";
import { validateStoredTransitionIntent } from "../../../../../core/src/studio/documents/transition-intent.ts";
import { validateStoredTransition } from "../../../../../core/src/studio/documents/transition.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { passageUnit, studioDigest, studioPassageResolve, type StudioBindingState, type StudioRuntime } from "../contract.ts";
import { readStudioProductionView, unitViewOf } from "../controller.ts";
import type { StudioAddress } from "../controller-core.ts";
import { studioJoinsOf, type StudioJoin } from "../joins/joins.ts";
import { readStageBinding, readStageCalls, readStageCallsHead, readStageNotes, stageCallState } from "../stage-calls.ts";
import { loadStudioStageRegistry } from "../stage-registry.ts";
import { studioTransitionsRole } from "../joins/applicability.ts";
import { studioCutJoinFindings, studioCutJoinsOf, studioCutStarts } from "./cut-joins.ts";
import type { StudioStageModule } from "../stages/generic.ts";
import { readMediaFacts } from "./facts.ts";
import { cutModelOf, cutReviewTracks, cutVoiceSpeakers, type StudioCutItem, type StudioCutModel } from "./cut-model.ts";
import { studioRenderableJoin, studioTransitionOverlap } from "../../../../../core/src/studio/joins.ts";
import { studioAudioCutRelations } from "./audio-cut.ts";
import { acceptedEditorialMedia, editorialPlanFacts, mediaFrames } from "./timing.ts";

const equal = (a: unknown, b: unknown): boolean => studioDigest(a) === studioDigest(b);

/**
 * The join a document makes in the plan, or undefined when it does not read. A working intent is the document as written. A contract
 * transition is the document as the compiler projects it (L-IJ 5.1), so a legacy overlap on a straight relation is left out on both sides.
 */
function planJoin(join: StudioJoin, content: unknown): unknown {
  if (join.kind === "intent") {
    const checked = validateStoredTransitionIntent(content);
    return checked.valid ? checked.value : undefined;
  }
  const checked = validateStoredTransition(content);
  return checked.valid ? planTransitionOf(checked.value) : undefined;
}

const overlaps = (a: number, duration: number, b: number, length: number): boolean => a < b + length && b < a + duration;
const keyOf = (item: StudioCutItem): string => `${item.track}\u0000${item.id}`;

function neighbours(model: StudioCutModel, id: string): readonly (string | null)[] {
  const picture = model.items.filter((item) => item.track === "V1");
  const index = picture.findIndex((item) => item.id === id);
  return [picture[index - 1]?.id ?? null, picture[index + 1]?.id ?? null];
}
function joinsOf(model: StudioCutModel, id: string): unknown {
  return model.joins.filter((join) => join.from === id || join.to === id).map(({ from, to, method, frames, effect }) => ({ from, to, method, frames, ...(effect === undefined ? {} : { effect }) }));
}
function itemChanged(base: StudioCutModel, next: StudioCutModel, item: StudioCutItem): boolean {
  const other = next.items.find((entry) => keyOf(entry) === keyOf(item));
  if (!other) return true;
  if (item.track === "V1") return !equal(item.source, other.source) || !equal(neighbours(base, item.id), neighbours(next, item.id)) || !equal(joinsOf(base, item.id), joinsOf(next, item.id));
  return !equal(item.placement, other.placement);
}

export interface EditorialPin {
  readonly start: number;
  readonly duration: number;
  readonly track: string | null;
  readonly items: readonly StudioCutItem[];
  readonly joins: readonly StudioCutModel["joins"][number][];
}
/** Resolve a pin against the base, not against a candidate that may have moved its contents. */
export function editorialPin(base: StudioCutModel, anchor: StageNoteAnchor | null): EditorialPin {
  let start = 0, duration = base.frames, track: string | null = null, id: string | null = null;
  if (anchor?.kind === "timeline") { start = anchor.start; duration = anchor.duration; track = anchor.track; id = anchor.item; }
  else if (anchor?.kind === "frame") { start = anchor.frame; duration = 1; }
  else if (anchor?.kind === "time") { start = Math.floor(anchor.ms * base.fps / 1000); duration = 1; }
  else if (anchor?.kind === "object") {
    const found = base.items.find((item) => item.id === anchor.objectId || item.shotId === anchor.objectId);
    if (found) { start = found.start; duration = found.duration; track = found.track; id = found.id; }
  }
  const pool = track === null ? base.items : cutReviewTracks(base).find((lane) => lane.id === track)?.items ?? [];
  const items = pool.filter((item) => id !== null ? item.id === id : overlaps(item.start, item.duration, start, duration));
  const joins = track !== null && track !== "V1" ? [] : base.joins.filter((join) => join.at >= start && join.at < start + duration);
  return { start, duration, track, items, joins };
}

/** A reply is valid only if the passage that was actually pinned changed. */
export function changedAt(base: StudioCutModel, candidate: StudioCutModel, anchor: StageNoteAnchor | null): { readonly changed: boolean; readonly what: readonly string[] } {
  if (anchor === null) {
    const changed = !equal(base.timeline, candidate.timeline) || !equal(base.soundEdit, candidate.soundEdit);
    return { changed, what: changed ? ["cut"] : [] };
  }
  const pin = editorialPin(base, anchor);
  const what = pin.items.filter((item) => itemChanged(base, candidate, item)).map((item) => item.id);
  for (const join of pin.joins) {
    if (!candidate.joins.some((other) => other.from === join.from && other.to === join.to && other.method === join.method && other.frames === join.frames)) what.push(`${join.from}~${join.to}`);
  }
  const baseKeys = new Set(base.items.map(keyOf));
  const laneKeys = pin.track === null ? null : new Set((cutReviewTracks(candidate).find((lane) => lane.id === pin.track)?.items ?? []).map(keyOf));
  for (const item of candidate.items) {
    if (item.track === "V1" || baseKeys.has(keyOf(item)) || (laneKeys !== null && !laneKeys.has(keyOf(item)))) continue;
    const shot = base.items.find((entry) => entry.track === "V1" && entry.id === item.shotId);
    if (shot && overlaps(shot.start, shot.duration, pin.start, pin.duration)) what.push(item.id);
  }
  if (pin.track === null || pin.track !== "V1") {
    const before = base.silences.filter((silence) => overlaps(silence.startFrame, silence.endFrame - silence.startFrame, pin.start, pin.duration));
    const after = candidate.silences.filter((silence) => overlaps(silence.startFrame, silence.endFrame - silence.startFrame, pin.start, pin.duration));
    if (!equal(before, after)) what.push("silence");
  }
  return { changed: what.length > 0, what };
}

export function compareCutVersions(base: StudioCutModel, candidate: StudioCutModel, spans: readonly (StageNoteAnchor | null)[] = []): {
  readonly picture: number; readonly sound: number; readonly passagePicture: number; readonly passageSound: number;
} {
  const changed = new Map<string, StudioCutItem>();
  const before = new Map(base.items.map((item) => [keyOf(item), item]));
  for (const item of base.items) if (itemChanged(base, candidate, item)) changed.set(keyOf(item), item);
  for (const item of candidate.items) if (!before.has(keyOf(item))) changed.set(keyOf(item), item);
  const items = [...changed.values()];
  const inPassage = (item: StudioCutItem) => spans.some((anchor) => {
    const pin = editorialPin(base, anchor);
    const lanes = pin.track === null ? null : cutReviewTracks(base).find((lane) => lane.id === pin.track)?.items ?? [];
    const inLane = lanes === null || lanes.some((entry) => keyOf(entry) === keyOf(item));
    return inLane && overlaps(item.start, item.duration, pin.start, pin.duration);
  });
  return { picture: items.filter((item) => item.track === "V1").length, sound: items.filter((item) => item.track !== "V1").length,
    passagePicture: items.filter((item) => item.track === "V1" && inPassage(item)).length,
    passageSound: items.filter((item) => item.track !== "V1" && inPassage(item)).length };
}

/** Read each join the plan uses at the exact revision and digest held by the production view. */
export async function editorialJoinIntents(rt: StudioRuntime, address: StudioAddress, state: StudioBindingState,
  artifact: typeof readStudioArtifact = readStudioArtifact) {
  if (!state.plan.ok || (!state.plan.plan.transitions?.length && ![...state.artifacts.keys()].some((id) => id.startsWith("transition-intent/")))) return [];
  const joins = studioJoinsOf(state.plan.plan, state.artifacts).joins;
  return Promise.all(joins.map(async (join) => {
    const id = `${join.kind === "intent" ? "transition-intent" : "transition"}/${join.from}~${join.to}`;
    const snapshot = state.artifacts.get(id);
    if (snapshot === undefined) throw new Error(`The accepted Transitions intent ${id} is unavailable.`);
    const found = await artifact(rt.db, { ...address, artifactId: id, revision: snapshot.revision });
    const current = found === null ? undefined : planJoin(join, found.content);
    if (found === null || found.revision.revision !== snapshot.revision || found.revision.digest !== snapshot.digest
      || studioDigest(found.content) !== snapshot.digest || current === undefined || !equal(current, planJoin(join, join.document))) {
      throw new Error(`The accepted Transitions intent ${id} at revision ${snapshot.revision} is unavailable or changed.`);
    }
    return { ref: { artifactId: id, revision: snapshot.revision, digest: snapshot.digest }, document: join.document };
  }));
}

/** A current person call must bind the same join and passage revisions as this production view. */
export async function editorialTransitionsAccepted(rt: StudioRuntime, address: StudioAddress, state: StudioBindingState): Promise<boolean> {
  const { binding } = await readStageBinding(rt.db, address, loadStudioStageRegistry().byId.bridges, rt.release ?? undefined);
  const head = await readStageCallsHead(rt.db, address, "bridges");
  if (head === null) return false;
  const call = stageCallState(await readStageCalls(rt.db, address, "bridges", head), binding.digest);
  if (call?.call !== "accept" || call.actor.kind !== "person") return false;
  const relevant = (id: string) => id.startsWith("transition/") || id.startsWith("transition-intent/") || id.startsWith("passage/");
  const bound = binding.artifacts.filter((ref) => relevant(ref.artifactId));
  const current = [...state.artifacts.values()].filter((snapshot) => relevant(snapshot.artifactId));
  if (bound.length !== current.length || current.some((snapshot) => !bound.some((ref) =>
    ref.artifactId === snapshot.artifactId && ref.revision === snapshot.revision && ref.digest === snapshot.digest))) return false;
  if (!state.plan.ok) return false;
  for (const join of studioJoinsOf(state.plan.plan, state.artifacts).joins) {
    const id = `${join.kind === "intent" ? "transition-intent" : "transition"}/${join.from}~${join.to}`;
    const snapshot = state.artifacts.get(id);
    const current = snapshot === undefined ? undefined : planJoin(join, snapshot.content);
    if (current === undefined || !equal(current, planJoin(join, join.document))) return false;
  }
  const plan = state.artifacts.get("production-plan");
  const currentPlan = await readStudioArtifact(rt.db, { ...address, artifactId: "production-plan" });
  if (!plan || !currentPlan || currentPlan.revision.revision !== plan.revision || currentPlan.revision.digest !== plan.digest) return false;
  return studioDigest(await readStageCallsHead(rt.db, address, "bridges")) === studioDigest(head);
}

type CandidateInput = Parameters<NonNullable<StudioStageModule["checkCandidate"]>>[2];
const sameRef = (a: { artifactId: string; revision: number; digest: string }, b: { artifactId: string; revision: number; digest: string } | undefined): boolean =>
  b !== undefined && a.artifactId === b.artifactId && a.revision === b.revision && a.digest === b.digest;

export async function checkEditorialCandidate(rt: StudioRuntime, address: StudioAddress, input: CandidateInput, ports: {
  readonly production?: typeof readStudioProductionView;
  readonly media?: typeof acceptedEditorialMedia;
  readonly facts?: typeof readMediaFacts;
  readonly artifact?: typeof readStudioArtifact;
  readonly notes?: typeof readStageNotes;
  readonly transitions?: typeof editorialTransitionsAccepted;
} = {}): Promise<readonly string[]> {
  const codes = new Set<string>();
  if (input.work.stageId === "cut" && !input.documents.some((item) => item.artifactId === "timeline")) codes.add("shot_missing");
  if ((input.work.stageId === "cut" || input.work.stageId === "sound-edit") && !input.documents.some((item) => item.artifactId === "sound-edit")) codes.add("sound_not_accepted");
  const view = await (ports.production ?? readStudioProductionView)(rt.db, address, rt.release ?? null);
  const { state } = view;
  if (state.medium === "audio") return checkAudioCandidate(rt, address, input, state, codes, ports);
  if (!state.plan.ok) return ["shot_missing"];
  const plan = state.plan.plan;
  const joinsAccepted = studioTransitionsRole(state) !== "joins" || await (ports.transitions ?? editorialTransitionsAccepted)(rt, address, state);
  if (!joinsAccepted) codes.add("transitions_not_accepted");
  else await editorialJoinIntents(rt, address, state, ports.artifact);
  const media = (ports.media ?? acceptedEditorialMedia)(state);
  const document = (id: string) => input.documents.find((item) => item.artifactId === id)?.content;
  const baseContent = (id: string) => input.base.find((item) => item.artifactId === id)?.content;
  const [currentTimeline, currentSound] = await Promise.all([
    (ports.artifact ?? readStudioArtifact)(rt.db, { ...address, artifactId: "timeline" }),
    (ports.artifact ?? readStudioArtifact)(rt.db, { ...address, artifactId: "sound-edit" }),
  ]);
  const timeline = validateTimeline(document("timeline") ?? baseContent("timeline") ?? currentTimeline?.content);
  const sound = validateSoundEdit(document("sound-edit") ?? baseContent("sound-edit") ?? currentSound?.content);
  if (!timeline.valid) return ["shot_missing"];
  if (!sound.valid) return ["sound_not_accepted"];
  const t = timeline.value, s = sound.value;
  if (t.fps !== plan.fps) codes.add("wrong_rate");
  // A passage is a valid item only once its unit has resolved on the live takes of its segments and the item names that resolve. It is
  // then the segments it joins, in plan order. An unresolved passage is refused as an accepted take is: the shots under it are not ready.
  const segmentsOf = new Map<string, readonly string[]>();
  for (const item of t.items) {
    if (item.kind !== "passage") continue;
    const planned = plan.passages.find((passage) => passage.id === item.passageId);
    const unit = passageUnit(item.passageId);
    const resolved = view.evaluation == null ? false : unitViewOf(view.evaluation.graph, unit.id)?.status === "passed";
    const target = planned === undefined ? 0 : planned.segments.reduce((sum, id) => sum + (plan.shots.find((shot) => shot.id === id)?.targetFrames ?? 0), 0);
    if (planned !== undefined && resolved && studioPassageResolve(state, item.passageId)?.digest === item.digest && item.durationInFrames === target) segmentsOf.set(item.passageId, planned.segments);
    else codes.add("take_not_accepted");
  }
  const shotIds = t.items.flatMap((item) => item.kind === "passage" ? segmentsOf.get(item.passageId) ?? [item.passageId] : [item.shotId]);
  const expected = plan.shots.map((shot) => shot.id);
  if (shotIds.length !== expected.length || new Set(shotIds).size !== expected.length || expected.some((id) => !shotIds.includes(id))
    || (input.work.kind !== "revise" && !equal(shotIds, expected))) codes.add("shot_missing");
  const digests = [...t.items.map((item) => item.kind === "take" ? item.take.digest : item.digest), ...Object.values(s.placements).map((item) => item.artifact.digest)];
  const facts = await (ports.facts ?? readMediaFacts)(rt.db, address, digests);
  for (const item of t.items) {
    if (item.kind === "passage") continue;
    if (item.kind !== "take" || !sameRef(item.take, media.takes.get(item.shotId))) { codes.add("take_not_accepted"); continue; }
    const available = mediaFrames(facts.get(item.take.digest), t.fps);
    if (available === null || item.outFrame > available) codes.add("short_source");
  }
  t.transitions.forEach((join, index) => {
    const drawn = studioRenderableJoin(join);
    if (drawn === null) { codes.add("unsupported_join"); return; }
    if (drawn.method === "cut") return;
    const left = t.items[index]!, right = t.items[index + 1]!;
    const length = (item: typeof left) => item.kind === "take" ? item.outFrame - item.inFrame : item.durationInFrames;
    const previous = t.transitions[index - 1];
    const next = t.transitions[index + 1];
    if (join.frames + (previous === undefined ? 0 : studioTransitionOverlap(previous)) > length(left)
      || join.frames + (next === undefined ? 0 : studioTransitionOverlap(next)) > length(right)) codes.add("handle_deficit");
  });
  const scriptDoc = state.artifacts.get("script");
  const script = scriptDoc?.content == null ? null : validateScript(scriptDoc.content);
  const starts = studioCutStarts(t, plan, segmentsOf);
  const speakers = cutVoiceSpeakers(plan);
  const speech: SpeechSpan[] = [];
  for (const [id, placement] of Object.entries(s.placements)) {
    const start = starts.get(placement.anchor.shotId);
    if (start === undefined) { codes.add("anchor_missing"); continue; }
    const accepted = placement.kind === "voice" ? media.voice.get(placement.artifact.artifactId.split("/")[1] ?? "")
      : placement.kind === "score" ? media.music.find((ref) => sameRef(placement.artifact, ref))
      : media.sounds.find((entry) => sameRef(placement.artifact, entry.ref))?.ref;
    if (!sameRef(placement.artifact, accepted)) codes.add("sound_not_accepted");
    const available = mediaFrames(facts.get(placement.artifact.digest), t.fps);
    if (available === null || placement.sourceInFrame + placement.durationInFrames > available) codes.add("short_source");
    if (placement.kind === "voice") {
      const lineId = placement.artifact.artifactId.split("/")[1];
      speech.push({ id, source: "cue", speakerId: lineId === undefined ? null : speakers.get(lineId) ?? null,
        startFrame: start + placement.anchor.offsetFrames, endFrame: start + placement.anchor.offsetFrames + placement.durationInFrames });
    }
  }
  if (findSpeechConflicts(speech).length > 0) codes.add("talk_over");
  const joins = joinsAccepted ? studioCutJoinsOf(state, segmentsOf) : [];
  for (const code of studioCutJoinFindings({ plan, timeline: t, soundEdit: s, joins, segmentsOf, starts })) codes.add(code);
  if (input.answers.some((answer) => !input.work.noteIds.includes(answer.noteId))) codes.add("unknown_note");
  if (input.work.kind === "revise") {
    const oldTimeline = validateTimeline(baseContent("timeline") ?? currentTimeline?.content);
    const oldSound = validateSoundEdit(baseContent("sound-edit") ?? currentSound?.content);
    if (oldTimeline.valid && oldSound.valid && !codes.has("anchor_missing")) {
      const base = cutModelOf(oldTimeline.value, oldSound.value, facts, script?.valid ? script.value : null);
      const candidate = cutModelOf(t, s, facts, script?.valid ? script.value : null);
      if (equal(oldTimeline.value, t) && equal(oldSound.value, s)) codes.add("nothing_changed");
      const notes = input.work.notesStageId === null ? [] : await (ports.notes ?? readStageNotes)(rt.db, address, input.work.notesStageId);
      for (const answer of input.answers) {
        const record = notes.find((entry) => entry.note.id === answer.noteId && input.work.noteIds.includes(answer.noteId));
        if (!record) { codes.add("unknown_note"); continue; }
        if (!changedAt(base, candidate, record.note.anchor).changed) codes.add(`unchanged_at_note:${answer.noteId}`);
      }
    }
  } else if (input.answers.length > 0) codes.add("unknown_note");
  return [...codes];
}

/**
 * The same rules for a sound-only cut: every recording is in the cut once, whole at most, in plan order, at the file the
 * production holds now; each hand-over is the one the editor wrote; every voice sits at its own recording; and two voices are
 * heard together only across a J-cut or L-cut, for as long as that hand-over overlaps and no longer.
 */
async function checkAudioCandidate(rt: StudioRuntime, address: StudioAddress, input: CandidateInput, state: StudioBindingState, codes: Set<string>, ports: {
  readonly facts?: typeof readMediaFacts;
  readonly artifact?: typeof readStudioArtifact;
  readonly notes?: typeof readStageNotes;
}): Promise<readonly string[]> {
  const geometry = editorialPlanFacts(state);
  if (geometry === null || !state.audioPlan?.ok) return ["shot_missing"];
  const document = (id: string) => input.documents.find((item) => item.artifactId === id)?.content;
  const baseContent = (id: string) => input.base.find((item) => item.artifactId === id)?.content;
  const [currentTimeline, currentSound] = await Promise.all([
    (ports.artifact ?? readStudioArtifact)(rt.db, { ...address, artifactId: "timeline" }),
    (ports.artifact ?? readStudioArtifact)(rt.db, { ...address, artifactId: "sound-edit" }),
  ]);
  const timeline = validateTimeline(document("timeline") ?? baseContent("timeline") ?? currentTimeline?.content);
  const sound = validateSoundEdit(document("sound-edit") ?? baseContent("sound-edit") ?? currentSound?.content);
  if (!timeline.valid) return ["shot_missing"];
  if (!sound.valid) return ["sound_not_accepted"];
  const t = timeline.value, s = sound.value;
  if (t.fps !== geometry.fps) codes.add("wrong_rate");
  const media = acceptedEditorialMedia(state);
  const expected = [...state.audioPlan.plan.recordings].sort((a, b) => a.order - b.order).map((recording) => recording.id);
  const placed = t.items.map((item) => item.kind === "passage" ? item.passageId : item.shotId);
  if (placed.length !== expected.length || new Set(placed).size !== expected.length || expected.some((id) => !placed.includes(id))
    || (input.work.kind !== "revise" && !equal(placed, expected))) codes.add("recording_missing");
  const facts = await (ports.facts ?? readMediaFacts)(rt.db, address, [...t.items.flatMap((item) => item.kind === "passage" ? [item.digest] : []), ...Object.values(s.placements).map((item) => item.artifact.digest)]);
  const lengths = new Map<string, number>();
  for (const item of t.items) {
    if (item.kind !== "passage") { codes.add("recording_not_current"); continue; }
    const file = media.voice.get(item.passageId);
    if (file === undefined || file.digest !== item.digest) { codes.add("recording_not_current"); continue; }
    const available = mediaFrames(facts.get(item.digest), t.fps);
    if (available === null || item.durationInFrames > available) codes.add("short_source");
    lengths.set(item.passageId, item.durationInFrames);
  }
  const relations = studioAudioCutRelations(state);
  t.transitions.forEach((join, index) => {
    if (join.method === "effect") codes.add("unsupported_join");
    const relation = relations.get(`${join.from}~${join.to}`);
    const authored = relation?.relation ?? "none";
    const overlap = authored === "j_cut" || authored === "l_cut";
    if (join.audioRelation !== authored || (overlap
      ? join.method !== "dissolve" || join.frames !== relation!.overlapFrames
      : join.method === "dissolve" && join.frames > 0)) codes.add("relation_mismatch");
    if (join.method !== "dissolve") return;
    const left = lengths.get(join.from), right = lengths.get(join.to);
    const previous = t.transitions[index - 1], next = t.transitions[index + 1];
    if (left === undefined || right === undefined || join.frames + (previous?.method === "dissolve" ? previous.frames : 0) > left
      || join.frames + (next?.method === "dissolve" ? next.frames : 0) > right) codes.add("handle_deficit");
  });
  const starts = new Map<string, number>();
  let position = 0;
  t.items.forEach((item, i) => {
    starts.set(item.kind === "passage" ? item.passageId : item.shotId, position);
    position += (item.kind === "take" ? item.outFrame - item.inFrame : item.durationInFrames) - (t.transitions[i]?.method === "dissolve" ? t.transitions[i]!.frames : 0);
  });
  const voices = new Map<string, { readonly passage: string; readonly start: number; readonly end: number }>();
  for (const [id, placement] of Object.entries(s.placements)) {
    const start = starts.get(placement.anchor.shotId);
    if (start === undefined) { codes.add("anchor_missing"); continue; }
    const accepted = placement.kind === "voice" ? media.voice.get(placement.artifact.artifactId.split("/")[1] ?? "")
      : placement.kind === "score" ? media.music.find((ref) => sameRef(placement.artifact, ref))
      : media.sounds.find((entry) => sameRef(placement.artifact, entry.ref))?.ref;
    if (!sameRef(placement.artifact, accepted)) codes.add("sound_not_accepted");
    const available = mediaFrames(facts.get(placement.artifact.digest), t.fps);
    if (available === null || placement.sourceInFrame + placement.durationInFrames > available) codes.add("short_source");
    if (placement.kind === "voice") voices.set(id, { passage: placement.anchor.shotId, start: start + placement.anchor.offsetFrames, end: start + placement.anchor.offsetFrames + placement.durationInFrames });
  }
  // Each recording has exactly one voice, at its own passage, and the only overlap a voice may have is its join's.
  for (const id of expected) {
    const matching = Object.entries(s.placements).filter(([, entry]) => entry.kind === "voice" && entry.artifact.artifactId.split("/")[1] === id);
    if (matching.length !== 1 || matching[0]![1].anchor.shotId !== id || matching[0]![1].anchor.offsetFrames !== 0) codes.add("line_off_shot");
  }
  const ids = [...voices.keys()];
  for (let a = 0; a < ids.length; a++) for (let b = a + 1; b < ids.length; b++) {
    const first = voices.get(ids[a]!)!, second = voices.get(ids[b]!)!;
    const overlap = Math.min(first.end, second.end) - Math.max(first.start, second.start);
    if (overlap <= 0) continue;
    const joined = t.transitions.find((join) => join.method === "dissolve" && (join.from === first.passage && join.to === second.passage || join.from === second.passage && join.to === first.passage));
    if (joined === undefined || overlap > joined.frames) codes.add("talk_over");
  }
  if (input.answers.some((answer) => !input.work.noteIds.includes(answer.noteId))) codes.add("unknown_note");
  if (input.work.kind === "revise") {
    const oldTimeline = validateTimeline(baseContent("timeline") ?? currentTimeline?.content);
    const oldSound = validateSoundEdit(baseContent("sound-edit") ?? currentSound?.content);
    if (oldTimeline.valid && oldSound.valid && !codes.has("anchor_missing")) {
      const base = cutModelOf(oldTimeline.value, oldSound.value, facts, null, null, "audio");
      const candidate = cutModelOf(t, s, facts, null, null, "audio");
      if (equal(oldTimeline.value, t) && equal(oldSound.value, s)) codes.add("nothing_changed");
      const notes = input.work.notesStageId === null ? [] : await (ports.notes ?? readStageNotes)(rt.db, address, input.work.notesStageId);
      for (const answer of input.answers) {
        const record = notes.find((entry) => entry.note.id === answer.noteId && input.work.noteIds.includes(answer.noteId));
        if (!record) { codes.add("unknown_note"); continue; }
        if (!changedAt(base, candidate, record.note.anchor).changed) codes.add(`unchanged_at_note:${answer.noteId}`);
      }
    }
  } else if (input.answers.length > 0) codes.add("unknown_note");
  return [...codes];
}
