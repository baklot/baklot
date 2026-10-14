import type { ArtifactDigest } from "../../core/src/domain.ts";
import type {
  ArtifactStore,
  BoundElement,
  GenerationOutcome,
  GenerationRequest,
  Submission,
  TemporaryAssetHost,
  VideoGenerator,
} from "../../core/src/ports.ts";
import type { ProviderDescriptor } from "./registry.ts";
import { KieError, kieVideoMaxCostCents, type KieConfig } from "./kie.ts";
import { KieJobClient } from "./kie-job.ts";

export const KLING_MODEL = "kling-3.0/video" as const;
export const KLING_MAX_ELEMENTS = 3;
export const KLING_MIN_ELEMENT_IMAGES = 2;
export const KLING_MAX_ELEMENT_IMAGES = 4;
export const KLING_MIN_VIDEO_SEGMENT_SECONDS = 3;
export const KLING_MAX_VIDEO_SEGMENT_SECONDS = 8;
export const KLING_MAX_PROMPT_LENGTH = 2500;
export const KLING_ELEMENT_MENTION_CHAR_COST = 37;
export const KLING_MIN_SHOT_SECONDS = 3;
export const KLING_MAX_SHOT_SECONDS = 15;

export const KLING_VIDEO_DESCRIPTOR: ProviderDescriptor = {
  id: "kie-kling-elements",
  label: "KIE Kling Elements Video Generator",
  capability: "video",
  models: [KLING_MODEL],
  credential: {
    envVar: "KIE_API_KEY",
    required: true,
  },
  capabilities: {
    textToVideo: true,
    imageToVideo: true,
    startFrameConditioning: true,
    endFrameConditioning: true,
    elementBinding: true,
    stockRetrieval: false,
    lipSync: false,
    durationLimits: {
      minSeconds: KLING_MIN_SHOT_SECONDS,
      maxSeconds: KLING_MAX_SHOT_SECONDS,
    },
    resolutionLimits: {
      maxWidth: 3840,
      maxHeight: 2160,
      supportedResolutions: ["720p", "1080p", "4K"],
      supportedAspectRatios: ["16:9", "9:16", "1:1"],
    },
  },
};

interface ArtifactWithMetadata {
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export class MissingReferenceImageError extends Error {
  readonly code = "MISSING_REFERENCE_IMAGE";

  constructor(
    message = "KieKlingElementsGenerator requires referenceImages[0] or settings.first_frame_url / settings.image_urls for image-to-video generation"
  ) {
    super(message);
    this.name = "MissingReferenceImageError";
  }
}

export class KlingElementCountError extends Error {
  readonly code = "KLING_ELEMENT_COUNT_EXCEEDED";

  constructor(count: number, message?: string) {
    super(
      message ??
        `Kling 3.0 supports at most ${KLING_MAX_ELEMENTS} elements per task, received ${count}`
    );
    this.name = "KlingElementCountError";
  }
}

export class KlingElementImageCountError extends Error {
  readonly code = "KLING_ELEMENT_IMAGE_COUNT_INVALID";

  constructor(elementName: string, count: number, message?: string) {
    super(
      message ??
        `Kling 3.0 image element '${elementName}' requires ${KLING_MIN_ELEMENT_IMAGES} to ${KLING_MAX_ELEMENT_IMAGES} images, received ${count}`
    );
    this.name = "KlingElementImageCountError";
  }
}

export class KlingElementVideoSegmentError extends Error {
  readonly code = "KLING_ELEMENT_VIDEO_SEGMENT_INVALID";

  constructor(elementName: string, durationSeconds: number, message?: string) {
    super(
      message ??
        `Kling 3.0 video element '${elementName}' effective segment must be between ${KLING_MIN_VIDEO_SEGMENT_SECONDS} and ${KLING_MAX_VIDEO_SEGMENT_SECONDS} seconds, received ${durationSeconds}s`
    );
    this.name = "KlingElementVideoSegmentError";
  }
}

export class KlingElementVideoError extends Error {
  readonly code = "KLING_ELEMENT_VIDEO_INVALID";

  constructor(elementName: string, message: string) {
    super(message);
    this.name = "KlingElementVideoError";
  }
}

export class KlingElementUnreferencedError extends Error {
  readonly code = "KLING_ELEMENT_UNREFERENCED";

  constructor(elementName: string, message?: string) {
    super(
      message ??
        `Element '${elementName}' is defined in elements but never referenced as '@${elementName}' in the prompt`
    );
    this.name = "KlingElementUnreferencedError";
  }
}

export class KlingPromptLengthError extends Error {
  readonly code = "KLING_PROMPT_LENGTH_EXCEEDED";

  constructor(effectiveLength: number, maxLength: number, message?: string) {
    super(
      message ??
        `Prompt exceeds Kling 3.0 maximum length of ${maxLength} characters (effective length: ${effectiveLength}, accounting for ${KLING_ELEMENT_MENTION_CHAR_COST} chars per @element mention)`
    );
    this.name = "KlingPromptLengthError";
  }
}

export class KlingNonIsolatedImageError extends Error {
  readonly code = "KLING_NON_ISOLATED_IMAGE";

  constructor(elementName: string, digest: string, message?: string) {
    super(
      message ??
        `Kling 3.0 image element '${elementName}' references image '${digest}' which is not isolated. Non-isolated images leak background scenes into the generated video.`
    );
    this.name = "KlingNonIsolatedImageError";
  }
}

export interface KieKlingElementsConfig extends KieConfig {
  readonly host: TemporaryAssetHost;
  readonly store: ArtifactStore;
  readonly client?: KieJobClient | undefined;
  /** Digests of assets known to be in-scene photographs rather than isolated cutouts. */
  readonly nonIsolatedDigests?: ReadonlySet<string> | readonly string[] | undefined;
  /** When true, elements with images not affirmatively marked isolated: true are refused. */
  readonly enforceIsolated?: boolean | undefined;
}

export interface KlingElementPayload {
  readonly name: string;
  readonly description: string;
  readonly element_input_urls: readonly string[];
  readonly start_time?: number;
  readonly end_time?: number;
}

export function deriveKlingMode(width: number, height: number): "std" | "pro" | "4K" {
  const maxDim = Math.max(width, height);
  const minDim = Math.min(width, height);
  if (maxDim >= 3840 || minDim >= 2160) {
    return "4K";
  }
  if (maxDim >= 1920 || minDim >= 1080) {
    return "pro";
  }
  return "std";
}

export function deriveKlingAspectRatio(width: number, height: number): "16:9" | "9:16" | "1:1" {
  if (width === height) {
    return "1:1";
  }
  if (height > width) {
    return "9:16";
  }
  return "16:9";
}

export function calculateEffectivePromptLength(
  prompt: string,
  elementNames: readonly string[] = []
): number {
  if (elementNames.length === 0) {
    return prompt.length;
  }
  let adjusted = prompt;
  for (const rawName of elementNames) {
    const cleanName = rawName.startsWith("@") ? rawName.slice(1) : rawName;
    if (!cleanName) {
      continue;
    }
    const escaped = cleanName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`@${escaped}(?![a-zA-Z0-9_])`, "g");
    adjusted = adjusted.replace(regex, "X".repeat(KLING_ELEMENT_MENTION_CHAR_COST));
  }
  return adjusted.length;
}

/**
 * Appended to the negative prompt whenever elements are bound.
 *
 * Kling treats an element image as a candidate frame, not purely as an
 * appearance reference, and will cut to it mid-clip. Measured: binding three
 * in-scene product photographs produced a five second clip that cut between a
 * river shore, a lawn with hands, and a hand holding a phone. Replacing them
 * with clean studio cutouts did not fix it, it only changed what leaked: the
 * clip then cut to the product on a white studio field at frame 120.
 *
 * Suppressing the element's own framing in the negative prompt took the
 * continuity spike from 236x the shot's median down to 2.09x, on otherwise
 * identical inputs. Applied unconditionally rather than left to callers,
 * because the failure is silent: the payload validates, HTTP 200 comes back,
 * a video arrives, and only a human or the continuity gate notices.
 */
export const ELEMENT_LEAK_NEGATIVES =
  "cut, jump cut, scene change, shot change, studio background, white background, " +
  "blank background, product on white, isolated product shot, catalogue photo";

/**
 * Multi-angle reference-conditioned video generator targeting Kling 3.0 via KIE.ai.
 *
 * Implements Kling elements API conditioning: maps BoundElements to `kling_elements`,
 * enforces strict KIE parameter validation as typed errors rather than silent truncation,
 * derives resolution mode from dimensions, and mandates @element prompt references.
 */
export class KieKlingElementsGenerator implements VideoGenerator {
  readonly id = "kie-kling-elements";
  readonly models = [KLING_MODEL] as const;

  private readonly host: TemporaryAssetHost;
  private readonly store: ArtifactStore;
  private readonly client: KieJobClient;
  private readonly config: KieKlingElementsConfig;

  constructor(config: KieKlingElementsConfig) {
    if (!config.host) {
      throw new Error("KieKlingElementsGenerator requires a TemporaryAssetHost");
    }
    if (!config.store) {
      throw new Error("KieKlingElementsGenerator requires an ArtifactStore");
    }
    this.host = config.host;
    this.store = config.store;
    this.client = config.client ?? new KieJobClient(config);
    this.config = config;
  }

  maxShotSeconds(model: string): number {
    switch (model) {
      case KLING_MODEL:
        return KLING_MAX_SHOT_SECONDS;
      default:
        return KLING_MAX_SHOT_SECONDS;
    }
  }

  async submit(model: string, req: GenerationRequest, idempotencyKey: string): Promise<Submission> {
    const key = this.client.apiKey;
    if (!key) {
      throw new KieError(401, "UNAUTHORIZED", "KIE_API_KEY is not configured", "");
    }

    if (model !== KLING_MODEL) {
      throw new Error(`KieKlingElementsGenerator does not support model '${model}', only '${KLING_MODEL}'`);
    }

    // 1. Process elements if provided
    const elements = req.elements;
    const klingElements: KlingElementPayload[] = [];

    // Track known non-isolated digests
    const nonIsolatedSet = new Set<string>();
    if (this.config.nonIsolatedDigests) {
      for (const d of this.config.nonIsolatedDigests) {
        nonIsolatedSet.add(d);
      }
    }
    if (Array.isArray(req.settings["non_isolated_digests"])) {
      for (const d of req.settings["non_isolated_digests"]) {
        nonIsolatedSet.add(String(d));
      }
    }

    if (elements && elements.length > 0) {
      if (elements.length > KLING_MAX_ELEMENTS) {
        throw new KlingElementCountError(elements.length);
      }

      // Verify each element is referenced as @name in the prompt
      for (const el of elements) {
        const cleanName = el.name.startsWith("@") ? el.name.slice(1) : el.name;
        if (!cleanName) {
          throw new KlingElementUnreferencedError(el.name, "Element name cannot be empty");
        }
        const escaped = cleanName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const mentionRegex = new RegExp(`@${escaped}(?![a-zA-Z0-9_])`);
        if (!mentionRegex.test(req.prompt)) {
          throw new KlingElementUnreferencedError(cleanName);
        }
      }

      // Account for 37-character cost of each @element mention when validating prompt length
      const cleanNames = elements.map((e) => (e.name.startsWith("@") ? e.name.slice(1) : e.name));
      const effectiveLength = calculateEffectivePromptLength(req.prompt, cleanNames);
      if (effectiveLength > KLING_MAX_PROMPT_LENGTH) {
        throw new KlingPromptLengthError(effectiveLength, KLING_MAX_PROMPT_LENGTH);
      }

      // Map each BoundElement
      for (const el of elements) {
        const cleanName = el.name.startsWith("@") ? el.name.slice(1) : el.name;

        // Prefer video element over image elements when BoundElement carries both
        if (el.video) {
          const videoDigest = el.video;
          const videoArtifact = await this.store.get(videoDigest);
          if (!videoArtifact) {
            throw new Error(`Element video artifact not found in store: ${videoDigest}`);
          }

          const videoMeta = (videoArtifact as unknown as ArtifactWithMetadata).metadata;

          let durationSeconds: number | undefined;
          let startTimeMs: number | undefined;
          let endTimeMs: number | undefined;

          if (typeof req.settings[`element_${cleanName}_start_time`] === "number") {
            startTimeMs = req.settings[`element_${cleanName}_start_time`] as number;
          } else if (typeof req.settings["element_start_time"] === "number") {
            startTimeMs = req.settings["element_start_time"] as number;
          } else if (typeof videoMeta?.start_time === "number") {
            startTimeMs = videoMeta.start_time as number;
          }

          if (typeof req.settings[`element_${cleanName}_end_time`] === "number") {
            endTimeMs = req.settings[`element_${cleanName}_end_time`] as number;
          } else if (typeof req.settings["element_end_time"] === "number") {
            endTimeMs = req.settings["element_end_time"] as number;
          } else if (typeof videoMeta?.end_time === "number") {
            endTimeMs = videoMeta.end_time as number;
          }

          if (startTimeMs !== undefined && endTimeMs !== undefined) {
            durationSeconds = (endTimeMs - startTimeMs) / 1000;
          } else if (typeof videoMeta?.durationSeconds === "number") {
            durationSeconds = videoMeta.durationSeconds as number;
          } else if (typeof videoMeta?.effectiveSegmentSeconds === "number") {
            durationSeconds = videoMeta.effectiveSegmentSeconds as number;
          } else if (typeof videoMeta?.duration === "number") {
            durationSeconds = videoMeta.duration as number;
          } else if (typeof req.settings[`element_${cleanName}_duration`] === "number") {
            durationSeconds = req.settings[`element_${cleanName}_duration`] as number;
          } else if (typeof req.settings["element_duration"] === "number") {
            durationSeconds = req.settings["element_duration"] as number;
          }

          if (durationSeconds !== undefined) {
            if (
              durationSeconds < KLING_MIN_VIDEO_SEGMENT_SECONDS ||
              durationSeconds > KLING_MAX_VIDEO_SEGMENT_SECONDS
            ) {
              throw new KlingElementVideoSegmentError(cleanName, durationSeconds);
            }
          }

          const hostedVideo = await this.host.publish(
            videoArtifact,
            `element_${cleanName}_${videoDigest.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 24)}.mp4`
          );

          const videoPayload: KlingElementPayload = {
            name: cleanName,
            description: el.description,
            element_input_urls: [hostedVideo.url],
            ...(startTimeMs !== undefined ? { start_time: startTimeMs } : {}),
            ...(endTimeMs !== undefined
              ? { end_time: endTimeMs }
              : durationSeconds !== undefined && startTimeMs !== undefined
                ? { end_time: startTimeMs + Math.round(durationSeconds * 1000) }
                : {}),
          };

          klingElements.push(videoPayload);
        } else {
          // Image element: 2 to 4 images
          const imgCount = el.images ? el.images.length : 0;
          if (imgCount < KLING_MIN_ELEMENT_IMAGES || imgCount > KLING_MAX_ELEMENT_IMAGES) {
            throw new KlingElementImageCountError(cleanName, imgCount);
          }

          const urls: string[] = [];
          for (let i = 0; i < el.images.length; i++) {
            const digest = el.images[i] as ArtifactDigest;
            const imgArtifact = await this.store.get(digest);
            if (!imgArtifact) {
              throw new Error(`Element image artifact not found in store: ${digest}`);
            }

            const imgMeta = (imgArtifact as unknown as ArtifactWithMetadata).metadata;
            if (nonIsolatedSet.has(digest) || imgMeta?.isolated === false) {
              throw new KlingNonIsolatedImageError(cleanName, digest);
            }
            if (
              (this.config.enforceIsolated || req.settings["require_isolated_elements"] === true) &&
              imgMeta?.isolated !== true
            ) {
              throw new KlingNonIsolatedImageError(cleanName, digest);
            }

            const hosted = await this.host.publish(
              imgArtifact,
              `element_${cleanName}_${i}_${digest.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 24)}.png`
            );
            urls.push(hosted.url);
          }

          klingElements.push({
            name: cleanName,
            description: el.description,
            element_input_urls: urls,
          });
        }
      }
    } else {
      // Validate prompt length even without elements
      if (req.prompt.length > KLING_MAX_PROMPT_LENGTH) {
        throw new KlingPromptLengthError(req.prompt.length, KLING_MAX_PROMPT_LENGTH);
      }
    }

    // 2. Reference image frame URLs
    let firstFrameUrl: string | undefined;
    if (req.referenceImages && req.referenceImages.length > 0 && req.referenceImages[0]) {
      const firstDigest = req.referenceImages[0];
      const firstArtifact = await this.store.get(firstDigest);
      if (!firstArtifact) {
        throw new Error(`Reference image artifact not found in store: ${firstDigest}`);
      }
      const hostedFirst = await this.host.publish(
        firstArtifact,
        `first_frame_${firstDigest.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 24)}.png`
      );
      firstFrameUrl = hostedFirst.url;
    } else if (typeof req.settings["first_frame_url"] === "string") {
      firstFrameUrl = req.settings["first_frame_url"];
    } else if (Array.isArray(req.settings["image_urls"]) && req.settings["image_urls"].length > 0) {
      firstFrameUrl = String(req.settings["image_urls"][0]);
    }

    if (!firstFrameUrl) {
      throw new MissingReferenceImageError();
    }

    let lastFrameUrl: string | undefined;
    if (typeof req.settings["last_frame_url"] === "string") {
      lastFrameUrl = req.settings["last_frame_url"];
    } else if (req.referenceImages && req.referenceImages.length > 1 && req.referenceImages[1]) {
      const lastDigest = req.referenceImages[1];
      const lastArtifact = await this.store.get(lastDigest);
      if (lastArtifact) {
        const hostedLast = await this.host.publish(
          lastArtifact,
          `last_frame_${lastDigest.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 24)}.png`
        );
        lastFrameUrl = hostedLast.url;
      }
    } else if (Array.isArray(req.settings["image_urls"]) && req.settings["image_urls"].length > 1) {
      lastFrameUrl = String(req.settings["image_urls"][1]);
    }

    const imageUrls = [firstFrameUrl];
    if (lastFrameUrl) {
      imageUrls.push(lastFrameUrl);
    }

    // 3. Derive mode (std | pro | 4K) from requested width and height
    const mode =
      typeof req.settings["mode"] === "string" && ["std", "pro", "4K"].includes(req.settings["mode"])
        ? (req.settings["mode"] as "std" | "pro" | "4K")
        : deriveKlingMode(req.width, req.height);

    // 4. Derive duration as string (3 to 15)
    let duration: string;
    if (typeof req.settings["duration"] === "string") {
      duration = req.settings["duration"];
    } else if (typeof req.settings["duration"] === "number") {
      duration = String(req.settings["duration"]);
    } else {
      const requestedSeconds = Math.round(req.frames / Math.max(1, req.fps));
      const clampedSeconds = Math.min(KLING_MAX_SHOT_SECONDS, Math.max(KLING_MIN_SHOT_SECONDS, requestedSeconds));
      duration = String(clampedSeconds);
    }

    // 5. Sound
    const sound = typeof req.settings["sound"] === "boolean" ? req.settings["sound"] : false;

    // 6. Build payload
    const payloadInput: Record<string, unknown> = {
      prompt: req.prompt,
      image_urls: imageUrls,
      duration,
      mode,
      sound,
      multi_shots: false,
    };

    if (typeof req.settings["aspect_ratio"] === "string") {
      payloadInput["aspect_ratio"] = req.settings["aspect_ratio"];
    } else {
      payloadInput["aspect_ratio"] = deriveKlingAspectRatio(req.width, req.height);
    }

    if (klingElements.length > 0) {
      payloadInput["kling_elements"] = klingElements;
    }

    const declared =
      req.negativePrompt ??
      (typeof req.settings["negative_prompt"] === "string"
        ? req.settings["negative_prompt"]
        : null);
    const negative =
      klingElements.length > 0
        ? [declared, ELEMENT_LEAK_NEGATIVES].filter(Boolean).join(", ")
        : declared;
    if (negative) {
      payloadInput["negative_prompt"] = negative;
    }

    if (typeof req.seed === "number") {
      payloadInput["seed"] = req.seed;
    } else if (typeof req.settings["seed"] === "number") {
      payloadInput["seed"] = req.settings["seed"];
    }

    for (const [k, v] of Object.entries(req.settings)) {
      if (
        !(k in payloadInput) &&
        k !== "first_frame_url" &&
        k !== "last_frame_url" &&
        k !== "image_urls" &&
        !k.startsWith("element_")
      ) {
        payloadInput[k] = v;
      }
    }

    const maxCents =
      typeof req.settings["max_cents"] === "number"
        ? (req.settings["max_cents"] as number)
        : kieVideoMaxCostCents(model, this.client.centsPerCredit);

    return await this.client.createTask(model, payloadInput, idempotencyKey, maxCents);
  }

  async poll(providerJobId: string): Promise<GenerationOutcome> {
    return await this.client.poll(providerJobId);
  }

  async cancel(providerJobId: string): Promise<void> {
    return await this.client.cancel(providerJobId);
  }
}
