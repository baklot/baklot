import type { StudioProgramPlan } from "../../../../../core/src/studio/program-render.ts";
import type { PictureTreatment } from "../../../../../core/src/studio/documents/picture-treatment.ts";
import type { Mix } from "../../../../../core/src/studio/documents/mix.ts";
import type { Titles } from "../../../../../core/src/studio/documents/titles.ts";
import type { StudioPolicySnapshot } from "../../../../../core/src/studio/policy.ts";
import { mixMatchesPolicy } from "./loudness.ts";

export function applyGradeToPlan(base: StudioProgramPlan, treatment: PictureTreatment): StudioProgramPlan {
  if (base.picture === null) throw new Error("a grade needs picture");
  return { ...base, kind: "graded", profile: "cut-v1", picture: { ...base.picture, items: base.picture.items.map((item) => ({ ...item, grade: treatment.filter })) },
    measure: { ...base.measure, frames: true, levels: true }, archive: null, textFree: false };
}

export function fitMusicToPicturePlan(base: StudioProgramPlan): StudioProgramPlan | null {
  if (base.sound === null || "program" in base.sound || base.frames === null) throw new Error("music fitting needs placed sound and picture length");
  const sound = base.sound, end = base.frames;
  const score = sound.placements.filter((item) => item.kind === "score" && item.startFrame < end);
  if (score.length > 0 && Math.max(...score.map((item) => item.startFrame + item.durationInFrames)) < end - 0.05 * base.fps) return null;
  const placements = sound.placements.flatMap((item) => {
    if (item.kind !== "score" || item.startFrame + item.durationInFrames < end) return [item];
    const duration = end - item.startFrame;
    if (duration <= 0) return [];
    const fadeOutFrames = Math.min(sound.duckRampFrames, duration);
    return [{ ...item, durationInFrames: duration, fadeOutFrames, fadeInFrames: Math.min(item.fadeInFrames, duration - fadeOutFrames) }];
  });
  return { ...base, sound: { ...sound, placements } };
}

export class FinishingPlanRefused extends Error {
  constructor(readonly code: "program_not_policy" | "no_technique" | "missing_picture" | "missing_sound") { super(code); this.name = "FinishingPlanRefused"; }
}

type Input = StudioProgramPlan["inputs"][number];

/** Keep exactly the source files named by the plan, once each. */
function inputsOf(plan: StudioProgramPlan, extra: readonly Input[] = []): Input[] {
  const used = new Set<string>();
  for (const item of plan.picture?.items ?? []) used.add(item.input);
  if (plan.sound !== null) {
    if ("program" in plan.sound) used.add(plan.sound.program);
    else for (const item of plan.sound.placements) used.add(item.input);
  }
  for (const item of plan.measure.spans) if (item.of !== "program") used.add(item.of);
  for (const digest of [...plan.measure.pauses, ...plan.measure.probe]) used.add(digest);
  if (plan.archive !== null) used.add(plan.archive.timeline);
  const all = new Map([...plan.inputs, ...extra].map((entry) => [entry.digest, entry]));
  return [...used].map((digest) => {
    const input = all.get(digest);
    if (!input) throw new Error(`The finishing plan has no input for ${digest}.`);
    return input;
  });
}

/** Apply the same treatment to every picture item, including the pre-lock takes reel. */
export function gradedPlan(base: StudioProgramPlan, treatment: PictureTreatment): StudioProgramPlan {
  if (base.picture === null) throw new FinishingPlanRefused("missing_picture");
  return applyGradeToPlan(base, treatment);
}

/** Trim the score at picture end; a short score cannot be continued by this build. */
export function fitMusicPlan(base: StudioProgramPlan): StudioProgramPlan {
  if (base.sound === null || "program" in base.sound || base.frames === null) throw new FinishingPlanRefused("missing_sound");
  const plan = fitMusicToPicturePlan(base);
  if (plan === null) throw new FinishingPlanRefused("no_technique");
  return { ...plan, inputs: inputsOf(plan) };
}

/** The selected policy, not the model's answer, is authoritative for output loudness. */
export function mixPlan(base: StudioProgramPlan, mix: Mix, policy: StudioPolicySnapshot): StudioProgramPlan {
  if (!mixMatchesPolicy(mix, policy)) throw new FinishingPlanRefused("program_not_policy");
  const fitted = fitMusicPlan(base);
  if (fitted.sound === null || "program" in fitted.sound) throw new FinishingPlanRefused("missing_sound");
  const selected = policy.programLoudness!;
  return { ...fitted, kind: "mix", profile: "mix-v1", sound: { ...fitted.sound,
    stems: { voice: mix.stems.voice.gainDb, score: mix.stems.score.gainDb, bed: mix.stems.bed.gainDb, effect: mix.stems.effect.gainDb },
    loudness: { rule: mix.rule, targetLufs: selected.targetLufs, toleranceLu: selected.toleranceLu,
      maxTruePeakDbfs: selected.maxTruePeakDbfs, maxLoudnessRangeLu: selected.maxLoudnessRangeLu } },
    measure: { ...fitted.measure, frames: true, loudness: true, stems: true }, archive: null, textFree: false };
}

export function titledPlan(base: StudioProgramPlan, titles: Titles, treatment: PictureTreatment | null): StudioProgramPlan {
  if (base.picture === null) throw new FinishingPlanRefused("missing_picture");
  return { ...base, kind: "titled", profile: "cut-v1", picture: { ...base.picture,
    items: base.picture.items.map((item) => ({ ...item, grade: treatment?.filter ?? null })),
    titles: Object.entries(titles.titles).map(([id, title]) => ({ id, ...title })) },
    measure: { ...base.measure, frames: true }, archive: null, textFree: false };
}

export function finishedPlan(base: StudioProgramPlan, titles: Titles, treatment: PictureTreatment, programMix: Input, timeline: Input): StudioProgramPlan {
  const titled = titledPlan(base, titles, treatment);
  const plan: StudioProgramPlan = { ...titled, kind: "finished", profile: "finished-v1", sound: { program: programMix.digest }, textFree: true,
    measure: { ...titled.measure, frames: true, loudness: true, stems: false, spans: [], pauses: [], probe: base.inputs.map((item) => item.digest) }, archive: { timeline: timeline.digest } };
  return { ...plan, inputs: inputsOf(plan, [programMix, timeline]) };
}
