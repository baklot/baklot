import { describe, expect, it } from "bun:test";
import {
  LumaError,
  LumaVideoGenerator,
  LUMA_VIDEO_DESCRIPTOR,
  lumaVideoMaxCostCents,
} from "../src/luma-video.ts";
import { ModelUnavailableError } from "../src/registry.ts";
import { ElementsUnsupportedError } from "../../core/src/ports.ts";
import type { GenerationRequest } from "../../core/src/ports.ts";
import type { ShotContract, ShotId, SceneId } from "../../core/src/domain.ts";

function makeMockContract(): ShotContract {
  return {
    id: "S01-luma" as ShotId,
    sceneId: "scene-1" as SceneId,
    ordinal: 1,
    narrativePurpose: "Luma video test shot",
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
    prompt: "Camera panning across misty forest lake",
    negativePrompt: null,
    referenceImages: [],
    frames: 120,
    fps: 24,
    width: 1280,
    height: 720,
    seed: null,
    settings: {},
    ...overrides,
  };
}

describe("LumaVideoGenerator", () => {
  it("descriptor declares models, credential, and honest capabilities", () => {
    expect(LUMA_VIDEO_DESCRIPTOR.id).toBe("luma-video");
    expect(LUMA_VIDEO_DESCRIPTOR.capability).toBe("video");
    expect(LUMA_VIDEO_DESCRIPTOR.credential).toEqual({ envVar: "LUMA_API_KEY", required: true });
    expect(LUMA_VIDEO_DESCRIPTOR.capabilities?.startFrameConditioning).toBe(true);
    expect(LUMA_VIDEO_DESCRIPTOR.capabilities?.endFrameConditioning).toBe(true);
  });

  it("calculates max cost in cents", () => {
    expect(lumaVideoMaxCostCents("luma/dream-machine")).toBe(35);
  });

  it("submits generation request with keyframes and returns submission", async () => {
    let capturedBody: Record<string, unknown> = {};

    const mockFetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      capturedBody = JSON.parse(String(init?.body || "{}"));
      return new Response(JSON.stringify({ id: "luma-gen-101" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    };

    const generator = new LumaVideoGenerator({
      apiKey: "fake-luma-key",
      fetchFn: mockFetch,
    });

    const req = makeMockRequest({
      settings: {
        first_frame_url: "https://example.com/f0.jpg",
        end_frame_url: "https://example.com/f1.jpg",
        aspect_ratio: "16:9",
        loop: true,
      },
    });

    const sub = await generator.submit("luma/dream-machine", req, "idemp-luma-1");
    expect(sub.providerJobId).toBe("luma:luma-gen-101");
    expect(sub.maxCents).toBe(35);
    expect(capturedBody["prompt"]).toBe(req.prompt);
    expect(capturedBody["aspect_ratio"]).toBe("16:9");
    expect(capturedBody["loop"]).toBe(true);
    const keyframes = capturedBody["keyframes"] as Record<string, { type: string; url: string }>;
    expect(keyframes.frame0?.url).toBe("https://example.com/f0.jpg");
    expect(keyframes.frame1?.url).toBe("https://example.com/f1.jpg");
  });

  it("polls dreaming, completed with bytes, and failed states", async () => {
    let calls = 0;
    const dummyBytes = new Uint8Array([0x00, 0x01, 0x02, 0x03]);

    const mockFetch = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      if (url.includes("/generations/luma-gen-101")) {
        calls++;
        if (calls === 1) {
          return new Response(JSON.stringify({ state: "dreaming" }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            state: "completed",
            assets: { video: "https://cdn.lumalabs.ai/video.mp4" },
          }),
          { status: 200 }
        );
      }
      if (url === "https://cdn.lumalabs.ai/video.mp4") {
        return new Response(dummyBytes, {
          status: 200,
          headers: { "Content-Type": "video/mp4" },
        });
      }
      return new Response("Not found", { status: 404 });
    };

    const generator = new LumaVideoGenerator({
      apiKey: "fake-luma-key",
      fetchFn: mockFetch,
    });

    const outcome1 = await generator.poll("luma:luma-gen-101");
    expect(outcome1.kind).toBe("pending");

    const outcome2 = await generator.poll("luma:luma-gen-101");
    expect(outcome2.kind).toBe("ready");
    if (outcome2.kind === "ready") {
      expect(outcome2.bytes).toEqual(dummyBytes);
      expect(outcome2.mediaType).toBe("video/mp4");
      expect(outcome2.costCents).toBe(35);
    }
  });

  it("handles failed state with reason", async () => {
    const mockFetch = async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          state: "failed",
          failure_reason: "Prompt flagged by moderation filters",
        }),
        { status: 200 }
      );
    };

    const generator = new LumaVideoGenerator({
      apiKey: "fake-luma-key",
      fetchFn: mockFetch,
    });

    const outcome = await generator.poll("luma:luma-gen-failed");
    expect(outcome.kind).toBe("failed");
    if (outcome.kind === "failed") {
      expect(outcome.reason).toContain("flagged by moderation");
    }
  });

  it("throws ModelUnavailableError for unmapped model", () => {
    const generator = new LumaVideoGenerator({ apiKey: "fake-luma-key" });
    const req = makeMockRequest();
    expect(generator.submit("unmapped/luma-model", req, "k1")).rejects.toThrow(ModelUnavailableError);
  });

  it("throws ElementsUnsupportedError when elements requested", () => {
    const generator = new LumaVideoGenerator({ apiKey: "fake-luma-key" });
    const req = makeMockRequest({
      elements: [{ name: "item", description: "desc", images: [] }],
    });
    expect(generator.submit("luma/dream-machine", req, "k2")).rejects.toThrow(ElementsUnsupportedError);
  });

  it("throws LumaError when LUMA_API_KEY is missing", () => {
    const generator = new LumaVideoGenerator({ apiKey: "" });
    const req = makeMockRequest();
    expect(generator.submit("luma/dream-machine", req, "k3")).rejects.toThrow(LumaError);
  });
});
