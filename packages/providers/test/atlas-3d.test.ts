import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ATLAS_3D_MODELS,
  Atlas3DClient,
  buildAtlas3DPayload,
  extractGlbFromZip,
  validateAtlas3DInput,
  type Atlas3DInput,
  type Atlas3DModel,
} from "../src/atlas-3d.ts";
import type { FetchFn } from "../src/atlas-client.ts";

describe("atlas-3d", () => {
  it("validates input properly", () => {
    expect(() =>
      validateAtlas3DInput({
        model: "invalid/model" as unknown as Atlas3DModel,
        images: ["https://example.com/img.jpg"],
      }),
    ).toThrow("not a supported Atlas 3D model");
    expect(() =>
      validateAtlas3DInput({
        model: "hi3d/v3.0-quality/image-to-3d",
        images: [],
      }),
    ).toThrow("requires at least one input image");
    expect(() =>
      validateAtlas3DInput({
        model: "hi3d/v3.0-quality/image-to-3d",
        images: [""],
      }),
    ).toThrow("empty or invalid");
  });

  it("builds hi3d payloads for single and multi-view", () => {
    const single = buildAtlas3DPayload({
      model: "hi3d/v3.0-quality/image-to-3d",
      images: ["https://example.com/front.jpg"],
    });
    expect(single.model).toBe("hi3d/v3.0-quality/image-to-3d");
    expect(single.image).toBe("https://example.com/front.jpg");
    expect(single.output_format).toBe("glb");
    expect(single.reference_images).toBeUndefined();

    const multi = buildAtlas3DPayload({
      model: "hi3d/v3.0-quality/image-to-3d",
      images: [
        "https://example.com/front.jpg",
        "https://example.com/back.jpg",
        "https://example.com/left.jpg",
      ],
      views: ["front", "back", "left"],
    });
    expect(multi.image).toBe("https://example.com/front.jpg");
    expect(multi.reference_images).toEqual([
      "https://example.com/back.jpg",
      "https://example.com/left.jpg",
    ]);
    expect(multi.multi_images_bit).toBe("1110");
  });

  it("builds hunyuan3d-pro payload", () => {
    const payload = buildAtlas3DPayload({
      model: "tencent/hunyuan3d-pro/image-to-3d",
      images: ["https://example.com/front.jpg"],
      generate_type: "Normal",
      enable_pbr: true,
      face_count: 500000,
    });
    expect(payload.model).toBe("tencent/hunyuan3d-pro/image-to-3d");
    expect(payload.image).toBe("https://example.com/front.jpg");
    expect(payload.generate_type).toBe("Normal");
    expect(payload.enable_pbr).toBe(true);
    expect(payload.face_count).toBe(500000);
  });

  it("builds tripo-h3.1 payload", () => {
    const payload = buildAtlas3DPayload({
      model: "tripo-h3.1/image-to-3d",
      images: ["https://example.com/front.jpg"],
    });
    expect(payload.model).toBe("tripo-h3.1/image-to-3d");
    expect(payload.image_url).toBe("https://example.com/front.jpg");
    expect(payload.texture).toBe(true);
    expect(payload.pbr).toBe(true);
  });

  it("builds meshy-v7 payload", () => {
    const payload = buildAtlas3DPayload({
      model: "meshy-v7/multi-image-to-3d",
      images: ["https://example.com/1.jpg", "https://example.com/2.jpg"],
    });
    expect(payload.model).toBe("meshy-v7/multi-image-to-3d");
    expect(payload.reference_images).toEqual([
      "https://example.com/1.jpg",
      "https://example.com/2.jpg",
    ]);
    expect(payload.target_formats).toEqual(["glb"]);
  });

  it("builds seed3d-v2.0 payload", () => {
    const payload = buildAtlas3DPayload({
      model: "bytedance/seed3d-v2.0/image-to-3d",
      images: ["https://example.com/front.jpg"],
    });
    expect(payload.model).toBe("bytedance/seed3d-v2.0/image-to-3d");
    expect(payload.image).toBe("https://example.com/front.jpg");
    expect(payload.file_format).toBe("glb");
  });

  it("extracts glb from zip archive", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "test-zip-create-"));
    const dummyGlb = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00, 0xaa, 0xbb]);
    const glbPath = join(tempDir, "model.glb");
    const zipPath = join(tempDir, "archive.zip");
    try {
      writeFileSync(glbPath, dummyGlb);
      execFileSync("/usr/bin/zip", ["-j", zipPath, glbPath]);
      const zipBytes = new Uint8Array(readFileSync(zipPath));
      const extracted = extractGlbFromZip(zipBytes);
      expect(extracted).toEqual(dummyGlb);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("submits, polls, and generates model with Atlas3DClient", async () => {
    const calls: string[] = [];
    const fakeFetch: FetchFn = async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(urlStr);
      if (urlStr.includes("/generateImage")) {
        return new Response(
          JSON.stringify({
            code: 200,
            data: {
              id: "pred_12345",
              urls: { get: "https://api.atlascloud.ai/api/v1/model/prediction/pred_12345" },
              status: "processing",
            },
          }),
          { status: 200 },
        );
      }

      if (urlStr.includes("/prediction/pred_12345")) {
        return new Response(
          JSON.stringify({
            code: 200,
            data: {
              id: "pred_12345",
              status: "completed",
              outputs: ["https://storage.example.com/models/output.glb"],
              price: "0.017",
            },
          }),
          { status: 200 },
        );
      }

      if (urlStr.includes("/output.glb")) {
        // Return dummy GLB header
        const dummyGlb = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00]);
        return new Response(dummyGlb, {
          status: 200,
          headers: { "Content-Type": "model/gltf-binary" },
        });
      }

      return new Response("Not found", { status: 404 });
    };

    const client = new Atlas3DClient({
      apiKey: "test-api-key",
      fetchFn: fakeFetch,
      pollIntervalMs: 10,
    });

    const result = await client.generate({
      model: "hi3d/v3.0-quality/image-to-3d",
      images: ["https://example.com/front.jpg"],
    });

    expect(result.predictionId).toBe("pred_12345");
    expect(result.model).toBe("hi3d/v3.0-quality/image-to-3d");
    expect(result.costDollars).toBe(0.017);
    expect(result.glbBytes.length).toBe(8);
  });
});
