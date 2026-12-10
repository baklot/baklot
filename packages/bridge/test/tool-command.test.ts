import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { StudioToolCommand } from "../../core/src/studio/tool-command.ts";
import { STUDIO_AUDIO_ENVELOPE_GRAPH, studioAudioJoinGraph, studioAudioSegmentGraph, studioLoopPalindromeGraph, studioLoopSeamGraph, studioPictureJoinGraph, studioPictureSegmentGraph, studioSourceConformGraph, studioStillHoldGraph } from "../../pipeline/src/hosted/studio/l-prod-graphs.ts";
import { loadStudioToolRegistry, validateStudioCommandSafety } from "../../pipeline/src/hosted/studio/tools.ts";
import { reviewAudioConcatGraph } from "../src/review-profile.ts";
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
  return { directory, path, digest, resolveInput: async (requested: string) => requested === "audio.wav" ? { path, digest, mediaType: "audio/wav" } : null };
}
async function imageWorkspace() {
  const directory = await mkdtemp(join(tmpdir(), "studio-image-command-"));
  const path = join(directory, "image.png"), bytes = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes); bytes.write("IHDR", 12);
  await writeFile(path, bytes);
  const digest = sha(bytes);
  return { directory, path, digest, resolveInput: async (requested: string) => requested === "image.png" ? { path, digest, mediaType: "image/png" } : null };
}

function fixtureTool(executable: string, args: string[]): Buffer {
  const result = Bun.spawnSync([executable, ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`${executable}: ${result.stderr.toString()}`);
  return Buffer.from(result.stdout);
}

async function boundFile(directory: string, name: string, bytes: Buffer, mediaType: string) {
  const path = join(directory, name);
  await writeFile(path, bytes);
  return { path, digest: sha(bytes), mediaType };
}

describe("declared tool command boundary", () => {
  test("executes a declared ffprobe command on an authorized digest", async () => {
    const job = await workspace();
    try {
      const result = await runToolCommand(registry, "ffprobe", "streams", { input: "audio.wav" }, job);
      expect(result.exitCode).toBe(0);
      expect(result.argv).toEqual(["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", "-protocol_whitelist", "file,pipe", "-format_whitelist", "wav", "-f", "wav", await realpath(job.path)]);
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
  test("a job directory reached through a symlink (macOS /tmp and /var/folders are links) accepts its own inputs, and still refuses a file outside it", async () => {
    const job = await workspace(), other = await workspace();
    const parent = join(tmpdir(), `studio-command-alias-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await symlink(await realpath(tmpdir()), parent);
    const alias = join(parent, basename(job.directory));
    try {
      const through = { ...job, directory: alias, path: join(alias, "source.wav"), resolveInput: async () => ({ path: join(alias, "source.wav"), digest: job.digest, mediaType: "audio/wav" }) };
      const built = await buildToolCommand(registry, "ffprobe", "streams", { input: "audio.wav" }, through);
      expect(built.argv.at(-1)).toBe(await realpath(job.path));
      await expect(buildToolCommand(registry, "ffprobe", "streams", { input: "audio.wav" }, { ...through, resolveInput: async () => ({ path: other.path, digest: other.digest }) })).rejects.toThrow("outside the job directory");
      const linked = join(tmpdir(), `studio-command-linked-${Date.now()}`);
      await symlink(job.directory, linked);
      try { await expect(buildToolCommand(registry, "ffprobe", "streams", { input: "audio.wav" }, { ...through, directory: linked })).rejects.toThrow("job directory must be private"); } finally { await rm(linked, { force: true }); }
    } finally { await rm(parent, { force: true }); await rm(job.directory, { recursive: true, force: true }); await rm(other.directory, { recursive: true, force: true }); }
  });
  test("bounds an image sequence to the job's verified inputs", async () => {
    const job = await workspace();
    try {
      const sequence = await Promise.all([0, 1].map(async (index) => {
        const path = join(job.directory, `img_${index}.png`), bytes = Buffer.alloc(25);
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes); bytes.write("IHDR", 12); bytes[24] = index;
        await writeFile(path, bytes);
        return { path, digest: sha(bytes), mediaType: "image/png" };
      }));
      const scope = { ...job, resolveInput: async (name: string) => name === "img_%d.png" ? { sequence } : null };
      const params = { input: "img_%d.png", output: "sheet.png", filter: "scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,tile=2x1" };
      const built = await buildToolCommand(registry, "ffmpeg", "contact-sheet", params, scope);
      expect(built.argv).toEqual(["ffmpeg", "-nostdin", "-v", "error", "-f", "image2", "-pattern_type", "sequence", "-framerate", "1", "-protocol_whitelist", "file,pipe", "-format_whitelist", "image2", "-codec_whitelist", "png", "-c:v", "png", "-i", join(await realpath(job.directory), "img_%d.png"), "-filter_complex", params.filter, "-frames:v", "1", "-y", join(await realpath(job.directory), "sheet.png")]);
      await writeFile(join(job.directory, "img_2.png"), "unbound");
      await expect(buildToolCommand(registry, "ffmpeg", "contact-sheet", params, scope)).rejects.toThrow("not the bound set");
      for (const item of [
        { extension: "jpg", mediaType: "image/jpeg", bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), codec: "mjpeg" },
        { extension: "webp", mediaType: "image/webp", bytes: Buffer.from("RIFF\0\0\0\0WEBP", "ascii"), codec: "webp" },
      ]) {
        const frames = await Promise.all([0, 1].map(async index => {
          const path = join(job.directory, `img_${index}.${item.extension}`);
          await writeFile(path, item.bytes);
          return { path, digest: sha(item.bytes), mediaType: item.mediaType };
        }));
        const name = `img_%d.${item.extension}`;
        const result = await buildToolCommand(registry, "ffmpeg", "contact-sheet", { ...params, input: name }, { ...job, resolveInput: async () => ({ sequence: frames }) });
        expect(result.argv).toEqual(["ffmpeg", "-nostdin", "-v", "error", "-f", "image2", "-pattern_type", "sequence", "-framerate", "1", "-protocol_whitelist", "file,pipe", "-format_whitelist", "image2", "-codec_whitelist", item.codec, "-c:v", item.codec, "-i", join(await realpath(job.directory), name), "-filter_complex", params.filter, "-frames:v", "1", "-y", join(await realpath(job.directory), "sheet.png")]);
      }
    } finally { await rm(job.directory, { recursive: true, force: true }); }
  });
  test("rejects flags, extra parameters, paths, unsafe filters and out-of-range numbers before execution", async () => {
    const job = await imageWorkspace();
    const params = { fps: 24, frames: 30, input: "image.png", output: "render.mp4", filter: "scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2" };
    try {
      const built = await buildToolCommand(registry, "ffmpeg", "image-to-video", params, job);
      expect(built.argv).toEqual(["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-loop", "1", "-framerate", "24", "-format_whitelist", "image2", "-codec_whitelist", "png", "-f", "image2", "-pattern_type", "none", "-c:v", "png", "-i", await realpath(job.path), "-vf", params.filter, "-frames:v", "30", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", join(await realpath(job.directory), "render.mp4")]);
      expect(built.outputs.output).toBe(join(await realpath(job.directory), "render.mp4"));
      for (const patch of [{ fps: 241 }, { frames: -1 }, { output: "../escape" }, { output: "-i" }, { filter: "movie=/etc/passwd" }, { extra: "-report" }]) {
        await expect(buildToolCommand(registry, "ffmpeg", "image-to-video", { ...params, ...patch }, job)).rejects.toThrow();
      }
      await expect(buildToolCommand(registry, "ffmpeg", "transcribe-audio", { format: "-h", input: "audio.wav", output: "sound.wav" }, job)).rejects.toThrow();
      await expect(buildToolCommand(registry, "ffmpeg", "missing", params, job)).rejects.toThrow("unknown tool command");
    } finally { await rm(job.directory, { recursive: true, force: true }); }
  });
  test("master gain and trim filters accept only bounded sample counts and gain", async () => {
    const job = await workspace();
    const sound = { input: "audio.wav", output: "master.m4a", "sample-rate": 48000, channels: 2, "gain-filter": "atrim=end_sample=134400,volume=-2.5dB" };
    try {
      await expect(buildToolCommand(registry, "ffmpeg", "master-sound-aac", sound, job)).resolves.toBeDefined();
      await expect(buildToolCommand(registry, "ffmpeg", "master-sound-aac", { ...sound, "gain-filter": "volume=0dB" }, job)).resolves.toBeDefined();
      for (const filter of ["atrim=end_sample=9007199254740992,volume=0dB", "atrim=end_sample=10,volume=101dB", "atrim=end_sample=10,volume=0dB;anull"]) {
        await expect(buildToolCommand(registry, "ffmpeg", "master-sound-aac", { ...sound, "gain-filter": filter }, job)).rejects.toThrow();
      }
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
    const job = await imageWorkspace(), other = await workspace();
    try {
      const before = await readFile(other.path);
      await symlink(other.path, join(job.directory, "sheet_1.png"));
      await expect(buildToolCommand(registry, "ffmpeg", "contact-sheet", {
        input: "image.png", output: "sheet_%d.png", filter: "scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,tile=1x1",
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
    const job = await imageWorkspace();
    try {
      const command = structuredClone(registry.commandsById["ffmpeg/image-to-video"]!);
      command.params.filter!.pattern = ".+";
      const forged = { ...registry, commandsById: { ...registry.commandsById, "ffmpeg/image-to-video": command } };
      await expect(buildToolCommand(forged, "ffmpeg", "image-to-video", {
        fps: 24, frames: 30, input: "image.png", output: "render.mp4", filter: "movie=hidden.mp4",
      }, job)).rejects.toThrow("unsafe filter");
    } finally { await rm(job.directory, { recursive: true, force: true }); }
  });
  test("rasterizes only a digest-bound, sanitized SVG through the pinned librsvg coder", async () => {
    const directory = await mkdtemp(join(tmpdir(), "studio-mark-command-"));
    try {
      const path = join(directory, "mark.svg");
      const mark = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="60"><path fill="#fff" d="M5 5 H95 V55 H5 Z"/></svg>');
      await writeFile(path, mark);
      const binding = (bytes: Buffer) => ({ directory, resolveInput: async (name: string) => name === "mark.svg" ? { path, digest: sha(bytes) } : null });
      const params = { input: "mark.svg", output: "mark.png" };
      const built = await buildToolCommand(registry, "imagemagick", "shared-mark-raster", params, binding(mark));
      expect(built.argv).toEqual(["magick", `rsvg:${await realpath(path)}`, join(await realpath(directory), "mark.png")]);
      expect(built.outputs.output).toBe(join(await realpath(directory), "mark.png"));
      const escaped = Buffer.from('<svg><title>A &amp; B &#169;</title><path d="M0 0h1v1z"/></svg>');
      await writeFile(path, escaped);
      await expect(buildToolCommand(registry, "imagemagick", "shared-mark-raster", params, binding(escaped))).resolves.toBeDefined();
      for (const text of [
        '<svg><image href="file:///etc/passwd"/></svg>',
        '<!DOCTYPE svg [<!ENTITY external SYSTEM "file:///etc/passwd">]><svg>&external;</svg>',
        '<svg><script>alert(1)</script></svg>',
        '<svg xmlns:s="http://www.w3.org/2000/svg"><s:style>@import "file:///etc/passwd";</s:style></svg>',
        '<svg><rect fill="&#117;rl(file:///etc/passwd)"/></svg>',
        '<svg><rect fill="&#x75;rl(http://example.test/mark)"/></svg>',
        '<svg><path fill="u&#47;**/rl(file:///etc/passwd)"/></svg>',
        '<svg><path fill="&#92;75rl(file:///etc/passwd)"/></svg>',
        "not an svg",
      ]) {
        const bytes = Buffer.from(text);
        await writeFile(path, bytes);
        await expect(buildToolCommand(registry, "imagemagick", "shared-mark-raster", params, binding(bytes))).rejects.toThrow("unsafe SVG mark");
      }
      const badEncoding = Buffer.from([0xff, 0xfe]);
      await writeFile(path, badEncoding);
      await expect(buildToolCommand(registry, "imagemagick", "shared-mark-raster", params, binding(badEncoding))).rejects.toThrow("invalid SVG encoding");
      const unsafeStyle = Buffer.from('<svg><path style="filter:blur(1px)"/></svg>');
      await writeFile(path, unsafeStyle);
      await expect(buildToolCommand(registry, "imagemagick", "shared-mark-raster", params, binding(unsafeStyle))).rejects.toThrow("unsafe SVG style");
      const atLimit = Buffer.concat([mark, Buffer.alloc(4 * 1024 * 1024 - mark.length, 0x20)]);
      await writeFile(path, atLimit);
      await expect(buildToolCommand(registry, "imagemagick", "shared-mark-raster", params, binding(atLimit))).resolves.toBeDefined();
      const oversized = Buffer.alloc(4 * 1024 * 1024 + 1, 0x20);
      await writeFile(path, oversized);
      await expect(buildToolCommand(registry, "imagemagick", "shared-mark-raster", params, binding(oversized))).rejects.toThrow("mark is too large");
      await writeFile(path, mark);
      await expect(buildToolCommand(registry, "imagemagick", "shared-mark-raster", params, binding(Buffer.from("forged")))).rejects.toThrow("input digest mismatch");
      for (const patch of [{ input: "mark.mvg" }, { input: "msl:mark.svg" }, { output: "mark.svg" }, { output: "delegates.xml" }]) {
        await expect(buildToolCommand(registry, "imagemagick", "shared-mark-raster", { ...params, ...patch }, binding(mark))).rejects.toThrow("does not match its pattern");
      }
      const command = structuredClone(registry.commandsById["imagemagick/shared-mark-raster"]!);
      command.argv.splice(1, 0, "-script");
      const forged = { ...registry, commandsById: { ...registry.commandsById, "imagemagick/shared-mark-raster": command } };
      await expect(buildToolCommand(forged, "imagemagick", "shared-mark-raster", params, binding(mark))).rejects.toThrow("fixed SVG and PNG grammar");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  test("pins shared still and video demuxers to the authorized media type and fixed argv", async () => {
    const directory = await mkdtemp(join(tmpdir(), "studio-shared-media-"));
    try {
      const path = join(directory, "bound.asset");
      const png = Buffer.alloc(24);
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png); png.write("IHDR", 12);
      const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
      const webp = Buffer.from("RIFF\0\0\0\0WEBP", "ascii");
      const video = Buffer.from([0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0, 0, 0, 0, 8, 109, 111, 111, 118]);
      const file = await realpath(directory);
      const imageProfiles = [
        { mediaType: "image/png", bytes: png, format: "png_pipe", codec: "png" },
        { mediaType: "image/jpeg", bytes: jpeg, format: "jpeg_pipe", codec: "mjpeg" },
        { mediaType: "image/webp", bytes: webp, format: "webp_pipe", codec: "webp" },
      ];
      for (const image of imageProfiles) {
        await writeFile(path, image.bytes);
        const workspace = { directory, resolveInput: async () => ({ path, digest: sha(image.bytes), mediaType: image.mediaType }) };
        const options = ["-format_whitelist", image.format, "-codec_whitelist", image.codec, "-f", image.format];
        const dimensions = await buildToolCommand(registry, "ffprobe", "shared-picture-dimensions", { input: "bound.asset" }, workspace);
        expect(dimensions.argv).toEqual(["ffprobe", "-v", "error", "-protocol_whitelist", "file,pipe", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=s=x:p=0", ...options, join(file, "bound.asset")]);
        const reference = await buildToolCommand(registry, "ffmpeg", "shared-product-reference", { input: "bound.asset" }, workspace);
        expect(reference.argv).toEqual(["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", ...options, "-i", join(file, "bound.asset"), "-vf", "scale=160:90", "-f", "rawvideo", "-pix_fmt", "gray", "-"]);
        const scaled = await buildToolCommand(registry, "ffmpeg", "shared-mark-scale", { input: "bound.asset", scale: "scale=320:180:flags=lanczos" }, workspace);
        expect(scaled.argv).toEqual(["ffmpeg", "-nostdin", "-y", "-protocol_whitelist", "file,pipe", ...options, "-i", join(file, "bound.asset"), "-vf", "scale=320:180:flags=lanczos", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"]);
      }
      await writeFile(path, video);
      const workspace = { directory, resolveInput: async () => ({ path, digest: sha(video), mediaType: "video/mp4" }) };
      const options = ["-format_whitelist", "mov", "-f", "mov", "-enable_drefs", "0", "-use_absolute_path", "0"];
      const input = join(file, "bound.asset");
      expect((await buildToolCommand(registry, "ffprobe", "shared-picture-dimensions", { input: "bound.asset" }, workspace)).argv).toEqual(
        ["ffprobe", "-v", "error", "-protocol_whitelist", "file,pipe", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=s=x:p=0", ...options, input]);
      expect((await buildToolCommand(registry, "ffprobe", "shared-product-duration", { input: "bound.asset" }, workspace)).argv).toEqual(
        ["ffprobe", "-v", "error", "-protocol_whitelist", "file,pipe", "-show_entries", "format=duration", "-show_entries", "stream=duration,nb_frames,codec_type", "-of", "json", ...options, input]);
      expect((await buildToolCommand(registry, "ffmpeg", "shared-picture-frame", { input: "bound.asset", frame: "select=eq(n\\,12)" }, workspace)).argv).toEqual(
        ["ffmpeg", "-nostdin", "-y", "-protocol_whitelist", "file,pipe", ...options, "-i", input, "-vf", "select=eq(n\\,12)", "-vframes", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"]);
      expect((await buildToolCommand(registry, "ffmpeg", "shared-product-samples", { input: "bound.asset", sampling: "fps=1.5000,scale=160:90" }, workspace)).argv).toEqual(
        ["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", ...options, "-i", input, "-vf", "fps=1.5000,scale=160:90", "-f", "rawvideo", "-pix_fmt", "gray", "-"]);
      await expect(buildToolCommand(registry, "ffmpeg", "shared-product-reference", { input: "bound.asset" }, workspace)).rejects.toThrow("unsupported media type");
      await expect(buildToolCommand(registry, "ffprobe", "shared-picture-dimensions", { input: "bound.asset" }, { directory, resolveInput: async () => ({ path, digest: sha(video) }) })).rejects.toThrow("unsupported media type");
      await expect(buildToolCommand(registry, "ffmpeg", "shared-product-reference", { input: "bound.asset" }, { directory, resolveInput: async () => ({ path, digest: sha(video), mediaType: "image/png" }) })).rejects.toThrow("media content does not match its type");
      const altered = structuredClone(registry.commandsById["ffmpeg/shared-product-samples"]!);
      altered.argv.splice(1, 0, "-report");
      const forged = { ...registry, commandsById: { ...registry.commandsById, "ffmpeg/shared-product-samples": altered } };
      await expect(buildToolCommand(forged, "ffmpeg", "shared-product-samples", { input: "bound.asset", sampling: "scale=160:90" }, workspace)).rejects.toThrow("fixed input grammar");
      for (const [bytes, mediaType] of [[jpeg, "image/png"], [png, "image/jpeg"], [png, "image/webp"], [webp, "image/jpeg"]] as const) {
        await writeFile(path, bytes);
        const mislabeled = { directory, resolveInput: async () => ({ path, digest: sha(bytes), mediaType }) };
        await expect(buildToolCommand(registry, "ffmpeg", "shared-product-reference", { input: "bound.asset" }, mislabeled)).rejects.toThrow("media content does not match its type");
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  test("review commands pin every argv and reject unsafe dynamic values", async () => {
    const directory = await mkdtemp(join(tmpdir(), "studio-review-command-"));
    try {
      const bytes = Buffer.from([0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0, 0, 0, 0, 8, 109, 111, 111, 118]);
      const path = join(directory, "input.mp4");
      await writeFile(path, bytes);
      const workspace = { directory, resolveInput: async () => ({ path, digest: sha(bytes), mediaType: "video/mp4" }) };
      const values: Record<string, string | number> = {
        input: "input.mp4", output: "out.mp4", limit: 10000, keyframes: 15, frames: 10,
        start: "0.000000", duration: "0.333333",
        "picture-filter": "fps=30,scale=w='min(1280,iw)':h=-2:flags=bicubic,format=yuv420p",
        "sound-filter": "aresample=async=1:first_pts=0,atrim=end_sample=16000,atrim=start_sample=1024,asetpts=PTS-STARTPTS,apad=whole_len=14976",
        "bitstream-filter": "noise=drop='gte(n\\,1)',setts=pts=0:dts=0:duration=400",
        filter: "scale=320:180:flags=bicubic",
      };
      const commands = registry.commands.filter((command) => command.id.startsWith("review-"));
      expect(commands).toHaveLength(15);
      for (const command of commands) {
        const altered = structuredClone(command);
        altered.argv.push("-report");
        expect(() => validateStudioCommandSafety(altered)).toThrow();
        if (command.id === "review-audio-concat" || command.id === "review-audio-window") continue;
        const params = Object.fromEntries(Object.keys(command.params).map((key) => [key, values[key]!]));
        if (command.id.endsWith("-short")) params["sound-filter"] = "aresample=async=1:first_pts=0,atrim=end_sample=400,volume=0,asetpts=PTS-STARTPTS,apad=whole_len=400";
        if (command.id === "review-strip") params.filter = "select='eq(n\\,0)+eq(n\\,1)',scale=256:144:flags=bicubic,tile=2x1";
        await expect(buildToolCommand(registry, command.tool, command.id, params, workspace)).resolves.toBeDefined();
        for (const name of Object.keys(params).filter((key) => key.endsWith("-filter") || key === "filter")) {
          await expect(buildToolCommand(registry, command.tool, command.id, { ...params, [name]: "movie=/etc/passwd" }, workspace)).rejects.toThrow("unsafe filter");
        }
      }
      const picture = registry.commandsById["ffmpeg/review-picture"]!;
      const widened = structuredClone(picture);
      widened.params.limit!.max = 999999999999;
      expect(() => validateStudioCommandSafety(widened)).toThrow("fixed bounds");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  test("review audio concat binds each source and refuses a mismatched or unsafe graph", async () => {
    const fixture = await workspace();
    try {
      const bytes = await readFile(fixture.path);
      const parts = await Promise.all(["part-0.audio", "part-1.audio"].map((name) => boundFile(fixture.directory, name, bytes, "audio/wav")));
      const bound = { directory: fixture.directory, resolveInput: async () => ({ sequence: parts }) };
      const graph = reviewAudioConcatGraph(2);
      const params = { input: "part-%d.audio", graph, limit: 10000, output: "out.wav" };
      const built = await buildToolCommand(registry, "ffmpeg", "review-audio-concat", params, bound);
      const dir = await realpath(fixture.directory);
      const fileOptions = ["-protocol_whitelist", "file,pipe", "-format_whitelist", "wav", "-f", "wav", "-i"];
      expect(built.argv).toEqual([
        "ffmpeg", "-nostdin", "-y", "-v", "error", "-xerror", "-filter_complex_threads", "1",
        ...fileOptions, join(dir, "part-0.audio"), ...fileOptions, join(dir, "part-1.audio"),
        "-filter_complex", graph, "-map", "[out]", "-vn", "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2",
        "-f", "wav", "-flush_packets", "1", "-fs", "10000", join(dir, "out.wav"),
      ]);
      await expect(buildToolCommand(registry, "ffmpeg", "review-audio-concat", { ...params, graph: reviewAudioConcatGraph(3) }, bound)).rejects.toThrow("sound part graph does not match its inputs");
      await expect(buildToolCommand(registry, "ffmpeg", "review-audio-concat", { ...params, graph: `${graph};movie=/etc/passwd` }, bound)).rejects.toThrow("unsafe filter");
      await expect(buildToolCommand(registry, "ffmpeg", "review-audio-concat", { ...params, input: "../part-%d.audio" }, bound)).rejects.toThrow();
    } finally { await rm(fixture.directory, { recursive: true, force: true }); }
  });
  test("review audio windows bind sound inputs and enforce the requested bounds", async () => {
    const fixture = await workspace();
    try {
      const bytes = Buffer.from([0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0, 0, 0, 0, 8, 109, 111, 111, 118]);
      const source = await boundFile(fixture.directory, "copy.mp4", bytes, "audio/mp4");
      const bound = { directory: fixture.directory, resolveInput: async () => source };
      const params = { input: "copy.mp4", output: "window.m4a", start: "0.000000", duration: "0.333333", limit: 10000 };
      const built = await buildToolCommand(registry, "ffmpeg", "review-audio-window", params, bound);
      const directory = await realpath(fixture.directory);
      expect(built.argv).toEqual([
        "ffmpeg", "-nostdin", "-y", "-v", "error", "-xerror", "-ss", "0.000000", "-t", "0.333333",
        "-protocol_whitelist", "file", "-format_whitelist", "mov", "-f", "mov", "-enable_drefs", "0", "-use_absolute_path", "0", "-i", await realpath(source.path),
        "-map", "0:a:0", "-vn", "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2",
        "-movflags", "+faststart", "-f", "mp4", "-flush_packets", "1", "-fs", "10000", join(directory, "window.m4a"),
      ]);
      await expect(buildToolCommand(registry, "ffmpeg", "review-audio-window", { ...params, duration: "0.000000" }, bound)).rejects.toThrow("invalid review duration");
      await expect(buildToolCommand(registry, "ffmpeg", "review-audio-window", { ...params, output: "../window.m4a" }, bound)).rejects.toThrow("invalid output name");
    } finally { await rm(fixture.directory, { recursive: true, force: true }); }
  });
  test("binds audio probe and transcription format to the verified media type", async () => {
    const directory = await mkdtemp(join(tmpdir(), "studio-audio-profile-"));
    try {
      const path = join(directory, "audio.bin");
      const mov = Buffer.from([0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0, 0, 0, 0, 8, 109, 111, 111, 118]);
      const wav = Buffer.from("RIFF\0\0\0\0WAVE", "ascii"), mp3 = Buffer.from("ID3\0", "ascii"), flac = Buffer.from("fLaC", "ascii");
      for (const [mediaType, bytes, format] of [
        ["audio/wav", wav, "wav"], ["audio/x-wav", wav, "wav"], ["audio/mpeg", mp3, "mp3"],
        ["audio/flac", flac, "flac"], ["audio/x-flac", flac, "flac"], ["audio/mp4", mov, "mov"],
      ] as const) {
        await writeFile(path, bytes);
        const workspace = { directory, resolveInput: async () => ({ path, digest: sha(bytes), mediaType }) };
        const input = await realpath(path);
        const movOptions = format === "mov" ? ["-enable_drefs", "0", "-use_absolute_path", "0"] : [];
        const probe = await buildToolCommand(registry, "ffprobe", "audio-duration", { input: "audio.bin" }, workspace);
        expect(probe.argv).toEqual(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,duration:format=duration", "-of", "json", "-protocol_whitelist", "file,pipe", "-format_whitelist", format, "-f", format, ...movOptions, input]);
        const decoded = await buildToolCommand(registry, "ffmpeg", "transcribe-audio", { input: "audio.bin", output: "out.wav", format }, workspace);
        expect(decoded.argv).toEqual(["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-f", format, "-format_whitelist", format, ...movOptions, "-i", input, "-map", "0:a:0", "-vn", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", "-fs", "536870912", "-f", "wav", "-y", join(await realpath(directory), "out.wav")]);
        await expect(buildToolCommand(registry, "ffmpeg", "transcribe-audio", { input: "audio.bin", output: "out.wav", format: format === "mp3" ? "wav" : "mp3" }, workspace)).rejects.toThrow("media format does not match its type");
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  test("renders two picture inputs and a planned gap through the command boundary", async () => {
    const directory = await mkdtemp(join(tmpdir(), "studio-reel-picture-"));
    try {
      const files: { path: string; digest: string; mediaType: string }[] = [];
      for (let index = 0; index < 2; index++) {
        const path = join(directory, `take-${index}.mp4`);
        fixtureTool("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i",
          `testsrc2=size=64x64:rate=10:duration=1`, "-c:v", "libx264", "-pix_fmt", "yuv420p", path]);
        files.push({ path, digest: sha(await readFile(path)), mediaType: "video/mp4" });
      }
      const graph = studioPictureSegmentGraph({ width: 64, height: 64, fps: 10, clips: [
        { start: 1, frames: 4, before: 0, after: 3 }, { start: 0, frames: 4, before: 0, after: 0 },
      ] });
      const params = { input: "take-%d.mp4", output: "segment.mp4", graph };
      const workspace = { directory, resolveInput: async (name: string) => name === params.input ? { sequence: files } : null };
      const root = await realpath(directory);
      const options = ["-protocol_whitelist", "file,pipe", "-format_whitelist", "mov", "-f", "mov", "-enable_drefs", "0", "-use_absolute_path", "0"];
      const expected = ["ffmpeg", "-nostdin", "-v", "error", "-xerror", ...options, "-i", join(root, "take-0.mp4"),
        ...options, "-i", join(root, "take-1.mp4"), "-filter_complex", graph, "-map", "[out]", "-an", "-c:v", "libx264",
        "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-y", join(root, "segment.mp4")];
      expect((await buildToolCommand(registry, "ffmpeg", "reel-picture-segment", params, workspace)).argv).toEqual(expected);
      const result = await runToolCommand(registry, "ffmpeg", "reel-picture-segment", params, workspace);
      expect(result.exitCode).toBe(0);
      expect(result.argv).toEqual(expected);
      const frames = fixtureTool("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries", "stream=nb_read_frames", "-of", "default=noprint_wrappers=1:nokey=1", result.outputs.output!]);
      expect(frames.toString().trim()).toBe("11");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  for (const format of [
    { mediaType: "audio/wav", muxer: "wav", codec: "pcm_s16le" },
    { mediaType: "audio/mpeg", muxer: "mp3", codec: "libmp3lame" },
    { mediaType: "audio/flac", muxer: "flac", codec: "flac" },
    { mediaType: "audio/mp4", muxer: "mp4", codec: "aac" },
  ] as const) {
    test(`renders ${format.mediaType} with sample-aligned timestamps`, async () => {
      const directory = await mkdtemp(join(tmpdir(), "studio-reel-format-"));
      try {
        const path = join(directory, "clip-0.audio");
        fixtureTool("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i",
          "sine=frequency=440:sample_rate=48000:duration=0.25", "-c:a", format.codec, "-f", format.muxer, path]);
        const params = {
          input: "clip-%d.audio", output: "segment.m4a",
          graph: studioAudioSegmentGraph({ samples: 49152, clips: [{ startSample: 0, endSample: 12000, delaySamples: 0 }] }),
        };
        const file = { path, digest: sha(await readFile(path)), mediaType: format.mediaType };
        const result = await runToolCommand(registry, "ffmpeg", "reel-audio-segment", params, {
          directory, resolveInput: async (name) => name === params.input ? { sequence: [file] } : null,
        });
        if (result.exitCode !== 0) throw new Error(result.stderr.toString("utf8"));
        const pcm = fixtureTool("ffmpeg", ["-nostdin", "-v", "error", "-i", result.outputs.output!, "-f", "s16le", "-ac", "2", "-ar", "48000", "pipe:1"]);
        expect(pcm.length / 4).toBe(49152);
      } finally { await rm(directory, { recursive: true, force: true }); }
    });
  }
  test("mixes WAV, MPEG, FLAC and MP4 audio with each file's own demuxer", async () => {
    const directory = await mkdtemp(join(tmpdir(), "studio-reel-audio-"));
    try {
      const formats = [
        { mediaType: "audio/wav", muxer: "wav", codec: "pcm_s16le" },
        { mediaType: "audio/mpeg", muxer: "mp3", codec: "libmp3lame" },
        { mediaType: "audio/flac", muxer: "flac", codec: "flac" },
        { mediaType: "audio/mp4", muxer: "mp4", codec: "aac" },
      ] as const;
      const files: { path: string; digest: string; mediaType: string }[] = [];
      for (const [index, format] of formats.entries()) {
        const path = join(directory, `clip-${index}.audio`);
        fixtureTool("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i",
          `sine=frequency=${440 + index * 110}:sample_rate=48000:duration=0.25`, "-c:a", format.codec, "-f", format.muxer, path]);
        files.push({ path, digest: sha(await readFile(path)), mediaType: format.mediaType });
      }
      const graph = studioAudioSegmentGraph({ samples: 49152, clips: formats.map((_, index) => ({
        startSample: 0, endSample: 12000, delaySamples: index * 12000,
      })) });
      const params = { input: "clip-%d.audio", output: "segment.m4a", graph };
      const workspace = { directory, resolveInput: async (name: string) => name === params.input ? { sequence: files } : null };
      const root = await realpath(directory);
      const prefix = (format: string) => ["-protocol_whitelist", "file,pipe", "-format_whitelist", format, "-f", format];
      const expected = ["ffmpeg", "-nostdin", "-v", "error", "-xerror",
        ...prefix("wav"), "-i", join(root, "clip-0.audio"), ...prefix("mp3"), "-i", join(root, "clip-1.audio"),
        ...prefix("flac"), "-i", join(root, "clip-2.audio"),
        ...prefix("mov"), "-enable_drefs", "0", "-use_absolute_path", "0", "-i", join(root, "clip-3.audio"),
        "-filter_complex", graph, "-map", "[out]", "-vn", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-y", join(root, "segment.m4a")];
      expect((await buildToolCommand(registry, "ffmpeg", "reel-audio-segment", params, workspace)).argv).toEqual(expected);
      const result = await runToolCommand(registry, "ffmpeg", "reel-audio-segment", params, workspace);
      if (result.exitCode !== 0) throw new Error(result.stderr.toString("utf8"));
      expect(result.exitCode).toBe(0);
      expect(result.argv).toEqual(expected);
      const pcm = fixtureTool("ffmpeg", ["-nostdin", "-v", "error", "-i", result.outputs.output!, "-f", "s16le", "-ac", "2", "-ar", "48000", "pipe:1"]);
      expect(pcm.length / 4).toBe(49152);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  test("refuses bad repeated bindings, bytes, types, filters and arguments before execution", async () => {
    const directory = await mkdtemp(join(tmpdir(), "studio-reel-refusal-"));
    try {
      const wav = Buffer.from("RIFF\0\0\0\0WAVE", "ascii"), mp3 = Buffer.from("ID3\0", "ascii");
      const first = await boundFile(directory, "clip-0.audio", wav, "audio/wav");
      const second = await boundFile(directory, "clip-1.audio", mp3, "audio/mpeg");
      const third = await boundFile(directory, "clip-2.audio", mp3, "audio/mpeg");
      const clips = [{ startSample: 0, endSample: 10, delaySamples: 0 }, { startSample: 0, endSample: 10, delaySamples: 10 }];
      const graph = studioAudioSegmentGraph({ samples: 20, clips });
      const params = { input: "clip-%d.audio", output: "segment.m4a", graph };
      const scope = (sequence: readonly { path: string; digest: string; mediaType?: string }[]) => ({
        directory, resolveInput: async () => ({ sequence }),
      });
      const refuses = async (job: ReturnType<typeof scope>, request: typeof params, reason: string) => {
        await expect(buildToolCommand(registry, "ffmpeg", "reel-audio-segment", request, job)).rejects.toThrow(reason);
        await expect(runToolCommand(registry, "ffmpeg", "reel-audio-segment", request, job)).rejects.toThrow(reason);
      };
      await refuses(scope([]), params, "invalid input sequence");
      await refuses(scope(Array(16).fill(first)), params, "invalid input sequence");
      await refuses(scope([first, third]), params, "not the bound set");
      await refuses(scope([second, first]), params, "not the bound set");
      await refuses(scope([first, { ...second, mediaType: "audio/wav" }]), params, "media content does not match its type");
      await refuses(scope([{ ...first, mediaType: "audio/mpeg" }, second]), params, "media content does not match its type");
      await refuses(scope([first, { ...second, mediaType: "audio/ogg" }]), params, "unsupported media type");
      await refuses(scope([first, { path: second.path, digest: second.digest }]), params, "unsupported media type");
      await refuses(scope([first, { ...second, digest: `sha256:${"0".repeat(64)}` }]), params, "input digest mismatch");
      await refuses(scope([first, second]), { ...params, graph: studioAudioSegmentGraph({ samples: 20, clips: clips.slice(0, 1) }) }, "unsafe filter parameter: graph");
      await refuses(scope([first]), params, "unsafe filter parameter: graph");
      await refuses(scope([first, second]), { ...params, graph: `${graph},movie=file` }, "unsafe filter parameter: graph");
      await refuses(scope([first, second]), { ...params, graph: graph.replace("[1:a:0]", "[2:a:0]") }, "unsafe filter parameter: graph");
      await refuses(scope([first, second]), { ...params, input: "-i" }, "parameter does not match its pattern");
      await refuses(scope([first, second]), { ...params, output: "../segment.m4a" }, "parameter does not match its pattern");
      await expect(runToolCommand(registry, "ffmpeg", "reel-audio-segment", { ...params, extra: "-report" }, scope([first, second])))
        .rejects.toThrow("undeclared command parameter");
      await expect(runToolCommand(registry, "ffmpeg", "reel-audio-segment", params, { directory, resolveInput: async () => first }))
        .rejects.toThrow("invalid input sequence");
      const link = join(directory, "link.audio");
      await symlink(first.path, link);
      await refuses(scope([{ ...first, path: link }, second]), params, "not a regular file");
      const nested = join(directory, "nested"); await mkdir(nested);
      const nestedFirst = await boundFile(nested, "clip-0.audio", wav, "audio/wav");
      await refuses(scope([nestedFirst, second]), params, "not the bound set");
      const forgedCommand = structuredClone(registry.commandsById["ffmpeg/reel-audio-segment"]!);
      forgedCommand.argv.splice(1, 0, "-protocol_whitelist", "file,pipe");
      const forgedRegistry = { ...registry, commandsById: { ...registry.commandsById, "ffmpeg/reel-audio-segment": forgedCommand } };
      await expect(runToolCommand(forgedRegistry, "ffmpeg", "reel-audio-segment", params, scope([first, second])))
        .rejects.toThrow("fixed input grammar");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  test("accepts guarded joins, loop commands and envelopes with the right input count", async () => {
    const directory = await mkdtemp(join(tmpdir(), "studio-production-profiles-"));
    try {
      const mov = Buffer.from([0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0, 0, 0, 0, 8, 109, 111, 111, 118]);
      const picture = await Promise.all([0, 1].map(index => boundFile(directory, `segment-${index}.mp4`, mov, "video/mp4")));
      const audio = await Promise.all([0, 1].map(index => boundFile(directory, `segment-${index}.m4a`, mov, "audio/mp4")));
      const single = await boundFile(directory, "take.mp4", mov, "video/mp4");
      const wave = await boundFile(directory, "voice.audio", Buffer.from("RIFF\0\0\0\0WAVE", "ascii"), "audio/wav");
      const sequence = (files: typeof picture) => ({ directory, resolveInput: async () => ({ sequence: files }) });
      const pictureJoin = { input: "segment-%d.mp4", output: "reel.mp4", graph: studioPictureJoinGraph([10, 20]) };
      const audioJoin = { input: "segment-%d.m4a", output: "reel.m4a", graph: studioAudioJoinGraph([480, 960]) };
      const joinedPicture = await buildToolCommand(registry, "ffmpeg", "reel-picture-join", pictureJoin, sequence(picture));
      const joinedAudio = await buildToolCommand(registry, "ffmpeg", "reel-audio-join", audioJoin, sequence(audio));
      for (const [built, files, graph] of [[joinedPicture, picture, pictureJoin.graph], [joinedAudio, audio, audioJoin.graph]] as const) {
        expect(built.argv.filter(arg => arg === "-i")).toHaveLength(2);
        for (const file of files) expect(built.argv).toContain(await realpath(file.path));
        expect(built.argv).toContain(graph);
      }
      await expect(runToolCommand(registry, "ffmpeg", "reel-picture-join", pictureJoin, sequence(picture.slice(0, 1))))
        .rejects.toThrow("invalid input sequence");
      await expect(runToolCommand(registry, "ffmpeg", "reel-audio-join", audioJoin, sequence([{ ...audio[0]!, mediaType: "audio/wav" }, audio[1]!])))
        .rejects.toThrow("unsupported media type");
      const videoWorkspace = { directory, resolveInput: async () => single };
      const palindrome = { input: "take.mp4", output: "loop.mp4", graph: studioLoopPalindromeGraph({ frames: 24, fps: 24 }) };
      const seam = { input: "take.mp4", graph: studioLoopSeamGraph({ quarterWidth: 16, quarterHeight: 16 }) };
      for (const [id, params] of [["loop-palindrome", palindrome], ["loop-seam", seam]] as const) {
        const built = await buildToolCommand(registry, "ffmpeg", id, params, videoWorkspace);
        expect(built.argv).toContain(await realpath(single.path));
        expect(built.argv).toContain(params.graph);
        await expect(runToolCommand(registry, "ffmpeg", id, { ...params, graph: `${params.graph};movie=file` }, videoWorkspace))
          .rejects.toThrow("unsafe filter parameter: graph");
      }
      const envelope = { input: "voice.audio", graph: STUDIO_AUDIO_ENVELOPE_GRAPH };
      const audioWorkspace = { directory, resolveInput: async () => wave };
      const built = await buildToolCommand(registry, "ffmpeg", "audio-envelope", envelope, audioWorkspace);
      expect(built.argv).toContain(await realpath(wave.path));
      expect(built.argv).toContain("-format_whitelist");
      expect(built.argv).toContain("wav");
      await expect(runToolCommand(registry, "ffmpeg", "audio-envelope", { ...envelope, graph: `${envelope.graph};movie=file` }, audioWorkspace))
        .rejects.toThrow("unsafe filter parameter: graph");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  test("builds the still hold and licensed footage cut from one bound input and refuses another command's graph", async () => {
    const directory = await mkdtemp(join(tmpdir(), "studio-hold-profiles-"));
    try {
      const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]), Buffer.from("IHDR", "ascii"), Buffer.alloc(8)]);
      const mov = Buffer.from([0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0, 0, 0, 0, 8, 109, 111, 111, 118]);
      const still = await boundFile(directory, "still.png", png, "image/png");
      const footage = await boundFile(directory, "source.mp4", mov, "video/mp4");
      const holdParams = { input: "still.png", output: "hold.mp4", graph: studioStillHoldGraph({ width: 640, height: 360, fps: 24, frames: 52 }) };
      const conformParams = { input: "source.mp4", output: "conformed.mp4", graph: studioSourceConformGraph({ width: 640, height: 360, fps: 24, start: 6, frames: 52 }) };
      const stillWorkspace = { directory, resolveInput: async () => still };
      const footageWorkspace = { directory, resolveInput: async () => footage };
      const held = await buildToolCommand(registry, "ffmpeg", "still-hold", holdParams, stillWorkspace);
      expect(held.argv).toContain(await realpath(still.path));
      expect(held.argv).toContain(holdParams.graph);
      expect(held.argv.slice(held.argv.indexOf("-loop"), held.argv.indexOf("-loop") + 2)).toEqual(["-loop", "1"]);
      expect(held.argv).toContain("none");
      const conformed = await buildToolCommand(registry, "ffmpeg", "source-conform", conformParams, footageWorkspace);
      expect(conformed.argv).toContain(await realpath(footage.path));
      expect(conformed.argv).toContain(conformParams.graph);
      expect(conformed.argv).not.toContain("-loop");
      await expect(buildToolCommand(registry, "ffmpeg", "still-hold", { ...holdParams, graph: conformParams.graph }, stillWorkspace)).rejects.toThrow("unsafe filter parameter: graph");
      await expect(buildToolCommand(registry, "ffmpeg", "source-conform", { ...conformParams, graph: holdParams.graph }, footageWorkspace)).rejects.toThrow("unsafe filter parameter: graph");
      await expect(buildToolCommand(registry, "ffmpeg", "still-hold", { ...holdParams, graph: `${holdParams.graph};movie=file` }, stillWorkspace)).rejects.toThrow("unsafe filter parameter: graph");
      await expect(buildToolCommand(registry, "ffmpeg", "still-hold", { ...holdParams, output: "other.mp4" }, stillWorkspace)).rejects.toThrow("does not match its pattern");
      await expect(buildToolCommand(registry, "ffmpeg", "still-hold", holdParams, { directory, resolveInput: async () => footage })).rejects.toThrow("unsupported media type");
      await expect(buildToolCommand(registry, "ffmpeg", "source-conform", conformParams, { directory, resolveInput: async () => still })).rejects.toThrow("unsupported media type");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  test("refuses external MP4 data references in repeated inputs before execution", async () => {
    const directory = await mkdtemp(join(tmpdir(), "studio-reel-external-"));
    try {
      const box = (type: string, payload: Buffer) => {
        const header = Buffer.alloc(8);
        header.writeUInt32BE(8 + payload.length); header.write(type, 4, "ascii");
        return Buffer.concat([header, payload]);
      };
      const ftyp = box("ftyp", Buffer.from("isom\0\0\0\0", "ascii"));
      const count = Buffer.alloc(8); count.writeUInt32BE(1, 4);
      const entry = box("url ", Buffer.concat([Buffer.alloc(4), Buffer.from("file:///etc/passwd\0")]));
      const dref = box("dref", Buffer.concat([count, entry]));
      const bytes = Buffer.concat([ftyp, box("moov", box("trak", box("mdia", box("minf", box("dinf", dref)))))]);
      const file = await boundFile(directory, "take-0.mp4", bytes, "video/mp4");
      const workspace = { directory, resolveInput: async () => ({ sequence: [file] }) };
      const params = { input: "take-%d.mp4", output: "segment.mp4", graph: studioPictureSegmentGraph({
        width: 64, height: 64, fps: 24, clips: [{ start: 0, frames: 1, before: 0, after: 0 }],
      }) };
      await expect(runToolCommand(registry, "ffmpeg", "reel-picture-segment", params, {
        directory, resolveInput: async () => ({ sequence: Array(16).fill(file) }),
      })).rejects.toThrow("invalid input sequence");
      await expect(buildToolCommand(registry, "ffmpeg", "reel-picture-segment", params, workspace))
        .rejects.toThrow("External ISO-BMFF data references");
      await expect(runToolCommand(registry, "ffmpeg", "reel-picture-segment", params, workspace))
        .rejects.toThrow("External ISO-BMFF data references");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});

describe("the interpreter binding of a proof worker", () => {
  async function traceJob(directory: string) {
    const png = Buffer.alloc(24);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png); png.write("IHDR", 12);
    const path = join(directory, "image.png");
    await writeFile(path, png);
    const bound = { path, digest: sha(png), mediaType: "image/png" };
    const job = { directory, resolveInput: async (name: string) => ["vector.png", "plate.png", "picture.png"].includes(name) ? bound : null };
    const params = { vector: "vector.png", plate: "plate.png", picture: "picture.png", red: 230, green: 57, blue: 70, tolerance: 8 };
    return { job, params };
  }
  /** A venv outside the command's fixed PATH whose cv2 is a stub that only carries a version. */
  async function stubVenv(directory: string): Promise<string> {
    expect(Bun.spawnSync(["python3", "-m", "venv", "--without-pip", join(directory, "venv")]).exitCode).toBe(0);
    const python = join(directory, "venv", "bin", "python");
    const site = Bun.spawnSync([python, "-c", "import sysconfig; print(sysconfig.get_paths()['purelib'])"]).stdout.toString().trim();
    await writeFile(join(site, "cv2.py"), "__version__ = '9.9.9'\n");
    return python;
  }

  test("the receipt of a bound run names the interpreter and versions that ran, apart from the declared argv and the registry's version", async () => {
    const directory = await mkdtemp(join(tmpdir(), "studio-interpreter-"));
    try {
      const python = await stubVenv(directory);
      const { job, params } = await traceJob(directory);
      const receipt = await runToolCommand(registry, "opencv", "trace-overlap", params, job, { pythonInterpreter: python });
      expect(receipt.argv.slice(0, 3)).toEqual(["python3", "-I", "-c"]);
      expect(receipt.tool).toEqual({ id: "opencv", version: registry.byId.opencv!.version });
      expect(receipt.runtime).toEqual({ interpreter: join(await realpath(directory), "venv", "bin", "python"), python: expect.stringMatching(/^3\.\d+\.\d+/), cv2: "9.9.9" });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  test("a run without the binding is unchanged: the same receipt fields, no runtime", async () => {
    const directory = await mkdtemp(join(tmpdir(), "studio-interpreter-"));
    try {
      const { job, params } = await traceJob(directory);
      const receipt = await runToolCommand(registry, "opencv", "trace-overlap", params, job);
      expect(Object.keys(receipt).sort()).toEqual(["argv", "exitCode", "outputs", "stderr", "stdout", "tool"]);
      const other = await workspace();
      try {
        const ffprobe = await runToolCommand(registry, "ffprobe", "streams", { input: "audio.wav" }, other, { pythonInterpreter: join(directory, "unused") });
        expect(Object.keys(ffprobe).sort()).toEqual(["argv", "exitCode", "outputs", "stderr", "stdout", "tool"]);
      } finally { await rm(other.directory, { recursive: true, force: true }); }
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  test("an unusable binding is refused, and an interpreter that does not report its versions is refused", async () => {
    const directory = await mkdtemp(join(tmpdir(), "studio-interpreter-"));
    try {
      const { job, params } = await traceJob(directory);
      await expect(runToolCommand(registry, "opencv", "trace-overlap", params, job, { pythonInterpreter: "python3" })).rejects.toThrow("absolute path");
      await expect(runToolCommand(registry, "opencv", "trace-overlap", params, job, { pythonInterpreter: join(directory, "missing") })).rejects.toThrow("absolute path");
      // A shell script cannot stand in for the interpreter: it does not answer the version probe.
      const impostor = join(directory, "impostor");
      await writeFile(impostor, "#!/bin/sh\necho '{\"footprintPixels\":1}'\n", { mode: 0o755 });
      await expect(runToolCommand(registry, "opencv", "trace-overlap", params, job, { pythonInterpreter: impostor })).rejects.toThrow("did not report its versions");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
