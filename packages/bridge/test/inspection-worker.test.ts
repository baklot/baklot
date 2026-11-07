import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { TechnicalExpectation } from "../../core/src/ports.ts";
import { isArtifactDigest } from "../inspection-worker/decode.ts";

const decoder = resolve(import.meta.dir, "../inspection-worker/decode.ts");
const digest = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

function decode(request: object, input: Buffer) {
  const metadata = Buffer.from(JSON.stringify(request)).toString("base64url");
  return Bun.spawnSync([process.execPath, "run", decoder, metadata], { stdin: input, stdout: "pipe", stderr: "pipe" });
}

describe("inspection streaming decoder protocol (not an isolation proof)", () => {
  it("rejects mismatched digest, empty source, and unknown operations", () => {
    const bytes = Buffer.from("not video");
    expect(isArtifactDigest(digest(bytes))).toBe(true);
    for (const invalid of ["sha256:short", `sha256:${"G".repeat(64)}`, `SHA256:${"0".repeat(64)}`, "", null]) {
      expect(isArtifactDigest(invalid)).toBe(false);
      expect(decode({ operation: "technical_gate", sourceDigest: invalid }, bytes).exitCode).not.toBe(0);
    }
    expect(decode({ operation: "probe", sourceDigest: `sha256:${"0".repeat(64)}` }, bytes).exitCode).not.toBe(0);
    expect(decode({ operation: "probe", sourceDigest: digest(Buffer.alloc(0)) }, Buffer.alloc(0)).exitCode).not.toBe(0);
    expect(decode({ operation: "other", sourceDigest: digest(bytes) }, bytes).exitCode).not.toBe(0);
  });

  it("inspects an actual generated video and returns its source digest", () => {
    const fixture = Bun.spawnSync(
      ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=64x64:rate=1:duration=1", "-c:v", "mpeg4", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"],
      { stdout: "pipe", stderr: "pipe" }
    );
    expect(fixture.exitCode).toBe(0);
    expect(fixture.stdout.length).toBeGreaterThan(0);

    const result = decode({ operation: "frame", sourceDigest: digest(fixture.stdout), frame: 0 }, Buffer.from(fixture.stdout));
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout.toString());
    expect(parsed.sourceDigest).toBe(digest(fixture.stdout));
    const bytes = Buffer.from(parsed.bytes, "base64");
    expect(parsed.digest).toBe(digest(bytes));
    expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  });

  it("probes audio duration for untrusted score media", () => {
    const audioFixture = Bun.spawnSync(
      ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1", "-c:a", "aac", "-f", "adts", "pipe:1"],
      { stdout: "pipe", stderr: "pipe" }
    );
    expect(audioFixture.exitCode).toBe(0);
    expect(audioFixture.stdout.length).toBeGreaterThan(0);

    const sourceDigest = digest(audioFixture.stdout);
    const result = decode({ operation: "probe_audio", sourceDigest }, Buffer.from(audioFixture.stdout));
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout.toString());
    expect(parsed.sourceDigest).toBe(sourceDigest);
    expect(typeof parsed.durationSeconds).toBe("number");
    expect(parsed.durationSeconds).toBeGreaterThan(0.8);
  });

  it("refuses video without an audio stream as an audio duration", () => {
    const video = Bun.spawnSync(
      ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=blue:size=64x64:rate=1:duration=1", "-an", "-c:v", "mpeg4", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"],
      { stdout: "pipe", stderr: "pipe" }
    );
    expect(video.exitCode).toBe(0);
    expect(video.stdout.length).toBeGreaterThan(0);
    expect(decode({ operation: "probe_audio", sourceDigest: digest(video.stdout) }, Buffer.from(video.stdout)).exitCode).not.toBe(0);
  });

  it("runs technical gate inspection on media", () => {
    const videoFixture = Bun.spawnSync(
      ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=64x64:rate=24:duration=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"],
      { stdout: "pipe", stderr: "pipe" }
    );
    expect(videoFixture.exitCode).toBe(0);
    const sourceDigest = digest(videoFixture.stdout);
    const expectation: TechnicalExpectation = {
      frames: 24,
      fps: 24,
      width: 64,
      height: 64,
      requireAudio: false,
      allowStatic: true,
      allowDark: true,
    };

    const result = decode({ operation: "technical_gate", sourceDigest, expectation }, Buffer.from(videoFixture.stdout));
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout.toString());
    expect(parsed.digest).toBe(sourceDigest);
    expect(typeof parsed.ok).toBe("boolean");
  });

  it("converts storyboard image into animatic video shot", () => {
    const imgFixture = Bun.spawnSync(
      ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=blue:size=64x64", "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "pipe:1"],
      { stdout: "pipe", stderr: "pipe" }
    );
    expect(imgFixture.exitCode).toBe(0);
    const sourceDigest = digest(imgFixture.stdout);

    const result = decode({
      operation: "image_to_video",
      sourceDigest,
      fps: 24,
      width: 64,
      height: 64,
      targetFrames: 24,
    }, Buffer.from(imgFixture.stdout));

    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout.toString());
    expect(parsed.sourceDigest).toBe(sourceDigest);
    expect(parsed.contentType).toBe("video/mp4");
    expect(typeof parsed.bytes).toBe("string");
    const outBytes = Buffer.from(parsed.bytes, "base64");
    expect(parsed.digest).toBe(digest(outBytes));
  });

  it("refuses a path-traversal package through the decoder protocol", () => {
    const movie = Buffer.from("cut");
    const name = Buffer.from("../film.mp4");
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(movie.length, 18);
    header.writeUInt32LE(movie.length, 22);
    header.writeUInt16LE(name.length, 26);
    const bytes = Buffer.concat([header, name, movie]);
    const result = decode({ operation: "inspect_package", sourceDigest: digest(bytes), packageExpectation: { productionId: "film", planDigest: `sha256:${"a".repeat(64)}`, expectedCutDigest: digest(movie), fps: 24, frames: 1, width: 16, height: 16, aspectRatio: "1:1" } }, bytes);
    expect(result.exitCode).not.toBe(0);
  });
});
