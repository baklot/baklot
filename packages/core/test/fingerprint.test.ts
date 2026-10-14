/**
 * Fingerprint and store tests.
 *
 * The fingerprint is the cache key for the whole engine. If any resolved input
 * can change without changing the hash, the pipeline will serve a cached
 * artifact that was made with different parameters, and no downstream check
 * will notice, because every downstream check trusts the key.
 *
 * So the test is exhaustive by construction: mutate each field in turn and
 * assert the hash moved.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digestBytes, contextDigest, generationFingerprint } from "../src/fingerprint.ts";
import type { GenerationFingerprintInput } from "../src/fingerprint.ts";
import { FileSystemArtifactStore } from "../src/store.ts";
import type { ArtifactDigest } from "../src/domain.ts";

const BASE: GenerationFingerprintInput = {
  canonVersion: "v1",
  prompt: "a red delivery van moves left to right",
  negativePrompt: "text, watermark",
  model: "custom-diffusion-v1",
  settings: { guidance: 7, style: "cinematic" },
  seed: 42,
  referenceDigests: ["sha256:ref1", "sha256:ref2"],
  frames: 150,
  fps: 30,
  width: 1920,
  height: 1080,
};

describe("generationFingerprint covers every resolved input", () => {
  const mutations: ReadonlyArray<readonly [string, Partial<GenerationFingerprintInput>]> = [
    ["canonVersion", { canonVersion: "v2" }],
    ["prompt", { prompt: "a blue sailboat" }],
    ["negativePrompt", { negativePrompt: null }],
    ["model", { model: "wan-2.5" }],
    ["settings value", { settings: { guidance: 8, style: "cinematic" } }],
    ["settings key added", { settings: { guidance: 7, style: "cinematic", extra: true } }],
    ["seed", { seed: 43 }],
    ["referenceDigests content", { referenceDigests: ["sha256:ref1", "sha256:ref3"] }],
    ["referenceDigests count", { referenceDigests: ["sha256:ref1"] }],
    ["frames", { frames: 151 }],
    ["fps", { fps: 24 }],
    ["width", { width: 1280 }],
    ["height", { height: 720 }],
  ];

  const base = generationFingerprint(BASE);

  for (const [label, patch] of mutations) {
    test(`changing ${label} changes the fingerprint`, () => {
      expect(generationFingerprint({ ...BASE, ...patch })).not.toBe(base);
    });
  }

  test("the same input twice gives the same fingerprint", () => {
    expect(generationFingerprint(BASE)).toBe(base);
  });

  test("settings key ORDER does not change the fingerprint", () => {
    // JSON.stringify preserves insertion order, so without canonicalisation two
    // callers building the same settings differently would miss the cache and
    // pay for an identical generation twice.
    const reordered = generationFingerprint({ ...BASE, settings: { style: "cinematic", guidance: 7 } });
    expect(reordered).toBe(base);
  });

  test("reference digest ORDER does not change the fingerprint", () => {
    const reordered = generationFingerprint({ ...BASE, referenceDigests: ["sha256:ref2", "sha256:ref1"] });
    expect(reordered).toBe(base);
  });

  test("one fingerprint can address many different artifact digests", () => {
    // The property that matters: generation is stochastic, so two attempts with
    // IDENTICAL resolved parameters share a fingerprint and produce different
    // bytes. Conflating the two would let one attempt's verdict approve another
    // attempt's output. The fingerprint is a cache key for the request; the
    // digest identifies the result.
    const attemptOne = digestBytes(new TextEncoder().encode("take one bytes"));
    const attemptTwo = digestBytes(new TextEncoder().encode("take two bytes"));
    expect(generationFingerprint(BASE)).toBe(generationFingerprint(BASE));
    expect(attemptOne).not.toBe(attemptTwo);
  });

  test("generationFingerprint writes nothing", () => {
    const before = readdirSync(process.cwd()).length;
    generationFingerprint(BASE);
    expect(readdirSync(process.cwd()).length).toBe(before);
  });
});

describe("contextDigest", () => {
  test("ordering of the constituent digests is significant", () => {
    // Context is an ordered window (previous shot, this shot, next shot).
    // Reordering it is a different context and must not reuse the verdict.
    const a = contextDigest({ digests: ["sha256:a", "sha256:b"], rubricIdentifier: "r1" });
    const b = contextDigest({ digests: ["sha256:b", "sha256:a"], rubricIdentifier: "r1" });
    expect(a).not.toBe(b);
  });

  test("the rubric identifier participates", () => {
    const a = contextDigest({ digests: ["sha256:a"], rubricIdentifier: "r1" });
    const b = contextDigest({ digests: ["sha256:a"], rubricIdentifier: "r2" });
    expect(a).not.toBe(b);
  });

  test("falls back to rubricVersion when rubricIdentifier is omitted", () => {
    const withVersion = contextDigest({ digests: ["sha256:a"], rubricVersion: "r1" });
    const withIdent = contextDigest({ digests: ["sha256:a"], rubricIdentifier: "r1" });
    expect(withVersion).toBe(withIdent);
  });

  test("prefers rubricIdentifier over rubricVersion when both are present", () => {
    const digest = contextDigest({ digests: ["sha256:a"], rubricIdentifier: "r1", rubricVersion: "r2" });
    const expected = contextDigest({ digests: ["sha256:a"], rubricIdentifier: "r1" });
    expect(digest).toBe(expected);
  });
});

describe("artifact store", () => {
  let dir: string;
  let store: FileSystemArtifactStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "backlot-store-"));
    store = new FileSystemArtifactStore(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("put returns a digest that verify agrees with", async () => {
    const stored = await store.put(new TextEncoder().encode("hello"), "text/plain");
    expect(await store.verify(stored.digest)).toBe(true);
  });

  test("put is content addressed: identical bytes land on one digest", async () => {
    const a = await store.put(new TextEncoder().encode("same"), "text/plain");
    const b = await store.put(new TextEncoder().encode("same"), "text/plain");
    expect(a.digest).toBe(b.digest);
  });

  test("verify returns false for a digest that was never stored", async () => {
    // Not a throw. A throw here reads as an error at the call site and can be
    // caught into a success path; false is unambiguous.
    expect(await store.verify("sha256:deadbeef" as ArtifactDigest)).toBe(false);
  });

  test("verify returns false when the bytes on disk have drifted", async () => {
    // This is the freshness guard the assembler depends on. If it cannot notice
    // a corrupted or replaced file, a stale constituent ships.
    const stored = await store.put(new TextEncoder().encode("original"), "text/plain");
    writeFileSync(stored.path, "tampered");
    expect(await store.verify(stored.digest)).toBe(false);
  });

  test("get returns null rather than throwing for a missing artifact", async () => {
    expect(await store.get("sha256:absent" as ArtifactDigest)).toBeNull();
  });

  test("concurrent puts of different bytes all land", async () => {
    // Temp names must be process-unique. A fixed .tmp collides and one writer
    // loses, which surfaces much later as a missing artifact.
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, i) => store.put(new TextEncoder().encode(`payload-${i}`), "text/plain")),
    );
    const digests = new Set(results.map((r) => r.digest));
    expect(digests.size).toBe(25);
    for (const r of results) expect(await store.verify(r.digest)).toBe(true);
  });
});
