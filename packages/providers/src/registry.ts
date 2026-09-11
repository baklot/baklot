import type {
  MusicGenerator,
  SpeechGenerator,
  VideoGenerator,
} from "../../core/src/ports.ts";
import {
  FixtureMusicGenerator,
  FixtureSpeechGenerator,
  FixtureVideoGenerator,
} from "./fixture.ts";
import { ElevenLabsSpeechGenerator } from "./elevenlabs.ts";
import { KieMusicGenerator, KieVideoGenerator } from "./kie.ts";
import { PexelsVideoGenerator } from "./pexels.ts";

export class ModelUnavailableError extends Error {
  readonly code = "MODEL_UNAVAILABLE";
  readonly capability: "video" | "speech" | "music";
  readonly model: string;

  constructor(capability: "video" | "speech" | "music", model: string) {
    super(
      `Model unavailable for capability '${capability}': '${model}'. Implicit vendor fallback is prohibited.`
    );
    this.name = "ModelUnavailableError";
    this.capability = capability;
    this.model = model;
  }
}

export interface RegistryDefaults {
  readonly fixtureVideo?: FixtureVideoGenerator | undefined;
  readonly fixtureSpeech?: FixtureSpeechGenerator | undefined;
  readonly fixtureMusic?: FixtureMusicGenerator | undefined;
  readonly elevenLabs?: ElevenLabsSpeechGenerator | undefined;
  readonly kieVideo?: KieVideoGenerator | undefined;
  readonly kieMusic?: KieMusicGenerator | undefined;
  readonly pexelsVideo?: PexelsVideoGenerator | undefined;
}

export class ProviderRegistry {
  private readonly videoRoutes = new Map<string, VideoGenerator>();
  private readonly speechRoutes = new Map<string, SpeechGenerator>();
  private readonly musicRoutes = new Map<string, MusicGenerator>();

  registerVideo(model: string, generator: VideoGenerator): this {
    this.videoRoutes.set(model, generator);
    return this;
  }

  registerSpeech(model: string, generator: SpeechGenerator): this {
    this.speechRoutes.set(model, generator);
    return this;
  }

  registerMusic(model: string, generator: MusicGenerator): this {
    this.musicRoutes.set(model, generator);
    return this;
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

  hasVideoModel(model: string): boolean {
    return this.videoRoutes.has(model);
  }

  hasSpeechModel(model: string): boolean {
    return this.speechRoutes.has(model);
  }

  hasMusicModel(model: string): boolean {
    return this.musicRoutes.has(model);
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
}

/**
 * Creates a registry populated with the explicit standard model routing table.
 * No model receives an automatic fallback: querying an unmapped model throws ModelUnavailableError.
 */
export function createDefaultRegistry(defaults: RegistryDefaults = {}): ProviderRegistry {
  const registry = new ProviderRegistry();

  const fixtureVideo = defaults.fixtureVideo ?? new FixtureVideoGenerator();
  const fixtureSpeech = defaults.fixtureSpeech ?? new FixtureSpeechGenerator();
  const fixtureMusic = defaults.fixtureMusic ?? new FixtureMusicGenerator();
  const elevenLabs = defaults.elevenLabs ?? new ElevenLabsSpeechGenerator();
  const kieVideo = defaults.kieVideo ?? new KieVideoGenerator();
  const kieMusic = defaults.kieMusic ?? new KieMusicGenerator();
  const pexelsVideo = defaults.pexelsVideo ?? new PexelsVideoGenerator();

  // Fixture video models
  for (const model of fixtureVideo.models) {
    registry.registerVideo(model, fixtureVideo);
  }

  // KIE video models
  for (const model of kieVideo.models) {
    registry.registerVideo(model, kieVideo);
  }

  // Pexels stock video models
  for (const model of pexelsVideo.models) {
    registry.registerVideo(model, pexelsVideo);
  }

  // Fixture speech models
  registry.registerSpeech("fixture-speech", fixtureSpeech);
  registry.registerSpeech("fixture-speech-v1", fixtureSpeech);

  // ElevenLabs speech models
  registry.registerSpeech("elevenlabs", elevenLabs);
  registry.registerSpeech("eleven_turbo_v2_5", elevenLabs);
  registry.registerSpeech("eleven_multilingual_v2", elevenLabs);
  registry.registerSpeech("eleven_flash_v2_5", elevenLabs);

  // Fixture music models
  registry.registerMusic("fixture-music", fixtureMusic);
  registry.registerMusic("fixture-music-v1", fixtureMusic);

  // KIE / Suno music models
  registry.registerMusic("suno/v4", kieMusic);
  registry.registerMusic("suno/v5", kieMusic);
  registry.registerMusic("suno/v5_5", kieMusic);

  return registry;
}
