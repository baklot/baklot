import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadStudioToolRegistry, validateStudioCommandSafety } from "../../pipeline/src/hosted/studio/tools.ts";
import { buildToolCommand } from "../src/tool-command.ts";

const registry = loadStudioToolRegistry();
test("bounded mechanical filters reject extra commands and mismatched speeds", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mechanical-grammar-"));
  try {
    const bytes = Buffer.from([0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0, 0, 0, 0, 8, 109, 111, 111, 118]), path = join(directory, "source.mp4");
    await writeFile(path, bytes);
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    const workspace = { directory, resolveInput: async () => ({ path, digest, mediaType: "video/mp4" }) };
    const common = { input: "source.mp4", output: "result.mp4" };
    const speed = { ...common, "video-filter": "setpts=PTS/1.5", "audio-filter": "atempo=1.5" };
    await expect(buildToolCommand(registry, "ffmpeg", "speed", speed, workspace)).resolves.toBeDefined();
    expect(() => validateStudioCommandSafety({ ...registry.commandsById["ffmpeg/speed"]!, id: "other" })).toThrow("no safe argument grammar");
    await expect(buildToolCommand(registry, "ffmpeg", "speed", { ...speed, "audio-filter": "atempo=2" }, workspace)).rejects.toThrow("speed must match");
    await expect(buildToolCommand(registry, "ffmpeg", "crop", { ...common, filter: "crop=640:360:0:0:exact=1" }, workspace)).resolves.toBeDefined();
    await expect(buildToolCommand(registry, "ffmpeg", "crop", { ...common, filter: "crop=8193:360:0:0:exact=1" }, workspace)).rejects.toThrow("unsafe filter");
    const loosen = (id: string, parameter: string) => {
      const key = `ffmpeg/${id}`, command = registry.commandsById[key]!;
      return { ...registry, commandsById: { ...registry.commandsById, [key]: { ...command, params: { ...command.params, [parameter]: { ...command.params[parameter]!, pattern: "^.+$" } } } } };
    };
    for (const [id, filter] of [["crop", "crop=640:360:0:0:exact=1,sendcmd=f=/tmp/a"], ["reframe", "crop=640:360:0:0:exact=1,scale=1920:1080,movie=http://example.test/a"], ["colour", "eq=brightness=0:contrast=1:saturation=1;movie=/tmp/a"]]) {
      await expect(buildToolCommand(loosen(id!, "filter"), "ffmpeg", id!, { ...common, filter: filter! }, workspace)).rejects.toThrow("unsafe filter");
    }
    await expect(buildToolCommand(loosen("speed", "audio-filter"), "ffmpeg", "speed", { ...speed, "audio-filter": "atempo=1.5,asendcmd=f=/tmp/a" }, workspace)).rejects.toThrow("unsafe filter");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("shared filters admit only their bounded reviewed expressions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "shared-grammar-"));
  try {
    const picture = Buffer.alloc(24);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(picture);
    picture.write("IHDR", 12);
    const video = Buffer.from([0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0, 0, 0, 0, 8, 109, 111, 111, 118]);
    const stillPath = join(directory, "mark.png"), videoPath = join(directory, "take.mp4");
    await writeFile(stillPath, picture); await writeFile(videoPath, video);
    const scope = (path: string, bytes: Buffer, mediaType: string) => ({
      directory, resolveInput: async () => ({ path, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, mediaType }),
    });
    const still = scope(stillPath, picture, "image/png"), movie = scope(videoPath, video, "video/mp4");
    const scale = { input: "mark.png", scale: "scale=320:180:flags=lanczos" };
    const frame = { input: "take.mp4", frame: "select=eq(n\\,12)" };
    const samples = { input: "take.mp4", sampling: "fps=1.5000,scale=160:90" };
    await expect(buildToolCommand(registry, "ffmpeg", "shared-mark-scale", scale, still)).resolves.toBeDefined();
    await expect(buildToolCommand(registry, "ffmpeg", "shared-picture-frame", frame, movie)).resolves.toBeDefined();
    await expect(buildToolCommand(registry, "ffmpeg", "shared-product-samples", samples, movie)).resolves.toBeDefined();
    await expect(buildToolCommand(registry, "ffmpeg", "shared-product-samples", { ...samples, sampling: "scale=160:90" }, movie)).resolves.toBeDefined();
    const loosen = (id: string, parameter: string) => {
      const key = `ffmpeg/${id}`, command = registry.commandsById[key]!;
      return { ...registry, commandsById: { ...registry.commandsById, [key]: { ...command, params: { ...command.params, [parameter]: { ...command.params[parameter]!, pattern: "^.+$" } } } } };
    };
    for (const value of ["scale=320:180:flags=lanczos,movie=/tmp/a", "scale=9000:180:flags=lanczos", "scale=0:180:flags=lanczos"]) {
      await expect(buildToolCommand(loosen("shared-mark-scale", "scale"), "ffmpeg", "shared-mark-scale", { ...scale, scale: value }, still)).rejects.toThrow("unsafe filter");
    }
    for (const value of ["select=eq(n\\,012)", "select=eq(n\\,12),movie=/tmp/a", "select=eq(n\\,10000000)"]) {
      await expect(buildToolCommand(loosen("shared-picture-frame", "frame"), "ffmpeg", "shared-picture-frame", { ...frame, frame: value }, movie)).rejects.toThrow("unsafe filter");
    }
    for (const value of ["fps=241.0000,scale=160:90", "fps=0.5000,scale=160:90", "scale=160:90,movie=/tmp/a"]) {
      await expect(buildToolCommand(loosen("shared-product-samples", "sampling"), "ffmpeg", "shared-product-samples", { ...samples, sampling: value }, movie)).rejects.toThrow("unsafe filter");
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
