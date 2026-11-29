import { describe, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess, type SpawnSyncReturns } from "node:child_process";
import { connect, type ClientHttp2Session } from "node:http2";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { renderProgram } from "../../assembly/src/program/index.ts";
import { FPS, H, jobDirectory, registry, runner, signatureTake, stage, W } from "../../assembly/test/program-fixtures.ts";
import { validateStudioProgramOutcome, type StudioProgramOutcome, type StudioProgramPlan } from "../../core/src/studio/program-render.ts";
import { requireConfinedChild, requireProgramCanary, type ChildRunner, type ProgramCanaryFixture, type ProgramCanaryPost } from "../assembly-worker/assembly-canary.ts";
import { createAssemblyServer, type ProgramTiming } from "../assembly-worker/server.ts";
import { localProgramRunner, ProgramWorkerClient, type ProgramInputSource } from "../src/program-client.ts";
import { encodeProgramHeader, frameHead, programPlanBytes, sha256Digest } from "../src/program-framing.ts";
import { postHttp2 } from "../src/sandbox-canary.ts";
import { assertConfined, SANDBOX_LAUNCHER } from "../src/sandbox-launch.ts";

const PROGRAM_CHILD = fileURLToPath(new URL("../assembly-worker/program.ts", import.meta.url));
const CANARY = fileURLToPath(new URL("../assembly-worker/assembly-canary.ts", import.meta.url));
const CONTRACTS = fileURLToPath(new URL("../../../contracts/studio/", import.meta.url));
const FONTS = fileURLToPath(new URL("../../identity/assets/fonts/", import.meta.url));
/** The path the worker's sandboxed child has inside the image. The fake launcher maps it to this checkout. */
const IMAGE_CHILD = "/app/packages/bridge/assembly-worker/program.ts";

interface Take {
  readonly digest: string;
  readonly bytes: number;
  readonly path: string;
}

function take(path: string): Take {
  return { digest: sha256Digest(readFileSync(path)), bytes: statSync(path).size, path };
}

/** The three-shot cut of program-render.test.ts: three takes, a cut, then a six-frame dissolve. 114 frames at the fixture rate. */
function threeShots(dir: string): { readonly takes: Take[]; readonly plan: StudioProgramPlan } {
  const paths = [join(dir, "a.mp4"), join(dir, "b.mp4"), join(dir, "c.mp4")];
  signatureTake(paths[0]!, 1, 16, 3, 64);
  signatureTake(paths[1]!, 2, 100, 2, 60);
  signatureTake(paths[2]!, 1, 30, 5, 40);
  const takes = paths.map((path) => take(path));
  const [a, b, c] = takes as [Take, Take, Take];
  const plan: StudioProgramPlan = {
    schemaVersion: 1, kind: "cut", profile: "cut-v1", fps: FPS, width: W, height: H, frames: 114,
    picture: {
      items: [
        { id: "a", input: a.digest, inFrame: 0, outFrame: 30, grade: null },
        { id: "b", input: b.digest, inFrame: 0, outFrame: 60, grade: null },
        { id: "c", input: c.digest, inFrame: 0, outFrame: 30, grade: null },
      ],
      joins: [{ after: 0, method: "cut", frames: 0 }, { after: 1, method: "dissolve", frames: 6 }],
      titles: [],
    },
    sound: null, textFree: false,
    measure: { frames: true, loudness: false, stems: false, levels: false, joins: false, spans: [], pauses: [], probe: [] },
    archive: null,
    inputs: takes.map((t) => ({ digest: t.digest, mediaType: "video/mp4", bytes: t.bytes })),
  };
  return { takes, plan };
}

/** The framed request body: the plan frame under its digest, then each take's frame. */
function framedRequest(plan: unknown, takes: readonly Take[]): { readonly body: Buffer; readonly planDigest: string } {
  const planBytes = programPlanBytes(plan);
  const planDigest = sha256Digest(planBytes);
  const parts = [frameHead(planDigest, planBytes.length), planBytes];
  for (const t of takes) parts.push(frameHead(t.digest, t.bytes), readFileSync(t.path));
  return { body: Buffer.concat(parts), planDigest };
}

function hostEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: tmpdir(), LANG: "C.UTF-8",
    STUDIO_CONTRACTS_DIR: CONTRACTS, L_EDIT_FONT_DIR: FONTS,
  };
}

function fontFiles(): { readonly serif: string; readonly sans: string } {
  return {
    serif: join(FONTS, "source-serif-4-latin-opsz-normal.woff2"),
    sans: join(FONTS, "atkinson-hyperlegible-next-latin-wght-normal.woff2"),
  };
}

interface ChildReply {
  readonly code: number | null;
  readonly outcome: StudioProgramOutcome;
  /** Every byte after the outcome: the output frames. A refusal leaves none. */
  readonly rest: Buffer;
}

function splitReply(stdout: Buffer, code: number | null): ChildReply {
  const length = stdout.readUInt32BE(0);
  const checked = validateStudioProgramOutcome(JSON.parse(stdout.subarray(4, 4 + length).toString("utf8")) as unknown);
  if (!checked.valid) throw new Error("the reply carries no valid outcome");
  return { code, outcome: checked.value, rest: stdout.subarray(4 + length) };
}

/** Runs program.ts on this host with `body` on stdin, and splits its framed reply. */
async function runChild(body: Buffer, header: string, budgetMs = 1_800_000): Promise<ChildReply> {
  const child = spawn(process.execPath, ["run", PROGRAM_CHILD, header, String(budgetMs)], {
    stdio: ["pipe", "pipe", "pipe"], env: hostEnv(),
  });
  const out: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
  child.stderr.on("data", () => { });
  child.stdin.on("error", () => { });
  child.stdin.end(body);
  const [code] = (await once(child, "close")) as [number | null, NodeJS.Signals | null];
  return splitReply(Buffer.concat(out), code);
}

function headerFor(planDigest: string, inputCount: number): string {
  return encodeProgramHeader({ jobId: "worker-test", planDigest, inputCount });
}

/** A launcher stand-in. The sandbox operations are answered here; the child runs on this host, unconfined, with the same argv. */
interface FakeLauncher {
  readonly ops: string[];
  readonly spawnChild: typeof spawn;
}

function scriptChild(script: string): ChildProcess {
  return spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "" } });
}

function fakeLauncher(misbehave: { readonly exec?: string; readonly delete?: string } = {}): FakeLauncher {
  const ops: string[] = [];
  const spawnChild = ((command: string, args: readonly string[]) => {
    if (command !== SANDBOX_LAUNCHER) throw new Error(`unexpected command ${command}`);
    const op = args[0] === "exec" ? (args.includes("/bin/sh") ? "ready" : "exec") : (args[0] ?? "");
    ops.push(op);
    if (op === "run") assertConfined(args);
    if (op === "ready") return scriptChild(`process.stdout.write(${JSON.stringify(args.at(-1) ?? "")})`);
    if (op === "exec" && misbehave.exec !== undefined) return scriptChild(misbehave.exec);
    if (op === "exec") {
      const argv = args.slice(args.indexOf("--") + 1).map((part, index) => (index === 0 ? process.execPath : part === IMAGE_CHILD ? PROGRAM_CHILD : part));
      return spawn(argv[0]!, argv.slice(1), { stdio: ["pipe", "pipe", "pipe"], env: hostEnv() });
    }
    return scriptChild(op === "delete" && misbehave.delete !== undefined ? misbehave.delete : "");
  }) as unknown as typeof spawn;
  return { ops, spawnChild };
}

interface Worker {
  readonly origin: string;
  readonly launcher: FakeLauncher;
  readonly removalFailures: () => number;
}

/** Runs the real assembly server, with the fake launcher, for the duration of `use`. */
async function withWorker<T>(timing: ProgramTiming, use: (worker: Worker) => Promise<T>, misbehave: { readonly exec?: string; readonly delete?: string } = {}): Promise<T> {
  const launcher = fakeLauncher(misbehave);
  let failures = 0;
  const server = createAssemblyServer(launcher.spawnChild, () => { failures++; }, timing);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  try {
    return await use({ origin: `http://127.0.0.1:${address.port}`, launcher, removalFailures: () => failures });
  } finally {
    const closed = once(server, "close");
    server.close();
    await closed;
  }
}

/** The client's fetch, carried over the cleartext HTTP/2 the test server speaks. */
function h2Fetch(): typeof fetch {
  const send = async (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const session: ClientHttp2Session = connect(url.origin);
    session.on("error", () => { });
    const stream = session.request({ ":method": "POST", ":path": url.pathname, ...(init.headers as Record<string, string>) });
    const upload = (async () => {
      const reader = (init.body as ReadableStream<Uint8Array>).getReader();
      for (; ;) {
        const { done, value } = await reader.read();
        if (done) break;
        stream.write(value);
      }
      stream.end();
    })();
    upload.catch(() => stream.destroy());
    const { promise, resolve, reject } = Promise.withResolvers<number>();
    stream.once("response", (headers) => resolve(Number(headers[":status"])));
    stream.once("error", reject);
    const status = await promise;
    stream.once("close", () => session.close());
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        stream.on("data", (chunk: Uint8Array) => controller.enqueue(chunk));
        stream.once("end", () => controller.close());
        stream.once("error", (error: Error) => controller.error(error));
      },
    });
    return new Response(body, { status });
  };
  return send as unknown as typeof fetch;
}

function clientFor(origin: string): ProgramWorkerClient {
  return new ProgramWorkerClient({ url: origin, fetch: h2Fetch(), token: async () => "test-token" });
}

function sources(takes: readonly Take[]): ProgramInputSource[] {
  return takes.map((t) => ({
    digest: t.digest, mediaType: "video/mp4", bytes: t.bytes,
    open: async () => Bun.file(t.path).stream(),
  }));
}

describe("the local program runner", () => {
  test("renders the three-shot cut to the outcome and outputs the renderer gives when called directly", async () => {
    const { takes, plan } = threeShots(jobDirectory());
    const local = await localProgramRunner().render(plan, sources(takes));
    try {
      const directory = jobDirectory();
      for (const t of takes) stage(directory, t.path, "video/mp4");
      const direct = await renderProgram(plan, { directory, fonts: fontFiles(), run: runner, ffmpegVersion: registry.byId.ffmpeg!.version });
      const { wallMs: _localWall, ...localOutcome } = local.outcome;
      const { wallMs: _directWall, ...directOutcome } = direct.outcome;
      // Each run uses its own private directory. Compare the probe's full template and the same output basename, not that directory.
      const withoutWorkspace = (outcome: typeof localOutcome) => ({ ...outcome, measurements: outcome.measurements.map((measurement) =>
        measurement.command === "l-edit-probe" ? { ...measurement, argv: measurement.argv.map((arg, index) =>
          index === measurement.argv.length - 1 ? `<workspace>/${basename(arg)}` : arg) } : measurement) });
      expect(withoutWorkspace(localOutcome)).toEqual(withoutWorkspace(directOutcome));
      expect(local.outcome).toMatchObject({ status: "ok", facts: { frames: 114, fps: FPS, width: W, height: H, videoCodec: "h264" } });
      expect(local.outputs.map(({ name, digest, bytes, mediaType }) => ({ name, digest, bytes, mediaType })))
        .toEqual(direct.files.map(({ name, digest, bytes, mediaType }) => ({ name, digest, bytes, mediaType })));
      for (const output of local.outputs) expect(sha256Digest(readFileSync(output.path))).toBe(output.digest);
    } finally {
      await local.release();
    }
  }, 240_000);
});

describe("the sandboxed child of POST /program", () => {
  test("a truncated request is refused, with no outputs, whether the cut falls in the plan or in an input", async () => {
    const dir = mkdtempSync(join(tmpdir(), "l-edit-worker-"));
    try {
      const { takes, plan } = threeShots(dir);
      const { body, planDigest } = framedRequest(plan, takes);
      const inInput = await runChild(body.subarray(0, body.length - 4096), headerFor(planDigest, 3));
      expect(inInput.outcome).toMatchObject({ status: "refused", reason: "input_mismatch" });
      expect(inInput.rest.length).toBe(0);
      const inPlan = await runChild(body.subarray(0, 40), headerFor(planDigest, 3));
      expect(inPlan.outcome).toMatchObject({ status: "refused", reason: "invalid_plan" });
      expect(inPlan.rest.length).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("a plan whose bytes are not the digest of their frame is refused as an invalid plan", async () => {
    const dir = mkdtempSync(join(tmpdir(), "l-edit-worker-"));
    try {
      const { takes, plan } = threeShots(dir);
      const { planDigest } = framedRequest(plan, takes);
      // The frame keeps the request's planDigest, but its bytes are no longer that digest.
      const altered = Buffer.concat([programPlanBytes(plan), Buffer.from(" ")]);
      const inputs = takes.flatMap((t) => [frameHead(t.digest, t.bytes), readFileSync(t.path)]);
      const reply = await runChild(Buffer.concat([frameHead(planDigest, altered.length), altered, ...inputs]), headerFor(planDigest, 3));
      expect(reply.outcome).toMatchObject({ status: "refused", reason: "invalid_plan" });
      expect(reply.rest.length).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("a planDigest in the request that does not match the framed plan is refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "l-edit-worker-"));
    try {
      const { takes, plan } = threeShots(dir);
      const { body } = framedRequest(plan, takes);
      const reply = await runChild(body, headerFor(sha256Digest(Buffer.from("some other plan")), 3));
      expect(reply.outcome).toMatchObject({ status: "refused", reason: "invalid_plan" });
      expect(reply.rest.length).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("an input whose bytes do not match its digest is refused before any output is written", async () => {
    const dir = mkdtempSync(join(tmpdir(), "l-edit-worker-"));
    try {
      const { takes, plan } = threeShots(dir);
      const { planDigest } = framedRequest(plan, takes);
      const tampered = Buffer.from(readFileSync(takes[1]!.path));
      tampered[100] = tampered[100]! ^ 0xff;
      const planBytes = programPlanBytes(plan);
      const body = Buffer.concat([
        frameHead(planDigest, planBytes.length), planBytes,
        frameHead(takes[0]!.digest, takes[0]!.bytes), readFileSync(takes[0]!.path),
        frameHead(takes[1]!.digest, takes[1]!.bytes), tampered,
        frameHead(takes[2]!.digest, takes[2]!.bytes), readFileSync(takes[2]!.path),
      ]);
      const reply = await runChild(body, headerFor(planDigest, 3));
      expect(reply.outcome).toMatchObject({ status: "refused", reason: "input_mismatch" });
      expect(reply.rest.length).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("a child that runs past its budget reports a timeout, with no outputs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "l-edit-worker-"));
    try {
      const { takes, plan } = threeShots(dir);
      const { body, planDigest } = framedRequest(plan, takes);
      const reply = await runChild(body, headerFor(planDigest, 3), 1);
      expect(reply.outcome).toMatchObject({ status: "failed", reason: "timeout" });
      expect(reply.rest.length).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("more than 256 inputs are refused as too_large, by the header and by the plan, before any input is read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "l-edit-worker-"));
    try {
      const { plan } = threeShots(dir);
      const planDigest = sha256Digest(programPlanBytes(plan));
      const byHeader = await runChild(Buffer.alloc(0), headerFor(planDigest, 257));
      expect(byHeader.outcome).toMatchObject({ status: "refused", reason: "too_large" });
      expect(byHeader.rest.length).toBe(0);
      const declared = {
        ...plan,
        inputs: Array.from({ length: 257 }, (_, i) => ({ digest: `sha256:${i.toString(16).padStart(64, "0")}`, mediaType: "video/mp4", bytes: 1 })),
      };
      const declaredBytes = programPlanBytes(declared);
      const declaredDigest = sha256Digest(declaredBytes);
      const byPlan = await runChild(Buffer.concat([frameHead(declaredDigest, declaredBytes.length), declaredBytes]), headerFor(declaredDigest, 1));
      expect(byPlan.outcome).toMatchObject({ status: "refused", reason: "too_large" });
      expect(byPlan.rest.length).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("POST /program through the assembly worker's route", () => {
  test("a header naming more than 256 inputs is refused before any sandbox starts", async () => {
    await withWorker({}, async ({ origin, launcher }) => {
      const header = headerFor(`sha256:${"a".repeat(64)}`, 257);
      const response = await postHttp2(Number(new URL(origin).port), "/program", { "x-backlot-program": header }, Buffer.alloc(0));
      expect(response.status).toBe(200);
      expect(splitReply(response.body, null).outcome).toMatchObject({ status: "refused", reason: "too_large" });
      expect(launcher.ops).toEqual([]);
    });
  }, 60_000);

  test("a malformed header is a 400, and starts nothing", async () => {
    await withWorker({}, async ({ origin, launcher }) => {
      const response = await postHttp2(Number(new URL(origin).port), "/program", { "x-backlot-program": "not base64url!" }, Buffer.alloc(0));
      expect(response.status).toBe(400);
      expect(launcher.ops).toEqual([]);
    });
  }, 60_000);

  test("a render through the worker returns its outcome and verified outputs, in order, and the sandbox is deleted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "l-edit-worker-"));
    try {
      const { takes, plan } = threeShots(dir);
      await withWorker({}, async ({ origin, launcher }) => {
        const result = await clientFor(origin).render({ ...plan, textFree: true }, sources(takes));
        try {
          expect(result.outcome).toMatchObject({ status: "ok", reason: null });
          expect(result.outputs.map((output) => output.name)).toEqual(["program", "text-free"]);
          for (const output of result.outputs) {
            expect(sha256Digest(readFileSync(output.path))).toBe(output.digest);
            expect(statSync(output.path).size).toBe(output.bytes);
          }
          expect(launcher.ops).toEqual(["run", "ready", "exec", "delete"]);
        } finally {
          await result.release();
        }
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);

  test("a request whose budget is spent through the worker comes back as a timeout with no outputs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "l-edit-worker-"));
    try {
      const { takes, plan } = threeShots(dir);
      await withWorker({ renderMs: 1 }, async ({ origin }) => {
        const result = await clientFor(origin).render(plan, sources(takes));
        expect(result.outcome).toMatchObject({ status: "failed", reason: "timeout" });
        expect(result.outputs).toEqual([]);
        await result.release();
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("a truncated upload through the worker is refused, with no outputs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "l-edit-worker-"));
    try {
      const { takes, plan } = threeShots(dir);
      const { body, planDigest } = framedRequest(plan, takes);
      await withWorker({}, async ({ origin }) => {
        const response = await postHttp2(Number(new URL(origin).port), "/program", { "x-backlot-program": headerFor(planDigest, 3) }, body.subarray(0, body.length - 4096));
        expect(response.status).toBe(200);
        const reply = splitReply(response.body, null);
        expect(reply.outcome).toMatchObject({ status: "refused", reason: "input_mismatch" });
        expect(reply.rest.length).toBe(0);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

/** A raw HTTP/2 POST. It reports the status and the trailers the server sent: a clean finish carries `x-backlot-status: ok`. */
function postRaw(port: number, path: string, headers: Record<string, string>, body: Buffer): Promise<{ readonly status: number; readonly trailers: Record<string, unknown> }> {
  const session = connect(`http://127.0.0.1:${port}`);
  session.on("error", () => { });
  const stream = session.request({ ":method": "POST", ":path": path, ...headers });
  const { promise, resolve } = Promise.withResolvers<{ readonly status: number; readonly trailers: Record<string, unknown> }>();
  let status = 0;
  let trailers: Record<string, unknown> = {};
  stream.on("response", (response) => { status = Number(response[":status"]); });
  stream.on("trailers", (received) => { trailers = received; });
  stream.on("error", () => { });
  stream.on("data", () => { });
  stream.on("close", () => {
    session.close();
    resolve({ status, trailers });
  });
  stream.end(body);
  return promise;
}

describe("the worker's failure paths", () => {
  test("a child that exits without an outcome answers 500, and its sandbox is still deleted", async () => {
    await withWorker({}, async ({ origin, launcher }) => {
      const response = await postHttp2(Number(new URL(origin).port), "/program", { "x-backlot-program": headerFor(`sha256:${"b".repeat(64)}`, 0) }, Buffer.alloc(0));
      expect(response.status).toBe(500);
      expect(launcher.ops).toEqual(["run", "ready", "exec", "delete"]);
    }, { exec: "process.exit(3)" });
  }, 60_000);

  test("a sandbox that cannot be deleted is reported once, and its reply is reset rather than completed", async () => {
    await withWorker({}, async ({ origin, launcher, removalFailures }) => {
      const reply = await postRaw(Number(new URL(origin).port), "/program", { "x-backlot-program": headerFor(`sha256:${"b".repeat(64)}`, 0) }, Buffer.alloc(0));
      expect(reply.trailers["x-backlot-status"]).toBeUndefined();
      expect(removalFailures()).toBe(1);
      expect(launcher.ops).toContain("delete");
    }, { delete: "process.exit(3)" });
  }, 60_000);

  test("a reply the worker completes ends with the clean trailer and no reset", async () => {
    await withWorker({}, async ({ origin, launcher }) => {
      const reply = await postRaw(Number(new URL(origin).port), "/program", { "x-backlot-program": headerFor(`sha256:${"b".repeat(64)}`, 0) }, Buffer.alloc(0));
      expect(reply.status).toBe(200);
      expect(reply.trailers["x-backlot-status"]).toBe("ok");
      expect(launcher.ops).toEqual(["run", "ready", "exec", "delete"]);
    });
  }, 60_000);
});


describe("the canary's confinement gate", () => {
  /** A plain host spawn: no sandbox, so whatever the child can read, it prints. */
  const unconfined: ChildRunner = async (argv) => {
    const result: SpawnSyncReturns<Buffer> = spawnSync(argv[0]!, argv.slice(1) as string[], { timeout: 15_000 });
    return { stdout: result.stdout };
  };

  test("a child that can read a file outside its directory fails the gate", async () => {
    const dir = mkdtempSync(join(tmpdir(), "l-edit-canary-"));
    try {
      const secret = `outside-${Date.now()}`;
      const sentinel = join(dir, "unrelated-secret");
      writeFileSync(sentinel, secret);
      await expect(requireConfinedChild(unconfined, sentinel, secret)).rejects.toThrow("read a file outside its directory");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a child that cannot see the sentinel passes the gate", async () => {
    const dir = mkdtempSync(join(tmpdir(), "l-edit-canary-"));
    try {
      const secret = `outside-${Date.now()}`;
      const sentinel = join(dir, "unrelated-secret");
      writeFileSync(sentinel, secret);
      const hidden: ChildRunner = (argv) => unconfined(argv.map((part) => (part === sentinel ? join(dir, "not-here") : part)));
      await requireConfinedChild(hidden, sentinel, secret);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a child that never prints its nonce fails the gate", async () => {
    const dir = mkdtempSync(join(tmpdir(), "l-edit-canary-"));
    try {
      const silent: ChildRunner = async () => ({ stdout: Buffer.alloc(0) });
      await expect(requireConfinedChild(silent, join(dir, "x"), "secret")).rejects.toThrow("did not run");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the canary entry point exits non-zero where the launcher is absent", () => {
    if (existsSync(SANDBOX_LAUNCHER)) return;
    const result = spawnSync(process.execPath, ["run", CANARY], { encoding: "utf8", timeout: 60_000 });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("REFUSED");
  });
});

/** The canary's own POST, over cleartext HTTP/2 to the worker it started, as the deployed canary reaches its server. */
function postTo(origin: string): ProgramCanaryPost {
  const port = Number(new URL(origin).port);
  return (headers, body) => postHttp2(port, "/program", headers, body);
}

describe("the deployed canary's POST /program check", () => {
  /** Two one-second takes at the program's rate and size, each read back from its own file. */
  function canaryFixture(dir: string): ProgramCanaryFixture {
    const takes = ["canary-a.mp4", "canary-b.mp4"].map((name, index) => {
      const path = join(dir, name);
      signatureTake(path, 1, 16 + 60 * index, 3, 64);
      return { path, digest: sha256Digest(readFileSync(path)), bytes: statSync(path).size, frames: FPS };
    });
    return { fps: FPS, width: W, height: H, takes };
  }

  test("a clean reply passes the check", async () => {
    const dir = mkdtempSync(join(tmpdir(), "l-edit-canary-program-"));
    try {
      const fixture = canaryFixture(dir);
      await withWorker({}, async ({ origin }) => {
        await requireProgramCanary(postTo(origin), fixture, join(dir, "out"));
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);

  test("a reply without its clean trailer is refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "l-edit-canary-program-"));
    try {
      const fixture = canaryFixture(dir);
      await withWorker({}, async ({ origin }) => {
        const untrailed: ProgramCanaryPost = async (headers, body) => ({ ...(await postTo(origin)(headers, body)), trailers: {} });
        await expect(requireProgramCanary(untrailed, fixture, join(dir, "out"))).rejects.toThrow("without its clean trailer");
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);

  test("an output whose bytes differ from its digest is refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "l-edit-canary-program-"));
    try {
      const fixture = canaryFixture(dir);
      await withWorker({}, async ({ origin }) => {
        const altered: ProgramCanaryPost = async (headers, body) => {
          const reply = await postTo(origin)(headers, body);
          const bytes = Buffer.from(reply.body);
          bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
          return { ...reply, body: bytes };
        };
        await expect(requireProgramCanary(altered, fixture, join(dir, "out"))).rejects.toThrow("do not match its digest");
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);
});
