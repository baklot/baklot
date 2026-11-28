import type { StudioEditorialRender } from "../../../../../core/src/studio/editorial-render.ts";
import { findSpeechConflicts } from "../../../../../core/src/speech.ts";
import { readAgentWork, readStageAgentState } from "../agent-records.ts";
import { readStageNotes } from "../stage-calls.ts";
import type { StudioStageMeasurement } from "../stage-view.ts";
import type { StudioStageContext } from "../stages/generic.ts";
import { compareCutVersions, editorialPin } from "./candidate-check.ts";
import { cutModelOfCandidate, cutModelOfVersion, cutVoiceSpeakers, type StudioCutModel } from "./cut-model.ts";
import { editorialRenderFor } from "./renders.ts";
import { soundNoteMeasurement, soundNoteMeasurementRender, soundNoteSpan } from "./sound-notes.ts";
import { studioMeasurementFailureLine } from "./render-state.ts";
import { lengthWords, loudnessWords } from "./words.ts";
export { gradeMeasurements, mixMeasurements, captionMeasurements, finalMeasurements } from "./measurements-finishing.ts";

type Measurement = NonNullable<StudioEditorialRender["outcome"]>["measurements"][number];
function factRow(lead: string, value: string, tool: string, version: number, record: StudioEditorialRender, measurement: Measurement | null, status: StudioStageMeasurement["status"] = "passed", note: string | null = null): StudioStageMeasurement {
  const program = record.outcome?.outputs.find((output) => output.name === "program");
  if (measurement === null && !program) throw new Error("the render has no measured program");
  return { lead, value, tool, status, detail: {
    command: measurement === null ? null : measurement.argv.join(" "), input: [`The render of version ${version}`],
    sha256: measurement?.input ?? program!.digest, values: null, ran: record.updatedAt, ranWhen: null, note,
    record: { instrument: measurement?.command ?? "editorial", check: null, planRevision: null, notRequiredFor: null },
    ...(record.outcome?.tool ? { measuredTool: record.outcome.tool.name, toolVersion: record.outcome.tool.version } : {}),
  } };
}
function timecode(frame: number, fps: number): string {
  const seconds = Math.floor(frame / fps);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}:${pad(frame % fps)}`;
}

export function sceneChangeWords(model: StudioCutModel, scores: readonly { readonly after: number; readonly score: number }[], scenes: ReadonlyMap<string, string>): { readonly value: string; readonly status: "passed" | "pending" } {
  if (model.joins.length === 0) return { value: "One shot, so there is no join to measure.", status: "passed" };
  const groups: string[][] = [[], [], []];
  for (const [index, join] of model.joins.entries()) {
    const score = scores.find((entry) => entry.after === index);
    if (!score) return { value: "The scene change at each join has not been measured.", status: "pending" };
    const fromScene = scenes.get(join.from), toScene = scenes.get(join.to);
    if (fromScene === undefined || toScene === undefined) return { value: "The shot list does not name both scenes.", status: "pending" };
    const expected = fromScene !== toScene;
    if (score.score >= 10 && expected) groups[0]!.push(timecode(join.at, model.fps));
    else if (score.score >= 10) groups[1]!.push(timecode(join.at, model.fps));
    else if (expected) groups[2]!.push(timecode(join.at, model.fps));
  }
  const listed = (times: readonly string[]) => `${times.slice(0, 3).join(", ")}${times.length > 3 ? ` and ${times.length - 3} more` : ""}`;
  const sentences = [
    groups[0]!.length ? `A new place at ${listed(groups[0]!)}, where the shot list puts one.` : "",
    groups[1]!.length ? `A new place at ${listed(groups[1]!)}, where the shot list keeps the same scene.` : "",
    groups[2]!.length ? `The same place at ${listed(groups[2]!)}, where the shot list puts a new scene.` : "",
  ].filter(Boolean);
  return { value: sentences.join(" ") || "The same place at every join, as in the shot list.", status: groups[1]!.length || groups[2]!.length ? "pending" : "passed" };
}

export async function editorialMeasurements(ctx: StudioStageContext): Promise<readonly StudioStageMeasurement[]> {
  const currentVersion = ctx.binding.artifacts.get("edit-decision")?.revision ?? 0;
  const candidateStage = ctx.definition.id === "cut" || ctx.definition.id === "sound-edit" ? ctx.definition.id : null;
  const agent = candidateStage ? await readStageAgentState(ctx.rt.db, ctx.address, candidateStage) : null;
  const candidate = agent?.candidate?.state === "current" ? agent.candidate : null;
  if (currentVersion === 0 && candidate === null) return [];
  const version = currentVersion + (candidate ? 1 : 0);
  const [render, model] = await Promise.all([
    editorialRenderFor(ctx.rt.db, ctx.address, candidate ? candidateStage! : "cut", candidate?.candidateId ?? version),
    candidate ? cutModelOfCandidate(ctx.rt, ctx.address, candidateStage!) : cutModelOfVersion(ctx.rt.db, ctx.address, version),
  ]);
  if (!render || render.state !== "finished" || !render.outcome || !model) return [];
  const rows: StudioStageMeasurement[] = [];
  const outcome = render.outcome;
  const measurement = (id: string) => outcome.measurements.find((entry) => entry.id === id) ?? null;
  const frames = measurement("frames");
  if (ctx.definition.id === "cut" && outcome.facts && frames) rows.push(factRow("Length", lengthWords(outcome.facts.frames, outcome.facts.fps), "Counted with ffprobe", version, render, frames));
  if (ctx.definition.id === "cut" || ctx.definition.id === "cut-review") {
    const loudness = measurement("loudness");
    const values = loudness?.values;
    if (loudness && values && typeof values.integratedLufs === "number" && typeof values.truePeakDbfs === "number" && typeof values.loudnessRangeLu === "number") {
      rows.push(factRow("Mix on the render", loudnessWords({ integratedLufs: values.integratedLufs, truePeakDbfs: values.truePeakDbfs, loudnessRangeLu: values.loudnessRangeLu }, ctx.binding.policy.programLoudness),
        `Measured with ffmpeg ebur128 on the full render of version ${version}`, version, render, loudness, "passed", "True peak in dBTP (ITU-R BS.1770, ffmpeg ebur128)."));
    }
  }
  if (ctx.definition.id === "continuity") {
    const joins = measurement("joins");
    const scores = joins?.values.joins;
    if (Array.isArray(scores)) {
      const scenes = new Map(ctx.binding.plan.ok ? ctx.binding.plan.plan.shots.map((shot) => [shot.id, shot.sceneId]) : []);
      const result = sceneChangeWords(model, scores.filter((item): item is { after: number; score: number } => item !== null && typeof item === "object" && typeof item.after === "number" && typeof item.score === "number"), scenes);
      rows.push(factRow("Scene change", result.value, `Measured with ffmpeg scdet on the render of version ${version}`, version, render, joins, result.status, "ffmpeg scdet scores each join; 10 or more is a new place."));
    } else if (model.joins.length === 0) rows.push(factRow("Scene change", "One shot, so there is no join to measure.", `Measured with ffmpeg scdet on the render of version ${version}`, version, render, null));
  }
  if (ctx.definition.id === "sound-edit") {
    const speakers = cutVoiceSpeakers(ctx.binding.plan?.ok ? ctx.binding.plan.plan : null);
    const voices = model.items.filter((item) => item.track === "A1").map((item) => ({ id: item.id, source: "cue" as const,
      speakerId: item.cueId === null ? null : speakers.get(item.cueId) ?? null, startFrame: item.start, endFrame: item.start + item.duration }));
    const conflicts = findSpeechConflicts(voices);
    const row = factRow("Talk-over", conflicts.length === 0 ? "No two lines overlap." : `${conflicts.length} ${conflicts.length === 1 ? "pair of lines overlaps" : "pairs of lines overlap"}.`, "Counted in the edit decision", version, render, null, conflicts.length === 0 ? "passed" : "failed");
    rows.push({ ...row, detail: { ...row.detail, command: `findSpeechConflicts over the voice placements of version ${version}`, input: [`The edit decision of version ${version}`], sha256: ctx.binding.artifacts.get("edit-decision")!.digest } });
  }
  if (version > 1 && (ctx.definition.id === "cut-review" || ctx.definition.id === "cut" && candidate !== null)) {
    const previous = await cutModelOfVersion(ctx.rt.db, ctx.address, version - 1);
    if (previous) {
      const work = candidate ? await readAgentWork(ctx.rt.db, ctx.address, candidate.workId) : null;
      const notes = work?.notesStageId ? (await readStageNotes(ctx.rt.db, ctx.address, work.notesStageId)).filter((entry) => work.noteIds.includes(entry.note.id))
        : ctx.definition.id === "cut-review" ? (await readStageNotes(ctx.rt.db, ctx.address, "cut-review")).filter((entry) => entry.answer?.version === version) : [];
      const counts = compareCutVersions(previous, model, notes.map((entry) => entry.note.anchor));
      const clause = notes.length ? `; in this passage, ${counts.passagePicture} picture clips and ${counts.passageSound} sound clips` : "";
      const row = factRow("What changed", `${counts.picture} picture clips and ${counts.sound} sound clips differ from version ${version - 1}${clause}.`, "Compared clip by clip in the two timeline files", version, render, null);
      if (render.timeline) rows.push({ ...row, detail: { ...row.detail, command: "Compare every clip's media, source range and place in the two content.otio files", input: [`content.otio of version ${version - 1} and of version ${version}`], sha256: render.timeline.digest } });
    }
  }
  if (version > 1 && (ctx.definition.id === "sound-edit" || ctx.definition.id === "cut-review")) {
    const previous = await cutModelOfVersion(ctx.rt.db, ctx.address, version - 1);
    const priorRender = await editorialRenderFor(ctx.rt.db, ctx.address, "cut", version - 1);
    const notes = await readStageNotes(ctx.rt.db, ctx.address, ctx.definition.id);
    if (previous && priorRender?.outcome) for (const { note, answer, withdrawal } of notes) {
      if (withdrawal || answer?.version !== version || note.anchor?.kind !== "timeline" || !note.anchor.track?.startsWith("A")) continue;
      const span = soundNoteSpan(note.anchor, previous, model);
      if (!span) continue;
      const failed = (await Promise.all([priorRender, render].map((item) => soundNoteMeasurementRender(ctx.rt.db, ctx.address, item, note.id, span))))
        .find((item) => item?.state === "failed");
      if (failed) {
        const label = editorialPin(previous, note.anchor).items[0]?.label ?? note.anchor.itemLabel ?? note.anchor.trackLabel ?? "Sound";
        rows.push(factRow(`${label} at your note`, studioMeasurementFailureLine(failed.failure?.code ?? "render_failed"), "Measured with ffmpeg astats on each version", version, render, null, "failed"));
        continue;
      }
      const [before, after] = await Promise.all([
        soundNoteMeasurement(ctx.rt.db, ctx.address, priorRender, note.id, span),
        soundNoteMeasurement(ctx.rt.db, ctx.address, render, note.id, span),
      ]);
      const a = before?.values.peakDb, b = after?.values.peakDb;
      const validPeak = (value: unknown): value is number | "-inf" => value === "-inf" || typeof value === "number" && Number.isFinite(value);
      if (!before || !after || !validPeak(a) || !validPeak(b)) continue;
      const label = editorialPin(previous, note.anchor).items[0]?.label ?? note.anchor.itemLabel ?? note.anchor.trackLabel ?? "Sound";
      rows.push(factRow(`${label} at your note`, `Peaks at ${a} dB in version ${version - 1} and ${b} dB in version ${version}.`, "Measured with ffmpeg astats on each version", version, render, after));
    }
  }
  return rows;
}
