import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadStudioToolRegistry } from "../../pipeline/src/hosted/studio/tools.ts";
import { runToolCommand, type StudioCommandWorkspace } from "../src/tool-command.ts";

const MiB = 1024 * 1024;
const LONG = 60_000;

function runFfmpeg(args: readonly string[]): void {
  const run = spawnSync("ffmpeg", [...args], { encoding: "utf8" });
  if (run.status !== 0) throw new Error(`ffmpeg failed: ${run.stderr}`);
}

/** A private job holding one source file as `input`, bound by its digest, as the assembler's job binds it. */
function jobWith(source: string, mediaType?: string): { readonly directory: string; readonly workspace: StudioCommandWorkspace } {
  const directory = mkdtempSync(join(tmpdir(), "tool-output-job-"));
  copyFileSync(source, join(directory, "input"));
  const digest = `sha256:${createHash("sha256").update(readFileSync(join(directory, "input"))).digest("hex")}`;
  const bound = { path: join(directory, "input"), digest, ...(mediaType === undefined ? {} : { mediaType }) };
  return { directory, workspace: { directory, resolveInput: async (name) => (name === "input" ? bound : null) } };
}

describe("the runner's output cap", () => {
  test("the timing report of a file with more than 5 MiB of packet lines is accepted", async () => {
    const sources = mkdtempSync(join(tmpdir(), "tool-output-source-"));
    try {
      // One 8x8 frame per millisecond for 80 seconds: 80,000 video packets, one JSON entry each in the timing report.
      const source = join(sources, "packets.nut");
      runFfmpeg(["-y", "-v", "error", "-f", "lavfi", "-i", "nullsrc=s=8x8:r=1000", "-t", "80", "-c:v", "rawvideo", "-f", "nut", source]);
      const job = jobWith(source);
      try {
        const report = await runToolCommand(loadStudioToolRegistry(), "ffprobe", "assembly-timing-packets", { input: "input" }, job.workspace);
        expect(report.exitCode).toBe(0);
        expect(report.stdout.length).toBeGreaterThanOrEqual(5 * MiB);
      } finally {
        rmSync(job.directory, { recursive: true, force: true });
      }
    } finally {
      rmSync(sources, { recursive: true, force: true });
    }
  }, LONG);

  test("another declared command still refuses more than 4 MiB of output", async () => {
    const sources = mkdtempSync(join(tmpdir(), "tool-output-source-"));
    try {
      const source = join(sources, "still.png");
      runFfmpeg(["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=16x16", "-frames:v", "1", source]);
      const job = jobWith(source, "image/png");
      try {
        // shared-mark-scale writes raw RGBA to stdout: 2000 x 2000 x 4 bytes is 16 MB, above the 4 MiB cap.
        const scaled = runToolCommand(loadStudioToolRegistry(), "ffmpeg", "shared-mark-scale", { input: "input", scale: "scale=2000:2000:flags=lanczos" }, job.workspace);
        await expect(scaled).rejects.toThrow("tool command output exceeded its limit");
      } finally {
        rmSync(job.directory, { recursive: true, force: true });
      }
    } finally {
      rmSync(sources, { recursive: true, force: true });
    }
  }, LONG);
});
