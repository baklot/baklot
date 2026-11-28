import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, pipeline, Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { fileURLToPath } from "node:url";
import { GoogleAuth } from "google-auth-library";
import type { StudioProgramOutcome, StudioProgramPlan } from "../../core/src/studio/program-render.ts";
import { loadStudioToolRegistry } from "../../pipeline/src/hosted/studio/tools.ts";
import { FramedMediaStreamParser } from "./media-framing.ts";
import {
  copyFrameBody, encodeProgramHeader, ffmpegVersionOf, finishFrames, frameHead, PROGRAM_INPUT_BYTES, PROGRAM_INPUT_COUNT,
  PROGRAM_RENDER_MS, programOutcome, programPlanBytes, readFrameHead, readFramedProgramOutcome, sha256Digest, type ProgramReason,
} from "./program-framing.ts";

/** One input the plan names. Its bytes are read only as the request is sent. */
export interface ProgramInputSource {
  readonly digest: string;
  readonly mediaType: string;
  readonly bytes: number;
  open(): Promise<ReadableStream<Uint8Array>>;
}

export interface ProgramWorkerOutput {
  readonly name: "program" | "preview" | "audio" | "text-free" | "archive";
  readonly digest: string;
  readonly bytes: number;
  readonly mediaType: string;
  /** A verified file in a private temporary directory. `release` deletes the directory. */
  readonly path: string;
}

export interface ProgramWorkerResult {
  readonly outcome: StudioProgramOutcome;
  readonly outputs: ProgramWorkerOutput[];
  release(): Promise<void>;
}

export interface StudioProgramWorker {
  render(plan: StudioProgramPlan, inputs: ProgramInputSource[]): Promise<ProgramWorkerResult>;
}

export interface ProgramWorkerClientOptions {
  /** The origin of the assembly worker, for example https://studio-assembly-xxxx.a.run.app. */
  readonly url: string;
  /** The transport. Defaults to the global fetch. */
  readonly fetch?: typeof fetch;
  /** The Google ID token for the worker's origin. Defaults to the runtime service account's token. */
  readonly token?: () => Promise<string>;
}

export interface LocalProgramOptions {
  /** The child's render budget. Defaults to the deployed budget. */
  readonly deadlineMs?: number;
  /** Test seam: the process spawner. */
  readonly spawnChild?: typeof spawn;
}

interface Refused {
  readonly reason: ProgramReason;
  readonly detail: string;
}

interface Received {
  readonly outcome: StudioProgramOutcome;
  readonly outputs: ProgramWorkerOutput[];
}

const PROGRAM_PATH = fileURLToPath(new URL("../assembly-worker/program.ts", import.meta.url));
const CONTRACTS_DIR = fileURLToPath(new URL("../../../contracts/studio/", import.meta.url));
const FONT_DIR = fileURLToPath(new URL("../../identity/assets/fonts/", import.meta.url));

function isOutputName(name: string): name is ProgramWorkerOutput["name"] {
  return name === "program" || name === "preview" || name === "audio" || name === "text-free" || name === "archive";
}

async function runtimeIdToken(audience: string): Promise<string> {
  const client = await new GoogleAuth().getIdTokenClient(audience);
  return client.idTokenProvider.fetchIdToken(audience);
}

/** The refusal the worker would give for a request that cannot be sent. Null when the request may be sent. */
function refusalBeforeSend(plan: StudioProgramPlan, inputs: readonly ProgramInputSource[]): Refused | null {
  if (inputs.length > PROGRAM_INPUT_COUNT) return { reason: "too_large", detail: `${inputs.length} inputs, and at most ${PROGRAM_INPUT_COUNT} are allowed` };
  if (inputs.reduce((total, input) => total + input.bytes, 0) > PROGRAM_INPUT_BYTES) return { reason: "too_large", detail: "the inputs exceed 4 GiB in total" };
  const supplied = new Map(inputs.map((input) => [input.digest, input] as const));
  const matches = supplied.size === inputs.length && plan.inputs.length === inputs.length && plan.inputs.every((named) => {
    const input = supplied.get(named.digest);
    return input !== undefined && input.bytes === named.bytes && input.mediaType === named.mediaType;
  });
  return matches ? null : { reason: "input_mismatch", detail: "the supplied inputs are not the inputs the plan names" };
}

function refusedResult(refused: Refused): ProgramWorkerResult {
  const outcome = programOutcome({
    status: "refused", reason: refused.reason, detail: refused.detail, ffmpegVersion: ffmpegVersionOf(loadStudioToolRegistry()), wallMs: 0,
  });
  return { outcome, outputs: [], release: async () => { } };
}

/** The request frames: the plan under planDigest, then one frame per input. An input that is not its declared size stops the request. */
async function* requestFrames(planBytes: Buffer, planDigest: string, inputs: readonly ProgramInputSource[]): AsyncGenerator<Uint8Array> {
  yield frameHead(planDigest, planBytes.length);
  yield planBytes;
  for (const input of inputs) {
    yield frameHead(input.digest, input.bytes);
    const reader = (await input.open()).getReader();
    let sent = 0;
    for (; ;) {
      const { done, value } = await reader.read();
      if (done) break;
      sent += value.byteLength;
      if (sent > input.bytes) throw new Error(`input ${input.digest} is longer than its declared size`);
      yield value;
    }
    if (sent !== input.bytes) throw new Error(`input ${input.digest} is shorter than its declared size`);
  }
}

/** The request as a web stream, pulled one frame at a time so that an input is read only as the worker takes it. */
function requestBody(frames: AsyncGenerator<Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await frames.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel(reason) {
      await frames.return(reason);
    },
  });
}

/** Each side of the reply stream holds this many bytes for the reader. When both are full, the pipe holds the child back. */
const REPLY_BUFFER_BYTES = 1024 * 1024;

/**
 * The child's stdout as a stream of our own. Take it in the tick that spawns the child. Bun resumes a child's stdout when the
 * child exits, and a stream that is resumed while nothing listens for its data drops the bytes it has not delivered. The
 * reader does not listen between its reads, so a reply the child had finished writing could end early: the run failed with
 * exit 0 and "Stream ended prematurely". Piping stdout from the start leaves a listener on it for its whole life, so that
 * resume changes nothing, and the reply is read from the stream the pipe fills. A reader that stops must destroy this
 * stream, or a child held back by a full pipe never closes.
 */
export function replyStream(stdout: Readable): Readable {
  const reply = new PassThrough({ highWaterMark: REPLY_BUFFER_BYTES });
  pipeline(stdout, reply, () => { });
  return reply;
}

/** Reads the reply into `directory`: the outcome, then each output. Every output is checked against its declared digest and size as it is written. */
async function receiveReply(source: Readable, directory: string): Promise<Received> {
  const parser = new FramedMediaStreamParser(source);
  const outcome = await readFramedProgramOutcome(parser);
  if (outcome.status !== "ok" && outcome.outputs.length > 0) throw new Error("a program outcome that is not ok carries no outputs");
  const outputs: ProgramWorkerOutput[] = [];
  for (const declared of outcome.outputs) {
    if (!isOutputName(declared.name) || outputs.some((output) => output.name === declared.name)) throw new Error(`unexpected program output ${declared.name}`);
    const frame = await readFrameHead(parser);
    if (frame.digest !== declared.digest || frame.bytes !== declared.bytes) throw new Error(`program output ${declared.name} does not match its outcome`);
    const path = join(directory, declared.name);
    await copyFrameBody(parser, frame, path);
    outputs.push({ name: declared.name, digest: declared.digest, bytes: declared.bytes, mediaType: declared.mediaType, path });
  }
  await finishFrames(parser, source);
  return { outcome, outputs };
}

/** The deployed assembly worker's POST /program, with a Google ID token for its origin. */
export class ProgramWorkerClient implements StudioProgramWorker {
  private readonly endpoint: string;
  private readonly audience: string;
  private readonly send: (input: string, init: RequestInit) => Promise<Response>;
  private readonly token: () => Promise<string>;

  constructor(options: ProgramWorkerClientOptions) {
    this.audience = new URL(options.url).origin;
    this.endpoint = `${options.url.replace(/\/+$/, "")}/program`;
    this.send = options.fetch ?? ((input, init) => fetch(input, init));
    this.token = options.token ?? (() => runtimeIdToken(this.audience));
  }

  async render(plan: StudioProgramPlan, inputs: ProgramInputSource[]): Promise<ProgramWorkerResult> {
    const refused = refusalBeforeSend(plan, inputs);
    if (refused) return refusedResult(refused);
    const planBytes = programPlanBytes(plan);
    const planDigest = sha256Digest(planBytes);
    const token = await this.token();
    if (!token || /[\r\n]/.test(token)) throw new Error("Program worker IAM token issuance failed");
    const directory = await mkdtemp(join(tmpdir(), "l-edit-program-"));
    try {
      const response = await this.send(this.endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/octet-stream",
          "x-backlot-program": encodeProgramHeader({ jobId: randomUUID(), planDigest, inputCount: inputs.length }),
        },
        body: requestBody(requestFrames(planBytes, planDigest, inputs)),
      });
      if (!response.ok || response.body === null) {
        const excerpt = await response.text().catch(() => "");
        throw new Error(`Program worker HTTP error (${response.status}): ${excerpt.slice(0, 200)}`);
      }
      // Bun's fetch body is a web stream; Node's adapter is typed for stream/web. The runtime object is the same.
      const body = response.body as unknown as WebReadableStream;
      const received = await receiveReply(Readable.fromWeb(body), directory);
      return { outcome: received.outcome, outputs: received.outputs, release: () => rm(directory, { recursive: true, force: true }) };
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }
}

/**
 * The same child, run on this host for tests and local runs. Refused when NODE_ENV is production: the worker is the only
 * renderer there. The child is `bun run program.ts` with the same framed stdin and stdout as the worker.
 */
export function localProgramRunner(options: LocalProgramOptions = {}): StudioProgramWorker {
  if (process.env.NODE_ENV === "production") throw new Error("localProgramRunner is refused when NODE_ENV is production");
  const spawnChild = options.spawnChild ?? spawn;
  const budgetMs = options.deadlineMs ?? PROGRAM_RENDER_MS;
  return {
    async render(plan, inputs) {
      const refused = refusalBeforeSend(plan, inputs);
      if (refused) return refusedResult(refused);
      const planBytes = programPlanBytes(plan);
      const planDigest = sha256Digest(planBytes);
      const header = encodeProgramHeader({ jobId: randomUUID(), planDigest, inputCount: inputs.length });
      const directory = await mkdtemp(join(tmpdir(), "l-edit-local-"));
      const child = spawnChild(process.execPath, ["run", PROGRAM_PATH, header, String(budgetMs)], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: tmpdir(), LANG: "C.UTF-8", STUDIO_CONTRACTS_DIR: CONTRACTS_DIR, L_EDIT_FONT_DIR: FONT_DIR },
      });
      const exited = Promise.withResolvers<number | null>();
      exited.promise.catch(() => { });
      child.once("error", (error) => exited.reject(error));
      child.once("close", (code) => exited.resolve(code));
      const stderr: Buffer[] = [];
      let stderrBytes = 0;
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderrBytes < 65_536) {
          stderr.push(chunk);
          stderrBytes += chunk.length;
        }
      });
      child.stdin.on("error", () => { });
      const reply = replyStream(child.stdout);
      // The child stops itself at its budget. This kill is the backstop for a child that stops answering.
      const backstop = setTimeout(() => child.kill("SIGKILL"), budgetMs + 60_000);
      let requestError: Error | undefined;
      try {
        const frames = Readable.from(requestFrames(planBytes, planDigest, inputs));
        frames.on("error", (error: Error) => {
          requestError = error;
          child.kill("SIGKILL");
        });
        frames.pipe(child.stdin);
        const received = await receiveReply(reply, directory);
        const code = await exited.promise;
        if (code !== 0) throw new Error(`program child exited with ${code}`);
        return { outcome: received.outcome, outputs: received.outputs, release: () => rm(directory, { recursive: true, force: true }) };
      } catch (error) {
        // The reader has stopped. A child held back by the full stream would never close.
        reply.destroy();
        child.kill("SIGKILL");
        const code = await exited.promise.catch(() => null);
        await rm(directory, { recursive: true, force: true });
        const cause = requestError ?? error;
        const message = cause instanceof Error ? cause.message : String(cause);
        throw new Error(`program child failed (exit ${code}): ${message}: ${Buffer.concat(stderr).toString("utf8").slice(-400)}`);
      } finally {
        clearTimeout(backstop);
      }
    },
  };
}
