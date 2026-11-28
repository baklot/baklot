import { z } from "zod";
import { creativeStationSchema, nonNegativeIntegerSchema, opaqueAccountIdSchema, positiveIntegerSchema, productionIdSchema, timestampSchema, type CreativeStation } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** SHA-256 of contracts/studio/live.schema.json. */
export const STUDIO_LIVE_SCHEMA_SHA256 = "66f8c59c957f8987c5d4446fab2bae13555ed11b0bed94e6926accb04e7047db";

export const STUDIO_LIVE_KINDS = ["artifact", "call", "note", "team", "work", "import"] as const;
export type StudioLiveKind = (typeof STUDIO_LIVE_KINDS)[number];
/**
 * A production keeps the last 20 changes that name each stage, the last 20 that name every stage, and the last 20 for its
 * owner alone. A change stays while it is among the newest 20 of any place it names, so what a person who may see some stages is
 * still sent depends on those stages alone, and a page that missed more than 20 changes that concern it reads afresh.
 */
export const STUDIO_LIVE_RING = 20;
/** The places a change is kept: each of the 44 stages, every stage, and the owner alone. */
export const STUDIO_LIVE_RINGS = 46;
/** A person stays on a stage this long after the last time their page said so. */
export const STUDIO_PRESENCE_MS = 75_000;
/** A production keeps at most this many people on its stages. */
export const STUDIO_PRESENCE_LIMIT = 20;
/** A cursor is 36 bytes (nonce, sealed position, tag) in base64url. */
export const STUDIO_LIVE_CURSOR = /^[A-Za-z0-9_-]{48}$/;

const unique = (values: readonly unknown[]): boolean => new Set(values).size === values.length;
const stagesSchema = z.union([z.literal("all"), z.array(creativeStationSchema).min(1).max(44).refine(unique, "stages must be unique")]);
/** A stored change also names the owner alone: it is told only to people who may see every stage, as an entry that names them all. */
const storedStagesSchema = z.union([z.literal("all"), z.literal("owner"), z.array(creativeStationSchema).min(1).max(44).refine(unique, "stages must be unique")]);
const kindsSchema = z.array(z.enum(STUDIO_LIVE_KINDS)).min(1).max(6).refine(unique, "kinds must be unique");

export const studioLiveEventSchema = z.object({ seq: positiveIntegerSchema, at: timestampSchema, stages: storedStagesSchema, kinds: kindsSchema }).strict();

/** The places a stored change is kept: the stages it names, or every stage, or the owner alone. */
export function studioLiveRingsOf(event: { readonly stages: "all" | "owner" | readonly string[] }): readonly string[] {
  return event.stages === "all" ? ["@all"] : event.stages === "owner" ? ["@owner"] : event.stages;
}

/** The newest change that left the log from each place: from those that name every stage, from the owner's alone, and from each stage. */
export const studioLivePositionsSchema = z.object({
  all: nonNegativeIntegerSchema,
  owner: nonNegativeIntegerSchema,
  stages: z.record(creativeStationSchema, positiveIntegerSchema),
}).strict();

export const studioLiveHeadSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal("studio-live-head-v1"),
  seq: nonNegativeIntegerSchema,
  evicted: studioLivePositionsSchema,
  events: z.array(studioLiveEventSchema).max(STUDIO_LIVE_RING * STUDIO_LIVE_RINGS),
}).strict().superRefine((head, ctx) => {
  head.events.forEach((event, index) => {
    const previous = head.events[index - 1];
    if (previous !== undefined && event.seq <= previous.seq) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["events", index, "seq"], message: "events must be in ascending order" });
    }
  });
  const last = head.events.at(-1);
  if (last !== undefined && last.seq !== head.seq) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["seq"], message: "seq must equal the seq of the last event" });
  }
  // A change leaves the log from a place only when the 20 newer ones that name that place are in it, so a position is never ahead of
  // the log's end and is always followed by that many held changes. An older change may still be held for another place it names.
  const places: ReadonlyArray<readonly [string, ReadonlyArray<string>, number]> = [
    ["@all", ["evicted", "all"], head.evicted.all],
    ["@owner", ["evicted", "owner"], head.evicted.owner],
    ...Object.entries(head.evicted.stages).map(([stage, position]) => [stage, ["evicted", "stages", stage], position] as const),
  ];
  for (const [place, path, position] of places) {
    if (position > head.seq) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path], message: "a change that left the log cannot be newer than the log's end" });
    } else if (position > 0 && head.events.filter((event) => event.seq > position && studioLiveRingsOf(event).includes(place)).length < STUDIO_LIVE_RING) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [...path], message: `a change leaves the log only when ${STUDIO_LIVE_RING} newer ones that name the same place are in it` });
    }
  }
});

const stageOrNullSchema = creativeStationSchema.nullable();

export const studioPresenceSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal("studio-presence-v1"),
  productionId: productionIdSchema,
  viewers: z.array(z.object({ accountId: opaqueAccountIdSchema, stageId: stageOrNullSchema, until: timestampSchema }).strict()).max(STUDIO_PRESENCE_LIMIT),
}).strict().superRefine((presence, ctx) => {
  const seen = new Set<string>();
  presence.viewers.forEach((viewer, index) => {
    if (seen.has(viewer.accountId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["viewers", index, "accountId"], message: "a person appears once" });
    seen.add(viewer.accountId);
  });
});

const cursorSchema = z.string().regex(STUDIO_LIVE_CURSOR);

/** An event as one person is told it: its stages cut to the ones they may see, its position their own cursor. */
export const studioLiveWireEventSchema = z.object({ seq: cursorSchema, at: timestampSchema, stages: stagesSchema, kinds: kindsSchema }).strict();

export const studioLiveChangesSchema = z.object({
  seq: cursorSchema,
  events: z.array(studioLiveWireEventSchema).max(STUDIO_LIVE_RING),
  reset: z.boolean(),
  presence: z.array(z.object({ name: z.string().min(1).max(320), stageId: stageOrNullSchema }).strict()).max(STUDIO_PRESENCE_LIMIT),
}).strict();

export type StudioLiveEvent = z.infer<typeof studioLiveEventSchema>;
export type StudioLiveWireEvent = z.infer<typeof studioLiveWireEventSchema>;
export type StudioLiveHead = z.infer<typeof studioLiveHeadSchema>;
export type StudioLivePositions = { readonly all: number; readonly owner: number; readonly stages: Readonly<Partial<Record<CreativeStation, number>>> };
export type StudioPresence = z.infer<typeof studioPresenceSchema>;
export type StudioLiveChanges = z.infer<typeof studioLiveChangesSchema>;

export function validateStudioLiveHead(value: unknown): StudioValidationResult<StudioLiveHead> {
  return validateWithZod(studioLiveHeadSchema, value);
}
export function validateStudioPresence(value: unknown): StudioValidationResult<StudioPresence> {
  return validateWithZod(studioPresenceSchema, value);
}
export function validateStudioLiveChanges(value: unknown): StudioValidationResult<StudioLiveChanges> {
  return validateWithZod(studioLiveChangesSchema, value);
}
export const studioLiveDefValidators: Readonly<Record<string, (value: unknown) => StudioValidationResult<unknown>>> = {
  "#/$defs/event": (value) => validateWithZod(studioLiveEventSchema, value),
  "#/$defs/positions": (value) => validateWithZod(studioLivePositionsSchema, value),
  "#/$defs/cursor": (value) => validateWithZod(cursorSchema, value),
  "#/$defs/wireEvent": (value) => validateWithZod(studioLiveWireEventSchema, value),
  "#/$defs/presence": validateStudioPresence,
  "#/$defs/changes": validateStudioLiveChanges,
};
