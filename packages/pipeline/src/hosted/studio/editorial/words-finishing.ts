import type { PictureFilter } from "../../../../../core/src/studio/documents/picture-treatment.ts";

export function gradeWords(filter: PictureFilter): string {
  const words: string[] = [];
  for (const name of ["shadows", "midtones", "highlights"] as const) {
    const color = filter.colorbalance[name];
    if (color.r - color.b >= 0.02 - 1e-9) words.push(`${name} warmed`);
    else if (color.b - color.r >= 0.02 - 1e-9) words.push(`${name} cooled`);
  }
  const { contrast, brightness, saturation } = filter.eq;
  if (Math.abs(contrast - 1) >= 0.01 - 1e-9) words.push(`contrast ${contrast > 1 ? "up" : "down"} ${Math.round(Math.abs(contrast - 1) * 100)} percent`);
  if (Math.abs(brightness) >= 0.01 - 1e-9) words.push(brightness > 0 ? "brighter" : "darker");
  if (Math.abs(saturation - 1) >= 0.02 - 1e-9) words.push(saturation > 1 ? "more saturated" : "less saturated");
  if (!words.length) return "The same as the takes as shot.";
  const text = words.join(", ");
  return `${text[0]!.toUpperCase()}${text.slice(1)}.`;
}

const number = (value: number): string => Number(value.toFixed(2)).toString();
export function loudnessWords(values: { readonly integratedLufs: number; readonly truePeakDbfs: number; readonly loudnessRangeLu: number }, standard?: { readonly targetLufs: number; readonly toleranceLu: number } | null): string {
  const range = standard ? ` in the ${number(standard.targetLufs - standard.toleranceLu)} to ${number(standard.targetLufs + standard.toleranceLu)} range` : "";
  return `${number(values.integratedLufs)} LUFS${range}; loudest peak ${number(values.truePeakDbfs)} dB; loudness range ${number(values.loudnessRangeLu)} LU.`;
}
