export const STUDIO_REEL_SEGMENT_FILES = 15;
export const STUDIO_REEL_SEGMENTS = 16;
export const STUDIO_REEL_AUDIO_RATE = 48_000;
export const STUDIO_LOOP_CROSSFADE_FRAMES = 12;
export const STUDIO_LOOP_MIN_FRAMES = 24;
export const STUDIO_LOOP_MAX_FRAMES = 360;
export const STUDIO_HOLD_MAX_FRAMES = 14_400;

export interface StudioPictureSegmentClip {
  readonly start: number;
  readonly frames: number;
  readonly before: number;
  readonly after: number;
}

export interface StudioAudioSegmentClip {
  readonly startSample: number;
  readonly endSample: number;
  readonly delaySamples: number;
}

const MAX_GRAPH_BYTES = 4096;

function integer(value: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RangeError("invalid graph number");
  return value;
}

function sum(a: number, b: number): number {
  return integer(a + b, 0);
}

function inputCount(inputs: readonly unknown[], min: number, max: number): void {
  if (!Array.isArray(inputs) || inputs.length < min || inputs.length > max) throw new RangeError("invalid graph input count");
  for (let k = 0; k < inputs.length; k++) {
    if (!Object.hasOwn(inputs, k)) throw new RangeError("missing graph input");
  }
}

function graphSize(graph: string): string {
  // All builder output is ASCII, so its string length is also its byte length.
  if (graph.length > MAX_GRAPH_BYTES) throw new RangeError("graph exceeds 4096 bytes");
  return graph;
}

function frameRate(fps: number): number {
  return integer(fps, 1, 120);
}

function pictureDimension(size: number): number {
  integer(size, 2, 8192);
  if (size % 2 !== 0) throw new RangeError("picture dimensions must be even");
  return size;
}

/** Convert a frame position without rounding an intermediate product. */
export function studioReelSampleOf(frame: number, fps: number): number {
  integer(frame, 0);
  frameRate(fps);
  const samples = BigInt(frame) * BigInt(STUDIO_REEL_AUDIO_RATE) / BigInt(fps);
  if (samples > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("sample position is too large");
  return Number(samples);
}

export function studioPictureSegmentGraph(s: { width: number; height: number; fps: number; clips: readonly StudioPictureSegmentClip[] }): string {
  const width = pictureDimension(s.width), height = pictureDimension(s.height), fps = frameRate(s.fps);
  inputCount(s.clips, 1, STUDIO_REEL_SEGMENT_FILES);
  let total = 0;
  const chains = s.clips.map((clip, k) => {
    if (clip === null || typeof clip !== "object") throw new RangeError("invalid picture clip");
    const start = integer(clip.start, 0), frames = integer(clip.frames, 1);
    const before = integer(clip.before, 0), after = integer(clip.after, 0);
    if (k !== 0 && before !== 0) throw new RangeError("only the first clip can have leading padding");
    const end = sum(start, frames);
    total = sum(total, sum(sum(before, frames), after));
    const padding = before && after ? `,tpad=start=${before}:stop=${after}`
      : before ? `,tpad=start=${before}` : after ? `,tpad=stop=${after}` : "";
    return `[${k}:v:0]fps=${fps},trim=start_frame=${start}:end_frame=${end},setpts=PTS-STARTPTS,scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p${padding}[v${k}]`;
  });
  chains.push(`${s.clips.map((_, k) => `[v${k}]`).join("")}concat=n=${s.clips.length}:v=1:a=0[out]`);
  return graphSize(chains.join(";"));
}

export function studioPictureJoinGraph(frames: readonly number[]): string {
  inputCount(frames, 2, STUDIO_REEL_SEGMENTS);
  let total = 0;
  const chains = frames.map((length, k) => {
    integer(length, 1);
    total = sum(total, length);
    return `[${k}:v:0]trim=end_frame=${length},setpts=PTS-STARTPTS[j${k}]`;
  });
  chains.push(`${frames.map((_, k) => `[j${k}]`).join("")}concat=n=${frames.length}:v=1:a=0[out]`);
  return graphSize(chains.join(";"));
}

export function studioAudioSegmentGraph(s: { samples: number; clips: readonly StudioAudioSegmentClip[] }): string {
  const samples = integer(s.samples, 1);
  inputCount(s.clips, 1, STUDIO_REEL_SEGMENT_FILES);
  const chains = s.clips.map((clip, k) => {
    if (clip === null || typeof clip !== "object") throw new RangeError("invalid audio clip");
    const start = integer(clip.startSample, 0), end = integer(clip.endSample, 1), delay = integer(clip.delaySamples, 0);
    if (end <= start || delay > samples || end - start > samples - delay) throw new RangeError("audio clip exceeds its segment");
    return `[${k}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=start_sample=${start}:end_sample=${end},asetpts=N/SR/TB,adelay=delays=${delay}S:all=1,asetpts=N/SR/TB[a${k}]`;
  });
  chains.push(`${s.clips.map((_, k) => `[a${k}]`).join("")}amix=inputs=${s.clips.length}:duration=longest:normalize=0,apad=whole_len=${samples},atrim=end_sample=${samples},asetpts=N/SR/TB[out]`);
  return graphSize(chains.join(";"));
}

export function studioAudioJoinGraph(samples: readonly number[]): string {
  inputCount(samples, 2, STUDIO_REEL_SEGMENTS);
  let total = 0;
  const chains = samples.map((length, k) => {
    integer(length, 1);
    total = sum(total, length);
    return `[${k}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=end_sample=${length},asetpts=N/SR/TB[j${k}]`;
  });
  chains.push(`${samples.map((_, k) => `[j${k}]`).join("")}concat=n=${samples.length}:v=0:a=1,asetpts=N/SR/TB[out]`);
  return graphSize(chains.join(";"));
}

export function studioLoopPalindromeGraph(s: { frames: number; fps: number }): string {
  const frames = integer(s.frames, STUDIO_LOOP_MIN_FRAMES, STUDIO_LOOP_MAX_FRAMES), fps = frameRate(s.fps);
  const duration = (STUDIO_LOOP_CROSSFADE_FRAMES / fps).toFixed(6);
  const offset = ((frames - STUDIO_LOOP_CROSSFADE_FRAMES) / fps).toFixed(6);
  return graphSize(`[0:v:0]fps=${fps},trim=end_frame=${frames},setpts=PTS-STARTPTS,split=2[f][r];[r]reverse,setpts=PTS-STARTPTS[b];[f][b]xfade=transition=fade:duration=${duration}:offset=${offset},format=yuv420p[out]`);
}

export function studioLoopSeamGraph(s: { quarterWidth: number; quarterHeight: number }): string {
  const width = integer(s.quarterWidth, 10, 2048), height = integer(s.quarterHeight, 10, 2048);
  return graphSize(`[0:v:0]split=2[a][b];[b]trim=end_frame=1,setpts=PTS-STARTPTS[z];[a][z]concat=n=2:v=1:a=0,scale=${width}:${height}:flags=area,format=gray,tblend=all_mode=difference,scale=${Math.floor(width / 10)}:${Math.floor(height / 10)}:flags=area,signalstats,metadata=mode=print:key=lavfi.signalstats.YMAX:file=-[out]`);
}

/** The approved still held for a shot's frames: the plan's raster and rate, nothing else. */
export function studioStillHoldGraph(s: { width: number; height: number; fps: number; frames: number }): string {
  const width = pictureDimension(s.width), height = pictureDimension(s.height), fps = frameRate(s.fps);
  const frames = integer(s.frames, 1, STUDIO_HOLD_MAX_FRAMES);
  return graphSize(`[0:v:0]fps=${fps},trim=end_frame=${frames},setpts=PTS-STARTPTS,scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[out]`);
}

/** Licensed footage cut to a shot's frames at the plan's raster and rate. */
export function studioSourceConformGraph(s: { width: number; height: number; fps: number; start: number; frames: number }): string {
  const width = pictureDimension(s.width), height = pictureDimension(s.height), fps = frameRate(s.fps);
  const start = integer(s.start, 0), frames = integer(s.frames, 1, STUDIO_HOLD_MAX_FRAMES);
  return graphSize(`[0:v:0]fps=${fps},trim=start_frame=${start}:end_frame=${sum(start, frames)},setpts=PTS-STARTPTS,scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[out]`);
}

export const STUDIO_AUDIO_ENVELOPE_GRAPH = "[0:a:0]aresample=16000,aformat=sample_fmts=fltp:channel_layouts=mono,asetnsamples=n=160:p=1,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level,ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file=-[out]";

const PICTURE_SEGMENT_CHAIN = /^\[\d+:v:0\]fps=(\d+),trim=start_frame=(\d+):end_frame=(\d+),setpts=PTS-STARTPTS,scale=(\d+):(\d+):force_original_aspect_ratio=decrease:force_divisible_by=2,pad=\d+:\d+:\(ow-iw\)\/2:\(oh-ih\)\/2,setsar=1,format=yuv420p(?:,tpad=(?:start=(\d+)(?::stop=(\d+))?|stop=(\d+)))?\[v\d+\]$/;
const PICTURE_JOIN_CHAIN = /^\[\d+:v:0\]trim=end_frame=(\d+),setpts=PTS-STARTPTS\[j\d+\]$/;
const AUDIO_SEGMENT_CHAIN = /^\[\d+:a:0\]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=start_sample=(\d+):end_sample=(\d+),asetpts=N\/SR\/TB,adelay=delays=(\d+)S:all=1,asetpts=N\/SR\/TB\[a\d+\]$/;
const AUDIO_SEGMENT_OUTPUT = /^(?:\[a\d+\])+amix=inputs=\d+:duration=longest:normalize=0,apad=whole_len=(\d+),atrim=end_sample=\d+,asetpts=N\/SR\/TB\[out\]$/;
const AUDIO_JOIN_CHAIN = /^\[\d+:a:0\]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=end_sample=(\d+),asetpts=N\/SR\/TB\[j\d+\]$/;
const LOOP_PALINDROME = /^\[0:v:0\]fps=(\d+),trim=end_frame=(\d+),setpts=PTS-STARTPTS,split=2\[f\]\[r\];\[r\]reverse,setpts=PTS-STARTPTS\[b\];\[f\]\[b\]xfade=transition=fade:duration=\d+\.\d{6}:offset=\d+\.\d{6},format=yuv420p\[out\]$/;
const LOOP_SEAM = /^\[0:v:0\]split=2\[a\]\[b\];\[b\]trim=end_frame=1,setpts=PTS-STARTPTS\[z\];\[a\]\[z\]concat=n=2:v=1:a=0,scale=(\d+):(\d+):flags=area,format=gray,tblend=all_mode=difference,scale=\d+:\d+:flags=area,signalstats,metadata=mode=print:key=lavfi\.signalstats\.YMAX:file=-\[out\]$/;
const STILL_HOLD = /^\[0:v:0\]fps=(\d+),trim=end_frame=(\d+),setpts=PTS-STARTPTS,scale=(\d+):(\d+):force_original_aspect_ratio=decrease:force_divisible_by=2,pad=\d+:\d+:\(ow-iw\)\/2:\(oh-ih\)\/2,setsar=1,format=yuv420p\[out\]$/;
const SOURCE_CONFORM = /^\[0:v:0\]fps=(\d+),trim=start_frame=(\d+):end_frame=(\d+),setpts=PTS-STARTPTS,scale=(\d+):(\d+):force_original_aspect_ratio=decrease:force_divisible_by=2,pad=\d+:\d+:\(ow-iw\)\/2:\(oh-ih\)\/2,setsar=1,format=yuv420p\[out\]$/;

/** Count inputs only after the complete graph round-trips through its fixed builder. */
export function studioProductionGraphInputs(commandId: string, graph: string): number | null {
  if (typeof graph !== "string" || graph.length > MAX_GRAPH_BYTES) return null;
  try {
    if (commandId === "audio-envelope") return graph === STUDIO_AUDIO_ENVELOPE_GRAPH ? 1 : null;
    if (commandId === "still-hold") {
      const match = STILL_HOLD.exec(graph);
      return match && studioStillHoldGraph({ fps: Number(match[1]), frames: Number(match[2]), width: Number(match[3]), height: Number(match[4]) }) === graph ? 1 : null;
    }
    if (commandId === "source-conform") {
      const match = SOURCE_CONFORM.exec(graph);
      return match && studioSourceConformGraph({ fps: Number(match[1]), start: Number(match[2]), frames: Number(match[3]) - Number(match[2]), width: Number(match[4]), height: Number(match[5]) }) === graph ? 1 : null;
    }
    if (commandId === "loop-palindrome") {
      const match = LOOP_PALINDROME.exec(graph);
      return match && studioLoopPalindromeGraph({ fps: Number(match[1]), frames: Number(match[2]) }) === graph ? 1 : null;
    }
    if (commandId === "loop-seam") {
      const match = LOOP_SEAM.exec(graph);
      return match && studioLoopSeamGraph({ quarterWidth: Number(match[1]), quarterHeight: Number(match[2]) }) === graph ? 1 : null;
    }
    const chains = graph.split(";");
    const count = chains.length - 1;
    if (commandId === "reel-picture-segment") {
      if (count < 1 || count > STUDIO_REEL_SEGMENT_FILES) return null;
      const clips: StudioPictureSegmentClip[] = [];
      let fps = 0, width = 0, height = 0;
      for (let k = 0; k < count; k++) {
        const match = PICTURE_SEGMENT_CHAIN.exec(chains[k]!);
        if (!match) return null;
        if (k === 0) {
          fps = Number(match[1]); width = Number(match[4]); height = Number(match[5]);
        }
        const start = Number(match[2]);
        clips.push({ start, frames: Number(match[3]) - start, before: Number(match[6] ?? 0), after: Number(match[7] ?? match[8] ?? 0) });
      }
      return studioPictureSegmentGraph({ fps, width, height, clips }) === graph ? count : null;
    }
    if (commandId === "reel-audio-segment") {
      if (count < 1 || count > STUDIO_REEL_SEGMENT_FILES) return null;
      const output = AUDIO_SEGMENT_OUTPUT.exec(chains[count]!);
      if (!output) return null;
      const clips: StudioAudioSegmentClip[] = [];
      for (let k = 0; k < count; k++) {
        const match = AUDIO_SEGMENT_CHAIN.exec(chains[k]!);
        if (!match) return null;
        clips.push({ startSample: Number(match[1]), endSample: Number(match[2]), delaySamples: Number(match[3]) });
      }
      return studioAudioSegmentGraph({ samples: Number(output[1]), clips }) === graph ? count : null;
    }
    if (commandId === "reel-picture-join" || commandId === "reel-audio-join") {
      if (count < 2 || count > STUDIO_REEL_SEGMENTS) return null;
      const pattern = commandId === "reel-picture-join" ? PICTURE_JOIN_CHAIN : AUDIO_JOIN_CHAIN;
      const lengths: number[] = [];
      for (let k = 0; k < count; k++) {
        const match = pattern.exec(chains[k]!);
        if (!match) return null;
        lengths.push(Number(match[1]));
      }
      const rebuilt = commandId === "reel-picture-join" ? studioPictureJoinGraph(lengths) : studioAudioJoinGraph(lengths);
      return rebuilt === graph ? count : null;
    }
    return null;
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}
