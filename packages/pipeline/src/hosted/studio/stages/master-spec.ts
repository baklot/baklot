import { validateMasterSpec } from "../../../../../core/src/studio/documents/master-spec.ts";
import { validateBrief } from "../../../../../core/src/studio/documents/brief.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { studioMasterFilename } from "../delivery/sidecars.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { studioDayMonth, studioNothingMade, type StudioBlock } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async made(ctx) {
  if (ctx.artifacts.length === 0 || ctx.madeBy === null) return studioNothingMade();
  // Delivery work imports the stage registry, so loading it eagerly creates a registry cycle.
  const { readStudioMasterWork } = await import("../delivery/work.ts");
  const specs = ctx.artifacts.map(({ content }) => {
   const result = validateMasterSpec(content);
   if (!result.valid) throw new StateValueIntegrityError("the master specification does not match its document schema");
   return result.value;
  }).sort((a, b) => a.deliverableId.localeCompare(b.deliverableId));
  const headings = specs.map((spec) => spec.kind === "picture" ? `${spec.raster.width} by ${spec.raster.height} picture and sound` : "The soundtrack alone");
  const blocks: StudioBlock[] = [];
  specs.forEach((spec, index) => {
   const heading = headings[index]!;
   blocks.push({ type: "heading", text: headings.filter((item) => item === heading).length > 1 ? `${heading} (${spec.deliverableId})` : heading });
   const loudness: [string, string][] = [
    ["Loudness", `${spec.loudness.targetLufs} LUFS, plus or minus ${spec.loudness.toleranceLu}`],
    ["Peak", `No higher than ${spec.loudness.maxTruePeakDbfs} dB`],
    ["Loudness range", `No more than ${spec.loudness.maxLoudnessRangeLu} LU`],
   ];
   const rows: [string, string][] = spec.kind === "picture"
    ? [["Picture", `${spec.raster.width} by ${spec.raster.height}, ${spec.fps} frames a second, H.264`], ["Sound", `AAC, 48 kHz, ${spec.audio.channels === 1 ? "mono" : "stereo"}`], ...loudness, ["Captions", spec.captionFormat === "webvtt" ? "A WebVTT file beside the picture" : "None"]]
    : [["Sound", `${{ m4a: "AAC in M4A", mp3: "MP3", wav: "WAV, 24-bit" }[spec.container]}, ${spec.sampleRate / 1000} kHz, ${spec.channels === 1 ? "mono" : "stereo"}`], ...loudness, ["Transcript", spec.transcript === "webvtt" ? "A WebVTT file" : "None"], ["Chapters", spec.chapters === "podcast-json" ? "A podcast chapters file" : "None"]];
   blocks.push({ type: "rows", rows });
  });
  blocks.push({ type: "list", items: [(await readStudioMasterWork(ctx.rt.db, ctx.address, ctx.timeZone, (ctx.rt.clock ?? Date.now)())).line] });
  return { kind: "document", madeBy: ctx.madeBy, blocks };
 },
 async details(ctx) {
  // Delivery work imports the stage registry, so loading it eagerly creates a registry cycle.
  const { readLatestStudioDeliveryWork, readStudioDeliveryWorkView, studioDeliveryWorkRetryable } = await import("../delivery/work.ts");
  const now = (ctx.rt.clock ?? Date.now)();
  const [work, workView] = await Promise.all([
   readLatestStudioDeliveryWork(ctx.rt.db, ctx.address, "masters"),
   readStudioDeliveryWorkView(ctx.rt.db, ctx.address, "masters", { now, timeZone: ctx.timeZone }),
  ]);
  let retryable = workView.again && work !== null && work.workId === workView.workId;
  if (retryable && work?.state === "superseded") {
   const { studioMastersStart } = await import("../delivery/masters.ts");
   retryable = studioDeliveryWorkRetryable(work, now, null, (await studioMastersStart(ctx.rt, ctx.address))?.inputDigest ?? null);
  }
  const delivery = retryable && workView.workId !== null ? { release: { line: "", current: false }, files: [], links: [], owner: true, timeline: null, again: { kind: "masters" as const, line: workView.line, workId: workView.workId }, exportable: false, note: null, why: null } : null;
  const masters = work?.outputs?.kind === "masters" ? work.outputs.masters : [];
  if (masters.length === 0) return { tools: [], files: [], delivery };
  const brief = validateBrief(ctx.binding.artifacts.get("brief")?.content);
  if (!brief.valid) throw new StateValueIntegrityError("the master has no valid brief");
  const details = await Promise.all(masters.map(async (item) => {
   const specification = validateMasterSpec((await readStudioArtifact(ctx.rt.db, { ...ctx.address, artifactId: item.specification.artifactId, revision: item.specification.revision }))?.content);
   if (!specification.valid) throw new StateValueIntegrityError("the master specification is missing");
   const name = studioMasterFilename(brief.value.title, item.deliverableId, specification.value.container);
   return { item, name };
  }));
  const tools = details.map(({ item, name }) => ({
   lead: `Format check on the ${studioDayMonth(item.ranAt, ctx.timeZone)} master`,
   value: item.facts.videoCodec === null ? "Sound matches the format." : "Picture and sound match the format.",
   tool: "Read with ffprobe", status: "passed" as const,
   detail: { command: `ffprobe -v error -count_frames -show_streams -show_format -of json ${name}`, input: [`${item.specification.artifactId} revision ${item.specification.revision}`], sha256: item.master.digest,
    values: Object.fromEntries(Object.entries(item.facts).filter((entry): entry is [string, string | number] => typeof entry[1] === "string" || typeof entry[1] === "number")),
    ran: item.ranAt, ranWhen: null, note: `Loudness read with ffmpeg -nostats -i ${name} -filter_complex ebur128=peak=true -f null -`,
    record: { instrument: "master-format", check: null, planRevision: null, notRequiredFor: null } },
  }));
  const files = details.flatMap(({ item, name }) => [{ name, bytes: item.master.bytes, sha256: item.master.digest }, ...item.files.map((file) => ({ name: file.name, bytes: file.bytes, sha256: file.digest }))]);
  return { tools, files, delivery };
 },
};
