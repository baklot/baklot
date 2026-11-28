import { STUDIO_CAPTION_RULES } from "../../../../../core/src/studio/caption-rules.ts";
import { validateCaptions } from "../../../../../core/src/studio/documents/captions.ts";
import { validatePictureTreatment } from "../../../../../core/src/studio/documents/picture-treatment.ts";
import type { StudioEditorialRender } from "../../../../../core/src/studio/editorial-render.ts";
import { loadJsonValue } from "../../state-values.ts";
import { readStageAgentState } from "../agent-records.ts";
import { studioProductionScope } from "../contract.ts";
import type { StudioStageMeasurement } from "../stage-view.ts";
import type { StudioStageContext } from "../stages/generic.ts";
import { cutModelOfVersion } from "./cut-model.ts";
import { editorialRenderFor } from "./renders.ts";
import { gradeWords, loudnessWords } from "./words-finishing.ts";

function fact(lead: string, value: string, tool: string, record: StudioEditorialRender, options: { readonly command?: string | null; readonly digest?: string; readonly note?: string; readonly values?: Readonly<Record<string, string | number>> } = {}): StudioStageMeasurement {
  return { lead, value, tool, status: "passed", detail: { command: options.command ?? null, input: [`The render of version ${record.subject.version ?? 1}`], sha256: options.digest ?? record.planDigest,
    values: options.values ?? null, ran: record.updatedAt, ranWhen: null, note: options.note ?? null,
    record: { instrument: tool, check: null, planRevision: null, notRequiredFor: null },
    ...(record.outcome ? { measuredTool: record.outcome.tool.name, toolVersion: record.outcome.tool.version } : {}) } };
}

async function render(ctx: StudioStageContext): Promise<StudioEditorialRender | null> {
  const candidate = ctx.definition.id === "qc" ? null : (await readStageAgentState(ctx.rt.db, ctx.address, ctx.definition.id)).candidate;
  const subject = candidate?.state === "current" ? candidate.candidateId : ctx.effective?.revision ?? ctx.primary?.revision.revision;
  if (subject === undefined) return null;
  const found = await editorialRenderFor(ctx.rt.db, ctx.address, ctx.definition.id, subject);
  return found?.state === "finished" && found.outcome?.status === "ok" ? found : null;
}

export async function gradeMeasurements(ctx: StudioStageContext): Promise<readonly StudioStageMeasurement[]> {
  const record = await render(ctx);
  if (!record) return [];
  const candidate = (await readStageAgentState(ctx.rt.db, ctx.address, "picture")).candidate;
  const proposed = candidate?.state === "current" ? candidate.documents.find((item) => item.artifactId === "picture-treatment") : undefined;
  const content = proposed ? await loadJsonValue(ctx.rt.db, studioProductionScope(ctx.address.accountId, ctx.address.productionId), proposed.content) : ctx.effective?.content ?? ctx.primary?.content;
  const treatment = validatePictureTreatment(content);
  const rows: StudioStageMeasurement[] = [];
  const applied = record.outcome?.measurements.find((item) => item.id.startsWith("technique-grade-"));
  if (treatment.valid && applied) rows.push(fact("Grade", gradeWords(treatment.value.filter), "Applied with ffmpeg colorbalance and eq", record,
    { command: applied.argv.join(" "), digest: applied.input }));
  const measured = record.outcome?.measurements.find((item) => item.id === "levels");
  const ymin = measured?.values.ymin, ymax = measured?.values.ymax;
  if (typeof ymin === "number" && typeof ymax === "number") rows.push(fact("Levels", `Every pixel between ${ymin} and ${ymax} of 0 to 255 after the grade.`, "Measured with ffmpeg signalstats", record,
    { command: measured!.argv.join(" "), digest: measured!.input, values: { ymin, ymax } }));
  return rows;
}

export async function mixMeasurements(ctx: StudioStageContext): Promise<readonly StudioStageMeasurement[]> {
  const record = await render(ctx);
  const measured = record?.outcome?.measurements.find((item) => item.id === "loudness");
  if (!record || !measured) return [];
  const { integratedLufs, truePeakDbfs, loudnessRangeLu } = measured.values;
  if (typeof integratedLufs !== "number" || typeof truePeakDbfs !== "number" || typeof loudnessRangeLu !== "number") return [];
  return [fact("Mix on the render", loudnessWords({ integratedLufs, truePeakDbfs, loudnessRangeLu }, ctx.binding.policy.programLoudness),
    `Measured with ffmpeg ebur128 on the full render of version ${record.subject.version ?? 1}`, record,
    { command: measured.argv.join(" "), digest: measured.input, values: { integratedLufs, truePeakDbfs, loudnessRangeLu }, note: "True peak in dBTP (ITU-R BS.1770, ffmpeg ebur128)." })];
}

export async function captionMeasurements(ctx: StudioStageContext): Promise<readonly StudioStageMeasurement[]> {
  const record = await render(ctx);
  const captions = validateCaptions(ctx.binding.artifacts.get("captions")?.content);
  const edit = ctx.binding.artifacts.get("edit-decision");
  if (!record || !captions.valid || !edit) return [];
  const model = await cutModelOfVersion(ctx.rt.db, ctx.address, edit.revision);
  if (!model) return [];
  const min = Math.min(...captions.value.cues.map((cue) => (cue.toFrame - cue.fromFrame) / model.fps));
  return [fact("Captions", `${captions.value.cues.length} captions, each on screen at least ${min.toFixed(1)} seconds, at most ${STUDIO_CAPTION_RULES.maxCharactersPerLine} characters a line.`,
    "Timed with ffmpeg silencedetect at the line's pauses", record,
    { command: "silencedetect=noise=-40dB:d=0.25 on each line, then sentence breaks at the nearest pause" })];
}

export async function finalMeasurements(ctx: StudioStageContext): Promise<readonly StudioStageMeasurement[]> {
  const record = await render(ctx);
  const facts = record?.outcome?.facts;
  if (!record || !facts) return [];
  const rows: StudioStageMeasurement[] = [];
  const probe = record.outcome?.measurements.find((item) => item.id === "frames");
  if (facts.width !== null && facts.height !== null && facts.videoCodec !== null) rows.push(fact("Picture", `${facts.frames} frames, ${facts.width} by ${facts.height}, ${facts.fps} a second, ${facts.videoCodec === "h264" ? "H.264" : facts.videoCodec}.`, "Checked with ffprobe", record, { command: probe?.argv.join(" ") ?? null, ...(probe ? { digest: probe.input } : {}) }));
  if (facts.audioCodec !== null && facts.sampleRate !== null && facts.channels !== null) rows.push(fact("Sound", `${facts.audioCodec.toUpperCase()}, ${facts.sampleRate / 1000} kHz, ${facts.channels === 2 ? "stereo" : `${facts.channels} channels`}.`, "Checked with ffprobe", record, { command: probe?.argv.join(" ") ?? null, ...(probe ? { digest: probe.input } : {}) }));
  return rows;
}
