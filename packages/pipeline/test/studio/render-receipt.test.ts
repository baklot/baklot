import { describe, expect, test } from "bun:test";
import { studioRuntimeOf } from "../../../../apps/studio/server/app.ts";
import type { StudioServerDeps } from "../../../../apps/studio/server/deps.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { StudioRenderJob, StudioRenderOutcome, StudioToolOutputOwner, StudioToolPort } from "../../src/hosted/studio/agent-ports.ts";
import { studioAudioSegmentGraph, studioLoopPalindromeGraph, studioSourceConformGraph, studioStillHoldGraph } from "../../src/hosted/studio/l-prod-graphs.ts";
import { runStudioRenderJob } from "../../src/hosted/studio/render-receipt.ts";
import { loadStudioToolRegistry } from "../../src/hosted/studio/tools.ts";

const address = { accountId: "account-test", productionId: "production-test" };
const owner = { unitId: "reel/voice", operation: "reel_test" };
const digest = `sha256:${"a".repeat(64)}`;
const types = ["audio/wav", "audio/mpeg", "audio/flac", "audio/mp4"] as const;
const clips = types.map(() => ({ startSample: 0, endSample: 100, delaySamples: 0 }));
const graph = studioAudioSegmentGraph({ samples: 100, clips });
const job: StudioRenderJob = {
  schemaVersion: 1, jobId: "job_reel", command: "ffmpeg/reel-audio-segment", deadlineMs: 600000,
  params: { input: "clip-%d.audio", graph, output: "segment.m4a" },
  inputs: types.map((mediaType, index) => ({ name: `clip-${index}.audio`, digest, bytes: 10, mediaType })),
};
const registry = loadStudioToolRegistry();

function receipt(): StudioRenderOutcome {
  const inputs = ["wav", "mp3", "flac", "mov"].flatMap((format, index) => [
    "-protocol_whitelist", "file,pipe", "-format_whitelist", format, "-f", format,
    ...(format === "mov" ? ["-enable_drefs", "0", "-use_absolute_path", "0"] : []),
    "-i", `/workspace/clip-${index}.audio`,
  ]);
  return {
    schemaVersion: 1, jobId: job.jobId, status: "ok", reason: null,
    outputs: [{ name: "segment.m4a", digest, bytes: 100, mediaType: "audio/mp4" }], values: {},
    tool: { id: "ffmpeg", version: registry.byId.ffmpeg!.version },
    argv: ["ffmpeg", "-nostdin", "-v", "error", "-xerror", ...inputs, "-filter_complex", graph, "-map", "[out]", "-vn", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-y", "/workspace/segment.m4a"], wallMs: 1,
  };
}
function port(result: StudioRenderOutcome, calls: { address: unknown; job: unknown; owner: unknown }[] = [], epochs: (string | null)[] = []): StudioToolPort {
  return { async run(sentAddress, sentJob, sentOwner, sentEpoch) { calls.push({ address: sentAddress, job: sentJob, owner: sentOwner }); epochs.push(sentEpoch); return result; } };
}

describe("studio render receipts", () => {
  test("accepts an exact mixed-audio receipt and forwards the exact address, job and owner", async () => {
    const calls: { address: unknown; job: unknown; owner: unknown }[] = [], epochs: (string | null)[] = [], expected = receipt();
    expect(await runStudioRenderJob({ db: new MemoryStateDatabase(), tools: port(expected, calls, epochs) }, address, job, owner, null)).toEqual(expected);
    expect(calls).toEqual([{ address, job, owner }]);
    expect(epochs).toEqual([null]);
    const reordered = { ...job, inputs: [job.inputs[3]!, job.inputs[1]!, job.inputs[0]!, job.inputs[2]!] };
    expect(await runStudioRenderJob({ db: new MemoryStateDatabase(), tools: port(expected) }, address, reordered, owner, null)).toEqual(expected);
  });

  test("forwards a different owner without silently substituting the original", async () => {
    const wrongOwner: StudioToolOutputOwner = { unitId: "reel/sound", operation: "reel_other" };
    const checked: StudioToolPort = { async run(sentAddress, sentJob, sentOwner, sentEpoch) {
      if (sentAddress !== address || sentJob !== job || sentOwner !== owner) throw new Error("wrong owner or address");
      if (sentEpoch !== null) throw new Error("wrong epoch");
      return receipt();
    } };
    await expect(runStudioRenderJob({ db: new MemoryStateDatabase(), tools: checked }, address, job, wrongOwner, null)).rejects.toThrow("wrong owner or address");
    await expect(runStudioRenderJob({ db: new MemoryStateDatabase(), tools: checked }, { ...address, productionId: "other" }, job, owner, null)).rejects.toThrow("wrong owner or address");
  });

  test("passes the exact owner and address to the real port's scoped artifact store", async () => {
    const scopes: unknown[] = [];
    const deps = {
      db: new MemoryStateDatabase(), vaultMaster: new Uint8Array(32), clock: { now: () => 1 },
      renderUrl: "http://127.0.0.1:1",
      media: { store: { artifactStore(scope: unknown) { scopes.push(scope); throw new Error("scope captured"); } } },
    } as unknown as StudioServerDeps;
    const rt = studioRuntimeOf(deps);
    await expect(runStudioRenderJob(rt, address, job, owner, null)).rejects.toThrow("scope captured");
    expect(scopes).toEqual([{ ...address, ...owner }]);
  });

  test("refuses wrong job, status, reason, tool, version and output descriptors", async () => {
    const expected = receipt();
    const bad = [
      { ...expected, jobId: "job_other" }, { ...expected, schemaVersion: 2 },
      { ...expected, status: "failed", reason: "failed" }, { ...expected, reason: "unexpected" },
      { ...expected, tool: { ...expected.tool, id: "ffprobe" } }, { ...expected, tool: { ...expected.tool, version: "wrong" } },
      { ...expected, outputs: [] }, { ...expected, outputs: [...expected.outputs, expected.outputs[0]!] },
      { ...expected, outputs: [{ ...expected.outputs[0]!, name: "other.m4a" }] },
      { ...expected, outputs: [{ ...expected.outputs[0]!, mediaType: "video/mp4" }] },
    ];
    for (const result of bad) await expect(runStudioRenderJob({ db: new MemoryStateDatabase(), tools: port(result as StudioRenderOutcome) }, address, job, owner, null)).rejects.toThrow();
  });

  test("refuses reordered file paths and per-file demuxer options", async () => {
    const expected = receipt();
    const paths = [...expected.argv];
    const first = paths.indexOf("/workspace/clip-0.audio"), second = paths.indexOf("/workspace/clip-1.audio");
    [paths[first], paths[second]] = [paths[second]!, paths[first]!];
    const options = [...expected.argv];
    const wav = options.indexOf("wav"), mp3 = options.indexOf("mp3");
    [options[wav], options[mp3]] = [options[mp3]!, options[wav]!];
    const format = [...expected.argv];
    format[format.indexOf("-f") + 1] = "mp3";
    const relative = [...expected.argv];
    relative[first] = "clip-0.audio";
    for (const argv of [paths, options, format, relative]) {
      await expect(runStudioRenderJob({ db: new MemoryStateDatabase(), tools: port({ ...expected, argv }) }, address, job, owner, null)).rejects.toThrow("argv");
    }
  });

  test("refuses unsupported MIME, missing bindings, and invalid or mismatched graphs before dispatch", async () => {
    const calls: { address: unknown; job: unknown; owner: unknown }[] = [], tools = port(receipt(), calls);
    const unsupported = { ...job, inputs: [{ ...job.inputs[0]!, mediaType: "audio/ogg" }, ...job.inputs.slice(1)] } as unknown as StudioRenderJob;
    const gap = { ...job, inputs: [job.inputs[0]!, job.inputs[2]!, job.inputs[3]!] };
    const badGraph = { ...job, params: { ...job.params, graph: `${graph},movie=x` } };
    const wrongCount = { ...job, params: { ...job.params, graph: studioAudioSegmentGraph({ samples: 100, clips: clips.slice(0, 3) }) } };
    for (const input of [unsupported, gap, badGraph, wrongCount]) await expect(runStudioRenderJob({ db: new MemoryStateDatabase(), tools }, address, input, owner, null)).rejects.toThrow();
    expect(calls).toEqual([]);
  });
  test("accepts a single-input probe with no outputs and refuses changed demuxer options", async () => {
    const probe: StudioRenderJob = { schemaVersion: 1, jobId: "job_probe", command: "ffprobe/streams", deadlineMs: 600000,
      params: { input: "take.mp4" }, inputs: [{ name: "take.mp4", digest, bytes: 10, mediaType: "video/mp4" }] };
    const result: StudioRenderOutcome = {
      ...receipt(), jobId: probe.jobId, outputs: [], tool: { id: "ffprobe", version: registry.byId.ffprobe!.version },
      argv: ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json",
        "-protocol_whitelist", "file,pipe", "-format_whitelist", "mov", "-f", "mov", "-enable_drefs", "0", "-use_absolute_path", "0", "/workspace/take.mp4"],
    };
    expect(await runStudioRenderJob({ db: new MemoryStateDatabase(), tools: port(result) }, address, probe, owner, null)).toEqual(result);
    const argv = [...result.argv];
    argv[argv.indexOf("-enable_drefs") + 1] = "1";
    await expect(runStudioRenderJob({ db: new MemoryStateDatabase(), tools: port({ ...result, argv }) }, address, probe, owner, null)).rejects.toThrow("argv");
  });


  test("accepts a single-input loop and rejects an unprofiled tool", async () => {
    const loopGraph = studioLoopPalindromeGraph({ frames: 24, fps: 24 });
    const loop: StudioRenderJob = { schemaVersion: 1, jobId: "job_loop", command: "ffmpeg/loop-palindrome", deadlineMs: 600000,
      params: { input: "take.mp4", graph: loopGraph, output: "loop.mp4" }, inputs: [{ name: "take.mp4", digest, bytes: 10, mediaType: "video/mp4" }] };
    const result: StudioRenderOutcome = { ...receipt(), jobId: loop.jobId, outputs: [{ name: "loop.mp4", digest, bytes: 100, mediaType: "video/mp4" }],
      argv: ["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe", "-format_whitelist", "mov", "-f", "mov", "-enable_drefs", "0", "-use_absolute_path", "0", "-i", "/workspace/take.mp4", "-filter_complex", loopGraph, "-map", "[out]", "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-y", "/workspace/loop.mp4"] };
    expect(await runStudioRenderJob({ db: new MemoryStateDatabase(), tools: port(result) }, address, loop, owner, null)).toEqual(result);
    const unprofiled: StudioRenderJob = { ...loop, command: "whisper/transcribe", params: { input: "take.mp4", output: "transcript" } };
    await expect(runStudioRenderJob({ db: new MemoryStateDatabase(), tools: port(result) }, address, unprofiled, owner, null)).rejects.toThrow("no media profile");
  });

  test("accepts the still hold and the licensed footage cut, and refuses one's graph on the other, before any dispatch", async () => {
    const holdGraph = studioStillHoldGraph({ width: 320, height: 180, fps: 24, frames: 48 });
    const conformGraph = studioSourceConformGraph({ width: 320, height: 180, fps: 24, start: 0, frames: 48 });
    const still = { name: "still.png", digest, bytes: 10, mediaType: "image/png" } as const;
    const source = { name: "source.mp4", digest, bytes: 10, mediaType: "video/mp4" } as const;
    const hold: StudioRenderJob = { schemaVersion: 1, jobId: "job_hold", command: "ffmpeg/still-hold", deadlineMs: 600000, params: { input: still.name, graph: holdGraph, output: "hold.mp4" }, inputs: [still] };
    const conform: StudioRenderJob = { schemaVersion: 1, jobId: "job_conform", command: "ffmpeg/source-conform", deadlineMs: 600000, params: { input: source.name, graph: conformGraph, output: "conformed.mp4" }, inputs: [source] };
    const tail = (graphText: string, output: string) => ["-filter_complex", graphText, "-map", "[out]", "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-y", `/workspace/${output}`];
    const base = { ...receipt(), outputs: [{ name: "x.mp4", digest, bytes: 100, mediaType: "video/mp4" }] };
    const held: StudioRenderOutcome = { ...base, jobId: hold.jobId, outputs: [{ name: "hold.mp4", digest, bytes: 100, mediaType: "video/mp4" }],
      argv: ["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe", "-loop", "1", "-format_whitelist", "image2", "-codec_whitelist", "png", "-f", "image2", "-pattern_type", "none", "-c:v", "png", "-i", "/workspace/still.png", ...tail(holdGraph, "hold.mp4")] };
    const cut: StudioRenderOutcome = { ...base, jobId: conform.jobId, outputs: [{ name: "conformed.mp4", digest, bytes: 100, mediaType: "video/mp4" }],
      argv: ["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe", "-format_whitelist", "mov", "-f", "mov", "-enable_drefs", "0", "-use_absolute_path", "0", "-i", "/workspace/source.mp4", ...tail(conformGraph, "conformed.mp4")] };
    expect(await runStudioRenderJob({ db: new MemoryStateDatabase(), tools: port(held) }, address, hold, owner, null)).toEqual(held);
    expect(await runStudioRenderJob({ db: new MemoryStateDatabase(), tools: port(cut) }, address, conform, owner, null)).toEqual(cut);
    const calls: { address: unknown; job: unknown; owner: unknown }[] = [];
    for (const refused of [
      { ...hold, params: { ...hold.params, graph: conformGraph } },
      { ...conform, params: { ...conform.params, graph: holdGraph } },
      { ...hold, params: { ...hold.params, graph: `${holdGraph},movie=x` } },
      { ...hold, params: { ...hold.params, output: "other.mp4" } },
      { ...hold, inputs: [source] },
      { ...conform, inputs: [still] },
    ]) await expect(runStudioRenderJob({ db: new MemoryStateDatabase(), tools: port(held, calls) }, address, refused as StudioRenderJob, owner, null)).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});
