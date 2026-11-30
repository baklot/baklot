import type { ArtifactRef, ArtifactType } from "../../../../../core/src/studio/common.ts";

/**
 * A classification is based on what a revision can contain, not the dependency graph. Free text can contain transcript
 * words and opaque media can contain a recording even when no declared graph edge leads to either one. Those types need
 * their producer's declaration. Recording sets and transcripts name their recording sources in the content itself.
 */
export type StudioLineageSource =
  | { readonly from: "producer" }
  | { readonly from: "content" }
  | { readonly from: "recording" };

const producer = { from: "producer" } as const;
const content = { from: "content" } as const;
const recording = { from: "recording" } as const;

/** A new artifact type must be reviewed here before it can compile. */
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
  timeline: producer,
  "sound-edit": producer,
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

/** The source assertion a revision's producer makes; it is required even when there is no recording content. */
export type StudioArtifactLineage =
  | { readonly from: "sources"; readonly refs: readonly ArtifactRef[] }
  | { readonly from: "human_input" | "seed" | "no_recording_content" | "recording_intake" };
