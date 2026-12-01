import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { measureOutcomeSchema, type MeasureOutcome } from "../../pipeline/src/hosted/studio/instruments/media/wire.ts";

/**
 * join_window at the real decoder (L-IJ 3.4): the hand-over between two takes, on media made here. Two halves of one clip are a join with no
 * cut; the same first half followed by an unrelated clip is a visible cut, and a light step and a frame match across it both fail.
 */

const decoder = resolve(import.meta.dir, "../inspection-worker/decode.ts");
const digest = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
let directory = "";

function ffmpeg(...args: string[]): void {
 const result = Bun.spawnSync(["ffmpeg", "-nostdin", "-v", "error", "-y", ...args], { cwd: directory, stdout: "pipe", stderr: "pipe" });
 if (result.exitCode !== 0) throw new Error(`ffmpeg ${args.join(" ")}: ${result.stderr.toString()}`);
}

beforeAll(() => {
 directory = mkdtempSync(join(tmpdir(), "join-window-"));
 const encode = ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart"];
 ffmpeg("-f", "lavfi", "-i", "mandelbrot=size=192x108:rate=30", "-t", "4", ...encode, "whole.mp4");
 ffmpeg("-i", "whole.mp4", "-vf", "select=lt(n\\,60),setpts=N/30/TB", "-r", "30", ...encode, "before.mp4");
 ffmpeg("-i", "whole.mp4", "-vf", "select=gte(n\\,60),setpts=N/30/TB", "-r", "30", ...encode, "after.mp4");
 ffmpeg("-f", "lavfi", "-i", "testsrc2=size=192x108:rate=30", "-t", "2", ...encode, "other.mp4");
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

type Sent = { readonly role: string; readonly bytes: Uint8Array; readonly mediaType: string };
const take = (name: string, role: string): Sent => ({ role, bytes: readFileSync(join(directory, name)), mediaType: "video/mp4" });

function measure(input: unknown, checks: string[], files: readonly Sent[]): MeasureOutcome {
 const envelope = {
  format: "studio-measure-v1", operation: "join_window", input, checks, documents: [],
  files: files.map((file) => ({ role: file.role, digest: digest(file.bytes), bytes: file.bytes.length, mediaType: file.mediaType, label: `${file.role} file` })),
 };
 const json = Buffer.from(JSON.stringify(envelope));
 const head = Buffer.alloc(4);
 head.writeUInt32BE(json.length);
 const metadata = Buffer.from(JSON.stringify({ operation: "measure" })).toString("base64url");
 const result = Bun.spawnSync([process.execPath, "run", decoder, metadata], { stdin: Buffer.concat([head, json, ...files.map((file) => Buffer.from(file.bytes))]), stdout: "pipe", stderr: "pipe" });
 if (result.exitCode !== 0) throw new Error(`the decoder failed: ${result.stderr.toString().slice(-600)}`);
 return measureOutcomeSchema.parse(JSON.parse(result.stdout.toString()));
}

const summary = (outcome: MeasureOutcome) => outcome.kind === "measure" ? outcome.checks.map((check) => [check.check, check.result, ...check.reasons]) : [outcome.kind, outcome.reason];

describe("join_window", () => {
 test("two halves of one clip join without a visible cut, a light step or a frame mismatch", () => {
  expect(summary(measure({ window: 4 }, ["continuity", "light", "start"], [take("before.mp4", "before"), take("after.mp4", "after")])))
   .toEqual([["continuity", "pass"], ["light", "pass"], ["start", "pass"]]);
 });

 test("the same take followed by an unrelated clip is a visible cut, and a bridge's start does not match the shot before", () => {
  const result = summary(measure({ window: 4 }, ["continuity", "start", "continuity_in"], [take("before.mp4", "before"), take("other.mp4", "after")]));
  expect(result).toEqual([["continuity", "fail", "visible_cut"], ["start", "fail", "bridge_start_moved"], ["continuity_in", "fail", "visible_cut"]]);
 });

 test("the check names what it measured, and a request that is not a join is refused", () => {
  const outcome = measure({ window: 4 }, ["continuity"], [take("before.mp4", "before"), take("other.mp4", "after")]);
  if (outcome.kind !== "measure") throw new Error("expected a measurement");
  expect(outcome.checks[0]!.measured.values["joinAbsDiff"]).toBeGreaterThan(Number(outcome.checks[0]!.measured.values["medianAbsDiff"]));
  expect(summary(measure({ window: 9 }, ["continuity"], [take("before.mp4", "before"), take("after.mp4", "after")]))).toEqual(["measure-unavailable", "the join window is at most 8 frames each side"]);
  expect(summary(measure("no", ["continuity"], [take("before.mp4", "before"), take("after.mp4", "after")]))).toEqual(["measure-unavailable", "the join expectation is not an object"]);
 });
});
