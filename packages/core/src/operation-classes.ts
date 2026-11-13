/**
 * The thirteen operation classes (studio-application phase E, DISPATCH.md section 4.3, contract A; 02 section 9.4).
 * OPERATION_CLASSES is a hand-written mirror of contracts/operation-classes.json `classes`, pinned by
 * OPERATION_CLASSES_DATA_SHA256 and checked by the mirror test. Runtime code reads this module, never the JSON.
 */

export const OPERATION_CLASS_IDS = [
  "poc-study",
  "board-study",
  "shot-still",
  "shot-video",
  "scratch-narration",
  "final-voice",
  "temp-score",
  "score",
  "sound-effect",
  "lip-sync",
  "model-review",
  "gate-instrument",
  "change-interpretation",
] as const;
export type OperationClass = (typeof OPERATION_CLASS_IDS)[number];

export const OPERATION_CLASSES_DATA_SHA256 = "0e3ce029d7f573e7f55ee7e2129b45ebae81831a41c54a36ec504aafe9bf42e6";

export type ServiceCapability =
  | "image"
  | "video"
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
}

export const OPERATION_CLASSES: Readonly<Record<OperationClass, OperationClassDefinition>> = {
  "poc-study": {
    serviceCapabilities: ["image"],
    spendClass: "sketch",
    owningStation: { kind: "fixed", station: "proof-of-concept" },
    routedByPrice: true,
    launchProviders: ["fal", "atlasCloud"],
  },
  "board-study": {
    serviceCapabilities: ["image"],
    spendClass: "sketch",
    owningStation: { kind: "fixed", station: "storyboard" },
    routedByPrice: true,
    launchProviders: ["fal", "atlasCloud"],
  },
  "shot-still": {
    serviceCapabilities: ["image"],
    spendClass: "still",
    owningStation: { kind: "fixed", station: "sources" },
    routedByPrice: true,
    launchProviders: ["fal", "atlasCloud"],
  },
  "shot-video": {
    serviceCapabilities: ["video"],
    spendClass: "production",
    owningStation: { kind: "fixed", station: "takes" },
    routedByPrice: true,
    launchProviders: ["kie", "atlasCloud", "oxen"],
  },
  "scratch-narration": {
    serviceCapabilities: ["speech"],
    spendClass: "animatic",
    owningStation: { kind: "fixed", station: "animatic" },
    routedByPrice: true,
    launchProviders: ["elevenLabs", "atlasCloud"],
  },
  "final-voice": {
    serviceCapabilities: ["speech"],
    spendClass: "production",
    owningStation: { kind: "fixed", station: "voice" },
    routedByPrice: true,
    launchProviders: ["elevenLabs", "atlasCloud"],
  },
  "temp-score": {
    serviceCapabilities: ["music"],
    spendClass: "animatic",
    owningStation: { kind: "fixed", station: "animatic" },
    routedByPrice: true,
    launchProviders: ["kie", "atlasCloud"],
  },
  score: {
    serviceCapabilities: ["music"],
    spendClass: "production",
    owningStation: { kind: "fixed", station: "score" },
    routedByPrice: true,
    launchProviders: ["kie", "atlasCloud"],
  },
  "sound-effect": {
    serviceCapabilities: ["sound_effect"],
    spendClass: "production",
    owningStation: { kind: "fixed", station: "sound" },
    routedByPrice: true,
    launchProviders: ["elevenLabs"],
  },
  "lip-sync": {
    serviceCapabilities: ["lip_sync"],
    spendClass: "production",
    owningStation: { kind: "fixed", station: "takes" },
    routedByPrice: true,
    launchProviders: ["kie"],
  },
  "model-review": {
    serviceCapabilities: ["review"],
    spendClass: "analysis",
    owningStation: { kind: "requesting" },
    routedByPrice: true,
    launchProviders: ["openai"],
  },
  "gate-instrument": {
    serviceCapabilities: ["vision", "video_understanding", "speech_recognition"],
    spendClass: "analysis",
    owningStation: { kind: "requesting" },
    routedByPrice: false,
    launchProviders: ["fal", "twelveLabs"],
  },
  "change-interpretation": {
    serviceCapabilities: ["text"],
    spendClass: "analysis",
    owningStation: { kind: "requesting" },
    routedByPrice: true,
    launchProviders: ["gemini", "openai"],
  },
};

/**
 * The station that owns an operation. A fixed class has one station. A requesting class (model-review,
 * gate-instrument, change-interpretation) is owned by whichever station asked for it, so it requires one.
 */
export function owningStation(operationClass: OperationClass, requestingStation?: string): string {
  const { owningStation: owner } = OPERATION_CLASSES[operationClass];
  if (owner.kind === "fixed") return owner.station;
  if (requestingStation === undefined || requestingStation.trim() === "") {
    throw new Error(`operation class ${operationClass} is owned by the requesting station, which must be given`);
  }
  return requestingStation;
}
