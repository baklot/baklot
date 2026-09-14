import { describe, expect, it } from "bun:test";
import type { ArtifactDigest, SceneId, ShotContract, ShotId } from "../../core/src/domain.ts";
import type {
  ArtifactStore,
  BoundElement,
  GenerationRequest,
  HostedAsset,
  StoredArtifact,
  TemporaryAssetHost,
} from "../../core/src/ports.ts";
import { KieImageVideoGenerator } from "../src/kie-image-video.ts";
import {
  calculateEffectivePromptLength,
  deriveKlingAspectRatio,
  deriveKlingMode,
  KieKlingElementsGenerator,
  KLING_ELEMENT_MENTION_CHAR_COST,
  KLING_MAX_PROMPT_LENGTH,
  KLING_MODEL,
  KlingElementCountError,
  KlingElementImageCountError,
  KlingElementUnreferencedError,
  KlingElementVideoSegmentError,
  KlingNonIsolatedImageError,
  KlingPromptLengthError,
  MissingReferenceImageError,
} from "../src/kie-kling-elements.ts";
import { KieError } from "../src/kie.ts";

function makeMockContract(id = "S01"): ShotContract {
  return {
    id: id as ShotId,
    sceneId: "scene-1" as SceneId,
    ordinal: 1,
    narrativePurpose: "Starlink Mini turntable and hero shots",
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

interface MockStoredArtifact extends StoredArtifact {
  readonly metadata?: Readonly<Record<string, unknown>>;
}

class MockArtifactStore implements ArtifactStore {
  private readonly store = new Map<ArtifactDigest, MockStoredArtifact>();

  add(artifact: MockStoredArtifact): void {
    this.store.set(artifact.digest, artifact);
  }

  async put(_source: Uint8Array | string, _mediaType: string): Promise<StoredArtifact> {
    throw new Error("Not implemented in mock");
  }

  async get(digest: ArtifactDigest): Promise<StoredArtifact | null> {
    return this.store.get(digest) ?? null;
  }

  async verify(digest: ArtifactDigest): Promise<boolean> {
    return this.store.has(digest);
  }
}

class MockAssetHost implements TemporaryAssetHost {
  readonly id = "mock-host";
  readonly published = new Map<ArtifactDigest, HostedAsset>();

  async publish(asset: StoredArtifact, filename: string): Promise<HostedAsset> {
    const hosted: HostedAsset = {
      digest: asset.digest,
      url: `https://mock.cdn.example.com/hosted/${filename}`,
      expiresAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
    };
    this.published.set(asset.digest, hosted);
    return hosted;
  }
}

type FetchHandler = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function createMockFetch(handler: FetchHandler): typeof fetch {
  const fn = (input: RequestInfo | URL, init?: RequestInit) => handler(input, init);
  return Object.assign(fn, {
    preconnect: () => {},
  });
}

describe("KieKlingElementsGenerator", () => {
  it("fails loudly when API key is not configured", async () => {
    const store = new MockArtifactStore();
    const host = new MockAssetHost();
    const generator = new KieKlingElementsGenerator({
      apiKey: "",
      store,
      host,
    });

    const req: GenerationRequest = {
      shot: makeMockContract("S01"),
      prompt: "A drone shot of @starlink_mini on a mountain table",
      negativePrompt: null,
      referenceImages: ["sha256:1111111111111111111111111111111111111111111111111111111111111111" as ArtifactDigest],
      frames: 120,
      fps: 24,
      width: 1920,
      height: 1080,
      seed: null,
      settings: {},
    };

    let caughtError: unknown;
    try {
      await generator.submit(KLING_MODEL, req, "idemp-key-1");
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError instanceof KieError).toBe(true);
    if (caughtError instanceof KieError) {
      expect(caughtError.status).toBe(401);
      expect(caughtError.code).toBe("UNAUTHORIZED");
    }
  });

  it("refuses models other than kling-3.0/video", async () => {
    const store = new MockArtifactStore();
    const host = new MockAssetHost();
    const generator = new KieKlingElementsGenerator({
      apiKey: "test-key",
      store,
      host,
    });

    const req: GenerationRequest = {
      shot: makeMockContract("S01"),
      prompt: "A drone shot of @starlink_mini",
      negativePrompt: null,
      referenceImages: ["sha256:1111111111111111111111111111111111111111111111111111111111111111" as ArtifactDigest],
      frames: 120,
      fps: 24,
      width: 1920,
      height: 1080,
      seed: null,
      settings: {},
    };

    expect(generator.submit("wan/2-7-image-to-video", req, "idemp-bad-model")).rejects.toThrow(
      "KieKlingElementsGenerator does not support model 'wan/2-7-image-to-video', only 'kling-3.0/video'"
    );
  });

  it("refuses submission when reference image is missing", async () => {
    const store = new MockArtifactStore();
    const host = new MockAssetHost();
    const generator = new KieKlingElementsGenerator({
      apiKey: "test-key",
      store,
      host,
    });

    const req: GenerationRequest = {
      shot: makeMockContract("S01"),
      prompt: "Text only prompt without any reference images",
      negativePrompt: null,
      referenceImages: [],
      frames: 120,
      fps: 24,
      width: 1920,
      height: 1080,
      seed: null,
      settings: {},
    };

    let caughtError: unknown;
    try {
      await generator.submit(KLING_MODEL, req, "idemp-no-ref");
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError instanceof MissingReferenceImageError).toBe(true);
  });

  it("refuses request with 4 elements (at most 3 allowed)", async () => {
    const store = new MockArtifactStore();
    const host = new MockAssetHost();
    const generator = new KieKlingElementsGenerator({
      apiKey: "test-key",
      store,
      host,
    });

    const refDigest = "sha256:1111111111111111111111111111111111111111111111111111111111111111" as ArtifactDigest;
    store.add({
      digest: refDigest,
      bytes: 100,
      mediaType: "image/png",
      path: "/store/ref.png",
    });

    const makeElement = (name: string): BoundElement => ({
      name,
      description: `Description of ${name}`,
      images: [
        "sha256:2222222222222222222222222222222222222222222222222222222222222222" as ArtifactDigest,
        "sha256:3333333333333333333333333333333333333333333333333333333333333333" as ArtifactDigest,
      ],
    });

    const req: GenerationRequest = {
      shot: makeMockContract("S01"),
      prompt: "Show @el1, @el2, @el3, and @el4 together in the frame",
      negativePrompt: null,
      referenceImages: [refDigest],
      elements: [makeElement("el1"), makeElement("el2"), makeElement("el3"), makeElement("el4")],
      frames: 120,
      fps: 24,
      width: 1920,
      height: 1080,
      seed: null,
      settings: {},
    };

    let caughtError: unknown;
    try {
      await generator.submit(KLING_MODEL, req, "idemp-4-elements");
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError instanceof KlingElementCountError).toBe(true);
    if (caughtError instanceof KlingElementCountError) {
      expect(caughtError.message).toContain("at most 3 elements per task, received 4");
    }
  });

  it("refuses an element with 1 image (minimum 2 required)", async () => {
    const store = new MockArtifactStore();
    const host = new MockAssetHost();
    const generator = new KieKlingElementsGenerator({
      apiKey: "test-key",
      store,
      host,
    });

    const refDigest = "sha256:1111111111111111111111111111111111111111111111111111111111111111" as ArtifactDigest;
    store.add({
      digest: refDigest,
      bytes: 100,
      mediaType: "image/png",
      path: "/store/ref.png",
    });

    const req: GenerationRequest = {
      shot: makeMockContract("S01"),
      prompt: "Camera moves over @dish placed on the grass",
      negativePrompt: null,
      referenceImages: [refDigest],
      elements: [
        {
          name: "dish",
          description: "satellite terminal",
          images: ["sha256:2222222222222222222222222222222222222222222222222222222222222222" as ArtifactDigest],
        },
      ],
      frames: 120,
      fps: 24,
      width: 1920,
      height: 1080,
      seed: null,
      settings: {},
    };

    let caughtError: unknown;
    try {
      await generator.submit(KLING_MODEL, req, "idemp-1-image");
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError instanceof KlingElementImageCountError).toBe(true);
    if (caughtError instanceof KlingElementImageCountError) {
      expect(caughtError.message).toContain("requires 2 to 4 images, received 1");
    }
  });

  it("refuses an element with 5 images (maximum 4 allowed)", async () => {
    const store = new MockArtifactStore();
    const host = new MockAssetHost();
    const generator = new KieKlingElementsGenerator({
      apiKey: "test-key",
      store,
      host,
    });

    const refDigest = "sha256:1111111111111111111111111111111111111111111111111111111111111111" as ArtifactDigest;
    store.add({
      digest: refDigest,
      bytes: 100,
      mediaType: "image/png",
      path: "/store/ref.png",
    });

    const req: GenerationRequest = {
      shot: makeMockContract("S01"),
      prompt: "Camera moves over @dish placed on the grass",
      negativePrompt: null,
      referenceImages: [refDigest],
      elements: [
        {
          name: "dish",
          description: "satellite terminal",
          images: [
            "sha256:2222222222222222222222222222222222222222222222222222222222222221" as ArtifactDigest,
            "sha256:2222222222222222222222222222222222222222222222222222222222222222" as ArtifactDigest,
            "sha256:2222222222222222222222222222222222222222222222222222222222222223" as ArtifactDigest,
            "sha256:2222222222222222222222222222222222222222222222222222222222222224" as ArtifactDigest,
            "sha256:2222222222222222222222222222222222222222222222222222222222222225" as ArtifactDigest,
          ],
        },
      ],
      frames: 120,
      fps: 24,
      width: 1920,
      height: 1080,
      seed: null,
      settings: {},
    };

    let caughtError: unknown;
    try {
      await generator.submit(KLING_MODEL, req, "idemp-5-images");
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError instanceof KlingElementImageCountError).toBe(true);
    if (caughtError instanceof KlingElementImageCountError) {
      expect(caughtError.message).toContain("requires 2 to 4 images, received 5");
    }
  });

  it("refuses an element never mentioned in the prompt", async () => {
    const store = new MockArtifactStore();
    const host = new MockAssetHost();
    const generator = new KieKlingElementsGenerator({
      apiKey: "test-key",
      store,
      host,
    });

    const refDigest = "sha256:1111111111111111111111111111111111111111111111111111111111111111" as ArtifactDigest;
    store.add({
      digest: refDigest,
      bytes: 100,
      mediaType: "image/png",
      path: "/store/ref.png",
    });

    const req: GenerationRequest = {
      shot: makeMockContract("S01"),
      prompt: "A drone shot flying through a mountain canyon with rocks and trees",
      negativePrompt: null,
      referenceImages: [refDigest],
      elements: [
        {
          name: "starlink_mini",
          description: "Starlink Mini satellite terminal",
          images: [
            "sha256:2222222222222222222222222222222222222222222222222222222222222221" as ArtifactDigest,
            "sha256:2222222222222222222222222222222222222222222222222222222222222222" as ArtifactDigest,
          ],
        },
      ],
      frames: 120,
      fps: 24,
      width: 1920,
      height: 1080,
      seed: null,
      settings: {},
    };

    let caughtError: unknown;
    try {
      await generator.submit(KLING_MODEL, req, "idemp-unreferenced");
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError instanceof KlingElementUnreferencedError).toBe(true);
    if (caughtError instanceof KlingElementUnreferencedError) {
      expect(caughtError.message).toContain(
        "Element 'starlink_mini' is defined in elements but never referenced as '@starlink_mini' in the prompt"
      );
    }
  });

  it("exact wire test: emitted payload contains kling_elements with the right URLs and names, and 1080p maps to mode: 'pro'", async () => {
    const store = new MockArtifactStore();
    const host = new MockAssetHost();

    const refDigest1 = "sha256:1111111111111111111111111111111111111111111111111111111111111111" as ArtifactDigest;
    const refDigest2 = "sha256:2222222222222222222222222222222222222222222222222222222222222222" as ArtifactDigest;
    const viewFront = "sha256:3333333333333333333333333333333333333333333333333333333333333333" as ArtifactDigest;
    const viewBack = "sha256:4444444444444444444444444444444444444444444444444444444444444444" as ArtifactDigest;
    const viewEdge = "sha256:5555555555555555555555555555555555555555555555555555555555555555" as ArtifactDigest;

    for (const d of [refDigest1, refDigest2, viewFront, viewBack, viewEdge]) {
      store.add({
        digest: d,
        bytes: 1024,
        mediaType: "image/png",
        path: `/store/${d.slice(7, 15)}.png`,
      });
    }

    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const mockFetch = createMockFetch(async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers as Record<string, string>) || {};
      capturedBody = JSON.parse(String(init?.body || "{}"));

      return new Response(
        JSON.stringify({
          code: 200,
          msg: "success",
          data: { taskId: "task-kling-elements-100" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = mockFetch;

      const generator = new KieKlingElementsGenerator({
        apiKey: "test-wire-key",
        store,
        host,
      });

      const req: GenerationRequest = {
        shot: makeMockContract("S01"),
        prompt: "A cinematic reveal of @starlink_mini sitting on a rocky ledge overlooking the valley",
        negativePrompt: "low quality, distorted proportions",
        referenceImages: [refDigest1, refDigest2],
        elements: [
          {
            name: "starlink_mini",
            description: "Starlink Mini portable satellite dish",
            images: [viewFront, viewBack, viewEdge],
          },
        ],
        frames: 120,
        fps: 24,
        width: 1920,
        height: 1080,
        seed: 777,
        settings: {
          sound: true,
        },
      };

      const submission = await generator.submit(KLING_MODEL, req, "idemp-wire-elements-1");

      expect(submission.providerJobId).toBe("task-kling-elements-100");
      expect(capturedUrl).toBe("https://api.kie.ai/api/v1/jobs/createTask");
      expect(capturedHeaders["Authorization"]).toBe("Bearer test-wire-key");
      expect(capturedHeaders["Idempotency-Key"]).toBe("idemp-wire-elements-1");

      expect(capturedBody.model).toBe("kling-3.0/video");
      const input = capturedBody.input as Record<string, unknown>;
      expect(input).toBeDefined();

      // 1080p maps to mode: "pro"
      expect(input.mode).toBe("pro");

      // Prompt and duration
      expect(input.prompt).toBe("A cinematic reveal of @starlink_mini sitting on a rocky ledge overlooking the valley");
      expect(input.duration).toBe("5");
      expect(input.sound).toBe(true);
      expect(input.seed).toBe(777);
      // The caller's negative prompt survives, and the element leak suppressor
      // is appended. Without it Kling cuts to the element image mid-clip:
      // measured at 236x the shot's median, versus 2.09x with it.
      expect(input.negative_prompt).toContain("low quality, distorted proportions");
      expect(input.negative_prompt).toContain("studio background");
      expect(input.negative_prompt).toContain("isolated product shot");
      expect(input.aspect_ratio).toBe("16:9");
      expect(input.multi_shots).toBe(false);

      // image_urls has first and last frame
      const imageUrls = input.image_urls as string[];
      expect(imageUrls).toHaveLength(2);
      expect(imageUrls[0]!).toContain("first_frame_");
      expect(imageUrls[1]!).toContain("last_frame_");

      // kling_elements carries the element name, description and all 3 view URLs
      const klingElements = input.kling_elements as Array<{
        name: string;
        description: string;
        element_input_urls: string[];
      }>;
      expect(klingElements).toHaveLength(1);
      expect(klingElements[0]!.name).toBe("starlink_mini");
      expect(klingElements[0]!.description).toBe("Starlink Mini portable satellite dish");
      expect(klingElements[0]!.element_input_urls).toHaveLength(3);
      expect(klingElements[0]!.element_input_urls[0]!).toContain("element_starlink_mini_0_");
      expect(klingElements[0]!.element_input_urls[1]!).toContain("element_starlink_mini_1_");
      expect(klingElements[0]!.element_input_urls[2]!).toContain("element_starlink_mini_2_");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("proves the OLD single-image path would not have carried the extra views", async () => {
    const store = new MockArtifactStore();
    const host = new MockAssetHost();

    const refDigest = "sha256:1111111111111111111111111111111111111111111111111111111111111111" as ArtifactDigest;
    const viewFront = "sha256:3333333333333333333333333333333333333333333333333333333333333333" as ArtifactDigest;
    const viewBack = "sha256:4444444444444444444444444444444444444444444444444444444444444444" as ArtifactDigest;
    const viewEdge = "sha256:5555555555555555555555555555555555555555555555555555555555555555" as ArtifactDigest;

    for (const d of [refDigest, viewFront, viewBack, viewEdge]) {
      store.add({
        digest: d,
        bytes: 1024,
        mediaType: "image/png",
        path: `/store/${d.slice(7, 15)}.png`,
      });
    }

    const multiAngleRequest: GenerationRequest = {
      shot: makeMockContract("S01"),
      prompt: "A drone shot tracking @starlink_mini across the campsite",
      negativePrompt: null,
      referenceImages: [refDigest],
      elements: [
        {
          name: "starlink_mini",
          description: "Starlink Mini terminal with kickstand and DC port",
          images: [viewFront, viewBack, viewEdge],
        },
      ],
      frames: 120,
      fps: 24,
      width: 1920,
      height: 1080,
      seed: null,
      settings: {},
    };

    let oldSubmittedBody: Record<string, unknown> = {};
    let newSubmittedBody: Record<string, unknown> = {};

    const originalFetch = globalThis.fetch;
    try {
      // 1. Submit through the OLD generator (KieImageVideoGenerator)
      globalThis.fetch = createMockFetch(async (_input, init) => {
        oldSubmittedBody = JSON.parse(String(init?.body || "{}"));
        return new Response(
          JSON.stringify({ code: 200, msg: "success", data: { taskId: "old-task-1" } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      });

      const oldGenerator = new KieImageVideoGenerator({
        apiKey: "test-key",
        store,
        host,
      });

      await oldGenerator.submit("wan/2-7-image-to-video", multiAngleRequest, "idemp-old-path");

      // 2. Submit through the NEW generator (KieKlingElementsGenerator)
      globalThis.fetch = createMockFetch(async (_input, init) => {
        newSubmittedBody = JSON.parse(String(init?.body || "{}"));
        return new Response(
          JSON.stringify({ code: 200, msg: "success", data: { taskId: "new-task-1" } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      });

      const newGenerator = new KieKlingElementsGenerator({
        apiKey: "test-key",
        store,
        host,
      });

      await newGenerator.submit(KLING_MODEL, multiAngleRequest, "idemp-new-path");

      // Proof of difference:
      // The OLD generator completely drops req.elements: no kling_elements in input
      const oldInput = oldSubmittedBody.input as Record<string, unknown>;
      expect(oldInput.kling_elements).toBeUndefined();
      // The OLD generator only conditioned on first_frame_url, leaving the model to invent the back and edge geometry
      expect(oldInput.first_frame_url).toBeDefined();
      expect(oldInput.image_urls).toBeUndefined();

      // The NEW generator preserves and binds all multi-angle views into kling_elements
      const newInput = newSubmittedBody.input as Record<string, unknown>;
      expect(newInput.kling_elements).toBeDefined();
      const boundElements = newInput.kling_elements as Array<{
        name: string;
        description: string;
        element_input_urls: string[];
      }>;
      expect(boundElements).toHaveLength(1);
      expect(boundElements[0]!.name).toBe("starlink_mini");
      // All three views (front, back, edge) are transmitted to condition rigid geometry
      expect(boundElements[0]!.element_input_urls).toHaveLength(3);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("prefers video element over image elements when BoundElement carries both", async () => {
    const store = new MockArtifactStore();
    const host = new MockAssetHost();

    const refDigest = "sha256:1111111111111111111111111111111111111111111111111111111111111111" as ArtifactDigest;
    const viewFront = "sha256:2222222222222222222222222222222222222222222222222222222222222222" as ArtifactDigest;
    const viewBack = "sha256:3333333333333333333333333333333333333333333333333333333333333333" as ArtifactDigest;
    const turntableVideo = "sha256:9999999999999999999999999999999999999999999999999999999999999999" as ArtifactDigest;

    store.add({
      digest: refDigest,
      bytes: 1024,
      mediaType: "image/png",
      path: "/store/ref.png",
    });
    store.add({
      digest: viewFront,
      bytes: 1024,
      mediaType: "image/png",
      path: "/store/front.png",
    });
    store.add({
      digest: viewBack,
      bytes: 1024,
      mediaType: "image/png",
      path: "/store/back.png",
    });
    store.add({
      digest: turntableVideo,
      bytes: 10240,
      mediaType: "video/mp4",
      path: "/store/turntable.mp4",
      metadata: {
        durationSeconds: 5.0,
      },
    });

    let capturedBody: Record<string, unknown> = {};

    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = createMockFetch(async (_input, init) => {
        capturedBody = JSON.parse(String(init?.body || "{}"));
        return new Response(
          JSON.stringify({ code: 200, msg: "success", data: { taskId: "task-video-pref-1" } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      });

      const generator = new KieKlingElementsGenerator({
        apiKey: "test-key",
        store,
        host,
      });

      const req: GenerationRequest = {
        shot: makeMockContract("S01"),
        prompt: "A 360 rotation around @starlink_mini on the truck tailgate",
        negativePrompt: null,
        referenceImages: [refDigest],
        elements: [
          {
            name: "starlink_mini",
            description: "Starlink Mini turntable rotation",
            images: [viewFront, viewBack], // Both images AND video supplied
            video: turntableVideo,
          },
        ],
        frames: 120,
        fps: 24,
        width: 1920,
        height: 1080,
        seed: null,
        settings: {},
      };

      await generator.submit(KLING_MODEL, req, "idemp-video-pref");

      const input = capturedBody.input as Record<string, unknown>;
      const klingElements = input.kling_elements as Array<{
        name: string;
        description: string;
        element_input_urls: string[];
      }>;
      expect(klingElements).toHaveLength(1);
      // Exactly 1 video element is used, rather than the 2 stills
      expect(klingElements[0]!.element_input_urls).toHaveLength(1);
      expect(klingElements[0]!.element_input_urls[0]!).toContain(".mp4");
      expect(klingElements[0]!.element_input_urls[0]!).not.toContain(".png");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("refuses video element with segment duration under 3 seconds", async () => {
    const store = new MockArtifactStore();
    const host = new MockAssetHost();
    const generator = new KieKlingElementsGenerator({
      apiKey: "test-key",
      store,
      host,
    });

    const refDigest = "sha256:1111111111111111111111111111111111111111111111111111111111111111" as ArtifactDigest;
    const shortVideo = "sha256:9999999999999999999999999999999999999999999999999999999999999999" as ArtifactDigest;

    store.add({
      digest: refDigest,
      bytes: 1024,
      mediaType: "image/png",
      path: "/store/ref.png",
    });
    store.add({
      digest: shortVideo,
      bytes: 10240,
      mediaType: "video/mp4",
      path: "/store/short.mp4",
      metadata: {
        durationSeconds: 2.0, // Under 3.0s minimum
      },
    });

    const req: GenerationRequest = {
      shot: makeMockContract("S01"),
      prompt: "Turntable view of @starlink_mini",
      negativePrompt: null,
      referenceImages: [refDigest],
      elements: [
        {
          name: "starlink_mini",
          description: "Starlink Mini turntable rotation",
          images: [],
          video: shortVideo,
        },
      ],
      frames: 120,
      fps: 24,
      width: 1920,
      height: 1080,
      seed: null,
      settings: {},
    };

    let caughtError: unknown;
    try {
      await generator.submit(KLING_MODEL, req, "idemp-short-video");
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError instanceof KlingElementVideoSegmentError).toBe(true);
    if (caughtError instanceof KlingElementVideoSegmentError) {
      expect(caughtError.message).toContain("must be between 3 and 8 seconds, received 2s");
    }
  });

  it("refuses video element with segment duration over 8 seconds", async () => {
    const store = new MockArtifactStore();
    const host = new MockAssetHost();
    const generator = new KieKlingElementsGenerator({
      apiKey: "test-key",
      store,
      host,
    });

    const refDigest = "sha256:1111111111111111111111111111111111111111111111111111111111111111" as ArtifactDigest;
    const longVideo = "sha256:9999999999999999999999999999999999999999999999999999999999999999" as ArtifactDigest;

    store.add({
      digest: refDigest,
      bytes: 1024,
      mediaType: "image/png",
      path: "/store/ref.png",
    });
    store.add({
      digest: longVideo,
      bytes: 10240,
      mediaType: "video/mp4",
      path: "/store/long.mp4",
      metadata: {
        durationSeconds: 10.0, // Over 8.0s maximum
      },
    });

    const req: GenerationRequest = {
      shot: makeMockContract("S01"),
      prompt: "Turntable view of @starlink_mini",
      negativePrompt: null,
      referenceImages: [refDigest],
      elements: [
        {
          name: "starlink_mini",
          description: "Starlink Mini turntable rotation",
          images: [],
          video: longVideo,
        },
      ],
      frames: 120,
      fps: 24,
      width: 1920,
      height: 1080,
      seed: null,
      settings: {},
    };

    let caughtError: unknown;
    try {
      await generator.submit(KLING_MODEL, req, "idemp-long-video");
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError instanceof KlingElementVideoSegmentError).toBe(true);
    if (caughtError instanceof KlingElementVideoSegmentError) {
      expect(caughtError.message).toContain("must be between 3 and 8 seconds, received 10s");
    }
  });

  it("refuses element image that is marked as non-isolated", async () => {
    const store = new MockArtifactStore();
    const host = new MockAssetHost();
    const generator = new KieKlingElementsGenerator({
      apiKey: "test-key",
      store,
      host,
    });

    const refDigest = "sha256:1111111111111111111111111111111111111111111111111111111111111111" as ArtifactDigest;
    const sceneDigest1 = "sha256:2222222222222222222222222222222222222222222222222222222222222221" as ArtifactDigest;
    const sceneDigest2 = "sha256:2222222222222222222222222222222222222222222222222222222222222222" as ArtifactDigest;

    store.add({
      digest: refDigest,
      bytes: 1024,
      mediaType: "image/png",
      path: "/store/ref.png",
    });
    store.add({
      digest: sceneDigest1,
      bytes: 1024,
      mediaType: "image/png",
      path: "/store/scene1.png",
      metadata: { isolated: false }, // Explicitly marked as scene photograph, not isolated
    });
    store.add({
      digest: sceneDigest2,
      bytes: 1024,
      mediaType: "image/png",
      path: "/store/scene2.png",
      metadata: { isolated: true },
    });

    const req: GenerationRequest = {
      shot: makeMockContract("S01"),
      prompt: "A drone shot of @starlink_mini on the river bank",
      negativePrompt: null,
      referenceImages: [refDigest],
      elements: [
        {
          name: "starlink_mini",
          description: "Starlink Mini terminal",
          images: [sceneDigest1, sceneDigest2],
        },
      ],
      frames: 120,
      fps: 24,
      width: 1920,
      height: 1080,
      seed: null,
      settings: {},
    };

    let caughtError: unknown;
    try {
      await generator.submit(KLING_MODEL, req, "idemp-non-isolated");
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError instanceof KlingNonIsolatedImageError).toBe(true);
    if (caughtError instanceof KlingNonIsolatedImageError) {
      expect(caughtError.message).toContain("not isolated");
      expect(caughtError.message).toContain(sceneDigest1);
    }
  });

  it("refuses element image listed in nonIsolatedDigests config", async () => {
    const store = new MockArtifactStore();
    const host = new MockAssetHost();

    const refDigest = "sha256:1111111111111111111111111111111111111111111111111111111111111111" as ArtifactDigest;
    const sceneDigest1 = "sha256:2222222222222222222222222222222222222222222222222222222222222221" as ArtifactDigest;
    const sceneDigest2 = "sha256:2222222222222222222222222222222222222222222222222222222222222222" as ArtifactDigest;

    store.add({
      digest: refDigest,
      bytes: 1024,
      mediaType: "image/png",
      path: "/store/ref.png",
    });
    store.add({
      digest: sceneDigest1,
      bytes: 1024,
      mediaType: "image/png",
      path: "/store/scene1.png",
    });
    store.add({
      digest: sceneDigest2,
      bytes: 1024,
      mediaType: "image/png",
      path: "/store/scene2.png",
    });

    const generator = new KieKlingElementsGenerator({
      apiKey: "test-key",
      store,
      host,
      nonIsolatedDigests: [sceneDigest1],
    });

    const req: GenerationRequest = {
      shot: makeMockContract("S01"),
      prompt: "A drone shot of @starlink_mini on the river bank",
      negativePrompt: null,
      referenceImages: [refDigest],
      elements: [
        {
          name: "starlink_mini",
          description: "Starlink Mini terminal",
          images: [sceneDigest1, sceneDigest2],
        },
      ],
      frames: 120,
      fps: 24,
      width: 1920,
      height: 1080,
      seed: null,
      settings: {},
    };

    let caughtError: unknown;
    try {
      await generator.submit(KLING_MODEL, req, "idemp-non-isolated-config");
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError instanceof KlingNonIsolatedImageError).toBe(true);
    if (caughtError instanceof KlingNonIsolatedImageError) {
      expect(caughtError.message).toContain("not isolated");
      expect(caughtError.message).toContain(sceneDigest1);
    }
  });

  it("accounts for 37-character cost of each @element mention and refuses when exceeding prompt limit", async () => {
    const store = new MockArtifactStore();
    const host = new MockAssetHost();
    const generator = new KieKlingElementsGenerator({
      apiKey: "test-key",
      store,
      host,
    });

    const refDigest = "sha256:1111111111111111111111111111111111111111111111111111111111111111" as ArtifactDigest;
    const view1 = "sha256:2222222222222222222222222222222222222222222222222222222222222221" as ArtifactDigest;
    const view2 = "sha256:2222222222222222222222222222222222222222222222222222222222222222" as ArtifactDigest;

    for (const d of [refDigest, view1, view2]) {
      store.add({
        digest: d,
        bytes: 1024,
        mediaType: "image/png",
        path: `/store/${d.slice(7, 15)}.png`,
      });
    }

    // A prompt of 2470 characters + " " + "@dish" (5 chars) = 2476 characters raw.
    // In raw string length, 2476 <= 2500.
    // BUT each @dish occupies 37 characters, so effective length is:
    // 2470 + 1 + 37 = 2508 > 2500 characters!
    const padding = "A".repeat(2470);
    const promptWithElement = `${padding} @dish`;

    expect(promptWithElement.length).toBeLessThanOrEqual(KLING_MAX_PROMPT_LENGTH);
    const effective = calculateEffectivePromptLength(promptWithElement, ["dish"]);
    expect(effective).toBe(2470 + 1 + KLING_ELEMENT_MENTION_CHAR_COST);
    expect(effective).toBeGreaterThan(KLING_MAX_PROMPT_LENGTH);

    const req: GenerationRequest = {
      shot: makeMockContract("S01"),
      prompt: promptWithElement,
      negativePrompt: null,
      referenceImages: [refDigest],
      elements: [
        {
          name: "dish",
          description: "Satellite terminal",
          images: [view1, view2],
        },
      ],
      frames: 120,
      fps: 24,
      width: 1920,
      height: 1080,
      seed: null,
      settings: {},
    };

    let caughtError: unknown;
    try {
      await generator.submit(KLING_MODEL, req, "idemp-prompt-budget");
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError instanceof KlingPromptLengthError).toBe(true);
    if (caughtError instanceof KlingPromptLengthError) {
      expect(caughtError.message).toContain("Prompt exceeds Kling 3.0 maximum length of 2500 characters");
      expect(caughtError.message).toContain("effective length: 2508");
    }
  });

  it("correctly derives resolution mode (std | pro | 4K) and aspect ratios", () => {
    // 1080p (1920x1080, 1080x1920, 1080x1080) -> "pro"
    expect(deriveKlingMode(1920, 1080)).toBe("pro");
    expect(deriveKlingMode(1080, 1920)).toBe("pro");
    expect(deriveKlingMode(1080, 1080)).toBe("pro");

    // 720p (1280x720, 720x1280, 720x720) -> "std"
    expect(deriveKlingMode(1280, 720)).toBe("std");
    expect(deriveKlingMode(720, 1280)).toBe("std");
    expect(deriveKlingMode(720, 720)).toBe("std");

    // 4K (3840x2160, 2160x3840, 2160x2160) -> "4K"
    expect(deriveKlingMode(3840, 2160)).toBe("4K");
    expect(deriveKlingMode(2160, 3840)).toBe("4K");
    expect(deriveKlingMode(2160, 2160)).toBe("4K");

    // Aspect ratios
    expect(deriveKlingAspectRatio(1920, 1080)).toBe("16:9");
    expect(deriveKlingAspectRatio(1080, 1920)).toBe("9:16");
    expect(deriveKlingAspectRatio(1080, 1080)).toBe("1:1");
  });
});
