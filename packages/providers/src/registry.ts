import type { Verdict } from "../../core/src/domain.ts";
import type {
  MusicGenerator,
  SemanticGate,
  SemanticGateRequest,
  SpeechGenerator,
  VideoGenerator,
} from "../../core/src/ports.ts";
import type { ImageGenerator } from "./image.ts";
import {
  FixtureMusicGenerator,
  FixtureSemanticGate,
  FixtureSpeechGenerator,
  FixtureVideoGenerator,
  FIXTURE_MUSIC_DESCRIPTOR,
  FIXTURE_REVIEW_DESCRIPTOR,
  FIXTURE_SPEECH_DESCRIPTOR,
  FIXTURE_VIDEO_DESCRIPTOR,
  FIXTURE_IMAGE_DESCRIPTOR,
  FixtureImageGenerator,
} from "./fixture.ts";
import { AtlasImageGenerator, ATLAS_IMAGE_DESCRIPTOR } from "./atlas-image.ts";
import { FalFluxImageGenerator, FAL_FLUX_DESCRIPTOR } from "./fal.ts";
import { OpenAIImageGenerator, OPENAI_IMAGE_DESCRIPTOR } from "./openai-image.ts";
import { ReplicateFluxImageGenerator, REPLICATE_FLUX_DESCRIPTOR } from "./replicate.ts";
import { OpenAISemanticGate, OPENAI_REVIEW_DESCRIPTOR } from "./openai-vision.ts";
import {
  ElevenLabsSpeechGenerator,
  ELEVENLABS_SPEECH_DESCRIPTOR,
} from "./elevenlabs.ts";
import {
  ElevenLabsMusicGenerator,
  ELEVENLABS_MUSIC_DESCRIPTOR,
} from "./elevenlabs-music.ts";
import {
  OpenAISpeechGenerator,
  OPENAI_SPEECH_DESCRIPTOR,
} from "./openai.ts";
import {
  ReplicateSpeechGenerator,
  ReplicateMusicGenerator,
  REPLICATE_SPEECH_DESCRIPTOR,
  REPLICATE_MUSIC_DESCRIPTOR,
} from "./replicate.ts";
import { createOxenVideoDescriptor, type OxenPricedModelFacts } from "./oxen-video.ts";
import {
  KieMusicGenerator,
  KieVideoGenerator,
  KIE_MUSIC_DESCRIPTOR,
  KIE_VIDEO_DESCRIPTOR,
} from "./kie.ts";
import {
  KieKlingElementsGenerator,
  KLING_MODEL,
  KLING_VIDEO_DESCRIPTOR,
} from "./kie-kling-elements.ts";
import { KieTemporaryAssetHost } from "./kie-upload.ts";
import { FileSystemArtifactStore } from "../../core/src/store.ts";
import {
  PexelsVideoGenerator,
  PEXELS_VIDEO_DESCRIPTOR,
} from "./pexels.ts";
import {
  GeminiSemanticGate,
  GeminiVideoGenerator,
  GEMINI_REVIEW_DESCRIPTOR,
  GEMINI_VIDEO_DESCRIPTOR,
} from "./gemini.ts";
import { TwelveLabsClient, TWELVELABS_REVIEW_DESCRIPTOR } from "./twelvelabs.ts";
import { loadStudioPack } from "../../pipeline/src/hosted/studio/pack/load.ts";
import type { StudioSemanticGatePolicy } from "../../pipeline/src/hosted/studio/pack/api.ts";
import {
  FalVideoGenerator,
  FAL_VIDEO_DESCRIPTOR,
} from "./fal-video.ts";
import { ATLAS_VIDEO_DESCRIPTOR } from "./atlas-video.ts";
import {
  ReplicateVideoGenerator,
  REPLICATE_VIDEO_DESCRIPTOR,
} from "./replicate-video.ts";
import {
  LumaVideoGenerator,
  LUMA_VIDEO_DESCRIPTOR,
} from "./luma-video.ts";
import {
  MinimaxVideoGenerator,
  MINIMAX_VIDEO_DESCRIPTOR,
} from "./minimax-video.ts";
import {
  RunwayVideoGenerator,
  RUNWAY_VIDEO_DESCRIPTOR,
} from "./runway-video.ts";

export type ProviderCapability = "video" | "speech" | "music" | "review" | "image";

export class ModelUnavailableError extends Error {
  readonly code = "MODEL_UNAVAILABLE";
  readonly capability: ProviderCapability;
  readonly model: string;

  constructor(capability: ProviderCapability, model: string) {
    super(
      `Model unavailable for capability '${capability}': '${model}'. Implicit vendor fallback is prohibited.`
    );
    this.name = "ModelUnavailableError";
    this.capability = capability;
    this.model = model;
  }
}

export interface ProviderCredentialDescriptor {
  readonly envVar: string;
  readonly required?: boolean;
}

export interface ProviderCapabilitySet {
  readonly startFrameConditioning?: boolean;
  readonly endFrameConditioning?: boolean;
  readonly imageToVideo?: boolean;
  readonly textToVideo?: boolean;
  readonly lipSync?: boolean;
  readonly elementBinding?: boolean;
  readonly stockRetrieval?: boolean;
  readonly textToImage?: boolean;
  readonly imageToImage?: boolean;
  readonly durationLimits?: {
    readonly minSeconds?: number;
    readonly maxSeconds?: number;
  };
  readonly resolutionLimits?: {
    readonly maxWidth?: number;
    readonly maxHeight?: number;
    readonly supportedResolutions?: readonly string[];
    readonly supportedAspectRatios?: readonly string[];
  };
}

export interface ProviderDescriptor {
  readonly id: string;
  readonly label: string;
  readonly capability: ProviderCapability;
  readonly models: readonly string[];
  readonly credential: ProviderCredentialDescriptor | string;
  readonly capabilities?: ProviderCapabilitySet | undefined;
  readonly modelCapabilities?: Readonly<Record<string, ProviderCapabilitySet>> | undefined;
}

export interface RegisteredProvider<T = unknown> {
  readonly descriptor: ProviderDescriptor;
  readonly instance: T;
}

export interface RegistryDefaults {
  readonly providers?: readonly RegisteredProvider[] | undefined;
  readonly kieUploadPath?: string | undefined;
  readonly oxenFacts?: readonly OxenPricedModelFacts[] | undefined;
}

/**
 * Validates a shot contract against a provider's declared capabilities.
 *
 * Refuses shots requiring capabilities the selected provider does not declare,
 * mirroring the shape and phrasing of undeclared department refusals.
 */
export function checkShotCapabilities(
  shot: Record<string, unknown>,
  provider: ProviderDescriptor,
  fps = 24
): Array<{ field: string; reason: string }> {
  const issues: Array<{ field: string; reason: string }> = [];
  const shotId = String(shot["id"] ?? "unknown");
  const contract = (shot["contract"] && typeof shot["contract"] === "object"
    ? shot["contract"]
    : shot) as Record<string, unknown>;

  const requiredCaps: string[] = [];

  const explicitCaps =
    contract["requiredCapabilities"] ??
    contract["required_capabilities"] ??
    shot["requiredCapabilities"] ??
    shot["required_capabilities"];
  if (Array.isArray(explicitCaps)) {
    for (const cap of explicitCaps) {
      if (typeof cap === "string" && !requiredCaps.includes(cap)) {
        requiredCaps.push(cap);
      }
    }
  }

  const settings = (contract["settings"] && typeof contract["settings"] === "object"
    ? contract["settings"]
    : {}) as Record<string, unknown>;

  const hasEndFrame =
    contract["endFrame"] ??
    contract["end_frame"] ??
    contract["endFrameDigest"] ??
    contract["end_frame_digest"] ??
    contract["endFrameUrl"] ??
    contract["end_frame_url"] ??
    shot["endFrame"] ??
    shot["end_frame"] ??
    settings["end_frame"] ??
    settings["end_frame_url"] ??
    settings["last_frame_url"];
  if (hasEndFrame && !requiredCaps.includes("end-frame-conditioning")) {
    requiredCaps.push("end-frame-conditioning");
  }

  const hasStartFrame =
    contract["startFrame"] ??
    contract["start_frame"] ??
    contract["startFrameDigest"] ??
    contract["start_frame_digest"] ??
    contract["startFrameUrl"] ??
    contract["start_frame_url"] ??
    shot["startFrame"] ??
    shot["start_frame"] ??
    settings["first_frame_url"] ??
    settings["first_frame_base64"];
  if (hasStartFrame && !requiredCaps.includes("start-frame-conditioning")) {
    requiredCaps.push("start-frame-conditioning");
  }

  const isImageToVideo = Boolean(
    contract["imageToVideo"] ||
      contract["image_to_video"] ||
      contract["kind"] === "image_to_video" ||
      shot["kind"] === "image_to_video" ||
      (Array.isArray(contract["referenceImages"]) &&
        contract["referenceImages"].length > 0 &&
        contract["kind"] !== "text_to_video")
  );
  if (isImageToVideo && !requiredCaps.includes("image-to-video")) {
    requiredCaps.push("image-to-video");
  }

  const isTextToVideo = Boolean(
    contract["textToVideo"] ||
      contract["text_to_video"] ||
      contract["kind"] === "text_to_video" ||
      shot["kind"] === "text_to_video"
  );
  if (isTextToVideo && !requiredCaps.includes("text-to-video")) {
    requiredCaps.push("text-to-video");
  }

  const hasElements = Boolean(
    (Array.isArray(contract["elements"]) && contract["elements"].length > 0) ||
      (Array.isArray(shot["elements"]) && shot["elements"].length > 0) ||
      settings["elements"]
  );
  if (hasElements && !requiredCaps.includes("element-binding")) {
    requiredCaps.push("element-binding");
  }

  const hasLipSync = Boolean(
    contract["lipSync"] ??
      contract["lip_sync"] ??
      shot["lipSync"] ??
      shot["lip_sync"]
  );
  if (hasLipSync && !requiredCaps.includes("lip-sync")) {
    requiredCaps.push("lip-sync");
  }

  const hasStock = Boolean(
    contract["stock"] ||
      contract["kind"] === "stock" ||
      shot["kind"] === "stock"
  );
  if (hasStock && !requiredCaps.includes("stock-retrieval")) {
    requiredCaps.push("stock-retrieval");
  }

  const shotModel = String(contract["model"] ?? shot["model"] ?? "");
  const caps = (shotModel && provider.modelCapabilities?.[shotModel]) || provider.capabilities;
  for (const cap of requiredCaps) {
    const norm = cap.toLowerCase().replace(/[-_\s]/g, "");
    let declared = false;
    if (caps) {
      if (norm === "endframeconditioning" || norm === "endframe") {
        declared = Boolean(caps.endFrameConditioning);
      } else if (norm === "startframeconditioning" || norm === "startframe") {
        declared = Boolean(caps.startFrameConditioning);
      } else if (norm === "imagetovideo" || norm === "i2v") {
        declared = Boolean(caps.imageToVideo);
      } else if (norm === "texttovideo" || norm === "t2v") {
        declared = Boolean(caps.textToVideo);
      } else if (norm === "lipsync") {
        declared = Boolean(caps.lipSync);
      } else if (norm === "elementbinding" || norm === "elements") {
        declared = Boolean(caps.elementBinding);
      } else if (norm === "stockretrieval" || norm === "stock") {
        declared = Boolean(caps.stockRetrieval);
      }
    }

    if (!declared) {
      issues.push({
        field: `shots[${shotId}].requiredCapabilities`,
        reason: `Shot "${shotId}" requires capability "${cap}" which selected provider "${provider.id}" does not declare`,
      });
    }
  }

  if (caps?.durationLimits) {
    const rawFrames =
      contract["targetFrames"] ??
      contract["target_frames"] ??
      contract["frames"] ??
      contract["durationFrames"];
    if (typeof rawFrames === "number" && rawFrames > 0) {
      const durationSeconds = rawFrames / Math.max(1, fps);
      const { minSeconds, maxSeconds } = caps.durationLimits;
      if (maxSeconds !== undefined && durationSeconds > maxSeconds) {
        issues.push({
          field: `shots[${shotId}].targetFrames`,
          reason: `Shot "${shotId}" duration of ${durationSeconds}s exceeds maximum duration ${maxSeconds}s which selected provider "${provider.id}" declares`,
        });
      }
      if (minSeconds !== undefined && durationSeconds < minSeconds) {
        issues.push({
          field: `shots[${shotId}].targetFrames`,
          reason: `Shot "${shotId}" duration of ${durationSeconds}s is below minimum duration ${minSeconds}s which selected provider "${provider.id}" declares`,
        });
      }
    }
  }

  if (caps?.resolutionLimits) {
    const width = Number(contract["width"] ?? shot["width"] ?? 0);
    const height = Number(contract["height"] ?? shot["height"] ?? 0);
    const { maxWidth, maxHeight } = caps.resolutionLimits;
    if (width > 0 && maxWidth !== undefined && width > maxWidth) {
      issues.push({
        field: `shots[${shotId}].resolution`,
        reason: `Shot "${shotId}" width ${width}px exceeds maximum width ${maxWidth}px which selected provider "${provider.id}" declares`,
      });
    }
    if (height > 0 && maxHeight !== undefined && height > maxHeight) {
      issues.push({
        field: `shots[${shotId}].resolution`,
        reason: `Shot "${shotId}" height ${height}px exceeds maximum height ${maxHeight}px which selected provider "${provider.id}" declares`,
      });
    }
  }

  return issues;
}

export class ProviderRegistry {
  private readonly descriptors = new Map<string, ProviderDescriptor>();
  private readonly modelToProvider = new Map<string, string>();
  private readonly videoRoutes = new Map<string, VideoGenerator>();
  private readonly speechRoutes = new Map<string, SpeechGenerator>();
  private readonly musicRoutes = new Map<string, MusicGenerator>();
  private readonly reviewRoutes = new Map<string, SemanticGate>();
  private readonly imageRoutes = new Map<string, ImageGenerator>();
  /** Register capabilities without exposing an incompatible local execution route. */
  registerDescriptor(descriptor: ProviderDescriptor): this {
    this.descriptors.set(descriptor.id, descriptor);
    for (const model of descriptor.models) this.modelToProvider.set(model, descriptor.id);
    return this;
  }
  registerProvider<T>(descriptor: ProviderDescriptor, instance: T): this {
    this.descriptors.set(descriptor.id, descriptor);

    for (const model of descriptor.models) {
      this.modelToProvider.set(model, descriptor.id);

      switch (descriptor.capability) {
        case "video":
          this.videoRoutes.set(model, instance as unknown as VideoGenerator);
          break;
        case "speech":
          this.speechRoutes.set(model, instance as unknown as SpeechGenerator);
          break;
        case "music":
          this.musicRoutes.set(model, instance as unknown as MusicGenerator);
          break;
        case "review":
          this.reviewRoutes.set(model, instance as unknown as SemanticGate);
          break;
        case "image":
          this.imageRoutes.set(model, instance as unknown as ImageGenerator);
          break;
      }
    }

    return this;
  }

  registerVideo(model: string, generator: VideoGenerator, descriptor?: ProviderDescriptor): this {
    this.videoRoutes.set(model, generator);
    if (descriptor) {
      this.descriptors.set(descriptor.id, descriptor);
      this.modelToProvider.set(model, descriptor.id);
    }
    return this;
  }

  registerSpeech(model: string, generator: SpeechGenerator, descriptor?: ProviderDescriptor): this {
    this.speechRoutes.set(model, generator);
    if (descriptor) {
      this.descriptors.set(descriptor.id, descriptor);
      this.modelToProvider.set(model, descriptor.id);
    }
    return this;
  }

  registerMusic(model: string, generator: MusicGenerator, descriptor?: ProviderDescriptor): this {
    this.musicRoutes.set(model, generator);
    if (descriptor) {
      this.descriptors.set(descriptor.id, descriptor);
      this.modelToProvider.set(model, descriptor.id);
    }
    return this;
  }

  registerReview(model: string, gate: SemanticGate, descriptor?: ProviderDescriptor): this {
    this.reviewRoutes.set(model, gate);
    if (descriptor) {
      this.descriptors.set(descriptor.id, descriptor);
      this.modelToProvider.set(model, descriptor.id);
    }
    return this;
  }
  registerImage(model: string, generator: ImageGenerator, descriptor?: ProviderDescriptor): this {
    this.imageRoutes.set(model, generator);
    if (descriptor) {
      this.descriptors.set(descriptor.id, descriptor);
      this.modelToProvider.set(model, descriptor.id);
    }
    return this;
  }

  getImageGenerator(model: string): ImageGenerator {
    const generator = this.imageRoutes.get(model);
    if (!generator) {
      throw new ModelUnavailableError("image", model);
    }
    return generator;
  }

  hasImageModel(model: string): boolean {
    return this.imageRoutes.has(model);
  }

  listImageModels(): readonly string[] {
    return Array.from(this.imageRoutes.keys());
  }


  getVideoGenerator(model: string): VideoGenerator {
    const generator = this.videoRoutes.get(model);
    if (!generator) {
      throw new ModelUnavailableError("video", model);
    }
    return generator;
  }

  getSpeechGenerator(model: string): SpeechGenerator {
    const generator = this.speechRoutes.get(model);
    if (!generator) {
      throw new ModelUnavailableError("speech", model);
    }
    return generator;
  }

  getMusicGenerator(model: string): MusicGenerator {
    const generator = this.musicRoutes.get(model);
    if (!generator) {
      throw new ModelUnavailableError("music", model);
    }
    return generator;
  }

  getReviewGate(model?: string): SemanticGate {
    if (model) {
      const gate = this.reviewRoutes.get(model);
      if (!gate) {
        throw new ModelUnavailableError("review", model);
      }
      return gate;
    }
    const preferred =
      this.reviewRoutes.get("twelvelabs-pegasus") ??
      this.reviewRoutes.get("pegasus-1.5") ??
      this.reviewRoutes.values().next().value;
    if (!preferred) {
      throw new ModelUnavailableError("review", "default");
    }
    return preferred;
  }

  getSemanticGate(model?: string): SemanticGate {
    return this.getReviewGate(model);
  }

  getProvider(id: string): ProviderDescriptor | undefined {
    return this.descriptors.get(id);
  }

  getProviderForModel(model: string): ProviderDescriptor | undefined {
    const id = this.modelToProvider.get(model);
    return id ? this.descriptors.get(id) : undefined;
  }

  listProviders(capability?: ProviderCapability): readonly ProviderDescriptor[] {
    const all = Array.from(this.descriptors.values());
    if (!capability) return all;
    return all.filter((d) => d.capability === capability);
  }

  hasVideoModel(model: string): boolean {
    return this.videoRoutes.has(model);
  }

  hasSpeechModel(model: string): boolean {
    return this.speechRoutes.has(model);
  }

  hasMusicModel(model: string): boolean {
    return this.musicRoutes.has(model);
  }

  hasReviewModel(model: string): boolean {
    return this.reviewRoutes.has(model);
  }

  listVideoModels(): readonly string[] {
    return Array.from(this.videoRoutes.keys());
  }

  listSpeechModels(): readonly string[] {
    return Array.from(this.speechRoutes.keys());
  }

  listMusicModels(): readonly string[] {
    return Array.from(this.musicRoutes.keys());
  }

  listReviewModels(): readonly string[] {
    return Array.from(this.reviewRoutes.keys());
  }
}

class LazyTwelveLabsSemanticGate implements SemanticGate {
  readonly id = "twelvelabs-pegasus";
  readonly version = "1.5";
  readonly minSeconds = 4.0;
  readonly maxSeconds = 3600;
  readonly maxBytes = 2_000_000_000;
  private delegate: SemanticGate | null = null;
  constructor(private readonly policy: StudioSemanticGatePolicy) {}

  async review(req: SemanticGateRequest): Promise<Verdict> {
    if (!this.delegate) {
      this.delegate = this.policy.createGate(new TwelveLabsClient());
    }
    return this.delegate.review(req);
  }
}

class LazyKlingElementsVideoGenerator implements VideoGenerator {
  readonly id = "kie-kling-elements";
  readonly models = KLING_VIDEO_DESCRIPTOR.models;
  private delegate: VideoGenerator | null = null;
  constructor(private readonly uploadPath: string) {}

  maxShotSeconds(_model: string): number {
    return 15;
  }

  async submit(model: string, req: Parameters<VideoGenerator["submit"]>[1], idempotencyKey: string) {
    if (!this.delegate) {
      const host = new KieTemporaryAssetHost({ uploadPath: this.uploadPath });
      const store = new FileSystemArtifactStore(process.cwd());
      this.delegate = new KieKlingElementsGenerator({ host, store });
    }
    return this.delegate.submit(model, req, idempotencyKey);
  }

  async poll(providerJobId: string) {
    if (!this.delegate) {
      const host = new KieTemporaryAssetHost({ uploadPath: this.uploadPath });
      const store = new FileSystemArtifactStore(process.cwd());
      this.delegate = new KieKlingElementsGenerator({ host, store });
    }
    return this.delegate.poll(providerJobId);
  }
  async cancel(providerJobId: string) {
    if (this.delegate) {
      await this.delegate.cancel(providerJobId);
    }
  }
}

/**
 * Creates a registry populated with the explicit standard model routing table.
 * No model receives an automatic fallback: querying an unmapped model throws ModelUnavailableError.
 */
export function createDefaultRegistry(defaults: RegistryDefaults = {}): ProviderRegistry {
  const registry = new ProviderRegistry();

  // 1. Fixture providers (video, speech, music, review)
  registry.registerProvider(FIXTURE_VIDEO_DESCRIPTOR, new FixtureVideoGenerator());
  registry.registerProvider(FIXTURE_SPEECH_DESCRIPTOR, new FixtureSpeechGenerator());
  registry.registerProvider(FIXTURE_MUSIC_DESCRIPTOR, new FixtureMusicGenerator());
  registry.registerProvider(FIXTURE_REVIEW_DESCRIPTOR, new FixtureSemanticGate());
  registry.registerProvider(FIXTURE_IMAGE_DESCRIPTOR, new FixtureImageGenerator());
  // 2. Video generators
  // Hosted Atlas uses an account-scoped executor and reports unknown cost;
  // the legacy VideoGenerator route cannot represent that result safely.
  registry.registerDescriptor(ATLAS_VIDEO_DESCRIPTOR);
  // Oxen uses the same account-scoped executor shape; its descriptor lists only models with a documented first frame.
  registry.registerDescriptor(createOxenVideoDescriptor(defaults.oxenFacts ?? []));
  // The generic adapter supports this model with an explicit asset resolver, but
  // the standalone registry supplies none. Only the Elements route can serve it.
  registry.registerProvider({
    ...KIE_VIDEO_DESCRIPTOR,
    models: KIE_VIDEO_DESCRIPTOR.models.filter((model) => model !== KLING_MODEL),
    modelCapabilities: Object.fromEntries(
      Object.entries(KIE_VIDEO_DESCRIPTOR.modelCapabilities ?? {}).filter(([model]) => model !== KLING_MODEL)
    ),
  }, new KieVideoGenerator());
  const kieUploadPath = defaults.kieUploadPath?.trim();
  if (kieUploadPath) {
    registry.registerProvider(KLING_VIDEO_DESCRIPTOR, new LazyKlingElementsVideoGenerator(kieUploadPath));
  }
  registry.registerProvider(PEXELS_VIDEO_DESCRIPTOR, new PexelsVideoGenerator());
  registry.registerProvider(GEMINI_VIDEO_DESCRIPTOR, new GeminiVideoGenerator());
  registry.registerProvider(FAL_VIDEO_DESCRIPTOR, new FalVideoGenerator());
  registry.registerProvider(REPLICATE_VIDEO_DESCRIPTOR, new ReplicateVideoGenerator());
  registry.registerProvider(LUMA_VIDEO_DESCRIPTOR, new LumaVideoGenerator());
  registry.registerProvider(MINIMAX_VIDEO_DESCRIPTOR, new MinimaxVideoGenerator());
  registry.registerProvider(RUNWAY_VIDEO_DESCRIPTOR, new RunwayVideoGenerator());

  // 3. Speech generators
  registry.registerProvider(ELEVENLABS_SPEECH_DESCRIPTOR, new ElevenLabsSpeechGenerator());
  registry.registerProvider(OPENAI_SPEECH_DESCRIPTOR, new OpenAISpeechGenerator());
  registry.registerProvider(REPLICATE_SPEECH_DESCRIPTOR, new ReplicateSpeechGenerator());

  // 4. Music generators
  registry.registerProvider(KIE_MUSIC_DESCRIPTOR, new KieMusicGenerator());
  registry.registerProvider(ELEVENLABS_MUSIC_DESCRIPTOR, new ElevenLabsMusicGenerator());
  registry.registerProvider(REPLICATE_MUSIC_DESCRIPTOR, new ReplicateMusicGenerator());

  // 5. Semantic review gates
  const semanticGate = loadStudioPack().code.review.semanticGate;
  if (semanticGate !== null) registry.registerProvider(TWELVELABS_REVIEW_DESCRIPTOR, new LazyTwelveLabsSemanticGate(semanticGate));
  registry.registerProvider(GEMINI_REVIEW_DESCRIPTOR, new GeminiSemanticGate());
  registry.registerProvider(OPENAI_REVIEW_DESCRIPTOR, new OpenAISemanticGate());

  // 6. Image generators
  registry.registerProvider(FAL_FLUX_DESCRIPTOR, new FalFluxImageGenerator());
  registry.registerProvider(OPENAI_IMAGE_DESCRIPTOR, new OpenAIImageGenerator());
  registry.registerProvider(REPLICATE_FLUX_DESCRIPTOR, new ReplicateFluxImageGenerator());
  registry.registerProvider(ATLAS_IMAGE_DESCRIPTOR, new AtlasImageGenerator());

  // 7. User overrides and custom providers
  if (defaults.providers) {
    for (const provider of defaults.providers) {
      registry.registerProvider(provider.descriptor, provider.instance);
    }
  }

  return registry;
}
