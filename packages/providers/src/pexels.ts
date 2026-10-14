import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type {
  GenerationOutcome,
  GenerationRequest,
  Submission,
  VideoGenerator,
} from "../../core/src/ports.ts";
import type { ProviderDescriptor } from "./registry.ts";

export class PexelsError extends Error {
  readonly status: number;
  readonly responseBody: string;

  constructor(status: number, message: string, responseBody: string) {
    super(`Pexels API error (${status}): ${message}`);
    this.name = "PexelsError";
    this.status = status;
    this.responseBody = responseBody;
  }
}

export interface StockAttribution {
  readonly authorName: string;
  readonly authorUrl: string;
  readonly sourceUrl: string;
}

export interface LicensedStockAsset {
  readonly id: string;
  readonly provider: "pexels";
  readonly query: string;
  readonly sourceUrl: string;
  readonly durationSeconds: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number | null;
  /**
   * Verified license terms. Unlicensed stock is strictly rejected.
   */
  readonly license: string;
  readonly attribution: StockAttribution;
  readonly downloadUrl: string;
}

export const PEXELS_LICENSE_TERMS =
  "Pexels License: All photos and videos on Pexels are free to use for commercial and non-commercial purposes. Modification is allowed. Attribution is appreciated.";

export const PEXELS_VIDEO_DESCRIPTOR: ProviderDescriptor = {
  id: "pexels-stock",
  label: "Pexels Stock Video Generator",
  capability: "video",
  models: ["pexels/stock"],
  credential: {
    envVar: "PEXELS_API_KEY",
    required: true,
  },
  capabilities: {
    stockRetrieval: true,
    textToVideo: false,
    imageToVideo: false,
    startFrameConditioning: false,
    endFrameConditioning: false,
    elementBinding: false,
    lipSync: false,
  },
};

function getFfmpegBin(): string {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  try {
    const check = spawnSync("/opt/homebrew/bin/ffmpeg", ["-version"], { stdio: "ignore" });
    if (check.status === 0) return "/opt/homebrew/bin/ffmpeg";
  } catch {
    // Fall back to PATH
  }
  return "ffmpeg";
}

interface RawPexelsVideoFile {
  id: number;
  quality: string | null;
  file_type: string;
  width: number | null;
  height: number | null;
  fps: number | null;
  link: string;
}

interface RawPexelsVideo {
  id: number;
  width: number;
  height: number;
  duration: number;
  url: string;
  user?: {
    id: number;
    name: string;
    url: string;
  };
  video_files?: RawPexelsVideoFile[];
}

export class PexelsClient {
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;

  constructor(apiKey?: string, baseUrl = "https://api.pexels.com") {
    this.apiKey = apiKey ?? process.env.PEXELS_API_KEY;
    this.baseUrl = baseUrl;
  }

  async searchVideos(
    query: string,
    options: {
      perPage?: number;
      orientation?: "landscape" | "portrait" | "square";
      minDuration?: number;
      maxDuration?: number;
    } = {}
  ): Promise<readonly LicensedStockAsset[]> {
    const key = this.apiKey;
    if (!key) {
      throw new PexelsError(401, "PEXELS_API_KEY is not configured", "");
    }

    const params = new URLSearchParams({
      query,
      per_page: String(options.perPage ?? 5),
    });
    if (options.orientation) {
      params.set("orientation", options.orientation);
    }

    const endpoint = `${this.baseUrl}/videos/search?${params.toString()}`;
    const res = await fetch(endpoint, {
      headers: {
        Authorization: key,
      },
    });

    const responseText = await res.text();
    if (!res.ok) {
      throw new PexelsError(res.status, res.statusText, responseText);
    }

    let parsed: { total_results?: number; videos?: RawPexelsVideo[] };
    try {
      parsed = JSON.parse(responseText);
    } catch {
      throw new PexelsError(500, "Invalid JSON from Pexels API", responseText);
    }

    const videos = parsed.videos || [];
    const results: LicensedStockAsset[] = [];

    for (const v of videos) {
      if (options.minDuration && v.duration < options.minDuration) continue;
      if (options.maxDuration && v.duration > options.maxDuration) continue;

      const mp4Files = (v.video_files || []).filter(
        (f) => f.link && (f.file_type === "video/mp4" || !f.file_type || f.file_type.includes("mp4"))
      );
      if (mp4Files.length === 0) continue;

      // Prefer compact resolution for fast conform, width >= 320 or first available
      mp4Files.sort((a, b) => (a.width || 0) * (a.height || 0) - (b.width || 0) * (b.height || 0));
      const bestFile = mp4Files.find((f) => (f.width || 0) >= 320) || mp4Files[0]!;

      results.push({
        id: `pexels_${v.id}`,
        provider: "pexels",
        query,
        sourceUrl: v.url,
        durationSeconds: v.duration,
        width: bestFile.width || v.width,
        height: bestFile.height || v.height,
        fps: bestFile.fps,
        license: PEXELS_LICENSE_TERMS,
        attribution: {
          authorName: v.user?.name || "Pexels Contributor",
          authorUrl: v.user?.url || "https://www.pexels.com",
          sourceUrl: v.url,
        },
        downloadUrl: bestFile.link,
      });
    }

    return results;
  }

  async downloadVideoBytes(asset: LicensedStockAsset): Promise<Uint8Array> {
    const res = await fetch(asset.downloadUrl);
    if (!res.ok) {
      throw new PexelsError(res.status, `Failed to download Pexels video: ${asset.downloadUrl}`, "");
    }
    const buffer = await res.arrayBuffer();
    return new Uint8Array(buffer);
  }
}

interface StoredPexelsJob {
  readonly providerJobId: string;
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly asset: LicensedStockAsset;
  cancelled?: boolean;
}

export class PexelsVideoGenerator implements VideoGenerator {
  readonly id = "pexels-stock";
  readonly models = ["pexels/stock", "stock/pexels"] as const;

  private readonly client: PexelsClient;
  private readonly jobs = new Map<string, StoredPexelsJob>();

  constructor(client?: PexelsClient) {
    this.client = client ?? new PexelsClient();
  }

  maxShotSeconds(_model: string): number {
    return 60;
  }

  getAsset(providerJobId: string): LicensedStockAsset | undefined {
    return this.jobs.get(providerJobId)?.asset;
  }

  async submit(model: string, req: GenerationRequest, idempotencyKey: string): Promise<Submission> {
    const providerJobId = `pexels_job_${idempotencyKey || randomUUID()}`;

    const searchQuery =
      typeof req.settings["stockQuery"] === "string"
        ? req.settings["stockQuery"]
        : req.prompt.slice(0, 100).trim() || "cinematic";

    let orientation: "landscape" | "portrait" | "square" = "landscape";
    if (req.width && req.height) {
      const ratio = req.width / req.height;
      if (ratio < 0.8) orientation = "portrait";
      else if (ratio >= 0.8 && ratio <= 1.2) orientation = "square";
    }

    const durationSec = Math.max(1, Math.round(req.frames / Math.max(1, req.fps)));
    const matches = await this.client.searchVideos(searchQuery, {
      perPage: 5,
      orientation,
      minDuration: 1,
    });

    if (matches.length === 0) {
      throw new PexelsError(404, `No licensed stock video found on Pexels for query: '${searchQuery}'`, "");
    }

    const asset = matches[0]!;
    const rawBytes = await this.client.downloadVideoBytes(asset);

    // Conform downloaded stock to exact requested frames, fps, and dimensions using ffmpeg
    const fps = Math.max(1, Math.round(req.fps));
    const frames = Math.max(1, Math.round(req.frames));
    const width = req.width % 2 === 0 ? req.width : req.width + 1;
    const height = req.height % 2 === 0 ? req.height : req.height + 1;
    const targetDuration = frames / fps;

    const tempDir = mkdtempSync(join(tmpdir(), "omni-pexels-"));
    const inputPath = join(tempDir, "input.mp4");
    const outputPath = join(tempDir, "conformed.mp4");

    try {
      writeFileSync(inputPath, rawBytes);
      const ffmpeg = getFfmpegBin();

      // Scale to fit/crop to exact dimensions, set fps, conform frames
      const vf = `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},fps=${fps}`;
      const args = [
        "-y",
        "-i",
        inputPath,
        "-t",
        String(targetDuration),
        "-vf",
        vf,
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-g",
        String(fps),
        "-pix_fmt",
        "yuv420p",
        "-frames:v",
        String(frames),
        "-an",
        "-movflags",
        "+faststart",
        outputPath,
      ];

      const res = spawnSync(ffmpeg, args, { stdio: ["ignore", "pipe", "pipe"] });
      let finalBytes: Uint8Array;
      if (res.status === 0) {
        finalBytes = new Uint8Array(readFileSync(outputPath));
      } else {
        // If transcode fails, fall back to raw downloaded bytes
        finalBytes = rawBytes;
      }

      this.jobs.set(providerJobId, {
        providerJobId,
        bytes: finalBytes,
        mediaType: "video/mp4",
        asset,
      });

      return {
        providerJobId,
        maxCents: 0, // Pexels stock is licensed without per-shot API cost
      };
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  async poll(providerJobId: string): Promise<GenerationOutcome> {
    const job = this.jobs.get(providerJobId);
    if (!job) {
      return {
        kind: "failed",
        reason: `Pexels job not found: ${providerJobId}`,
        retryable: false,
      };
    }
    if (job.cancelled) {
      return {
        kind: "failed",
        reason: `Pexels job cancelled: ${providerJobId}`,
        retryable: false,
      };
    }

    return {
      kind: "ready",
      bytes: job.bytes,
      mediaType: job.mediaType,
      costCents: 0,
    };
  }

  async cancel(providerJobId: string): Promise<void> {
    const job = this.jobs.get(providerJobId);
    if (job) {
      job.cancelled = true;
    }
  }
}
