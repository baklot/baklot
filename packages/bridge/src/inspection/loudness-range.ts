/**
 * The loudness range of a program, EBU Tech 3342, from the short-term loudness values (S, LUFS) that ffmpeg's ebur128 prints every
 * 100 ms. ffmpeg's own summary figure is not used: it is built from a histogram that, for a program only a little longer than the
 * 3 s short-term window, holds one or a few values and then reads a steady tone as 20 LU (measured on ffmpeg 9.1 for tones of 3.0 to
 * 3.35 s; a steady tone is 0 LU at every other length). Whether a program of about that length lands inside that band depends on
 * how many samples a build's AAC decoder returns, so the same file could pass the format's limit on one build and fail it on another.
 *
 * Values at or below the absolute gate (-70 LUFS) are dropped, then values more than 20 LU below the power mean of the rest. The range
 * is the 95th percentile minus the 10th of what remains, so a program with a single short-term value has no range.
 */
export function shortTermLoudnessOf(ebur128Log: string): readonly number[] {
  const values: number[] = [];
  for (const match of ebur128Log.matchAll(/\bt:\s*\d+(?:\.\d+)?\s+TARGET:[^\n]*?\bS:\s*(-?\d+(?:\.\d+)?)\s+I:/g)) {
    const value = Number(match[1]);
    if (Number.isFinite(value)) values.push(value);
  }
  return values;
}

export function loudnessRangeOf(shortTerm: readonly number[]): number {
  const gated = shortTerm.filter((value) => value > -70);
  if (gated.length === 0) return 0;
  const power = gated.reduce((sum, value) => sum + 10 ** (value / 10), 0) / gated.length;
  const relative = 10 * Math.log10(power) - 20;
  const kept = gated.filter((value) => value > relative).sort((a, b) => a - b);
  if (kept.length === 0) return 0;
  const at = (fraction: number): number => kept[Math.round((kept.length - 1) * fraction)]!;
  return Math.round((at(0.95) - at(0.1)) * 10) / 10;
}
