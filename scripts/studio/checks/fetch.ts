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
 /** Also require every file of the unarmed candidates. Default false: those are fetched when present and reported when not. */
 readonly requireUnarmed?: boolean;
};

export type CheckFetchReport = {
 /** Verified files of every set that was fetched. */
 readonly files: readonly string[];
 /** Files only unarmed candidates name that could not be fetched or verified, with the reason. They never fail the fetch. */
 readonly unarmedMissing: readonly { readonly digest: string; readonly why: string }[];
};

/** Hash the file itself rather than trusting either the object metadata or a previous local copy. */
export async function verifyExample(path: string, digest: string, bytes: number): Promise<void> {
 const info = await stat(path);
 if (!info.isFile() || info.size !== bytes) throw new Error(`example size mismatch: ${digest}`);
 const hash = createHash("sha256");
 for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
 if (`sha256:${hash.digest("hex")}` !== digest) throw new Error(`example digest mismatch: ${digest}`);
}

/** Collect each file once. An armed set's files are required; a file only candidates name is optional unless `requireUnarmed`. */
function namedFiles(sets: readonly CheckSet[], requireUnarmed: boolean): Map<string, { bytes: number; required: boolean }> {
 const files = new Map<string, { bytes: number; required: boolean }>();
 for (const { manifest, armed } of sets) for (const control of manifest.controls) for (const file of control.subject.media) {
  const existing = files.get(file.sha256);
  if (existing !== undefined && existing.bytes !== file.bytes) throw new Error(`conflicting sizes for ${file.sha256}`);
  files.set(file.sha256, { bytes: file.bytes, required: (existing?.required ?? false) || armed || requireUnarmed });
 }
 return files;
}

async function fetchOne(options: CheckFetchOptions, driver: GcsStorageDriver, digest: string, bytes: number): Promise<string> {
 const hex = digest.slice("sha256:".length);
 const target = join(options.dir, hex);
 if (existsSync(target)) {
  await verifyExample(target, digest, bytes);
  return target;
 }
 const temporary = `${target}.${randomUUID()}.tmp`;
 try {
  const metadata = await driver.downloadToFile(options.bucket ?? "", studioChecksObjectKey(digest), temporary);
  if (metadata === null) throw new Error(`example not found: ${digest}`);
  await verifyExample(temporary, digest, bytes);
  await rename(temporary, target);
 } finally {
  await rm(temporary, { force: true });
 }
 return target;
}

export async function fetchCheckExamplesReport(options: CheckFetchOptions): Promise<CheckFetchReport> {
 const files = namedFiles(options.sets, options.requireUnarmed === true);
 if (files.size === 0) return { files: [], unarmedMissing: [] };
 if (!options.bucket) throw new Error("STUDIO_CHECKS_BUCKET is required to fetch examples");
 const driver = options.driver ?? new CloudGcsStorageDriver();
 const result: string[] = [];
 const unarmedMissing: { digest: string; why: string }[] = [];
 await mkdir(options.dir, { recursive: true });
 for (const [digest, { bytes, required }] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
  if (required) {
   result.push(await fetchOne(options, driver, digest, bytes));
   continue;
  }
  try {
   result.push(await fetchOne(options, driver, digest, bytes));
  } catch (error) {
   unarmedMissing.push({ digest, why: error instanceof Error ? error.message : String(error) });
  }
 }
 return { files: result, unarmedMissing };
}

export async function fetchCheckExamples(options: CheckFetchOptions): Promise<string[]> {
 return [...(await fetchCheckExamplesReport(options)).files];
}

/** The command's whole behaviour with its output and exit status, so a test can run it without a process or the repository. */
export async function fetchCommand(options: CheckFetchOptions): Promise<{ readonly code: number; readonly lines: readonly string[] }> {
 const lines: string[] = [];
 try {
  if (!options.sets.some((set) => set.armed)) lines.push("no armed sets");
  const report = await fetchCheckExamplesReport(options);
  lines.push(`verified ${report.files.length} example files`);
  if (report.unarmedMissing.length > 0) {
   lines.push(`${report.unarmedMissing.length} files named only by unarmed candidates are missing; they do not fail this fetch:`);
   for (const item of report.unarmedMissing) lines.push(`  ${item.digest}: ${item.why}`);
  }
  return { code: 0, lines };
 } catch (error) {
  lines.push(error instanceof Error ? error.message : String(error));
  return { code: 1, lines };
 }
}

if (import.meta.main) {
 const { values } = parseArgs({ args: process.argv.slice(2), options: { dir: { type: "string" }, "require-unarmed": { type: "boolean" } } });
 let result: { code: number; lines: readonly string[] };
 try {
  const bucket = process.env.STUDIO_CHECKS_BUCKET;
  result = await fetchCommand({ sets: loadCheckSets(), dir: resolve(values.dir ?? EXAMPLES_DIR), ...(bucket === undefined ? {} : { bucket }), requireUnarmed: values["require-unarmed"] === true });
 } catch (error) {
  result = { code: 1, lines: [error instanceof Error ? error.message : String(error)] };
 }
 for (const line of result.lines) (result.code === 0 ? console.log : console.error)(line);
 process.exitCode = result.code;
}
