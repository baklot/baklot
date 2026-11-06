import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IsolatedMediaClient } from "../src/isolated-media.ts";
import type { ArtifactDigest } from "../../core/src/domain.ts";
import type { ArtifactStore, StoredArtifact, TechnicalExpectation } from "../../core/src/ports.ts";

const digest = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;

class MemoryTestStore implements ArtifactStore {
  private readonly items = new Map<string, { bytes: Buffer; mediaType: string; path: string }>();

  constructor(private readonly dir: string) { }

  async put(source: Uint8Array | string, mediaType: string): Promise<StoredArtifact> {
    const bytes = typeof source === "string" ? await readFile(source) : Buffer.from(source);
    const d = digest(bytes);
    const p = join(this.dir, d.replace("sha256:", ""));
    await writeFile(p, bytes);
    this.items.set(d, { bytes, mediaType, path: p });
    return { digest: d, path: p, bytes: bytes.length, mediaType };
  }

  async get(d: ArtifactDigest): Promise<StoredArtifact | null> {
    const item = this.items.get(d);
    if (!item) return null;
    return { digest: d, path: item.path, bytes: item.bytes.length, mediaType: item.mediaType };
  }

  async verify(d: ArtifactDigest): Promise<boolean> {
    return this.items.has(d);
  }
}

describe("IsolatedMediaClient", () => {
  it("routes audio probing to isolated runner and checks digest", async () => {
    const dir = await mkdtemp(join(tmpdir(), "test-store-"));
    try {
      const store = new MemoryTestStore(dir);
      const audioBytes = Buffer.from("fake-audio-bytes");
      const stored = await store.put(audioBytes, "audio/mp3");

      let receivedOp = "";
      const client = new IsolatedMediaClient(store, {
        localRunner: async (op, metadata, bytes) => {
          receivedOp = op;
          expect(bytes).toEqual(audioBytes);
          return Buffer.from(JSON.stringify({ sourceDigest: stored.digest, durationSeconds: 42.5 }));
        },
      });

      const duration = await client.probeAudio(stored.digest);
      expect(duration).toBe(42.5);
      expect(receivedOp).toBe("probe_audio");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("routes technical inspection to isolated runner and preserves report", async () => {
    const dir = await mkdtemp(join(tmpdir(), "test-store-"));
    try {
      const store = new MemoryTestStore(dir);
      const videoBytes = Buffer.from("fake-video-bytes");
      const stored = await store.put(videoBytes, "video/mp4");

      const client = new IsolatedMediaClient(store, {
        localRunner: async (op, metadata, bytes) => {
          expect(op).toBe("technical_gate");
          expect(bytes).toEqual(videoBytes);
          return Buffer.from(
            JSON.stringify({
              ok: true,
              digest: stored.digest,
              durationFrames: 24,
              fps: 24,
              width: 1280,
              height: 720,
              hasAudio: false,
              meanLuma: 0.5,
              loudness: null,
              failures: [],
            })
          );
        },
      });

      const gate = client.technicalGate(store);
      const report = await gate.inspect(stored.digest, {
        frames: 24,
        fps: 24,
        width: 1280,
        height: 720,
        requireAudio: false,
        allowStatic: false,
        allowDark: false,
      });

      expect(report.ok).toBe(true);
      expect(report.digest).toBe(stored.digest);
      expect(report.durationFrames).toBe(24);
      expect(report.width).toBe(1280);
      expect(report.failures).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("converts image to video in isolated runner and verifies returned digest", async () => {
    const dir = await mkdtemp(join(tmpdir(), "test-store-"));
    try {
      const store = new MemoryTestStore(dir);
      const imgBytes = Buffer.from("fake-image-bytes");
      const stored = await store.put(imgBytes, "image/png");

      const generatedVideoBytes = Buffer.from("fake-generated-video-mp4");
      const expectedDigest = digest(generatedVideoBytes);

      const client = new IsolatedMediaClient(store, {
        localRunner: async (op, metadata, bytes) => {
          expect(op).toBe("image_to_video");
          return Buffer.from(
            JSON.stringify({
              sourceDigest: stored.digest,
              digest: expectedDigest,
              contentType: "video/mp4",
              bytes: generatedVideoBytes.toString("base64"),
            })
          );
        },
      });

      const outDigest = await client.imageToVideo({
        sourceDigest: stored.digest,
        frames: 24,
        fps: 24,
        width: 1280,
        height: 720,
      });

      expect(outDigest).toBe(expectedDigest);
      const storedVideo = await store.get(outDigest);
      expect(storedVideo).not.toBeNull();
      expect(storedVideo?.digest).toBe(expectedDigest);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("generates contact sheet PNG and index via isolated runner", async () => {
    const dir = await mkdtemp(join(tmpdir(), "test-store-"));
    try {
      const store = new MemoryTestStore(dir);
      const img1 = await store.put(Buffer.from("shot1-pixels"), "image/png");
      const img2 = await store.put(Buffer.from("shot2-pixels"), "image/png");

      const fakeSheetPng = Buffer.from("fake-contact-sheet-png");
      const expectedSheetDigest = digest(fakeSheetPng);

      const client = new IsolatedMediaClient(store, {
        localRunner: async (op, metadata, bytes) => {
          expect(op).toBe("contact_sheet");
          const parsed = JSON.parse(bytes.toString("utf8")) as { images: Array<{ digest: string }> };
          expect(parsed.images.length).toBe(2);
          const meta = metadata as { sourceDigest: string; items: Array<{ shotId: string }> };
          return Buffer.from(
            JSON.stringify({
              sourceDigest: meta.sourceDigest,
              digest: expectedSheetDigest,
              contentType: "image/png",
              bytes: fakeSheetPng.toString("base64"),
              index: [
                { shotId: "shot_1", sceneId: "scene_1", ordinal: 0, digest: img1.digest, tileIndex: 0 },
                { shotId: "shot_2", sceneId: "scene_1", ordinal: 1, digest: img2.digest, tileIndex: 1 },
              ],
            })
          );
        },
      });

      const result = await client.contactSheet({
        items: [
          { shotId: "shot_1", sceneId: "scene_1", ordinal: 0, digest: img1.digest },
          { shotId: "shot_2", sceneId: "scene_1", ordinal: 1, digest: img2.digest },
        ],
      });

      expect(result.pngDigest).toBe(expectedSheetDigest);
      expect(result.index.length).toBe(2);
      const storedSheet = await store.get(result.pngDigest);
      expect(storedSheet).not.toBeNull();
      const storedIndex = await store.get(result.indexDigest);
      expect(storedIndex).not.toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects altered contact-sheet index bindings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "test-store-"));
    try {
      const store = new MemoryTestStore(dir);
      const image = await store.put(Buffer.from("study"), "image/png");
      const item = { shotId: "shot_1", sceneId: "scene_1", ordinal: 0, digest: image.digest };
      for (const [field, value] of [["tileIndex", 1], ["shotId", "other"], ["sceneId", "other"], ["ordinal", 1], ["digest", digest(Buffer.from("other"))]] as const) {
        const client = new IsolatedMediaClient(store, {
          localRunner: async (_op, metadata) => {
            const { sourceDigest } = metadata as { sourceDigest: string };
            const bytes = Buffer.from("sheet");
            return Buffer.from(JSON.stringify({
              sourceDigest,
              digest: digest(bytes),
              contentType: "image/png",
              bytes: bytes.toString("base64"),
              index: [{ ...item, tileIndex: 0, [field]: value }],
            }));
          },
        });
        await expect(client.contactSheet({ items: [item] })).rejects.toThrow(`${field} mismatch`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses package inspection before invoking a decoder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "test-store-"));
    try {
      const store = new MemoryTestStore(dir);
      let invoked = false;
      const client = new IsolatedMediaClient(store, {
        localRunner: async () => { invoked = true; return Buffer.from("{}"); },
      });
      const value = digest(Buffer.from("package"));
      await expect(client.inspectPackage({ packageDigest: value, expectedCutDigest: value }))
        .rejects.toThrow("Package inspection unavailable");
      expect(invoked).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses in-process Remotion assembly when unconfigured", async () => {
    const dir = await mkdtemp(join(tmpdir(), "test-store-"));
    try {
      const store = new MemoryTestStore(dir);
      const client = new IsolatedMediaClient(store);
      const assembler = client.assembler(store);

      expect(
        assembler.assemble({
          productionId: "test-prod",
          shots: [],
          narration: [],
          music: null,
          captionsDigest: null,
          fps: 24,
          width: 1280,
          height: 720,
        })
      ).rejects.toThrow("In-process Remotion assembly is strictly refused");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("delegates to assembleRunner when configured", async () => {
    const dir = await mkdtemp(join(tmpdir(), "test-store-"));
    try {
      const store = new MemoryTestStore(dir);
      const client = new IsolatedMediaClient(store, {
        assembleRunner: async (req, st) => {
          return {
            kind: "rendered",
            digest: "sha256:1111111111111111111111111111111111111111111111111111111111111111" as ArtifactDigest,
            frames: 24,
            speech: [],
            shotBoundaries: [0, 24],
            cadence: { establishFrames: 0, resolveFrames: 24 },
          };
        },
      });
      const assembler = client.assembler(store);

      const outcome = await assembler.assemble({
        productionId: "test-prod",
        shots: [],
        narration: [],
        music: null,
        captionsDigest: null,
        fps: 24,
        width: 1280,
        height: 720,
      });

      expect(outcome.kind).toBe("rendered");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
