import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { studioChecksObjectKey } from "../../../apps/studio/server/checks-store.ts";
import { CloudGcsStorageDriver, type GcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { EXAMPLES_DIR, loadCheckSets, type CheckSet } from "./sources.ts";

export type CheckFetchOptions = {
 readonly sets: readonly CheckSet[];
 readonly dir: string;
 readonly bucket?: string;
 readonly driver?: GcsStorageDriver;
};

/** Hash the file itself rather than trusting either the object metadata or a previous local copy. */
export async function verifyExample(path: string, digest: string, bytes: number): Promise<void> {
 const info = await stat(path);
 if (!info.isFile() || info.size !== bytes) throw new Error(`example size mismatch: ${digest}`);
 const hash = createHash("sha256");
 for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
 if (`sha256:${hash.digest("hex")}` !== digest) throw new Error(`example digest mismatch: ${digest}`);
}

export async function fetchCheckExamples(options: CheckFetchOptions): Promise<string[]> {
 const files = new Map<string, number>();
 for (const { manifest } of options.sets) for (const control of manifest.controls) for (const file of control.subject.media) {
  const existing = files.get(file.sha256);
  if (existing !== undefined && existing !== file.bytes) throw new Error(`conflicting sizes for ${file.sha256}`);
  files.set(file.sha256, file.bytes);
 }
 if (files.size === 0) return [];
 if (!options.bucket) throw new Error("STUDIO_CHECKS_BUCKET is required to fetch examples");
 const driver = options.driver ?? new CloudGcsStorageDriver();
 const result: string[] = [];
 await mkdir(options.dir, { recursive: true });
 for (const [digest, bytes] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
  const hex = digest.slice("sha256:".length);
  const target = join(options.dir, hex);
  if (existsSync(target)) {
   await verifyExample(target, digest, bytes);
  } else {
   const temporary = `${target}.${randomUUID()}.tmp`;
   try {
    const metadata = await driver.downloadToFile(options.bucket, studioChecksObjectKey(digest), temporary);
    if (metadata === null) throw new Error(`example not found: ${digest}`);
    await verifyExample(temporary, digest, bytes);
    await rename(temporary, target);
   } finally {
    await rm(temporary, { force: true });
   }
  }
  result.push(target);
 }
 return result;
}

if (import.meta.main) {
 try {
  const { values } = parseArgs({ args: process.argv.slice(2), options: { dir: { type: "string" } } });
  const sets = loadCheckSets();
  if (!sets.some((set) => set.armed)) console.log("no armed sets");
  const files = await fetchCheckExamples({ sets, dir: resolve(values.dir ?? EXAMPLES_DIR), bucket: process.env.STUDIO_CHECKS_BUCKET });
  console.log(`verified ${files.length} example files`);
 } catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
 }
}
