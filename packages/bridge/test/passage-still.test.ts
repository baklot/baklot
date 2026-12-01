import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadStudioToolRegistry, studioToolArgvTemplate, validateStudioCommandSafety } from "../../pipeline/src/hosted/studio/tools.ts";
import { buildToolCommand, runToolCommand } from "../src/tool-command.ts";
import { PASSAGE_CLIP, passageClip, stillLuma } from "./fixtures/passage-clip.ts";

/**
 * L-IJ 3.3: the worker frame op that cuts a stitched passage's still from the last frame of the previous accepted take. The command is
 * declared (contracts/studio/tool-commands/l-ij.json), so its argv, its inputs and its output name are fixed; these tests run the real
 * ffmpeg over a lavfi clip whose every frame is a different grey, and attack each position that a caller could reach.
 */
const registry = loadStudioToolRegistry();
const last = PASSAGE_CLIP.frames - 1;
const frameOf = (n: number): string => `select=eq(n\\,${n})`;
const sha = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const clip = passageClip();

async function job(bytes: Buffer = clip, mediaType = "video/mp4") {
  const directory = await mkdtemp(join(tmpdir(), "studio-passage-still-"));
  const path = join(directory, "source.bin");
  await writeFile(path, bytes);
  return { directory, path, digest: sha(bytes), resolveInput: async (name: string) => name === "take.mp4" ? { path, digest: sha(bytes), mediaType } : null };
}

const params = (n: number) => ({ input: "take.mp4", frame: frameOf(n), output: "passage-still.png" });

describe("the passage still op", () => {
  test("is declared with one input, one frame filter and one fixed output, and no caller can widen it", () => {
    const command = registry.commandsById["ffmpeg/passage-still"]!;
    expect(command).toBeDefined();
    expect(Object.keys(command.params).sort()).toEqual(["frame", "input", "output"]);
    expect(command.params.output).toMatchObject({ kind: "output", pattern: "^passage-still\\.png$" });
    expect(studioToolArgvTemplate(command, ["video/mp4"])).toEqual([
      "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe",
      "-format_whitelist", "mov", "-f", "mov", "-enable_drefs", "0", "-use_absolute_path", "0",
      "-i", { param: "input" }, "-vf", { param: "frame" }, "-frames:v", "1", "-an", "-update", "1", "-y", { param: "output" },
    ]);
    const altered = structuredClone(command);
    altered.argv.splice(1, 0, "-report");
    expect(() => validateStudioCommandSafety(altered)).toThrow("fixed input grammar");
    const noWhitelist = structuredClone(command);
    noWhitelist.argv.splice(noWhitelist.argv.indexOf("-protocol_whitelist"), 2);
    expect(() => validateStudioCommandSafety(noWhitelist)).toThrow("fixed input grammar");
    const extra = structuredClone(command);
    extra.params.extra = { kind: "number", pattern: null, min: 1, max: 2 };
    expect(() => validateStudioCommandSafety(extra)).toThrow("fixed input grammar");
    const other = structuredClone(command);
    other.argv[other.argv.indexOf("-frames:v") + 1] = "2";
    expect(() => validateStudioCommandSafety(other)).toThrow("fixed input grammar");
    expect(() => studioToolArgvTemplate(command, ["image/png"])).toThrow("unsupported media type");
    expect(() => studioToolArgvTemplate(command, ["video/mp4", "video/mp4"])).toThrow("invalid media input count");
  });

  test("cuts the last frame of a real clip, and a different frame when it is asked for one", async () => {
    const dir = await job();
    try {
      const run = async (n: number) => {
        const result = await runToolCommand(registry, "ffmpeg", "passage-still", params(n), dir);
        expect(result.exitCode).toBe(0);
        expect(result.argv).toContain(await realpath(dir.path));
        expect(result.argv).toContain(frameOf(n));
        const output = result.outputs.output!;
        const bytes = await readFile(output);
        expect([...bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
        const luma = stillLuma(output);
        await rm(output);
        return luma;
      };
      const lastLuma = await run(last), before = await run(last - 1), first = await run(0);
      // The still is the clip's last frame (grey 12 * 19 in the clip's limited range), and not the frame before it or the first.
      const limited = (n: number): number => Math.min(255, Math.max(0, Math.round((PASSAGE_CLIP.step * n - 16) * 255 / 219)));
      expect(Math.abs(lastLuma - limited(last))).toBeLessThanOrEqual(4);
      expect(Math.abs(before - limited(last - 1))).toBeLessThanOrEqual(4);
      expect(first).toBeLessThanOrEqual(4);
      expect(lastLuma - before).toBeGreaterThanOrEqual(limited(last) - limited(last - 1) - 8);
    } finally { await rm(dir.directory, { recursive: true, force: true }); }
  });

  test("refuses a filter that is not exactly one frame number before ffmpeg starts", async () => {
    const dir = await job();
    try {
      for (const frame of [
        `${frameOf(last)};movie=/etc/passwd`, `${frameOf(last)},scale=1:1`, "select=eq(n\\,-1)", "select=eq(n\\,01)", "select=eq(n\\,10000000)", "select=gte(n\\,1)",
        "select=eq(n,19)", "movie=/etc/passwd", "scale=1:1", "select='eq(n\\,19)'", `${frameOf(last)}\n`, "",
      ]) {
        await expect(buildToolCommand(registry, "ffmpeg", "passage-still", { ...params(last), frame }, dir)).rejects.toThrow();
      }
      await expect(buildToolCommand(registry, "ffmpeg", "passage-still", { ...params(last), "extra": "x" }, dir)).rejects.toThrow("undeclared command parameter: extra");
      const { frame: _omitted, ...missing } = params(last);
      await expect(buildToolCommand(registry, "ffmpeg", "passage-still", missing, dir)).rejects.toThrow("missing command parameter: frame");
    } finally { await rm(dir.directory, { recursive: true, force: true }); }
  });

  test("the bridge's own frame grammar refuses a bad filter even when the declared pattern is loosened", async () => {
    // Two layers guard the frame parameter: the contract pattern and the bridge's own grammar. Each is proven alone, so removing either fails here.
    const dir = await job();
    try {
      const loosened = structuredClone(registry.commandsById["ffmpeg/passage-still"]!);
      loosened.params.frame = { ...loosened.params.frame!, pattern: ".+" };
      const weak = { ...registry, commandsById: { ...registry.commandsById, "ffmpeg/passage-still": loosened } };
      for (const frame of [`${frameOf(last)},scale=1:1`, "movie=/etc/passwd", "select=eq(n\\,01)", "select=eq(n\\,10000000)", "select='eq(n\\,19)'"]) {
        await expect(buildToolCommand(weak, "ffmpeg", "passage-still", { ...params(last), frame }, dir)).rejects.toThrow("unsafe filter parameter: frame");
      }
      await expect(buildToolCommand(weak, "ffmpeg", "passage-still", params(last), dir)).resolves.toBeDefined();
    } finally { await rm(dir.directory, { recursive: true, force: true }); }
  });

  test("refuses another input name, another output name, a taken output and a file that is not the bound take", async () => {
    const dir = await job();
    try {
      for (const input of ["other.mp4", "../take.mp4", "/etc/passwd", "take.mp4 ", "-i"]) {
        await expect(buildToolCommand(registry, "ffmpeg", "passage-still", { ...params(last), input }, dir)).rejects.toThrow();
      }
      for (const output of ["still.png", "../passage-still.png", "passage-still.jpg", "/tmp/passage-still.png", "passage-still.png.png", "-y"]) {
        await expect(buildToolCommand(registry, "ffmpeg", "passage-still", { ...params(last), output }, dir)).rejects.toThrow();
      }
      await writeFile(join(dir.directory, "passage-still.png"), "taken");
      await expect(buildToolCommand(registry, "ffmpeg", "passage-still", params(last), dir)).rejects.toThrow("output already exists");
      await rm(join(dir.directory, "passage-still.png"));
      await expect(buildToolCommand(registry, "ffmpeg", "passage-still", params(last), { ...dir, resolveInput: async () => ({ path: dir.path, digest: sha(Buffer.from("another")), mediaType: "video/mp4" }) })).rejects.toThrow("digest mismatch");
      for (const mediaType of ["image/png", "audio/mp4", "application/octet-stream"]) {
        await expect(buildToolCommand(registry, "ffmpeg", "passage-still", params(last), { ...dir, resolveInput: async () => ({ path: dir.path, digest: dir.digest, mediaType }) })).rejects.toThrow("unsupported media type");
      }
      // A file that says it is a video and is not one never reaches ffmpeg.
      const forged = await job(Buffer.from("ffconcat version 1.0\nfile '/etc/passwd'\n"));
      try { await expect(buildToolCommand(registry, "ffmpeg", "passage-still", params(last), forged)).rejects.toThrow(); } finally { await rm(forged.directory, { recursive: true, force: true }); }
    } finally { await rm(dir.directory, { recursive: true, force: true }); }
  });

  test("keeps every file inside the private job directory: a symlinked input, an input outside it, a symlinked output and a symlinked directory are refused", async () => {
    const dir = await job(), other = await job();
    try {
      const link = join(dir.directory, "link.mp4");
      await symlink(dir.path, link);
      await expect(buildToolCommand(registry, "ffmpeg", "passage-still", params(last), { ...dir, resolveInput: async () => ({ path: link, digest: dir.digest, mediaType: "video/mp4" }) })).rejects.toThrow("regular file");
      await expect(buildToolCommand(registry, "ffmpeg", "passage-still", params(last), { ...dir, resolveInput: async () => ({ path: other.path, digest: other.digest, mediaType: "video/mp4" }) })).rejects.toThrow("outside the job directory");
      // A symlink where the output goes would let ffmpeg write through it: the name is refused before the process starts.
      await symlink(other.path, join(dir.directory, "passage-still.png"));
      await expect(buildToolCommand(registry, "ffmpeg", "passage-still", params(last), dir)).rejects.toThrow("output already exists");
      await rm(join(dir.directory, "passage-still.png"));
      expect((await readFile(other.path)).equals(clip)).toBe(true);
      const linked = join(tmpdir(), `studio-passage-still-linked-${Date.now()}`);
      await symlink(dir.directory, linked);
      try { await expect(buildToolCommand(registry, "ffmpeg", "passage-still", params(last), { ...dir, directory: linked })).rejects.toThrow("job directory must be private"); } finally { await rm(linked, { force: true }); }
      // The macOS temporary directory is itself reached through links: the real path of the job is accepted, and the still lands inside it.
      const result = await runToolCommand(registry, "ffmpeg", "passage-still", params(last), dir);
      expect(result.exitCode).toBe(0);
      expect(result.outputs.output).toBe(join(await realpath(dir.directory), "passage-still.png"));
    } finally { await rm(dir.directory, { recursive: true, force: true }); await rm(other.directory, { recursive: true, force: true }); }
  });
});
