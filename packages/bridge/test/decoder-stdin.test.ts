import { describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

const decoder = join(import.meta.dir, "../inspection-worker/decode.ts");

describe("decoder stdin", () => {
 it("retains large streamed audio and rejects an incorrect digest", async () => {
  const dir = await mkdtemp(join(tmpdir(), "backlot-decoder-stdin-"));
  try {
   const path = join(dir, "score.wav");
   const generated = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=21", "-y", path]);
   expect(generated.status).toBe(0);
   const bytes = await readFile(path);
   expect(bytes.length).toBeGreaterThan(1_000_000);
   const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
   for (let attempt = 0; attempt < 13; attempt++) {
    const expected = attempt === 12 ? `sha256:${"0".repeat(64)}` : digest;
    const metadata = Buffer.from(JSON.stringify({ operation: "probe_audio", sourceDigest: expected })).toString("base64url");
    const child = spawn(process.execPath, ["run", decoder, metadata], { stdio: ["pipe", "pipe", "pipe"] });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    child.stdout.on("data", chunk => stdout.push(Buffer.from(chunk)));
    child.stderr.on("data", chunk => stderr.push(Buffer.from(chunk)));
    const { promise, resolve, reject } = Promise.withResolvers<number | null>();
    child.once("error", reject);
    child.once("close", resolve);
    await pipeline(createReadStream(path, { highWaterMark: 16_384 }), child.stdin);
    const status = await promise;
    if (attempt === 12) { expect(status).not.toBe(0); continue; }
    expect({ status, stderr: Buffer.concat(stderr).toString() }).toEqual({ status: 0, stderr: "" });
    expect(JSON.parse(Buffer.concat(stdout).toString())).toEqual({ sourceDigest: digest, durationSeconds: 21 });
   }
  } finally { await rm(dir, { recursive: true, force: true }); }
 }, 60_000);
});
