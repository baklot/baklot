import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type {
  DepartmentCheck,
  Verdict,
} from "../../core/src/domain.ts";
import type {
  GenerationOutcome,
  GenerationRequest,
  MusicGenerator,
  MusicRequest,
  SemanticGate,
  SemanticGateRequest,
  SpeechGenerator,
  SpeechRequest,
  Submission,
  VideoGenerator,
} from "../../core/src/ports.ts";
import type { ProviderDescriptor } from "./registry.ts";
import type { ImageGenerator, ImageRequest, ImageResult } from "./image.ts";
export interface FixtureDepiction {
  readonly subject: string;
  readonly action: string;
  readonly color: string;
  readonly environment: string;
  readonly isControlFailure: boolean;
  readonly description: string;
}

export const DEPICTIONS = {
  redDeliveryVan: {
    subject: "red delivery van",
    action: "moves left to right",
    color: "red",
    environment: "city road",
    isControlFailure: false,
    description: "A red delivery van moves left to right along a city road.",
  },
  blueSailboat: {
    subject: "blue sailboat",
    action: "floating on water",
    color: "blue",
    environment: "open ocean",
    isControlFailure: true,
    description: "A blue sailboat floats on open ocean water under clear sky.",
  },
} as const satisfies Record<string, FixtureDepiction>;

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

function computeDigest(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

interface StoredVideoJob {
  readonly providerJobId: string;
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly costCents: number;
  readonly depiction: FixtureDepiction;
  cancelled?: boolean;
}

export class FixtureVideoGenerator implements VideoGenerator {
  readonly id = "fixture-video";
  readonly models = ["fixture-video", "fixture-video-v1"] as const;

  private readonly jobs = new Map<string, StoredVideoJob>();
  private readonly depictionsByDigest = new Map<string, FixtureDepiction>();
  private readonly depictionOverrides = new Map<string, FixtureDepiction>();
  private globalOverride: FixtureDepiction | null = null;

  maxShotSeconds(_model: string): number {
    return 60;
  }

  setDepictionOverride(key: string, depiction: FixtureDepiction | null): void {
    if (depiction === null) {
      this.depictionOverrides.delete(key);
    } else {
      this.depictionOverrides.set(key, depiction);
    }
  }

  setGlobalDepiction(depiction: FixtureDepiction | null): void {
    this.globalOverride = depiction;
  }

  describe(target: Uint8Array | string): FixtureDepiction | undefined {
    if (typeof target === "string") {
      const job = this.jobs.get(target);
      if (job) return job.depiction;
      const normalized = target.startsWith("sha256:") ? target : `sha256:${target}`;
      return this.depictionsByDigest.get(normalized);
    }
    const digest = computeDigest(target);
    return this.depictionsByDigest.get(digest);
  }

  private resolveDepiction(req: GenerationRequest): FixtureDepiction {
    if (this.globalOverride) return this.globalOverride;

    const shotId = req.shot?.id;
    if (shotId && this.depictionOverrides.has(shotId)) {
      return this.depictionOverrides.get(shotId)!;
    }

    const force = req.settings["forceDepiction"] ?? req.settings["depiction"];
    if (typeof force === "string") {
      const lower = force.toLowerCase();
      if (lower.includes("sailboat") || lower.includes("boat")) return DEPICTIONS.blueSailboat;
      if (lower.includes("van") || lower.includes("delivery")) return DEPICTIONS.redDeliveryVan;
      return {
        subject: force,
        action: "custom action",
        color: "custom",
        environment: "custom environment",
        isControlFailure: false,
        description: `Custom depiction: ${force}`,
      };
    }

    if (req.settings["semanticMismatch"] === true) {
      return DEPICTIONS.blueSailboat;
    }

    const promptLower = (req.prompt ?? "").toLowerCase();
    if (promptLower.includes("sailboat") || promptLower.includes("blue boat")) {
      return DEPICTIONS.blueSailboat;
    }
    if (promptLower.includes("van") || promptLower.includes("delivery")) {
      return DEPICTIONS.redDeliveryVan;
    }

    const seed = req.seed ?? 42;
    const colors = ["blue", "green", "purple", "orange", "teal", "yellow"] as const;
    const color = colors[Math.abs(seed) % colors.length] ?? "blue";
    return {
      subject: "geometric shape",
      action: "moving shape",
      color,
      environment: "solid background",
      isControlFailure: false,
      description: `Deterministic moving geometric shape in ${color} from seed ${seed}.`,
    };
  }

  private renderVideoBytes(req: GenerationRequest, depiction: FixtureDepiction): Uint8Array {
    const ffmpeg = getFfmpegBin();
    const fps = Math.max(1, Math.round(req.fps));
    const frames = Math.max(1, Math.round(req.frames));
    const width = req.width % 2 === 0 ? req.width : req.width + 1;
    const height = req.height % 2 === 0 ? req.height : req.height + 1;
    const duration = frames / fps;
    const seed = req.seed ?? 0;

    // In drawbox, `t` is the box thickness, not the clock, so a drawbox cannot move over time.
    // ffmpeg 9.1 also rejects a drawbox whose position expression reads `t` at configure time.
    // Static shapes stay drawbox; moving shapes are colour sources overlaid with a time-based x.
    let baseColor = "black";
    const staticBoxes: string[] = [];
    const sprites: Array<{ color: string; w: number; h: number; x: string; y: string }> = [];
    if (depiction.subject === "red delivery van") {
      baseColor = "0x333333";
      staticBoxes.push("drawbox=x=0:y=ih*0.7:w=iw:h=ih*0.05:color=0xdddddd:t=fill");
      const vanX = `-100+t*(W+100)/${duration}`;
      sprites.push(
        { color: "red", w: 120, h: 60, x: vanX, y: "H*0.4" },
        { color: "white", w: 30, h: 25, x: `${vanX}+80`, y: "H*0.4+10" },
        { color: "black", w: 25, h: 15, x: `${vanX}+15`, y: "H*0.4+55" },
        { color: "black", w: 25, h: 15, x: `${vanX}+80`, y: "H*0.4+55" },
      );
    } else if (depiction.subject === "blue sailboat") {
      baseColor = "0x115599";
      staticBoxes.push(
        "drawbox=x=iw*0.35:y=ih*0.5:w=iw*0.3:h=ih*0.1:color=0x002266:t=fill",
        "drawbox=x=iw*0.48:y=ih*0.2:w=iw*0.02:h=ih*0.3:color=0x442200:t=fill",
        "drawbox=x=iw*0.50:y=ih*0.22:w=iw*0.12:h=ih*0.25:color=white:t=fill",
      );
    } else {
      baseColor = depiction.color || "blue";
      const yOffset = Math.abs(seed % Math.max(1, height - 100));
      const xOffset = Math.abs((seed * 7) % 40);
      sprites.push({ color: "white", w: 80, h: 80, x: `${xOffset}+t*(W-80)/${duration}`, y: String(yOffset) });
    }

    const graphParts: string[] = [];
    let current = "0:v";
    if (staticBoxes.length > 0) {
      graphParts.push(`[${current}]${staticBoxes.join(",")}[bg]`);
      current = "bg";
    }
    sprites.forEach((s, i) => {
      graphParts.push(`color=c=${s.color}:s=${s.w}x${s.h}:r=${fps}:d=${duration}[s${i}]`);
      graphParts.push(`[${current}][s${i}]overlay=x='${s.x}':y='${s.y}'[v${i}]`);
      current = `v${i}`;
    });
    graphParts.push(`[${current}]null[out]`);
    const filterGraph = graphParts.join(";");

    const tempDir = mkdtempSync(join(tmpdir(), "omni-fixture-"));
    const outputPath = join(tempDir, "out.mp4");

    try {
      const args = [
        "-y",
        "-f",
        "lavfi",
        "-i",
        `color=c=${baseColor}:s=${width}x${height}:r=${fps}:d=${duration}`,
        "-filter_complex",
        filterGraph,
        "-map",
        "[out]",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-tune",
        "stillimage",
        "-threads",
        "1",
        "-fflags",
        "+bitexact",
        "-flags",
        "+bitexact",
        "-g",
        String(fps),
        "-pix_fmt",
        "yuv420p",
        "-frames:v",
        String(frames),
        "-movflags",
        "+faststart",
        outputPath,
      ];

      const res = spawnSync(ffmpeg, args, { stdio: ["ignore", "pipe", "pipe"] });
      if (res.status !== 0) {
        const err = res.stderr?.toString() || "Unknown ffmpeg error";
        throw new Error(`ffmpeg failed to render fixture video: ${err}`);
      }

      return new Uint8Array(readFileSync(outputPath));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  async submit(model: string, req: GenerationRequest, idempotencyKey: string): Promise<Submission> {
    const providerJobId = `fixture_job_${idempotencyKey || randomUUID()}`;
    const depiction = this.resolveDepiction(req);
    const bytes = this.renderVideoBytes(req, depiction);
    const digest = computeDigest(bytes);

    this.depictionsByDigest.set(digest, depiction);
    this.jobs.set(providerJobId, {
      providerJobId,
      bytes,
      mediaType: "video/mp4",
      costCents: 0,
      depiction,
    });

    return {
      providerJobId,
      maxCents: 0,
    };
  }

  async poll(providerJobId: string): Promise<GenerationOutcome> {
    const job = this.jobs.get(providerJobId);
    if (!job) {
      return {
        kind: "failed",
        reason: `Fixture job not found: ${providerJobId}`,
        retryable: false,
      };
    }
    if (job.cancelled) {
      return {
        kind: "failed",
        reason: `Fixture job was cancelled: ${providerJobId}`,
        retryable: false,
      };
    }
    return {
      kind: "ready",
      bytes: job.bytes,
      mediaType: job.mediaType,
      costCents: job.costCents,
    };
  }

  async cancel(providerJobId: string): Promise<void> {
    const job = this.jobs.get(providerJobId);
    if (job) {
      job.cancelled = true;
    }
  }
}

export class FixtureSpeechGenerator implements SpeechGenerator {
  readonly id = "fixture-speech";

  async synthesize(req: SpeechRequest): Promise<{ bytes: Uint8Array; mediaType: string; costCents: number }> {
    const ffmpeg = getFfmpegBin();

    let duration: number;
    const requestedSeconds = req.settings["durationSeconds"] ?? req.settings["seconds"];
    if (typeof requestedSeconds === "number" && requestedSeconds > 0) {
      duration = requestedSeconds;
    } else {
      const words = req.text.trim().split(/\s+/).filter(Boolean);
      duration = Math.max(0.5, words.length * 0.4);
    }

    const hash = createHash("sha256").update(req.text).update(req.voiceId).digest();
    const freq = 220 + ((hash[0] ?? 0) % 440);

    const tempDir = mkdtempSync(join(tmpdir(), "omni-speech-"));
    const outputPath = join(tempDir, "out.mp3");

    try {
      const args = [
        "-y",
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=${freq}:duration=${duration}`,
        "-c:a",
        "libmp3lame",
        "-b:a",
        "128k",
        "-fflags",
        "+bitexact",
        "-flags",
        "+bitexact",
        outputPath,
      ];

      const res = spawnSync(ffmpeg, args, { stdio: ["ignore", "pipe", "pipe"] });
      if (res.status !== 0) {
        const err = res.stderr?.toString() || "Unknown ffmpeg error";
        throw new Error(`ffmpeg failed to render fixture speech: ${err}`);
      }

      const bytes = new Uint8Array(readFileSync(outputPath));
      return {
        bytes,
        mediaType: "audio/mpeg",
        costCents: 0,
      };
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

export class FixtureMusicGenerator implements MusicGenerator {
  readonly id = "fixture-music";

  async compose(req: MusicRequest): Promise<{ bytes: Uint8Array; mediaType: string; costCents: number }> {
    const ffmpeg = getFfmpegBin();
    const duration = Math.max(0.5, req.seconds);

    const hash = createHash("sha256").update(req.prompt).digest();
    const freq = 110 + ((hash[0] ?? 0) % 220);

    const tempDir = mkdtempSync(join(tmpdir(), "omni-music-"));
    const outputPath = join(tempDir, "out.mp3");

    try {
      const args = [
        "-y",
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=${freq}:duration=${duration}`,
        "-c:a",
        "libmp3lame",
        "-b:a",
        "128k",
        "-fflags",
        "+bitexact",
        "-flags",
        "+bitexact",
        outputPath,
      ];

      const res = spawnSync(ffmpeg, args, { stdio: ["ignore", "pipe", "pipe"] });
      if (res.status !== 0) {
        const err = res.stderr?.toString() || "Unknown ffmpeg error";
        throw new Error(`ffmpeg failed to render fixture music: ${err}`);
      }

      const bytes = new Uint8Array(readFileSync(outputPath));
      return {
        bytes,
        mediaType: "audio/mpeg",
        costCents: 0,
      };
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

export const FIXTURE_VIDEO_DESCRIPTOR: ProviderDescriptor = {
  id: "fixture-video",
  label: "Fixture Video Generator",
  capability: "video",
  models: ["fixture-video", "fixture-video-v1"],
  credential: "NONE",
  capabilities: {
    startFrameConditioning: true,
    endFrameConditioning: true,
    imageToVideo: true,
    textToVideo: true,
    lipSync: true,
    elementBinding: true,
    stockRetrieval: true,
    durationLimits: {
      minSeconds: 1,
      maxSeconds: 60,
    },
    resolutionLimits: {
      maxWidth: 3840,
      maxHeight: 2160,
      supportedResolutions: ["720p", "1080p", "4k"],
      supportedAspectRatios: ["16:9", "9:16", "1:1"],
    },
  },
};

export const FIXTURE_SPEECH_DESCRIPTOR: ProviderDescriptor = {
  id: "fixture-speech",
  label: "Fixture Speech Generator",
  capability: "speech",
  models: ["fixture-speech", "fixture-speech-v1"],
  credential: "NONE",
};

export const FIXTURE_MUSIC_DESCRIPTOR: ProviderDescriptor = {
  id: "fixture-music",
  label: "Fixture Music Generator",
  capability: "music",
  models: ["fixture-music", "fixture-music-v1"],
  credential: "NONE",
};

export const FIXTURE_REVIEW_DESCRIPTOR: ProviderDescriptor = {
  id: "fixture-review",
  label: "Fixture Semantic Review Gate",
  capability: "review",
  models: ["fixture-review", "fixture-review-v1"],
  credential: "NONE",
};
export const FIXTURE_IMAGE_DESCRIPTOR: ProviderDescriptor = {
  id: "fixture-image",
  label: "Fixture Image Generator",
  capability: "image",
  models: ["fixture-image", "fixture-image-v1"],
  credential: "NONE",
  capabilities: {
    textToImage: true,
    resolutionLimits: {
      maxWidth: 1920,
      maxHeight: 1080,
    },
  },
};

const FALLBACK_1X1_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
  0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

export class FixtureImageGenerator implements ImageGenerator {
  readonly id = "fixture-image";

  async generate(req: ImageRequest): Promise<ImageResult> {
    const width = req.width ?? 512;
    const height = req.height ?? 512;
    const ffmpeg = getFfmpegBin();
    try {
      const proc = spawnSync(ffmpeg, [
        "-v", "error",
        "-f", "lavfi",
        "-i", `color=c=blue:s=${width}x${height}:d=1`,
        "-vframes", "1",
        "-f", "image2",
        "-c:v", "png",
        "pipe:1",
      ]);
      if (proc.status === 0 && proc.stdout?.length > 0) {
        return {
          bytes: new Uint8Array(proc.stdout),
          mediaType: "image/png",
          width,
          height,
          costCents: 0,
        };
      }
    } catch {
      // Fall back to 1x1 PNG
    }

    return {
      bytes: FALLBACK_1X1_PNG,
      mediaType: "image/png",
      width: 1,
      height: 1,
      costCents: 0,
    };
  }

  async maxCostCents(_req: ImageRequest): Promise<number> {
    return 0;
  }
}


export class FixtureSemanticGate implements SemanticGate {
  readonly id = "fixture-review";
  readonly version = "1.0.0";
  readonly minSeconds = 1.0;
  readonly maxSeconds = 3600;
  readonly maxBytes = 2_000_000_000;

  async review(req: SemanticGateRequest): Promise<Verdict> {
    const checks: DepartmentCheck[] = req.departments.map((d) => ({
      department: d,
      result: "pass" as const,
      criterion: "Conforms to fixture rubric",
      evidenceStart: 0,
      evidenceEnd: null,
      reason: "Fixture semantic gate passing evaluation",
    }));

    return {
      shotIds: req.shotIds,
      artifactDigest: req.artifactDigest,
      contextDigest: req.artifactDigest,
      canonVersion: req.canonVersion,
      rubricVersion: req.rubricVersion,
      status: "pass",
      checks,
      evaluationOffsetFrames: req.window?.offsetFrames ?? 0,
      evaluationFrames: req.window?.frames ?? 0,
      evaluator: this.id,
      evaluatorVersion: this.version,
      costCents: 0,
      createdAt: new Date().toISOString(),
    };
  }
}
