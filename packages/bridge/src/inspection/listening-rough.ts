import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, realpath, writeFile } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { createTimeRange, type OtioTimeline } from "../../../assembly/src/otio/schema.ts";
import { mediaRelativePath, serializeOtio } from "../../../assembly/src/otio/convert.ts";
import { parseAstatsPeak, parseEbur128 } from "../../../assembly/src/program/measure.ts";
import { STUDIO_LOUDNESS_STANDARDS } from "../../../core/src/studio/loudness-standards.ts";
import { loadStudioToolRegistry } from "../../../pipeline/src/hosted/studio/tools.ts";
import { studioListeningCueSheetSchema, type StudioListeningCueSheet } from "../../../pipeline/src/hosted/studio/animatic-record.ts";
import type { ListeningRoughFile, ListeningRoughLine, ListeningRoughOutcome, ListeningRoughRequest } from "./listening-rough-types.ts";
import type { ConstituentFile } from "../media-framing.ts";
import { runToolCommand, type StudioCommandInput } from "../tool-command.ts";
import { probeMediaDuration, ReviewMediaError } from "./review-media.ts";

export interface ListeningRoughResult { readonly outcome: ListeningRoughOutcome; readonly files: readonly ConstituentFile[] }
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const AUDIO = new Set(["audio/mp4", "audio/mpeg", "audio/wav", "audio/x-wav", "audio/flac", "audio/x-flac"]);
const MAX_BYTES = 2 * 1024 * 1024 * 1024;

/** Identity covers every ordered source and every render parameter. */
export function listeningRoughRequestDigest(request: Omit<ListeningRoughRequest, "sourceDigest">): string {
 return `sha256:${createHash("sha256").update(JSON.stringify(request)).digest("hex")}`;
}

async function fileOf(path: string): Promise<ConstituentFile> {
 const info = await lstat(path);
 if (!info.isFile() || info.size < 1 || info.size > MAX_BYTES) throw new ReviewMediaError("source_unreadable", "The listening rough output is invalid");
 const hash = createHash("sha256");
 for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
 return { path, size: info.size, digest: `sha256:${hash.digest("hex")}` };
}

/** Renders only digest-bound local files. A bad join is refused before any render command runs. */
export async function runListeningRough(directory: string, request: ListeningRoughRequest, files: ReadonlyMap<string, string>): Promise<ListeningRoughResult> {
 const { sourceDigest, ...identity } = request;
 if (!DIGEST.test(sourceDigest) || listeningRoughRequestDigest(identity) !== sourceDigest || !DIGEST.test(request.planDigest) ||
  !Number.isSafeInteger(request.rate) || request.rate < 8000 || request.rate > 192000 || !request.productionId ||
  !Array.isArray(request.recordings) || request.recordings.length < 1 || request.recordings.length > 200 ||
  !Array.isArray(request.relations) || request.relations.length !== request.recordings.length - 1) throw new ReviewMediaError("invalid_source", "Invalid listening rough request");
 const standard = STUDIO_LOUDNESS_STANDARDS.standards.find((item) => item.id === request.mixTarget);
 if (!standard) throw new ReviewMediaError("invalid_source", `Unknown sound mix target: ${request.mixTarget}`);
 const ids = new Set<string>(), lineIds = new Set<string>();
 const get = async (file: ListeningRoughFile) => {
  if (!file || !DIGEST.test(file.digest) || !AUDIO.has(file.mediaType)) throw new ReviewMediaError("invalid_source", "Invalid listening rough audio");
  const path = files.get(file.digest);
  if (!path) throw new ReviewMediaError("source_missing", "Listening rough audio is missing");
  const resolved = await realpath(path), parent = await realpath(directory), inside = relative(parent, resolved);
  if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || !/^[A-Za-z0-9/._-]+$/.test(resolved)) throw new ReviewMediaError("invalid_source", "Invalid listening rough input path");
  const checked = await fileOf(resolved);
  if (checked.digest !== file.digest) throw new ReviewMediaError("source_unreadable", "Listening rough audio digest changed");
  const seconds = await probeMediaDuration(resolved, file.mediaType, file.digest);
  return { path: resolved, seconds };
 };
 const score = await get(request.score);
 const prepared: { recordingId: string; line: ListeningRoughLine; path: string; samples: number; startSample: number }[][] = [];
 for (const recording of request.recordings) {
  if (!recording.id || ids.has(recording.id) || !Array.isArray(recording.lines) || recording.lines.length < 1 || !recording.lines.at(-1)?.placeholder) throw new ReviewMediaError("invalid_source", "Invalid recording in listening rough");
  ids.add(recording.id);
  const lines: typeof prepared[number] = [];
  for (const [index, line] of recording.lines.entries()) {
   if (!line.lineId || lineIds.has(line.lineId) || !line.text || !Number.isSafeInteger(line.pauseSamples) || line.pauseSamples < 0 || line.pauseSamples > request.rate * 60 || line.placeholder !== (index === recording.lines.length - 1)) throw new ReviewMediaError("invalid_source", "Invalid listening rough line");
   lineIds.add(line.lineId);
   const sound = await get(line.file);
   lines.push({ recordingId: recording.id, line, path: sound.path, samples: Math.max(1, Math.round(sound.seconds * request.rate)), startSample: 0 });
  }
  prepared.push(lines);
 }
 for (const [index, relation] of request.relations.entries()) {
  const overlaps = relation.relation === "j_cut" || relation.relation === "l_cut";
  if (relation.from !== request.recordings[index]!.id || relation.to !== request.recordings[index + 1]!.id || !["none", "j_cut", "l_cut", "continuous_bed"].includes(relation.relation) ||
   !Number.isSafeInteger(relation.overlapSamples) || relation.overlapSamples < 0 || overlaps !== (relation.overlapSamples > 0) ||
   (overlaps && relation.overlapSamples > prepared[index]!.at(-1)!.samples)) throw new ReviewMediaError("invalid_source", "The audio relation exceeds the outgoing recording place");
 }
 let end = 0, recordingEnd = 0;
 const boundaries: StudioListeningCueSheet["relations"][number][] = [];
 for (const [index, lines] of prepared.entries()) {
  const relation = index === 0 ? null : request.relations[index - 1]!;
  const oldEnd = recordingEnd;
  const voiceEnd = index === 0 ? 0 : oldEnd - prepared[index - 1]!.at(-1)!.line.pauseSamples;
  let cursor = relation && relation.overlapSamples > 0 ? voiceEnd - relation.overlapSamples : oldEnd;
  if (cursor < 0) throw new ReviewMediaError("invalid_source", "The audio relation starts before the program");
  if (relation) boundaries.push({ ...relation, atSample: relation.relation === "j_cut" ? voiceEnd : cursor });
  for (const entry of lines) { entry.startSample = cursor; cursor += entry.samples + entry.line.pauseSamples; }
  recordingEnd = cursor;
  end = Math.max(end, cursor);
 }
 const placed = prepared.flat();
 const sheet = studioListeningCueSheetSchema.parse({ rate: request.rate, totalSamples: end,
  lines: placed.map((entry) => ({ lineId: entry.line.lineId, recordingId: entry.recordingId, startSample: entry.startSample, endSample: entry.startSample + entry.samples })), relations: boundaries });
 const outputSamples = Math.max(1, Math.round(end * 48000 / request.rate));
 const inputs = new Map<string, StudioCommandInput>();
 const bind = async (path: string, mediaType: string) => { const file = await fileOf(path); inputs.set(basename(path), { path, digest: file.digest, mediaType }); return file; };
 for (const entry of placed) await bind(entry.path, entry.line.file.mediaType);
 await bind(score.path, request.score.mediaType);
 const registry = loadStudioToolRegistry();
 const commands: { id: string; line: string; inputs: readonly string[]; outputSha256: string }[] = [];
 const workspace = { directory, resolveInput: async (name: string) => inputs.get(name) ?? null, deadlineMs: 1_800_000 };
 async function mix(graph: string, name: string, used: readonly string[]) {
  const graphPath = join(directory, `${name}.filter`);
  await writeFile(graphPath, graph, { mode: 0o600, flag: "wx" });
  const graphFile = await fileOf(graphPath);
  inputs.set(basename(graphPath), { path: graphPath, digest: graphFile.digest });
  const result = await runToolCommand(registry, "ffmpeg", "l-edit-sound-mix", { graph: basename(graphPath), output: `${name}.wav` }, workspace);
  if (result.exitCode !== 0) throw new ReviewMediaError("source_unreadable", `The listening rough ${name} could not be rendered`);
  const rendered = await bind(join(directory, `${name}.wav`), "audio/wav");
  commands.push({ id: "l-edit-sound-mix", line: `${result.argv.map((arg) => arg.replaceAll(directory, "<work>")).join(" ")}; filter: ${graph.replaceAll(directory, "<work>")}`, inputs: used, outputSha256: rendered.digest });
  return rendered;
 }
 const format = (type: string) => type === "audio/mpeg" ? "mp3" : type === "audio/flac" || type === "audio/x-flac" ? "flac" : type === "audio/mp4" ? "mov" : "wav";
 const voiceFilters = placed.map((entry, index) => `amovie='${entry.path}':format_name=${format(entry.line.file.mediaType)},aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS,adelay=${Math.round(entry.startSample * 48000 / request.rate)}S:all=1[v${index}]`);
 const voices = await mix(`${voiceFilters.join(";")};${placed.map((_, i) => `[v${i}]`).join("")}amix=inputs=${placed.length}:normalize=0:duration=longest,apad=whole_len=${outputSamples},atrim=end_sample=${outputSamples}[a]`, "voices", placed.map((entry) => entry.line.file.digest));
 const loopSamples = Math.max(1, Math.round(score.seconds * 48000));
 const graph = `amovie='${voices.path}':format_name=wav,aresample=48000,aformat=channel_layouts=stereo[v];amovie='${score.path}':format_name=${format(request.score.mediaType)},aresample=48000,aformat=channel_layouts=stereo,aloop=loop=-1:size=${loopSamples},atrim=end_sample=${outputSamples},volume=-12dB[m];[v][m]amix=inputs=2:normalize=0:duration=first,loudnorm=I=${standard.targetLufs}:TP=${standard.maxTruePeakDbfs},aresample=48000[a]`;
 const mixed = await mix(graph, "mix", [voices.digest, request.score.digest]);
 const encoded = await runToolCommand(registry, "ffmpeg", "review-audio", { input: basename(mixed.path), output: "program.m4a", limit: MAX_BYTES }, workspace);
 if (encoded.exitCode !== 0) throw new ReviewMediaError("source_unreadable", "The listening rough could not be encoded");
 const program = await bind(join(directory, "program.m4a"), "audio/mp4");
 const durationSamples = Math.round(await probeMediaDuration(program.path, "audio/mp4", program.digest) * request.rate);
 if (!Number.isSafeInteger(durationSamples) || durationSamples < 1) throw new ReviewMediaError("source_unreadable", "The listening rough duration could not be measured");
 commands.push({ id: "review-audio", line: encoded.argv.map((arg) => arg.replaceAll(directory, "<work>")).join(" "), inputs: [mixed.digest], outputSha256: program.digest });
 const loud = await runToolCommand(registry, "ffmpeg", "l-edit-ebur128", { input: basename(program.path) }, workspace);
 const cuePath = join(directory, "listening-rough-cues.json");
 await writeFile(cuePath, JSON.stringify(sheet), { mode: 0o600, flag: "wx" });
 const cueFile = await fileOf(cuePath);
 const measured = parseEbur128(loud.stderr.toString("utf8"));
 if (loud.exitCode !== 0 || !measured || !Number.isFinite(measured.integratedLufs) || !Number.isFinite(measured.truePeakDbfs)) throw new ReviewMediaError("source_unreadable", "The listening rough loudness could not be measured");
 commands.push({ id: "l-edit-ebur128", line: loud.argv.map((arg) => arg.replaceAll(directory, "<work>")).join(" "), inputs: [program.digest], outputSha256: program.digest });
 const linePeaks: { lineId: string; peakDb: number }[] = [];
 for (const entry of placed) {
  const peak = await runToolCommand(registry, "ffmpeg", "l-edit-astats", { input: basename(entry.path), start: "0.000000", duration: (entry.samples / request.rate).toFixed(6) }, workspace);
  const value = parseAstatsPeak(peak.stderr.toString("utf8"));
  if (peak.exitCode !== 0 || value === null) throw new ReviewMediaError("source_unreadable", `The level of ${entry.line.lineId} could not be measured`);
  linePeaks.push({ lineId: entry.line.lineId, peakDb: Number.isFinite(value) ? value : -120 });
  commands.push({ id: "l-edit-astats", line: peak.argv.map((arg) => arg.replaceAll(directory, "<work>")).join(" "), inputs: [entry.line.file.digest], outputSha256: program.digest });
 }
 const range = (start: number, duration: number) => createTimeRange(start, duration, request.rate);
 const ref = (file: ListeningRoughFile, duration: number) => ({ DEFAULT_MEDIA: { OTIO_SCHEMA: "ExternalReference.1" as const, name: "", available_range: range(0, duration), available_image_bounds: null, target_url: mediaRelativePath(file.digest as never, file.mediaType), metadata: { backlot: { schemaVersion: 1, mediaType: file.mediaType } } } });
 const timeline: OtioTimeline = { OTIO_SCHEMA: "Timeline.1", name: "The listening rough", global_start_time: null,
  metadata: { backlot: { schemaVersion: 1, productionId: request.productionId, width: 0, height: 0, fps: request.rate, seed: request.planDigest } },
  tracks: { OTIO_SCHEMA: "Stack.1", name: "", source_range: range(0, end), metadata: {},
   markers: placed.map((entry, index) => ({ OTIO_SCHEMA: "Marker.2", name: entry.line.lineId, color: "YELLOW", comment: entry.line.text, marked_range: range(entry.startSample, entry.samples), metadata: { backlot: { kind: "line", label: `Line ${index + 1}`, recordingId: entry.recordingId } } })),
   children: [
    { OTIO_SCHEMA: "Track.1", name: "A1", kind: "Audio", source_range: null, metadata: { backlot: { label: "Voices" } }, children: [{ OTIO_SCHEMA: "Clip.2", name: "Voices", source_range: range(0, end), metadata: { backlot: { schemaVersion: 1, role: "narration", cueId: "voices", volume: 1 } }, media_references: ref({ digest: voices.digest, mediaType: "audio/wav" }, end), active_media_reference_key: "DEFAULT_MEDIA" }] },
    { OTIO_SCHEMA: "Track.1", name: "A2", kind: "Audio", source_range: null, metadata: { backlot: { label: "Music" } }, children: [{ OTIO_SCHEMA: "Clip.2", name: "Temporary score", source_range: range(0, end), metadata: { backlot: { schemaVersion: 1, role: "music", volume: 10 ** (-12 / 20) } }, media_references: ref(request.score, Math.max(end, Math.round(score.seconds * request.rate))), active_media_reference_key: "DEFAULT_MEDIA" }] },
   ] } };
 const timelinePath = join(directory, "listening-rough.otio");
 await writeFile(timelinePath, serializeOtio(timeline), { mode: 0o600, flag: "wx" });
 const timelineFile = await fileOf(timelinePath);
 const version = await runToolCommand(registry, "ffmpeg", "review-version", {}, workspace);
 const actualVersion = /^ffmpeg version\s+(\S+)/m.exec(version.stdout.toString("utf8"))?.[1];
 if (!actualVersion) throw new ReviewMediaError("worker_unavailable", "ffmpeg version unavailable");
 return { outcome: { kind: "listening-rough", sourceDigest, durationSamples,
  program: { digest: program.digest, bytes: program.size, mediaType: "audio/mp4" },
  voices: { digest: voices.digest, bytes: voices.size, mediaType: "audio/wav" },
  timeline: { digest: timelineFile.digest, bytes: timelineFile.size, mediaType: "application/json" }, cueSheetFile: { digest: cueFile.digest, bytes: cueFile.size, mediaType: "application/json" }, cueSheet: sheet, linePeaks,
  loudness: { integratedLufs: measured.integratedLufs, truePeakDbfs: measured.truePeakDbfs },
  tool: { name: "ffmpeg", version: actualVersion }, commands }, files: [program, voices, timelineFile, cueFile] };
}
