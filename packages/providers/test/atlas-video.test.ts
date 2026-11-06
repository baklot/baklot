import { describe, expect, it } from "bun:test";
import type { ArtifactDigest, SceneId, ShotContract, ShotId } from "../../core/src/domain.ts";
import type { GenerationRequest } from "../../core/src/ports.ts";
import { grantTestSpend, withSpendGrant } from "../../core/src/spend-authority.ts";
import { ATLAS_KLING_IMAGE, ATLAS_KLING_TEXT, AtlasVideoGenerator } from "../src/atlas-video.ts";
import type { HostedProviderOperation } from "../src/kie.ts";

function request(): GenerationRequest {
  const shot: ShotContract = {
    id: "S01" as ShotId, sceneId: "scene" as SceneId, ordinal: 1, narrativePurpose: "test",
    requiredVisible: [], prohibited: [], canonRefs: [], targetFrames: 120, handleFrames: 0,
    requiredDepartments: [], waivedDepartments: [], permittedSubstitutions: [], narrationCueId: null,
  };
  return {
    shot, prompt: "@hero speaks", negativePrompt: "flicker", referenceImages: [],
    frames: 120, fps: 24, width: 1920, height: 1080, seed: null, settings: { sound: true, aspect_ratio: "16:9" },
  };
}

describe("AtlasVideoGenerator", () => {
  it("prepares documented ordered image, element and native audio inputs", async () => {
    const client = new AtlasVideoGenerator({ credentialMode: "prepare", apiKey: "ignored", resolveAssetUrl: async (digest) => `https://assets.example/${digest}` });
    const req = {
      ...request(), referenceImages: ["first" as ArtifactDigest, "last" as ArtifactDigest],
      elements: [{ name: "hero", description: "a performer", images: ["front" as ArtifactDigest, "side" as ArtifactDigest] }],
    };
    const prepared = await client.prepareSubmission(ATLAS_KLING_IMAGE, req);
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(prepared.maxCostCents).toBeNull();
    expect(JSON.parse(prepared.body)).toMatchObject({
      model: ATLAS_KLING_IMAGE, prompt: "<<<element_1>>> speaks\nAvoid: flicker", duration: 5, sound: true,
      image: "https://assets.example/first", end_image: "https://assets.example/last",
      elements: [{ element_name: "hero", element_description: "a performer", reference_type: "image_refer", frontal_image: "https://assets.example/front", refer_images: ["https://assets.example/side"] }],
    });
    await expect(client.submitPrepared(prepared)).rejects.toThrow("preparation-only");
    await expect(client.prepareSubmission(ATLAS_KLING_TEXT, req)).rejects.toThrow();
    await expect(client.prepareSubmission(ATLAS_KLING_IMAGE, { ...req, seed: 42 })).rejects.toThrow("seed");
    await expect(client.prepareSubmission(ATLAS_KLING_IMAGE, { ...req, prompt: "no subject mention" })).rejects.toThrow("referenced");
  });

  it("dispatches exact prepared bytes with each account key, persists ack first, and resumes without claiming cost", async () => {
    const prior = process.env.ATLASCLOUD_API_KEY;
    const req = { ...request(), prompt: "A distant mountain", negativePrompt: null, settings: { sound: false, aspect_ratio: "16:9" } };
    const prepared = await new AtlasVideoGenerator({ credentialMode: "prepare" }).prepareSubmission(ATLAS_KLING_TEXT, req);
    const calls: Array<{ url: string; method: string; body: BodyInit | null | undefined; auth: string | null }> = [];
    const events: string[] = [];
    const operation = (accountId: string): HostedProviderOperation => ({
      accountId, operationId: `video-${accountId}`, credentialRevision: 1,
      async execute(_request, dispatch) {
        events.push(`reserve:${accountId}`);
        try {
          const result = await dispatch();
          events.push(`ack:${result.acknowledgement?.providerJobId}`);
          return result.value;
        } catch (error) {
          events.push(`unknown:${accountId}`);
          throw error;
        }
      },
    });
    const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input), auth = new Headers(init?.headers).get("authorization");
      calls.push({ url, method: init?.method ?? "GET", body: init?.body, auth });
      if (url === prepared.url) {
        if (auth === "Bearer lost") throw new Error("response lost");
        return new Response(JSON.stringify({ code: 200, data: { id: `job-${calls.length}` } }));
      }
      if (url.includes("/prediction/")) return new Response(JSON.stringify({ code: 200, data: { status: "completed", outputs: ["https://assets.example/video"] } }));
      return new Response(new Uint8Array([1, 2]), { headers: { "content-type": "video/mp4" } });
    };
    const downloadMedia = async (url: string) => {
      expect(url).toBe("https://assets.example/video");
      return { bytes: new Uint8Array([1, 2]), mediaType: "video/mp4" };
    };
    process.env.ATLASCLOUD_API_KEY = "ambient";
    try {
      expect(() => new AtlasVideoGenerator({ credentialMode: "hosted", operation: operation("missing") })).toThrow();
      const a = new AtlasVideoGenerator({ credentialMode: "hosted", apiKey: "key-a", operation: operation("a"), fetchFn, downloadMedia });
      const b = new AtlasVideoGenerator({ credentialMode: "hosted", apiKey: "key-b", operation: operation("b"), fetchFn, downloadMedia });
      const noBroker = new AtlasVideoGenerator({ credentialMode: "hosted", apiKey: "key-a", operation: operation("a"), fetchFn });
      await expect(noBroker.submitPrepared(prepared)).rejects.toThrow("broker");
      await expect(a.submitPrepared({ ...prepared, body: JSON.stringify({ model: ATLAS_KLING_IMAGE }) })).rejects.toThrow("selected model");
      expect(calls).toEqual([]);
      const first = await withSpendGrant(grantTestSpend(), () => a.submitPrepared(prepared));
      await withSpendGrant(grantTestSpend(), () => b.submitPrepared(prepared));
      expect(first).toEqual({ providerJobId: "job-1", maxCents: null });
      expect(calls[0]).toEqual({ url: prepared.url, method: prepared.method, body: prepared.body, auth: "Bearer key-a" });
      expect(calls[1]?.auth).toBe("Bearer key-b");
      expect(events).toEqual(["reserve:a", "ack:job-1", "reserve:b", "ack:job-2"]);
      const result = await withSpendGrant(grantTestSpend(), () => a.poll(first.providerJobId));
      expect(result).toEqual({ kind: "ready", bytes: new Uint8Array([1, 2]), mediaType: "video/mp4", costCents: null });
      expect(calls[2]?.url).toBe("https://api.atlascloud.ai/api/v1/model/prediction/job-1");
      expect(calls[2]?.auth).toBe("Bearer key-a");
      const lost = new AtlasVideoGenerator({ credentialMode: "hosted", apiKey: "lost", operation: operation("lost"), fetchFn, downloadMedia });
      await expect(withSpendGrant(grantTestSpend(), () => lost.submitPrepared(prepared))).rejects.toThrow("response lost");
      expect(events.at(-1)).toBe("unknown:lost");
      await expect(a.poll("../other")).rejects.toThrow("prediction ID");
    } finally {
      if (prior === undefined) delete process.env.ATLASCLOUD_API_KEY;
      else process.env.ATLASCLOUD_API_KEY = prior;
    }
  });
});
