import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type { Storage } from "@google-cloud/storage";
import type { ArtifactDigest } from "../../core/src/domain.ts";
import type { StoredArtifact } from "../../core/src/ports.ts";
import { signHostedProviderArtifact } from "./hosted-provider-assets.ts";

function fixture(bytes = Buffer.from("provider reference pixels")) {
 const hex = createHash("sha256").update(bytes).digest("hex");
 const artifact: Pick<StoredArtifact, "digest" | "bytes" | "mediaType"> = { digest: `sha256:${hex}` as ArtifactDigest, bytes: bytes.length, mediaType: "image/png" };
 const seen: { bucket: string; path: string; generation: string | undefined; signed: unknown }[] = [];
 let source: Buffer = bytes; let generation = "42", size = bytes.length, calls = 0;
 let contentType = artifact.mediaType;
 let metadata: Record<string, string> = { digest: artifact.digest, mediaType: artifact.mediaType, bytes: String(artifact.bytes) };
 const storage = {
  bucket(bucket: string) {
   return {
    file(path: string, options?: { generation?: string }) {
     const entry = { bucket, path, generation: options?.generation, signed: undefined as unknown }; seen.push(entry);
     return {
      getMetadata: async () => [{ generation, size: String(size), contentType, metadata }],
      createReadStream: async function*() { yield source.subarray(0, 3); yield source.subarray(3); },
      getSignedUrl: async (options: unknown) => { entry.signed = options; calls++; return ["https://storage.googleapis.com/private-signed"]; },
     };
    }
   };
  }
 } as unknown as Storage;
 return { artifact, hex, storage, seen, signedCalls: () => calls, setSource: (value: Buffer) => { source = value; }, setSize: (value: number) => { size = value; }, setGeneration: (value: string) => { generation = value; }, setContentType: (value: string) => { contentType = value; }, setMetadata: (value: Record<string, string>) => { metadata = value; } };
}
describe("hosted provider artifact signing", () => {
 test("signs only the verified v2 content address with the exact GCS generation", async () => {
  const f = fixture(); let fences = 0;
  const result = await signHostedProviderArtifact({ artifact: f.artifact, bucket: "private-bucket", storage: f.storage, clock: () => 1000, ttlMs: 500, assertLeaseActive: () => { fences++; } });
  expect(result).toEqual({ url: "https://storage.googleapis.com/private-signed", expiresAtMs: 1500 });
  expect(f.seen).toHaveLength(2);
  expect(f.seen[0]).toMatchObject({ bucket: "private-bucket", path: `store-v2/sha256/${f.hex.slice(0, 2)}/${f.hex}` });
  expect(f.seen[1]).toMatchObject({ bucket: "private-bucket", path: `store-v2/sha256/${f.hex.slice(0, 2)}/${f.hex}`, generation: "42", signed: { version: "v4", action: "read", expires: 1500, queryParams: { generation: "42" } } });
  expect(f.signedCalls()).toBe(1); expect(fences).toBeGreaterThanOrEqual(4);
 });
 test("wrong bytes, metadata and expired lease never sign", async () => {
  const badBytes = fixture(); badBytes.setSource(Buffer.alloc(badBytes.artifact.bytes, 1));
  const args = (f: { artifact: Pick<StoredArtifact, "digest" | "bytes" | "mediaType">; storage: Storage }) => ({ artifact: f.artifact, bucket: "bucket", storage: f.storage, clock: () => 1, ttlMs: 100, assertLeaseActive: () => { } });
  await expect(signHostedProviderArtifact(args(badBytes))).rejects.toThrow("digest mismatch"); expect(badBytes.signedCalls()).toBe(0);
  const oversized = fixture(); oversized.setSource(Buffer.alloc(oversized.artifact.bytes + 1));
  await expect(signHostedProviderArtifact(args(oversized))).rejects.toThrow("size mismatch"); expect(oversized.signedCalls()).toBe(0);
  const badSize = fixture(); badSize.setSize(badSize.artifact.bytes + 1);
  await expect(signHostedProviderArtifact(args(badSize))).rejects.toThrow("metadata mismatch"); expect(badSize.signedCalls()).toBe(0);
  const badGeneration = fixture(); badGeneration.setGeneration("invalid");
  await expect(signHostedProviderArtifact(args(badGeneration))).rejects.toThrow("metadata mismatch"); expect(badGeneration.signedCalls()).toBe(0);
  const badType = fixture(); badType.setContentType("application/octet-stream");
  await expect(signHostedProviderArtifact(args(badType))).rejects.toThrow("content type mismatch"); expect(badType.signedCalls()).toBe(0);
  for (const change of ["extra", "digest", "mediaType", "bytes"] as const) {
   const bad = fixture();
   const metadata = { digest: bad.artifact.digest, mediaType: bad.artifact.mediaType, bytes: String(bad.artifact.bytes) };
   bad.setMetadata(change === "extra" ? { ...metadata, extra: "x" } : { ...metadata, [change]: "wrong" });
   await expect(signHostedProviderArtifact(args(bad))).rejects.toThrow("metadata mismatch");
   expect(bad.signedCalls()).toBe(0);
  }
  const stale = fixture();
  await expect(signHostedProviderArtifact({ ...args(stale), assertLeaseActive: () => { throw new Error("lease expired"); } })).rejects.toThrow("lease expired");
  expect(stale.seen).toHaveLength(0); expect(stale.signedCalls()).toBe(0);
 });
 test("signs a 2 MiB input from metadata without a local artifact path", async () => {
  const f = fixture(Buffer.alloc(2 * 1024 * 1024, 0x5a));
  const result = await signHostedProviderArtifact({ artifact: f.artifact, bucket: "bucket", storage: f.storage, clock: () => 1000, ttlMs: 500, assertLeaseActive: () => { } });
  expect(result.expiresAtMs).toBe(1500);
  expect(f.signedCalls()).toBe(1);
  expect(f.artifact).not.toHaveProperty("path");
 });
});
