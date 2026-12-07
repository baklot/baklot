import { z } from "zod";
import { digestSchema, localIdSchema, nonEmptyStringSchema, positiveIntegerSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/series-state.schema.json. The mirror agreement test checks this pin. */
export const STUDIO_SERIES_STATE_SCHEMA_SHA256 = "17dbdd0980b5c78e9a7610bc585f4d32e520b5f3b2af3c6e006d1437f51cce3e";

const elementKeySchema = z.string().regex(/^[a-z]+:[a-z0-9][a-z0-9-]*$/);

const introSlotIdSchema = z.string().regex(/^slot:[a-z0-9-]+$/);
const seriesIntroSchema = z.object({
  title: nonEmptyStringSchema,
  compositionId: nonEmptyStringSchema,
  durationFrames: z.number().int().min(120).max(Number.MAX_SAFE_INTEGER),
  fps: z.literal(30),
  fixedDescription: nonEmptyStringSchema,
  progressionDescription: nonEmptyStringSchema,
  hintSlots: z.array(z.object({
    id: introSlotIdSchema,
    kind: z.enum(["text", "mark"]),
    maxChars: z.number().int().min(1).max(80).optional(),
    description: nonEmptyStringSchema,
  }).strict()),
  episodePlate: z.object({ format: nonEmptyStringSchema }).strict(),
  marks: z.array(z.object({ key: nonEmptyStringSchema, standsFor: nonEmptyStringSchema, description: nonEmptyStringSchema }).strict()),
  music: z.object({ brief: nonEmptyStringSchema }).strict(),
}).strict().superRefine((intro, ctx) => {
  const slots = new Set<string>();
  intro.hintSlots.forEach((slot, index) => {
    if (slots.has(slot.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["hintSlots", index, "id"], message: "duplicates an earlier slot id" });
    slots.add(slot.id);
  });
  const marks = new Set<string>();
  intro.marks.forEach((mark, index) => {
    if (marks.has(mark.key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["marks", index, "key"], message: "duplicates an earlier mark key" });
    marks.add(mark.key);
  });
  if (/[{}]/.test(intro.episodePlate.format.replace(/\{(?:number|title)\}/g, ""))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["episodePlate", "format"], message: "only {number} and {title} placeholders are allowed" });
  }
});

const episodeIntroSchema = z.object({
  shotIds: z.array(localIdSchema).min(1),
  hints: z.array(z.discriminatedUnion("kind", [
    z.object({ slot: introSlotIdSchema, kind: z.literal("text"), text: nonEmptyStringSchema, tracesTo: z.object({ beatIds: z.array(localIdSchema) }).strict() }).strict(),
    z.object({ slot: introSlotIdSchema, kind: z.literal("mark"), mark: nonEmptyStringSchema, tracesTo: z.object({ beatIds: z.array(localIdSchema), shotIds: z.array(localIdSchema) }).strict() }).strict(),
  ])),
}).strict();

const seriesElementSchema = z
  .object({
    key: elementKeySchema,
    role: z.enum(["fixed", "progression"]),
    description: nonEmptyStringSchema,
    text: nonEmptyStringSchema.optional(),
  })
  .strict();

const seriesArmSchema = z
  .object({
    schemaVersion: z.literal(1),
    scope: z.literal("series"),
    seriesId: nonEmptyStringSchema,
    elements: z.array(seriesElementSchema),
    intro: seriesIntroSchema.optional(),
  })
  .strict();

const genesisInheritanceSchema = z.object({ kind: z.literal("genesis") }).strict();
const lockedInheritanceSchema = z.object({ kind: z.literal("locked"), digest: digestSchema }).strict();

const episodeArmSchema = z
  .object({
    schemaVersion: z.literal(1),
    scope: z.literal("episode"),
    seriesId: nonEmptyStringSchema,
    episodeNumber: positiveIntegerSchema,
    inheritance: z.discriminatedUnion("kind", [genesisInheritanceSchema, lockedInheritanceSchema]),
    adds: z.array(elementKeySchema).length(1),
    description: nonEmptyStringSchema,
    intro: episodeIntroSchema.optional(),
  })
  .strict();

/** The series bible (scope series) or one episode's state (scope episode). */
export const seriesStateSchema = z
  .discriminatedUnion("scope", [seriesArmSchema, episodeArmSchema])
  .superRefine((state, ctx) => {
    if (state.scope === "series") {
      // Cross-item invariant: element keys are unique across elements.
      const seen = new Set<string>();
      state.elements.forEach((element, index) => {
        if (seen.has(element.key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["elements", index, "key"], message: "duplicates an earlier element key" });
        seen.add(element.key);
      });
      return;
    }
    // Episode 1 is the only episode whose inheritance may be genesis.
    if (state.episodeNumber !== 1 && state.inheritance.kind === "genesis") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["inheritance", "kind"], message: "only episode 1 may inherit the genesis state" });
    }
  });

export type SeriesState = z.infer<typeof seriesStateSchema>;
export type SeriesBible = z.infer<typeof seriesArmSchema>;
export type EpisodeState = z.infer<typeof episodeArmSchema>;

export function validateSeriesState(value: unknown): StudioValidationResult<SeriesState> {
  return validateWithZod(seriesStateSchema, value);
}

/**
 * The cross-document invariant of series-state: each progression element of the series bible is added by an episode
 * state, and no element is added by two. A set of episodes that is still in progress is checked for at most once.
 * With `complete`, every progression element must be added exactly once, which holds only for a finished series.
 */
export function validateSeriesProgression(
  series: SeriesBible,
  episodes: readonly EpisodeState[],
  options: { complete?: boolean } = {},
): StudioValidationResult<null> {
  const progression = new Set(series.elements.filter((element) => element.role === "progression").map((element) => element.key));
  const addedCount = new Map<string, number>();
  const failures: { field: string; reason: string }[] = [];

  episodes.forEach((episode, episodeIndex) => {
    episode.adds.forEach((key, position) => {
      if (!progression.has(key)) {
        failures.push({ field: `episodes[${episodeIndex}].adds[${position}]`, reason: `${key} is not a progression element of the series` });
      }
      addedCount.set(key, (addedCount.get(key) ?? 0) + 1);
    });
  });

  for (const [key, count] of addedCount) {
    if (count > 1) {
      failures.push({ field: "episodes", reason: `${key} is added by ${count} episode states; a progression element is added at most once` });
    }
  }

  if (options.complete === true) {
    for (const key of progression) {
      if (!addedCount.has(key)) failures.push({ field: "series.elements", reason: `${key} is never added by an episode state` });
    }
  }

  return failures.length === 0 ? { valid: true, value: null, failures: [] } : { valid: false, failures };
}
