import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { resolve } from "node:path";

const decoder = resolve(import.meta.dir, "../inspection-worker/decode.ts");
const digest = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** The measure request's framing: a four byte length, the envelope's JSON, then each file's bytes in order. */
function frame(envelope: object, files: readonly Buffer[]): Buffer {
 const json = Buffer.from(JSON.stringify(envelope));
 const head = Buffer.alloc(4);
 head.writeUInt32BE(json.length);
 return Buffer.concat([head, json, ...files]);
}

function run(request: Buffer) {
 const metadata = Buffer.from(JSON.stringify({ operation: "measure" })).toString("base64url");
 return Bun.spawnSync([process.execPath, "run", decoder, metadata], { stdin: request, stdout: "pipe", stderr: "pipe" });
}

const file = Buffer.from("bytes the request binds by digest");
const envelope = (over: object = {}) => ({
 format: "studio-measure-v1", operation: "no_such_operation",
 files: [{ role: "still", digest: digest(file), bytes: file.length, mediaType: "image/png", label: "shot-still/a/1 revision 1" }],
 documents: [], input: {}, checks: ["size"], ...over,
});

describe("the studio measure request at the decoder", () => {
 it("verifies every file against its digest, then refuses an operation the worker does not have", () => {
  const result = run(frame(envelope(), [file]));
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toEqual({
   kind: "measure-unavailable", operation: "no_such_operation", reason: "the worker has no no_such_operation operation",
  });
 });

 it("refuses a file whose bytes are not its digest, before any operation runs", () => {
  const altered = Buffer.from(file);
  altered[0] = altered[0]! ^ 1;
  const result = run(frame(envelope(), [altered]));
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout.length).toBe(0);
 });

 it("refuses a truncated file, bytes after the last file, and an envelope that does not validate", () => {
  expect(run(frame(envelope(), [file.subarray(0, file.length - 1)])).exitCode).not.toBe(0);
  expect(run(Buffer.concat([frame(envelope(), [file]), Buffer.from("x")])).exitCode).not.toBe(0);
  for (const invalid of [
   { format: "studio-measure-v0" },
   { operation: "Not-An-Operation" },
   { files: [] },
   { files: [{ role: "still", digest: "sha256:short", bytes: 1, mediaType: "image/png", label: "a" }] },
   { files: [{ role: "still", digest: digest(file), bytes: file.length, mediaType: "text/html", label: "a" }] },
   { files: [envelope().files[0], envelope().files[0]] },
   { checks: ["Size"] },
  ]) {
   expect(run(frame(envelope(invalid), [file])).exitCode, JSON.stringify(invalid)).not.toBe(0);
  }
 });

 it("reads several files in the envelope's order and verifies each one", () => {
  const second = Buffer.from("a second file, bound the same way");
  const two = envelope({
   files: [
    { role: "take", digest: digest(file), bytes: file.length, mediaType: "video/mp4", label: "take" },
    { role: "still", digest: digest(second), bytes: second.length, mediaType: "image/png", label: "still" },
   ],
  });
  expect(run(frame(two, [file, second])).exitCode).toBe(0);
  expect(run(frame(two, [second, file])).exitCode).not.toBe(0);
 });
});
