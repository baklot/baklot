/**
 * The coverage floor: for each media set `<instrument>.<medium>`, the checks it must keep covering with at least one known
 * good and one known bad example. Pure and free of file access so the generator, CI and the studio server share one rule.
 */

export type CoverageFloor = Readonly<Record<string, readonly string[]>>;

/** The part of a media manifest the floor reads. */
export type CoverageManifest = {
 readonly instrument: string;
 readonly medium: string;
 readonly controls: readonly { readonly check: string; readonly expect: string }[];
};

const SET_KEY = /^[a-z][a-z0-9-]*\.(document|image|photoreal|cel_animation|audio)$/;
const CHECK_ID = /^[a-z][a-z0-9_-]*$/;

/** Parse a floor strictly so malformed, unsorted or duplicate entries never become an empty baseline. */
export function parseCoverageFloor(value: unknown): CoverageFloor {
 if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid coverage floor");
 const result: Record<string, string[]> = {};
 for (const [key, checks] of Object.entries(value)) {
  if (!SET_KEY.test(key) || !Array.isArray(checks)) throw new Error(`invalid coverage floor entry: ${key}`);
  const parsed: string[] = [];
  for (const check of checks as unknown[]) {
   if (typeof check !== "string" || !CHECK_ID.test(check)) throw new Error(`invalid coverage floor entry: ${key}`);
   const previous = parsed[parsed.length - 1];
   if (previous !== undefined && previous >= check) throw new Error(`unsorted or duplicate coverage floor entry: ${key}`);
   parsed.push(check);
  }
  result[key] = parsed;
 }
 return result;
}

/** The checks a manifest covers: those with both a known good (`pass`) and a known bad (`not_pass`) example, sorted. */
export function manifestCoverage(manifest: CoverageManifest): readonly string[] {
 return [...new Set(manifest.controls.map((control) => control.check))].filter((check) =>
  manifest.controls.some((control) => control.check === check && control.expect === "pass")
  && manifest.controls.some((control) => control.check === check && control.expect === "not_pass")).sort();
}

/** The checks the floor requires of this manifest's set that it lacks with both a good and a bad example. Empty: promotable. */
export function coverageGaps(floor: CoverageFloor, manifest: CoverageManifest): readonly string[] {
 const required = Object.hasOwn(floor, `${manifest.instrument}.${manifest.medium}`) ? floor[`${manifest.instrument}.${manifest.medium}`] ?? [] : [];
 const covered = manifestCoverage(manifest);
 return required.filter((check) => !covered.includes(check));
}
