import type {
  ArtifactStore,
  GenerationOutcome,
  GenerationRequest,
  Submission,
  TemporaryAssetHost,
  VideoGenerator,
} from "../../core/src/ports.ts";
import { KieError, kieVideoMaxCostCents, type KieConfig } from "./kie.ts";
import { KieJobClient } from "./kie-job.ts";

export class MissingReferenceImageError extends Error {
  readonly code = "MISSING_REFERENCE_IMAGE";

  constructor(
    message = "KieImageVideoGenerator requires referenceImages[0] for image-to-video generation; text-to-video fallback is prohibited"
  ) {
    super(message);
    this.name = "MissingReferenceImageError";
  }
}

export interface KieImageVideoConfig extends KieConfig {
  readonly host: TemporaryAssetHost;
  readonly store: ArtifactStore;
  readonly client?: KieJobClient | undefined;
}

/**
 * Reference-anchored image-to-video generator backed by KIE.ai Wan models.
 *
 * Strictly requires referenceImages[0] to seed first_frame_url. Missing references
 * produce a typed refusal: text-to-video fallback is prohibited to preserve
 * reference continuity and visual canon.
 */
export class KieImageVideoGenerator implements VideoGenerator {
  readonly id = "kie-image-video";
  readonly models = [
    "wan/2-7-image-to-video",
  ] as const;

  private readonly host: TemporaryAssetHost;
  private readonly store: ArtifactStore;
  private readonly client: KieJobClient;

  constructor(config: KieImageVideoConfig) {
    if (!config.host) {
      throw new Error("KieImageVideoGenerator requires a TemporaryAssetHost");
    }
    if (!config.store) {
      throw new Error("KieImageVideoGenerator requires an ArtifactStore");
    }
    this.host = config.host;
    this.store = config.store;
    this.client = config.client ?? new KieJobClient(config);
  }

  maxShotSeconds(model: string): number {
    switch (model) {
      case "wan/2-7-image-to-video":
        // Citing https://docs.kie.ai/market/wan/2-5-text-to-video: duration ceiling is 10s
        return 10;
      default:
        return 5;
    }
  }

  async submit(model: string, req: GenerationRequest, idempotencyKey: string): Promise<Submission> {
    const key = this.client.apiKey;
    if (!key) {
      throw new KieError(401, "UNAUTHORIZED", "KIE_API_KEY is not configured", "");
    }

    // Typed refusal if reference image is missing. Text-to-video fallback is prohibited.
    if (!req.referenceImages || req.referenceImages.length === 0) {
      throw new MissingReferenceImageError(
        "KieImageVideoGenerator requires referenceImages[0] for image-to-video generation; text-to-video fallback is prohibited"
      );
    }

    const firstDigest = req.referenceImages[0];
    if (!firstDigest) {
      throw new MissingReferenceImageError(
        "KieImageVideoGenerator requires referenceImages[0] for image-to-video generation; text-to-video fallback is prohibited"
      );
    }

    const firstArtifact = await this.store.get(firstDigest);
    if (!firstArtifact) {
      throw new Error(`Reference image artifact not found in store: ${firstDigest}`);
    }

    const hostedFirst = await this.host.publish(
      firstArtifact,
      `first_frame_${firstDigest.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 24)}.png`
    );
    const firstFrameUrl = hostedFirst.url;

    // Optional last frame URL from settings or second reference image
    let lastFrameUrl: string | undefined;
    if (typeof req.settings["last_frame_url"] === "string") {
      lastFrameUrl = req.settings["last_frame_url"];
    } else if (req.referenceImages.length > 1) {
      const lastDigest = req.referenceImages[1];
      if (lastDigest) {
        const lastArtifact = await this.store.get(lastDigest);
        if (lastArtifact) {
          const hostedLast = await this.host.publish(
            lastArtifact,
            `last_frame_${lastDigest.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 24)}.png`
          );
          lastFrameUrl = hostedLast.url;
        }
      }
    }

    // Optional first clip URL
    let firstClipUrl: string | undefined;
    if (typeof req.settings["first_clip_url"] === "string") {
      firstClipUrl = req.settings["first_clip_url"];
    }

    const maxSeconds = this.maxShotSeconds(model);
    const requestedSeconds = Math.round(req.frames / Math.max(1, req.fps));
    const targetDuration = Math.min(maxSeconds, Math.max(5, requestedSeconds));

    let aspectRatio = "16:9";
    if (typeof req.settings["aspect_ratio"] === "string") {
      aspectRatio = req.settings["aspect_ratio"];
    } else if (req.width && req.height) {
      const ratio = req.width / req.height;
      if (ratio < 0.8) {
        aspectRatio = "9:16";
      } else if (ratio >= 0.8 && ratio <= 1.2) {
        aspectRatio = "1:1";
      } else {
        aspectRatio = "16:9";
      }
    }

    const resolution = req.width >= 1920 || req.height >= 1920 ? "1080p" : "720p";

    const payloadInput: Record<string, unknown> = {
      prompt: req.prompt,
      first_frame_url: firstFrameUrl,
      duration: String(targetDuration),
      aspect_ratio: aspectRatio,
      resolution,
    };

    if (lastFrameUrl) {
      payloadInput["last_frame_url"] = lastFrameUrl;
    }
    if (firstClipUrl) {
      payloadInput["first_clip_url"] = firstClipUrl;
    }
    if (req.negativePrompt) {
      payloadInput["negative_prompt"] = req.negativePrompt;
    }
    if (typeof req.seed === "number") {
      payloadInput["seed"] = req.seed;
    }

    for (const [k, v] of Object.entries(req.settings)) {
      if (!(k in payloadInput)) {
        payloadInput[k] = v;
      }
    }

    const maxCents = kieVideoMaxCostCents(model, this.client.centsPerCredit);

    return await this.client.createTask(model, payloadInput, idempotencyKey, maxCents);
  }

  async poll(providerJobId: string): Promise<GenerationOutcome> {
    return await this.client.poll(providerJobId);
  }

  async cancel(providerJobId: string): Promise<void> {
    return await this.client.cancel(providerJobId);
  }
}
