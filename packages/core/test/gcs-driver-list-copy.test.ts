import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Storage } from "@google-cloud/storage";
import { CloudGcsStorageDriver, FileSystemGcsStorageDriver, GcsPreconditionError, MemoryGcsStorageDriver, type GcsStorageDriver } from "../src/gcs-driver.ts";

const bucket = "staging-test";

describe("bounded GCS listing", () => {
  let directory: string | undefined;
  afterEach(async () => { if (directory) await rm(directory, { recursive: true, force: true }); directory = undefined; });

  test("memory listing is scoped, byte-ordered, bounded and strictly after the cursor", async () => {
    const driver = new MemoryGcsStorageDriver();
    const c = await driver.upload(bucket, "review-staging/a/c", "c");
    const a = await driver.upload(bucket, "review-staging/a/a", "a");
    const b = await driver.upload(bucket, "review-staging/a/b", "b");
    await driver.upload(bucket, "store-v2/sha256/shared", "shared");
    await driver.upload("other-bucket", "review-staging/a/other", "other");
    expect(await driver.list(bucket, { prefix: "review-staging/", limit: 2 })).toEqual([
      { name: "review-staging/a/a", generation: a.generation }, { name: "review-staging/a/b", generation: b.generation },
    ]);
    expect(await driver.list(bucket, { prefix: "review-staging/", startAfter: "review-staging/a/b", limit: 2 })).toEqual([
      { name: "review-staging/a/c", generation: c.generation },
    ]);
    expect(await driver.list(bucket, { prefix: "review-staging/", startAfter: "review-staging/a/c", limit: 2 })).toEqual([]);
    await expect(driver.list(bucket, { prefix: "review-staging/", limit: 0 })).rejects.toThrow(RangeError);
    await expect(driver.list(bucket, { prefix: "review-staging/", limit: 1001 })).rejects.toThrow(RangeError);
  });

  test("filesystem exposes no listing capability and keeps normal file reads and writes", async () => {
    directory = await mkdtemp(join(tmpdir(), "gcs-list-"));
    const driver: GcsStorageDriver = new FileSystemGcsStorageDriver(directory);
    expect(driver.list).toBeUndefined();
    await driver.upload(bucket, "review-staging/a", "content");
    expect(Buffer.from((await driver.download(bucket, "review-staging/a"))!.bytes).toString()).toBe("content");
  });

  test("cloud listing excludes an inclusive cursor and follows a bounded next page", async () => {
    const calls: Record<string, unknown>[] = [];
    const storage = {
      bucket() {
        return {
          async getFiles(options: Record<string, unknown>) {
            calls.push(options);
            if (!options.pageToken) return [[
              { name: "review-staging/a", metadata: { generation: "7" } },
              { name: "review-staging/b", metadata: { generation: "8" } },
            ], { pageToken: "next" }];
            return [[{ name: "review-staging/c", metadata: { generation: "9" } }], {}];
          },
        };
      },
    } as unknown as Storage;
    const driver = new CloudGcsStorageDriver(storage);
    expect(await driver.list(bucket, { prefix: "review-staging/", startAfter: "review-staging/a", limit: 2 })).toEqual([
      { name: "review-staging/b", generation: 8 }, { name: "review-staging/c", generation: 9 },
    ]);
    expect(calls).toEqual([
      { prefix: "review-staging/", autoPaginate: false, maxResults: 3, startOffset: "review-staging/a" },
      { prefix: "review-staging/", autoPaginate: false, maxResults: 3, startOffset: "review-staging/a", pageToken: "next" },
    ]);
  });

  test("cloud listing refuses a repeated continuation instead of looping or claiming completion", async () => {
    let calls = 0;
    const storage = { bucket() { return { async getFiles() { calls++; return [[], { pageToken: "same" }]; } }; } } as unknown as Storage;
    const driver = new CloudGcsStorageDriver(storage);
    await expect(driver.list(bucket, { prefix: "review-staging/", limit: 1 })).rejects.toThrow("Object listing did not advance");
    expect(calls).toBe(2);
  });

  test("cloud listing refuses generation tokens that cannot be represented exactly", async () => {
    const storage = { bucket() { return { async getFiles() { return [[{ name: "review-staging/a", metadata: { generation: "9007199254740993" } }], {}]; } }; } } as unknown as Storage;
    const driver = new CloudGcsStorageDriver(storage);
    await expect(driver.list(bucket, { prefix: "review-staging/", limit: 1 })).rejects.toBeInstanceOf(GcsPreconditionError);
  });
});
