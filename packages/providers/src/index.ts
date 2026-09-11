export {
  FixtureVideoGenerator,
  FixtureSpeechGenerator,
  FixtureMusicGenerator,
  DEPICTIONS,
  type FixtureDepiction,
} from "./fixture.ts";

export {
  ElevenLabsSpeechGenerator,
  ElevenLabsError,
  type ElevenLabsConfig,
} from "./elevenlabs.ts";

export {
  KieVideoGenerator,
  KieMusicGenerator,
  KieError,
  type KieConfig,
} from "./kie.ts";

export {
  PexelsClient,
  PexelsVideoGenerator,
  PexelsError,
  PEXELS_LICENSE_TERMS,
  type LicensedStockAsset,
  type StockAttribution,
} from "./pexels.ts";

export {
  ProviderRegistry,
  ModelUnavailableError,
  createDefaultRegistry,
  type RegistryDefaults,
} from "./registry.ts";

export {
  KieTemporaryAssetHost,
  MissingAssetSourceError,
  type KieUploadConfig,
} from "./kie-upload.ts";

export {
  KieJobClient,
} from "./kie-job.ts";

export {
  KieImageVideoGenerator,
  MissingReferenceImageError,
  type KieImageVideoConfig,
} from "./kie-image-video.ts";

export {
  KieLipSyncGenerator,
  MissingLipSyncSourceError,
  kieLipSyncMaxCostCents,
  type KieLipSyncConfig,
} from "./kie-lipsync.ts";
