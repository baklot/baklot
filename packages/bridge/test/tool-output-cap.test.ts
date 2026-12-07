import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadStudioToolRegistry } from "../../pipeline/src/hosted/studio/tools.ts";
import { buildToolCommand, outputLimit, runToolCommand, type StudioCommandWorkspace } from "../src/tool-command.ts";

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

  test("the levels of a ten-minute cut, more than 4 MiB of per-frame output, are accepted", async () => {
    const sources = mkdtempSync(join(tmpdir(), "tool-output-source-"));
    try {
      // Ten minutes at 30 fps: 18,000 frames, each printed through two metadata filters.
      const source = join(sources, "cut.mp4");
      runFfmpeg(["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=16x16:rate=30", "-t", "600", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", source]);
      const job = jobWith(source, "video/mp4");
      try {
        const levels = await runToolCommand(loadStudioToolRegistry(), "ffmpeg", "l-edit-signalstats", { input: "input" }, job.workspace);
        expect(levels.exitCode).toBe(0);
        expect(levels.stderr.length).toBeGreaterThan(4 * MiB);
        expect(levels.stderr.toString("utf8")).toContain("lavfi.signalstats.YMAX=");
      } finally {
        rmSync(job.directory, { recursive: true, force: true });
      }
    } finally {
      rmSync(sources, { recursive: true, force: true });
    }
  }, LONG);

  test("the joins of a forty-five-minute cut, more than 4 MiB of scene scores on stdout, are accepted", async () => {
    const sources = mkdtempSync(join(tmpdir(), "tool-output-source-"));
    try {
      // Forty-five minutes at 30 fps: 81,000 frames, one score each, about 5.3 MB on stdout.
      const source = join(sources, "cut.mp4");
      runFfmpeg(["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=16x16:rate=30", "-t", "2700", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", source]);
      const job = jobWith(source, "video/mp4");
      try {
        const joins = await runToolCommand(loadStudioToolRegistry(), "ffmpeg", "l-edit-scdet", { input: "input" }, job.workspace);
        expect(joins.exitCode).toBe(0);
        expect(joins.stdout.length).toBeGreaterThan(4 * MiB);
        expect(joins.stdout.toString("utf8")).toContain("lavfi.scd.score=");
      } finally {
        rmSync(job.directory, { recursive: true, force: true });
      }
    } finally {
      rmSync(sources, { recursive: true, force: true });
    }
  }, LONG);

  test("the loudness of a one-hour track, more than 4 MiB of per-100-millisecond lines, is accepted", async () => {
    const sources = mkdtempSync(join(tmpdir(), "tool-output-source-"));
    try {
      // One hour of mono silence at 8 kHz: 36,000 lines of 100 ms each.
      const source = join(sources, "track.wav");
      runFfmpeg(["-y", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono", "-t", "3600", "-c:a", "pcm_s16le", source]);
      const job = jobWith(source, "audio/wav");
      try {
        const loudness = await runToolCommand(loadStudioToolRegistry(), "ffmpeg", "l-edit-ebur128", { input: "input" }, job.workspace);
        expect(loudness.exitCode).toBe(0);
        expect(loudness.stderr.length).toBeGreaterThan(4 * MiB);
      } finally {
        rmSync(job.directory, { recursive: true, force: true });
      }
    } finally {
      rmSync(sources, { recursive: true, force: true });
    }
  }, LONG);

  test("the levels of a thirty-six-minute cut at 60 fps, more than the 32 MiB the cap once allowed, are accepted", async () => {
    const sources = mkdtempSync(join(tmpdir(), "tool-output-source-"));
    try {
      // Thirty-six minutes at 60 fps, the rate of phone footage: 129,600 frames, each printed through two metadata filters.
      const source = join(sources, "cut.mp4");
      runFfmpeg(["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=16x16:rate=60", "-t", "2160", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", source]);
      const job = jobWith(source, "video/mp4");
      try {
        const levels = await runToolCommand(loadStudioToolRegistry(), "ffmpeg", "l-edit-signalstats", { input: "input" }, job.workspace);
        expect(levels.exitCode).toBe(0);
        expect(levels.stderr.length).toBeGreaterThan(32 * MiB);
        expect(levels.stderr.toString("utf8")).toContain("lavfi.signalstats.YMAX=");
      } finally {
        rmSync(job.directory, { recursive: true, force: true });
      }
    } finally {
      rmSync(sources, { recursive: true, force: true });
    }
  }, LONG);

  test("only the three per-frame measurements get the larger cap, and every other command keeps its own", () => {
    for (const id of ["l-edit-signalstats", "l-edit-scdet", "l-edit-ebur128"]) expect(outputLimit("ffmpeg", id)).toBe(256 * MiB);
    expect(outputLimit("ffprobe", "review-keyframes")).toBe(32 * MiB);
    expect(outputLimit("ffprobe", "assembly-timing-packets")).toBe(32 * MiB);
    expect(outputLimit("ffmpeg", "shared-mark-scale")).toBe(4 * MiB);
    expect(outputLimit("ffprobe", "l-edit-signalstats")).toBe(4 * MiB);
  });

  test("the master's two ebur128 passes and the editorial meter have the per-frame budget, so a long program the master accepts is measured", async () => {
    // A two-hour program at 30 fps is within the 216,000-frame bound the master accepts; the meter logs ten lines a second, about 200 bytes each with ffmpeg's prefix.
    const twoHours = 2 * 3600 * 10 * 200;
    expect(twoHours).toBeGreaterThan(4 * MiB);
    const sources = mkdtempSync(join(tmpdir(), "tool-output-source-"));
    try {
      const source = join(sources, "track.wav");
      runFfmpeg(["-y", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono", "-t", "0.1", "-c:a", "pcm_s16le", source]);
      const job = jobWith(source, "audio/wav");
      try {
        const registry = loadStudioToolRegistry();
        const count = "[0:a:0]asplit=2[count_in][loud_in];[count_in]astats=measure_perchannel=none:measure_overall=Number_of_samples[count];[loud_in]";
        const graphs = [
          { id: "loudness", graph: `${count}ebur128=peak=true[loud]` },
          { id: "loudness", graph: `${count}atrim=end_sample=144000,ebur128=peak=true[loud]` },
          { id: "loudness-range", graph: "[0:a:0]apad=pad_dur=1.5,ebur128" },
          { id: "loudness-range", graph: "[0:a:0]atrim=end_sample=144000,apad=pad_dur=1.5,ebur128" },
          { id: "l-edit-ebur128", graph: "ebur128=peak=true" },
        ];
        for (const { id, graph } of graphs) {
          const params: Record<string, string> = id === "l-edit-ebur128" ? { input: "input" } : { input: "input", graph };
          const built = await buildToolCommand(registry, "ffmpeg", id, params, job.workspace);
          const filter = built.argv.indexOf("-filter_complex");
          expect(filter).toBeGreaterThan(-1);
          expect(built.argv[filter + 1]).toBe(graph);
          expect(built.argv[filter + 1]).toContain("ebur128");
          expect({ id, fits: outputLimit("ffmpeg", id) >= twoHours }).toEqual({ id, fits: true });
        }
      } finally {
        rmSync(job.directory, { recursive: true, force: true });
      }
    } finally {
      rmSync(sources, { recursive: true, force: true });
    }
  });
});
