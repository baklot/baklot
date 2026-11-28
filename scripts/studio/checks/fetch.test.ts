import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStudioChecksStore, studioChecksObjectKey } from "../../../apps/studio/server/checks-store.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { MemoryGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { mediaControlsSchema } from "../../../packages/core/src/studio/media-controls.ts";
import { REPO_ROOT } from "../gate-release.ts";
import { fetchCheckExamples, fetchCommand } from "./fetch.ts";
import type { CheckSet } from "./sources.ts";

const root = mkdtempSync(join(tmpdir(), "studio-checks-fetch-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const manifest = mediaControlsSchema.parse(JSON.parse(readFileSync(join(REPO_ROOT, "manifests/studio-controls/media/still-decode-dimensions.image.json"), "utf8")));
const first = manifest.controls[0];
if (first === undefined) throw new Error("missing still control");
const bytes = Buffer.from("verified example");
const sha256 = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const file = { role: "still", sha256, bytes: bytes.length, mediaType: "image/png" };
const set: CheckSet = { armed: true, checks: [first.check], manifest: { ...manifest, controls: [{ ...first, subject: { ...first.subject, media: [file] } }] } };
const hex = sha256.slice("sha256:".length);
const object = studioChecksObjectKey(sha256);

describe("checks example fetch", () => {
 test("fetches and verifies a named file, without fetching it twice", async () => {
  const driver = new MemoryGcsStorageDriver();
  await driver.upload("checks", object, bytes);
  const dir = join(root, "valid");
  const options = { sets: [set, { ...set, armed: false }], dir, bucket: "checks", driver };
  expect(await fetchCheckExamples(options)).toEqual([join(dir, hex)]);
  expect(readFileSync(join(dir, hex))).toEqual(bytes);
  expect(await fetchCheckExamples(options)).toEqual([join(dir, hex)]);
 });
 test("an unarmed candidate with missing bytes is reported and never fails the fetch; an armed set's missing byte does", async () => {
  const other = Buffer.from("an unarmed candidate whose bytes were never uploaded");
  const otherFile = { role: "still", sha256: `sha256:${createHash("sha256").update(other).digest("hex")}`, bytes: other.length, mediaType: "image/png" };
  const candidate: CheckSet = { armed: false, checks: [first.check], manifest: { ...manifest, instrument: "container-facts-ffprobe", controls: [{ ...first, subject: { ...first.subject, media: [otherFile] } }] } };
  const driver = new MemoryGcsStorageDriver();
  await driver.upload("checks", object, bytes);
  const ok = await fetchCommand({ sets: [set, candidate], dir: join(root, "scoped"), bucket: "checks", driver });
  expect(ok.code).toBe(0);
  expect(ok.lines.join("\n")).toContain("1 files named only by unarmed candidates are missing");
  expect(ok.lines.join("\n")).toContain(otherFile.sha256);
  expect((await fetchCommand({ sets: [set, candidate], dir: join(root, "scoped-strict"), bucket: "checks", driver, requireUnarmed: true })).code).toBe(1);
  const empty = new MemoryGcsStorageDriver();
  const missing = await fetchCommand({ sets: [set, candidate], dir: join(root, "scoped-armed-missing"), bucket: "checks", driver: empty });
  expect(missing.code).toBe(1);
  expect(missing.lines.join("\n")).toContain(`example not found: ${sha256}`);
 });
 test("fetches the bytes written by the real checks store", async () => {
  const driver = new MemoryGcsStorageDriver();
  const candidates = join(root, "store-candidates");
  mkdirSync(candidates, { recursive: true });
  writeFileSync(join(candidates, `${manifest.instrument}.${manifest.medium}.json`), JSON.stringify(set.manifest));
  const store = createStudioChecksStore({
   db: new MemoryStateDatabase(), bucket: "checks", driver, candidatesDir: candidates,
   cacheDir: join(root, "store-cache"), confirmers: { schemaVersion: 1, confirmers: ["owner@example.test"] },
  });
  try {
   await store.put(sha256, bytes);
   const dir = join(root, "store-fetch");
   expect(await fetchCheckExamples({ sets: [set], dir, bucket: "checks", driver })).toEqual([join(dir, hex)]);
   expect(readFileSync(join(dir, hex))).toEqual(bytes);
  } finally {
   await store.dispose();
  }
 });
 test("rejects corrupted remote bytes, corrupted cached bytes and conflicting sizes", async () => {
  const driver = new MemoryGcsStorageDriver();
  await driver.upload("checks", object, Buffer.alloc(bytes.length));
  const dir = join(root, "corrupt");
  await expect(fetchCheckExamples({ sets: [set], dir, bucket: "checks", driver })).rejects.toThrow("digest mismatch");
  writeFileSync(join(dir, hex), Buffer.alloc(bytes.length));
  await expect(fetchCheckExamples({ sets: [set], dir, bucket: "checks", driver })).rejects.toThrow("digest mismatch");
  const wrongSize: CheckSet = { ...set, manifest: { ...set.manifest, controls: [{ ...first, subject: { ...first.subject, media: [{ ...file, bytes: file.bytes + 1 }] } }] } };
  await expect(fetchCheckExamples({ sets: [set, wrongSize], dir, bucket: "checks", driver })).rejects.toThrow("conflicting sizes");
 });
 test("rejects a size mismatch even when the digest matches", async () => {
  const driver = new MemoryGcsStorageDriver();
  await driver.upload("checks", object, bytes);
  const wrongSize: CheckSet = { ...set, manifest: { ...set.manifest, controls: [{ ...first, subject: { ...first.subject, media: [{ ...file, bytes: file.bytes + 1 }] } }] } };
  await expect(fetchCheckExamples({ sets: [wrongSize], dir: join(root, "wrong-size"), bucket: "checks", driver })).rejects.toThrow("size mismatch");
 });
 test("needs no credentials when there are no files", async () => {
  expect(await fetchCheckExamples({ sets: [], dir: join(root, "empty") })).toEqual([]);
 });
});
