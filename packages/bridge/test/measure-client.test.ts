import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSystemArtifactStore } from "../../core/src/store.ts";
import { IsolatedMeasureError, IsolatedMediaClient, type IsolatedMeasureRequest } from "../src/isolated-media.ts";
import { localInspectionRunner } from "../src/local-inspection.ts";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

async function store() {
 const dir = await mkdtemp(join(tmpdir(), "measure-client-"));
 dirs.push(dir);
 return new FileSystemArtifactStore(dir);
}

type Runner = (operation: string, metadata: object, bytes: Buffer) => Promise<Buffer>;

async function stored(artifacts: FileSystemArtifactStore, role: string, bytes: string, mediaType: string) {
 const item = await artifacts.put(bytes, mediaType);
 return { item, file: { role, digest: item.digest, bytes: item.bytes, mediaType, label: `${role} revision 1` } };
}

const measured = (digest: string) => ({ command: ["ffprobe -v error"], input: ["still revision 1"], sha256: digest, values: { w: 1920 }, ran: "2026-11-24T00:00:00.000Z", tool: "ffprobe", toolVersion: "7.1", read: null });
const answer = (digest: string, over: object = {}) => ({ kind: "measure", operation: "still_dimensions", checks: [{ check: "size", result: "pass", reasons: [], measured: measured(digest) }], skipped: [], ...over });

function request(files: IsolatedMeasureRequest["files"], over: Partial<IsolatedMeasureRequest> = {}): IsolatedMeasureRequest {
 return { operation: "still_dimensions", files, documents: ["shot-contract/a revision 2"], input: { w: 1920, h: 1080 }, checks: ["size"], ...over };
}

describe("the studio measure request at the client", () => {
 it("frames the envelope and each file's bytes in order, and returns the worker's checks", async () => {
  const artifacts = await store();
  const still = await stored(artifacts, "still", "a still the request binds by digest", "image/png");
  const take = await stored(artifacts, "take", "a take, second in the frame", "video/mp4");
  let seen: { operation: string; metadata: object; bytes: Buffer } | undefined;
  const runner: Runner = async (operation, metadata, bytes) => { seen = { operation, metadata, bytes }; return Buffer.from(JSON.stringify(answer(still.item.digest))); };
  const outcome = await new IsolatedMediaClient(artifacts, { localRunner: runner }).measure(request([still.file, take.file]));
  expect(outcome).toMatchObject({ kind: "measure", operation: "still_dimensions", checks: [{ check: "size", result: "pass" }] });
  expect(seen?.operation).toBe("measure");
  expect(seen?.metadata).toEqual({ operation: "measure" });
  const bytes = seen!.bytes;
  const length = bytes.readUInt32BE(0);
  expect(JSON.parse(bytes.subarray(4, 4 + length).toString())).toEqual({
   format: "studio-measure-v1", operation: "still_dimensions", files: [still.file, take.file], documents: ["shot-contract/a revision 2"], input: { w: 1920, h: 1080 }, checks: ["size"],
  });
  expect(bytes.subarray(4 + length).toString()).toBe("a still the request binds by digest" + "a take, second in the frame");
 });

 it("refuses before anything is sent when a file is not in the store, is not its digest, or is not the declared size", async () => {
  const artifacts = await store();
  const still = await stored(artifacts, "still", "a still the request binds by digest", "image/png");
  let sent = 0;
  const client = new IsolatedMediaClient(artifacts, { localRunner: async () => { sent++; return Buffer.from(JSON.stringify(answer(still.item.digest))); } });
  const absent = { ...still.file, digest: `sha256:${"a".repeat(64)}` };
  await expect(client.measure(request([absent]))).rejects.toMatchObject({ name: "IsolatedMeasureError", code: "source_missing" });
  await expect(client.measure(request([{ ...still.file, bytes: still.file.bytes + 1 }]))).rejects.toMatchObject({ code: "source_unreadable" });
  await writeFile(still.item.path, "a still the request binds by digesT");
  await expect(client.measure(request([still.file]))).rejects.toMatchObject({ code: "source_unreadable" });
  expect(sent).toBe(0);
 });

 it("refuses an envelope that does not validate before reading any file", async () => {
  const artifacts = await store();
  const still = await stored(artifacts, "still", "a still the request binds by digest", "image/png");
  let sent = 0;
  const client = new IsolatedMediaClient(artifacts, { localRunner: async () => { sent++; return Buffer.alloc(0); } });
  for (const invalid of [
   request([]),
   request([still.file, still.file]),
   request([{ ...still.file, mediaType: "text/html" }]),
   request([still.file], { operation: "Not-An-Operation" }),
   request([still.file], { checks: ["Size"] }),
  ]) {
   await expect(client.measure(invalid), JSON.stringify(invalid.checks)).rejects.toBeInstanceOf(IsolatedMeasureError);
  }
  expect(sent).toBe(0);
 });

 it("accepts nothing from the worker that was not asked for, answered twice, or read by a model", async () => {
  const artifacts = await store();
  const still = await stored(artifacts, "still", "a still the request binds by digest", "image/png");
  const check = answer(still.item.digest).checks[0]!;
  for (const reply of [
   answer(still.item.digest, { operation: "another_operation" }),
   answer(still.item.digest, { checks: [{ ...check, check: "shape" }] }),
   answer(still.item.digest, { checks: [check, check] }),
   answer(still.item.digest, { checks: [{ ...check, measured: { ...check.measured, read: { model: { provider: "openai", model: "x" }, instructionsDigest: still.item.digest } } }] }),
   { kind: "unknown" },
  ]) {
   const client = new IsolatedMediaClient(artifacts, { localRunner: async () => Buffer.from(JSON.stringify(reply)) });
   await expect(client.measure(request([still.file]))).rejects.toMatchObject({ name: "IsolatedMeasureError", code: "invalid_outcome" });
  }
 });

 it("refuses an answer that leaves an asked-for check out, so a gate cannot pass on the rows it was given", async () => {
  const artifacts = await store();
  const still = await stored(artifacts, "still", "a still the request binds by digest", "image/png");
  const size = answer(still.item.digest).checks[0]!;
  for (const [reply, asked] of [
   [answer(still.item.digest, { checks: [] }), ["size"]],
   [answer(still.item.digest), ["size", "shape"]],
   [answer(still.item.digest, { checks: [{ ...size, check: "shape" }] }), ["size", "shape"]],
   [answer(still.item.digest, { checks: [], skipped: [{ check: "size", reason: "no_such_thing" }] }), ["size", "shape"]],
  ] as const) {
   const client = new IsolatedMediaClient(artifacts, { localRunner: async () => Buffer.from(JSON.stringify(reply)) });
   await expect(client.measure(request([still.file], { checks: [...asked] })), JSON.stringify(reply.checks.map((item) => item.check))).rejects.toMatchObject({ name: "IsolatedMeasureError", code: "invalid_outcome" });
  }
 });

 it("accepts a check the worker skipped on purpose as answered, once, and refuses one both measured and skipped", async () => {
  const artifacts = await store();
  const still = await stored(artifacts, "still", "a still the request binds by digest", "image/png");
  const skipped = answer(still.item.digest, { skipped: [{ check: "words", reason: "no_expected_transcript" }] });
  const client = new IsolatedMediaClient(artifacts, { localRunner: async () => Buffer.from(JSON.stringify(skipped)) });
  expect(await client.measure(request([still.file], { checks: ["size", "words"] }))).toMatchObject({ kind: "measure", checks: [{ check: "size" }], skipped: [{ check: "words", reason: "no_expected_transcript" }] });
  const both = answer(still.item.digest, { skipped: [{ check: "size", reason: "no_expected_transcript" }] });
  const twice = new IsolatedMediaClient(artifacts, { localRunner: async () => Buffer.from(JSON.stringify(both)) });
  await expect(twice.measure(request([still.file], { checks: ["size"] }))).rejects.toMatchObject({ name: "IsolatedMeasureError", code: "invalid_outcome" });
 });

 it("passes a worker refusal to measure through with its reason", async () => {
  const artifacts = await store();
  const still = await stored(artifacts, "still", "a still the request binds by digest", "image/png");
  const reply = { kind: "measure-unavailable" as const, operation: "still_dimensions", reason: "the request has no still file" };
  const client = new IsolatedMediaClient(artifacts, { localRunner: async () => Buffer.from(JSON.stringify(reply)) });
  expect(await client.measure(request([still.file]))).toEqual(reply);
 });

 it("reaches the real decoder, which verifies the files again and answers an operation it does not have as unavailable", async () => {
  const artifacts = await store();
  const still = await stored(artifacts, "still", "a still the request binds by digest", "image/png");
  const client = new IsolatedMediaClient(artifacts, { localRunner: localInspectionRunner() });
  expect(await client.measure(request([still.file], { operation: "no_such_operation" }))).toEqual({
   kind: "measure-unavailable", operation: "no_such_operation", reason: "the worker has no no_such_operation operation",
  });
 }, 60_000);
});
