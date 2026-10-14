import { describe, expect, it } from "bun:test";
import {
  ReplicateError,
  ReplicateVideoGenerator,
  REPLICATE_VIDEO_DESCRIPTOR,
  REPLICATE_VIDEO_MODELS,
  replicateVideoMaxCostCents,
} from "../src/replicate-video.ts";
import { ModelUnavailableError } from "../src/registry.ts";
import { ElementsUnsupportedError } from "../../core/src/ports.ts";
import type { GenerationRequest } from "../../core/src/ports.ts";
import type { ShotContract, ShotId, SceneId } from "../../core/src/domain.ts";

function makeMockContract(id = "S01-rep"): ShotContract {
  return {
    id: id as ShotId,
    sceneId: "scene-1" as SceneId,
    ordinal: 1,
    narrativePurpose: "Replicate video test shot",
    requiredVisible: [],
    prohibited: [],
    canonRefs: [],
    targetFrames: 144,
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
    prompt: "Golden retriever running in sunny field",
    negativePrompt: "deformed, blurry",
    referenceImages: [],
    frames: 144,
    fps: 24,
    width: 1280,
    height: 720,
    seed: 99,
    settings: {},
    ...overrides,
  };
}

describe("ReplicateVideoGenerator", () => {
  it("descriptor declares models, credential, and honest capabilities", () => {
    expect(REPLICATE_VIDEO_DESCRIPTOR.id).toBe("replicate-video");
    expect(REPLICATE_VIDEO_DESCRIPTOR.capability).toBe("video");
    expect(REPLICATE_VIDEO_DESCRIPTOR.credential).toEqual({ envVar: "REPLICATE_API_TOKEN", required: true });
    expect(REPLICATE_VIDEO_DESCRIPTOR.models.length).toBeGreaterThanOrEqual(6);

    expect(REPLICATE_VIDEO_DESCRIPTOR.modelCapabilities?.["minimax/video-01"]?.endFrameConditioning).toBe(false);
    expect(REPLICATE_VIDEO_DESCRIPTOR.modelCapabilities?.["luma/ray-2-720p"]?.endFrameConditioning).toBe(true);
    expect(REPLICATE_VIDEO_DESCRIPTOR.modelCapabilities?.["lightricks/ltx-video"]?.endFrameConditioning).toBe(false);
    expect(REPLICATE_VIDEO_DESCRIPTOR.modelCapabilities?.["wavespeedai/wan-2.1-t2v-480p"]?.textToVideo).toBe(true);
    expect(REPLICATE_VIDEO_DESCRIPTOR.modelCapabilities?.["wavespeedai/wan-2.1-t2v-480p"]?.imageToVideo).toBe(false);
    expect(REPLICATE_VIDEO_DESCRIPTOR.modelCapabilities?.["stability-ai/stable-video-diffusion"]?.textToVideo).toBe(false);
    expect(REPLICATE_VIDEO_DESCRIPTOR.modelCapabilities?.["stability-ai/stable-video-diffusion"]?.imageToVideo).toBe(true);
  });

  it("calculates realistic max cost in cents per model", () => {
    expect(replicateVideoMaxCostCents("minimax/video-01")).toBe(25);
    expect(replicateVideoMaxCostCents("luma/ray-2-720p")).toBe(35);
    expect(replicateVideoMaxCostCents("lightricks/ltx-video")).toBe(15);
    expect(replicateVideoMaxCostCents("wavespeedai/wan-2.1-t2v-480p")).toBe(10);
  });

  it("submits prediction request for minimax/video-01", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body || "{}"));
      return new Response(
        JSON.stringify({
          id: "rep-pred-minimax-1",
          status: "starting",
        }),
        { status: 201, headers: { "Content-Type": "application/json" } }
      );
    };

    const generator = new ReplicateVideoGenerator({
      apiToken: "fake-rep-token",
      fetchFn: mockFetch,
    });

    const req = makeMockRequest({
      settings: {
        first_frame_url: "https://example.com/frame0.png",
      },
    });

    const submission = await generator.submit("minimax/video-01", req, "idemp-rep-1");
    expect(submission.providerJobId).toBe("replicate:rep-pred-minimax-1");
    expect(submission.maxCents).toBe(25);
    expect(capturedUrl).toContain("/models/minimax/video-01/predictions");
    const input = capturedBody["input"] as Record<string, unknown>;
    expect(input["prompt"]).toBe(req.prompt);
    expect(input["first_frame_image"]).toBe("https://example.com/frame0.png");
  });

  it("submits prediction request with start and end frames for luma/ray-2-720p", async () => {
    let capturedBody: Record<string, unknown> = {};

    const mockFetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      capturedBody = JSON.parse(String(init?.body || "{}"));
      return new Response(
        JSON.stringify({
          id: "rep-pred-luma-1",
          status: "starting",
        }),
        { status: 201, headers: { "Content-Type": "application/json" } }
      );
    };

    const generator = new ReplicateVideoGenerator({
      apiToken: "fake-rep-token",
      fetchFn: mockFetch,
    });

    const req = makeMockRequest({
      frames: 216,
      fps: 24,
      settings: {
        start_image_url: "https://example.com/start.png",
        end_image_url: "https://example.com/end.png",
        aspect_ratio: "16:9",
      },
    });

    const submission = await generator.submit("luma/ray-2-720p", req, "idemp-rep-2");
    expect(submission.providerJobId).toBe("replicate:rep-pred-luma-1");
    expect(submission.maxCents).toBe(35);
    const input = capturedBody["input"] as Record<string, unknown>;
    expect(input["start_image_url"]).toBe("https://example.com/start.png");
    expect(input["end_image_url"]).toBe("https://example.com/end.png");
    expect(input["duration"]).toBe(9);
    expect(input["aspect_ratio"]).toBe("16:9");
  });

  it("polls and resolves pending, succeeded with bytes, and failed states", async () => {
    let callCount = 0;
    const dummyMp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70]);

    const mockFetch = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      if (url.includes("/predictions/pred-xyz")) {
        callCount++;
        if (callCount === 1) {
          return new Response(JSON.stringify({ status: "starting" }), { status: 200 });
        }
        if (callCount === 2) {
          return new Response(JSON.stringify({ status: "processing" }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            status: "succeeded",
            output: "https://replicate.delivery/out.mp4",
            model: "minimax/video-01",
          }),
          { status: 200 }
        );
      }
      if (url === "https://replicate.delivery/out.mp4") {
        return new Response(dummyMp4Bytes, {
          status: 200,
          headers: { "Content-Type": "video/mp4" },
        });
      }
      return new Response("Not found", { status: 404 });
    };

    const generator = new ReplicateVideoGenerator({
      apiToken: "fake-rep-token",
      fetchFn: mockFetch,
    });

    const outcome1 = await generator.poll("replicate:pred-xyz");
    expect(outcome1.kind).toBe("pending");

    const outcome2 = await generator.poll("replicate:pred-xyz");
    expect(outcome2.kind).toBe("pending");

    const outcome3 = await generator.poll("replicate:pred-xyz");
    expect(outcome3.kind).toBe("ready");
    if (outcome3.kind === "ready") {
      expect(outcome3.mediaType).toBe("video/mp4");
      expect(outcome3.bytes).toEqual(dummyMp4Bytes);
      expect(outcome3.costCents).toBe(25);
    }
  });

  it("handles prediction failed state", async () => {
    const mockFetch = async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          status: "failed",
          error: "GPU memory exceeded during rendering",
        }),
        { status: 200 }
      );
    };

    const generator = new ReplicateVideoGenerator({
      apiToken: "fake-rep-token",
      fetchFn: mockFetch,
    });

    const outcome = await generator.poll("replicate:pred-failed");
    expect(outcome.kind).toBe("failed");
    if (outcome.kind === "failed") {
      expect(outcome.reason).toContain("GPU memory exceeded");
      expect(outcome.retryable).toBe(false);
    }
  });

  it("raises ModelUnavailableError on unmapped model", async () => {
    const generator = new ReplicateVideoGenerator({ apiToken: "fake-rep-token" });
    const req = makeMockRequest();
    expect(generator.submit("unmapped/video-model", req, "k1")).rejects.toThrow(ModelUnavailableError);
  });

  it("raises ElementsUnsupportedError when element binding requested", async () => {
    const generator = new ReplicateVideoGenerator({ apiToken: "fake-rep-token" });
    const req = makeMockRequest({
      elements: [
        {
          name: "product",
          description: "product",
          images: [],
        },
      ],
    });
    expect(generator.submit("minimax/video-01", req, "k2")).rejects.toThrow(ElementsUnsupportedError);
  });

  it("raises ReplicateError when REPLICATE_API_TOKEN is missing", async () => {
    const generator = new ReplicateVideoGenerator({ apiToken: "" });
    const req = makeMockRequest();
    expect(generator.submit("minimax/video-01", req, "k3")).rejects.toThrow(ReplicateError);
  });
});
