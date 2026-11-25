import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateReviewSource } from "../../../packages/core/src/studio/review-media.ts";
import { encodePng } from "../proof/fixtures/png.ts";
import { isGreenGround, isMagentaGround, makeReviewFixture, type ReviewFixture, type ReviewFixtureVersion } from "../proof/fixtures/review-media.ts";

const WIDTH = 320, HEIGHT = 180, FRAME_BYTES = WIDTH * HEIGHT * 3 / 2;
const FRAMES = [0, 1, 14, 15, 16, 59, 60, 75, 119, 120, 179];

function command(executable: string, args: string[]): Buffer {
  const result = spawnSync(executable, args, { maxBuffer: 32 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`${executable} failed: ${result.error?.message ?? result.stderr.toString("utf8")}`);
  return result.stdout;
}

function probe(path: string): { streams: Array<{ codec_type: string; width?: number; height?: number; r_frame_rate?: string; avg_frame_rate?: string; nb_read_frames?: string; has_b_frames?: number; sample_rate?: string }> } {
  return JSON.parse(command("ffprobe", ["-v", "error", "-count_frames", "-show_entries", "stream=codec_type,width,height,r_frame_rate,avg_frame_rate,nb_read_frames,has_b_frames,sample_rate", "-of", "json", path]).toString("utf8"));
}

function intensity(samples: Buffer, frequency: number, startSecond: number): number {
  const rate = 48000, count = 12000, start = startSecond * rate;
  let sin = 0, cos = 0;
  for (let index = 0; index < count; index++) {
    const sample = samples.readFloatLE((start + index) * 4);
    const angle = 2 * Math.PI * frequency * index / rate;
    sin += sample * Math.sin(angle);
    cos += sample * Math.cos(angle);
  }
  return Math.hypot(sin, cos) / count;
}

describe("review proof fixtures", () => {
  let dir: string;
  let fixture: ReviewFixture;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "studio-review-fixture-"));
    fixture = await makeReviewFixture(dir);
  }, 120_000);
  afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

  test("programs have 180 frames at 30 fps, 320 by 180 and 48 kHz sound", () => {
    for (const version of fixture.versions) {
      const streams = probe(version.path).streams;
      const video = streams.find((stream) => stream.codec_type === "video");
      const audio = streams.find((stream) => stream.codec_type === "audio");
      expect(video).toBeDefined();
      expect(video!.width).toBe(WIDTH);
      expect(video!.height).toBe(HEIGHT);
      expect(video!.r_frame_rate).toBe("30/1");
      expect(video!.avg_frame_rate).toBe("30/1");
      expect(video!.nb_read_frames).toBe("180");
      expect(video!.has_b_frames).toBeGreaterThan(0);
      expect(audio?.sample_rate).toBe("48000");
    }
  });

  test("decoded frames encode the counter and each item's background", () => {
    for (const version of fixture.versions) {
      const frames = command("ffmpeg", ["-nostdin", "-v", "error", "-i", version.path, "-map", "0:v:0", "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1"]);
      expect(frames.length).toBe(180 * FRAME_BYTES);
      for (const frame of FRAMES) {
        const start = frame * FRAME_BYTES;
        const luma = frames[start + 90 * WIDTH + 160]!;
        expect(Math.abs(luma - (16 + 3 * (frame % 64)))).toBeLessThanOrEqual(3);
        expect(Math.abs(frames[start + 32 * WIDTH + 32]! - 16)).toBeLessThanOrEqual(3);
        const chromaAt = 16 * (WIDTH / 2) + 16;
        const cb = frames[start + WIDTH * HEIGHT + chromaAt]!;
        const cr = frames[start + WIDTH * HEIGHT + WIDTH * HEIGHT / 4 + chromaAt]!;
        const expected = frame < 60 ? [90, 240] : frame < 120 ? (version.version === 1 ? [54, 34] : [200, 200]) : [240, 110];
        expect(Math.abs(cb - expected[0]!)).toBeLessThanOrEqual(3);
        expect(Math.abs(cr - expected[1]!)).toBeLessThanOrEqual(3);
      }
    }
  });

  test("decoded sound changes pitch with each item", () => {
    for (const version of fixture.versions) {
      const samples = command("ffmpeg", ["-nostdin", "-v", "error", "-i", version.path, "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1"]);
      for (const [index, frequency] of [440, 554, 659].entries()) {
        const wanted = intensity(samples, frequency, index * 2 + 1);
        expect(wanted).toBeGreaterThan(0.2);
        for (const other of [440, 554, 659].filter((candidate) => candidate !== frequency)) {
          expect(wanted).toBeGreaterThan(intensity(samples, other, index * 2 + 1) * 5);
        }
      }
    }
  });

  test("a ground is read by its dominant channels: each version's decoded ground past the cut, and never the red before it", () => {
    // The picture at (20, 20) of a decoded frame, which is the ground: the box that carries the counter is at x 128 to 191.
    const ground = (version: ReviewFixtureVersion, frame: number): number[] => {
      const rgb = command("ffmpeg", ["-nostdin", "-v", "error", "-i", version.path, "-vf", `select=eq(n\\,${frame})`, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"]);
      const at = (20 * WIDTH + 20) * 3;
      return [rgb[at]!, rgb[at + 1]!, rgb[at + 2]!];
    };
    const read = (frames: readonly number[]) => fixture.versions.map((version) => frames.map((frame) => ({ frame, rgb: ground(version, frame) })));
    const [first, second] = read([0, 30, 59, 60, 90, 119]);
    const reading = (grounds: readonly { frame: number; rgb: number[] }[]) =>
      grounds.map(({ frame, rgb }) => ({ frame, magenta: isMagentaGround(rgb), green: isGreenGround(rgb) }));
    // Past the cut each version's picture is its own ground and not the other's.
    expect(reading(second!.slice(3))).toEqual([60, 90, 119].map((frame) => ({ frame, magenta: true, green: false })));
    expect(reading(first!.slice(3))).toEqual([60, 90, 119].map((frame) => ({ frame, magenta: false, green: true })));
    // Before the cut both versions are red, which is neither ground: a picture sampled there fails either side of a side by side.
    for (const before of [first!, second!]) {
      expect(reading(before.slice(0, 3))).toEqual([0, 30, 59].map((frame) => ({ frame, magenta: false, green: false })));
    }
    // The values a browser reads, by BT.601 in limited range as the CI browser decodes them and by BT.709, and what no ground is.
    expect([[115, 0, 144], [129, 0, 152]].map((rgb) => [isMagentaGround(rgb), isGreenGround(rgb)])).toEqual([[true, false], [true, false]]);
    expect([[0, 105, 0], [0, 66, 0]].map((rgb) => [isMagentaGround(rgb), isGreenGround(rgb)])).toEqual([[false, true], [false, true]]);
    // Samples with one channel short of the others, and the margin itself: a strong red beside a green, or a strong blue beside one, is not version 1's ground.
    const neither = [[178, 0, 0], [201, 0, 0], [0, 0, 0], [16, 16, 16], [0, 0, 144], [115, 0, 0], [0, 40, 0], [150, 100, 0], [0, 100, 150], []];
    expect(neither.map((rgb) => [isMagentaGround(rgb), isGreenGround(rgb)])).toEqual(neither.map(() => [false, false]));
  });

  test("sources bind the actual program digests and carry two shots, their lines and one join at the cut", async () => {
    expect(fixture.versions[0].digest).not.toBe(fixture.versions[1].digest);
    for (const version of fixture.versions) {
      expect(version.bytes).toEqual(await readFile(version.path));
      expect(version.digest).toBe(`sha256:${createHash("sha256").update(version.bytes).digest("hex")}`);
      const source = version.source("studio-example");
      expect(validateReviewSource(source).valid).toBe(true);
      const spans = [{ start: 0, duration: 60 }, { start: 60, duration: 120 }];
      expect(source).toEqual({
        schemaVersion: 1, productionId: "studio-example", stageId: "animatic", version: version.version,
        label: `Version ${version.version}`, title: "The cut", rate: 30, frames: 180,
        programs: [{ key: "DEFAULT_MEDIA", digest: version.digest, mediaType: "video/mp4" }],
        tracks: [
          { id: "V1", kind: "Video", label: "Picture", items: ["SH001", "SH002"].map((label, index) => ({ id: label, label, description: null, ...spans[index]!, source: null })) },
          { id: "A1", kind: "Audio", label: "Narration", items: [1, 2].map((number, index) => ({ id: `line-${number}`, label: `Line ${number}`, description: null, ...spans[index]!, source: null })) },
        ],
        markers: ["First line", "Second line"].flatMap((text, index) => [
          { kind: "line", id: `line-${index + 1}`, label: `Line ${index + 1}`, text, ...spans[index]! },
          { kind: "caption", id: `caption-${index + 1}`, label: `Caption ${index + 1}`, text, ...spans[index]! },
        ]),
        joins: [{ at: 60, before: "SH001", after: "SH002", label: "SH001 to SH002" }],
      });
      expect(version.source("studio-other").productionId).toBe("studio-other");
    }
  });

  test("still decodes to a grey ground with an opaque white square", async () => {
    expect(fixture.still.bytes).toEqual(await readFile(fixture.still.path));
    expect(fixture.still.digest).toBe(`sha256:${createHash("sha256").update(fixture.still.bytes).digest("hex")}`);
    const image = probe(fixture.still.path).streams.find((stream) => stream.codec_type === "video");
    expect([image?.width, image?.height]).toEqual([WIDTH, HEIGHT]);
    const pixels = command("ffmpeg", ["-nostdin", "-v", "error", "-i", fixture.still.path, "-frames:v", "1", "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1"]);
    expect(pixels.length).toBe(WIDTH * HEIGHT * 4);
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        const level = x >= 128 && x <= 191 && y >= 58 && y <= 121 ? 255 : 128;
        const at = (y * WIDTH + x) * 4;
        if (pixels[at] !== level || pixels[at + 1] !== level || pixels[at + 2] !== level || pixels[at + 3] !== 255) {
          throw new Error(`Unexpected still pixel at ${x},${y}`);
        }
      }
    }
  });

  test("PNG encoder preserves RGBA and rejects mismatched dimensions", async () => {
    const pixels = Uint8Array.from([255, 0, 10, 0, 4, 5, 6, 127, 7, 8, 9, 255, 0, 255, 0, 42]);
    const path = join(dir, "rgba.png");
    await writeFile(path, encodePng(2, 2, pixels));
    const decoded = command("ffmpeg", ["-nostdin", "-v", "error", "-i", path, "-frames:v", "1", "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1"]);
    expect(decoded).toEqual(Buffer.from(pixels));
    expect(() => encodePng(2, 3, pixels)).toThrow("PNG dimensions do not match RGBA pixels");
    expect(() => encodePng(0, 2, pixels)).toThrow("PNG dimensions do not match RGBA pixels");
  });
});
