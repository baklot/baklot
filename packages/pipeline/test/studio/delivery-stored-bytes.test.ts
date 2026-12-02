import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { studioStoredBytesOf } from "../../src/hosted/studio/delivery/stored-bytes.ts";
import { STUDIO_MEDIA_PREFIX } from "../../src/hosted/studio/media-store.ts";

const BUCKET = "stored-bytes-bucket";
const digestOf = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const pathOf = (digest: string): string => `${STUDIO_MEDIA_PREFIX}/sha256/${digest.slice(7, 9)}/${digest.slice(7)}`;
const bytesOf = (text: string, size: number): Uint8Array => { const bytes = new Uint8Array(size); bytes.set(Buffer.from(text)); for (let i = text.length; i < size; i++) bytes[i] = (i * 31) % 251; return bytes; };

class ShortReadDriver extends MemoryGcsStorageDriver {
  short = false;
  override async downloadRange(bucket: string, path: string, range: { readonly start: number; readonly end: number }, generation: number, signal?: AbortSignal) {
    const chunk = await super.downloadRange(bucket, path, range, generation, signal);
    return this.short && chunk !== null ? chunk.subarray(0, chunk.byteLength - 1) : chunk;
  }
}

describe("stored bytes without signing", () => {
  test("stat is the object's generation and size at the media store's layout, and null for a missing or malformed digest", async () => {
    const driver = new MemoryGcsStorageDriver();
    const bytes = bytesOf("a stored master", 1000);
    const digest = digestOf(bytes);
    const { generation } = await driver.upload(BUCKET, pathOf(digest), bytes);
    const reader = studioStoredBytesOf(driver, BUCKET);
    expect(await reader.stat(digest)).toEqual({ generation: String(generation), bytes: 1000 });
    expect(await reader.stat(`sha256:${"0".repeat(64)}`)).toBeNull();
    expect(await reader.stat("sha256:not-a-digest")).toBeNull();
    expect(await reader.stat(digest.toUpperCase())).toBeNull();
    expect(await studioStoredBytesOf(driver, "another-bucket").stat(digest)).toBeNull();
  });

  test("hash is the digest of the bytes of the named generation, across several ranges", async () => {
    const driver = new MemoryGcsStorageDriver();
    const bytes = bytesOf("a master larger than one range", 8 * 1024 * 1024 + 4097);
    const digest = digestOf(bytes);
    const { generation } = await driver.upload(BUCKET, pathOf(digest), bytes);
    const reader = studioStoredBytesOf(driver, BUCKET);
    expect(await reader.hash(digest, String(generation))).toBe(digest);
    const empty = new Uint8Array(0);
    await driver.upload(BUCKET, pathOf(digestOf(empty)), empty);
    const stat = await reader.stat(digestOf(empty));
    expect(await reader.hash(digestOf(empty), stat!.generation)).toBe(digestOf(empty));
  });

  test("a rewrite to a new generation changes stat, and the old generation no longer hashes", async () => {
    const driver = new MemoryGcsStorageDriver();
    const original = bytesOf("the released bytes", 2048);
    const digest = digestOf(original);
    const first = await driver.upload(BUCKET, pathOf(digest), original);
    const reader = studioStoredBytesOf(driver, BUCKET);
    const before = await reader.stat(digest);
    const replacement = bytesOf("other bytes under the same name", 2048);
    const second = await driver.upload(BUCKET, pathOf(digest), replacement);
    const after = await reader.stat(digest);
    expect(second.generation).not.toBe(first.generation);
    expect(after?.generation).toBe(String(second.generation));
    expect(after?.generation).not.toBe(before?.generation);
    expect(await reader.hash(digest, String(first.generation))).toBeNull();
    expect(await reader.hash(digest, String(second.generation))).toBe(digestOf(replacement));
    expect(await reader.hash(digest, String(second.generation))).not.toBe(digest);
  });

  test("a missing object, a malformed generation and a short read are null", async () => {
    const driver = new ShortReadDriver();
    const bytes = bytesOf("short read", 4096);
    const digest = digestOf(bytes);
    const { generation } = await driver.upload(BUCKET, pathOf(digest), bytes);
    const reader = studioStoredBytesOf(driver, BUCKET);
    expect(await reader.hash(`sha256:${"1".repeat(64)}`, String(generation))).toBeNull();
    for (const malformed of ["", "0", "-1", "1.5", "12abc", "99999999999999999999999"]) expect(await reader.hash(digest, malformed)).toBeNull();
    expect(await reader.hash("sha256:short", String(generation))).toBeNull();
    driver.short = true;
    expect(await reader.hash(digest, String(generation))).toBeNull();
    driver.short = false;
    expect(await reader.hash(digest, String(generation))).toBe(digest);
  });
});
