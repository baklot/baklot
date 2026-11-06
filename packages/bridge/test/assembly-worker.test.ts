import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { EphemeralScopedStore } from "../assembly-worker/assemble.ts";
import { FramedMediaStreamParser, writeFramedMediaStream } from "../src/media-framing.ts";
import type { ArtifactDigest } from "../../core/src/domain.ts";

const digest = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;

describe("assembly constituent transport", () => {
 it("preserves verified received paths and declared media types; outputs are read from the store", async () => {
  const dir = await mkdtemp(join(tmpdir(), "assembly-transport-"));
  try {
   const input = join(dir, "input"); const output = join(dir, "output"); await mkdir(input); await mkdir(output);
   const video = Buffer.from("video source"), audio = Buffer.from("audio source");
   const videoPath = join(dir, "v"), audioPath = join(dir, "a"); await writeFile(videoPath, video); await writeFile(audioPath, audio);
   const descriptors = [{ digest: digest(video), size: video.length, mediaType: "video/mp4" }, { digest: digest(audio), size: audio.length, mediaType: "audio/mpeg" }];
   const chunks: Buffer[] = [];
   const sink = new Writable({ write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); } });
   await writeFramedMediaStream([{ ...descriptors[0]!, path: videoPath }, { ...descriptors[1]!, path: audioPath }], sink);
   const paths = await new FramedMediaStreamParser(Readable.from([Buffer.concat(chunks)])).readFiles(input, 2);
   const store = new EphemeralScopedStore(output); await store.addInputs(descriptors, paths);
   const gotVideo = await store.get(descriptors[0]!.digest), gotAudio = await store.get(descriptors[1]!.digest);
   expect(gotVideo?.path).toBe(paths.get(descriptors[0]!.digest));
   expect(gotVideo?.mediaType).toBe("video/mp4"); expect(gotAudio?.mediaType).toBe("audio/mpeg");
   expect(await readFile(gotAudio!.path)).toEqual(audio);
   const cut = await store.put(Buffer.from("rendered cut"), "video/mp4");
   const archive = await store.put(Buffer.from("timeline archive"), "application/zip");
   expect((await store.get(cut.digest))?.path).toBe(cut.path);
   expect((await store.get(archive.digest))?.mediaType).toBe("application/zip");
   expect(await store.verify(cut.digest)).toBe(true);
   expect((await stat(cut.path)).isFile()).toBe(true);
  } finally { await rm(dir, { recursive: true, force: true }); }
 });
 it("rejects incorrect descriptor sizes, unknown types and missing framed inputs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "assembly-descriptor-"));
  try {
   const path = join(dir, "input"); const bytes = Buffer.from("video"); await writeFile(path, bytes);
   const hash = digest(bytes), paths = new Map([[hash, path]]);
   await expect(new EphemeralScopedStore(dir).addInputs([{ digest: hash, size: bytes.length + 1, mediaType: "video/mp4" }], paths)).rejects.toThrow("integrity");
   await expect(new EphemeralScopedStore(dir).addInputs([{ digest: hash, size: bytes.length, mediaType: "application/octet-stream" }], paths)).rejects.toThrow("descriptor");
   await expect(new EphemeralScopedStore(dir).addInputs([{ digest: hash, size: bytes.length, mediaType: "video/mp4" }], new Map())).rejects.toThrow("count");
  } finally { await rm(dir, { recursive: true, force: true }); }
 });
});
