import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stageJobInput, type StageJobInputOps } from "../../bridge/src/tool-command.ts";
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

/** What a link across devices reports. */
const CROSS_DEVICE: Pick<StageJobInputOps, "link"> = { link: async () => { throw Object.assign(new Error("cross-device link"), { code: "EXDEV" }); } };
const NO_LINK: Pick<StageJobInputOps, "link"> = { link: async () => { throw new Error("this platform must not link"); } };

describe("stageJobInput", () => {
  const source = () => {
    const file = path.join(dir, `stage-source-${crypto.randomUUID()}`);
    fs.writeFileSync(file, "bytes");
    return file;
  };
  const dest = () => path.join(dir, `stage-dest-${crypto.randomUUID()}`);
  // The real ops. They are made explicit only so a test can replace one.
  const real = (): StageJobInputOps => ({
    cloneOrCopy: async (from, to) => fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL),
    link: async (from, to) => fs.linkSync(from, to),
    copy: async (from, to) => fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL),
  });

  test("on linux it hard-links, as before (the real call, run for real on this host)", async () => {
    const from = source(), to = dest();
    await stageJobInput(from, to, "linux");
    expect(fs.statSync(to).ino).toBe(fs.statSync(from).ino);
    expect(fs.statSync(to).nlink).toBe(2);
  });

  test("on darwin it never links: its own inode, link count 1", async () => {
    const from = source(), to = dest();
    await stageJobInput(from, to, "darwin");
    expect(fs.statSync(to).ino).not.toBe(fs.statSync(from).ino);
    expect(fs.statSync(to).nlink).toBe(1);
    expect(fs.readFileSync(to, "utf8")).toBe("bytes");
    const injected = dest();
    await stageJobInput(from, injected, "darwin", { ...real(), ...NO_LINK });
    expect(fs.readFileSync(injected, "utf8")).toBe("bytes");
  });

  test("off macOS a link that fails across devices falls through to a copy", async () => {
    const from = source(), to = dest();
    await stageJobInput(from, to, "linux", { ...real(), ...CROSS_DEVICE });
    expect(fs.statSync(to).ino).not.toBe(fs.statSync(from).ino);
    expect(fs.readFileSync(to, "utf8")).toBe("bytes");
  });

  test("an existing destination is refused on darwin and on linux, and the file is left as it was", async () => {
    for (const platform of ["darwin", "linux"]) {
      const from = source(), to = dest();
      fs.writeFileSync(to, "taken");
      await expect(stageJobInput(from, to, platform)).rejects.toMatchObject({ code: "EEXIST" });
      expect(fs.readFileSync(to, "utf8")).toBe("taken");
    }
  });

  test("an existing destination is refused by the copy fallback too", async () => {
    const from = source(), to = dest();
    fs.writeFileSync(to, "taken");
    await expect(stageJobInput(from, to, "linux", { ...real(), ...CROSS_DEVICE })).rejects.toMatchObject({ code: "EEXIST" });
    expect(fs.readFileSync(to, "utf8")).toBe("taken");
  });

  test("a missing source is an error in each branch", async () => {
    for (const platform of ["darwin", "linux"]) {
      await expect(stageJobInput(path.join(dir, "absent"), dest(), platform)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });
});
