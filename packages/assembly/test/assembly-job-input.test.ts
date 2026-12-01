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

/** What a filesystem that cannot clone reports. */
const NO_CLONE: Pick<StageJobInputOps, "clone"> = { clone: async () => { throw Object.assign(new Error("clone not supported"), { code: "ENOTSUP" }); } };
const CROSS_DEVICE: Pick<StageJobInputOps, "link"> = { link: async () => { throw Object.assign(new Error("cross-device link"), { code: "EXDEV" }); } };
const withOps = (override: Partial<StageJobInputOps>, base: StageJobInputOps): StageJobInputOps => ({ ...base, ...override });

describe("stageJobInput", () => {
  // The ops are injected because this host clones: the branches a Linux job takes cannot otherwise be reached here.
  const real: StageJobInputOps = {
    clone: async (source, destination) => fs.copyFileSync(source, destination, fs.constants.COPYFILE_FICLONE_FORCE | fs.constants.COPYFILE_EXCL),
    link: async (source, destination) => fs.linkSync(source, destination),
    copy: async (source, destination) => fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL),
  };
  const source = () => {
    const file = path.join(dir, `stage-source-${crypto.randomUUID()}`);
    fs.writeFileSync(file, "bytes");
    return file;
  };
  const dest = () => path.join(dir, `stage-dest-${crypto.randomUUID()}`);

  test("off macOS, where the filesystem cannot clone, it hard-links", async () => {
    const from = source(), to = dest();
    await stageJobInput(from, to, "linux", withOps(NO_CLONE, real));
    expect(fs.statSync(to).ino).toBe(fs.statSync(from).ino);
    expect(fs.statSync(to).nlink).toBe(2);
  });

  test("off macOS it tries the clone before it links, and links nothing when the clone worked", async () => {
    const from = source(), to = dest();
    let linked = false;
    await stageJobInput(from, to, "linux", withOps({ clone: real.copy, link: async () => { linked = true; } }, real));
    expect(linked).toBe(false);
    expect(fs.readFileSync(to, "utf8")).toBe("bytes");
  });

  test("on macOS it never links: without a clone it copies to its own inode", async () => {
    const from = source(), to = dest();
    await stageJobInput(from, to, "darwin", withOps({ ...NO_CLONE, link: async () => { throw new Error("a darwin stage must not link"); } }, real));
    expect(fs.statSync(to).ino).not.toBe(fs.statSync(from).ino);
    expect(fs.statSync(to).nlink).toBe(1);
    expect(fs.readFileSync(to, "utf8")).toBe("bytes");
  });

  test("off macOS a link that fails across devices falls through to a copy", async () => {
    const from = source(), to = dest();
    await stageJobInput(from, to, "linux", withOps({ ...NO_CLONE, ...CROSS_DEVICE }, real));
    expect(fs.statSync(to).ino).not.toBe(fs.statSync(from).ino);
    expect(fs.readFileSync(to, "utf8")).toBe("bytes");
  });

  test("an existing destination is refused in the clone, link and copy branches", async () => {
    for (const [platform, ops] of [["darwin", real], ["linux", withOps(NO_CLONE, real)], ["darwin", withOps(NO_CLONE, real)]] as const) {
      const from = source(), to = dest();
      fs.writeFileSync(to, "taken");
      await expect(stageJobInput(from, to, platform, ops)).rejects.toMatchObject({ code: "EEXIST" });
      expect(fs.readFileSync(to, "utf8")).toBe("taken");
    }
  });

  test("a missing source is an error, not a silent empty file", async () => {
    await expect(stageJobInput(path.join(dir, "absent"), dest())).rejects.toMatchObject({ code: "ENOENT" });
  });
});
