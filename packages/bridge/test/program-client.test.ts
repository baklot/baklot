import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { FPS, H, W } from "../../assembly/test/program-fixtures.ts";
import type { StudioProgramOutcome, StudioProgramPlan } from "../../core/src/studio/program-render.ts";
import { localProgramRunner, ProgramWorkerClient, replyStream, type ProgramInputSource } from "../src/program-client.ts";
import { copyFrameBody, decodeProgramHeader, encodeProgramHeader, frameHead, programOutcomeFrame, programPlanBytes, readFrameHead, sha256Digest } from "../src/program-framing.ts";
import { FramedMediaStreamParser } from "../src/media-framing.ts";

/** A plan for the refusals that come before any render: its pictures are never read. */
function unrenderedPlan(inputs: readonly { readonly digest: string; readonly mediaType: string; readonly bytes: number }[]): StudioProgramPlan {
  return {
    schemaVersion: 1, kind: "cut", profile: "cut-v1", fps: FPS, width: W, height: H, frames: null,
    picture: null, sound: null, textFree: false,
    measure: { frames: false, loudness: false, stems: false, levels: false, joins: false, spans: [], pauses: [], probe: [] },
    archive: null, inputs: [...inputs],
  };
}

function neverStarted(): typeof spawn {
  return (() => {
    throw new Error("a child was started");
  }) as unknown as typeof spawn;
}

function neverSent(): typeof fetch {
  return (async () => {
    throw new Error("a request was sent");
  }) as unknown as typeof fetch;
}

function placeholderSources(count: number, bytes: number): ProgramInputSource[] {
  return Array.from({ length: count }, (_, i) => ({
    digest: `sha256:${i.toString(16).padStart(64, "0")}`, mediaType: "video/mp4", bytes,
    open: async () => new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
  }));
}

/** A stand-in for the program child that does only what the real one does last: it streams a prepared reply to stdout, then exits. */
const REPLAY_CHILD = `
const { createReadStream } = require("node:fs");
(async () => {
  for await (const chunk of createReadStream(process.argv[1], { highWaterMark: 65536 })) await new Promise((resolve) => process.stdout.write(chunk, resolve));
})();
`;

/** A child that writes `head` bytes, waits for a line on stdin, writes `tail` bytes and exits. */
const GATED_CHILD = `
const [head, tail] = process.argv.slice(1).map(Number);
process.stdout.write(Buffer.alloc(head, 1));
(async () => {
  for await (const _ of process.stdin) break;
  process.stdout.write(Buffer.alloc(tail, 2));
})();
`;

/** The runner's spawner with its child replaced by `script`. The arguments the runner chose for the real child are dropped. */
function spawnScript(script: string, ...args: string[]): typeof spawn {
  return ((command: string, _args: readonly string[], options: Parameters<typeof spawn>[2]) => spawn(command, ["-e", script, ...args], options)) as typeof spawn;
}

/** One output of a prepared reply. `sent` replaces its bytes on the wire: the frame still names the digest of `body`, which `sent` does not have. */
interface ReplyOutput {
  readonly name: "program" | "preview";
  readonly body: Buffer;
  readonly sent?: Buffer;
}

/** An ok reply: the outcome frame, then one frame per output. */
function framedReply(outputs: readonly ReplyOutput[]): Buffer {
  const outcome: StudioProgramOutcome = {
    schemaVersion: 1, status: "ok", reason: null, detail: "",
    outputs: outputs.map(({ name, body }) => ({ name, digest: sha256Digest(body), bytes: body.length, mediaType: "video/mp4" })),
    facts: { frames: 1, fps: FPS, width: W, height: H, videoCodec: "h264", audioCodec: null, sampleRate: null, channels: null },
    measurements: [], probes: [], silences: [],
    tool: { name: "ffmpeg", version: "test" }, wallMs: 1,
  };
  return Buffer.concat([programOutcomeFrame(outcome), ...outputs.flatMap(({ body, sent }) => [frameHead(sha256Digest(body), body.length), sent ?? body])]);
}

/**
 * Holds every turn of this process's event loop for `ms` milliseconds, as a loaded runner does, and lets go after five seconds
 * so that a test that hangs cannot hold the loop for the rest of the run. Only real time can stand in for a host that falls
 * behind a child that is exiting, so this test cannot use a fake clock. Returns the release.
 */
function holdLoop(ms: number): () => void {
  const letGo = performance.now() + 5_000;
  const timer = setInterval(() => {
    const now = performance.now();
    if (now > letGo) clearInterval(timer);
    else while (performance.now() < now + ms) { /* held */ }
  }, 0);
  timer.unref();
  return () => clearInterval(timer);
}

describe("the local program runner's refusals", () => {
  test("refuses to construct when NODE_ENV is production", () => {
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      expect(() => localProgramRunner()).toThrow("refused when NODE_ENV is production");
    } finally {
      if (before === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = before;
    }
  });

  test("more than 256 inputs are refused as too_large, before a child starts", async () => {
    const inputs = placeholderSources(257, 1);
    const result = await localProgramRunner({ spawnChild: neverStarted() }).render(unrenderedPlan(inputs), inputs);
    expect(result.outcome).toMatchObject({ status: "refused", reason: "too_large" });
    expect(result.outputs).toEqual([]);
  });

  test("inputs whose total exceeds 4 GiB are refused as too_large, before a child starts", async () => {
    const inputs = placeholderSources(2, 3 * 1024 * 1024 * 1024);
    const result = await localProgramRunner({ spawnChild: neverStarted() }).render(unrenderedPlan(inputs), inputs);
    expect(result.outcome).toMatchObject({ status: "refused", reason: "too_large" });
  });

  test("an input longer than its declared size stops the request, and the error names that cause", async () => {
    const payload = Buffer.from("12345678");
    const inputs: ProgramInputSource[] = [{
      digest: sha256Digest(payload.subarray(0, 4)), mediaType: "video/mp4", bytes: 4,
      open: async () => new ReadableStream<Uint8Array>({ start: (controller) => { controller.enqueue(payload); controller.close(); } }),
    }];
    await expect(localProgramRunner().render(unrenderedPlan(inputs), inputs)).rejects.toThrow("longer than its declared size");
  }, 60_000);

  test("supplied inputs that differ from the plan's are refused as input_mismatch, before a child starts", async () => {
    const supplied = placeholderSources(1, 4);
    const plan = unrenderedPlan([{ digest: `sha256:${"f".repeat(64)}`, mediaType: "video/mp4", bytes: 4 }]);
    const result = await localProgramRunner({ spawnChild: neverStarted() }).render(plan, supplied);
    expect(result.outcome).toMatchObject({ status: "refused", reason: "input_mismatch" });
  });
});

describe("the local program runner's reply", () => {
  test("a child's last bytes reach a reader that was not listening when the child exited", async () => {
    const child = spawn(process.execPath, ["-e", GATED_CHILD, "100", "30000"], { stdio: ["pipe", "pipe", "ignore"] });
    const closed = once(child, "close");
    const parser = new FramedMediaStreamParser(replyStream(child.stdout));
    expect(await parser.getExactBytes(100)).toEqual(Buffer.alloc(100, 1));
    // The reader has taken the head and listens for nothing. The child then writes its tail and exits, and Bun resumes its stdout.
    child.stdin.write("go\n");
    await closed;
    expect(await parser.getExactBytes(30_000)).toEqual(Buffer.alloc(30_000, 2));
  }, 30_000);

  test("a reply the child finished while the host was busy is read whole", async () => {
    const dir = mkdtempSync(join(tmpdir(), "l-edit-reply-"));
    try {
      const body = randomBytes(2 * 1024 * 1024);
      const path = join(dir, "reply");
      writeFileSync(path, framedReply([{ name: "program", body }]));
      const runner = localProgramRunner({ spawnChild: spawnScript(REPLAY_CHILD, path) });
      const result = await runner.render(unrenderedPlan([]), []).finally(holdLoop(20));
      try {
        expect(result.outcome).toMatchObject({ status: "ok" });
        expect(result.outputs).toHaveLength(1);
        expect(readFileSync(result.outputs[0]!.path)).toEqual(body);
      } finally {
        await result.release();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("a reply that stops the reader while the child is held back by a full stream does not leave the child open", async () => {
    const dir = mkdtempSync(join(tmpdir(), "l-edit-reply-"));
    try {
      // The first output's bytes are not its digest, which the reader finds only at the end of its 16 MiB. The reader is the slow
      // side of the pipe, so by then the stream is full and the child is blocked on the 8 MiB output that follows.
      const body = randomBytes(16 * 1024 * 1024);
      const corrupt = Buffer.from(body);
      corrupt[0] = corrupt[0]! ^ 1;
      const path = join(dir, "reply");
      writeFileSync(path, framedReply([{ name: "program", body, sent: corrupt }, { name: "preview", body: randomBytes(8 * 1024 * 1024) }]));
      const runner = localProgramRunner({ spawnChild: spawnScript(REPLAY_CHILD, path) });
      // A plain await: under Bun, `rejects` on a promise that never settles hangs the run past the test's timeout.
      const failure = await runner.render(unrenderedPlan([]), []).then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain("do not match its digest");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("the assembly worker client's refusals", () => {
  test("refuses too_large and sends no request", async () => {
    const client = new ProgramWorkerClient({ url: "http://127.0.0.1:9", fetch: neverSent(), token: async () => "test-token" });
    const inputs = placeholderSources(257, 1);
    const result = await client.render(unrenderedPlan(inputs), inputs);
    expect(result.outcome).toMatchObject({ status: "refused", reason: "too_large" });
    expect(result.outputs).toEqual([]);
  });

  test("a token that carries a line break is refused before a request is sent", async () => {
    const client = new ProgramWorkerClient({ url: "http://127.0.0.1:9", fetch: neverSent(), token: async () => "bad\ntoken" });
    const inputs = placeholderSources(1, 4);
    await expect(client.render(unrenderedPlan(inputs), inputs)).rejects.toThrow("token issuance failed");
  });
});

describe("the framing both ends share", () => {
  test("a frame reads back exactly, and a frame whose bytes are not its digest is refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "l-edit-framing-"));
    try {
      const payload = Buffer.from("the rendered bytes");
      const digest = sha256Digest(payload);
      const good = new FramedMediaStreamParser(Readable.from([Buffer.concat([frameHead(digest, payload.length), payload])]));
      const head = await readFrameHead(good);
      expect(head).toEqual({ digest, bytes: payload.length });
      await copyFrameBody(good, head, join(dir, "good"));
      expect(readFileSync(join(dir, "good"))).toEqual(payload);

      const wrong = new FramedMediaStreamParser(Readable.from([Buffer.concat([frameHead(sha256Digest(Buffer.from("other")), payload.length), payload])]));
      const mismatched = await readFrameHead(wrong);
      await expect(copyFrameBody(wrong, mismatched, join(dir, "wrong"))).rejects.toThrow("do not match its digest");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the canonical plan bytes do not depend on key order, and drop undefined fields", () => {
    expect(programPlanBytes({ b: 1, a: { d: 2, c: undefined } }).toString("utf8")).toBe('{"a":{"d":2},"b":1}');
    expect(programPlanBytes({ a: { d: 2, c: 3 }, b: 1 })).toEqual(programPlanBytes({ b: 1, a: { c: 3, d: 2 } }));
  });

  test("a request header round-trips, and a malformed one is not a request", () => {
    const digest = sha256Digest(Buffer.from("plan"));
    const header = encodeProgramHeader({ jobId: "job-1", planDigest: digest, inputCount: 3 });
    expect(decodeProgramHeader(header)).toEqual({ jobId: "job-1", planDigest: digest, inputCount: 3 });
    expect(decodeProgramHeader(encodeProgramHeader({ jobId: "job-1", planDigest: "sha256:xyz", inputCount: 3 }))).toBeNull();
    expect(decodeProgramHeader(encodeProgramHeader({ jobId: "job-1", planDigest: digest, inputCount: -1 }))).toBeNull();
    expect(decodeProgramHeader("bm90IGpzb24")).toBeNull();
    expect(decodeProgramHeader(undefined)).toBeNull();
  });
});
