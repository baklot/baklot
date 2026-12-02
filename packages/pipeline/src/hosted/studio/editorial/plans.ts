import type { StudioProgramPlan } from "../../../../../core/src/studio/program-render.ts";
import { studioRenderableJoin } from "../../../../../core/src/studio/joins.ts";
import type { StudioCutModel } from "./cut-model.ts";

export type ProgramInputs = StudioProgramPlan["inputs"];
export interface CutPlanInput {
  readonly model: StudioCutModel;
  /** The picture size; null for a sound-only cut, which has no picture. */
  readonly width: number | null;
  readonly height: number | null;
  readonly inputs: ProgramInputs;
  readonly duckRampFrames: number;
}

function measure(): StudioProgramPlan["measure"] {
  return { frames: false, loudness: false, stems: false, levels: false, joins: false, spans: [], pauses: [], probe: [] };
}

function unique(inputs: ProgramInputs): ProgramInputs {
  const byDigest = new Map<string, ProgramInputs[number]>();
  for (const input of inputs) {
    const prior = byDigest.get(input.digest);
    if (prior && (prior.bytes !== input.bytes || prior.mediaType !== input.mediaType)) throw new Error("conflicting media metadata for a digest");
    byDigest.set(input.digest, input);
  }
  return [...byDigest.values()];
}

export function probePlan(input: { readonly fps: number; readonly inputs: ProgramInputs }): StudioProgramPlan {
  const inputs = unique(input.inputs);
  return { schemaVersion: 1, kind: "probe", profile: "probe-v1", fps: input.fps, width: null, height: null, frames: null,
    picture: null, sound: null, textFree: false, measure: { ...measure(), probe: inputs.map((item) => item.digest) }, archive: null, inputs };
}

export function pausesPlan(input: { readonly fps: number; readonly inputs: ProgramInputs }): StudioProgramPlan {
  const inputs = unique(input.inputs);
  const digests = inputs.map((item) => item.digest);
  return { ...probePlan({ fps: input.fps, inputs }), kind: "pauses", measure: { ...measure(), probe: digests, pauses: digests } };
}

/** Build a program from the candidate or accepted documents, using the same frame geometry as the cut model. */
export function cutPlan(input: CutPlanInput): StudioProgramPlan {
  const { model } = input;
  const pictures = model.items.filter((item) => item.track === "V1");
  if (model.medium === "audio") return soundCutPlan(input);
  if (input.width === null || input.height === null) throw new Error("a picture cut needs its frame size");
  if (pictures.length === 0 || pictures.some((item) => item.source === null)) throw new Error("the cut has no renderable picture");
  const picture = pictures.map((item) => ({ id: item.id, input: item.source!.digest, inFrame: item.source!.inFrame, outFrame: item.source!.outFrame, grade: null }));
  const joins: NonNullable<StudioProgramPlan["picture"]>["joins"] = model.joins.map((join, after) => {
    const drawn = studioRenderableJoin({ method: join.method, frames: join.frames, effect: join.effect === undefined ? undefined : { kind: join.effect } });
    if (drawn === null) throw new Error("unsupported_join");
    return drawn.method === "effect" ? { after, method: "effect" as const, effect: drawn.effect, frames: drawn.frames } : { after, method: drawn.method, frames: drawn.frames };
  });
  const placements = placementsOf(model);
  const named = new Set([...picture.map((item) => item.input), ...placements.map((item) => item.input)]);
  const inputs = unique(input.inputs).filter((item) => named.has(item.digest));
  if (inputs.length !== named.size) throw new Error("a cut input is missing");
  return { schemaVersion: 1, kind: "cut", profile: "cut-v1", fps: model.fps, width: input.width, height: input.height, frames: model.frames,
    picture: { items: picture, joins, titles: [] }, sound: { placements, silences: model.silences.map(({ startFrame, endFrame }) => ({ startFrame, endFrame })), duckRampFrames: input.duckRampFrames, stems: null, loudness: null },
    textFree: false, measure: { ...measure(), frames: true, loudness: true, stems: true, joins: true }, archive: null, inputs };
}

/** Sound placements as the renderer's plan carries them, with a placement trimmed at the cut's start keeping its source frame. */
function placementsOf(model: StudioCutModel): Extract<NonNullable<StudioProgramPlan["sound"]>, { readonly placements: unknown }>["placements"] {
  return model.items.filter((item) => item.placement !== null && item.source !== null).map((item) => {
    const placement = item.placement!;
    const offset = item.source!.inFrame - placement.sourceInFrame;
    const duration = item.duration;
    const fadeInFrames = Math.max(0, Math.min(duration, placement.fadeInFrames - offset));
    const fadeOutFrames = Math.max(0, Math.min(duration - fadeInFrames, placement.fadeOutFrames - (placement.durationInFrames - offset - duration)));
    return { id: item.id, kind: placement.kind, input: item.source!.digest, sourceInFrame: item.source!.inFrame,
      startFrame: item.start, durationInFrames: duration, volume: placement.volume, duckTo: placement.duckTo ?? null,
      fadeInFrames, fadeOutFrames, ...(placement.loop === undefined ? {} : { loop: placement.loop }) };
  });
}

/** A sound-only cut: the placed recordings and nothing else, with no picture size and no picture track. */
function soundCutPlan(input: CutPlanInput): StudioProgramPlan {
  const { model } = input;
  const placements = placementsOf(model);
  if (placements.length === 0) throw new Error("the cut has no sound to render");
  const named = new Set(placements.map((item) => item.input));
  const inputs = unique(input.inputs).filter((item) => named.has(item.digest));
  if (inputs.length !== named.size) throw new Error("a cut input is missing");
  return { schemaVersion: 1, kind: "cut", profile: "cut-v1", fps: model.fps, width: null, height: null, frames: model.frames,
    picture: null, sound: { placements, silences: model.silences.map(({ startFrame, endFrame }) => ({ startFrame, endFrame })), duckRampFrames: input.duckRampFrames, stems: null, loudness: null },
    textFree: false, measure: { ...measure(), frames: true, loudness: true, stems: true }, archive: null, inputs };
}

/** A reel uses the supplied picture spans in order and no sound. */
export function reelPlan(input: CutPlanInput): StudioProgramPlan {
  const base = cutPlan(input);
  const items = base.picture!.items;
  const named = new Set(items.map((item) => item.input));
  const frames = items.reduce((sum, item) => sum + item.outFrame - item.inFrame, 0);
  return { ...base, kind: "reel", frames, picture: { items, joins: items.slice(1).map((_, after) => ({ after, method: "cut" as const, frames: 0 })), titles: [] },
    sound: null, measure: { ...measure(), frames: true }, inputs: base.inputs.filter((item) => named.has(item.digest)) };
}

export { gradedPlan, mixPlan, titledPlan, finishedPlan } from "./plans-finishing.ts";
