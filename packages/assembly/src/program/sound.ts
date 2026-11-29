import { PROGRAM_SAMPLE_RATE } from "./profiles.ts";

/** Sound filter graphs of the editorial renderer: one graph per render, written to a file in the job directory. */

export type SoundKind = "voice" | "score" | "bed" | "effect";

export interface SoundPlacement {
  readonly id: string;
  readonly kind: SoundKind;
  /** The local name of the placement's file in the job directory. */
  readonly file: string;
  readonly sourceInFrame: number;
  readonly startFrame: number;
  readonly durationInFrames: number;
  readonly volume: number;
  readonly duckTo: number | null;
  readonly fadeInFrames: number;
  readonly fadeOutFrames: number;
  readonly loop: boolean;
}

export interface SoundMixInput {
  readonly placements: readonly SoundPlacement[];
  readonly silences: readonly { readonly startFrame: number; readonly endFrame: number }[];
  readonly duckRampFrames: number;
  /** Stem gains in decibels, or null for unity. */
  readonly stems: Readonly<Record<SoundKind, number>> | null;
  readonly frames: number;
  readonly fps: number;
}

const KINDS: readonly SoundKind[] = ["voice", "score", "bed", "effect"];
const seconds = (frames: number, fps: number): string => (frames / fps).toFixed(6);
const sampleGain = (decibels: number): string => (10 ** (decibels / 20)).toFixed(6);

/**
 * The filter chain of one placement, ending at label `[p<index>]` on the program's timeline. A score under a voice
 * takes its level from a ramp: it sits at its own volume, and while a voice plays it moves to that voice's `duckTo`
 * over `duckRampFrames`. The expression is a sum of clip windows, one term for each voice placement.
 */
function placementChain(placement: SoundPlacement, index: number, input: SoundMixInput, voices: readonly SoundPlacement[]): string {
  const { fps } = input;
  const ramp = input.duckRampFrames / fps;
  const parts = [`amovie=filename=${placement.file}`];
  if (placement.loop) parts.push("aloop=loop=-1:size=2147483647");
  parts.push(`aresample=${PROGRAM_SAMPLE_RATE}`, "aformat=sample_fmts=fltp:channel_layouts=stereo");
  parts.push(`atrim=start=${seconds(placement.sourceInFrame, fps)}:end=${seconds(placement.sourceInFrame + placement.durationInFrames, fps)}`, "asetpts=PTS-STARTPTS");
  if (placement.fadeInFrames > 0) parts.push(`afade=t=in:st=0:d=${seconds(placement.fadeInFrames, fps)}`);
  if (placement.fadeOutFrames > 0) {
    parts.push(`afade=t=out:st=${seconds(placement.durationInFrames - placement.fadeOutFrames, fps)}:d=${seconds(placement.fadeOutFrames, fps)}`);
  }
  const ducked = placement.kind === "score" && voices.length > 0;
  parts.push(`adelay=${(placement.startFrame * 1000 / fps).toFixed(3)}:all=1`);
  if (!ducked) parts.push(`volume=${placement.volume.toFixed(6)}`);
  if (ducked) {
    const terms = voices.map((voice) => {
      const start = voice.startFrame / fps, end = (voice.startFrame + voice.durationInFrames) / fps;
      const window = `clip((t-${(start - ramp).toFixed(6)})/${ramp.toFixed(6)},0,1)*clip((${(end + ramp).toFixed(6)}-t)/${ramp.toFixed(6)},0,1)`;
      return `${window}*(${placement.volume.toFixed(6)}-${(voice.duckTo ?? 1).toFixed(6)})`;
    });
    parts.push(`volume=volume='${placement.volume.toFixed(6)}-(${terms.join("+")})':eval=frame`);
  }
  return `${parts.join(",")}[p${index}]`;
}

/**
 * The whole sound graph: every placement, the four stems, the silences, the length of the picture, and the
 * loudness filter when one is given. The output label is `[a]`, sampled at 48 kHz stereo.
 */
export function soundMixGraph(input: SoundMixInput, loudness: string | null, onlyStem?: SoundKind): string {
  const { fps, frames } = input;
  const voices = input.placements.filter((placement) => placement.kind === "voice");
  const placements = onlyStem === undefined ? input.placements : input.placements.filter((placement) => placement.kind === onlyStem);
  const lines: string[] = [];
  placements.forEach((placement, index) => lines.push(placementChain(placement, index, input, voices)));
  const stemLabels: string[] = [];
  for (const kind of KINDS) {
    const labels = placements.map((placement, index) => (placement.kind === kind ? `[p${index}]` : "")).filter(Boolean);
    const gain = input.stems?.[kind] ?? 0;
    const out = `g_${kind}`;
    if (labels.length === 0) {
      lines.push(`anullsrc=channel_layout=stereo:sample_rate=${PROGRAM_SAMPLE_RATE}:duration=${seconds(frames, fps)}[${out}]`);
    } else {
      // A stem of one placement passes it through: a one-input amix changes the mix's duration.
      const source = labels.length === 1 ? `${labels[0]}anull` : `${labels.join("")}amix=inputs=${labels.length}:normalize=0:duration=longest:dropout_transition=0`;
      lines.push(gain === 0 ? `${source}[${out}]` : `${source},volume=${sampleGain(gain)}[${out}]`);
    }
    stemLabels.push(`[${out}]`);
  }
  // The silent base is as long as the picture, and duration=first ends the mix there. A pad or trim after amix shortens it.
  lines.push(`anullsrc=channel_layout=stereo:sample_rate=${PROGRAM_SAMPLE_RATE}:duration=${seconds(frames, fps)}[base]`);
  lines.push(`[base]${stemLabels.join("")}amix=inputs=${KINDS.length + 1}:normalize=0:duration=first:dropout_transition=0[mix]`);
  let previous = "[mix]";
  if (input.silences.length > 0) {
    const windows = input.silences.map((silence) => `between(t,${seconds(silence.startFrame, fps)},${seconds(silence.endFrame, fps)})`);
    lines.push(`${previous}volume=volume='1-clip(${windows.join("+")},0,1)':eval=frame[muted]`);
    previous = "[muted]";
  }
  const chain: string[] = [];
  if (loudness !== null) chain.push(loudness);
  chain.push(`aformat=sample_rates=${PROGRAM_SAMPLE_RATE}:channel_layouts=stereo[a]`);
  lines.push(`${previous}${chain.join(",")}`);
  return lines.join(";\n");
}

/** The second pass of a linear loudness conform: the first mix read back, given a gain and a true-peak ceiling. */
export function linearGainGraph(input: { readonly file: string; readonly gainDb: number; readonly peakDbfs: number }): string {
  const limit = (10 ** (input.peakDbfs / 20)).toFixed(6);
  return [
    `amovie=filename=${input.file}`,
    `aformat=sample_fmts=fltp:channel_layouts=stereo`,
    `volume=${input.gainDb.toFixed(3)}dB`,
    `alimiter=limit=${limit}:attack=5:release=50:level=disabled`,
    `aformat=sample_rates=${PROGRAM_SAMPLE_RATE}:channel_layouts=stereo[a]`,
  ].join(",");
}
