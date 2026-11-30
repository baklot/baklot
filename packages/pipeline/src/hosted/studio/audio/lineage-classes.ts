import type { ArtifactRef, ArtifactType } from "../../../../../core/src/studio/common.ts";

/**
 * What a revision of a type can hold, decided from its content and never from the dependency graph. A type whose content names a recording or a
 * transcript by ref gets those refs from the store (`content`). `recording` is the raw intake of a take. Every other type can hold transcript words,
 * takes or media that no graph edge names, so its writer states its lineage (`producer`).
 */
export type StudioLineageSource =
  | { readonly from: "content" }
  | { readonly from: "producer" }
  | { readonly from: "recording" };

const content = { from: "content" } as const;
const producer = { from: "producer" } as const;
const recording = { from: "recording" } as const;

/** A new artifact type must be classified here before it compiles: the Record is exhaustive over `ArtifactType`. */
export const STUDIO_RECORDING_LINEAGE: Readonly<Record<ArtifactType, StudioLineageSource>> = {
  brief: producer,
  audience: producer,
  constraints: producer,
  deliverables: producer,
  premise: producer,
  directions: producer,
  "poc-study": producer,
  canon: producer,
  cast: producer,
  references: producer,
  "series-state": producer,
  synopsis: producer,
  beats: producer,
  treatment: producer,
  "episode-arc": producer,
  script: producer,
  "voice-direction": producer,
  claims: producer,
  "direction-book": producer,
  "shot-contract": producer,
  routing: producer,
  transition: producer,
  "transition-intent": producer,
  passage: producer,
  "recording-plan": producer,
  "audio-relation": producer,
  recording,
  "recording-set": content,
  transcript: content,
  "bridge-frame": producer,
  "production-plan": producer,
  "board-study": producer,
  board: producer,
  "scratch-narration": producer,
  "temp-score": producer,
  animatic: producer,
  source: producer,
  "shot-still": producer,
  take: producer,
  "bridge-take": producer,
  "voice-take": producer,
  "score-take": producer,
  sound: producer,
  "takes-reel": producer,
  "voice-reel": producer,
  "score-reel": producer,
  "sound-reel": producer,
  "cut-proxy": producer,
  "program-mix": producer,
  "finished-cut": producer,
  master: producer,
  timeline: content,
  "sound-edit": content,
  "edit-decision": producer,
  "picture-treatment": producer,
  mix: producer,
  titles: producer,
  captions: producer,
  "master-spec": producer,
  "delivery-manifest": producer,
  destinations: producer,
  brand: producer,
  product: producer,
  ident: producer,
};

/**
 * The lineage a writer declares for a revision. `sources` names the revisions it was made from; every other form states why it has none. The store
 * refuses a declaration that omits a recording or transcript ref the content or the recorded inputs name, and refuses an omitted declaration outright.
 */
export type StudioArtifactLineage =
  | { readonly from: "sources"; readonly refs: readonly ArtifactRef[] }
  | { readonly from: "human_input" | "seed" | "no_recording_content" | "recording_intake" };

/** The declarations that name no source revisions. `recording_intake` is accepted only for a take. */
export const STUDIO_SOURCELESS_LINEAGE: readonly StudioArtifactLineage["from"][] = ["human_input", "seed", "no_recording_content", "recording_intake"];
