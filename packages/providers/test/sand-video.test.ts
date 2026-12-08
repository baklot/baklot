import { describe, expect, it } from "bun:test";
import type { ArtifactDigest } from "../../core/src/domain.ts";
import type { GenerationRequest } from "../../core/src/ports.ts";
import { grantTestSpend, paidFetch, withSpendGrant } from "../../core/src/spend-authority.ts";
import { SandClient, SAND_TASKS_URL, type SandFetch, type SandTransport } from "../src/sand-client.ts";
import { SandVideoGenerator } from "../src/sand-video.ts";

const direct: SandTransport = (_endpoint, url, init, fetchFn) => fetchFn!(url, init);
const req = { shot: {} as GenerationRequest["shot"], prompt: "waves", negativePrompt: null, referenceImages: ["frame" as ArtifactDigest], frames: 120, fps: 24, width: 1920, height: 1080, seed: null, settings: { generate_audio: false } } satisfies GenerationRequest;

describe("Sand Ark wire adapter", () => {
  it("sends the approved frame and retrieves an opaque task without leaking credentials to the downloader", async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const fetchFn: SandFetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return Response.json(calls.length === 1 ? { id: "task /+" } : { status: "succeeded", content: { video_url: "https://files.example/video?sig=abc" } });
    };
    const downloads: string[] = [];
    const generator = new SandVideoGenerator({ apiKey: "secret", fetchFn, transport: direct, resolveAssetUrl: async () => "https://assets.example/frame.png", downloadMedia: async (url) => { downloads.push(url); return { bytes: new Uint8Array([1]), mediaType: "video/mp4" }; } });
    expect(await generator.submit("magi-2", req)).toEqual({ providerJobId: "task /+", maxCents: null });
    expect(calls[0]?.url).toBe(SAND_TASKS_URL);
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ model: "magi-2", content: [{ type: "text", text: "waves" }, { type: "image_url", role: "first_frame", image_url: { url: "https://assets.example/frame.png" } }], duration: 5, ratio: "16:9", resolution: "1080p", generate_audio: false });
    expect(await generator.poll("task /+")).toEqual({ kind: "ready", bytes: new Uint8Array([1]), mediaType: "video/mp4", costCents: null });
    expect(calls[1]?.url).toBe(`${SAND_TASKS_URL}/task%20%2F%2B`);
    expect(downloads).toEqual(["https://files.example/video?sig=abc"]);
    expect(calls).toHaveLength(2);
  });

  it("does not repeat a create whose response is lost", async () => {
    let calls = 0;
    const generator = new SandVideoGenerator({ apiKey: "key", transport: direct, fetchFn: async () => { calls++; throw new Error("response lost"); }, resolveAssetUrl: async () => "https://assets.example/frame", downloadMedia: async () => { throw new Error("unused"); } });
    await expect(generator.submit("magi-2", req)).rejects.toThrow("response lost");
    expect(calls).toBe(1);
  });

  it("maps documented states and nested errors, rejecting unknown states", async () => {
    const results = [{ status: "running" }, { status: "failed", error: { code: "Policy", message: "blocked" } }, { status: "mystery" }, { error: { code: "BadRequest", message: "bad input" } }];
    const client = new SandClient("key", async () => Response.json(results.shift(), { status: results.length === 0 ? 400 : 200 }), direct);
    expect(await client.get("a")).toEqual({ status: "running" });
    expect(await client.get("a")).toEqual({ status: "failed", code: "failed", message: "Sand task failed" });
    await expect(client.get("a")).rejects.toThrow("unknown task status");
    await expect(client.get("a")).rejects.toThrow("HTTP 400");
  });
  it("uses the registered spend transport and separates create from retrieval", async () => {
    const calls: string[] = [];
    const fake: SandFetch = async (url, init) => {
      calls.push(`${init?.method} ${url}`);
      return Response.json(init?.method === "POST" ? { id: "id" } : { status: "queued" });
    };
    const generator = new SandVideoGenerator({ apiKey: "key", fetchFn: fake, resolveAssetUrl: async () => "https://assets.example/frame", downloadMedia: async () => { throw new Error("unused"); } });
    await withSpendGrant(grantTestSpend(), async () => {
      await generator.submit("magi-2", req);
      expect(await generator.poll("id")).toEqual({ kind: "pending" });
      await expect(paidFetch("sand.video.poll", SAND_TASKS_URL, { method: "POST" }, fake)).rejects.toThrow();
      await expect(paidFetch("sand.video", `${SAND_TASKS_URL}/id`, { method: "GET" }, fake)).rejects.toThrow();
    });
    expect(calls).toEqual([`POST ${SAND_TASKS_URL}`, `GET ${SAND_TASKS_URL}/id`]);
  });

  it("rejects mismatched dimensions, unsupported negative prompts, and non-HTTPS frames", async () => {
    const generator = new SandVideoGenerator({ apiKey: "key", resolveAssetUrl: async () => "http://assets.example/frame", downloadMedia: async () => { throw new Error("unused"); } });
    await expect(generator.prepareSubmission("magi-2", { ...req, width: 1280, height: 720 })).rejects.toThrow("1080p");
    await expect(generator.prepareSubmission("magi-2", { ...req, negativePrompt: "flicker" })).rejects.toThrow("negative prompt");
    await expect(generator.prepareSubmission("magi-2", req)).rejects.toThrow("HTTPS");
  });

  it("accepts duration boundaries and rejects missing status without exposing vendor error text", async () => {
    const generator = new SandVideoGenerator({ apiKey: "secret", resolveAssetUrl: async () => "https://assets.example/frame?sig=private", downloadMedia: async () => { throw new Error("unused"); } });
    expect((await generator.prepareSubmission("magi-2", { ...req, frames: 96 })).duration).toBe(4);
    expect((await generator.prepareSubmission("magi-2", { ...req, frames: 720 })).duration).toBe(30);
    const client = new SandClient("secret", async () => Response.json({ error: { code: "secret", message: "secret https://assets.example/frame?sig=private" } }), direct);
    await expect(client.get("id")).rejects.toThrow("unknown task status");
    const failed = new SandClient("secret", async () => Response.json({ status: "failed", error: { code: "secret", message: "secret https://assets.example/frame?sig=private" } }), direct);
    expect(await failed.get("id")).toEqual({ status: "failed", code: "failed", message: "Sand task failed" });
  });

  it("rejects a response that identifies a different task", async () => {
    const client = new SandClient("key", async () => Response.json({ id: "other", status: "succeeded", content: { video_url: "https://files.example/video" } }), direct);
    await expect(client.get("expected")).rejects.toThrow("different task ID");
  });
});
