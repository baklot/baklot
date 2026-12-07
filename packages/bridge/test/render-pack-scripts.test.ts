import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifiedRenderScripts } from "../render-worker/execute.ts";
import { loadStudioToolRegistry, validateStudioCommandSafety } from "../../pipeline/src/hosted/studio/tools.ts";
import { renderScriptsDigest } from "../../pipeline/src/hosted/studio/pack/api.ts";

describe("pack render scripts", () => {
 test("requires pinned scripts inside the pack", async () => {
  const root = await mkdtemp(join(tmpdir(), "render-pack-"));
  try {
   const dir = join(root, "checks", "render");
   await mkdir(dir, { recursive: true });
   const body = "print(1)\n";
   await writeFile(join(dir, "build_scene.py"), body);
   await writeFile(join(root, "outside.py"), body);
   await symlink(join(root, "outside.py"), join(dir, "escape.py"));
   const hash = createHash("sha256").update(body).digest("hex");
   await writeFile(join(dir, "scripts.sha256"), `${hash}  build_scene.py\n${hash}  escape.py\n`);
   const scripts = await verifiedRenderScripts(root, ["build_scene.py"]);
   expect(scripts["build_scene.py"]).toBe(await realpath(join(dir, "build_scene.py")));
   await expect(verifiedRenderScripts(root, ["../outside.py"])).rejects.toThrow();
   await expect(verifiedRenderScripts(root, ["escape.py"])).rejects.toThrow();
   const command = loadStudioToolRegistry().commandsById["blender/normalize-model"]!;
   const argv = [...command.argv];
   argv[8] = join(root, "outside.py");
   expect(() => validateStudioCommandSafety({ ...command, argv }, Object.values(scripts))).toThrow();
   argv[8] = scripts["build_scene.py"]!;
   expect(() => validateStudioCommandSafety({ ...command, argv }, Object.values(scripts))).not.toThrow();
   await writeFile(join(dir, "build_scene.py"), "print(2)\n");
   await expect(verifiedRenderScripts(root, ["build_scene.py"])).rejects.toThrow();
  } finally { await rm(root, { recursive: true, force: true }); }
 });
 test("hashes script bytes in canonical name order", async () => {
  const root = await mkdtemp(join(tmpdir(), "render-digest-"));
  try {
   const a = join(root, "a.py"), z = join(root, "z.py");
   await writeFile(a, "first"); await writeFile(z, "second");
   const hash = (text: string) => createHash("sha256").update(text).digest("hex");
   const canonical = `a.py\0sha256:${hash("first")}\nz.py\0sha256:${hash("second")}\n`;
   const expected = `sha256:${hash(canonical)}`;
   expect(renderScriptsDigest({ "z.py": z, "a.py": a })).toBe(expected);
   await writeFile(a, "changed");
   expect(renderScriptsDigest({ "z.py": z, "a.py": a })).not.toBe(expected);
  } finally { await rm(root, { recursive: true, force: true }); }
 });
});
