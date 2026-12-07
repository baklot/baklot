export {
  FixtureVideoGenerator,
  FixtureSpeechGenerator,
  FixtureMusicGenerator,
  FixtureSemanticGate,
  FIXTURE_VIDEO_DESCRIPTOR,
  FIXTURE_SPEECH_DESCRIPTOR,
  FIXTURE_MUSIC_DESCRIPTOR,
  FIXTURE_REVIEW_DESCRIPTOR,
  FIXTURE_IMAGE_DESCRIPTOR,
  FixtureImageGenerator,
  DEPICTIONS,
  type FixtureDepiction,
} from "./fixture.ts";

export {
  ElevenLabsSpeechGenerator,
  ElevenLabsError,
  readElevenLabsRefusal,
  type ElevenLabsConfig,
  type ElevenLabsRefusal,
} from "./elevenlabs.ts";

export {
  ElevenLabsMusicGenerator,
  ElevenLabsMusicError,
  ELEVENLABS_MUSIC_DESCRIPTOR,
  elevenLabsMusicMaxCostCents,
  type ElevenLabsMusicConfig,
  type ElevenLabsMusicResult,
  type MusicPlanRequest,
  type MusicSection,
} from "./elevenlabs-music.ts";

export {
  OpenAISpeechGenerator,
  OpenAISpeechError,
  OPENAI_SPEECH_DESCRIPTOR,
  OPENAI_SPEECH_CAPABILITIES,
  OPENAI_TTS_VOICES,
  OPENAI_TTS_FORMATS,
  OPENAI_TTS_MODELS,
  openAISpeechCostCents,
  type OpenAISpeechConfig,
  type OpenAITTSVoice,
  type OpenAITTSFormat,
  type OpenAITTSModel,
} from "./openai.ts";

// One Replicate client serves speech, music and image. Two branches each wrote
// their own with different credential field names, and this is the single export.
export {
  REPLICATE_FLUX_DESCRIPTOR,
  REPLICATE_MUSIC_DESCRIPTOR,
  REPLICATE_SPEECH_DESCRIPTOR,
  ReplicateError,
  ReplicateFluxImageGenerator,
  ReplicateMusicGenerator,
  ReplicateSpeechGenerator,
  type ReplicateConfig,
} from "./replicate.ts";

export {
  ElevenLabsSoundEffectsGenerator,
  ElevenLabsSoundEffectsError,
  elevenLabsSoundEffectMaxCostCents,
  ELEVENLABS_SFX_MIN_SECONDS,
  ELEVENLABS_SFX_MAX_SECONDS,
  type ElevenLabsSoundEffectsConfig,
  type ElevenLabsSoundEffectsModel,
  type ElevenLabsSoundEffectResult,
  type SoundEffectRequest,
} from "./elevenlabs-sound-effects.ts";

export {
  KieVideoGenerator,
  KieMusicGenerator,
  KieError,
  KIE_VIDEO_DESCRIPTOR,
  KIE_MUSIC_DESCRIPTOR,
  type KieConfig,
  type KiePollEvidence,
  type HostedMediaDownloader,
  type HostedProviderOperation,
  type PreparedProviderRequest,
  type PreparedKieVideoRequest,
} from "./kie.ts";

export {
  ATLAS_KLING_TEXT,
  ATLAS_KLING_IMAGE,
  ATLAS_VIDEO_DESCRIPTOR,
  AtlasVideoGenerator,
  type AtlasVideoConfig,
  type AtlasVideoPollResult,
} from "./atlas-video.ts";

export {
  PexelsClient,
  PexelsVideoGenerator,
  PexelsError,
  PEXELS_LICENSE_TERMS,
  PEXELS_VIDEO_DESCRIPTOR,
  type LicensedStockAsset,
  type StockAttribution,
} from "./pexels.ts";

export {
  ProviderRegistry,
  ModelUnavailableError,
  createDefaultRegistry,
  checkShotCapabilities,
  type ProviderCapability,
  type ProviderDescriptor,
  type ProviderCapabilitySet,
  type ProviderCredentialDescriptor,
  type RegisteredProvider,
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

export {
  GeminiVideoGenerator,
  GeminiSemanticGate,
  GeminiError,
  GEMINI_VIDEO_DESCRIPTOR,
  GEMINI_REVIEW_DESCRIPTOR,
  type GeminiConfig,
} from "./gemini.ts";

export {
  TWELVELABS_REVIEW_DESCRIPTOR,
  TwelveLabsClient,
  MissingTwelveLabsApiKeyError,
  TwelveLabsError,
  TwelveLabsApiError,
  TwelveLabsParseError,
  TwelveLabsValidationError,
  type TwelveLabsConfig,
  type PegasusVideoSource,
  type PegasusReferenceImage,
  type PegasusAnalyzeRequest,
  type PegasusAnalyzeResponse,
  type PegasusVerdictRequest,
  type PegasusVerdictPayload,
  type PegasusVerdictResult,
} from "./twelvelabs.ts";

export {
  KieKlingElementsGenerator,
  KLING_VIDEO_DESCRIPTOR,
} from "./kie-kling-elements.ts";

export {
  type ImageRequest,
  type ImageResult,
  type ImageGenerator,
} from "./image.ts";

export {
  FalFluxImageGenerator,
  FAL_FLUX_DESCRIPTOR,
  FalError,
  type FalConfig,
} from "./fal.ts";

export {
  AtlasImageGenerator,
  ATLAS_IMAGE_DESCRIPTOR,
  ATLAS_IMAGE_PREFIX,
  type AtlasImageConfig,
} from "./atlas-image.ts";

export {
  AtlasSpeechGenerator,
  type AtlasSpeechConfig,
  type AtlasSpeechRequest,
  type AtlasSpeechResult,
} from "./atlas-speech.ts";

export {
  OpenAIImageGenerator,
  OPENAI_IMAGE_DESCRIPTOR,
  OpenAIImageError,
  type OpenAIImageConfig,
} from "./openai-image.ts";

export {
  OpenAISemanticGate,
  OPENAI_REVIEW_DESCRIPTOR,
  OpenAIReviewError,
  type OpenAIVisionConfig,
} from "./openai-vision.ts";

// FalError and ReplicateError are each defined once, in fal.ts and replicate.ts,
// and the video modules import them. The barrel exports each name from exactly
// one module so a second definition cannot reappear unnoticed.
export {
  FalVideoGenerator,
  FAL_VIDEO_DESCRIPTOR,
  FAL_VIDEO_MODELS,
  FAL_VIDEO_MODEL_CAPABILITIES,
  falVideoMaxCostCents,
  type FalVideoConfig,
  type FalVideoModel,
} from "./fal-video.ts";

export {
  ReplicateVideoGenerator,
  REPLICATE_VIDEO_DESCRIPTOR,
  REPLICATE_VIDEO_MODELS,
  REPLICATE_VIDEO_MODEL_CAPABILITIES,
  replicateVideoMaxCostCents,
  type ReplicateVideoConfig,
  type ReplicateVideoModel,
} from "./replicate-video.ts";

export {
  LumaVideoGenerator,
  LumaError,
  LUMA_VIDEO_DESCRIPTOR,
  LUMA_VIDEO_MODELS,
  lumaVideoMaxCostCents,
  type LumaVideoConfig,
  type LumaVideoModel,
} from "./luma-video.ts";

export {
  MinimaxVideoGenerator,
  MinimaxError,
  MINIMAX_VIDEO_DESCRIPTOR,
  MINIMAX_VIDEO_MODELS,
  minimaxVideoMaxCostCents,
  type MinimaxVideoConfig,
  type MinimaxVideoModel,
} from "./minimax-video.ts";

export {
  RunwayVideoGenerator,
  RunwayError,
  RUNWAY_VIDEO_DESCRIPTOR,
  RUNWAY_VIDEO_MODELS,
  runwayVideoMaxCostCents,
  type RunwayVideoConfig,
  type RunwayVideoModel,
} from "./runway-video.ts";
