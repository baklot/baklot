import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMediaInspector } from "../src/inspection/index.ts";

function ffmpeg(args: string[]): void {
  const result = Bun.spawnSync(["ffmpeg", "-nostdin", "-y", "-v", "error", ...args]);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

const digestOf = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

describe("media inspection", () => {
  let dir: string;
  let video: string;
  let digest: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "backlot-inspection-test-"));
    video = join(dir, "fixture.mp4");
    ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=320x180:rate=5:duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", video]);
    digest = digestOf(await readFile(video));
  });
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  it("probes and extracts the exact requested frames with source timestamps", async () => {
    const inspector = createMediaInspector(async (requested) => requested === digest ? { path: video, digest } : null);
    const metadata = await inspector.probe(digest);
    expect([metadata.width, metadata.height, metadata.sourceDigest]).toEqual([320, 180, digest]);
    const first = await inspector.frame(digest, 0);
    const fifth = await inspector.frame(digest, 5);
    expect(first.frames).toEqual([{ frame: 0, timeSeconds: 0 }]);
    expect(fifth.frames).toEqual([{ frame: 5, timeSeconds: 1 }]);
    expect(fifth.sourceDigest).toBe(digest);
    expect(fifth.digest).toBe(digestOf(fifth.bytes));
    expect(fifth.contentType).toBe("image/png");
    expect(first.digest).not.toBe(fifth.digest);
    const reference = join(dir, "reference.png");
    ffmpeg(["-i", video, "-vf", "select=eq(n\\,5),scale=1280:720:force_original_aspect_ratio=decrease", "-frames:v", "1", reference]);
    expect(fifth.bytes).toEqual(await readFile(reference));
  });

  it("extracts bounded strips and clips with a coordinate for every decoded frame", async () => {
    const inspector = createMediaInspector(async () => ({ path: video, digest }));
    const strip = await inspector.strip(digest, 1, 7, 2);
    expect(strip.frames).toEqual([1, 3, 5, 7].map((frame) => ({ frame, timeSeconds: frame / 5 })));
    expect(strip.sourceDigest).toBe(digest);
    expect(strip.digest).toBe(digestOf(strip.bytes));
    const stripPath = join(dir, "strip.png");
    const cropPath = join(dir, "crop.png");
    const reference = join(dir, "strip-reference.png");
    await writeFile(stripPath, strip.bytes);
    ffmpeg(["-i", stripPath, "-vf", "crop=320:180:640:0", "-frames:v", "1", cropPath]);
    ffmpeg(["-i", video, "-vf", "select=eq(n\\,5),scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2", "-frames:v", "1", reference]);
    expect(await readFile(cropPath)).toEqual(await readFile(reference));
    const clip = await inspector.clip(digest, 2, 4);
    expect(clip.contentType).toBe("video/mp4");
    expect(clip.sourceDigest).toBe(digest);
    expect(clip.digest).toBe(digestOf(clip.bytes));
    expect(clip.frames).toEqual([2, 3, 4].map((frame) => ({ frame, timeSeconds: frame / 5 })));
    expect(clip.clipWindow).toEqual({ startSeconds: 0.4, endSeconds: 1, hasAudio: false });
    const silent = join(dir, "silent-clip.mp4");
    await writeFile(silent, clip.bytes);
    const audio = Bun.spawnSync(["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=index", "-of", "json", silent]);
    expect(audio.exitCode).toBe(0);
    expect(JSON.parse(audio.stdout.toString()).streams).toEqual([]);
  });

  it("retains the audio from the requested frame window in sync", async () => {
    const source = join(dir, "audio-source.mp4");
    ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=320x180:rate=5:duration=2", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1", "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=1", "-filter_complex", "[1:a][2:a]concat=n=2:v=0:a=1[a]", "-map", "0:v", "-map", "[a]", "-c:v", "libx264", "-c:a", "aac", "-pix_fmt", "yuv420p", source]);
    const sourceDigest = digestOf(await readFile(source));
    const inspector = createMediaInspector(async () => ({ path: source, digest: sourceDigest }));
    const clip = await inspector.clip(sourceDigest, 5, 7);
    expect(clip.clipWindow).toEqual({ startSeconds: 1, endSeconds: 1.6, hasAudio: true });
    const output = join(dir, "audio-clip.mp4");
    const pcm = join(dir, "audio-clip.f32");
    await writeFile(output, clip.bytes);
    ffmpeg(["-i", output, "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "f32le", pcm]);
    const raw = await readFile(pcm);
    expect(raw.length).toBeGreaterThan(48000 * 0.5 * 4);
    const samples = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
    const power = (frequency: number) => {
      let re = 0, im = 0;
      for (let i = 0; i < samples.length; i++) {
        const angle = 2 * Math.PI * frequency * i / 48000;
        re += samples[i]! * Math.cos(angle);
        im += samples[i]! * Math.sin(angle);
      }
      return re * re + im * im;
    };
    expect(power(880)).toBeGreaterThan(power(440) * 10);
  });

  it("rejects playlists and external data references", async () => {
    let requests = 0;
    const server = createServer((_req, res) => { requests++; res.end("unexpected"); });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing listener address");
      const marker = join(dir, "sensitive-marker.txt");
      await writeFile(marker, "local-file-marker-never-include-in-output");
      const ftyp = Buffer.from([0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0]);
      const references = [
        `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nhttp://127.0.0.1:${address.port}/segment\n`,
        `ffconcat version 1.0\nfile '${marker}'\n`,
      ];
      for (let i = 0; i < references.length; i++) {
        for (const prefix of [Buffer.alloc(0), ftyp]) {
          const content = Buffer.concat([prefix, Buffer.from(references[i]!)]);
          const path = join(dir, `indirect-${i}-${prefix.length}.mp4`);
          await writeFile(path, content);
          const sourceDigest = digestOf(content);
          const inspector = createMediaInspector(async () => ({ path, digest: sourceDigest }));
          await expect(inspector.frame(sourceDigest, 0)).rejects.toThrow();
        }
      }
      const external = Buffer.from(await readFile(video));
      const url = external.indexOf(Buffer.from("url "));
      expect(url).toBeGreaterThan(0);
      external.writeUInt32BE(0, url + 4);
      const path = join(dir, "external-reference.mp4");
      await writeFile(path, external);
      const sourceDigest = digestOf(external);
      const inspector = createMediaInspector(async () => ({ path, digest: sourceDigest }));
      await expect(inspector.frame(sourceDigest, 0)).rejects.toThrow("External ISO-BMFF data references");
      const alias = Buffer.from(await readFile(video));
      alias.write("alis", url, "ascii");
      const aliasPath = join(dir, "alias-reference.mp4");
      await writeFile(aliasPath, alias);
      const aliasDigest = digestOf(alias);
      const aliasInspector = createMediaInspector(async () => ({ path: aliasPath, digest: aliasDigest }));
      await expect(aliasInspector.frame(aliasDigest, 0)).rejects.toThrow("External ISO-BMFF data references");
      expect(requests).toBe(0);
      expect(await readFile(marker, "utf8")).toBe("local-file-marker-never-include-in-output");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("rejects unauthorized, malformed, missing, undecodable, and out-of-range inputs", async () => {
    const inspector = createMediaInspector(async (requested) => requested === digest ? { path: video, digest } : null);
    await expect(inspector.frame("../../fixture.mp4", 0)).rejects.toThrow("Invalid source digest");
    await expect(inspector.frame(`sha256:${"0".repeat(64)}`, 0)).rejects.toThrow("not found");
    await expect(inspector.frame(digest, -1)).rejects.toThrow("Invalid frame");
    await expect(inspector.strip(digest, 2, 1, 1)).rejects.toThrow("Invalid strip");
    await expect(inspector.strip(digest, 0, 100, 1)).rejects.toThrow("limit");
    await expect(inspector.clip(digest, 0, 150)).rejects.toThrow("limit");
    await expect(inspector.frame(digest, 50)).rejects.toThrow();
    await expect(inspector.strip(digest, 8, 12, 1)).rejects.toThrow();
    await expect(inspector.clip(digest, 8, 9)).rejects.toThrow("Cannot determine exact clip timing");
    const bad = join(dir, "bad.mp4");
    await writeFile(bad, "not a video");
    const badDigest = digestOf(await readFile(bad));
    const badInspector = createMediaInspector(async () => ({ path: bad, digest: badDigest }));
    await expect(badInspector.probe(badDigest)).rejects.toThrow();
    await expect(badInspector.frame(badDigest, 0)).rejects.toThrow();
    const mismatch = createMediaInspector(async () => ({ path: video, digest: badDigest }));
    await expect(mismatch.frame(digest, 0)).rejects.toThrow("digest mismatch");
    const missing = createMediaInspector(async () => ({ path: join(dir, "missing"), digest }));
    await expect(missing.probe(digest)).rejects.toThrow("missing");
  });
});
