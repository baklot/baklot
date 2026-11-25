// The sandboxed child of POST /program (L-EDIT 5.5). It reads one framed plan and its inputs from stdin, renders them with
// the declared commands (renderProgram, every process through runToolCommand), and writes the framed outcome and then the
// framed outputs to stdout. A refusal writes its outcome and nothing else. Run as:
//   bun run program.ts <x-backlot-program header> <render budget in milliseconds>
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { localInputName, renderProgram, type ProgramRunner, type RenderedFile } from "../../assembly/src/program/index.ts";
import { validateStudioProgramPlan, type StudioProgramOutcome, type StudioProgramPlan } from "../../core/src/studio/program-render.ts";
import { readStudioToolRegistry, type StudioToolRegistry } from "../../pipeline/src/hosted/studio/tools.ts";
import { FramedMediaStreamParser, writeFramedMediaStream } from "../src/media-framing.ts";
import {
  copyFrameBody, decodeProgramHeader, ffmpegVersionOf, finishFrames, PROGRAM_INPUT_BYTES, PROGRAM_INPUT_COUNT, PROGRAM_PLAN_BYTES,
  programOutcome, readFrameHead, sha256Digest, writeFramedProgramOutcome, type ProgramHeader, type ProgramReason,
} from "../src/program-framing.ts";
import { runToolCommand } from "../src/tool-command.ts";

/** A request the child refuses. The outcome names `reason`, and nothing renders. */
class Refusal extends Error {
  constructor(readonly reason: ProgramReason, message: string) {
    super(message);
  }
}

const FONT_DIRECTORY = process.env.L_EDIT_FONT_DIR ?? "/opt/l-edit/fonts";
const FONTS = {
  serif: join(FONT_DIRECTORY, "source-serif-4-latin-opsz-normal.woff2"),
  sans: join(FONT_DIRECTORY, "atkinson-hyperlegible-next-latin-wght-normal.woff2"),
};

interface Job {
  readonly header: ProgramHeader;
  readonly stdin: Readable;
  readonly registry: StudioToolRegistry;
  readonly directory: string;
  readonly deadlineAt: number;
  readonly started: number;
}

interface Reply {
  readonly outcome: StudioProgramOutcome;
  readonly files: readonly RenderedFile[];
}

function describe(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

/** The declared input count and total size, read before the plan is checked so a plan too large for a request is named so. */
function declaredInputs(raw: unknown): { readonly count: number; readonly bytes: number } {
  const listed: unknown = typeof raw === "object" && raw !== null && "inputs" in raw ? raw.inputs : undefined;
  const inputs: unknown[] = Array.isArray(listed) ? listed : [];
  let bytes = 0;
  for (const input of inputs) {
    const size: unknown = typeof input === "object" && input !== null && "bytes" in input ? input.bytes : undefined;
    if (typeof size === "number" && size > 0) bytes += size;
  }
  return { count: inputs.length, bytes };
}

/** Reads the plan frame. Its digest must be the request's planDigest, and its bytes must be that digest. */
async function readPlanFrame(parser: FramedMediaStreamParser, header: ProgramHeader): Promise<Buffer> {
  try {
    const frame = await readFrameHead(parser);
    if (frame.digest !== header.planDigest) throw new Refusal("invalid_plan", "the plan frame is not the planDigest in the request");
    if (frame.bytes < 1 || frame.bytes > PROGRAM_PLAN_BYTES) throw new Refusal("invalid_plan", "the plan is outside its size limit");
    const bytes = await parser.getExactBytes(frame.bytes);
    if (sha256Digest(bytes) !== frame.digest) throw new Refusal("invalid_plan", "the plan bytes are not their digest");
    return bytes;
  } catch (error) {
    throw error instanceof Refusal ? error : new Refusal("invalid_plan", describe(error));
  }
}

/** The validated plan. Every size is checked before the plan's inputs are read. */
async function readPlan(parser: FramedMediaStreamParser, header: ProgramHeader): Promise<StudioProgramPlan> {
  const bytes = await readPlanFrame(parser, header);
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw new Refusal("invalid_plan", "the plan is not JSON");
  }
  const declared = declaredInputs(raw);
  if (declared.count > PROGRAM_INPUT_COUNT || declared.bytes > PROGRAM_INPUT_BYTES) {
    throw new Refusal("too_large", `the plan names ${declared.count} inputs totalling ${declared.bytes} bytes`);
  }
  const checked = validateStudioProgramPlan(raw);
  if (!checked.valid) throw new Refusal("invalid_plan", "the plan does not satisfy its schema");
  if (checked.value.inputs.length !== header.inputCount) throw new Refusal("invalid_plan", "the request and the plan name different input counts");
  return checked.value;
}

/** Plans, verifies and renders one request. Refusals return an outcome; only a broken stream or a bug throws. */
async function execute(job: Job): Promise<Reply> {
  const version = ffmpegVersionOf(job.registry);
  const refused = (reason: ProgramReason, detail: string): Reply => ({
    outcome: programOutcome({ status: "refused", reason, detail, ffmpegVersion: version, wallMs: Date.now() - job.started }),
    files: [],
  });
  if (job.header.inputCount > PROGRAM_INPUT_COUNT) {
    return refused("too_large", `the request names ${job.header.inputCount} inputs, and at most ${PROGRAM_INPUT_COUNT} are allowed`);
  }
  const parser = new FramedMediaStreamParser(job.stdin);
  let plan: StudioProgramPlan;
  try {
    plan = await readPlan(parser, job.header);
  } catch (error) {
    return error instanceof Refusal ? refused(error.reason, error.message) : refused("invalid_plan", describe(error));
  }

  // Each frame's declared digest and size are checked against the plan before its bytes are written. Its bytes are checked
  // against the digest as they finish copying, and a failure stops the request before any render begins.
  const named = new Map(plan.inputs.map((input) => [input.digest, input] as const));
  const seen = new Set<string>();
  try {
    for (let index = 0; index < plan.inputs.length; index++) {
      const frame = await readFrameHead(parser);
      const input = named.get(frame.digest);
      if (!input || seen.has(frame.digest) || input.bytes !== frame.bytes) {
        throw new Refusal("input_mismatch", `frame ${index + 1} is not an input of the plan at its declared size`);
      }
      seen.add(frame.digest);
      await copyFrameBody(parser, frame, join(job.directory, localInputName(frame.digest)));
    }
    await finishFrames(parser, job.stdin);
  } catch (error) {
    return error instanceof Refusal ? refused(error.reason, error.message) : refused("input_mismatch", describe(error));
  }

  // The render budget is spent one tool command at a time: each command gets what remains, and runToolCommand kills a
  // command that runs past it with its process group. The outcome then reports a timeout, not a render failure.
  const clock = { timedOut: false };
  const run: ProgramRunner = async (tool, id, params, workspace) => {
    const remaining = job.deadlineAt - Date.now();
    if (remaining <= 0) {
      clock.timedOut = true;
      throw new Error("the render deadline expired");
    }
    try {
      return await runToolCommand(job.registry, tool, id, params, { ...workspace, deadlineMs: remaining });
    } catch (error) {
      if (error instanceof Error && error.message === "tool command timed out") clock.timedOut = true;
      throw error;
    }
  };
  const rendered = await renderProgram(plan, { directory: job.directory, fonts: FONTS, run, ffmpegVersion: version });
  if (clock.timedOut && rendered.outcome.status !== "ok") {
    return {
      outcome: programOutcome({ status: "failed", reason: "timeout", detail: "the render deadline expired", ffmpegVersion: version, wallMs: Date.now() - job.started }),
      files: [],
    };
  }
  return { outcome: rendered.outcome, files: rendered.files };
}

async function main(): Promise<void> {
  const started = Date.now();
  const header = decodeProgramHeader(process.argv[2]);
  const budget = Number(process.argv[3]);
  if (!header || !Number.isSafeInteger(budget) || budget < 1) throw new Error("the program child was started with an invalid header or budget");
  const registry = readStudioToolRegistry(process.env.STUDIO_CONTRACTS_DIR ?? "/app/contracts/studio");
  const directory = await mkdtemp(join(tmpdir(), "l-edit-job-"));
  try {
    const reply = await execute({ header, stdin: process.stdin, registry, directory, deadlineAt: started + budget, started });
    writeFramedProgramOutcome(reply.outcome, process.stdout);
    await writeFramedMediaStream(reply.files.map((file) => ({ digest: file.digest, path: file.path, size: file.bytes })), process.stdout);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`L-EDIT program child failed: ${describe(error)}`);
    process.exitCode = 1;
  });
}
