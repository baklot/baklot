import { describe, expect, it } from "bun:test";
import {
  RunwayError,
  RunwayVideoGenerator,
  RUNWAY_VIDEO_DESCRIPTOR,
  runwayVideoMaxCostCents,
} from "../src/runway-video.ts";
import { ModelUnavailableError } from "../src/registry.ts";
import { ElementsUnsupportedError } from "../../core/src/ports.ts";
import type { GenerationRequest } from "../../core/src/ports.ts";
import type { ShotContract, ShotId, SceneId } from "../../core/src/domain.ts";

function makeMockContract(): ShotContract {
  return {
    id: "S01-runway" as ShotId,
    sceneId: "scene-1" as SceneId,
    ordinal: 1,
    narrativePurpose: "Runway video test shot",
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
    prompt: "Cinematic shot of neon city streets at midnight with rain reflections",
    negativePrompt: null,
    referenceImages: [],
    frames: 120,
    fps: 24,
    width: 1280,
    height: 768,
    seed: null,
    settings: {},
    ...overrides,
  };
}

describe("RunwayVideoGenerator", () => {
  it("descriptor declares models, credential, and honest capabilities", () => {
    expect(RUNWAY_VIDEO_DESCRIPTOR.id).toBe("runway-video");
    expect(RUNWAY_VIDEO_DESCRIPTOR.capability).toBe("video");
    expect(RUNWAY_VIDEO_DESCRIPTOR.credential).toEqual({ envVar: "RUNWAY_API_KEY", required: true });
    expect(RUNWAY_VIDEO_DESCRIPTOR.capabilities?.startFrameConditioning).toBe(true);
    expect(RUNWAY_VIDEO_DESCRIPTOR.capabilities?.endFrameConditioning).toBe(false);
  });

  it("calculates max cost in cents", () => {
    expect(runwayVideoMaxCostCents("gen3a_turbo")).toBe(50);
  });

  it("submits generation request with prompt and duration", async () => {
    let capturedHeaders: HeadersInit = {};
    let capturedBody: Record<string, unknown> = {};

    const mockFetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      capturedHeaders = init?.headers || {};
      capturedBody = JSON.parse(String(init?.body || "{}"));
      return new Response(JSON.stringify({ id: "runway-task-123" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    };

    const generator = new RunwayVideoGenerator({
      apiKey: "fake-runway-key",
      fetchFn: mockFetch,
    });

    const req = makeMockRequest({
      frames: 240, // 10s at 24fps
      settings: {
        promptImage: "https://example.com/initial.jpg",
        ratio: "1280:768",
      },
    });

    const sub = await generator.submit("gen3a_turbo", req, "idemp-rw-1");
    expect(sub.providerJobId).toBe("runway:runway-task-123");
    expect(sub.maxCents).toBe(50);
    expect(capturedBody["promptText"]).toBe(req.prompt);
    expect(capturedBody["promptImage"]).toBe("https://example.com/initial.jpg");
    expect(capturedBody["duration"]).toBe(10);
    expect(capturedBody["ratio"]).toBe("1280:768");
    const h = capturedHeaders as Record<string, string>;
    expect(h["X-Runway-Version"]).toBe("2024-09-13");
  });

  it("polls RUNNING, SUCCEEDED with video output, and FAILED states", async () => {
    let calls = 0;
    const dummyBytes = new Uint8Array([0x55, 0x66, 0x77, 0x88]);

    const mockFetch = async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      if (url.includes("/tasks/runway-task-123")) {
        calls++;
        if (calls === 1) {
          return new Response(JSON.stringify({ status: "RUNNING" }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            status: "SUCCEEDED",
            output: ["https://cdn.runwayml.com/gen3.mp4"],
          }),
          { status: 200 }
        );
      }
      if (url === "https://cdn.runwayml.com/gen3.mp4") {
        return new Response(dummyBytes, {
          status: 200,
          headers: { "Content-Type": "video/mp4" },
        });
      }
      return new Response("Not found", { status: 404 });
    };

    const generator = new RunwayVideoGenerator({
      apiKey: "fake-runway-key",
      fetchFn: mockFetch,
    });

    const outcome1 = await generator.poll("runway:runway-task-123");
    expect(outcome1.kind).toBe("pending");

    const outcome2 = await generator.poll("runway:runway-task-123");
    expect(outcome2.kind).toBe("ready");
    if (outcome2.kind === "ready") {
      expect(outcome2.bytes).toEqual(dummyBytes);
      expect(outcome2.mediaType).toBe("video/mp4");
      expect(outcome2.costCents).toBe(50);
    }
  });

  it("handles failed state with failure description", async () => {
    const mockFetch = async (): Promise<Response> => {
      return new Response(
        JSON.stringify({
          status: "FAILED",
          failure: "SAFETY_VIOLATION",
          failureCode: "SAFETY_FILTER_TRIGGERED",
        }),
        { status: 200 }
      );
    };

    const generator = new RunwayVideoGenerator({
      apiKey: "fake-runway-key",
      fetchFn: mockFetch,
    });

    const outcome = await generator.poll("runway:runway-failed");
    expect(outcome.kind).toBe("failed");
    if (outcome.kind === "failed") {
      expect(outcome.reason).toContain("SAFETY_VIOLATION");
    }
  });

  it("cancels task via DELETE /tasks/:id", async () => {
    let deletedUrl = "";
    let deletedMethod = "";

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      deletedUrl = String(input);
      deletedMethod = String(init?.method || "GET");
      return new Response(null, { status: 204 });
    };

    const generator = new RunwayVideoGenerator({
      apiKey: "fake-runway-key",
      fetchFn: mockFetch,
    });

    await generator.cancel("runway:runway-task-999");
    expect(deletedUrl).toContain("/tasks/runway-task-999");
    expect(deletedMethod).toBe("DELETE");
  });

  it("throws ModelUnavailableError on unmapped model", () => {
    const generator = new RunwayVideoGenerator({ apiKey: "fake-runway-key" });
    const req = makeMockRequest();
    expect(generator.submit("unmapped/runway", req, "k1")).rejects.toThrow(ModelUnavailableError);
  });

  it("throws ElementsUnsupportedError when elements requested", () => {
    const generator = new RunwayVideoGenerator({ apiKey: "fake-runway-key" });
    const req = makeMockRequest({
      elements: [{ name: "item", description: "desc", images: [] }],
    });
    expect(generator.submit("gen3a_turbo", req, "k2")).rejects.toThrow(ElementsUnsupportedError);
  });

  it("throws RunwayError when RUNWAY_API_KEY is missing", () => {
    const generator = new RunwayVideoGenerator({ apiKey: "" });
    const req = makeMockRequest();
    expect(generator.submit("gen3a_turbo", req, "k3")).rejects.toThrow(RunwayError);
  });
});
