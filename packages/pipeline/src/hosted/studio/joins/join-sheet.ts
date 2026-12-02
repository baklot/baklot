import { validateTransitionIntent } from "../../../../../core/src/studio/documents/transition-intent.ts";
import { validateBeats } from "../../../../../core/src/studio/documents/beats.ts";
import { validateScript } from "../../../../../core/src/studio/documents/script.ts";
import type { StudioAgentWorkRecord } from "../../../../../core/src/studio/agent-work.ts";
import type { ArtifactRef } from "../../../../../core/src/studio/common.ts";
import type { Json } from "../../production-state.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import type { StudioAudioConsentScope } from "../audio/consent.ts";
import type { StudioRuntime } from "../contract.ts";
import { loadStudioBindingState } from "../controller.ts";
import type { StudioAddress } from "../controller-core.ts";
import { studioGrantedMediaFrom } from "../media-store.ts";
import type { StudioStageModule } from "../stages/generic.ts";

const refOf = (item: { readonly artifactId: string; readonly revision: number; readonly digest: string }): ArtifactRef =>
  ({ artifactId: item.artifactId, revision: item.revision, digest: item.digest });
const text = (value: string | undefined): string | null => value === undefined ? null : [...value].slice(0, 2000).join("");
const inPassage = (segments: readonly string[], from: string, to: string): boolean =>
  segments.some((id, index) => id === from && segments[index + 1] === to);

/** The accepted board index names exact study revisions; older boards may instead be a single image or name studies as inputs. */
export async function joinAgentContext(rt: StudioRuntime, address: StudioAddress, work: StudioAgentWorkRecord): Promise<{ readonly kind: string; readonly value: Json; readonly lineage: StudioAudioConsentScope } | null> {
  if (work.stageId !== "bridges" || (work.kind !== "make" && work.kind !== "revise")) return null;
  const state = await loadStudioBindingState(rt.db, address, rt.release ?? null);
  if (!state.plan.ok) return null;
  const plan = state.plan.plan;
  const planRecord = state.artifacts.get("production-plan"), board = state.artifacts.get("board");
  if (!planRecord || planRecord.digest !== state.plan.digest || !board) return null;
  const beatsRecord = state.artifacts.get("beats");
  const beats = validateBeats(beatsRecord?.content);
  if (!beatsRecord || !beats.valid) return null;
  const script = validateScript(state.artifacts.get("script")?.content);
  const lineBeats = new Map(script.valid ? script.value.lines.map((line) => [line.id, line.beatId]) : []);
  const recorded = await readStudioArtifact(rt.db, { ...address, artifactId: "board", revision: board.revision });
  if (!recorded || recorded.revision.digest !== board.digest) return null;
  const boardMedia = await studioGrantedMediaFrom(rt.db, address, board.digest, true);
  if (!boardMedia) return null;
  const legacyStudies = recorded.revision.inputs?.filter((item) => item.artifactId.startsWith("board-study/")) ?? [];
  const composite = board.boardIndex === undefined && legacyStudies.length === 0 && boardMedia.mediaType.startsWith("image/");
  if (board.boardIndex === undefined && legacyStudies.length === 0 && !composite) return null;
  const shots = [];
  const sketches: ArtifactRef[] = [];
  for (const shot of plan.shots) {
    const entry = board.boardIndex?.entries.find((item) => item.shotId === shot.id);
    if (board.boardIndex && !entry) return null;
    const textOnly = entry?.textOnly ?? plan.prohibitions.some((item) => item.kind === "generated_imagery" && (item.scope === "production" || item.shotId === shot.id));
    const study = entry?.study ?? legacyStudies.find((item) => item.artifactId === `board-study/${shot.id}`) ?? null;
    if (!textOnly && !study && !composite) return null;
    let sketch: { ref: ArtifactRef; mediaType: string; bytes: number } | null = null;
    if (study) {
      const [artifact, media] = await Promise.all([
        readStudioArtifact(rt.db, { ...address, artifactId: study.artifactId, revision: study.revision }),
        studioGrantedMediaFrom(rt.db, address, study.digest, true),
      ]);
      if (!artifact || artifact.revision.type !== "board-study" || artifact.revision.digest !== study.digest || !media || !media.mediaType.startsWith("image/")) return null;
      sketch = { ref: refOf(study), mediaType: media.mediaType, bytes: media.bytes };
      sketches.push(sketch.ref);
    }
    shots.push({
      shotId: shot.id, sceneId: shot.sceneId, ordinal: shot.ordinal, targetFrames: shot.targetFrames, handleFrames: shot.handleFrames,
      narrativePurpose: text(shot.narrativePurpose), prompt: text(shot.prompt), subjectAction: text(shot.subjectAction), cameraMotion: text(shot.cameraMotion),
      visualStudy: text(shot.visualStudy), sound: text(shot.sound), requiredVisible: shot.requiredVisible.map((item) => text(item)),
      continuity: shot.continuity ?? null, grammar: shot.grammarRequest ?? null, textOnly, sketch
    });
  }
  const existing = [...state.artifacts.values()].filter((item) => /^(transition-intent|transition|passage)\//.test(item.artifactId)).map((item) => {
    const value = item.content;
    const held = item.type === "transition" && value !== null && typeof value === "object" && !Array.isArray(value) && value.method === "generated_bridge";
    return { ref: refOf(item), document: held ? { id: value.id, from: value.from, to: value.to, method: "generated_bridge", status: "held" } : value };
  });
  for (const item of [...plan.transitions.map((value) => `transition/${value.id}`), ...plan.passages.map((value) => `passage/${value.id}`)]) {
    if (!existing.some((entry) => entry.ref.artifactId === item && entry.document !== null)) return null;
  }
  const payload = {
    fps: plan.fps, plan: refOf(planRecord), board: { ref: refOf(board), mediaType: boardMedia.mediaType, bytes: boardMedia.bytes, composite }, shots,
    beats: { ref: refOf(beatsRecord), items: beats.value.beats.map((beat) => ({ id: beat.id, order: beat.order, purpose: text(beat.purpose) })) },
    narration: plan.narration.map((cue) => ({ id: cue.id, beatId: lineBeats.get(cue.id) ?? null, text: text(cue.text), placement: cue.placement })),
    pairs: plan.shots.slice(1).map((shot, index) => {
      const from = plan.shots[index]!.id, to = shot.id;
      return {
        from, to, passageIds: plan.passages.filter((passage) => inPassage(passage.segments, from, to)).map((passage) => passage.id),
        narrationIds: plan.narration.filter((cue) => cue.placement.shotId === from || cue.placement.shotId === to).map((cue) => cue.id)
      };
    }),
    existing,
    rules: "Write an ordinary cut, dissolve or effect and its sound and reason for each hand-off. Do not invent a match, passage or generated bridge; pairs inside a passage belong to that passage.",
  };
  const value = JSON.parse(JSON.stringify(payload)) as Json;
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > 120_000) return null;
  // A join sheet is made for a picture production: it names the plan, the board, the beats, the sketches and the joins it shows, and no recording.
  return { kind: "join-sheet", value, lineage: { refs: [refOf(planRecord), refOf(board), refOf(beatsRecord), ...sketches, ...existing.map((entry) => entry.ref)], digests: [] } };
}

type CandidateInput = Parameters<NonNullable<StudioStageModule["checkCandidate"]>>[2];
/** Intent documents may name only neighbouring shots outside a passage; the task cannot create contract transitions or passages. */
export async function checkJoinCandidate(rt: StudioRuntime, address: StudioAddress, input: CandidateInput): Promise<readonly string[]> {
  const wantedAnswers = input.work.kind === "revise" ? input.work.noteIds : [];
  if (input.answers.length !== wantedAnswers.length || input.answers.some((item) => !wantedAnswers.includes(item.noteId))) return ["notes_unanswered"];
  const state = await loadStudioBindingState(rt.db, address, rt.release ?? null);
  if (state.medium === "audio") return [];
  if (!state.plan.ok) return ["shot_missing"];
  const plan = state.plan.plan;
  for (const document of input.documents) {
    const checked = validateTransitionIntent(document.content);
    if (!checked.valid || document.artifactId !== `transition-intent/${checked.value.id}`) return ["invalid_join"];
    const { from, to } = checked.value;
    const index = plan.shots.findIndex((shot) => shot.id === from);
    if (index < 0 || plan.shots[index + 1]?.id !== to || plan.passages.some((passage) => inPassage(passage.segments, from, to))) return ["invalid_join"];
    // A planned match cut keeps its picture; its transition is set by the plan, so no working intent can stand for the pair.
    if (plan.transitions.some((transition) => transition.id === checked.value.id && transition.method === "match")) return ["contract_match"];
  }
  return [];
}
