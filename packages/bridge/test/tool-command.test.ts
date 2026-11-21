import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StudioToolCommand } from "../../core/src/studio/tool-command.ts";
import { loadStudioToolRegistry, validateStudioCommandSafety } from "../../pipeline/src/hosted/studio/tools.ts";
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
      expect(commands).toHaveLength(13);
      for (const command of commands) {
        const altered = structuredClone(command);
        altered.argv.push("-report");
        expect(() => validateStudioCommandSafety(altered)).toThrow();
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
});
