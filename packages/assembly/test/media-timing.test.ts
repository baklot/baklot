import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { assertStrictTiming } from "../src/assemble.ts";
import { runFfmpeg } from "./ffmpeg-fixtures.ts";

describe("media timing checker (ffmpeg fixtures, no Remotion)", () => {
  let dir: string;

  beforeAll(async () => {
    dir = path.join(process.cwd(), "node_modules", `.tmp-media-timing-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await fs.mkdir(dir, { recursive: true });
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it("rejects the old concat seam, where each chunk's AAC padding offsets the next chunk", async () => {
    const chunkPaths: string[] = [];
    for (const index of [0, 1]) {
      const videoPath = path.join(dir, `video_${index}.mp4`);
      const audioPath = path.join(dir, `audio_${index}.aac`);
      const chunkPath = path.join(dir, `chunk_${index}.mp4`);
      await runFfmpeg([
        "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24", "-frames:v", "30",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", videoPath,
      ]);
      await runFfmpeg([
        "-f", "lavfi", "-i", `anoisesrc=d=1.25:c=white:r=48000:a=0.2:seed=${index + 1}`,
        "-c:a", "aac", "-b:a", "320k", "-f", "adts", audioPath,
      ]);
      await runFfmpeg([
        "-i", videoPath, "-i", audioPath, "-map", "0:v", "-map", "1:a",
        "-c:v", "copy", "-c:a", "copy", chunkPath,
      ]);
      chunkPaths.push(chunkPath);
    }
    const listPath = path.join(dir, "old_list.txt");
    await fs.writeFile(listPath, chunkPaths.map((file) => `file '${file}'`).join("\n") + "\n", "utf8");
    const oldSeamPath = path.join(dir, "old_seam.mp4");
    await runFfmpeg(["-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", oldSeamPath]);

    await expect(assertStrictTiming(oldSeamPath, 24, 60)).rejects.toThrow("after frame 29");
  });
});
