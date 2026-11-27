import { describe, expect, test } from "bun:test";
import {
  STUDIO_AUDIO_ENVELOPE_GRAPH,
  STUDIO_HOLD_MAX_FRAMES,
  STUDIO_LOOP_CROSSFADE_FRAMES,
  STUDIO_LOOP_MAX_FRAMES,
  STUDIO_LOOP_MIN_FRAMES,
  STUDIO_REEL_AUDIO_RATE,
  STUDIO_REEL_SEGMENT_FILES,
  STUDIO_REEL_SEGMENTS,
  studioAudioJoinGraph,
  studioAudioSegmentGraph,
  studioLoopPalindromeGraph,
  studioLoopSeamGraph,
  studioPictureJoinGraph,
  studioPictureSegmentGraph,
  studioProductionGraphInputs,
  studioSourceConformGraph,
  studioStillHoldGraph,
  studioReelSampleOf,
  type StudioAudioSegmentClip,
  type StudioPictureSegmentClip,
} from "../../src/hosted/studio/l-prod-graphs.ts";

const pictureClips: readonly StudioPictureSegmentClip[] = [
  { start: 3, frames: 10, before: 4, after: 5 },
  { start: 8, frames: 7, before: 0, after: 3 },
  { start: 0, frames: 1, before: 0, after: 0 },
];
const audioClips: readonly StudioAudioSegmentClip[] = [
  { startSample: 10, endSample: 50, delaySamples: 60 },
  { startSample: 20, endSample: 60, delaySamples: 0 },
];
const pictureOptions = { width: 640, height: 360, fps: 24, clips: pictureClips };
const audioOptions = { samples: 100, clips: audioClips };
const picture = studioPictureSegmentGraph(pictureOptions);
const pictureJoin = studioPictureJoinGraph([22, 29]);
const audio = studioAudioSegmentGraph(audioOptions);
const audioJoin = studioAudioJoinGraph([240000, 96000]);
const palindrome = studioLoopPalindromeGraph({ frames: 36, fps: 24 });
const seam = studioLoopSeamGraph({ quarterWidth: 319, quarterHeight: 180 });
const hold = studioStillHoldGraph({ width: 640, height: 360, fps: 24, frames: 52 });
const conform = studioSourceConformGraph({ width: 640, height: 360, fps: 24, start: 6, frames: 52 });
const graphs: readonly (readonly [string, string, number])[] = [
  ["reel-picture-segment", picture, 3],
  ["reel-picture-join", pictureJoin, 2],
  ["reel-audio-segment", audio, 2],
  ["reel-audio-join", audioJoin, 2],
  ["loop-palindrome", palindrome, 1],
  ["loop-seam", seam, 1],
  ["audio-envelope", STUDIO_AUDIO_ENVELOPE_GRAPH, 1],
  ["still-hold", hold, 1],
  ["source-conform", conform, 1],
];

describe("production filter graphs", () => {
  test("exposes the shared reel and loop limits", () => {
    expect([STUDIO_REEL_SEGMENT_FILES, STUDIO_REEL_SEGMENTS, STUDIO_REEL_AUDIO_RATE]).toEqual([15, 16, 48000]);
    expect([STUDIO_LOOP_CROSSFADE_FRAMES, STUDIO_LOOP_MIN_FRAMES, STUDIO_LOOP_MAX_FRAMES]).toEqual([12, 24, 360]);
  });

  test("builds the exact picture segment, including all padding forms", () => {
    expect(picture).toBe(
      "[0:v:0]fps=24,trim=start_frame=3:end_frame=13,setpts=PTS-STARTPTS,scale=640:360:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=640:360:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,tpad=start=4:stop=5[v0];" +
      "[1:v:0]fps=24,trim=start_frame=8:end_frame=15,setpts=PTS-STARTPTS,scale=640:360:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=640:360:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,tpad=stop=3[v1];" +
      "[2:v:0]fps=24,trim=start_frame=0:end_frame=1,setpts=PTS-STARTPTS,scale=640:360:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=640:360:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[v2];" +
      "[v0][v1][v2]concat=n=3:v=1:a=0[out]",
    );
    const leading = studioPictureSegmentGraph({ ...pictureOptions, clips: [{ start: 0, frames: 2, before: 7, after: 0 }] });
    expect(leading).toBe("[0:v:0]fps=24,trim=start_frame=0:end_frame=2,setpts=PTS-STARTPTS,scale=640:360:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=640:360:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,tpad=start=7[v0];[v0]concat=n=1:v=1:a=0[out]");
    expect(studioProductionGraphInputs("reel-picture-segment", leading)).toBe(1);
  });

  test("builds the exact picture and audio joins with per-input trims", () => {
    expect(pictureJoin).toBe("[0:v:0]trim=end_frame=22,setpts=PTS-STARTPTS[j0];[1:v:0]trim=end_frame=29,setpts=PTS-STARTPTS[j1];[j0][j1]concat=n=2:v=1:a=0[out]");
    expect(audioJoin).toBe("[0:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=end_sample=240000,asetpts=N/SR/TB[j0];[1:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=end_sample=96000,asetpts=N/SR/TB[j1];[j0][j1]concat=n=2:v=0:a=1,asetpts=N/SR/TB[out]");
  });

  test("builds the exact sample-aligned audio segment", () => {
    expect(audio).toBe(
      "[0:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=start_sample=10:end_sample=50,asetpts=N/SR/TB,adelay=delays=60S:all=1,asetpts=N/SR/TB[a0];" +
      "[1:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=start_sample=20:end_sample=60,asetpts=N/SR/TB,adelay=delays=0S:all=1,asetpts=N/SR/TB[a1];" +
      "[a0][a1]amix=inputs=2:duration=longest:normalize=0,apad=whole_len=100,atrim=end_sample=100,asetpts=N/SR/TB[out]",
    );
  });

  test("builds the exact palindrome, seam and envelope graphs", () => {
    expect(palindrome).toBe("[0:v:0]fps=24,trim=end_frame=36,setpts=PTS-STARTPTS,split=2[f][r];[r]reverse,setpts=PTS-STARTPTS[b];[f][b]xfade=transition=fade:duration=0.500000:offset=1.000000,format=yuv420p[out]");
    expect(seam).toBe("[0:v:0]split=2[a][b];[b]trim=end_frame=1,setpts=PTS-STARTPTS[z];[a][z]concat=n=2:v=1:a=0,scale=319:180:flags=area,format=gray,tblend=all_mode=difference,scale=31:18:flags=area,signalstats,metadata=mode=print:key=lavfi.signalstats.YMAX:file=-[out]");
    expect(STUDIO_AUDIO_ENVELOPE_GRAPH).toBe("[0:a:0]aresample=16000,aformat=sample_fmts=fltp:channel_layouts=mono,asetnsamples=n=160:p=1,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level,ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file=-[out]");
    expect(studioLoopPalindromeGraph({ frames: 24, fps: 7 })).toContain("duration=1.714286:offset=1.714286");
  });

  test("round-trips every graph and each permitted input count", () => {
    for (const [id, graph, count] of graphs) expect(studioProductionGraphInputs(id, graph)).toBe(count);
    for (let n = 1; n <= 15; n++) {
      const pictures = Array.from({ length: n }, (_, i) => ({ start: i, frames: 10, before: i === 0 ? 1 : 0, after: i % 2 }));
      const sounds = Array.from({ length: n }, (_, i) => ({ startSample: i, endSample: i + 1, delaySamples: i }));
      expect(studioProductionGraphInputs("reel-picture-segment", studioPictureSegmentGraph({ ...pictureOptions, clips: pictures }))).toBe(n);
      expect(studioProductionGraphInputs("reel-audio-segment", studioAudioSegmentGraph({ samples: 15, clips: sounds }))).toBe(n);
    }
    for (let n = 2; n <= 16; n++) {
      const lengths = Array.from({ length: n }, (_, i) => i + 1);
      expect(studioProductionGraphInputs("reel-picture-join", studioPictureJoinGraph(lengths))).toBe(n);
      expect(studioProductionGraphInputs("reel-audio-join", studioAudioJoinGraph(lengths))).toBe(n);
    }
    for (const frames of [24, 360]) for (const fps of [1, 120]) {
      expect(studioProductionGraphInputs("loop-palindrome", studioLoopPalindromeGraph({ frames, fps }))).toBe(1);
    }
    for (const quarterWidth of [10, 2048]) for (const quarterHeight of [10, 2048]) {
      expect(studioProductionGraphInputs("loop-seam", studioLoopSeamGraph({ quarterWidth, quarterHeight }))).toBe(1);
    }
  });

  test("converts frame positions to exact integer sample boundaries", () => {
    expect(studioReelSampleOf(0, 24)).toBe(0);
    expect(studioReelSampleOf(1, 24)).toBe(2000);
    expect(studioReelSampleOf(1, 29)).toBe(1655);
    expect(studioReelSampleOf(1001, 30)).toBe(1601600);
    expect(studioReelSampleOf(22517998136852, 120)).toBe(9007199254740800);
    // The fractional quotient here rounds up in floating point before Math.floor.
    expect(studioReelSampleOf(19999999999993, 119)).toBe(8067226890753478);
    for (const frame of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => studioReelSampleOf(frame, 24)).toThrow(RangeError);
    }
    for (const fps of [0, -1, 1.5, 121, NaN, Infinity]) expect(() => studioReelSampleOf(1, fps)).toThrow(RangeError);
    expect(() => studioReelSampleOf(Number.MAX_SAFE_INTEGER, 120)).toThrow(RangeError);
  });

  test("refuses invalid input counts and missing array entries", () => {
    expect(() => studioPictureSegmentGraph({ ...pictureOptions, clips: [] })).toThrow(RangeError);
    expect(() => studioAudioSegmentGraph({ ...audioOptions, clips: [] })).toThrow(RangeError);
    expect(() => studioPictureSegmentGraph({ ...pictureOptions, clips: Array.from({ length: 16 }, () => pictureClips[0]!) })).toThrow(RangeError);
    expect(() => studioAudioSegmentGraph({ ...audioOptions, clips: Array.from({ length: 16 }, () => audioClips[0]!) })).toThrow(RangeError);
    for (const values of [[], [1], Array.from({ length: 17 }, () => 1), Array<number>(2)]) {
      expect(() => studioPictureJoinGraph(values)).toThrow(RangeError);
      expect(() => studioAudioJoinGraph(values)).toThrow(RangeError);
    }
    expect(() => studioPictureSegmentGraph({ ...pictureOptions, clips: Array<StudioPictureSegmentClip>(1) })).toThrow(RangeError);
    expect(() => studioAudioSegmentGraph({ ...audioOptions, clips: Array<StudioAudioSegmentClip>(1) })).toThrow(RangeError);
  });

  test("enforces picture dimensions, frame bounds and safe sums", () => {
    for (const size of [0, 1, 3, 8193, 8194, 2.5, NaN, Infinity]) {
      expect(() => studioPictureSegmentGraph({ ...pictureOptions, width: size })).toThrow(RangeError);
      expect(() => studioPictureSegmentGraph({ ...pictureOptions, height: size })).toThrow(RangeError);
    }
    for (const fps of [0, 121, 2.5, NaN, Infinity]) {
      expect(() => studioPictureSegmentGraph({ ...pictureOptions, fps })).toThrow(RangeError);
    }
    for (const value of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      for (const field of ["start", "before", "after"] as const) {
        expect(() => studioPictureSegmentGraph({ ...pictureOptions, clips: [{ ...pictureClips[0]!, [field]: value }] })).toThrow(RangeError);
      }
      expect(() => studioPictureSegmentGraph({ ...pictureOptions, clips: [{ ...pictureClips[0]!, frames: value }] })).toThrow(RangeError);
    }
    expect(() => studioPictureSegmentGraph({ ...pictureOptions, clips: [{ ...pictureClips[0]!, frames: 0 }] })).toThrow(RangeError);
    expect(() => studioPictureSegmentGraph({ ...pictureOptions, clips: [pictureClips[0]!, { ...pictureClips[1]!, before: 1 }] })).toThrow(RangeError);
    expect(() => studioPictureSegmentGraph({ ...pictureOptions, clips: [{ start: Number.MAX_SAFE_INTEGER, frames: 1, before: 0, after: 0 }] })).toThrow(RangeError);
    expect(() => studioPictureSegmentGraph({ ...pictureOptions, clips: [{ start: 0, frames: Number.MAX_SAFE_INTEGER, before: 1, after: 0 }] })).toThrow(RangeError);
    expect(() => studioPictureJoinGraph([Number.MAX_SAFE_INTEGER, 1])).toThrow(RangeError);
    for (const length of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => studioPictureJoinGraph([1, length])).toThrow(RangeError);
    }
    const boundary = studioPictureSegmentGraph({ width: 2, height: 8192, fps: 120, clips: [{ start: Number.MAX_SAFE_INTEGER - 1, frames: 1, before: 0, after: 0 }] });
    expect(studioProductionGraphInputs("reel-picture-segment", boundary)).toBe(1);
  });

  test("enforces audio ranges, placement and safe sample sums", () => {
    for (const samples of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => studioAudioSegmentGraph({ ...audioOptions, samples })).toThrow(RangeError);
    }
    for (const value of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      for (const field of ["startSample", "endSample", "delaySamples"] as const) {
        expect(() => studioAudioSegmentGraph({ ...audioOptions, clips: [{ ...audioClips[0]!, [field]: value }] })).toThrow(RangeError);
      }
    }
    for (const clip of [
      { startSample: 0, endSample: 0, delaySamples: 0 },
      { startSample: 20, endSample: 19, delaySamples: 0 },
      { startSample: 10, endSample: 50, delaySamples: 61 },
      { startSample: 0, endSample: 1, delaySamples: 100 },
    ]) expect(() => studioAudioSegmentGraph({ samples: 100, clips: [clip] })).toThrow(RangeError);
    expect(() => studioAudioJoinGraph([Number.MAX_SAFE_INTEGER, 1])).toThrow(RangeError);
    for (const length of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => studioAudioJoinGraph([1, length])).toThrow(RangeError);
    }
    const boundary = studioAudioSegmentGraph({ samples: Number.MAX_SAFE_INTEGER, clips: [{ startSample: 0, endSample: Number.MAX_SAFE_INTEGER, delaySamples: 0 }] });
    expect(studioProductionGraphInputs("reel-audio-segment", boundary)).toBe(1);
    expect(() => studioAudioSegmentGraph({ samples: Number.MAX_SAFE_INTEGER, clips: [{ startSample: 0, endSample: Number.MAX_SAFE_INTEGER, delaySamples: 1 }] })).toThrow(RangeError);
  });

  test("enforces loop frame, frame-rate and quarter-resolution bounds", () => {
    for (const frames of [0, 23, 361, 24.5, NaN, Infinity]) {
      expect(() => studioLoopPalindromeGraph({ frames, fps: 24 })).toThrow(RangeError);
    }
    for (const fps of [0, -1, 121, 23.5, NaN, Infinity]) {
      expect(() => studioLoopPalindromeGraph({ frames: 24, fps })).toThrow(RangeError);
    }
    for (const size of [0, 9, 2049, 10.5, NaN, Infinity]) {
      expect(() => studioLoopSeamGraph({ quarterWidth: size, quarterHeight: 10 })).toThrow(RangeError);
      expect(() => studioLoopSeamGraph({ quarterWidth: 10, quarterHeight: size })).toThrow(RangeError);
    }
  });

  test("builds the exact still hold and licensed footage cut, and keeps them apart", () => {
    expect(hold).toBe("[0:v:0]fps=24,trim=end_frame=52,setpts=PTS-STARTPTS,scale=640:360:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=640:360:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[out]");
    expect(conform).toBe("[0:v:0]fps=24,trim=start_frame=6:end_frame=58,setpts=PTS-STARTPTS,scale=640:360:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=640:360:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[out]");
    expect(studioProductionGraphInputs("still-hold", conform)).toBeNull();
    expect(studioProductionGraphInputs("source-conform", hold)).toBeNull();
    expect(studioProductionGraphInputs("loop-palindrome", hold)).toBeNull();
    expect(studioProductionGraphInputs("still-hold", hold.replace("end_frame=52", "end_frame=052"))).toBeNull();
    expect(studioProductionGraphInputs("still-hold", hold.replace("end_frame=52", `end_frame=${STUDIO_HOLD_MAX_FRAMES + 1}`))).toBeNull();
    expect(studioProductionGraphInputs("still-hold", hold.replace("pad=640:360", "pad=642:360"))).toBeNull();
    expect(studioProductionGraphInputs("still-hold", hold.replace("fps=24", "fps=121"))).toBeNull();
    expect(studioProductionGraphInputs("source-conform", conform.replace("start_frame=6", "start_frame=06"))).toBeNull();
    expect(studioProductionGraphInputs("source-conform", conform.replace("end_frame=58", "end_frame=6"))).toBeNull();
    expect(studioProductionGraphInputs("source-conform", conform.replace("end_frame=58", "end_frame=9007199254740992"))).toBeNull();
  });

  test("enforces hold and conform frame, frame-rate and picture bounds", () => {
    expect(studioProductionGraphInputs("still-hold", studioStillHoldGraph({ width: 2, height: 8192, fps: 120, frames: STUDIO_HOLD_MAX_FRAMES }))).toBe(1);
    for (const frames of [0, -1, 1.5, NaN, Infinity, STUDIO_HOLD_MAX_FRAMES + 1]) {
      expect(() => studioStillHoldGraph({ width: 640, height: 360, fps: 24, frames })).toThrow(RangeError);
      expect(() => studioSourceConformGraph({ width: 640, height: 360, fps: 24, start: 0, frames })).toThrow(RangeError);
    }
    for (const start of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
      expect(() => studioSourceConformGraph({ width: 640, height: 360, fps: 24, start, frames: 2 })).toThrow(RangeError);
    }
    for (const fps of [0, -1, 121, 2.5, NaN]) {
      expect(() => studioStillHoldGraph({ width: 640, height: 360, fps, frames: 24 })).toThrow(RangeError);
      expect(() => studioSourceConformGraph({ width: 640, height: 360, fps, start: 0, frames: 24 })).toThrow(RangeError);
    }
    for (const size of [0, 1, 3, 8193, 8194, NaN]) {
      expect(() => studioStillHoldGraph({ width: size, height: 360, fps: 24, frames: 24 })).toThrow(RangeError);
      expect(() => studioSourceConformGraph({ width: 640, height: size, fps: 24, start: 0, frames: 24 })).toThrow(RangeError);
    }
  });

  test("rejects injected filters, paths, extra chains and non-canonical bytes for every command", () => {
    for (const [id, graph] of graphs) {
      for (const suffix of [",movie=/tmp/x", ",amovie=/tmp/x", ",sendcmd=f=/tmp/x", ";[9:v:0]null[out]", "\n", " "]) {
        expect(studioProductionGraphInputs(id, graph + suffix)).toBeNull();
      }
      expect(studioProductionGraphInputs(id, `${graph}${"x".repeat(4097)}`)).toBeNull();
      expect(studioProductionGraphInputs(id, graph.replace("[0:", "[00:"))).toBeNull();
    }
    expect(studioProductionGraphInputs("loop-seam", seam.replace("file=-", "file=/tmp/x"))).toBeNull();
    expect(studioProductionGraphInputs("audio-envelope", STUDIO_AUDIO_ENVELOPE_GRAPH.replace("file=-", "file=/tmp/x"))).toBeNull();
    expect(studioProductionGraphInputs("reel-picture-segment", picture.replace("format=yuv420p", "format=yuv420p,movie=x"))).toBeNull();
    expect(studioProductionGraphInputs("reel-audio-segment", audio.replace("adelay=", "amovie=x,adelay="))).toBeNull();
    expect(studioProductionGraphInputs("reel-audio-segment", audio.replace("adelay=", "sendcmd=f=x,adelay="))).toBeNull();
    expect(studioProductionGraphInputs("other", picture)).toBeNull();
    expect(studioProductionGraphInputs("reel-picture-segment", null as unknown as string)).toBeNull();
  });

  test("rejects renumbered and repeated inputs, altered counts and inconsistent labels", () => {
    expect(studioProductionGraphInputs("reel-picture-segment", picture.replace("[1:v:0]", "[4:v:0]"))).toBeNull();
    expect(studioProductionGraphInputs("reel-picture-segment", picture.replace("[1:v:0]", "[0:v:0]"))).toBeNull();
    expect(studioProductionGraphInputs("reel-picture-segment", picture.replace("[v1]", "[v0]"))).toBeNull();
    expect(studioProductionGraphInputs("reel-picture-segment", picture.replace("concat=n=3", "concat=n=2"))).toBeNull();
    expect(studioProductionGraphInputs("reel-picture-join", pictureJoin.replace("[1:v:0]", "[0:v:0]"))).toBeNull();
    expect(studioProductionGraphInputs("reel-picture-join", pictureJoin.replace("[j0][j1]", "[j0][j0]"))).toBeNull();
    expect(studioProductionGraphInputs("reel-audio-segment", audio.replace("[1:a:0]", "[0:a:0]"))).toBeNull();
    expect(studioProductionGraphInputs("reel-audio-segment", audio.replace("amix=inputs=2", "amix=inputs=3"))).toBeNull();
    expect(studioProductionGraphInputs("reel-audio-join", audioJoin.replace("[1:a:0]", "[2:a:0]"))).toBeNull();
    expect(studioProductionGraphInputs("reel-audio-join", audioJoin.replace("[j1]", "[j0]"))).toBeNull();
    const singlePicture = picture.split(";")[2]!;
    const sixteen = Array.from({ length: 16 }, (_, i) => singlePicture.replace("[2:v:0]", `[${i}:v:0]`).replace("[v2]", `[v${i}]`)).join(";");
    expect(studioProductionGraphInputs("reel-picture-segment", `${sixteen};${Array.from({ length: 16 }, (_, i) => `[v${i}]`).join("")}concat=n=16:v=1:a=0[out]`)).toBeNull();
    const singleAudio = audio.split(";")[1]!;
    const sixteenAudio = Array.from({ length: 16 }, (_, i) => singleAudio.replace("[1:a:0]", `[${i}:a:0]`).replace("[a1]", `[a${i}]`)).join(";");
    expect(studioProductionGraphInputs("reel-audio-segment", `${sixteenAudio};${Array.from({ length: 16 }, (_, i) => `[a${i}]`).join("")}amix=inputs=16:duration=longest:normalize=0,apad=whole_len=100,atrim=end_sample=100[out]`)).toBeNull();
    expect(studioProductionGraphInputs("reel-picture-join", `${pictureJoin.split(";")[0]};[j0]concat=n=1:v=1:a=0[out]`)).toBeNull();
    expect(studioProductionGraphInputs("reel-audio-join", `${audioJoin.split(";")[0]};[j0]concat=n=1:v=0:a=1[out]`)).toBeNull();
  });

  test("rejects alternate spellings, inconsistent dimensions and out-of-bounds numbers", () => {
    expect(studioProductionGraphInputs("reel-picture-segment", picture.replace("fps=24", "fps=024"))).toBeNull();
    expect(studioProductionGraphInputs("reel-picture-segment", picture.replace("start_frame=3", "start_frame=03"))).toBeNull();
    expect(studioProductionGraphInputs("reel-picture-segment", picture.replace("fps=24", "fps=121"))).toBeNull();
    expect(studioProductionGraphInputs("reel-picture-segment", picture.replace("scale=640:360", "scale=8194:360"))).toBeNull();
    expect(studioProductionGraphInputs("reel-picture-segment", picture.replace("pad=640:360", "pad=642:360"))).toBeNull();
    expect(studioProductionGraphInputs("reel-picture-segment", picture.replace("end_frame=13", "end_frame=9007199254740992"))).toBeNull();
    expect(studioProductionGraphInputs("reel-picture-join", pictureJoin.replace("end_frame=22", "end_frame=0"))).toBeNull();
    expect(studioProductionGraphInputs("reel-audio-segment", audio.replace("end_sample=50", "end_sample=51"))).toBeNull();
    expect(studioProductionGraphInputs("reel-audio-segment", audio.replace("whole_len=100", "whole_len=0100"))).toBeNull();
    expect(studioProductionGraphInputs("reel-audio-segment", audio.replace("atrim=end_sample=100", "atrim=end_sample=101"))).toBeNull();
    expect(studioProductionGraphInputs("reel-audio-join", audioJoin.replace("end_sample=240000", "end_sample=9007199254740992"))).toBeNull();
    expect(studioProductionGraphInputs("loop-palindrome", palindrome.replace("fps=24", "fps=121"))).toBeNull();
    expect(studioProductionGraphInputs("loop-palindrome", palindrome.replace("end_frame=36", "end_frame=23"))).toBeNull();
    expect(studioProductionGraphInputs("loop-palindrome", palindrome.replace("duration=0.500000", "duration=0.5"))).toBeNull();
    expect(studioProductionGraphInputs("loop-palindrome", palindrome.replace("offset=1.000000", "offset=1.000001"))).toBeNull();
    expect(studioProductionGraphInputs("loop-seam", seam.replace("scale=319:180", "scale=2049:180"))).toBeNull();
    expect(studioProductionGraphInputs("loop-seam", seam.replace("scale=31:18", "scale=30:18"))).toBeNull();
  });
});
