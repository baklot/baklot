export {
  audioSamplesToFrames,
  buildTimeline,
  measuredSecondsToFrames,
  rationalSecondsToFrames,
  TRANSITION_KINDS,
  TRANSITION_EFFECT_KINDS,
  type BuildTimelineOptions,
  type MeasuredNarrationCueInput,
  type ShotTimelineInput,
  type Timeline,
  type TimelineError,
  type TimelineNarrationPlacement,
  type TimelineResult,
  type TimelineShotPlacement,
  type TimelineTransitionPlacement,
  type TransitionKind,
  type TransitionSpec,
} from "./timeline.ts";

export {
  LocalRemotionChunkRenderer,
  conformDeliveryLoudness,
  conformDeliveryLoudnessLinear,
  measureIntegratedLoudness,
  RemotionAssembler,
  renderTimelineBundle,
  probeAudioDurationSeconds,
  probeFrameCount,
  type ChunkRenderContext,
  type ChunkRenderer,
  type RemotionAssemblerOptions,
  type RenderChunk,
  type RenderTimelineBundleOptions,
  type RenderTimelineBundleResult,
} from "./assemble.ts";

export {
  applyFilmLook,
  filmLookFilterGraph,
  grainEncodeArgs,
  grainPlateInput,
  type FilmLookOptions,
  type FilmLookPads,
  type FilmLookRequest,
} from "./film-look.ts";

export {
  IRIS_SHUT_RADIUS_PX,
  PeriodTitle,
  irisRadiusAt,
  irisShutRanges,
  layoutPeriodTitle,
} from "./remotion/PeriodTitle.tsx";

export {
  buildCompositionProps,
  getRemotionRootPath,
  pinSeed,
  type BuildCompositionPropsOptions,
} from "./remotion/project.ts";

export { FilmComposition } from "./remotion/FilmComposition.tsx";
export {
  assertPlainCompositionProps,
  getComposedShotComposition,
  registerComposedShotComposition,
  validateComposedShot,
  type ComposedShotDefinition,
} from "./remotion/compositions.tsx";
export { ColorField, type ColorFieldProps } from "./remotion/ColorField.tsx";
export {
  AudioLayers,
  computeAmbientVolume,
  computeDuckedVolume,
  type AudioLayersProps,
} from "./remotion/AudioLayers.tsx";
export { contrastRatio, relativeLuminance } from "./remotion/contrast.ts";
export { COMPOSITION_ID, FLYOVER_COMPOSITION_ID, PRODUCT_FILM_COMPOSITION_ID, RemotionRoot } from "./remotion/Root.tsx";
export {
  ProductFilmUI,
  type ProductFilmUIProps,
} from "./remotion/ProductFilmUI.tsx";
export {
  FlyoverUI,
  MAX_AERIAL_MAGNIFICATION,
  MAX_AERIAL_CAMERA_SCALE,
  type CameraKeyframe,
  type LiftedElement,
  type FlyoverUIProps,
} from "./remotion/FlyoverUI.tsx";
export {
  GraphicsLayer,
  getActiveGraphics,
  type ActiveGraphicItem,
  type GraphicsLayerProps,
} from "./remotion/GraphicsLayer.tsx";

export {
  TechCallout,
  computeCalloutGeometry,
  interpolateCalloutEntrance,
  type CalloutGeometry,
  type CalloutInterpolation,
  type TechCalloutProps,
} from "./remotion/TechCallout.tsx";

export {
  TelemetryPill,
  interpolateTelemetryPill,
  type TelemetryPillInterpolation,
  type TelemetryPillProps,
} from "./remotion/TelemetryPill.tsx";

export {
  LocationKicker,
  interpolateLocationKicker,
  type LocationKickerInterpolation,
  type LocationKickerProps,
} from "./remotion/LocationKicker.tsx";

export {
  EndCard,
  interpolateEndCard,
  type EndCardInterpolation,
  type EndCardProps,
} from "./remotion/EndCard.tsx";

export type {
  AmbientBedSpec,
  FilmCompositionProps,
  RemotionCaptionSpec,
  RemotionCompositionProps,
  RemotionCompositionValue,
  RemotionComposedShotSpec,
  RemotionEndCardSpec,
  RemotionGraphicSpec,
  RemotionLocationKickerSpec,
  RemotionMediaShotSpec,
  RemotionMusicSpec,
  RemotionNarrationSpec,
  RemotionPeriodTitleSpec,
  RemotionShotSpec,
  SoundEffectSpec,
  RemotionTechCalloutSpec,
  RemotionTelemetryPillSpec,
} from "./remotion/types.ts";

export * from "./composite-product.ts";
export type * from "./productfilm/types.ts";
