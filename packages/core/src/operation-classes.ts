import type { ModelCapability, StudioMedium } from "./studio/common.ts";

/**
 * The operation classes (studio-application phase E, DISPATCH.md section 4.3, contract A; 02 section 9.4).
 * OPERATION_CLASSES is a hand-written mirror of contracts/operation-classes.json `classes`, pinned by
 * OPERATION_CLASSES_DATA_SHA256 and checked by the mirror test. Runtime code reads this module, never the JSON.
 */

export const OPERATION_CLASS_IDS = [
  "poc-study",
  "board-study",
  "shot-still",
  "still-edit",
  "shot-video",
  "shot-edit",
  "model-3d",
  "scratch-narration",
  "final-voice",
  "temp-score",
  "score",
  "sound-effect",
  "lip-sync",
  "model-review",
  "gate-instrument",
  "change-interpretation",
  "agent-authoring",
] as const;
export type OperationClass = (typeof OPERATION_CLASS_IDS)[number];

export const OPERATION_CLASSES_DATA_SHA256 = "916f9afa25c0eb494bac46b3fb6e38c2b89a649664b03f8e532aba4e15f2e751";

export type ServiceCapability =
  | "image"
  | "video"
  | "image_edit"
  | "video_edit"
  | "mesh"
  | "speech"
  | "music"
  | "sound_effect"
  | "lip_sync"
  | "review"
  | "vision"
  | "video_understanding"
  | "speech_recognition"
  | "text";

export type SpendClass = "analysis" | "sketch" | "animatic" | "still" | "production" | "finishing";

export type OwningStation = { readonly kind: "fixed"; readonly station: string } | { readonly kind: "requesting" };

export interface OperationClassDefinition {
  readonly serviceCapabilities: readonly ServiceCapability[];
  readonly spendClass: SpendClass;
  readonly owningStation: OwningStation;
  readonly routedByPrice: boolean;
  readonly launchProviders: readonly string[];
  readonly job: string;
  readonly sharedLibrary: boolean;
  readonly requiredCapabilities: readonly Exclude<ModelCapability, "textToVideo" | "textTo3d">[];
}

export const OPERATION_CLASSES: Readonly<Record<OperationClass, OperationClassDefinition>> = {
  "poc-study": {
    serviceCapabilities: ["image"],
    spendClass: "sketch",
    owningStation: { kind: "fixed", station: "proof-of-concept" },
    routedByPrice: true,
    launchProviders: ["fal", "atlasCloud"],
    job: "Proof-of-concept sketches",
    sharedLibrary: false,
    requiredCapabilities: [],
  },
  "board-study": {
    serviceCapabilities: ["image"],
    spendClass: "sketch",
    owningStation: { kind: "fixed", station: "storyboard" },
    routedByPrice: true,
    launchProviders: ["fal", "atlasCloud"],
    job: "Storyboard sketches",
    sharedLibrary: false,
    requiredCapabilities: [],
  },
  "shot-still": {
    serviceCapabilities: ["image"],
    spendClass: "still",
    owningStation: { kind: "fixed", station: "sources" },
    routedByPrice: true,
    launchProviders: ["fal", "atlasCloud"],
    job: "Shot stills",
    sharedLibrary: true,
    requiredCapabilities: [],
  },
  "still-edit": {
    serviceCapabilities: ["image_edit"],
    spendClass: "still",
    owningStation: { kind: "requesting" },
    routedByPrice: true,
    launchProviders: ["fal", "atlasCloud"],
    job: "Changing a still by a note",
    sharedLibrary: true,
    requiredCapabilities: ["imageEdit"],
  },
  "shot-video": {
    serviceCapabilities: ["video"],
    spendClass: "production",
    owningStation: { kind: "fixed", station: "takes" },
    routedByPrice: true,
    launchProviders: ["kie", "atlasCloud", "oxen", "sand"],
    job: "Shot video from an approved still",
    sharedLibrary: false,
    requiredCapabilities: ["startFrame", "imageToVideo"],
  },
  "shot-edit": {
    serviceCapabilities: ["video_edit"],
    spendClass: "production",
    owningStation: { kind: "requesting" },
    routedByPrice: true,
    launchProviders: ["kie", "atlasCloud"],
    job: "Changing a shot by a note",
    sharedLibrary: false,
    requiredCapabilities: ["videoEdit"],
  },
  "model-3d": {
    serviceCapabilities: ["mesh"],
    spendClass: "still",
    owningStation: { kind: "requesting" },
    routedByPrice: true,
    launchProviders: ["fal", "atlasCloud"],
    job: "3D models of products and characters",
    sharedLibrary: true,
    requiredCapabilities: ["imageTo3d"],
  },
  "scratch-narration": {
    serviceCapabilities: ["speech"],
    spendClass: "animatic",
    owningStation: { kind: "fixed", station: "animatic" },
    routedByPrice: true,
    launchProviders: ["elevenLabs", "atlasCloud"],
    job: "Scratch narration for the animatic",
    sharedLibrary: true,
    requiredCapabilities: [],
  },
  "final-voice": {
    serviceCapabilities: ["speech"],
    spendClass: "production",
    owningStation: { kind: "fixed", station: "voice" },
    routedByPrice: true,
    launchProviders: ["elevenLabs", "atlasCloud"],
    job: "Final voice",
    sharedLibrary: false,
    requiredCapabilities: [],
  },
  "temp-score": {
    serviceCapabilities: ["music"],
    spendClass: "animatic",
    owningStation: { kind: "fixed", station: "animatic" },
    routedByPrice: true,
    launchProviders: ["kie", "atlasCloud"],
    job: "Temporary music for the animatic",
    sharedLibrary: true,
    requiredCapabilities: [],
  },
  score: {
    serviceCapabilities: ["music"],
    spendClass: "production",
    owningStation: { kind: "fixed", station: "score" },
    routedByPrice: true,
    launchProviders: ["kie", "atlasCloud"],
    job: "The score",
    sharedLibrary: false,
    requiredCapabilities: [],
  },
  "sound-effect": {
    serviceCapabilities: ["sound_effect"],
    spendClass: "production",
    owningStation: { kind: "fixed", station: "sound" },
    routedByPrice: true,
    launchProviders: ["elevenLabs"],
    job: "Sound effects",
    sharedLibrary: false,
    requiredCapabilities: [],
  },
  "lip-sync": {
    serviceCapabilities: ["lip_sync"],
    spendClass: "production",
    owningStation: { kind: "fixed", station: "takes" },
    routedByPrice: true,
    launchProviders: ["kie"],
    job: "Lip sync",
    sharedLibrary: false,
    requiredCapabilities: ["lipSync"],
  },
  "model-review": {
    serviceCapabilities: ["review"],
    spendClass: "analysis",
    owningStation: { kind: "requesting" },
    routedByPrice: true,
    launchProviders: ["gemini", "openai"],
    job: "Reviewing the work",
    sharedLibrary: true,
    requiredCapabilities: ["structuredOutput"],
  },
  "gate-instrument": {
    serviceCapabilities: ["vision", "video_understanding", "speech_recognition"],
    spendClass: "analysis",
    owningStation: { kind: "requesting" },
    routedByPrice: false,
    launchProviders: ["gemini", "openai"],
    job: "Checks that hold a decision",
    sharedLibrary: false,
    requiredCapabilities: ["structuredOutput"],
  },
  "change-interpretation": {
    serviceCapabilities: ["text"],
    spendClass: "analysis",
    owningStation: { kind: "requesting" },
    routedByPrice: true,
    launchProviders: ["gemini", "openai"],
    job: "Reading change requests",
    sharedLibrary: true,
    requiredCapabilities: ["structuredOutput"],
  },
  "agent-authoring": {
    serviceCapabilities: ["text"],
    spendClass: "analysis",
    owningStation: { kind: "requesting" },
    routedByPrice: true,
    launchProviders: ["gemini", "openai"],
    job: "Making the work",
    sharedLibrary: true,
    requiredCapabilities: ["structuredOutput"],
  },
};

/**
 * The station that owns an operation. A fixed class has one station. A requesting class is owned by
 * whichever station asked for it, so it requires one.
 */
export function owningStation(operationClass: OperationClass, requestingStation?: string, medium?: StudioMedium): string {
  if (medium === "audio" && (operationClass === "scratch-narration" || operationClass === "temp-score")) return "screening";
  const { owningStation: owner } = OPERATION_CLASSES[operationClass];
  if (owner.kind === "fixed") return owner.station;
  if (requestingStation === undefined || requestingStation.trim() === "") {
    throw new Error(`operation class ${operationClass} is owned by the requesting station, which must be given`);
  }
  return requestingStation;
}
