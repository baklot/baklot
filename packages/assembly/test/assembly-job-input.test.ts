import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AssemblyJob } from "../src/film-look.ts";

/** A one-second silent 8 kHz mono 16-bit WAV, written by hand so the test needs no encoder. */
function silentWav(): Buffer {
  const samples = 8000;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + samples * 2, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(16000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(samples * 2, 40);
  return Buffer.concat([header, Buffer.alloc(samples * 2)]);
}

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "backlot-job-input-"));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("assembly job input", () => {
  test("a bound input is its own file, not another name for the source, and the runner accepts it", async () => {
    const source = path.join(dir, "source.wav");
    fs.writeFileSync(source, silentWav());
    const before = fs.statSync(source);
    const job = await AssemblyJob.open();
    try {
      const name = await job.bind(source, "input");
      const staged = fs.statSync(path.join(job.directory, name));
      // Not a hard link: a different inode, a link count of one, and the source left with the one name it had.
      expect(staged.ino).not.toBe(before.ino);
      expect(staged.nlink).toBe(1);
      expect(fs.statSync(source).nlink).toBe(1);
      expect(fs.readFileSync(path.join(job.directory, name)).equals(fs.readFileSync(source))).toBe(true);
      // The runner's containment check resolves the staged file and accepts it; a refusal would throw before ffprobe runs.
      const run = await job.run("ffprobe", "assembly-audio-present", { input: name });
      expect(run.stderr).not.toContain("outside the job directory");
      expect(run.exitCode).toBe(0);
    } finally {
      await job.close();
    }
  }, 60000);
});
