import { describe, expect, it } from "bun:test";
import {
  FalError,
  FalVideoGenerator,
  FAL_VIDEO_DESCRIPTOR,
  FAL_VIDEO_MODELS,
  falVideoMaxCostCents,
} from "../src/fal-video.ts";
import { ModelUnavailableError } from "../src/registry.ts";
import { ElementsUnsupportedError } from "../../core/src/ports.ts";
import type { GenerationRequest } from "../../core/src/ports.ts";
import type { ShotContract, ShotId, SceneId } from "../../core/src/domain.ts";
import type { HostedProviderOperation } from "../src/kie.ts";
import type { ArtifactDigest } from "../../core/src/domain.ts";
import { grantTestSpend, withSpendGrant } from "../../core/src/spend-authority.ts";

function makeMockContract(id = "S01-fal"): ShotContract {
  return {
    id: id as ShotId,
    sceneId: "scene-1" as SceneId,
    ordinal: 1,
    narrativePurpose: "Fal video test shot",
    requiredVisible: [],
    prohibited: [],
    canonRefs: [],
    targetFrames: 120,
    handleFrames: 0,
    requiredDepartments: [],
    waivedDepartments: [],
    permittedSubstitutions: [],
    narrationCueId: null,
  };
}

function makeMockRequest(overrides: Partial<GenerationRequest> = {}): GenerationRequest {
  return {
    shot: makeMockContract(),
    prompt: "A beautiful waterfall in lush rainforest",
    negativePrompt: "blur, low quality",
    referenceImages: [],
    frames: 120,
    fps: 24,
    width: 1280,
    height: 720,
    seed: 42,
    settings: {},
    ...overrides,
  };
}

describe("FalVideoGenerator", () => {
  it("descriptor declares models, key credential, and honest capabilities", () => {
    expect(FAL_VIDEO_DESCRIPTOR.id).toBe("fal-video");
    expect(FAL_VIDEO_DESCRIPTOR.capability).toBe("video");
    expect(FAL_VIDEO_DESCRIPTOR.credential).toEqual({ envVar: "FAL_KEY", required: true });
    expect(FAL_VIDEO_DESCRIPTOR.models.length).toBeGreaterThanOrEqual(8);

    expect(FAL_VIDEO_DESCRIPTOR.modelCapabilities?.["fal-ai/ltx-video"]?.endFrameConditioning).toBe(false);
    expect(FAL_VIDEO_DESCRIPTOR.modelCapabilities?.["fal-ai/luma-dream-machine/image-to-video"]?.endFrameConditioning).toBe(true);
    expect(FAL_VIDEO_DESCRIPTOR.modelCapabilities?.["fal-ai/kling-video/v1/standard/image-to-video"]?.endFrameConditioning).toBe(true);
    expect(FAL_VIDEO_DESCRIPTOR.modelCapabilities?.["fal-ai/fast-svd/text-to-video"]?.textToVideo).toBe(true);
    expect(FAL_VIDEO_DESCRIPTOR.modelCapabilities?.["fal-ai/fast-svd/text-to-video"]?.imageToVideo).toBe(false);
  });

  it("prepares account-bound fal queue bytes and resumes with separately authorized GETs", async () => {
    const previousKey = process.env.FAL_KEY;
    const model = "fal-ai/hunyuan-video";
    const requestId = "764cabcf-b745-4b3e-ae38-1200304cf45b";
    const urlRoot = `https://queue.fal.run/fal-ai/hunyuan-video/requests/${requestId}`;
    const req = makeMockRequest({ frames: 129, settings: { aspect_ratio: "16:9" } });
    const prepare = new FalVideoGenerator({ credentialMode: "prepare", apiKey: "ignored", resolveAssetUrl: async (id) => `https://assets.example/${id}` });
    const prepared = await prepare.prepareSubmission(model, req);
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(prepared.maxCostCents).toBeNull();
    expect(JSON.parse(prepared.body)).toMatchObject({ num_frames: 129, aspect_ratio: "16:9", resolution: "720p", prompt: `${req.prompt}\nAvoid: ${req.negativePrompt}` });
    await expect(prepare.prepareSubmission(model, { ...req, settings: { aspect_ratio: "9:16" } })).rejects.toThrow("conflicts");
    await expect(prepare.submitPrepared(prepared)).rejects.toThrow("FAL_KEY");
    await expect(prepare.prepareSubmission("fal-ai/luma-dream-machine/image-to-video", req)).rejects.toThrow("no longer supported");
    const imageReq = makeMockRequest({ referenceImages: ["first" as ArtifactDigest] });
    const imagePrepared = await prepare.prepareSubmission("fal-ai/ltx-video/image-to-video", imageReq);
    expect(JSON.parse(imagePrepared.body).image_url).toBe("https://assets.example/first");
    const calls: Array<{ url: string; method: string; body: BodyInit | null | undefined; auth: string | null }> = [];
    const operation: HostedProviderOperation = {
      accountId: "account-a", operationId: "fal-video-1", credentialRevision: 1,
      async execute(_request, dispatch) {
        const result = await dispatch();
        expect(result.acknowledgement?.providerJobId).toBe(requestId);
        return result.value;
      },
    };
    process.env.FAL_KEY = "ambient-key";
    try {
      expect(() => new FalVideoGenerator({ credentialMode: "hosted", operation })).toThrow();
      const client = new FalVideoGenerator({
        credentialMode: "hosted", apiKey: "account-key", operation,
        downloadMedia: async (url) => {
          expect(url).toBe("https://assets.example/result");
          return { bytes: new Uint8Array([1, 2]), mediaType: "video/mp4" };
        },
        fetchFn: async (input, init) => {
          const url = String(input);
          calls.push({ url, method: init?.method ?? "GET", body: init?.body, auth: new Headers(init?.headers).get("authorization") });
          if (url === prepared.url) return new Response(JSON.stringify({ request_id: requestId }));
          if (url === `${urlRoot}/status`) return new Response(JSON.stringify({ status: "COMPLETED" }));
          if (url === urlRoot) return new Response(JSON.stringify({ video: { url: "https://assets.example/result", content_type: "video/mp4" } }));
          if (url === "https://assets.example/result") return new Response(new Uint8Array([1, 2]));
          return new Response("not found", { status: 404 });
        },
      });
      const submitted = await withSpendGrant(grantTestSpend(), () => client.submitPrepared(prepared));
      expect(submitted).toEqual({ providerJobId: requestId, maxCents: null });
      expect((await client.poll(requestId)).kind).toBe("failed");
      expect(await withSpendGrant(grantTestSpend(), () => client.pollStatus(requestId, model))).toEqual({ kind: "result_ready" });
      const result = await withSpendGrant(grantTestSpend(), () => client.fetchResult(requestId, model));
      expect(result).toEqual({ kind: "ready", bytes: new Uint8Array([1, 2]), mediaType: "video/mp4", costCents: null });
      expect(calls.map((call) => call.url)).toEqual([prepared.url, `${urlRoot}/status`, urlRoot]);
      expect(calls[0]).toEqual({ url: prepared.url, method: "POST", body: prepared.body, auth: "Key account-key" });
      expect(calls[1]?.auth).toBe("Key account-key");
      expect(calls[2]?.auth).toBe("Key account-key");
    } finally {
      if (previousKey === undefined) delete process.env.FAL_KEY;
      else process.env.FAL_KEY = previousKey;
    }
  });

  it("calculates realistic max cost in cents per model", () => {
    expect(falVideoMaxCostCents("fal-ai/fast-svd/text-to-video")).toBe(5);
    expect(falVideoMaxCostCents("fal-ai/ltx-video")).toBe(10);
    expect(falVideoMaxCostCents("fal-ai/kling-video/v1/standard/text-to-video")).toBe(50);
    expect(falVideoMaxCostCents("fal-ai/luma-dream-machine")).toBe(50);
  });

  it("submits text-to-video generation request and returns submission", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body || "{}"));
      return new Response(
        JSON.stringify({
          status: "IN_QUEUE",
          request_id: "fal-req-12345",
          response_url: "https://queue.fal.run/fal-ai/ltx-video/requests/fal-req-12345",
          status_url: "https://queue.fal.run/fal-ai/ltx-video/requests/fal-req-12345/status",
          cancel_url: "https://queue.fal.run/fal-ai/ltx-video/requests/fal-req-12345/cancel",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const generator = new FalVideoGenerator({
      apiKey: "fake-fal-key",
      fetchFn: mockFetch,
    });

    const req = makeMockRequest();
    const submission = await generator.submit("fal-ai/ltx-video", req, "idemp-1");

    expect(submission.providerJobId).toBe("fal:fal-ai/ltx-video:fal-req-12345");
    expect(submission.maxCents).toBe(10);
    expect(capturedUrl).toContain("queue.fal.run/fal-ai/ltx-video");
    expect(capturedBody["prompt"]).toBe(req.prompt);
    expect(capturedBody["negative_prompt"]).toBe(req.negativePrompt);
    expect(capturedBody["seed"]).toBe(42);
  });

  it("submits image-to-video request with start and end frames for Luma", async () => {
    let capturedBody: Record<string, unknown> = {};

    const mockFetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      capturedBody = JSON.parse(String(init?.body || "{}"));
      return new Response(
        JSON.stringify({
          request_id: "luma-req-789",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const generator = new FalVideoGenerator({
      apiKey: "fake-fal-key",
      fetchFn: mockFetch,
    });

    const req = makeMockRequest({
      settings: {
        first_frame_url: "https://cdn.example.com/first.png",
        end_frame_url: "https://cdn.example.com/last.png",
        aspect_ratio: "16:9",
      },
    });

    const submission = await generator.submit("fal-ai/luma-dream-machine/image-to-video", req, "idemp-2");
    expect(submission.providerJobId).toBe("fal:fal-ai/luma-dream-machine/image-to-video:luma-req-789");
    expect(capturedBody["image_url"]).toBe("https://cdn.example.com/first.png");
    expect(capturedBody["end_image_url"]).toBe("https://cdn.example.com/last.png");
    expect(capturedBody["aspect_ratio"]).toBe("16:9");
  });

  it("polls and handles pending, ready, and failed states", async () => {
    let callCount = 0;
    const dummyMp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);

    const mockFetch = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      if (url.endsWith("/status")) {
        callCount++;
        if (callCount === 1) {
          return new Response(JSON.stringify({ status: "IN_QUEUE" }), { status: 200 });
        }
        if (callCount === 2) {
          return new Response(JSON.stringify({ status: "IN_PROGRESS" }), { status: 200 });
        }
        return new Response(JSON.stringify({ status: "COMPLETED" }), { status: 200 });
      }
      if (url.includes("/requests/req-abc") && !url.endsWith("/status")) {
        return new Response(
          JSON.stringify({
            video: {
              url: "https://v3b.fal.media/files/sample.mp4",
              content_type: "video/mp4",
            },
          }),
          { status: 200 }
        );
      }
      if (url === "https://v3b.fal.media/files/sample.mp4") {
        return new Response(dummyMp4Bytes, {
          status: 200,
          headers: { "Content-Type": "video/mp4" },
        });
      }
      return new Response("Not found", { status: 404 });
    };

    const generator = new FalVideoGenerator({
      apiKey: "fake-fal-key",
      fetchFn: mockFetch,
    });

    const outcome1 = await generator.poll("fal:fal-ai/ltx-video:req-abc");
    expect(outcome1.kind).toBe("pending");

    const outcome2 = await generator.poll("fal:fal-ai/ltx-video:req-abc");
    expect(outcome2.kind).toBe("pending");

    const outcome3 = await generator.poll("fal:fal-ai/ltx-video:req-abc");
    expect(outcome3.kind).toBe("ready");
    if (outcome3.kind === "ready") {
      expect(outcome3.mediaType).toBe("video/mp4");
      expect(outcome3.bytes).toEqual(dummyMp4Bytes);
      expect(outcome3.costCents).toBe(10);
    }
  });

  it("handles fal failure status properly", async () => {
    const mockFetch = async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          status: "FAILED",
          error: "Content policy violation detected",
        }),
        { status: 200 }
      );
    };

    const generator = new FalVideoGenerator({
      apiKey: "fake-fal-key",
      fetchFn: mockFetch,
    });

    const outcome = await generator.poll("fal:fal-ai/ltx-video:req-failed");
    expect(outcome.kind).toBe("failed");
    if (outcome.kind === "failed") {
      expect(outcome.reason).toContain("Content policy violation");
      expect(outcome.retryable).toBe(false);
    }
  });

  it("raises ModelUnavailableError for unregistered model", async () => {
    const generator = new FalVideoGenerator({ apiKey: "fake-fal-key" });
    const req = makeMockRequest();
    expect(generator.submit("unregistered/future-model", req, "k1")).rejects.toThrow(ModelUnavailableError);
  });

  it("raises ElementsUnsupportedError when element binding requested", async () => {
    const generator = new FalVideoGenerator({ apiKey: "fake-fal-key" });
    const req = makeMockRequest({
      elements: [
        {
          name: "product",
          description: "product",
          images: [],
        },
      ],
    });
    expect(generator.submit("fal-ai/ltx-video", req, "k2")).rejects.toThrow(ElementsUnsupportedError);
  });

  it("raises FalError when FAL_KEY is missing", async () => {
    const generator = new FalVideoGenerator({ apiKey: "" });
    const req = makeMockRequest();
    expect(generator.submit("fal-ai/ltx-video", req, "k3")).rejects.toThrow(FalError);
  });
});
