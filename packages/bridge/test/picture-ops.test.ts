import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { measureOutcomeSchema, type MeasureOutcome } from "../../pipeline/src/hosted/studio/instruments/media/wire.ts";

/**
 * The picture operations at the real decoder, on media made here: what they answer for requests the control sets do not
 * make (an expectation that is not one, a file that is not the media it says, a take too long to sample whole).
 */

const decoder = resolve(import.meta.dir, "../inspection-worker/decode.ts");
const digest = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
let directory = "";

function ffmpeg(...args: string[]): void {
 const result = Bun.spawnSync(["ffmpeg", "-nostdin", "-v", "error", "-y", ...args], { cwd: directory, stdout: "pipe", stderr: "pipe" });
 if (result.exitCode !== 0) throw new Error(`ffmpeg ${args.join(" ")}: ${result.stderr.toString()}`);
}

beforeAll(() => {
 directory = mkdtempSync(join(tmpdir(), "picture-ops-"));
 ffmpeg("-f", "lavfi", "-i", "testsrc2=size=64x36:rate=1:duration=1", "-frames:v", "1", "still.png");
 ffmpeg("-f", "lavfi", "-i", "mandelbrot=size=192x108:rate=30", "-t", "10", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "long.mp4");
 ffmpeg("-i", "long.mp4", "-vf", "select=eq(n\\,0)", "-frames:v", "1", "long-first.png");
 ffmpeg("-i", "long.mp4", "-vf", "select=eq(n\\,299)", "-frames:v", "1", "long-last.png");
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

type Sent = { readonly role: string; readonly bytes: Uint8Array; readonly mediaType: string };
const read = (name: string, role: string, mediaType: string): Sent => ({ role, bytes: readFileSync(join(directory, name)), mediaType });

function measure(operation: string, input: unknown, checks: string[], files: readonly Sent[]): MeasureOutcome {
 const envelope = {
  format: "studio-measure-v1", operation, input, checks, documents: [],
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

const summary = (outcome: MeasureOutcome) => outcome.kind === "measure"
 ? outcome.checks.map((check) => [check.check, check.result, ...check.reasons]) : [outcome.kind, outcome.reason];

describe("still_decode_dimensions", () => {
 const still = () => read("still.png", "still", "image/png");

 test("an expectation that is not a size, or a request with no still, is answered as unavailable", () => {
  expect(summary(measure("still_decode_dimensions", { width: 0, height: 36 }, ["size"], [still()]))).toEqual(["measure-unavailable", "the still expectation needs a positive width and height"]);
  expect(summary(measure("still_decode_dimensions", { width: 64, height: 36, aspect: "wide" }, ["size"], [still()]))).toEqual(["measure-unavailable", "the still expectation's aspect is not width:height"]);
  expect(summary(measure("still_decode_dimensions", { width: 64, height: 36 }, ["size"], [{ ...still(), role: "take" }]))).toEqual(["measure-unavailable", "the request has no still file"]);
 });

 test("bytes that are not the picture they are declared as do not open, and nothing else about them can be said", () => {
  const text = { role: "still", bytes: Buffer.from("this is not a picture at all, only words"), mediaType: "image/png" };
  expect(summary(measure("still_decode_dimensions", { width: 64, height: 36 }, ["decodes", "size", "shape", "blank"], [text]))).toEqual([
   ["decodes", "fail", "does_not_decode"], ["size", "held", "measurement_unavailable"], ["shape", "held", "measurement_unavailable"], ["blank", "held", "measurement_unavailable"],
  ]);
 });

 test("the plan's own words for its shape decide the shape, and the checks come back in the order asked", () => {
  expect(summary(measure("still_decode_dimensions", { width: 64, height: 36, aspect: "4:3" }, ["shape", "size", "decodes"], [still()])))
   .toEqual([["shape", "fail", "wrong_shape"], ["size", "pass"], ["decodes", "pass"]]);
 });

 test("a check this operation does not have refuses the whole answer, naming it", () => {
  expect(summary(measure("still_decode_dimensions", { width: 64, height: 36 }, ["size", "text"], [still()])))
   .toEqual(["measure-unavailable", "the still_decode_dimensions operation did not answer exactly the checks that were asked for: text was asked for and not answered"]);
 });
});

describe("container_facts_ffprobe", () => {
 const long = () => read("long.mp4", "take", "video/mp4");

 test("a check whose expectation the request does not carry is held, and the rest are measured", () => {
  expect(summary(measure("container_facts_ffprobe", { frames: 300 }, ["frames", "rate", "size", "sound"], [long()])))
   .toEqual([["frames", "pass"], ["rate", "held", "measurement_unavailable"], ["size", "held", "measurement_unavailable"], ["sound", "held", "measurement_unavailable"]]);
 });

 test("a take that is not an ISO media file is held, never a crash", () => {
  const garbage = { role: "take", bytes: Buffer.from("not an mp4 file, not even close to one"), mediaType: "video/mp4" };
  expect(summary(measure("container_facts_ffprobe", { frames: 30, fps: 30, width: 64, height: 36, requireAudio: false }, ["frames", "rate"], [garbage])))
   .toEqual([["frames", "held", "measurement_unavailable"], ["rate", "held", "measurement_unavailable"]]);
 });

 test("an expectation of the wrong type is refused", () => {
  expect(summary(measure("container_facts_ffprobe", { frames: "thirty" }, ["frames"], [long()]))).toEqual(["measure-unavailable", "the expectation's frames is not a positive integer"]);
  expect(summary(measure("container_facts_ffprobe", [], ["frames"], [long()]))).toEqual(["measure-unavailable", "the take expectation is not an object"]);
 });
});

describe("shot_inspection and frame_match on a take too long to sample whole", () => {
 test("300 frames do not fit the sampling command's output, so the take is sampled at a lower rate, and the rate is recorded", () => {
  const outcome = measure("shot_inspection", {}, ["motion", "continuity", "camera"], [read("long.mp4", "take", "video/mp4")]);
  expect(summary(outcome)).toEqual([["motion", "pass"], ["continuity", "pass"], ["camera", "pass"]]);
  if (outcome.kind !== "measure") throw new Error("expected a measurement");
  for (const check of outcome.checks) {
   const sampled = check.measured.values["sampledFps"];
   expect(typeof sampled === "number" && sampled >= 1 && sampled < 30).toBe(true);
   expect(check.measured.command.some((line) => line.includes("fps="))).toBe(true);
  }
 });

 test("a frame of the take is compared with a picture: the first frame with the first, the last with the last, and not across", () => {
  const take = read("long.mp4", "take", "video/mp4");
  const match = (position: string, still: string) => summary(measure("frame_match", { position }, ["start"], [take, read(still, "still", "image/png")]));
  expect(match("first", "long-first.png")).toEqual([["start", "pass"]]);
  expect(match("last", "long-last.png")).toEqual([["start", "pass"]]);
  expect(match("first", "long-last.png")).toEqual([["start", "fail", "start_moved"]]);
  expect(match("last", "long-first.png")).toEqual([["start", "fail", "start_moved"]]);
 });

 test("the frame counted is recorded with the figure, and a position other than first or last is refused", () => {
  const take = read("long.mp4", "take", "video/mp4");
  const outcome = measure("frame_match", { position: "last" }, ["start"], [take, read("long-last.png", "still", "image/png")]);
  if (outcome.kind !== "measure") throw new Error("expected a measurement");
  expect(outcome.checks[0]!.measured.values["frame"]).toBe(299);
  expect(typeof outcome.checks[0]!.measured.values["ssim"]).toBe("number");
  expect(summary(measure("frame_match", { position: "middle" }, ["start"], [take, read("long-last.png", "still", "image/png")]))).toEqual(["measure-unavailable", "the frame match position is first or last"]);
 });

 test("a picture that does not open leaves the match held", () => {
  const take = read("long.mp4", "take", "video/mp4");
  const text = { role: "still", bytes: Buffer.from("words, not a picture"), mediaType: "image/png" };
  expect(summary(measure("frame_match", { position: "first" }, ["start"], [take, text]))).toEqual([["start", "held", "measurement_unavailable"]]);
 });
});
