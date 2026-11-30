import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localPythonSetting } from "../proof/fixtures/mechanical-fix.ts";
import { missingMarkTools, toolInstalled } from "../proof/fixtures/place-the-mark.ts";

describe("the tools place-the-mark needs are looked for where the render worker looks them up", () => {
  test("the stack's interpreter setting is PYTHON_PATH, and blank is no setting", () => {
    expect(localPythonSetting({ PYTHON_PATH: "/work/.venv/bin/python" })).toBe("/work/.venv/bin/python");
    expect(localPythonSetting({ PYTHON_PATH: "  " })).toBeUndefined();
    expect(localPythonSetting({})).toBeUndefined();
  });

  test("an interpreter without OpenCV named by the setting is the one asked, whatever python3 the machine has", () => {
    expect(toolInstalled("opencv", { PYTHON_PATH: "/usr/bin/false" })).toBe(false);
    expect(missingMarkTools({ PYTHON_PATH: "/usr/bin/false" })).toContain("opencv");
  });

  test("a venv outside the worker's fixed PATH that holds OpenCV is found through the setting", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mark-venv-"));
    try {
      expect(spawnSync("python3", ["-m", "venv", "--without-pip", directory]).status).toBe(0);
      // The provisioned dependencies live only in this venv's site-packages, as CI's .venv holds cv2.
      const site = spawnSync(join(directory, "bin", "python"), ["-c", "import sysconfig; print(sysconfig.get_paths()['purelib'])"], { encoding: "utf8" }).stdout.trim();
      await writeFile(join(site, "cv2.py"), "");
      await writeFile(join(site, "numpy.py"), "");
      expect(toolInstalled("opencv", { PYTHON_PATH: join(directory, "bin", "python") })).toBe(true);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
