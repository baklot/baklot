import { describe, expect, it } from "bun:test";
import { KieError, KieVideoGenerator, kieVideoMaxCostCents, type HostedProviderOperation } from "../src/kie.ts";
import { enterSpendGrant, grantTestSpend, SpendRefused, withSpendGrant } from "../../core/src/spend-authority.ts";
import type { GenerationRequest } from "../../core/src/ports.ts";
import type { ArtifactDigest, ShotContract, ShotId, SceneId } from "../../core/src/domain.ts";

const downloadMedia = async (_url: string) => ({ bytes: new Uint8Array([1, 2]), mediaType: "video/mp4" });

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

type FetchHandler = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function createMockFetch(handler: FetchHandler): typeof fetch {
  const fn = (input: RequestInfo | URL, init?: RequestInit) => handler(input, init);
  return Object.assign(fn, {
    preconnect: () => { },
  });
}

describe("KieVideoGenerator", () => {
  it("returns real documented maxShotSeconds ceilings per model", () => {
    const generator = new KieVideoGenerator();

    // Documented at https://docs.kie.ai/market/wan/2-5-text-to-video
    expect(generator.maxShotSeconds("wan/2-5-text-to-video")).toBe(10);
    expect(generator.maxShotSeconds("wan/2-7-image-to-video")).toBe(15);

    // Documented at https://docs.kie.ai/veo3-api/generate-veo-3-video
    expect(generator.maxShotSeconds("veo3")).toBe(8);
    expect(generator.maxShotSeconds("veo3_fast")).toBe(8);
    expect(generator.maxShotSeconds("veo3_lite")).toBe(8);

    // Documented at https://docs.kie.ai/market/kling/kling-3-0
    expect(generator.maxShotSeconds("kling/v1-5-text-to-video")).toBe(10);
    expect(generator.maxShotSeconds("kling/v2-text-to-video")).toBe(10);

    // Documented at https://docs.kie.ai/market/bytedance/seedance-2
    expect(generator.maxShotSeconds("bytedance/seedance-2")).toBe(15);

    // Unverified/unknown model falls back to conservative 5-second floor
    expect(generator.maxShotSeconds("unknown-future-model")).toBe(5);
  });
  it("asserts that a call outside grantTestSpend throws SpendRefused", async () => {
    enterSpendGrant(undefined);
    const generator = new KieVideoGenerator({ apiKey: "test-key" });
    const req: GenerationRequest = {
      shot: makeMockContract("S01"),
      prompt: "test",
      negativePrompt: "",
      referenceImages: [],
      frames: 120,
      fps: 24,
      width: 1920,
      height: 1080,
      seed: 777,
      settings: {},
    };
    await expect(generator.submit("kling/v2-text-to-video", req, "idemp-no-grant")).rejects.toBeInstanceOf(SpendRefused);
  });

  it("keeps hosted video submissions unknown when the acknowledgement is malformed", async () => {
    const originalFetch = globalThis.fetch;
    const originalKey = process.env.KIE_API_KEY;
    const events: string[] = [];
    const operation: HostedProviderOperation = {
      accountId: "account-a", operationId: "video-a", credentialRevision: 1,
      async execute(_request, dispatch) {
        events.push("reserved");
        try {
          const result = await dispatch();
          events.push(`ack:${result.acknowledgement?.providerJobId}`);
          return result.value;
        } catch (error) {
          events.push("unknown");
          throw error;
        }
      },
    };
    process.env.KIE_API_KEY = "ambient";
    globalThis.fetch = createMockFetch(async (_input, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer account-key");
      return new Response("{not-json", { status: 200 });
    });
    try {
      expect(() => new KieVideoGenerator({ credentialMode: "hosted", operation })).toThrow();
      const generator = new KieVideoGenerator({ credentialMode: "hosted", operation, apiKey: "account-key", downloadMedia });
      const req: GenerationRequest = {
        shot: makeMockContract(), prompt: "test", negativePrompt: "", referenceImages: [],
        frames: 120, fps: 24, width: 1920, height: 1080, seed: 777, settings: {},
      };
      await expect(generator.submit("wan/2-5-text-to-video", req, "operation-local-key")).rejects.toThrow();
      expect(events).toEqual(["reserved", "unknown"]);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.KIE_API_KEY;
      else process.env.KIE_API_KEY = originalKey;
    }
  });

  it("prepares KIE transport before credentials and dispatches identical bytes", async () => {
    const originalFetch = globalThis.fetch;
    let resolved = 0;
    let sent: { url: string; method: string | undefined; body: BodyInit | null | undefined } | undefined;
    const preparer = new KieVideoGenerator({
      credentialMode: "prepare", apiKey: "ignored",
      resolveAssetUrl: async (id) => { resolved++; return `https://assets.example/${id}`; },
    });
    const req: GenerationRequest = {
      shot: makeMockContract(), prompt: "A moving camera", negativePrompt: null,
      referenceImages: ["first" as ArtifactDigest, "last" as ArtifactDigest],
      frames: 120, fps: 24, width: 1280, height: 720, seed: 42, settings: {},
    };
    const prepared = await preparer.prepareSubmission("wan/2-7-image-to-video", req, "local-op");
    expect(Object.isFrozen(prepared)).toBe(true);
    await expect(preparer.submitPrepared(prepared)).rejects.toThrow("KIE_API_KEY");
    const operation: HostedProviderOperation = {
      accountId: "account", operationId: "video-op", credentialRevision: 1,
      async execute(_request, dispatch) { return (await dispatch()).value; },
    };
    globalThis.fetch = createMockFetch(async (url, init) => {
      sent = { url: String(url), method: init?.method, body: init?.body };
      return new Response(JSON.stringify({ code: 200, data: { taskId: "task" } }));
    });
    try {
      const client = new KieVideoGenerator({ credentialMode: "hosted", apiKey: "key", operation, downloadMedia });
      await withSpendGrant(grantTestSpend(), () => client.submitPrepared(prepared));
      expect(sent).toEqual({ url: prepared.url, method: prepared.method, body: prepared.body });
      expect(resolved).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("preserves ordered frame and element references and requests Kling native audio", async () => {
    const originalFetch = globalThis.fetch;
    let input: Record<string, unknown> = {};
    const digest = (value: string) => value as ArtifactDigest;
    globalThis.fetch = createMockFetch(async (_url, init) => {
      input = JSON.parse(String(init?.body)).input;
      return new Response(JSON.stringify({ code: 200, data: { taskId: "kling-task" } }));
    });
    try {
      const generator = new KieVideoGenerator({
        apiKey: "key",
        resolveAssetUrl: async (id) => `https://assets.example/${id}`,
      });
      const req: GenerationRequest = {
        shot: makeMockContract(), prompt: "@hero says hello", negativePrompt: "flicker",
        referenceImages: [digest("first"), digest("last")],
        elements: [{ name: "hero", description: "performer", images: [digest("front"), digest("side")] }],
        frames: 120, fps: 24, width: 1920, height: 1080, seed: null, settings: { sound: true },
      };
      await withSpendGrant(grantTestSpend(), () => generator.submit("kling-3.0/video", req, "local-op"));
      expect(input["image_urls"]).toEqual(["https://assets.example/first", "https://assets.example/last"]);
      expect(input["kling_elements"]).toEqual([{ name: "hero", description: "performer", element_input_urls: ["https://assets.example/front", "https://assets.example/side"] }]);
      expect(input["sound"]).toBe(true);
      expect(input["prompt"]).toBe("@hero says hello\nAvoid: flicker");
      expect(input["mode"]).toBe("pro");
      expect(input["duration"]).toBe("5");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("maps ordered Wan frames and driving audio without discarding inputs", async () => {
    const originalFetch = globalThis.fetch;
    let input: Record<string, unknown> = {};
    globalThis.fetch = createMockFetch(async (_url, init) => {
      input = JSON.parse(String(init?.body)).input;
      return new Response(JSON.stringify({ code: 200, data: { taskId: "wan-task" } }));
    });
    try {
      const generator = new KieVideoGenerator({ apiKey: "key", resolveAssetUrl: async (id) => `https://assets.example/${id}` });
      const req: GenerationRequest = {
        shot: makeMockContract(), prompt: "The performer speaks", negativePrompt: "flicker",
        referenceImages: ["first" as ArtifactDigest, "last" as ArtifactDigest],
        frames: 120, fps: 24, width: 1280, height: 720, seed: 42,
        settings: { driving_audio_url: "https://assets.example/audio" },
      };
      await withSpendGrant(grantTestSpend(), () => generator.submit("wan/2-7-image-to-video", req, "local-op"));
      expect(input["first_frame_url"]).toBe("https://assets.example/first");
      expect(input["last_frame_url"]).toBe("https://assets.example/last");
      expect(input["driving_audio_url"]).toBe("https://assets.example/audio");
      expect(input["negative_prompt"]).toBe("flicker");
      expect(input["seed"]).toBe(42);
      expect(input["duration"]).toBe(5);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("rejects references, unsupported seeds and excess frames before dispatch", async () => {
    const generator = new KieVideoGenerator({ apiKey: "key", resolveAssetUrl: async (id) => `https://assets.example/${id}` });
    const req: GenerationRequest = {
      shot: makeMockContract(), prompt: "test", negativePrompt: null, referenceImages: [],
      frames: 120, fps: 24, width: 1280, height: 720, seed: null, settings: {},
    };
    await expect(generator.submit("kling-3.0/video", { ...req, seed: 1 }, "local-op")).rejects.toThrow("seed");
    await expect(generator.submit("wan/2-5-text-to-video", { ...req, referenceImages: ["image" as ArtifactDigest] }, "local-op")).rejects.toThrow("reference image");
    await expect(generator.submit("kling-3.0/video", { ...req, referenceImages: ["a", "b", "c"] as ArtifactDigest[] }, "local-op")).rejects.toThrow("at most");
  });

  it("constructs valid submit requests conforming to KIE.ai OpenAPI schema", async () => {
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
          data: { taskId: "mock_kie_task_999" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = mockFetch;

      const generator = new KieVideoGenerator({ apiKey: "test-key" });
      const req: GenerationRequest = {
        shot: makeMockContract("S01"),
        prompt: "A cinematic establishing shot of a futuristic skyline",
        negativePrompt: "low quality, blurry",
        referenceImages: [],
        frames: 120,
        fps: 24,
        width: 1920,
        height: 1080,
        seed: 777,
        settings: {
          enable_prompt_expansion: true,
        },
      };

      const sub = await generator.submit("wan/2-5-text-to-video", req, "idemp-key-xyz");

      expect(capturedUrl).toBe("https://api.kie.ai/api/v1/jobs/createTask");
      expect(capturedHeaders["Authorization"]).toBe("Bearer test-key");
      expect(capturedHeaders["Idempotency-Key"]).toBe("idemp-key-xyz");

      expect(capturedBody["model"]).toBe("wan/2-5-text-to-video");
      const input = capturedBody["input"] as Record<string, unknown>;
      expect(input["prompt"]).toBe("A cinematic establishing shot of a futuristic skyline");
      expect(input["negative_prompt"]).toBe("low quality, blurry");
      expect(input["aspect_ratio"]).toBe("16:9");
      expect(input["resolution"]).toBe("1080p");
      expect(input["duration"]).toBe("5"); // 120 frames / 24 fps = 5 seconds
      expect(input["seed"]).toBe(777);
      expect(input["enable_prompt_expansion"]).toBe(true);

      expect(sub.providerJobId).toBe("mock_kie_task_999");
      expect(sub.maxCents).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("KIE escaped provider credential never reaches video poll evidence or failure text", async () => {
    const originalFetch = globalThis.fetch;
    const key = "credential-private-key";
    const raw = `{"code":200,"data":{"taskId":"task","state":"fail","failMsg":"\\u0063${key.slice(1)}"}}`;
    const evidence: Uint8Array[] = [];
    globalThis.fetch = createMockFetch(async () => new Response(raw, { status: 200 }));
    try {
      for (const recordPollEvidence of [undefined, async (item: { responseBytes: Uint8Array }) => { evidence.push(item.responseBytes); }]) {
        const generator = new KieVideoGenerator({ apiKey: key, ...(recordPollEvidence === undefined ? {} : { recordPollEvidence }) });
        await expect(withSpendGrant(grantTestSpend(), () => generator.poll("task"))).rejects.toThrow("KIE poll response cannot be retained safely");
      }
      expect(evidence).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("KIE safe video failure preserves exact poll evidence", async () => {
    const originalFetch = globalThis.fetch;
    const raw = '{ "code": 200, "data": {"taskId":"task", "state":"fail", "failCode":"400", "failMsg":"rejected"} }';
    const evidence: Uint8Array[] = [];
    globalThis.fetch = createMockFetch(async () => new Response(raw, { status: 200 }));
    try {
      const generator = new KieVideoGenerator({ apiKey: "private-key", recordPollEvidence: async (item) => { evidence.push(item.responseBytes); } });
      const outcome = await withSpendGrant(grantTestSpend(), () => generator.poll("task"));
      expect(outcome.kind).toBe("failed");
      expect(evidence).toEqual([new TextEncoder().encode(raw)]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("handles poll states: pending, ready with bytes, and failure with honest retryable flag", async () => {
    let mockResponseText = "";
    let mockResponseStatus = 200;

    const mockFetch = createMockFetch(async (input) => {
      const url = String(input);
      if (url.includes("download.example.com/video.mp4")) {
        return new Response(new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]), {
          status: 200,
          headers: { "Content-Type": "video/mp4" },
        });
      }
      return new Response(mockResponseText, {
        status: mockResponseStatus,
        headers: { "Content-Type": "application/json" },
      });
    });

    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = mockFetch;
      const generator = new KieVideoGenerator({ apiKey: "test-key" });

      // 1. Pending states (waiting, queuing, generating)
      mockResponseText = JSON.stringify({
        code: 200,
        data: { taskId: "task_1", state: "generating" },
      });
      const pendingOutcome = await generator.poll("task_1");
      expect(pendingOutcome.kind).toBe("pending");

      // 2. Success state - must download bytes and calculate cost
      mockResponseText = JSON.stringify({
        code: 200,
        data: {
          taskId: "task_1",
          state: "success",
          resultJson: JSON.stringify({ resultUrls: ["https://download.example.com/video.mp4"] }),
          creditsConsumed: 50,
        },
      });
      const successOutcome = await generator.poll("task_1");
      expect(successOutcome.kind).toBe("ready");
      if (successOutcome.kind === "ready") {
        expect(successOutcome.bytes.length).toBe(8);
        expect(successOutcome.mediaType).toBe("video/mp4");
        expect(successOutcome.costCents).toBe(25); // 50 credits * 0.5 cents
      }

      // 3. Transient failure - retryable: true
      mockResponseText = JSON.stringify({
        code: 200,
        data: {
          taskId: "task_1",
          state: "fail",
          failCode: "503",
          failMsg: "GPU cluster timeout, please try again",
        },
      });
      const transientOutcome = await generator.poll("task_1");
      expect(transientOutcome.kind).toBe("failed");
      if (transientOutcome.kind === "failed") {
        expect(transientOutcome.retryable).toBe(true);
      }

      // 4. Non-transient failure - retryable: false
      mockResponseText = JSON.stringify({
        code: 200,
        data: {
          taskId: "task_1",
          state: "fail",
          failCode: "400",
          failMsg: "Prompt rejected by content moderation filter",
        },
      });
      const nonTransientOutcome = await generator.poll("task_1");
      expect(nonTransientOutcome.kind).toBe("failed");
      if (nonTransientOutcome.kind === "failed") {
        expect(nonTransientOutcome.retryable).toBe(false);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});


describe("KIE pre-submission quote", () => {
  it("quotes cost before submission from the same function submit uses", () => {
    expect(kieVideoMaxCostCents("wan/2-5-text-to-video")).toBe(40);
    expect(kieVideoMaxCostCents("veo3")).toBe(100);
  });
});
