import { describe, expect, test } from "bun:test";
import { readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { StudioToolCommand } from "../../core/src/studio/tool-command.ts";
import type { StudioRenderCommand, StudioRenderFinishRequest, StudioRenderFinishResult } from "../../pipeline/src/hosted/studio/pack/api.ts";
import { loadStudioPack } from "../../pipeline/src/hosted/studio/pack/load.ts";
import { loadStudioToolRegistry } from "../../pipeline/src/hosted/studio/tools.ts";
import { executeRenderJob } from "../render-worker/execute.ts";

const base = loadStudioToolRegistry();
const command: StudioToolCommand = {
 tool: "ffmpeg", id: "fixture-frames", timeoutMs: 20000, does: "Generate fixture frames",
 argv: ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=16x16:r=24", "-frames:v", "24", "-start_number", "0", "frame-%d.png"],
 params: { output: { kind: "output", pattern: null, min: null, max: null } },
};
const registry = { ...base, commands: [...base.commands, command], commandsById: { ...base.commandsById, "ffmpeg/fixture-frames": command } };
const job = { schemaVersion: 1, jobId: "finish_test", command: "ffmpeg/fixture-frames", params: { output: "result.mp4" }, inputs: [], deadlineMs: 20000 };
const render = loadStudioPack().code.render as Record<string, StudioRenderCommand>;
async function execute(finish: NonNullable<StudioRenderCommand["finish"]>, values?: StudioRenderCommand["values"]) {
 render[job.command] = { scripts: [], finish, ...(values ? { values } : {}) };
 try { return await executeRenderJob(job, Readable.from([]), registry); }
 finally { delete render[job.command]; }
}

describe("render finish", () => {
 test("encodes command-produced frames into the declared output", async () => {
  let receipt: StudioRenderFinishResult | undefined;
  const result = await execute(async (_job, { directory, outputs, run }) => {
   const encoded = await run({ tool: "ffmpeg", input: join(directory, "frame-%d.png"), output: outputs.output!, frames: 24, fps: 24 });
   receipt = encoded;
   expect(encoded.tool).toEqual({ id: "ffmpeg", version: base.byId.ffmpeg!.version });
   expect(encoded.argv).toEqual(["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-f", "image2", "-c:v", "png", "-framerate", "24", "-start_number", "0", "-i", join(directory, "frame-%d.png"), "-frames:v", "24", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-f", "mp4", outputs.output!]);
   expect(encoded.stdout).toBe("");
   const bytes = await readFile(outputs.output!);
   expect(bytes.indexOf("moov")).toBeGreaterThan(-1);
   expect(bytes.indexOf("mdat")).toBeGreaterThan(bytes.indexOf("moov"));
   const probe = await run({ tool: "ffprobe", input: outputs.output! });
   expect(probe.tool).toEqual({ id: "ffprobe", version: base.byId.ffprobe!.version });
   expect(probe.argv).toEqual(["ffprobe", "-v", "error", "-protocol_whitelist", "file,pipe", "-show_format", "-show_streams", "-of", "json", outputs.output!]);
   expect(JSON.parse(probe.stdout).streams[0].codec_name).toBe("h264");
  }, async (_job, { directory, outputs, report }) => {
   expect(directory).toBeTruthy();
   expect(outputs.output).toBe(join(directory, "result.mp4"));
   expect(report).toBeUndefined();
   return { codeDigest: "sha256:example", reportJson: "{}", encoder: { tool: receipt!.tool, argv: receipt!.argv } };
  });
  try {
   expect(result.outcome.outputs[0]).toMatchObject({ name: "result.mp4", mediaType: "video/mp4" });
   expect(result.outcome.values).toEqual({ codeDigest: "sha256:example", reportJson: "{}", encoder: { tool: receipt!.tool, argv: receipt!.argv } });
  }
  finally { await result.dispose(); }
 });
 test("refuses unlisted tools and paths outside the job", async () => {
  await expect(execute(async (_job, { run }) => { await run({ tool: "sh", input: "x" } as unknown as StudioRenderFinishRequest); })).rejects.toThrow("not allowed");
  await expect(execute(async (_job, { directory, run }) => { await run({ tool: "ffmpeg", input: join(directory, "frame-%d.png"), output: join(directory, "../escape.mp4"), frames: 2, fps: 2 }); })).rejects.toThrow("not declared");
  await expect(execute(async (_job, { directory, outputs, run }) => { await symlink("/tmp/escape.mp4", outputs.output!); await run({ tool: "ffmpeg", input: join(directory, "frame-%d.png"), output: outputs.output!, frames: 2, fps: 2 }); })).rejects.toThrow("already exists");
  await expect(execute(async (_job, { directory, outputs, run }) => { await symlink("/tmp", join(directory, "escape")); await run({ tool: "ffmpeg", input: join(directory, "escape/frame-%d.png"), output: outputs.output!, frames: 2, fps: 2 }); })).rejects.toThrow();
  await expect(execute(async (_job, { directory, outputs, run }) => { await symlink("/tmp/outside.png", join(directory, "linked-0.png")); await run({ tool: "ffmpeg", input: join(directory, "linked-%d.png"), output: outputs.output!, frames: 1, fps: 2 }); })).rejects.toThrow();
 });
 test("refuses missing output", async () => {
  let called = false;
  await expect(execute(async () => {}, async () => { called = true; return {}; })).rejects.toThrow();
  expect(called).toBe(false);
 });
 test("refuses reserved and invalid success values", async () => {
  const finish: NonNullable<StudioRenderCommand["finish"]> = async (_job, { directory, outputs, run }) => {
   await run({ tool: "ffmpeg", input: join(directory, "frame-%d.png"), output: outputs.output!, frames: 24, fps: 24 });
  };
  await expect(execute(finish, async () => ({ runtime: "spoofed" }))).rejects.toThrow("reserved render value: runtime");
  await expect(execute(finish, async () => ({ bad: Number.NaN }))).rejects.toThrow("invalid render values");
  await expect(execute(finish, async () => ({ bad: "x".repeat(256 * 1024) }))).rejects.toThrow("size limit");
 });
});
