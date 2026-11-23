import { describe, expect, test } from "bun:test";
import type { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { FPS, H, W } from "../../assembly/test/program-fixtures.ts";
import type { StudioProgramPlan } from "../../core/src/studio/program-render.ts";
import { localProgramRunner, ProgramWorkerClient, type ProgramInputSource } from "../src/program-client.ts";
import { copyFrameBody, decodeProgramHeader, encodeProgramHeader, frameHead, programPlanBytes, readFrameHead, sha256Digest } from "../src/program-framing.ts";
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
