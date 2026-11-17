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
    const bytes = Buffer.from("input"), path = join(directory, "source.mp4");
    await writeFile(path, bytes);
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    const workspace = { directory, resolveInput: async () => ({ path, digest }) };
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
