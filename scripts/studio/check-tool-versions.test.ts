import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  checkVersions,
  compareVersions,
  parseRenderDockerfile,
  printsVersion,
  readPins,
  runCheck,
  type Pins,
  type ToolVersions,
} from "./check-tool-versions.ts";

const REPO = resolve(import.meta.dir, "../..");
const SCRIPT = join(import.meta.dir, "check-tool-versions.ts");
const DOCKERFILE = "packages/bridge/render-worker.Dockerfile";

const sandboxes: string[] = [];
afterAll(() => {
  for (const dir of sandboxes) rmSync(dir, { recursive: true, force: true });
});

function sandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), "check-tool-versions-"));
  sandboxes.push(dir);
  return dir;
}

// The versions an image built from the repository's own pins reports: each tool that prints its pin does so on its first line.
function matchingVersions(pins: Pins): ToolVersions {
  const tools: Record<string, string> = {};
  for (const tool of pins.tools) {
    tools[tool.id] = tool.printed === null ? `${tool.id} (reports its package version)` : `${tool.id} version ${tool.printed}`;
  }
  return { tools, packages: { ...pins.packages }, scripts: { ...pins.scripts } };
}

describe("scripts/studio/check-tool-versions.ts", () => {
  test("reads the render image's pins from the tool contracts, the Dockerfile and the Blender scripts", () => {
    const { pins, problems } = readPins(REPO);
    expect(problems).toEqual([]);
    expect(pins.tools.map((tool) => tool.id).sort()).toEqual(["blender", "ffmpeg", "ffprobe", "imagemagick", "opencv", "potrace"]);
    expect(pins.tools.find((tool) => tool.id === "blender")?.printed).toBe("5.2.4");
    expect(pins.packages.ffmpeg).toBe("7:7.1.5-0+deb13u1");
    expect(pins.packages["python3-opencv"]).toBe("4.10.0+dfsg-5");
    expect(pins.packages.libgl1).toBe("1.7.0-1+b2");
    expect(Object.keys(pins.scripts)).toContain("blender/render_turntable.py");
  });

  test("a version set that matches its pins has no findings", () => {
    const { pins } = readPins(REPO);
    expect(compareVersions(matchingVersions(pins), pins)).toEqual([]);
  });

  test("a printed pin matches a whole version only", () => {
    expect(printsVersion("ffmpeg version 7.1.5-0+deb13u1 Copyright (c) 2000-2025 the FFmpeg developers", "7.1.5-0+deb13u1")).toBe(true);
    expect(printsVersion("ffmpeg version 7.1.5-0+deb13u10 Copyright", "7.1.5-0+deb13u1")).toBe(false);
    expect(printsVersion("Blender 5.2.40", "5.2.4")).toBe(false);
    expect(printsVersion("Blender 5.2.4", "5.2.4")).toBe(true);
  });

  test("negative control: a planted version drift fails and names the item", () => {
    const { pins } = readPins(REPO);
    const versions = matchingVersions(pins);
    const toolDrift = compareVersions({ ...versions, tools: { ...versions.tools, blender: "Blender 5.2.5" } }, pins);
    expect(toolDrift).toEqual([expect.stringContaining("drift tools.blender")]);
    const packageDrift = compareVersions({ ...versions, packages: { ...versions.packages, libgl1: "1.7.0-1+b3" } }, pins);
    expect(packageDrift).toEqual([expect.stringContaining("drift packages.libgl1")]);
  });

  test("a pinned item the image does not report is missing, and a reported item with no pin is unpinned", () => {
    const { pins } = readPins(REPO);
    const versions = matchingVersions(pins);
    const packages = { ...versions.packages };
    delete packages.potrace;
    expect(compareVersions({ ...versions, packages }, pins)).toEqual([expect.stringContaining("missing packages.potrace")]);
    const tools = { ...versions.tools, tesseract: "tesseract 5.5.0" };
    expect(compareVersions({ ...versions, tools }, pins)).toEqual([expect.stringContaining("unpinned tools.tesseract")]);
  });

  test("a Blender script whose digest drifts fails and names the script", () => {
    const { pins } = readPins(REPO);
    const versions = matchingVersions(pins);
    const scripts = { ...versions.scripts, "blender/render_turntable.py": `sha256:${"0".repeat(64)}` };
    expect(compareVersions({ ...versions, scripts }, pins)).toEqual([expect.stringContaining("drift scripts.blender/render_turntable.py")]);
  });

  test("the apt pins are the final image's own, not the Blender download stage's, and every external base carries a digest", () => {
    const parsed = parseRenderDockerfile(readFileSync(join(REPO, DOCKERFILE), "utf8"));
    expect(Object.keys(parsed.aptPins)).toEqual(expect.arrayContaining(["ffmpeg", "python3.13", "imagemagick-7.q16", "libgl1"]));
    expect(Object.keys(parsed.aptPins)).not.toContain("curl");
    expect(Object.keys(parsed.aptPins)).not.toContain("ca-certificates");
    expect(parsed.unpinnedBases).toEqual([]);
    expect(parsed.conflicts).toEqual([]);
  });

  test("a base image line without a sha256 digest fails and names the line", () => {
    const root = sandbox();
    for (const dir of ["contracts/studio/tools", "packages/product3d/blender"]) {
      cpSync(join(REPO, dir), join(root, dir), { recursive: true });
    }
    mkdirSync(join(root, "packages/bridge"), { recursive: true });
    const dockerfile = readFileSync(join(REPO, DOCKERFILE), "utf8").replace(/^(FROM \S+?)@sha256:[a-f0-9]{64}/m, "$1");
    writeFileSync(join(root, DOCKERFILE), dockerfile);
    const { pins, problems } = readPins(root);
    expect(problems).toEqual(["base: line 2: FROM oven/bun:1.4.4-slim has no sha256 digest"]);
    const result = checkVersions(JSON.stringify(matchingVersions(pins)), root);
    expect(result.status).toBe(1);
    expect(result.lines).toContain("base: line 2: FROM oven/bun:1.4.4-slim has no sha256 digest");
  });

  test("the command exits 1 on drift and names the item, exits 0 when the versions match, and exits 2 without a file", () => {
    const file = join(sandbox(), "versions.json");
    const { pins } = readPins(REPO);
    const versions = matchingVersions(pins);
    writeFileSync(file, JSON.stringify({ ...versions, tools: { ...versions.tools, blender: "Blender 5.2.5" } }));
    const drift = Bun.spawnSync([process.execPath, SCRIPT, file], { stdout: "pipe", stderr: "pipe" });
    expect(drift.exitCode).toBe(1);
    expect(drift.stdout.toString()).toContain("drift tools.blender");
    writeFileSync(file, JSON.stringify(versions));
    const match = Bun.spawnSync([process.execPath, SCRIPT, file], { stdout: "pipe", stderr: "pipe" });
    expect(match.exitCode).toBe(0);
    expect(Bun.spawnSync([process.execPath, SCRIPT], { stdout: "pipe", stderr: "pipe" }).exitCode).toBe(2);
  });

  test("an unreadable or malformed versions file fails the check", () => {
    expect(runCheck(join(sandbox(), "absent.json")).status).toBe(1);
    const file = join(sandbox(), "versions.json");
    writeFileSync(file, JSON.stringify({ tools: {}, packages: {} }));
    const result = runCheck(file);
    expect(result.status).toBe(1);
    expect(result.lines[0]).toContain("scripts is not an object");
  });
});
