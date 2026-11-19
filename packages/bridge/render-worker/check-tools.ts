import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadStudioToolRegistry } from "../../pipeline/src/hosted/studio/tools.ts";
import { runToolCommand } from "../src/tool-command.ts";

const directory = await mkdtemp(join(tmpdir(), "render-version-"));
try {
  const registry = loadStudioToolRegistry();
  const tools: Record<string, string> = {};
  for (const id of ["ffmpeg", "ffprobe", "blender", "imagemagick", "potrace"]) {
    const result = await runToolCommand(registry, id, "version", {}, { directory, resolveInput: async () => null });
    if (result.exitCode !== 0) throw new Error(`version command failed: ${id}`);
    tools[id] = result.stdout.toString("utf8").split("\n")[0]!;
  }
  const wanted = ["ffmpeg", "imagemagick", "imagemagick-7.q16", "potrace", "python3", "python3.13", "python3-numpy", "python3-pil", "python3-opencv", "libxi6", "libxxf86vm1", "libxfixes3", "libxrender1", "libxkbcommon0", "libsm6", "libgl1"];
  const packages: Record<string, string> = {};
  for (const section of (await readFile("/var/lib/dpkg/status", "utf8")).split("\n\n")) {
    const name = /^Package: (.+)$/m.exec(section)?.[1];
    const version = /^Version: (.+)$/m.exec(section)?.[1];
    if (name && version && wanted.includes(name) && /^Status: install ok installed$/m.test(section)) packages[name] = version;
  }
  if (wanted.some(name => !packages[name])) throw new Error("a pinned package is not installed");
  tools.opencv = packages["python3-opencv"]!;
  const scripts: Record<string, string> = {};
  for (const name of (await readdir("/opt/render/blender")).filter(name => name.endsWith(".py")).sort()) {
    const bytes = await readFile(join("/opt/render/blender", name));
    scripts[`blender/${name}`] = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  }
  process.stdout.write(`${JSON.stringify({ tools, packages, scripts })}\n`);
} finally {
  await rm(directory, { recursive: true, force: true });
}
