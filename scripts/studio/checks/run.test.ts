import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mediaControlsSchema } from "../../../packages/core/src/studio/media-controls.ts";
import { REPO_ROOT } from "../gate-release.ts";
import { runControlSets } from "./run.ts";
import type { CheckSet } from "./sources.ts";

const MEDIA = join(REPO_ROOT, "manifests/studio-controls/media");
const manifest = mediaControlsSchema.parse(JSON.parse(readFileSync(join(MEDIA, "still-decode-dimensions.image.json"), "utf8")));
const example = manifest.controls.find((control) => control.id === "decodes-truncated");
if (example === undefined) throw new Error("missing truncated still fixture");
const one: CheckSet = { manifest: { ...manifest, controls: [example] }, checks: [example.check], armed: true };

describe("the checks runner", () => {
 test("runs the committed made control through the real worker and fails an incorrect expected reason", async () => {
  const dir = join(MEDIA, "files");
  const good = await runControlSets([one], dir);
  expect(good.failed).toBe(0);
  expect(good.lines.join("\n")).toContain("1 measured, 0 wrong (armed)");
  const mutated: CheckSet = { ...one, manifest: { ...one.manifest, controls: [{ ...example, reason: "wrong_size" }] } };
  const bad = await runControlSets([mutated], dir);
  expect(bad.failed).toBe(1);
  expect(bad.lines.join("\n")).toContain("does_not_decode");
  const candidate = await runControlSets([{ ...mutated, armed: false }], dir);
  expect(candidate.failed).toBe(0);
  expect(candidate.lines.join("\n")).toContain("1 wrong (candidate)");
  const program = `import { executeControlSets } from ${JSON.stringify(new URL("./run.ts", import.meta.url).href)}; await executeControlSets(${JSON.stringify([mutated])}, ${JSON.stringify(dir)});`;
  const child = Bun.spawnSync({ cmd: [process.execPath, "-e", program], cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode).toBe(1);
  expect(child.stdout.toString()).toContain("does_not_decode");
 }, 90_000);
});
