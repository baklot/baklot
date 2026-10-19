import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AtlasClient,
  AtlasError,
  type AtlasClientConfig,
  type AtlasPollDoneResult,
  type AtlasPollStatus,
  type FetchFn,
} from "./atlas-client.ts";

export const ATLAS_3D_MODELS = [
  "hi3d/v3.0-quality/image-to-3d",
  "tencent/hunyuan3d-pro/image-to-3d",
  "tripo-h3.1/image-to-3d",
  "meshy-v7/multi-image-to-3d",
  "bytedance/seed3d-v2.0/image-to-3d",
] as const;

export type Atlas3DModel = (typeof ATLAS_3D_MODELS)[number];

export const RECORDED_ATLAS_3D_PRICES: Record<Atlas3DModel, number> = {
  "hi3d/v3.0-quality/image-to-3d": 0.017,
  "tencent/hunyuan3d-pro/image-to-3d": 0.02,
  "tripo-h3.1/image-to-3d": 0.1,
  "meshy-v7/multi-image-to-3d": 0.02,
  "bytedance/seed3d-v2.0/image-to-3d": 0.353,
};

export type ViewOrientation = "front" | "back" | "left" | "right";

export interface Atlas3DInput {
  readonly model: Atlas3DModel;
  readonly images: readonly string[];
  readonly views?: readonly ViewOrientation[] | undefined;
  readonly should_texture?: boolean | undefined;
  readonly enable_pbr?: boolean | undefined;
  readonly rmbg?: boolean | undefined;
  readonly output_format?: string | undefined;
  readonly generate_type?: "Normal" | "Geometry" | undefined;
  readonly face_count?: number | undefined;
  readonly [key: string]: unknown;
}

export interface Atlas3DSubmitResult {
  readonly predictionId: string;
  readonly pollUrl: string;
  readonly rawResponse: unknown;
}

export interface Atlas3DResult {
  readonly predictionId: string;
  readonly model: Atlas3DModel;
  readonly resultUrl: string;
  readonly glbBytes: Uint8Array;
  readonly costDollars: number;
  readonly rawResponse: unknown;
}

export function validateAtlas3DInput(input: Atlas3DInput): void {
  if (!input.model || typeof input.model !== "string") {
    throw new AtlasError(400, "MISSING_MODEL", "Atlas 3D generation requires an explicit model name");
  }
  if (!ATLAS_3D_MODELS.includes(input.model)) {
    throw new AtlasError(
      400,
      "UNSUPPORTED_MODEL",
      `Model '${input.model}' is not a supported Atlas 3D model. Supported: ${ATLAS_3D_MODELS.join(", ")}`,
    );
  }
  if (!Array.isArray(input.images) || input.images.length === 0) {
    throw new AtlasError(400, "MISSING_IMAGES", "Atlas 3D generation requires at least one input image URL");
  }
  for (let i = 0; i < input.images.length; i++) {
    const img = input.images[i];
    if (typeof img !== "string" || img.trim().length === 0) {
      throw new AtlasError(400, "INVALID_IMAGE_URL", `Image at index ${i} is empty or invalid`);
    }
  }
}

export function buildAtlas3DPayload(input: Atlas3DInput): Record<string, unknown> {
  validateAtlas3DInput(input);
  const images = input.images;

  switch (input.model) {
    case "hi3d/v3.0-quality/image-to-3d": {
      const payload: Record<string, unknown> = {
        model: input.model,
        image: images[0],
        should_texture: input.should_texture ?? true,
        enable_pbr: input.enable_pbr ?? true,
        rmbg: input.rmbg ?? true,
        output_format: input.output_format ?? "glb",
      };
      if (images.length > 1) {
        payload.reference_images = images.slice(1, 4);
        if (input.views && input.views.length > 0) {
          const viewOrder: ViewOrientation[] = ["front", "back", "left", "right"];
          payload.multi_images_bit = viewOrder.map((v) => (input.views!.includes(v) ? "1" : "0")).join("");
        } else {
          payload.multi_images_bit = "1".repeat(Math.min(images.length, 4)).padEnd(4, "0");
        }
      }
      return payload;
    }

    case "tencent/hunyuan3d-pro/image-to-3d": {
      return {
        model: input.model,
        image: images[0],
        generate_type: input.generate_type ?? "Normal",
        enable_pbr: input.enable_pbr ?? true,
        face_count: input.face_count ?? 500000,
      };
    }

    case "tripo-h3.1/image-to-3d": {
      return {
        model: input.model,
        image_url: images[0],
        texture: input.should_texture ?? true,
        pbr: input.enable_pbr ?? true,
      };
    }

    case "meshy-v7/multi-image-to-3d": {
      return {
        model: input.model,
        reference_images: images.slice(0, 4),
        should_texture: input.should_texture ?? true,
        enable_pbr: input.enable_pbr ?? true,
        target_formats: ["glb"],
      };
    }

    case "bytedance/seed3d-v2.0/image-to-3d": {
      return {
        model: input.model,
        image: images[0],
        file_format: "glb",
      };
    }

    default: {
      throw new AtlasError(400, "UNSUPPORTED_MODEL", `Unknown model '${input.model}'`);
    }
  }
}

function findGlbRecursive(dir: string): string | undefined {
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = findGlbRecursive(fullPath);
      if (nested) return nested;
    } else if (entry.name.toLowerCase().endsWith(".glb")) {
      return fullPath;
    }
  }
  return undefined;
}

export function extractGlbFromZip(zipBytes: Uint8Array): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), "atlas3d-unzip-"));
  const zipPath = join(dir, "archive.zip");
  try {
    writeFileSync(zipPath, zipBytes);
    execFileSync("/usr/bin/unzip", ["-q", zipPath, "-d", dir]);
    const glbFile = findGlbRecursive(dir);
    if (!glbFile) {
      const allFiles = readdirSync(dir);
      throw new AtlasError(500, "GLB_NOT_FOUND_IN_ZIP", `Zip archive did not contain a .glb file: ${allFiles.join(", ")}`);
    }
    return new Uint8Array(readFileSync(glbFile));
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

function extractPollUrl(rawResponse: unknown, fallbackId: string): string {
  if (rawResponse && typeof rawResponse === "object") {
    if ("data" in rawResponse && rawResponse.data && typeof rawResponse.data === "object") {
      const dataObj = rawResponse.data;
      if ("urls" in dataObj && dataObj.urls && typeof dataObj.urls === "object") {
        const urlsObj = dataObj.urls;
        if ("get" in urlsObj && typeof urlsObj.get === "string" && urlsObj.get.length > 0) {
          return urlsObj.get;
        }
      }
    }
    if ("urls" in rawResponse && rawResponse.urls && typeof rawResponse.urls === "object") {
      const urlsObj = rawResponse.urls;
      if ("get" in urlsObj && typeof urlsObj.get === "string" && urlsObj.get.length > 0) {
        return urlsObj.get;
      }
    }
  }
  return fallbackId;
}

function extractPriceFromResponse(rawResponse: unknown, fallbackPrice: number): number {
  if (
    rawResponse &&
    typeof rawResponse === "object" &&
    "data" in rawResponse &&
    rawResponse.data &&
    typeof rawResponse.data === "object"
  ) {
    const dataObj = rawResponse.data;
    if ("price" in dataObj && dataObj.price !== undefined) {
      const p =
        typeof dataObj.price === "string"
          ? parseFloat(dataObj.price)
          : typeof dataObj.price === "number"
            ? dataObj.price
            : NaN;
      if (Number.isFinite(p) && p >= 0) {
        return p;
      }
    }
  }
  return fallbackPrice;
}

export class Atlas3DClient {
  private readonly client: AtlasClient;
  private readonly fetchFn: FetchFn;

  constructor(config: AtlasClientConfig = {}) {
    this.client = new AtlasClient(config);
    this.fetchFn = config.fetchFn ?? globalThis.fetch;
  }

  async submit(input: Atlas3DInput): Promise<Atlas3DSubmitResult> {
    const payload = buildAtlas3DPayload(input);
    const submitRes = await this.client.submit("/api/v1/model/generateImage", payload);
    const pollUrl = extractPollUrl(submitRes.rawResponse, submitRes.predictionId);

    return {
      predictionId: submitRes.predictionId,
      pollUrl,
      rawResponse: submitRes.rawResponse,
    };
  }

  async poll(predictionIdOrUrl: string): Promise<AtlasPollStatus> {
    return this.client.poll(predictionIdOrUrl);
  }
  async pollUntilDone(
    predictionIdOrUrl: string,
    options?: { pollIntervalMs?: number; pollTimeoutMs?: number },
  ): Promise<AtlasPollDoneResult> {
    return this.client.pollUntilDone(predictionIdOrUrl, options);
  }

  async generate(
    input: Atlas3DInput,
    options?: { pollIntervalMs?: number; pollTimeoutMs?: number },
  ): Promise<Atlas3DResult> {
    const submission = await this.submit(input);
    const done = await this.pollUntilDone(submission.pollUrl, options);

    const outputs = done.outputs;
    if (!outputs || outputs.length === 0) {
      throw new AtlasError(500, "EMPTY_OUTPUTS", `Task ${done.predictionId} completed with no output URLs`);
    }

    const candidateUrl = outputs.find((u) => u.toLowerCase().endsWith(".glb") || u.toLowerCase().endsWith(".zip"));
    const resultUrl = candidateUrl ?? outputs[0];
    if (!resultUrl) {
      throw new AtlasError(500, "EMPTY_OUTPUTS", `Task ${done.predictionId} produced no valid result URL`);
    }
    // Download the model
    const dlRes = await this.fetchFn(resultUrl);
    if (!dlRes.ok) {
      throw new AtlasError(
        dlRes.status,
        "DOWNLOAD_FAILED",
        `Failed to download 3D model from ${resultUrl}: HTTP ${dlRes.status}`,
      );
    }
    const dlBytes = new Uint8Array(await dlRes.arrayBuffer());

    let glbBytes: Uint8Array;
    const isZip =
      resultUrl.toLowerCase().endsWith(".zip") ||
      input.model === "bytedance/seed3d-v2.0/image-to-3d" ||
      (dlBytes.length >= 4 && dlBytes[0] === 0x50 && dlBytes[1] === 0x4b && dlBytes[2] === 0x03 && dlBytes[3] === 0x04);
    if (isZip) {
      glbBytes = extractGlbFromZip(dlBytes);
    } else {
      glbBytes = dlBytes;
    }

    // Parse cost
    const costDollars = extractPriceFromResponse(
      done.rawResponse,
      RECORDED_ATLAS_3D_PRICES[input.model] ?? 0.02,
    );

    return {
      predictionId: done.predictionId,
      model: input.model,
      resultUrl,
      glbBytes,
      costDollars,
      rawResponse: done.rawResponse,
    };
  }
}
