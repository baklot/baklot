import { z } from "zod";
import { creativeStationSchema, nonNegativeIntegerSchema, opaqueAccountIdSchema, positiveIntegerSchema, productionIdSchema, timestampSchema, type CreativeStation } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** SHA-256 of contracts/studio/live.schema.json. */
export const STUDIO_LIVE_SCHEMA_SHA256 = "f8595be012faafe7306a3c362953a6bb0ef45f02726c90670a9726eae262bc65";

export const STUDIO_LIVE_KINDS = ["artifact", "call", "note", "team", "work", "import"] as const;
export type StudioLiveKind = (typeof STUDIO_LIVE_KINDS)[number];
/** A production keeps its last 100 changes. A page that was away longer reads the production afresh. */
export const STUDIO_LIVE_RING = 100;
/** A person stays on a stage this long after the last time their page said so. */
export const STUDIO_PRESENCE_MS = 75_000;
/** A production keeps at most this many people on its stages. */
export const STUDIO_PRESENCE_LIMIT = 20;
/** A cursor is 36 bytes (nonce, sealed position, tag) in base64url. */
export const STUDIO_LIVE_CURSOR = /^[A-Za-z0-9_-]{48}$/;

const unique = (values: readonly unknown[]): boolean => new Set(values).size === values.length;
const stagesSchema = z.union([z.literal("all"), z.array(creativeStationSchema).min(1).max(44).refine(unique, "stages must be unique")]);
const kindsSchema = z.array(z.enum(STUDIO_LIVE_KINDS)).min(1).max(6).refine(unique, "kinds must be unique");

export const studioLiveEventSchema = z.object({ seq: positiveIntegerSchema, at: timestampSchema, stages: stagesSchema, kinds: kindsSchema }).strict();

/** The newest event that left the log, for events that name every stage and for each stage an event named. */
export const studioLivePositionsSchema = z.object({
  all: nonNegativeIntegerSchema,
  stages: z.record(creativeStationSchema, positiveIntegerSchema),
}).strict();

export const studioLiveHeadSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal("studio-live-head-v1"),
  seq: nonNegativeIntegerSchema,
  evicted: studioLivePositionsSchema,
  events: z.array(studioLiveEventSchema).max(STUDIO_LIVE_RING),
}).strict().superRefine((head, ctx) => {
  head.events.forEach((event, index) => {
    const previous = head.events[index - 1];
    if (previous !== undefined && event.seq <= previous.seq) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["events", index, "seq"], message: "events must be in ascending order" });
    }
  });
  const first = head.events[0];
  const last = head.events.at(-1);
  if (last !== undefined && last.seq !== head.seq) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["seq"], message: "seq must equal the seq of the last event" });
  }
  // What left the log is older than what is in it, and no later than the log's own end.
  const bound = first === undefined ? head.seq : first.seq - 1;
  if (head.evicted.all > bound) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["evicted", "all"], message: "an event that left the log is older than the ones in it" });
  for (const [stage, position] of Object.entries(head.evicted.stages)) {
    if (position > bound) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["evicted", "stages", stage], message: "an event that left the log is older than the ones in it" });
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
export type StudioLivePositions = { readonly all: number; readonly stages: Readonly<Partial<Record<CreativeStation, number>>> };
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
