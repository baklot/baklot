import { describe, expect, it } from "bun:test";
import {
  KieImageVideoGenerator,
  MissingReferenceImageError,
} from "../src/kie-image-video.ts";
import { KieError } from "../src/kie.ts";
import { KieJobClient } from "../src/kie-job.ts";
import type { ArtifactDigest, SceneId, ShotContract, ShotId } from "../../core/src/domain.ts";
import type {
  ArtifactStore,
  GenerationRequest,
  HostedAsset,
  StoredArtifact,
  TemporaryAssetHost,
} from "../../core/src/ports.ts";

function makeMockContract(id = "S01"): ShotContract {
  return {
    id: id as ShotId,
    sceneId: "scene-1" as SceneId,
    ordinal: 1,
    narrativePurpose: "Test shot",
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

class MockArtifactStore implements ArtifactStore {
  private readonly store = new Map<ArtifactDigest, StoredArtifact>();

  add(artifact: StoredArtifact): void {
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

describe("KieImageVideoGenerator", () => {
  it("fails loudly when API key is not configured", async () => {
    const store = new MockArtifactStore();
    const host = new MockAssetHost();
    const generator = new KieImageVideoGenerator({
      apiKey: "",
      store,
      host,
    });

    const req: GenerationRequest = {
      shot: makeMockContract("S01"),
      prompt: "A car driving on a road",
      negativePrompt: null,
      referenceImages: ["sha256:1111111111111111111111111111111111111111111111111111111111111111" as ArtifactDigest],
      frames: 120,
      fps: 24,
      width: 1920,
      height: 1080,
      seed: null,
      settings: {},
    };

    let threw = false;
    try {
      await generator.submit("wan/2-7-image-to-video", req, "idemp-key-1");
    } catch (err) {
      threw = true;
      expect(err instanceof KieError).toBe(true);
      if (err instanceof KieError) {
        expect(err.status).toBe(401);
        expect(err.code).toBe("UNAUTHORIZED");
      }
    }
    expect(threw).toBe(true);
  });

  it("strictly refuses submission when reference image is missing (never falling back to text-to-video)", async () => {
    const store = new MockArtifactStore();
    const host = new MockAssetHost();
    const generator = new KieImageVideoGenerator({
      apiKey: "test-key",
      store,
      host,
    });

    const reqMissingRef: GenerationRequest = {
      shot: makeMockContract("S01"),
      prompt: "An unanchored shot that forgot its reference image",
      negativePrompt: null,
      referenceImages: [], // Missing reference image
      frames: 120,
      fps: 24,
      width: 1920,
      height: 1080,
      seed: null,
      settings: {},
    };

    let threw = false;
    try {
      await generator.submit("wan/2-7-image-to-video", reqMissingRef, "idemp-key-2");
    } catch (err) {
      threw = true;
      expect(err instanceof MissingReferenceImageError).toBe(true);
      if (err instanceof MissingReferenceImageError) {
        expect(err.code).toBe("MISSING_REFERENCE_IMAGE");
        expect(err.message).toContain("text-to-video fallback is prohibited");
      }
    }
    expect(threw).toBe(true);
  });

  it("fails loudly if reference image artifact is not found in store", async () => {
    const store = new MockArtifactStore(); // Empty store
    const host = new MockAssetHost();
    const generator = new KieImageVideoGenerator({
      apiKey: "test-key",
      store,
      host,
    });

    const req: GenerationRequest = {
      shot: makeMockContract("S01"),
      prompt: "A shot with missing artifact in store",
      negativePrompt: null,
      referenceImages: ["sha256:missing0000000000000000000000000000000000000000000000000000000000" as ArtifactDigest],
      frames: 120,
      fps: 24,
      width: 1920,
      height: 1080,
      seed: null,
      settings: {},
    };

    let threw = false;
    try {
      await generator.submit("wan/2-7-image-to-video", req, "idemp-key-3");
    } catch (err) {
      threw = true;
      expect(err instanceof Error).toBe(true);
      expect((err as Error).message).toContain("Reference image artifact not found in store");
    }
    expect(threw).toBe(true);
  });

  it("exact wire test: hosts reference image and transmits first_frame_url, last_frame_url, and first_clip_url", async () => {
    const store = new MockArtifactStore();
    const host = new MockAssetHost();

    const refDigest1 = "sha256:aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111" as ArtifactDigest;
    const refDigest2 = "sha256:bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222" as ArtifactDigest;

    store.add({
      digest: refDigest1,
      bytes: 1024,
      mediaType: "image/png",
      path: "/store/images/ref1.png",
    });

    store.add({
      digest: refDigest2,
      bytes: 2048,
      mediaType: "image/png",
      path: "/store/images/ref2.png",
    });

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
          data: { taskId: "task-image-video-999" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = mockFetch;

      const generator = new KieImageVideoGenerator({
        apiKey: "test-wire-key",
        store,
        host,
      });

      const req: GenerationRequest = {
        shot: makeMockContract("S01"),
        prompt: "A drone shot following a solar sailboat",
        negativePrompt: "low quality, distorted sail",
        referenceImages: [refDigest1, refDigest2],
        frames: 120,
        fps: 24,
        width: 1920,
        height: 1080,
        seed: 42,
        settings: {
          first_clip_url: "https://example.com/intro-clip.mp4",
        },
      };

      const submission = await generator.submit("wan/2-7-image-to-video", req, "idemp-exact-wire-1");

      expect(capturedUrl).toBe("https://api.kie.ai/api/v1/jobs/createTask");
      expect(capturedHeaders["Authorization"]).toBe("Bearer test-wire-key");
      expect(capturedHeaders["Idempotency-Key"]).toBe("idemp-exact-wire-1");
      expect(capturedBody["model"]).toBe("wan/2-7-image-to-video");

      const input = capturedBody["input"] as Record<string, unknown>;
      expect(input["prompt"]).toBe("A drone shot following a solar sailboat");
      expect(input["negative_prompt"]).toBe("low quality, distorted sail");
      expect(input["first_frame_url"]).toBe("https://mock.cdn.example.com/hosted/first_frame_sha256_aaaa1111aaaa1111a.png");
      expect(input["last_frame_url"]).toBe("https://mock.cdn.example.com/hosted/last_frame_sha256_bbbb2222bbbb2222b.png");
      expect(input["first_clip_url"]).toBe("https://example.com/intro-clip.mp4");
      // A NUMBER, not a string. The live KIE endpoint rejects the string form with
      // HTTP 200 code 500 "duration has to be a number", so the previous assertion
      // pinned a contract the vendor does not have and every real call failed.
      expect(input["duration"]).toBe(5); // 120 / 24 = 5s
      expect(input["aspect_ratio"]).toBeUndefined(); // KIE rejects ratio for image-to-video
      expect(input["resolution"]).toBe("1080p");
      expect(input["seed"]).toBe(42);

      expect(submission.providerJobId).toBe("task-image-video-999");
      expect(submission.maxCents).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("delegates poll and cancel to KieJobClient", async () => {
    const store = new MockArtifactStore();
    const host = new MockAssetHost();

    const mockFetch = createMockFetch(async (input) => {
      const url = String(input);
      if (url.includes("output.mp4")) {
        return new Response(new Uint8Array([0xaa, 0xbb]), {
          status: 200,
          headers: { "Content-Type": "video/mp4" },
        });
      }
      return new Response(
        JSON.stringify({
          code: 200,
          data: {
            taskId: "task-image-video-999",
            state: "success",
            resultJson: JSON.stringify({ resultUrls: ["https://download.example.com/output.mp4"] }),
            creditsConsumed: 50,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = mockFetch;
      const generator = new KieImageVideoGenerator({
        apiKey: "test-key",
        store,
        host,
      });

      const outcome = await generator.poll("task-image-video-999");
      expect(outcome.kind).toBe("ready");
      if (outcome.kind === "ready") {
        expect(outcome.bytes.byteLength).toBe(2);
        expect(outcome.costCents).toBe(25);
      }

      await generator.cancel("task-image-video-999");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
