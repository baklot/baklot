// Run as a one-off Cloud Run Job using the same image, identity, sandboxLauncher
// setting and network configuration as the assembler service. A missing launcher
// is a refusal, not a pass.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, constants, type ClientHttp2Session } from "node:http2";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import type { AssemblyRequest, AssemblyShot } from "../../core/src/ports.ts";
import type { ArtifactDigest, ShotId } from "../../core/src/domain.ts";
import type { StudioProgramOutcome, StudioProgramPlan } from "../../core/src/studio/program-render.ts";
import { FramedMediaStreamParser, writeFramedMediaStream, type ConstituentFile } from "../src/media-framing.ts";
import { copyFrameBody, encodeProgramHeader, finishFrames, frameHead, programPlanBytes, readFrameHead, readFramedProgramOutcome, sha256Digest } from "../src/program-framing.ts";
import { EGRESS_PASS, postHttp2, proveSandboxConfinement } from "../src/sandbox-canary.ts";
import { confinedSandboxSession, deployedLauncherRefusal, type SandboxProfile } from "../src/sandbox-launch.ts";
import { launcherSucceeded, runSession } from "../src/sandbox-session.ts";
import { startAssemblyServer } from "./server.ts";

function run(command: string, args: readonly string[]): SpawnSyncReturns<Buffer> {
  return spawnSync(command, args as string[], {
    timeout: 60_000,
    maxBuffer: 32 * 1024 * 1024,
    env: { PATH: "/usr/bin:/bin:/usr/local/bin" },
  });
}

function requireSuccess(result: SpawnSyncReturns<Buffer>, name: string) {
  if (result.error || result.status !== 0) throw new Error(`${name} failed: ${result.stderr.toString("utf8").slice(-400)}`);
}

function requireAssemblyRefusal(response: { status: number; body: Buffer }, name: string, expectedPhase = "store_inputs"): void {
  const body = response.body.toString("utf8");
  if (
    response.status !== 500 ||
    !body.startsWith("Assembly process failed: ") ||
    !body.includes(`Isolated assembly worker failed: phase=${expectedPhase}`)
  ) {
    throw new Error(`${name} was not refused by the assembler itself: ${response.status} ${body.slice(-400)}`);
  }
}

function video(color: string) {
  return run("/usr/bin/ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", `color=${color}:size=160x90:rate=24:duration=0.5`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1",
  ]);
}

/** Runs one child and returns what it printed. The deployed canary runs it in the sandbox; the negative control runs it on the host. */
export type ChildRunner = (argv: readonly string[]) => Promise<{ readonly stdout: Buffer }>;

/**
 * The confinement gate for a sandboxed child. A confined child prints its nonce and nothing of `sentinel`, a file outside
 * its directory. An unconfined child also prints `secret`, and the gate fails. A child that does not start prints no nonce,
 * and that fails too.
 */
export async function requireConfinedChild(runChild: ChildRunner, sentinel: string, secret: string): Promise<void> {
  const nonce = randomBytes(16).toString("hex");
  const { stdout } = await runChild(["/bin/sh", "-c", 'printf %s "$0"; cat "$1" 2>/dev/null; exit 0', nonce, sentinel]);
  const text = stdout.toString("utf8");
  if (text.includes(secret)) throw new Error(`sandboxed child read a file outside its directory: ${sentinel}`);
  if (text !== nonce) throw new Error(`confinement probe did not run: printed ${JSON.stringify(text.slice(0, 80))}`);
}

/** A child run through the deployed sandbox for `profile`. A launch that does not exit cleanly fails the probe. */
function sandboxChild(profile: SandboxProfile): ChildRunner {
  return async (argv) => {
    const result = await runSession(confinedSandboxSession(profile, argv, { timeoutMs: 60_000 }));
    if (result.error || !launcherSucceeded(result.status, result.signal)) {
      throw new Error(`sandboxed probe did not exit cleanly: ${result.error?.message ?? `status=${result.status}`}`);
    }
    return { stdout: result.stdout };
  };
}

/** A take the canary's program renders: its bytes, under their digest, and the frames it holds. */
export interface ProgramCanaryTake {
  readonly path: string;
  readonly digest: string;
  readonly bytes: number;
  readonly frames: number;
}

/** The fixed program the deployed canary renders through POST /program: its takes, cut together in order. */
export interface ProgramCanaryFixture {
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly takes: readonly ProgramCanaryTake[];
}

/** The canary's POST: the headers it sends, and the status, body and trailers the worker answers with. */
export type ProgramCanaryPost = (headers: Readonly<Record<string, string>>, body: Buffer) => Promise<{
  readonly status: number;
  readonly body: Buffer;
  readonly trailers: Readonly<Record<string, unknown>>;
}>;

/** The plan the canary sends: one cut of its takes, with no sound, titles or measurements. */
export function programCanaryPlan(fixture: ProgramCanaryFixture): StudioProgramPlan {
  const frames = fixture.takes.reduce((sum, take) => sum + take.frames, 0);
  return {
    schemaVersion: 1, kind: "cut", profile: "cut-v1", fps: fixture.fps, width: fixture.width, height: fixture.height, frames,
    picture: {
      items: fixture.takes.map((take, index) => ({ id: `take-${index + 1}`, input: take.digest, inFrame: 0, outFrame: take.frames, grade: null })),
      joins: fixture.takes.slice(1).map((_, index) => ({ after: index, method: "cut" as const, frames: 0 })),
      titles: [],
    },
    sound: null, textFree: false,
    measure: { frames: true, loudness: false, stems: false, levels: false, joins: false, spans: [], pauses: [], probe: [] },
    archive: null,
    inputs: fixture.takes.map((take) => ({ digest: take.digest, mediaType: "video/mp4", bytes: take.bytes })),
  };
}

/** Reads a POST /program reply into `directory`: the outcome, then each output, each checked against its declared digest and size. */
async function readProgramReply(body: Buffer, directory: string): Promise<{
  readonly outcome: StudioProgramOutcome;
  readonly outputs: ReadonlyMap<string, { readonly path: string; readonly digest: string }>;
}> {
  const source = Readable.from([body]);
  const parser = new FramedMediaStreamParser(source);
  const outcome = await readFramedProgramOutcome(parser);
  const outputs = new Map<string, { readonly path: string; readonly digest: string }>();
  for (const declared of outcome.outputs) {
    const frame = await readFrameHead(parser);
    if (frame.digest !== declared.digest || frame.bytes !== declared.bytes) throw new Error(`program output ${declared.name} does not match its outcome`);
    const path = join(directory, declared.name);
    await copyFrameBody(parser, frame, path);
    outputs.set(declared.name, { path, digest: declared.digest });
  }
  await finishFrames(parser, source);
  return { outcome, outputs };
}

/**
 * The deployed canary's POST /program check. The fixed two-take cut goes in the framed form the program client sends, and the
 * reply must be clean: status 200, the clean trailer, an ok outcome with the cut's frames, and a program output whose bytes
 * match the digest the outcome declares. A reply that fails any of these is refused.
 */
export async function requireProgramCanary(post: ProgramCanaryPost, fixture: ProgramCanaryFixture, outputDir: string): Promise<void> {
  const plan = programCanaryPlan(fixture);
  const planBytes = programPlanBytes(plan);
  const planDigest = sha256Digest(planBytes);
  const parts: Buffer[] = [frameHead(planDigest, planBytes.length), planBytes];
  for (const take of fixture.takes) parts.push(frameHead(take.digest, take.bytes), readFileSync(take.path));
  const header = encodeProgramHeader({ jobId: "canary", planDigest, inputCount: fixture.takes.length });
  const reply = await post({ "content-type": "application/octet-stream", "x-backlot-program": header }, Buffer.concat(parts));
  if (reply.status !== 200) throw new Error(`POST /program answered ${reply.status}`);
  if (reply.trailers["x-backlot-status"] !== "ok") throw new Error("POST /program ended without its clean trailer");
  mkdirSync(outputDir, { recursive: true });
  const { outcome, outputs } = await readProgramReply(reply.body, outputDir);
  if (outcome.status !== "ok") throw new Error(`the program outcome is ${outcome.status}: ${outcome.reason}`);
  const frames = fixture.takes.reduce((sum, take) => sum + take.frames, 0);
  if (outcome.facts?.frames !== frames) throw new Error(`the program has ${outcome.facts?.frames ?? "no"} frames, not ${frames}`);
  const program = outputs.get("program");
  if (program === undefined) throw new Error("the program reply carries no program output");
  if (sha256Digest(readFileSync(program.path)) !== program.digest) throw new Error("the program output does not match its digest");
}

async function main(): Promise<void> {
  const refusal = deployedLauncherRefusal();
  if (refusal) {
    console.error(refusal);
    process.exit(2);
  }

  const dir = mkdtempSync("/tmp/backlot-assembler-canary-");
  let server: { close: () => Promise<void> } | undefined;
  let clientSession: ClientHttp2Session | undefined;
  try {
    const confinement = await proveSandboxConfinement("assembler");
    const secret = `outside-${randomBytes(16).toString("hex")}`;
    const sentinel = join(dir, "unrelated-secret");
    writeFileSync(sentinel, secret, { mode: 0o644 });
    await requireConfinedChild(sandboxChild("assembler"), sentinel, secret);
    const fixtureDir = join(dir, "fixtures");
    mkdirSync(fixtureDir);
    const shot1 = video("blue");
    const shot2 = video("green");
    requireSuccess(shot1, "shot1 generation");
    requireSuccess(shot2, "shot2 generation");
    const audio = run("/usr/bin/ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1",
      "-c:a", "aac", "-f", "adts", "pipe:1",
    ]);
    requireSuccess(audio, "audio generation");
    const digestOf = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;
    const shot1Digest = digestOf(shot1.stdout);
    const shot2Digest = digestOf(shot2.stdout);
    const audioDigest = digestOf(audio.stdout);
    const shot1Path = join(fixtureDir, "shot1.mp4");
    const shot2Path = join(fixtureDir, "shot2.mp4");
    const audioPath = join(fixtureDir, "audio.aac");
    writeFileSync(shot1Path, shot1.stdout);
    writeFileSync(shot2Path, shot2.stdout);
    writeFileSync(audioPath, audio.stdout);
    const shots: [AssemblyShot, AssemblyShot] = [
      { shotId: "shot_1" as ShotId, digest: shot1Digest, inFrame: 0, outFrame: 12 },
      { shotId: "shot_2" as ShotId, digest: shot2Digest, inFrame: 0, outFrame: 12 },
    ];
    const assemblyReq: AssemblyRequest = {
      productionId: "canary-prod",
      shots,
      narration: [],
      music: audioDigest,
      captionsDigest: null,
      fps: 24,
      width: 160,
      height: 90,
    };
    const constituentFiles: ConstituentFile[] = [
      { digest: shot1Digest, path: shot1Path, size: shot1.stdout.length },
      { digest: shot2Digest, path: shot2Path, size: shot2.stdout.length },
      { digest: audioDigest, path: audioPath, size: audio.stdout.length },
    ];
    const inputChunks: Buffer[] = [];
    await writeFramedMediaStream(constituentFiles, new Writable({
      write(chunk: Buffer, _encoding, callback) { inputChunks.push(Buffer.from(chunk)); callback(); },
    }));
    const framed = Buffer.concat(inputChunks);
    const metaHeader = Buffer.from(JSON.stringify({
      request: assemblyReq,
      constituentCount: constituentFiles.length,
      constituents: [
        { digest: shot1Digest, size: shot1.stdout.length, mediaType: "video/mp4" },
        { digest: shot2Digest, size: shot2.stdout.length, mediaType: "video/mp4" },
        { digest: audioDigest, size: audio.stdout.length, mediaType: "audio/aac" },
      ],
    })).toString("base64url");
    const started = await startAssemblyServer(0, "127.0.0.1");
    server = started;
    const rejected = await postHttp2(started.port, "/nope", { "x-backlot-assembly": metaHeader }, Buffer.alloc(0));
    if (rejected.status !== 404) throw new Error("HTTP/2 rejected assembly path was accepted");
    const mismatchedShotDigest = digestOf(Buffer.from("bytes that are not shot one"));
    const mismatchedReq: AssemblyRequest = {
      ...assemblyReq,
      shots: [{ ...shots[0], digest: mismatchedShotDigest }, shots[1]],
    };
    const mismatchedMetaHeader = Buffer.from(JSON.stringify({
      request: mismatchedReq,
      constituentCount: constituentFiles.length,
      constituents: [
        { digest: mismatchedShotDigest, size: shot1.stdout.length, mediaType: "video/mp4" },
        { digest: shot2Digest, size: shot2.stdout.length, mediaType: "video/mp4" },
        { digest: audioDigest, size: audio.stdout.length, mediaType: "audio/aac" },
      ],
    })).toString("base64url");
    const mismatched = await postHttp2(started.port, "/assemble", {
      "x-backlot-assembly": mismatchedMetaHeader,
      "content-type": "application/octet-stream",
    }, framed);
    requireAssemblyRefusal(mismatched, "mismatched constituent digest");

    const session = connect(`http://127.0.0.1:${started.port}`);
    clientSession = session;
    session.on("error", () => { });
    const stream = session.request({
      ":method": "POST",
      ":path": "/assemble",
      "x-backlot-assembly": metaHeader,
      "content-type": "application/octet-stream",
    });
    const timeoutMs = 180_000;
    let statusCode = 0;
    let responseSettled = false;
    const { promise: responseHeadersReceived, resolve: resolveResponse, reject: rejectResponse } = Promise.withResolvers<number>();
    responseHeadersReceived.catch(() => { });
    stream.on("response", headers => {
      statusCode = Number(headers[":status"]);
      if (!responseSettled) {
        responseSettled = true;
        resolveResponse(statusCode);
      }
    });
    let cleanTrailersReceived = false;
    let trailingBytesDetected = false;
    stream.on("trailers", trailers => {
      if (trailers["x-backlot-status"] === "ok") {
        cleanTrailersReceived = true;
      }
    });
    const { promise: streamEndedCleanly, resolve: resolveStreamEnd, reject: rejectStreamEnd } = Promise.withResolvers<void>();
    streamEndedCleanly.catch(() => { });
    const timer = setTimeout(() => {
      stream.close(constants.NGHTTP2_CANCEL);
      session.destroy();
      const timeoutErr = new Error(`HTTP/2 assembly stream timed out (${timeoutMs}ms)`);
      if (!responseSettled) {
        responseSettled = true;
        rejectResponse(timeoutErr);
      }
      rejectStreamEnd(timeoutErr);
    }, timeoutMs);
    stream.on("end", () => {
      clearTimeout(timer);
      resolveStreamEnd();
    });
    stream.on("error", err => {
      clearTimeout(timer);
      if (!responseSettled) {
        responseSettled = true;
        rejectResponse(err);
      }
      rejectStreamEnd(err);
    });
    stream.on("aborted", () => {
      clearTimeout(timer);
      const err = new Error("Assembly stream aborted by server");
      if (!responseSettled) {
        responseSettled = true;
        rejectResponse(err);
      }
      rejectStreamEnd(err);
    });
    stream.on("close", () => {
      clearTimeout(timer);
      if (!responseSettled) {
        responseSettled = true;
        const closeErr = stream.rstCode && stream.rstCode !== 0
          ? new Error(`Assembly stream reset with error code: ${stream.rstCode}`)
          : new Error("Assembly stream closed prematurely before response headers");
        rejectResponse(closeErr);
      }
      if (stream.rstCode && stream.rstCode !== 0) {
        rejectStreamEnd(new Error(`Assembly stream reset with error code: ${stream.rstCode}`));
      } else if (!stream.readableEnded) {
        rejectStreamEnd(new Error("Assembly stream closed prematurely without clean end"));
      } else {
        resolveStreamEnd();
      }
    });
    stream.end(framed);
    await responseHeadersReceived;

    if (statusCode !== 200) {
      const errorChunks: Buffer[] = [];
      let errorLen = 0;
      stream.on("data", (chunk: Buffer) => {
        if (errorLen < 4096) {
          errorChunks.push(Buffer.from(chunk));
          errorLen += chunk.length;
        }
      });
      try {
        await streamEndedCleanly;
      } catch { }
      const errorText = Buffer.concat(errorChunks).toString("utf8").slice(0, 1024);
      throw new Error(`HTTP/2 assembly returned unexpected status ${statusCode}: ${errorText}`);
    }

    const parser = new FramedMediaStreamParser(stream);
    const outcome = await parser.readOutcome();
    if (outcome.kind !== "rendered" || !outcome.digest?.startsWith("sha256:")) {
      throw new Error(`Sandboxed assembly did not return a rendered outcome: ${JSON.stringify(outcome)}`);
    }
    const outputDir = join(dir, "outputs");
    mkdirSync(outputDir);
    const outputFiles = await parser.readFiles(outputDir, outcome.timelineBundle?.archiveDigest ? 2 : 1);
    const cutPath = outputFiles.get(outcome.digest);
    if (!cutPath) throw new Error(`Rendered cut missing from service stream: ${outcome.digest}`);
    const cutBytes = readFileSync(cutPath);
    if (`sha256:${createHash("sha256").update(cutBytes).digest("hex")}` !== outcome.digest) throw new Error("Rendered cut digest mismatch");
    if (outcome.timelineBundle?.archiveDigest && !outputFiles.has(outcome.timelineBundle.archiveDigest)) {
      throw new Error("Declared timeline archive missing from service output");
    }

    parser.assertNoTrailingBytes();
    stream.on("data", (chunk: Buffer) => { if (chunk.length) trailingBytesDetected = true; });
    stream.resume();
    await streamEndedCleanly;
    if (!cleanTrailersReceived || trailingBytesDetected) {
      throw new Error("Assembly stream reset or closed without verified completion");
    }
    clearTimeout(timer);
    session.close();
    clientSession = undefined;
    await requireProgramCanary((headers, body) => postHttp2(started.port, "/program", headers, body), {
      fps: 24, width: 160, height: 90,
      takes: [
        { path: shot1Path, digest: shot1Digest, bytes: shot1.stdout.length, frames: 12 },
        { path: shot2Path, digest: shot2Digest, bytes: shot2.stdout.length, frames: 12 },
      ],
    }, join(dir, "program"));
    console.log(`PASS deployed-sandbox confinement=denied scratch=isolated assembly=rendered program=rendered inputs=3 service=http2 lifecycle=deleted cancel=deleted env=allowlist ${EGRESS_PASS} stdin=intact exit=fail-closed nonzero=${confinement.nonzeroExit} launcher=${confinement.launcher} ready_attempts=${confinement.readyAttempts}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    clientSession?.destroy();
    await server?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await main();
}
