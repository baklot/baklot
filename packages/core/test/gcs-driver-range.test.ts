import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Storage } from "@google-cloud/storage";
import { CloudGcsStorageDriver, FileSystemGcsStorageDriver, MemoryGcsStorageDriver } from "../src/gcs-driver.ts";

const bucket = "media-test";
const text = (bytes: Uint8Array | null) => bytes === null ? null : Buffer.from(bytes).toString("utf8");

describe("generation-pinned GCS ranges", () => {
  test("memory ranges are inclusive, copied, and absent after replacement or deletion", async () => {
    const driver = new MemoryGcsStorageDriver();
    const first = await driver.upload(bucket, "object", "abcdef");
    const slice = await driver.downloadRange(bucket, "object", { start: 1, end: 3 }, first.generation);
    expect(text(slice)).toBe("bcd");
    slice![0] = 0;
    expect(text(await driver.downloadRange(bucket, "object", { start: 1, end: 3 }, first.generation))).toBe("bcd");
    await expect(driver.downloadRange(bucket, "object", { start: 4, end: 6 }, first.generation)).rejects.toThrow(RangeError);
    const replacement = await driver.upload(bucket, "object", "ABCDEF");
    expect(await driver.downloadRange(bucket, "object", { start: 1, end: 3 }, first.generation)).toBeNull();
    expect(text(await driver.downloadRange(bucket, "object", { start: 1, end: 3 }, replacement.generation))).toBe("BCD");
    await driver.delete(bucket, "object");
    expect(await driver.downloadRange(bucket, "object", { start: 0, end: 0 }, replacement.generation)).toBeNull();
  });

  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  test("filesystem generations track each object across instances and external replacements", async () => {
    dir = await mkdtemp(join(tmpdir(), "gcs-range-"));
    const driver = new FileSystemGcsStorageDriver(dir);
    const first = await driver.upload(bucket, "object", "abcdef");
    await driver.upload(bucket, "unrelated", "other");
    expect((await driver.stat(bucket, "object"))?.generation).toBe(first.generation);
    expect(text(await driver.downloadRange(bucket, "object", { start: 1, end: 3 }, first.generation))).toBe("bcd");
    const secondClient = new FileSystemGcsStorageDriver(dir);
    expect((await secondClient.stat(bucket, "object"))?.generation).toBe(first.generation);
    await expect(driver.downloadRange(bucket, "object", { start: 0, end: 6 }, first.generation)).rejects.toThrow(RangeError);
    await writeFile(join(dir, bucket, "object"), "ABCDEF");
    expect(await driver.downloadRange(bucket, "object", { start: 0, end: 2 }, first.generation)).toBeNull();
    const replacement = await secondClient.stat(bucket, "object");
    expect(replacement?.generation).not.toBe(first.generation);
    expect(text(await secondClient.downloadRange(bucket, "object", { start: 0, end: 2 }, replacement!.generation))).toBe("ABC");
    await driver.delete(bucket, "object");
    expect(await secondClient.downloadRange(bucket, "object", { start: 0, end: 0 }, replacement!.generation)).toBeNull();
  });

  test("cloud ranges send the generation and inclusive bounds, treating missing versions as absent", async () => {
    let failure: unknown = null;
    const calls: unknown[] = [];
    const storage = {
      bucket(name: string) {
        return {
          file(objectPath: string, options: unknown) {
            calls.push({ name, objectPath, options });
            return {
              async download(range: unknown) {
                calls.push(range);
                if (failure) throw failure;
                return [Buffer.from("bcd")];
              }
            };
          }
        };
      },
    } as unknown as Storage;
    const driver = new CloudGcsStorageDriver(storage);
    expect(text(await driver.downloadRange(bucket, "/object", { start: 1, end: 3 }, 17))).toBe("bcd");
    expect(calls).toEqual([
      { name: bucket, objectPath: "object", options: { generation: 17 } },
      { start: 1, end: 3 },
    ]);
    for (const code of [404, "404", 412, "412"]) {
      failure = { code };
      expect(await driver.downloadRange(bucket, "object", { start: 0, end: 0 }, 17)).toBeNull();
    }
    failure = { code: 403 };
    await expect(driver.downloadRange(bucket, "object", { start: 0, end: 0 }, 17)).rejects.toEqual({ code: 403 });
  });
});
