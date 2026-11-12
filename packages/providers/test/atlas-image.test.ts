import { beforeEach, describe, expect, it } from "bun:test";
import { enterSpendGrant, grantTestSpend } from "../../core/src/spend-authority.ts";
import { AtlasError } from "../src/atlas-client.ts";
import { AtlasImageGenerator, ATLAS_IMAGE_DESCRIPTOR, createDefaultRegistry } from "../src/index.ts";

beforeEach(() => {
  enterSpendGrant(grantTestSpend());
});

interface WireCall {
  readonly url: string;
  readonly method: string;
  readonly body: Record<string, unknown> | null;
}

/** Atlas's calculate, generateImage, prediction and output-download endpoints, recorded. */
function atlasWire(options: { readonly settledPrice?: string; readonly downloadStatus?: number } = {}) {
  const calls: WireCall[] = [];
  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input.toString();
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ url, method: init?.method ?? "GET", body });
    if (url.endsWith("/api/v1/model/calculate")) {
      return Response.json({ code: 200, msg: "succeed", data: { price: "0.012", origin_price: "0.012", discount: "100" } });
    }
    if (url.endsWith("/api/v1/model/generateImage")) {
      return Response.json({ code: 200, data: { id: "pred-1", urls: { get: "https://api.atlascloud.ai/api/v1/model/prediction/pred-1" } } });
    }
    if (url.endsWith("/api/v1/model/prediction/pred-1")) {
      return Response.json({
        code: 200,
        data: { id: "pred-1", status: "completed", outputs: ["https://cdn.atlascloud.ai/out/pred-1.jpg"], ...(options.settledPrice === undefined ? {} : { price: options.settledPrice }) },
      });
    }
    if (url === "https://cdn.atlascloud.ai/out/pred-1.jpg") {
      return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { status: options.downloadStatus ?? 200, headers: { "content-type": "image/jpeg" } });
    }
    return new Response("not found", { status: 404 });
  };
  return { calls, fetchFn };
}

describe("AtlasImageGenerator", () => {
  it("routes under provider-qualified ids that never displace another host's model", () => {
    expect(ATLAS_IMAGE_DESCRIPTOR.models).toEqual(["atlas:black-forest-labs/flux-dev", "atlas:black-forest-labs/flux-3/text-to-image"]);
    const registry = createDefaultRegistry();
    expect(registry.getImageGenerator("atlas:black-forest-labs/flux-dev").id).toBe("atlas-image");
    expect(registry.getImageGenerator("black-forest-labs/flux-dev").id).toBe("replicate-flux");
  });

  it("quotes through Atlas calculate once per shape, before any generation", async () => {
    const wire = atlasWire();
    const generator = new AtlasImageGenerator({ apiKey: "test-atlas-key", fetchFn: wire.fetchFn });
    const request = { prompt: "A pencil sketch of a printer", width: 1024, height: 576, model: "atlas:black-forest-labs/flux-dev" };
    expect(await generator.maxCostCents(request)).toBe(2);
    expect(await generator.maxCostCents({ ...request, prompt: "A different prompt", seed: 9 })).toBe(2);
    expect(wire.calls).toEqual([{ url: "https://api.atlascloud.ai/api/v1/model/calculate", method: "POST", body: { model: "black-forest-labs/flux-dev", size: "1024*576", num_images: 1 } }]);
  });

  it("submits, polls, downloads, and charges the settled price", async () => {
    const wire = atlasWire({ settledPrice: "0.012" });
    const generator = new AtlasImageGenerator({ apiKey: "test-atlas-key", fetchFn: wire.fetchFn, pollIntervalMs: 0 });
    const result = await generator.generate({ prompt: "A pencil sketch of a printer", width: 1024, height: 576, seed: 42, model: "atlas:black-forest-labs/flux-dev" });
    expect(wire.calls.find((call) => call.url.endsWith("/generateImage"))?.body).toEqual({
      model: "black-forest-labs/flux-dev",
      prompt: "A pencil sketch of a printer",
      size: "1024*576",
      num_images: 1,
      seed: 42,
    });
    expect(result.bytes).toEqual(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    expect(result.mediaType).toBe("image/jpeg");
    expect(result.costCents).toBe(1.2);
  });

  it("sends no seed to a model that takes none, and asks for its aspect by name", async () => {
    const wire = atlasWire();
    const generator = new AtlasImageGenerator({ apiKey: "test-atlas-key", fetchFn: wire.fetchFn, pollIntervalMs: 0 });
    const result = await generator.generate({ prompt: "A pencil sketch", width: 1024, height: 576, seed: 42, model: "atlas:black-forest-labs/flux-3/text-to-image" });
    expect(wire.calls.find((call) => call.url.endsWith("/generateImage"))?.body).toEqual({
      model: "black-forest-labs/flux-3/text-to-image",
      prompt: "A pencil sketch",
      aspect_ratio: "16:9",
      resolution: "1k",
      output_format: "jpeg",
    });
    expect(result.costCents).toBe(1.2);
  });

  it("refuses an unrouted model, a missing size, and a failed download", async () => {
    const wire = atlasWire({ downloadStatus: 403 });
    const generator = new AtlasImageGenerator({ apiKey: "test-atlas-key", fetchFn: wire.fetchFn, pollIntervalMs: 0 });
    expect(generator.maxCostCents({ prompt: "x", width: 1024, height: 576, model: "atlas:some/other-model" })).rejects.toThrow("Atlas image model 'atlas:some/other-model' is not routed");
    expect(generator.maxCostCents({ prompt: "x", model: "atlas:black-forest-labs/flux-dev" })).rejects.toThrow("needs an explicit width and height");
    const failed = generator.generate({ prompt: "x", width: 1024, height: 576, model: "atlas:black-forest-labs/flux-dev" });
    expect(failed).rejects.toBeInstanceOf(AtlasError);
    expect(failed).rejects.toThrow("HTTP 403");
  });
});

/** Atlas's calculate, generateImage, prediction and output-download endpoints, recording each submit body exactly as sent. */
function rawAtlasWire() {
  const calls: { readonly url: string; readonly method: string }[] = [];
  const submitBodies: string[] = [];
  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input.toString();
    calls.push({ url, method: init?.method ?? "GET" });
    if (url.endsWith("/api/v1/model/calculate")) {
      return Response.json({ code: 200, msg: "succeed", data: { price: "0.012", origin_price: "0.012", discount: "100" } });
    }
    if (url.endsWith("/api/v1/model/generateImage")) {
      submitBodies.push(String(init?.body));
      return Response.json({ code: 200, data: { id: "pred-1", urls: { get: "https://api.atlascloud.ai/api/v1/model/prediction/pred-1" } } });
    }
    if (url.endsWith("/api/v1/model/prediction/pred-1")) {
      return Response.json({ code: 200, data: { id: "pred-1", status: "completed", outputs: ["https://cdn.atlascloud.ai/out/pred-1.jpg"] } });
    }
    if (url === "https://cdn.atlascloud.ai/out/pred-1.jpg") {
      return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { status: 200, headers: { "content-type": "image/jpeg" } });
    }
    return new Response("not found", { status: 404 });
  };
  return { calls, submitBodies, fetchFn };
}

describe("AtlasImageGenerator prepare and generatePrepared", () => {
  it("generate sends the same submit bytes as before prepare existed, for each routed model and seed rule", async () => {
    const wire = rawAtlasWire();
    const generator = new AtlasImageGenerator({ apiKey: "test-atlas-key", fetchFn: wire.fetchFn, pollIntervalMs: 0 });
    await generator.generate({ prompt: "A pencil sketch of a printer", width: 1024, height: 576, seed: 42, model: "atlas:black-forest-labs/flux-dev" });
    await generator.generate({ prompt: "A pencil sketch of a printer", width: 1024, height: 576, model: "atlas:black-forest-labs/flux-dev" });
    await generator.generate({ prompt: "A pencil sketch", width: 1024, height: 576, seed: 42, model: "atlas:black-forest-labs/flux-3/text-to-image" });
    await generator.generate({ prompt: "A pencil sketch", width: 576, height: 1024, seed: 7, model: "atlas:black-forest-labs/flux-3/text-to-image" });
    expect(wire.submitBodies).toEqual([
      '{"model":"black-forest-labs/flux-dev","prompt":"A pencil sketch of a printer","size":"1024*576","num_images":1,"seed":42}',
      '{"model":"black-forest-labs/flux-dev","prompt":"A pencil sketch of a printer","size":"1024*576","num_images":1}',
      '{"model":"black-forest-labs/flux-3/text-to-image","prompt":"A pencil sketch","aspect_ratio":"16:9","resolution":"1k","output_format":"jpeg"}',
      '{"model":"black-forest-labs/flux-3/text-to-image","prompt":"A pencil sketch","aspect_ratio":"9:16","resolution":"1k","output_format":"jpeg"}',
    ]);
    expect(wire.calls.map((call) => call.url)).toEqual([
      "https://api.atlascloud.ai/api/v1/model/calculate",
      "https://api.atlascloud.ai/api/v1/model/generateImage",
      "https://api.atlascloud.ai/api/v1/model/prediction/pred-1",
      "https://cdn.atlascloud.ai/out/pred-1.jpg",
      "https://api.atlascloud.ai/api/v1/model/generateImage",
      "https://api.atlascloud.ai/api/v1/model/prediction/pred-1",
      "https://cdn.atlascloud.ai/out/pred-1.jpg",
      "https://api.atlascloud.ai/api/v1/model/calculate",
      "https://api.atlascloud.ai/api/v1/model/generateImage",
      "https://api.atlascloud.ai/api/v1/model/prediction/pred-1",
      "https://cdn.atlascloud.ai/out/pred-1.jpg",
      "https://api.atlascloud.ai/api/v1/model/calculate",
      "https://api.atlascloud.ai/api/v1/model/generateImage",
      "https://api.atlascloud.ai/api/v1/model/prediction/pred-1",
      "https://cdn.atlascloud.ai/out/pred-1.jpg",
    ]);
  });

  it("prepare gives the body and URL that generatePrepared submits, and returns the prediction id Atlas issued", async () => {
    const wire = rawAtlasWire();
    const generator = new AtlasImageGenerator({ apiKey: "test-atlas-key", fetchFn: wire.fetchFn, pollIntervalMs: 0 });
    const prepared = generator.prepare({ prompt: "A pencil sketch of a printer", width: 1024, height: 576, seed: 42, model: "atlas:black-forest-labs/flux-dev" });

    expect(prepared).toMatchObject({
      endpointId: "atlas.image",
      url: "https://api.atlascloud.ai/api/v1/model/generateImage",
      method: "POST",
      model: "atlas:black-forest-labs/flux-dev",
      atlasModel: "black-forest-labs/flux-dev",
      width: 1024,
      height: 576,
    });
    expect(prepared.body).toBe('{"model":"black-forest-labs/flux-dev","prompt":"A pencil sketch of a printer","size":"1024*576","num_images":1,"seed":42}');
    expect(wire.calls).toEqual([]);

    const { image, predictionId } = await generator.generatePrepared(prepared);
    expect(wire.submitBodies).toEqual([prepared.body]);
    expect(predictionId).toBe("pred-1");
    expect(image.bytes).toEqual(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
    expect(image.width).toBe(1024);
    expect(image.height).toBe(576);
  });

  it("prepare refuses a request with no size before any network call, and generatePrepared refuses a transport it did not prepare", async () => {
    const wire = rawAtlasWire();
    const generator = new AtlasImageGenerator({ apiKey: "test-atlas-key", fetchFn: wire.fetchFn, pollIntervalMs: 0 });
    expect(() => generator.prepare({ prompt: "x", model: "atlas:black-forest-labs/flux-dev" })).toThrow("needs an explicit width and height");

    const prepared = generator.prepare({ prompt: "x", width: 1024, height: 576, model: "atlas:black-forest-labs/flux-dev" });
    await expect(generator.generatePrepared({ ...prepared, url: "https://example.invalid/api/v1/model/generateImage" })).rejects.toThrow("Invalid Atlas image transport");
    expect(wire.calls).toEqual([]);
  });
});
