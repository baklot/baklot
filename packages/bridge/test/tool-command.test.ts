import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StudioToolCommand } from "../../core/src/studio/tool-command.ts";
import { loadStudioToolRegistry } from "../../pipeline/src/hosted/studio/tools.ts";
import { buildToolCommand, runToolCommand } from "../src/tool-command.ts";

const registry = loadStudioToolRegistry();
const sha = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
async function workspace() {
  const directory = await mkdtemp(join(tmpdir(), "studio-command-"));
  const bytes = Buffer.alloc(46);
  bytes.write("RIFF", 0); bytes.writeUInt32LE(38, 4); bytes.write("WAVEfmt ", 8); bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(16000, 24); bytes.writeUInt32LE(32000, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write("data", 36); bytes.writeUInt32LE(2, 40);
  const path = join(directory, "source.wav");
  await writeFile(path, bytes);
  const digest = sha(bytes);
  return { directory, path, digest, resolveInput: async (requested: string) => requested === "audio.wav" ? { path, digest } : null };
}

describe("declared tool command boundary", () => {
  test("executes a declared ffprobe command on an authorized digest", async () => {
    const job = await workspace();
    try {
      const result = await runToolCommand(registry, "ffprobe", "streams", { input: "audio.wav" }, job);
      expect(result.exitCode).toBe(0);
      expect(result.argv).toEqual(["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", await realpath(job.path)]);
      expect(JSON.parse(result.stdout.toString()).streams[0].codec_type).toBe("audio");
    } finally { await rm(job.directory, { recursive: true, force: true }); }
  });
  test("refuses caller options and paths before starting a process", async () => {
    const job = await workspace();
    let resolutions = 0;
    const guarded = { ...job, resolveInput: async (name: string) => { resolutions++; return job.resolveInput(name); } };
    try {
      for (const input of ["-show_programs", "-version", "../escape", "/etc/passwd", "bad\\name", "bad\u0000name"]) {
        await expect(runToolCommand(registry, "ffprobe", "streams", { input }, guarded)).rejects.toThrow();
      }
      expect(resolutions).toBe(0);
      await expect(buildToolCommand(registry, "ffprobe", "streams", { input: "unknown.wav" }, job)).rejects.toThrow("not authorized");
    } finally { await rm(job.directory, { recursive: true, force: true }); }
  });
  test("refuses changed bytes, symlinks and files outside the job", async () => {
    const job = await workspace(), other = await workspace();
    try {
      await expect(buildToolCommand(registry, "ffprobe", "streams", { input: "audio.wav" }, { ...job, resolveInput: async () => ({ path: other.path, digest: other.digest }) })).rejects.toThrow("outside the job directory");
      await writeFile(job.path, "changed");
      await expect(buildToolCommand(registry, "ffprobe", "streams", { input: "audio.wav" }, job)).rejects.toThrow("digest mismatch");
      const link = join(job.directory, "link.wav"); await symlink(job.path, link);
      await expect(buildToolCommand(registry, "ffprobe", "streams", { input: "audio.wav" }, { ...job, resolveInput: async () => ({ path: link, digest: job.digest }) })).rejects.toThrow("regular file");
    } finally { await rm(job.directory, { recursive: true, force: true }); await rm(other.directory, { recursive: true, force: true }); }
  });
  test("bounds an image sequence to the job's verified inputs", async () => {
    const job = await workspace();
    try {
      const sequence = await Promise.all([0, 1].map(async (index) => {
        const path = join(job.directory, `img_${index}.png`), bytes = Buffer.from(`image-${index}`);
        await writeFile(path, bytes);
        return { path, digest: sha(bytes) };
      }));
      const scope = { ...job, resolveInput: async (name: string) => name === "img_%d.png" ? { sequence } : null };
      const params = { input: "img_%d.png", output: "sheet.png", filter: "scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,tile=2x1" };
      const built = await buildToolCommand(registry, "ffmpeg", "contact-sheet", params, scope);
      expect(built.argv).toContain(join(await realpath(job.directory), "img_%d.png"));
      await writeFile(join(job.directory, "img_2.png"), "unbound");
      await expect(buildToolCommand(registry, "ffmpeg", "contact-sheet", params, scope)).rejects.toThrow("not the bound set");
    } finally { await rm(job.directory, { recursive: true, force: true }); }
  });
  test("rejects flags, extra parameters, paths, unsafe filters and out-of-range numbers before execution", async () => {
    const job = await workspace();
    const params = { fps: 24, frames: 30, input: "audio.wav", output: "render.mp4", filter: "scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2" };
    try {
      const built = await buildToolCommand(registry, "ffmpeg", "image-to-video", params, job);
      expect(built.argv[0]).toBe("ffmpeg");
      expect(built.outputs.output).toBe(join(await realpath(job.directory), "render.mp4"));
      for (const patch of [{ fps: 241 }, { frames: -1 }, { output: "../escape" }, { output: "-i" }, { filter: "movie=/etc/passwd" }, { extra: "-report" }]) {
        await expect(buildToolCommand(registry, "ffmpeg", "image-to-video", { ...params, ...patch }, job)).rejects.toThrow();
      }
      await expect(buildToolCommand(registry, "ffmpeg", "transcribe-audio", { format: "-h", input: "audio.wav", output: "sound.wav" }, job)).rejects.toThrow();
      await expect(buildToolCommand(registry, "ffmpeg", "missing", params, job)).rejects.toThrow("unknown tool command");
    } finally { await rm(job.directory, { recursive: true, force: true }); }
  });
  test("refuses a command naming another tool's executable", async () => {
    const job = await workspace();
    try {
      const original = registry.commandsById["ffprobe/streams"]!;
      const bad = { ...original, argv: ["ffmpeg", ...original.argv.slice(1)] };
      const forged = { ...registry, commandsById: { ...registry.commandsById, "ffprobe/streams": bad } };
      await expect(buildToolCommand(forged, "ffprobe", "streams", { input: "audio.wav" }, job)).rejects.toThrow("invalid tool command");
    } finally { await rm(job.directory, { recursive: true, force: true }); }
  });
  test("refuses expanded output patterns before an image muxer can follow a symlink", async () => {
    const job = await workspace(), other = await workspace();
    try {
      const before = await readFile(other.path);
      await symlink(other.path, join(job.directory, "sheet_1.png"));
      await expect(buildToolCommand(registry, "ffmpeg", "contact-sheet", {
        input: "audio.wav", output: "sheet_%d.png", filter: "scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,tile=1x1",
      }, job)).rejects.toThrow("invalid output name");
      expect(await readFile(other.path)).toEqual(before);
    } finally { await rm(job.directory, { recursive: true, force: true }); await rm(other.directory, { recursive: true, force: true }); }
  });
  test("binds whisper's actual JSON output and refuses a preexisting suffix symlink", async () => {
    const job = await workspace(), other = await workspace();
    try {
      const params = { input: "audio.wav", output: "native" };
      const built = await buildToolCommand(registry, "whisper", "transcribe", params, job);
      const directory = await realpath(job.directory);
      expect(built.argv[built.argv.indexOf("-of") + 1]).toBe(join(directory, "native"));
      expect(built.outputs.output).toBe(join(directory, "native.json"));
      const extra = structuredClone(registry.commandsById["whisper/transcribe"]!);
      extra.argv.push("-osrt");
      const forged = { ...registry, commandsById: { ...registry.commandsById, "whisper/transcribe": extra } };
      await expect(buildToolCommand(forged, "whisper", "transcribe", params, job)).rejects.toThrow("unsupported whisper output mode");
      const before = await readFile(other.path);
      await symlink(other.path, join(job.directory, "native.json"));
      await expect(runToolCommand(registry, "whisper", "transcribe", params, job)).rejects.toThrow("output already exists");
      expect(await readFile(other.path)).toEqual(before);
    } finally { await rm(job.directory, { recursive: true, force: true }); await rm(other.directory, { recursive: true, force: true }); }
  });
  test("rejects interpreter programs and filter expressions disguised as patterned text", async () => {
    const job = await workspace();
    try {
      const parameter = { kind: "text" as const, pattern: ".+", min: null, max: null };
      const python: StudioToolCommand = { tool: "opencv", id: "run-code", argv: ["python3", "-c", { param: "code" }], params: { code: parameter }, does: "Run code", timeoutMs: 1000 };
      const textFilter: StudioToolCommand = { tool: "ffmpeg", id: "text-filter", argv: ["ffmpeg", "-vf", { param: "filter" }], params: { filter: parameter }, does: "Filter", timeoutMs: 1000 };
      for (const [command, params] of [
        [python, { code: "__import__('os').system('id')" }],
        [textFilter, { filter: "movie=hidden.mp4" }],
      ] as const) {
        const key = `${command.tool}/${command.id}`;
        const forged = { ...registry, commandsById: { ...registry.commandsById, [key]: command } };
        await expect(buildToolCommand(forged, command.tool, command.id, params, job)).rejects.toThrow("no safe argument grammar");
      }
    } finally { await rm(job.directory, { recursive: true, force: true }); }
  });
  test("rejects an unsafe filter even when its declared pattern would accept it", async () => {
    const job = await workspace();
    try {
      const command = structuredClone(registry.commandsById["ffmpeg/image-to-video"]!);
      command.params.filter!.pattern = ".+";
      const forged = { ...registry, commandsById: { ...registry.commandsById, "ffmpeg/image-to-video": command } };
      await expect(buildToolCommand(forged, "ffmpeg", "image-to-video", {
        fps: 24, frames: 30, input: "audio.wav", output: "render.mp4", filter: "movie=hidden.mp4",
      }, job)).rejects.toThrow("unsafe filter");
    } finally { await rm(job.directory, { recursive: true, force: true }); }
  });
});
