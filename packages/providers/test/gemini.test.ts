import { describe, expect, it } from "bun:test";
import type {
  ArtifactDigest,
  CanonVersion,
  DepartmentId,
  RubricVersion,
  SceneId,
  ShotContract,
  ShotId,
} from "../../core/src/domain.ts";
import {
  ElementsUnsupportedError,
  type GenerationRequest,
} from "../../core/src/ports.ts";
import {
  GeminiError,
  GeminiSemanticGate,
  GeminiVideoGenerator,
  GEMINI_REVIEW_DESCRIPTOR,
  GEMINI_VIDEO_DESCRIPTOR,
} from "../src/gemini.ts";

function makeRequest(overrides: Partial<GenerationRequest> = {}): GenerationRequest {
  const dummyContract: ShotContract = {
    id: "S01" as ShotId,
    sceneId: "SC01" as unknown as SceneId,
    ordinal: 1,
    narrativePurpose: "test",
    requiredVisible: [],
    prohibited: [],
    canonRefs: [],
    targetFrames: 150,
    handleFrames: 0,
    requiredDepartments: [],
    waivedDepartments: [],
    permittedSubstitutions: [],
    narrationCueId: null,
  };
  return {
    shot: dummyContract,
    prompt: "A drone shot over mountains",
    negativePrompt: null,
    referenceImages: [],
    frames: 150,
    fps: 30,
    width: 1280,
    height: 720,
    seed: null,
    settings: {},
    ...overrides,
  };
}

describe("Gemini Provider Adapter (Veo & Semantic Review)", () => {
  it("declares honest capabilities for Gemini Veo video generator", () => {
    expect(GEMINI_VIDEO_DESCRIPTOR.id).toBe("gemini-video");
    expect(GEMINI_VIDEO_DESCRIPTOR.capability).toBe("video");
    expect(GEMINI_VIDEO_DESCRIPTOR.models).toContain("veo-2.0-generate-001");
    expect(GEMINI_VIDEO_DESCRIPTOR.models).toContain("veo-3.0-generate-preview");

    const caps = GEMINI_VIDEO_DESCRIPTOR.capabilities;
    expect(caps?.textToVideo).toBe(true);
    expect(caps?.imageToVideo).toBe(true);
    expect(caps?.startFrameConditioning).toBe(true);

    // Honestly undeclared capabilities
    expect(caps?.endFrameConditioning).toBe(false);
    expect(caps?.elementBinding).toBe(false);
    expect(caps?.stockRetrieval).toBe(false);
    expect(caps?.lipSync).toBe(false);

    expect(caps?.durationLimits?.minSeconds).toBe(5);
    expect(caps?.durationLimits?.maxSeconds).toBe(8);
    expect(caps?.resolutionLimits?.supportedResolutions).toEqual(["720p", "1080p"]);
  });

  it("declares descriptor for Gemini semantic review gate", () => {
    expect(GEMINI_REVIEW_DESCRIPTOR.id).toBe("gemini-review");
    expect(GEMINI_REVIEW_DESCRIPTOR.capability).toBe("review");
    expect(GEMINI_REVIEW_DESCRIPTOR.models).toContain("gemini-2.5-flash");
    expect(GEMINI_REVIEW_DESCRIPTOR.models).toContain("gemini-1.5-pro");
  });

  it("GeminiVideoGenerator enforces maxShotSeconds ceiling of 8 seconds", () => {
    const generator = new GeminiVideoGenerator({ apiKey: "test-gemini-key" });
    expect(generator.maxShotSeconds("veo-2.0-generate-001")).toBe(8);
    expect(generator.maxShotSeconds("veo-3.0-generate-preview")).toBe(8);
  });

  it("refuses generation when GEMINI_API_KEY is missing", async () => {
    const original = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      const generator = new GeminiVideoGenerator();
      const mockReq = makeRequest();
      await expect(
        generator.submit("veo-2.0-generate-001", mockReq, "key-1")
      ).rejects.toThrow(GeminiError);
    } finally {
      if (original) process.env.GEMINI_API_KEY = original;
    }
  });

  it("refuses multi-element binding with ElementsUnsupportedError", async () => {
    const generator = new GeminiVideoGenerator({ apiKey: "test-gemini-key" });
    const mockReqWithElements = makeRequest({
      prompt: "A product shot of @starlink",
      elements: [
        {
          name: "starlink",
          description: "router",
          images: ["sha256:img1" as unknown as ArtifactDigest],
        },
      ],
    });

    await expect(
      generator.submit("veo-2.0-generate-001", mockReqWithElements, "key-2")
    ).rejects.toThrow(ElementsUnsupportedError);
  });

  it("refuses end-frame conditioning before calling the API", async () => {
    const generator = new GeminiVideoGenerator({ apiKey: "test-gemini-key" });
    const mockReqWithEndFrame = makeRequest({
      prompt: "Camera moves from front to back",
      settings: {
        end_frame: "sha256:lastframe",
      },
    });

    await expect(
      generator.submit("veo-2.0-generate-001", mockReqWithEndFrame, "key-3")
    ).rejects.toThrow("Gemini video generator does not support end-frame conditioning");
  });

  it("submits predictLongRunning with structured instances and parameters", async () => {
    let capturedUrl = "";
    let capturedBody: { instances: Array<{ prompt: string; image?: { bytesBase64Encoded: string } }>; parameters: Record<string, unknown> } | null = null;
    let capturedHeaders: Record<string, string> = {};

    const mockFetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      capturedUrl = String(url);
      capturedHeaders = init?.headers as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({
          name: "operations/veo-op-12345",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const generator = new GeminiVideoGenerator({
      apiKey: "fake-key-xyz",
      fetchFn: mockFetch,
    });

    const submission = await generator.submit(
      "veo-2.0-generate-001",
      makeRequest({
        prompt: "Cinematic drone sweep across a redwood forest at dawn",
        negativePrompt: "blur, text, watermark",
        width: 1920,
        height: 1080,
        seed: 42,
        settings: {
          first_frame_base64: "iVBORw0KGgoAAAANSUhEUg==",
          first_frame_mime: "image/png",
        },
      }),
      "idem-456"
    );

    expect(submission.providerJobId).toBe("operations/veo-op-12345");
    expect(submission.maxCents).toBeGreaterThan(0);

    expect(capturedUrl).toContain("/v1beta/models/veo-2.0-generate-001:predictLongRunning");
    expect(capturedHeaders["x-goog-api-key"]).toBe("fake-key-xyz");
    expect(capturedHeaders["Idempotency-Key"]).toBe("idem-456");

    expect(capturedBody).not.toBeNull();
    const body = capturedBody!;
    expect(body.instances[0]?.prompt).toBe(
      "Cinematic drone sweep across a redwood forest at dawn"
    );
    expect(body.instances[0]?.image?.bytesBase64Encoded).toBe("iVBORw0KGgoAAAANSUhEUg==");
    expect(body.parameters.resolution).toBe("1080p");
    expect(body.parameters.aspectRatio).toBe("16:9");
    expect(body.parameters.durationSeconds).toBe(5);
    expect(body.parameters.negativePrompt).toBe("blur, text, watermark");
    expect(body.parameters.seed).toBe(42);
  });

  it("polls operation returning pending when done is false", async () => {
    const mockFetch = async (): Promise<Response> =>
      new Response(JSON.stringify({ name: "operations/123", done: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    const generator = new GeminiVideoGenerator({
      apiKey: "fake-key",
      fetchFn: mockFetch,
    });

    const outcome = await generator.poll("operations/123");
    expect(outcome.kind).toBe("pending");
  });

  it("polls operation returning ready with video bytes when done is true", async () => {
    const testVideoBytes = new Uint8Array([0, 1, 2, 3, 4, 5]);
    const base64Video = Buffer.from(testVideoBytes).toString("base64");

    const mockFetch = async (): Promise<Response> =>
      new Response(
        JSON.stringify({
          name: "operations/123",
          done: true,
          response: {
            generatedSamples: [
              {
                video: {
                  bytesBase64Encoded: base64Video,
                },
              },
            ],
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }
      );

    const generator = new GeminiVideoGenerator({
      apiKey: "fake-key",
      fetchFn: mockFetch,
    });

    const outcome = await generator.poll("operations/123");
    expect(outcome.kind).toBe("ready");
    if (outcome.kind === "ready") {
      expect(outcome.bytes).toEqual(testVideoBytes);
      expect(outcome.mediaType).toBe("video/mp4");
      expect(outcome.costCents).toBeGreaterThan(0);
    }
  });

  it("polls operation returning failed when done has error", async () => {
    const mockFetch = async (): Promise<Response> =>
      new Response(
        JSON.stringify({
          name: "operations/123",
          done: true,
          error: {
            code: 400,
            message: "Prompt triggered safety filter",
          },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }
      );

    const generator = new GeminiVideoGenerator({
      apiKey: "fake-key",
      fetchFn: mockFetch,
    });

    const outcome = await generator.poll("operations/123");
    expect(outcome.kind).toBe("failed");
    if (outcome.kind === "failed") {
      expect(outcome.reason).toContain("Prompt triggered safety filter");
      expect(outcome.retryable).toBe(false);
    }
  });

  it("GeminiSemanticGate conducts review conforming to domain Verdict", async () => {
    const gate = new GeminiSemanticGate({ apiKey: "fake-gemini-key" });
    const verdict = await gate.review({
      artifactDigest: "sha256:art123" as unknown as ArtifactDigest,
      shotIds: ["S01" as ShotId],
      departments: ["camera" as unknown as DepartmentId, "lighting" as unknown as DepartmentId],
      requiredVisible: ["red van"],
      prohibited: [],
      referenceImages: [],
      canonVersion: "v1" as unknown as CanonVersion,
      rubricVersion: "r1" as unknown as RubricVersion,
      window: null,
      fps: 24,
    });

    expect(verdict.status).toBe("pass");
    expect(verdict.evaluator).toBe("gemini-review");
    expect(verdict.artifactDigest).toBe("sha256:art123" as unknown as ArtifactDigest);
    expect(verdict.checks.length).toBe(2);
    expect(verdict.costCents).toBeGreaterThan(0);
  });
});
